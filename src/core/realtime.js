/**
 * Read-only realtime snapshots from all open TradingView chart targets/panes.
 *
 * This is the low-latency resident read path for the future worker registry.
 * It never switches symbols, tabs or panes and never mutates chart state.
 */
import CDP from 'chrome-remote-interface';
import { CDP_HOST, CDP_PORT, listTradingViewChartTargets } from '../connection.js';
import { workerRequiresExtendedHours, normalizeWorkerTimeframe, resolveWorkerSelection, status as workerStatus } from './worker.js';
import { recordWorkerUsage } from './worker-usage.js';
import { matchTradingViewResolvedSymbol, matchWatchlistSymbol } from './watchlist.js';

const MAX_BARS = 100;
const TARGET_CONCURRENCY = 8;
const TARGET_TIMEOUT_MS = 5000;

export function normalizeSnapshotOptions({
  mode = 'fast',
  bars,
  include_studies,
  study_filters,
} = {}) {
  const normalizedMode = String(mode || 'fast').toLowerCase();
  if (!['fast', 'decision'].includes(normalizedMode)) {
    throw new Error('mode must be "fast" or "decision"');
  }

  const defaultBars = normalizedMode === 'decision' ? 12 : 1;
  const requestedBars = bars == null ? defaultBars : Number(bars);
  if (!Number.isInteger(requestedBars) || requestedBars < 1 || requestedBars > MAX_BARS) {
    throw new Error(`bars must be an integer between 1 and ${MAX_BARS}`);
  }

  const includeStudies = include_studies == null
    ? normalizedMode === 'decision'
    : Boolean(include_studies);

  const filters = Array.isArray(study_filters)
    ? study_filters.map(value => String(value).trim()).filter(Boolean)
    : [];

  return {
    mode: normalizedMode,
    bars: requestedBars,
    includeStudies,
    studyFilters: filters,
  };
}

export function realtimeStatusFromDelay(delayMinutes) {
  if (delayMinutes === 0) return 'realtime';
  if (Number.isFinite(delayMinutes) && delayMinutes > 0) return 'delayed';
  return 'unknown';
}

export function realtimeStatusFromQuote({ is_delay, update_mode, delay_minutes } = {}) {
  if (is_delay === true) return 'delayed';
  if (is_delay === false) return 'realtime';
  if (String(update_mode || '').toLowerCase() === 'streaming') return 'realtime';
  return realtimeStatusFromDelay(delay_minutes);
}

export function ageMsFromEpochSeconds(timestamp, retrievedAtMs) {
  if (!Number.isFinite(timestamp) || !Number.isFinite(retrievedAtMs)) return null;
  return Math.max(0, Math.round(retrievedAtMs - timestamp * 1000));
}

export function freshnessFromAge(ageMs, staleAfterMs = 5000) {
  if (!Number.isFinite(ageMs)) return 'unknown';
  return ageMs > staleAfterMs ? 'stale' : 'fresh';
}

export function activeRealtimePaneCount(inlineCount, totalCount) {
  const total = Number(totalCount);
  if (!Number.isInteger(total) || total < 0) return 0;

  let active = inlineCount;
  if (active && typeof active.value === 'function') active = active.value();
  active = Number(active);

  if (!Number.isInteger(active) || active < 1) return total;
  return Math.min(active, total);
}

export function filterSnapshotsBySymbols(snapshots, requestedSymbols) {
  const requested = Array.isArray(requestedSymbols)
    ? requestedSymbols.map(value => String(value).trim()).filter(Boolean)
    : [];
  if (requested.length === 0) {
    return { snapshots, missing: [], ambiguous: [] };
  }

  const all = snapshots || [];
  const resolvedValues = [...new Set(
    all
      .map(item => String(item.resolved_symbol || '').trim())
      .filter(Boolean)
  )];

  const selectedIndexes = new Set();
  const missing = [];
  const ambiguous = [];

  for (const request of requested) {
    const exact = all
      .map((snapshot, index) => ({ snapshot, index }))
      .filter(({ snapshot }) =>
        String(snapshot.resolved_symbol || '').toUpperCase() === request.toUpperCase()
      );

    if (exact.length) {
      exact.forEach(({ index }) => selectedIndexes.add(index));
      continue;
    }

    const resolved = matchWatchlistSymbol(request, resolvedValues);
    if (resolved.matched) {
      all.forEach((snapshot, index) => {
        if (String(snapshot.resolved_symbol || '').toUpperCase() === resolved.matched.toUpperCase()) {
          selectedIndexes.add(index);
        }
      });
      continue;
    }

    if (resolved.verification === 'ambiguous_bare_ticker') {
      ambiguous.push({
        requested_symbol: request,
        candidates: resolvedValues.filter(value =>
          !!matchWatchlistSymbol(request, [value]).matched
        ),
      });
      continue;
    }

    const canonicalMatches = all
      .map((snapshot, index) => ({ snapshot, index }))
      .filter(({ snapshot }) =>
        !!matchTradingViewResolvedSymbol(
          request,
          snapshot.resolved_symbol,
          snapshot._symbol_identity || {},
        ).matched
      );

    if (canonicalMatches.length) {
      canonicalMatches.forEach(({ index }) => selectedIndexes.add(index));
      continue;
    }

    missing.push(request);
  }

  return {
    snapshots: all.filter((_, index) => selectedIndexes.has(index)),
    missing,
    ambiguous,
  };
}

function normalizedResolution(value) {
  try { return normalizeWorkerTimeframe(value); }
  catch { return String(value ?? '').trim(); }
}

function studySpecName(value) {
  return typeof value === 'string'
    ? value.trim()
    : String(value?.name ?? '').trim();
}

// TradingView's UI exposes descriptions and typed Pine inputs, while worker
// manifests use indicator names and human-readable input keys. Keep mappings
// narrow: an unknown indicator/parameter must never match by approximation.
export function canonicalStudyName(value) {
  const name = String(value || '').trim().replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ').toUpperCase();
  if (name === 'VWAP' || name === 'VOLUME WEIGHTED AVERAGE PRICE') return 'VWAP';
  if (name === 'EMA' || name === 'EXPONENTIAL MOVING AVERAGE') return 'EMA';
  return name;
}

function unwrappedStudyInput(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.prototype.hasOwnProperty.call(value, 'v') ? value.v : value;
}

export function studyInputsMatch(requiredInputs, actualInputs, studyName) {
  if (!requiredInputs || Object.keys(requiredInputs).length === 0) return true;
  if (!actualInputs || typeof actualInputs !== 'object') return false;
  return Object.entries(requiredInputs).every(([key, value]) => {
    // TradingView Desktop 3.4.x reports an EMA's length as typed in_0.v,
    // not as a top-level "length" input in the manifest.
    const actualKey = studyName === 'EMA' && key === 'length'
      && !Object.prototype.hasOwnProperty.call(actualInputs, key) ? 'in_0' : key;
    if (!Object.prototype.hasOwnProperty.call(actualInputs, actualKey)) return false;
    return JSON.stringify(unwrappedStudyInput(actualInputs[actualKey]))
      === JSON.stringify(unwrappedStudyInput(value));
  });
}

export function requiredStudiesPresent(entry, snapshot) {
  const required = (entry?.studies || []).filter(Boolean);
  if (!required.length) return true;
  const present = snapshot?.studies || [];
  if (!present.length) return false;

  return required.every(spec => {
    const name = canonicalStudyName(studySpecName(spec));
    if (!name) return false;
    const inputs = typeof spec === 'object' && spec ? spec.inputs : undefined;
    return present.some(study =>
      canonicalStudyName(study?.name) === name
      && studyInputsMatch(inputs, study?.inputs, name)
    );
  });
}

export function selectSnapshotsForWorkerEntries(entries, snapshots) {
  const available = (snapshots || []).map((snapshot, index) => ({ snapshot, index }));
  const claimed = new Set();
  const selected = [];
  const unmatched = [];

  for (const entry of entries || []) {
    let candidates = [];

    const wantedTimeframe = normalizedResolution(entry?.timeframe);
    const contentMatches = snapshot =>
      !!matchTradingViewResolvedSymbol(
        entry?.symbol,
        snapshot.resolved_symbol,
        snapshot._symbol_identity || {},
      ).matched
      && normalizedResolution(snapshot.resolution) === wantedTimeframe
      && (!workerRequiresExtendedHours(entry) || snapshot.metadata?.chart_session === 'extended');

    if (
      entry?.assignment?.pane_index != null
      && (entry?.assignment?.target_id != null || entry?.assignment?.chart_id != null)
    ) {
      const assignedPane = (identityMatches) => available.filter(({ snapshot, index }) =>
        !claimed.has(index)
        && identityMatches(snapshot)
        && Number(snapshot.pane_index) === Number(entry.assignment.pane_index)
        && contentMatches(snapshot));
      if (entry.assignment.target_id != null) {
        candidates = assignedPane(snapshot =>
          String(snapshot.target_id || '') === String(entry.assignment.target_id));
      }
      // CDP target IDs rotate when TradingView restarts; the persisted layout's
      // chart ID does not. Same layout + same pane + same content is the same
      // assignment. A duplicate tab of the layout yields two candidates and
      // fails closed as ambiguous below.
      if (!candidates.length && entry.assignment.chart_id != null) {
        candidates = assignedPane(snapshot =>
          String(snapshot.chart_id || '') === String(entry.assignment.chart_id));
      }
    }

    // A session-pinned worker may not silently fall back to another chart.
    if (!candidates.length && !(workerRequiresExtendedHours(entry) && entry.assignment)) {
      candidates = available.filter(({ snapshot, index }) =>
        !claimed.has(index) && contentMatches(snapshot)
      );
    }

    if (candidates.length > 1 && (entry?.studies || []).length) {
      const withStudies = candidates.filter(({ snapshot }) => requiredStudiesPresent(entry, snapshot));
      if (withStudies.length) candidates = withStudies;
    }

    if (candidates.length !== 1) {
      unmatched.push({
        handle: entry?.handle || null,
        requested_symbol: entry?.symbol || null,
        timeframe: entry?.timeframe || null,
        reason: candidates.length === 0 ? 'not_resident' : 'ambiguous_resident_match',
        candidate_count: candidates.length,
      });
      continue;
    }

    const chosen = candidates[0];
    claimed.add(chosen.index);
    selected.push({
      ...chosen.snapshot,
      worker_handle: entry.handle,
      worker_key: entry.key,
      worker_groups: entry.groups || [],
      requested_symbol: entry.symbol,
      requested_timeframe: entry.timeframe,
      required_studies: entry.studies || [],
    });
  }

  return { snapshots: selected, unmatched };
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;

  async function worker() {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]);
    }
  }

  if (items.length === 0) return results;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function buildTargetExpression({ bars, includeStudies, studyFilters }) {
  const config = JSON.stringify({ bars, includeStudies, studyFilters: studyFilters.map(value => value.toLowerCase()) });
  return `
    (function() {
      var config = ${config};
      var retrievedAtMs = Date.now();
      var cwc = window.TradingViewApi && window.TradingViewApi._chartWidgetCollection;
      if (!cwc || typeof cwc.getAll !== 'function') {
        return { retrieved_at_ms: retrievedAtMs, panes: [], error: 'Chart widget collection unavailable' };
      }

      var charts = cwc.getAll() || [];
      var activePaneCount = (${activeRealtimePaneCount.toString()})(cwc.inlineChartsCount, charts.length);
      charts = charts.slice(0, activePaneCount);
      var panes = [];

      function finiteOrNull(value) {
        return typeof value === 'number' && isFinite(value) ? value : null;
      }

      function readStudies(chart) {
        if (!config.includeStudies) return [];
        var out = [];
        try {
          var model = chart.model();
          var sources = model && model.model ? model.model().dataSources() : [];
          for (var si = 0; si < sources.length; si++) {
            var source = sources[si];
            if (!source || !source.metaInfo) continue;
            try {
              var meta = source.metaInfo() || {};
              var name = meta.description || meta.shortDescription || '';
              if (!name) continue;
              if (config.studyFilters.length && !config.studyFilters.some(function(filter) {
                return name.toLowerCase().indexOf(filter) !== -1;
              })) continue;

              var values = {};
              try {
                var view = source.dataWindowView ? source.dataWindowView() : null;
                var items = view && view.items ? view.items() : [];
                for (var vi = 0; vi < items.length; vi++) {
                  var item = items[vi];
                  if (item && item._title && item._value != null && item._value !== '∅') {
                    values[item._title] = item._value;
                  }
                }
              } catch(e) {}

              if (Object.keys(values).length) {
                var id = null;
                var inputs = null;
                try { id = source.id ? source.id() : null; } catch(e) {}
                try {
                  inputs = source.inputs ? source.inputs() : null;
                  if (!inputs || typeof inputs !== 'object') inputs = null;
                } catch(e) { inputs = null; }
                out.push({ id: id, name: name, inputs: inputs, values: values });
              }
            } catch(e) {}
          }
        } catch(e) {}
        return out;
      }

      for (var i = 0; i < charts.length; i++) {
        try {
          var chart = charts[i];
          var model = chart && chart.model ? chart.model() : null;
          var series = model && model.mainSeries ? model.mainSeries() : null;
          if (!series) {
            panes.push({ pane_index: i, success: false, error: 'Main series unavailable' });
            continue;
          }

          var symbol = null;
          var resolution = null;
          try { symbol = series.symbol ? series.symbol() : null; } catch(e) {}
          try { resolution = series.interval ? series.interval() : null; } catch(e) {}

          var info = {};
          try {
            info = series.symbolInfo ? series.symbolInfo() : {};
            if (info && typeof info.value === 'function') info = info.value();
            if (!info || typeof info !== 'object') info = {};
          } catch(e) { info = {}; }

          var symbolIdentity = {
            name: info.name || null,
            ticker: info.ticker || null,
            full_name: info.full_name || null,
            pro_name: info.pro_name || null,
            base_name: Array.isArray(info.base_name)
              ? info.base_name.slice(0, 8)
              : (info.base_name ? [info.base_name] : []),
            exchange: info.exchange || null,
            listed_exchange: info.listed_exchange || null,
            type: info.type || null,
          };

          var chartSession = null;
          try {
            var sessionId = series.sessionId();
            if (info.subsession_id === sessionId) chartSession = sessionId;
          } catch(e) {}
          var delayMinutes = finiteOrNull(info.delay);
          var barsObj = null;
          try { barsObj = series.bars ? series.bars() : null; } catch(e) {}

          var recentBars = [];
          if (barsObj && typeof barsObj.lastIndex === 'function' && typeof barsObj.valueAt === 'function') {
            var end = barsObj.lastIndex();
            var first = typeof barsObj.firstIndex === 'function' ? barsObj.firstIndex() : end;
            var start = Math.max(first, end - config.bars + 1);
            for (var bi = start; bi <= end; bi++) {
              var value = barsObj.valueAt(bi);
              if (!value) continue;
              recentBars.push({
                time: value[0],
                open: value[1],
                high: value[2],
                low: value[3],
                close: value[4],
                volume: value[5] == null ? null : value[5],
              });
            }
          }

          var currentBar = recentBars.length ? recentBars[recentBars.length - 1] : null;

          // Read TradingView's already-resident watched quote state. This does
          // not create a quote session and does not switch any symbol/pane.
          var live = {};
          try {
            var provider = series.quotesProvider ? series.quotesProvider() : null;
            var watched = provider && provider.quotes ? provider.quotes() : null;
            live = watched && typeof watched.value === 'function' ? watched.value() : {};
          } catch(e) {}
          if (!live || typeof live !== 'object' || Object.keys(live).length === 0) {
            try { live = series.quotes ? series.quotes() : {}; } catch(e) { live = {}; }
          }
          if (!live || typeof live !== 'object') live = {};

          var last = finiteOrNull(live.last_price);
          if (last == null) last = finiteOrNull(live.lp);
          if (last == null && currentBar) last = finiteOrNull(currentBar.close);

          var bid = finiteOrNull(live.bid);
          var ask = finiteOrNull(live.ask);
          var bidSize = finiteOrNull(live.bid_size);
          var askSize = finiteOrNull(live.ask_size);
          var spread = bid != null && ask != null ? ask - bid : null;
          var mid = bid != null && ask != null ? (bid + ask) / 2 : null;
          var spreadBps = spread != null && mid ? spread / mid * 10000 : null;

          var lpTime = finiteOrNull(live.lp_time);
          var rtcTime = finiteOrNull(live.rtc_time);
          var isDelay = null;
          try {
            var updateModel = series.dataUpdatedModeModel ? series.dataUpdatedModeModel() : null;
            if (updateModel && typeof updateModel.isDelay === 'function') isDelay = !!updateModel.isDelay();
          } catch(e) {}

          var updateMode = live.update_mode == null ? null : String(live.update_mode);
          var currentSession = live.current_session == null ? null : String(live.current_session);
          if (!currentSession) {
            try { currentSession = series.currentSession ? series.currentSession() : null; } catch(e) {}
          }

          var realtimeStatus = 'unknown';
          if (isDelay === true) realtimeStatus = 'delayed';
          else if (isDelay === false) realtimeStatus = 'realtime';
          else if (String(updateMode || '').toLowerCase() === 'streaming') realtimeStatus = 'realtime';
          else if (delayMinutes === 0) realtimeStatus = 'realtime';
          else if (delayMinutes > 0) realtimeStatus = 'delayed';

          var quote = {
            last: last,
            bid: bid,
            ask: ask,
            bid_size: bidSize,
            ask_size: askSize,
            spread: spread,
            spread_bps: spreadBps,
            change: finiteOrNull(live.change),
            change_percent: finiteOrNull(live.change_percent),
            volume: finiteOrNull(live.volume),
            source_timestamp: lpTime,
            source_timestamp_ms: lpTime == null ? null : lpTime * 1000,
            age_at_retrieval_ms: lpTime == null ? null : Math.max(0, retrievedAtMs - lpTime * 1000),
            rtc: finiteOrNull(live.rtc),
            rtc_timestamp: rtcTime,
            rtc_timestamp_ms: rtcTime == null ? null : rtcTime * 1000,
            rtc_age_at_retrieval_ms: rtcTime == null ? null : Math.max(0, retrievedAtMs - rtcTime * 1000),
            update_mode: updateMode,
            current_session: currentSession,
            is_delay: isDelay,
            source: Object.keys(live).length ? 'resident_quote_state' : 'current_bar_fallback',
          };

          var hasMarketData = quote.last != null || !!currentBar;
          panes.push({
            pane_index: i,
            success: !!(symbol && hasMarketData),
            resolved_symbol: symbol,
            resolution: resolution,
            _symbol_identity: symbolIdentity,
            quote: quote,
            current_bar: currentBar,
            recent_bars: recentBars,
            studies: readStudies(chart),
            metadata: {
              exchange: info.exchange || info.listed_exchange || null,
              instrument_type: info.type || null,
              market_session: currentSession || info.session || null,
              chart_session: chartSession,
              timezone: info.timezone || null,
              delay_minutes: delayMinutes,
              realtime_status: realtimeStatus,
              bar_time_is_period_start: true,
            },
            retrieved_at_ms: retrievedAtMs,
            error: symbol && hasMarketData ? null : 'Symbol and quote/current bar unavailable',
          });
        } catch(e) {
          panes.push({ pane_index: i, success: false, error: e && e.message ? e.message : String(e) });
        }
      }

      return { retrieved_at_ms: retrievedAtMs, panes: panes };
    })()
  `;
}

async function closeTargetClient(client, timeoutMs) {
  try {
    await withTimeout(client.close(), timeoutMs, 'CDP close');
  } catch {
    // CRI close waits for the peer handshake; terminate its socket if that stalls.
    try { client._ws?.terminate(); } catch { /* transport already gone */ }
  }
}

export async function readTarget(target, options, {
  connect = CDP,
  timeoutMs = TARGET_TIMEOUT_MS,
  closeTimeoutMs = 1000,
} = {}) {
  const started = Date.now();
  let client = null;
  let abandoned = false;
  try {
    const attaching = connect({ host: CDP_HOST, port: CDP_PORT, target: target.id })
      .then(async connected => {
        if (abandoned) {
          await closeTargetClient(connected, closeTimeoutMs);
          throw new Error('CDP attach completed after timeout');
        }
        return connected;
      });
    client = await withTimeout(attaching, timeoutMs, `CDP attach ${target.id}`);
    await withTimeout(client.Runtime.enable(), timeoutMs, `CDP Runtime.enable ${target.id}`);

    const result = await withTimeout(
      client.Runtime.evaluate({
        expression: buildTargetExpression(options),
        returnByValue: true,
        awaitPromise: false,
      }),
      timeoutMs,
      `CDP target ${target.id}`,
    );

    if (result.exceptionDetails) {
      const message = result.exceptionDetails.exception?.description
        || result.exceptionDetails.text
        || 'Unknown evaluation error';
      throw new Error(message);
    }

    const payload = result.result?.value || {};
    if (payload.error) throw new Error(payload.error);
    const chartId = (() => {
      try { return new URL(target.url).pathname.match(/^\/chart\/([^/]+)/i)?.[1] || null; }
      catch { return null; }
    })();

    return {
      success: true,
      target_id: target.id,
      chart_id: chartId,
      target_title: target.title || null,
      duration_ms: Date.now() - started,
      retrieved_at_ms: payload.retrieved_at_ms || Date.now(),
      panes: (payload.panes || []).map(pane => ({
        ...pane,
        target_id: target.id,
        chart_id: chartId,
      })),
    };
  } catch (error) {
    return {
      success: false,
      target_id: target.id,
      target_title: target.title || null,
      duration_ms: Date.now() - started,
      error: error?.message || String(error),
      panes: [],
    };
  } finally {
    abandoned = true;
    if (client) await closeTargetClient(client, closeTimeoutMs);
  }
}

const INVALID_ARGUMENT_MESSAGES = [
  'mode must be',
  'bars must be',
  'stale_after_ms must be',
  'Use either symbols or worker handles/groups',
];

/** Stable, telemetry-safe code for an exception thrown by realtime_snapshot. */
export function classifySnapshotException(error) {
  const message = String(error?.message || error || '');
  if (INVALID_ARGUMENT_MESSAGES.some(prefix => message.startsWith(prefix))) return 'INVALID_ARGUMENT';
  if (message.startsWith('DTV topology mutation lock timed out')) return 'TOPOLOGY_LOCK_TIMEOUT';
  if (message.startsWith('CDP target list failed') || error?.name === 'TimeoutError'
    || error?.cause?.code === 'ECONNREFUSED' || message === 'fetch failed') return 'CDP_UNAVAILABLE';
  return 'HANDLER_EXCEPTION';
}

/** Stable code for the first reason a completed snapshot is not success. */
export function classifySnapshotFailure(response) {
  if (response.success) return undefined;
  if (!response.target_count) return 'NO_CHART_TARGETS';
  if (response.missing_handles.length || response.missing_groups.length) return 'WORKER_SELECTION_UNKNOWN';
  const unmatched = response.unmatched_worker_entries;
  if (unmatched.some(entry => entry.reason === 'ambiguous_resident_match')) return 'WORKER_AMBIGUOUS';
  if (unmatched.length) return 'WORKER_NOT_RESIDENT';
  if (response.ambiguous_symbols.length) return 'SYMBOL_AMBIGUOUS';
  if (response.missing.length) return 'SYMBOL_NOT_RESIDENT';
  if (response.failed_count) return 'PANE_READ_FAILED';
  if (response.errors.length) return 'TARGET_READ_FAILED';
  return 'NO_MATCHING_PANES';
}

export async function realtimeSnapshot({
  symbols,
  handles,
  groups,
  mode,
  bars,
  include_studies,
  study_filters,
  stale_after_ms = 5000,
  consumer = 'unattributed',
  _worker_deps,
  _usage_deps,
} = {}) {
  const options = normalizeSnapshotOptions({ mode, bars, include_studies, study_filters });
  const staleAfterMs = Number(stale_after_ms);
  if (!Number.isFinite(staleAfterMs) || staleAfterMs < 0) {
    throw new Error('stale_after_ms must be a non-negative number');
  }
  const startedAt = Date.now();
  const targets = await listTradingViewChartTargets();

  const targetResults = await mapLimit(
    targets,
    TARGET_CONCURRENCY,
    target => readTarget(target, options),
  );

  const allSnapshots = targetResults.flatMap(target => target.panes || []).map(snapshot => ({
    ...snapshot,
    retrieved_at: Number.isFinite(snapshot.retrieved_at_ms)
      ? new Date(snapshot.retrieved_at_ms).toISOString()
      : null,
    quote: snapshot.quote
      ? {
          ...snapshot.quote,
          last_freshness: freshnessFromAge(snapshot.quote.age_at_retrieval_ms, staleAfterMs),
          stale_after_ms: staleAfterMs,
          bid_ask_freshness: 'unknown',
        }
      : snapshot.quote,
  }));
  const hasWorkerSelector = (Array.isArray(handles) && handles.length > 0)
    || (Array.isArray(groups) && groups.length > 0);
  const hasSymbolSelector = Array.isArray(symbols) && symbols.length > 0;
  if (hasWorkerSelector && hasSymbolSelector) {
    throw new Error('Use either symbols or worker handles/groups in one realtime_snapshot call, not both');
  }

  let filtered;
  let workerSelection = null;
  let unmatchedWorkerEntries = [];
  if (hasWorkerSelector) {
    workerSelection = resolveWorkerSelection({ handles, groups, _deps: _worker_deps });
    const selected = selectSnapshotsForWorkerEntries(workerSelection.entries, allSnapshots);
    filtered = { snapshots: selected.snapshots, missing: [], ambiguous: [] };
    unmatchedWorkerEntries = selected.unmatched;
  } else {
    filtered = filterSnapshotsBySymbols(allSnapshots, symbols);
  }

  const errors = targetResults
    .filter(target => !target.success)
    .map(target => ({
      target_id: target.target_id,
      target_title: target.target_title,
      error: target.error,
    }));

  const failedSnapshots = filtered.snapshots.filter(snapshot => !snapshot.success).length;
  const publicSnapshots = filtered.snapshots.map(snapshot => {
    const { _symbol_identity, ...publicSnapshot } = snapshot;
    return publicSnapshot;
  });

  const missingHandles = workerSelection?.missing_handles || [];
  const missingGroups = workerSelection?.missing_groups || [];
  const workerSelectionComplete = !hasWorkerSelector
    || (missingHandles.length === 0
      && missingGroups.length === 0
      && unmatchedWorkerEntries.length === 0
      && filtered.snapshots.length === workerSelection.entries.length);

  const response = {
    success: targets.length > 0
      && filtered.missing.length === 0
      && (filtered.ambiguous?.length || 0) === 0
      && workerSelectionComplete
      && filtered.snapshots.length > 0
      && filtered.snapshots.every(snapshot => snapshot.success),
    mode: options.mode,
    bars_requested: options.bars,
    include_studies: options.includeStudies,
    study_filters: options.studyFilters,
    stale_after_ms: staleAfterMs,
    freshness_basis: 'source_timestamp_vs_dtv_retrieval',
    transport_turnaround_included: false,
    target_count: targets.length,
    chart_count: allSnapshots.length,
    returned_count: filtered.snapshots.length,
    failed_count: failedSnapshots,
    requested_symbols: Array.isArray(symbols) ? symbols : [],
    requested_handles: Array.isArray(handles) ? handles : [],
    requested_groups: Array.isArray(groups) ? groups : [],
    missing: filtered.missing,
    ambiguous_symbols: filtered.ambiguous || [],
    missing_handles: missingHandles,
    missing_groups: missingGroups,
    unmatched_worker_entries: unmatchedWorkerEntries,
    started_at: new Date(startedAt).toISOString(),
    completed_at: new Date().toISOString(),
    duration_ms: Date.now() - startedAt,
    snapshots: publicSnapshots,
    errors,
  };
  const errorCode = classifySnapshotFailure(response);
  if (errorCode) response.error_code = errorCode;
  // Instrumentation never affects a trading decision or snapshot availability.
  // The worker registry is only a mapping witness, not proof of a requesting client.
  try {
    const record = _usage_deps?.record || recordWorkerUsage;
    record({response, workerState:workerStatus({_deps:_worker_deps}), consumer,
      ...(_usage_deps ? {_deps:_usage_deps}: {})});
  } catch { /* telemetry is best-effort and always fail-open for data reads */ }
  return response;
}
