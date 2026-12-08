/**
 * Core data access logic.
 */
import { evaluate, evaluateAsync, KNOWN_PATHS, safeString } from '../connection.js';
import { waitForChartReady } from '../wait.js';
import { matchWatchlistSymbol } from './watchlist.js';
import { resolveQuoteSourceIdentity, matchesChartSeriesIdentity, requireRequestedQuoteIdentity, matchesRequestedQuoteIdentity } from './quote-identity.js';

const MAX_OHLCV_BARS = 500;
const MAX_TRADES = 20;
const OHLCV_PAGE_SIZE = 1000;
const OHLCV_MAX_PAGES = 8;
const OHLCV_PAGE_WAIT_MS = 1000;

function _resolveOhlcv(deps) {
  return {
    evaluate: deps?.evaluate || evaluate,
    delay: deps?.delay || ((ms) => new Promise(r => setTimeout(r, ms))),
  };
}

// Round to 8 dp — enough to kill float noise (29899.999999997 → 29900) without
// destroying precision on forex/crypto prices. The old 2-dp rounding flattened
// sub-cent levels to 0.00 (issue #77).
const roundPrice = (v) => (v == null ? null : Math.round(v * 1e8) / 1e8);
const CHART_API = KNOWN_PATHS.chartApi;
const BARS_PATH = KNOWN_PATHS.mainSeriesBars;

// Serializes getQuote() calls that mutate chart symbol so concurrent callers
// can't race over the shared chart state. JS is single-threaded but our
// awaits interleave; without this every parallel quote_get(symbol) would
// read whichever symbol the chart happened to be on at evaluate() time.
let _quoteLock = Promise.resolve();

// Shared page-context JS: locate the strategy data source. Strategies are
// identified by metaInfo().isTVScriptStrategy / is_strategy — NOT by
// is_price_study===false (that was the #48/#173/#181 bug: strategies actually
// have is_price_study===true, so the old check excluded every one). Falls
// back to any source exposing reportData/ordersData.
const FIND_STRATEGY_JS = `
  function _reportOf(s) {
    try { var rd = s.reportData(); if (rd && typeof rd.value === 'function') rd = rd.value(); return rd; } catch (e) { return null; }
  }
  function findStrategies() {
    var chart = ${CHART_API}._chartWidget;
    var sources = chart.model().model().dataSources();
    var strategies = [];
    for (var i = 0; i < sources.length; i++) {
      var s = sources[i], mi = null;
      try { mi = s.metaInfo ? s.metaInfo() : null; } catch (e) {}
      var isStrat = mi && (mi.isTVScriptStrategy || mi.is_strategy);
      if ((isStrat || typeof s.reportData === 'function') && typeof s.reportData === 'function') {
        strategies.push({ s: s, name: mi ? mi.description : null });
      }
    }
    return strategies;
  }
  // Returns { strat, report } — prefers a strategy whose report is actually
  // computed (the one selected in the Strategy Tester panel). With multiple
  // strategies on the chart, only the selected one has non-null reportData,
  // so returning the first strategy blindly reads the wrong (empty) one.
  function findStrategy() {
    var strategies = findStrategies();
    // Prefer one with a computed report (has .performance).
    for (var j = 0; j < strategies.length; j++) {
      var rd = _reportOf(strategies[j].s);
      if (rd && rd.performance) return { strat: strategies[j].s, report: rd, name: strategies[j].name, strategy_count: strategies.length };
    }
    // None computed — return the first so callers can hint "open the panel".
    if (strategies.length) return { strat: strategies[0].s, report: null, name: strategies[0].name, strategy_count: strategies.length };
    return null;
  }
  // TradingView never computes a report for a hidden strategy (crossed-out eye
  // in the legend), so a hidden one looks identical to "panel not opened yet".
  // Unhide any hidden strategies and report their names so callers can tell
  // the user what changed.
  function unhideStrategies() {
    var unhidden = [];
    var strategies = findStrategies();
    for (var i = 0; i < strategies.length; i++) {
      var s = strategies[i].s;
      try {
        var vis = null;
        try { vis = s.properties().visible.value(); } catch (e) {}
        if (vis !== false) continue;
        var done = false;
        try { s.properties().visible.setValue(true); done = true; } catch (e) {}
        if (!done) {
          try { var st = ${CHART_API}.getStudyById(s.id()); if (st) { st.setVisible(true); done = true; } } catch (e) {}
        }
        if (done) unhidden.push(strategies[i].name || 'strategy');
      } catch (e) {}
    }
    return unhidden;
  }
  // #209: TradingView keeps showing the previous report as "completed" for up
  // to ~1 s after a symbol, timeframe or input change, so a report counts only
  // once the main series and the strategy have both finished recalculating.
  function strategyReadiness() {
    var f = findStrategy();
    if (!f) return { state: 'no-strategy' };
    var s = f.strat, ser = null;
    try { ser = s.series(); } catch (e) {}
    try { if (ser && (ser.isLoading() || !ser.isCompleted())) return { state: 'pending', reason: 'series_loading' }; } catch (e) {}
    try { if (s.isLoading() || !s.isCompleted()) return { state: 'pending', reason: 'strategy_calculating' }; } catch (e) {}
    // Set right after setInputValues, before the recalculation starts.
    try { var m = s._studyModified; if (m && typeof m.value === 'function' ? m.value() : m) return { state: 'pending', reason: 'inputs_changed' }; } catch (e) {}
    if (!f.report || !f.report.performance) return { state: 'pending', reason: 'report_missing' };
    var sym = null, res = null;
    try { sym = ser.symbol(); res = ser.interval(); } catch (e) {}
    var token = [s.id(), s._turnaround, sym, res].join('|');
    return { state: 'ready', token: token, symbol: sym, resolution: res };
  }
  // Re-checks, in the same evaluation as the read, that the report is still
  // the one the settle wait accepted.
  function settledStrategy(expected) {
    var r = strategyReadiness();
    if (r.state !== 'ready' || r.token !== expected) return { error: 'Strategy report changed while reading (' + (r.reason || 'chart or inputs changed') + '). Retry.', error_code: 'STRATEGY_REPORT_CHANGED' };
    return { found: findStrategy(), chart: { symbol: r.symbol, resolution: r.resolution } };
  }
`;

function buildGraphicsJS(collectionName, mapKey, filter) {
  return `
    (function() {
      var chart = window.TradingViewApi._activeChartWidgetWV.value()._chartWidget;
      var model = chart.model();
      var sources = model.model().dataSources();
      var results = [];
      var filter = ${safeString(filter || '')};
      for (var si = 0; si < sources.length; si++) {
        var s = sources[si];
        if (!s.metaInfo) continue;
        try {
          var meta = s.metaInfo();
          var name = meta.description || meta.shortDescription || '';
          if (!name) continue;
          if (filter && name.indexOf(filter) === -1) continue;
          var g = s._graphics;
          if (!g || !g._primitivesCollection) continue;
          var pc = g._primitivesCollection;
          var items = [];
          try {
            var outer = pc.${collectionName};
            if (outer) {
              var inner = outer.get('${mapKey}');
              if (inner) {
                var coll = inner.get(false);
                if (coll && coll._primitivesDataById && coll._primitivesDataById.size > 0) {
                  coll._primitivesDataById.forEach(function(v, id) { items.push({id: id, raw: v}); });
                }
              }
            }
          } catch(e) {}
          if (items.length === 0 && '${collectionName}' === 'dwgtablecells') {
            try {
              var tcOuter = pc.dwgtablecells;
              if (tcOuter) {
                var tcColl = tcOuter.get('tableCells');
                if (tcColl && tcColl._primitivesDataById && tcColl._primitivesDataById.size > 0) {
                  tcColl._primitivesDataById.forEach(function(v, id) { items.push({id: id, raw: v}); });
                }
              }
            } catch(e) {}
          }
          if (items.length > 0) results.push({name: name, count: items.length, items: items});
        } catch(e) {}
      }
      return results;
    })()
  `;
}

export async function getOhlcv({ count, summary, _deps } = {}) {
  const { evaluate: run, delay } = _resolveOhlcv(_deps);
  const requested = Math.max(1, Math.floor(Number(count) || 100));
  const limit = Math.min(requested, MAX_OHLCV_BARS);

  let pagesLoaded = 0;
  for (let page = 0; page < OHLCV_MAX_PAGES; page++) {
    const state = await run(`
      (function() {
        try {
          var series = ${CHART_API}._chartWidget.model().mainSeries();
          var bars = series.bars();
          var more = true;
          try { more = series.requestMoreDataAvailable(); } catch (e) {}
          return { size: bars.size(), more: more !== false };
        } catch (e) { return { error: e.message }; }
      })()
    `);
    if (!state || state.error || state.size >= limit || !state.more) break;

    const before = state.size;
    await run(`
      (function() {
        var series = ${CHART_API}._chartWidget.model().mainSeries();
        var result = series.requestMoreData(${OHLCV_PAGE_SIZE});
        return result && typeof result.then === 'function' ? result.then(function(){ return true; }) : true;
      })()
    `, { awaitPromise: true });

    pagesLoaded++;
    let grew = false;
    const deadline = Date.now() + OHLCV_PAGE_WAIT_MS;
    while (Date.now() < deadline) {
      await delay(100);
      const size = await run(`
        (function() {
          try { return ${CHART_API}._chartWidget.model().mainSeries().bars().size(); }
          catch (e) { return -1; }
        })()
      `);
      if (size > before) { grew = true; break; }
    }
    if (!grew) break;
  }

  let data;
  try {
    data = await run(`
      (function() {
        var chart = ${CHART_API};
        var series = chart._chartWidget.model().mainSeries();
        var bars = series && series.bars ? series.bars() : null;
        if (!bars || typeof bars.lastIndex !== 'function') return null;
        var result = [];
        var end = bars.lastIndex();
        var start = Math.max(bars.firstIndex(), end - ${limit} + 1);
        for (var i = start; i <= end; i++) {
          var v = bars.valueAt(i);
          if (v) result.push({time: v[0], open: v[1], high: v[2], low: v[3], close: v[4], volume: v[5] || 0});
        }
        var symbol = null, resolution = null, sourceSymbol = null;
        try { symbol = chart.symbol(); resolution = chart.resolution(); } catch (e) {}
        try { sourceSymbol = series.symbol(); } catch (e) {}
        return {bars: result, total_bars: bars.size(), symbol: symbol, source_symbol: sourceSymbol, resolution: resolution, source: 'direct_bars'};
      })()
    `);
  } catch { data = null; }

  if (!data?.bars?.length) throw new Error('Could not extract OHLCV data. The chart may still be loading.');
  if (!matchesChartSeriesIdentity(data.symbol, data.source_symbol)) {
    throw new Error('OHLCV_SOURCE_MISMATCH: chart ' + String(data.symbol) +
      ' is not the loaded series ' + String(data.source_symbol));
  }

  const meta = {
    symbol: data.symbol ?? null,
    source_symbol: data.source_symbol,
    source_symbol_verified: true,
    observation_time: data.bars.at(-1)?.time ?? null,
    observation_time_semantics: 'chart_bar_time_not_release_time',
    resolution: data.resolution ?? null,
    requested,
    bar_count: data.bars.length,
    total_available: data.total_bars,
    truncated: data.bars.length < requested,
    pages_loaded: pagesLoaded,
    ...(requested > MAX_OHLCV_BARS && { note: `count capped at ${MAX_OHLCV_BARS} bars per call` }),
  };

  if (summary) {
    const bars = data.bars;
    const highs = bars.map(b => b.high);
    const lows = bars.map(b => b.low);
    const volumes = bars.map(b => b.volume);
    const first = bars[0];
    const last = bars[bars.length - 1];
    return {
      success: true, ...meta,
      period: { from: first.time, to: last.time },
      open: first.open, close: last.close,
      high: Math.max(...highs), low: Math.min(...lows),
      range: roundPrice(Math.max(...highs) - Math.min(...lows)),
      change: roundPrice(last.close - first.open),
      change_pct: Math.round(((last.close - first.open) / first.open) * 10000) / 100 + '%',
      avg_volume: Math.round(volumes.reduce((a, b) => a + b, 0) / volumes.length),
      last_5_bars: bars.slice(-5),
    };
  }

  return { success: true, ...meta, source: data.source, bars: data.bars };
}

export async function getIndicator({ entity_id }) {
  const data = await evaluate(`
    (function() {
      var api = ${CHART_API};
      var study = api.getStudyById(${safeString(entity_id)});
      if (!study) return { error: 'Study not found: ' + ${safeString(entity_id)} };
      var result = { name: null, inputs: null, visible: null };
      try { result.visible = study.isVisible(); } catch(e) {}
      try { result.inputs = study.getInputValues(); } catch(e) { result.inputs_error = e.message; }
      return result;
    })()
  `);

  if (data?.error) throw new Error(data.error);

  let inputs = data?.inputs;
  if (Array.isArray(inputs)) {
    inputs = inputs.filter(inp => {
      if (inp.id === 'text' && typeof inp.value === 'string' && inp.value.length > 200) return false;
      if (typeof inp.value === 'string' && inp.value.length > 500) return false;
      return true;
    });
  }
  return { success: true, entity_id, visible: data?.visible, inputs };
}

// #173: TradingView doesn't compute strategy report/orders until the Strategy
// Tester panel is opened — and never computes one for a hidden strategy.
// Ensure the panel is open (via bottomWidgetBar), unhide any hidden
// strategies, and wait until the report is settled for the current chart and
// inputs (#209): the same readiness token seen twice, settleMs apart.
// Returns { status: ready|no-strategy|timeout, token, reason, unhidden }.
async function ensureStrategyTesterReady({ maxWaitMs = 20000, settleMs = 750, _deps } = {}) {
  const run = _deps?.evaluate || evaluate;
  const sleep = _deps?.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  const now = _deps?.now || Date.now;
  const unhidden = await run(`
    (function() {
      ${FIND_STRATEGY_JS}
      try {
        var bwb = window.TradingView && window.TradingView.bottomWidgetBar;
        if (bwb && typeof bwb.showWidget === 'function') bwb.showWidget('backtesting');
      } catch (e) {}
      return unhideStrategies();
    })()
  `);
  const deadline = now() + maxWaitMs;
  let token = null, since = 0, reason = null;
  while (now() < deadline) {
    const r = await run(`(function() { ${FIND_STRATEGY_JS} return strategyReadiness(); })()`);
    if (r?.state === 'no-strategy') return { status: 'no-strategy', token: null, reason: null, unhidden: unhidden || [] };
    if (r?.state === 'ready' && r.token === token) {
      if (now() - since >= settleMs) return { status: 'ready', token, reason: null, unhidden: unhidden || [] };
    } else if (r?.state === 'ready') {
      token = r.token; since = now();
    } else {
      token = null; reason = r?.reason || 'unknown';
    }
    await sleep(250);
  }
  return { status: 'timeout', token: null, reason: reason || 'not_settled', unhidden: unhidden || [] };
}

// Fail closed instead of reading a report that may belong to an earlier
// symbol, timeframe or input set (#209).
function strategyNotReady(ready, empty) {
  if (ready.status === 'ready') return null;
  const error = ready.status === 'no-strategy'
    ? 'No strategy found on chart. Add a strategy first (e.g. indicator_add with a "... Strategy" script).'
    : `Strategy report is not settled for the current chart and inputs (${ready.reason}). Retry when the Strategy Tester has finished recalculating.`;
  return { success: false, ...empty, error, error_code: ready.status === 'no-strategy' ? 'NO_STRATEGY' : 'STRATEGY_REPORT_NOT_READY',
    ...(ready.unhidden.length && { unhidden_strategies: ready.unhidden }) };
}

export async function getStrategyResults({ _deps } = {}) {
  const run = _deps?.evaluate || evaluate;
  const ready = await ensureStrategyTesterReady({ _deps });
  const notReady = strategyNotReady(ready, { metric_count: 0, metrics: {} });
  if (notReady) return notReady;
  const results = await run(`
    (function() {
      ${FIND_STRATEGY_JS}
      try {
        var settled = settledStrategy(${safeString(ready.token)});
        if (settled.error) return {metrics: {}, source: 'internal_api', error: settled.error, error_code: settled.error_code};
        var found = settled.found;
        var rd = found.report;
        var perf = rd.performance;
        var all = perf.all || {};
        // Headline metrics, named to match the Strategy Tester "Key stats".
        var metrics = {
          net_profit: all.netProfit,
          net_profit_percent: all.netProfitPercent,
          gross_profit: all.grossProfit,
          gross_loss: all.grossLoss,
          profit_factor: all.profitFactor,
          max_drawdown: perf.maxStrategyDrawDown,
          max_drawdown_percent: perf.maxStrategyDrawDownPercent,
          total_trades: (all.numberOfWiningTrades || 0) + (all.numberOfLosingTrades || 0),
          winning_trades: all.numberOfWiningTrades,
          losing_trades: all.numberOfLosingTrades,
          percent_profitable: all.percentProfitable,
          avg_trade: all.avgTrade,
          largest_win: all.largestWinTrade,
          largest_loss: all.largestLosTrade,
          commission_paid: all.commissionPaid,
          sharpe_ratio: perf.sharpeRatio,
          sortino_ratio: perf.sortinoRatio,
          buy_hold_return: perf.buyHoldReturn,
          open_pl: perf.openPL
        };
        var clean = {};
        for (var k in metrics) { if (metrics[k] !== null && metrics[k] !== undefined) clean[k] = metrics[k]; }
        var currency = rd.currency || null;
        return {metrics: clean, currency: currency, strategy: found.name, chart: settled.chart, source: 'internal_api'};
      } catch(e) { return {metrics: {}, source: 'internal_api', error: e.message}; }
    })()
  `);
  return {
    success: Object.keys(results?.metrics || {}).length > 0,
    metric_count: Object.keys(results?.metrics || {}).length,
    strategy: results?.strategy, currency: results?.currency, chart: results?.chart, source: results?.source,
    metrics: results?.metrics || {},
    ...(ready.unhidden.length && { unhidden_strategies: ready.unhidden, note: 'Strategy was hidden on the chart; it was made visible so the report could compute.' }),
    error: results?.error, error_code: results?.error_code,
  };
}

export async function getTrades({ max_trades, _deps } = {}) {
  const run = _deps?.evaluate || evaluate;
  const limit = Math.min(max_trades || 20, MAX_TRADES);
  const ready = await ensureStrategyTesterReady({ _deps });
  const notReady = strategyNotReady(ready, { trade_count: 0, total_orders: 0, trades: [] });
  if (notReady) return notReady;
  const trades = await run(`
    (function() {
      ${FIND_STRATEGY_JS}
      try {
        var settled = settledStrategy(${safeString(ready.token)});
        if (settled.error) return {trades: [], source: 'internal_api', error: settled.error, error_code: settled.error_code};
        var strat = settled.found.strat;
        var orders = strat.ordersData(); if (orders && typeof orders.value === 'function') orders = orders.value();
        if (!orders || !Array.isArray(orders)) return {trades: [], source: 'internal_api', total_orders: 0, error: 'Strategy orders not computed yet. Open the Strategy Tester panel (ui_open_panel strategy-tester) and retry.'};
        var total = orders.length;
        // Return the most RECENT orders (tail) — that's what a trader wants to see.
        var start = Math.max(0, total - ${limit});
        var result = [];
        for (var t = start; t < total; t++) {
          var o = orders[t];
          if (typeof o === 'object' && o !== null) {
            // Map TradingView's terse order keys to readable names.
            result.push({
              id: o.id,
              type: o.tp,
              side: o.b ? 'buy' : 'sell',
              entry: o.e,
              price: o.p,
              qty: o.q,
              time_index: o.tm
            });
          }
        }
        return {trades: result, total_orders: total, chart: settled.chart, source: 'internal_api'};
      } catch(e) { return {trades: [], source: 'internal_api', error: e.message}; }
    })()
  `);
  return {
    success: (trades?.trades?.length || 0) > 0,
    trade_count: trades?.trades?.length || 0, total_orders: trades?.total_orders ?? 0,
    chart: trades?.chart, source: trades?.source, trades: trades?.trades || [],
    ...(ready.unhidden.length && { unhidden_strategies: ready.unhidden, note: 'Strategy was hidden on the chart; it was made visible so orders could compute.' }),
    error: trades?.error, error_code: trades?.error_code,
  };
}

export async function getEquity({ _deps } = {}) {
  const run = _deps?.evaluate || evaluate;
  const ready = await ensureStrategyTesterReady({ _deps });
  const notReady = strategyNotReady(ready, { data_points: 0, data: [] });
  if (notReady) return notReady;
  const equity = await run(`
    (function() {
      ${FIND_STRATEGY_JS}
      try {
        var settled = settledStrategy(${safeString(ready.token)});
        if (settled.error) return {data: [], source: 'internal_api', error: settled.error, error_code: settled.error_code};
        var rd = settled.found.report;
        // buyHold is the per-bar account curve; the equity curve is built from
        // filledOrders' cumulative P&L in reportData.
        var curve = rd.equity || rd.equityChart || null;
        if (Array.isArray(curve)) return {data: curve, source: 'internal_api'};
        if (Array.isArray(rd.buyHold)) {
          return {data: [], buy_hold_points: rd.buyHold.length, source: 'internal_api',
                  note: 'Per-bar equity curve not exposed directly; buyHold baseline has ' + rd.buyHold.length + ' points. Use data_get_strategy_results for summary P&L.'};
        }
        return {data: [], source: 'internal_api', note: 'Equity curve not available via API; use data_get_strategy_results.'};
      } catch(e) { return {data: [], source: 'internal_api', error: e.message}; }
    })()
  `);
  return {
    success: (equity?.data?.length || 0) > 0,
    data_points: equity?.data?.length || 0, source: equity?.source, data: equity?.data || [],
    buy_hold_points: equity?.buy_hold_points, note: equity?.note,
    ...(ready.unhidden.length && { unhidden_strategies: ready.unhidden }),
    error: equity?.error, error_code: equity?.error_code,
  };
}

export async function getQuote({ symbol } = {}, _deps = {}) {
  // Serialize: chained on _quoteLock so parallel callers run one after another.
  // Catch on the lock chain prevents a single failure from poisoning the chain.
  const run = _quoteLock.then(() => _getQuoteInternal({ symbol }, _deps));
  _quoteLock = run.then(() => {}, () => {});
  return run;
}

async function _getQuoteInternal({ symbol } = {}, deps = {}) {
  const read = deps.evaluate || evaluate;
  const runAsync = deps.evaluateAsync || evaluateAsync;
  const waitReady = deps.waitForChartReady || waitForChartReady;
  const requested = (symbol || '').toString().trim();
  let originalSymbol = null;
  let needsRestore = false;

  async function switchAndWait(target) {
    await runAsync(`
      (function() {
        var chart = ${CHART_API};
        return new Promise(function(resolve) {
          chart.setSymbol(${safeString(target)}, {});
          setTimeout(resolve, 500);
        });
      })()
    `);
    return await waitReady(target);
  }

  try {
    if (requested) {
      originalSymbol = await read(`${CHART_API}.symbol()`);
      if (typeof originalSymbol !== 'string' || !originalSymbol.trim()) {
        throw new Error('QUOTE_ORIGINAL_SYMBOL_UNVERIFIED: refusing chart switch');
      }
      const currentMatch = matchWatchlistSymbol(requested, [originalSymbol]);
      if (!currentMatch.matched) {
        // Mark restoration necessary before dispatch: CDP can fail after mutation.
        needsRestore = true;
        if (!await switchAndWait(requested)) {
          throw new Error('QUOTE_LOAD_TIMEOUT: requested chart did not become ready');
        }
      }
    }
    const data = await read(`
      (function() {
        var retrievedAtMs = Date.now();
        var api = null;
        try {
          var exposed = window._exposed_chartWidgetCollection;
          if (exposed && exposed.activeChartWidget && typeof exposed.activeChartWidget.value === 'function') {
            api = exposed.activeChartWidget.value();
          }
        } catch(e) {}
        if (!api) api = ${CHART_API};
        var sym = '';
        try { sym = api.symbol(); } catch(e) {}
        if (!sym) { try { sym = api.symbolExt().symbol; } catch(e) {} }
        var ext = {};
        try { ext = api.symbolExt() || {}; } catch(e) {}
        var bars = ${BARS_PATH};
        var quote = { retrieved_at_ms: retrievedAtMs };

        if (bars && typeof bars.lastIndex === 'function') {
          var bar = bars.valueAt(bars.lastIndex());
          if (bar) {
            quote.time = bar[0];
            quote.open = bar[1];
            quote.high = bar[2];
            quote.low = bar[3];
            quote.close = bar[4];
            quote.last = bar[4];
            quote.volume = bar[5] || 0;
          }
        }

        var series = null;
        try {
          var model = api.model ? api.model() : null;
          series = model && model.mainSeries ? model.mainSeries() : null;
          if (!series && api._chartWidget && api._chartWidget.model) {
            series = api._chartWidget.model().mainSeries();
          }
        } catch(e) {}

        // Use the source identity on the *same main series* as the quote
        // provider. api.symbol() is reactive on some TradingView builds,
        // and must never be serialized as an instrument identifier.
        var sourceSeriesSymbol = null, sourceInfo = {};
        if (series) {
          try {
            var candidate = series.symbol ? series.symbol() : null;
            if (typeof candidate === 'string') sourceSeriesSymbol = candidate;
          } catch(e) {}
          try {
            sourceInfo = series.symbolInfo ? series.symbolInfo() : {};
            if (sourceInfo && typeof sourceInfo.value === 'function') {
              sourceInfo = sourceInfo.value();
            }
            if (!sourceInfo || typeof sourceInfo !== 'object') sourceInfo = {};
          } catch(e) { sourceInfo = {}; }
        }
        quote._symbol_candidates = {
          series_symbol: sourceSeriesSymbol,
          info_full_name: typeof sourceInfo.full_name === 'string' ? sourceInfo.full_name : null,
          info_pro_name: typeof sourceInfo.pro_name === 'string' ? sourceInfo.pro_name : null,
          chart_symbol: typeof sym === 'string' ? sym : null,
        };

        var live = {};
        if (series) {
          try {
            var provider = series.quotesProvider ? series.quotesProvider() : null;
            var watched = provider && provider.quotes ? provider.quotes() : null;
            live = watched && typeof watched.value === 'function' ? watched.value() : {};
          } catch(e) {}
          if (!live || typeof live !== 'object' || Object.keys(live).length === 0) {
            try { live = series.quotes ? series.quotes() : {}; } catch(e) { live = {}; }
          }
        }
        if (!live || typeof live !== 'object') live = {};

        function finite(value) {
          return typeof value === 'number' && isFinite(value) ? value : null;
        }

        var lastPrice = finite(live.last_price);
        if (lastPrice == null) lastPrice = finite(live.lp);
        if (lastPrice != null) quote.last = lastPrice;

        var bid = finite(live.bid);
        var ask = finite(live.ask);
        if (bid != null) quote.bid = bid;
        if (ask != null) quote.ask = ask;
        if (finite(live.bid_size) != null) quote.bid_size = finite(live.bid_size);
        if (finite(live.ask_size) != null) quote.ask_size = finite(live.ask_size);
        if (bid != null && ask != null) {
          quote.spread = ask - bid;
          var mid = (ask + bid) / 2;
          quote.spread_bps = mid ? (ask - bid) / mid * 10000 : null;
        }

        if (finite(live.change) != null) quote.change = finite(live.change);
        if (finite(live.change_percent) != null) quote.change_percent = finite(live.change_percent);
        if (finite(live.volume) != null) quote.volume = finite(live.volume);

        var lpTime = finite(live.lp_time);
        quote.source_timestamp = lpTime;
        quote.source_timestamp_ms = lpTime == null ? null : lpTime * 1000;
        quote.age_at_retrieval_ms = lpTime == null ? null : Math.max(0, retrievedAtMs - lpTime * 1000);

        quote.rtc = finite(live.rtc);
        var rtcTime = finite(live.rtc_time);
        quote.rtc_timestamp = rtcTime;
        quote.rtc_timestamp_ms = rtcTime == null ? null : rtcTime * 1000;
        quote.rtc_age_at_retrieval_ms = rtcTime == null ? null : Math.max(0, retrievedAtMs - rtcTime * 1000);

        quote.update_mode = live.update_mode == null ? null : String(live.update_mode);
        quote.current_session = live.current_session == null ? null : String(live.current_session);

        var isDelay = null;
        if (series) {
          try {
            var updateModel = series.dataUpdatedModeModel ? series.dataUpdatedModeModel() : null;
            if (updateModel && typeof updateModel.isDelay === 'function') isDelay = !!updateModel.isDelay();
          } catch(e) {}
          if (!quote.current_session) {
            try { quote.current_session = series.currentSession ? series.currentSession() : null; } catch(e) {}
          }
        }
        quote.is_delay = isDelay;
        quote.realtime_status = isDelay === true
          ? 'delayed'
          : (isDelay === false || String(quote.update_mode || '').toLowerCase() === 'streaming'
            ? 'realtime'
            : 'unknown');
        quote.source = Object.keys(live).length ? 'resident_quote_state' : 'current_bar_fallback';
        quote.freshness_basis = 'source_timestamp_vs_dtv_retrieval';
        quote.transport_turnaround_included = false;

        if (ext.description) quote.description = ext.description;
        if (ext.exchange) quote.exchange = ext.exchange;
        if (ext.type) quote.type = ext.type;
        return quote;
      })()
    `);
    if (!data || (!data.last && !data.close)) throw new Error('Could not retrieve quote. The chart may still be loading.');
    const proof = resolveQuoteSourceIdentity(data._symbol_candidates);
    // A reactive chart label can advance before its resident source changes.
    // Fail closed instead of returning the previous instrument's price as a
    // successful quote, even if a mismatch flag would be visible to a caller.
    requireRequestedQuoteIdentity(requested, proof.symbol);
    const { _symbol_candidates, ...publicQuote } = data;
    return {
      success: true, ...publicQuote, ...proof,
      requested_symbol: requested || null,
      requested_symbol_matches_source: requested
        ? matchesRequestedQuoteIdentity(requested, proof.symbol)
        : null,
    };
  } finally {
    if (needsRestore) {
      try {
        if (!await switchAndWait(originalSymbol)) {
          throw new Error('Original chart did not become ready');
        }
      } catch (cause) {
        throw new Error('QUOTE_RESTORE_FAILED: original chart restoration is unverified', { cause });
      }
    }
  }
}

export async function getDepth() {
  const data = await evaluate(`
    (function() {
      var domPanel = document.querySelector('[class*="depth"]')
        || document.querySelector('[class*="orderBook"]')
        || document.querySelector('[class*="dom-"]')
        || document.querySelector('[class*="DOM"]')
        || document.querySelector('[data-name="dom"]');
      if (!domPanel) return { found: false, error: 'DOM / Depth of Market panel not found.' };
      var bids = [], asks = [];
      var rows = domPanel.querySelectorAll('[class*="row"], tr');
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        var priceEl = row.querySelector('[class*="price"]');
        var sizeEl = row.querySelector('[class*="size"], [class*="volume"], [class*="qty"]');
        if (!priceEl) continue;
        var price = parseFloat(priceEl.textContent.replace(/[^0-9.\\-]/g, ''));
        var size = sizeEl ? parseFloat(sizeEl.textContent.replace(/[^0-9.\\-]/g, '')) : 0;
        if (isNaN(price)) continue;
        var rowClass = row.className || '';
        var rowHTML = row.innerHTML || '';
        if (/bid|buy/i.test(rowClass) || /bid|buy/i.test(rowHTML)) bids.push({ price, size });
        else if (/ask|sell/i.test(rowClass) || /ask|sell/i.test(rowHTML)) asks.push({ price, size });
        else if (i < rows.length / 2) asks.push({ price, size });
        else bids.push({ price, size });
      }
      if (bids.length === 0 && asks.length === 0) {
        var cells = domPanel.querySelectorAll('[class*="cell"], td');
        var prices = [];
        cells.forEach(function(c) { var val = parseFloat(c.textContent.replace(/[^0-9.\\-]/g, '')); if (!isNaN(val) && val > 0) prices.push(val); });
        if (prices.length > 0) return { found: true, raw_values: prices.slice(0, 50), bids: [], asks: [], note: 'Could not classify bid/ask levels.' };
      }
      bids.sort(function(a, b) { return b.price - a.price; });
      asks.sort(function(a, b) { return a.price - b.price; });
      var spread = null;
      if (asks.length > 0 && bids.length > 0) spread = +(asks[0].price - bids[0].price).toFixed(6);
      return { found: true, bids: bids, asks: asks, spread: spread };
    })()
  `);

  if (!data || !data.found) throw new Error(data?.error || 'DOM panel not found.');
  return { success: true, bid_levels: data.bids?.length || 0, ask_levels: data.asks?.length || 0, spread: data.spread, bids: data.bids || [], asks: data.asks || [], raw_values: data.raw_values, note: data.note };
}

export async function getStudyValues() {
  const data = await evaluate(`
    (function() {
      var chart = window.TradingViewApi._activeChartWidgetWV.value()._chartWidget;
      var model = chart.model();
      var sources = model.model().dataSources();
      var results = [];
      for (var si = 0; si < sources.length; si++) {
        var s = sources[si];
        if (!s.metaInfo) continue;
        try {
          var meta = s.metaInfo();
          var name = meta.description || meta.shortDescription || '';
          if (!name) continue;
          var values = {};
          try {
            var dwv = s.dataWindowView();
            if (dwv) {
              var items = dwv.items();
              if (items) {
                for (var i = 0; i < items.length; i++) {
                  var item = items[i];
                  if (item._value && item._value !== '∅' && item._title) values[item._title] = item._value;
                }
              }
            }
          } catch(e) {}
          // Include id + inputs so multiple instances of the same indicator
          // (e.g. two EMAs with different lengths) are distinguishable (#143).
          var id = null;
          try { id = s.id ? s.id() : null; } catch(e) {}
          var inputs = null;
          try { var ip = s.inputs ? s.inputs() : null; if (ip && Object.keys(ip).length) inputs = ip; } catch(e) {}
          if (Object.keys(values).length > 0) results.push({ id: id, name: name, inputs: inputs, values: values });
        } catch(e) {}
      }
      return results;
    })()
  `);
  return { success: true, study_count: data?.length || 0, studies: data || [] };
}

export async function getPineLines({ study_filter, verbose } = {}) {
  const filter = study_filter || '';
  const raw = await evaluate(buildGraphicsJS('dwglines', 'lines', filter));
  if (!raw || raw.length === 0) return { success: true, study_count: 0, studies: [] };

  const studies = raw.map(s => {
    const hLevels = [];
    const seen = {};
    const allLines = [];
    for (const item of s.items) {
      const v = item.raw;
      const y1 = roundPrice(v.y1);
      const y2 = roundPrice(v.y2);
      if (verbose) allLines.push({ id: item.id, y1, y2, x1: v.x1, x2: v.x2, horizontal: v.y1 === v.y2, style: v.st, width: v.w, color: v.ci });
      if (y1 != null && v.y1 === v.y2 && !seen[y1]) { hLevels.push(y1); seen[y1] = true; }
    }
    hLevels.sort((a, b) => b - a);
    const result = { name: s.name, total_lines: s.count, horizontal_levels: hLevels };
    if (verbose) result.all_lines = allLines;
    return result;
  });
  return { success: true, study_count: studies.length, studies };
}

export async function getPineLabels({ study_filter, max_labels, verbose } = {}) {
  const filter = study_filter || '';
  const raw = await evaluate(buildGraphicsJS('dwglabels', 'labels', filter));
  if (!raw || raw.length === 0) return { success: true, study_count: 0, studies: [] };

  const limit = max_labels || 50;
  const studies = raw.map(s => {
    let labels = s.items.map(item => {
      const v = item.raw;
      const text = v.t || '';
      const price = roundPrice(v.y);
      if (verbose) return { id: item.id, text, price, x: v.x, yloc: v.yl, size: v.sz, textColor: v.tci, color: v.ci };
      return { text, price };
    }).filter(l => l.text || l.price != null);
    if (labels.length > limit) labels = labels.slice(-limit);
    return { name: s.name, total_labels: s.count, showing: labels.length, labels };
  });
  return { success: true, study_count: studies.length, studies };
}

export async function getPineTables({ study_filter } = {}) {
  const filter = study_filter || '';
  const raw = await evaluate(buildGraphicsJS('dwgtablecells', 'tableCells', filter));
  if (!raw || raw.length === 0) return { success: true, study_count: 0, studies: [] };

  const studies = raw.map(s => {
    const tables = {};
    for (const item of s.items) {
      const v = item.raw;
      const tid = v.tid || 0;
      if (!tables[tid]) tables[tid] = {};
      if (!tables[tid][v.row]) tables[tid][v.row] = {};
      tables[tid][v.row][v.col] = v.t || '';
    }
    const tableList = Object.entries(tables).map(([tid, rows]) => {
      const rowNums = Object.keys(rows).map(Number).sort((a, b) => a - b);
      const formatted = rowNums.map(rn => {
        const cols = rows[rn];
        const colNums = Object.keys(cols).map(Number).sort((a, b) => a - b);
        return colNums.map(cn => cols[cn]).filter(Boolean).join(' | ');
      }).filter(Boolean);
      return { rows: formatted };
    });
    return { name: s.name, tables: tableList };
  });
  return { success: true, study_count: studies.length, studies };
}

export async function getPineBoxes({ study_filter, verbose } = {}) {
  const filter = study_filter || '';
  const raw = await evaluate(buildGraphicsJS('dwgboxes', 'boxes', filter));
  if (!raw || raw.length === 0) return { success: true, study_count: 0, studies: [] };

  const studies = raw.map(s => {
    const zones = [];
    const seen = {};
    const allBoxes = [];
    for (const item of s.items) {
      const v = item.raw;
      const high = v.y1 != null && v.y2 != null ? roundPrice(Math.max(v.y1, v.y2)) : null;
      const low = v.y1 != null && v.y2 != null ? roundPrice(Math.min(v.y1, v.y2)) : null;
      if (verbose) allBoxes.push({ id: item.id, high, low, x1: v.x1, x2: v.x2, borderColor: v.c, bgColor: v.bc });
      if (high != null && low != null) { const key = high + ':' + low; if (!seen[key]) { zones.push({ high, low }); seen[key] = true; } }
    }
    zones.sort((a, b) => b.high - a.high);
    const result = { name: s.name, total_boxes: s.count, zones };
    if (verbose) result.all_boxes = allBoxes;
    return result;
  });
  return { success: true, study_count: studies.length, studies };
}
