import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createMutationLock } from '../src/core/topology-lock.js';
import {
  readTarget,
  normalizeSnapshotOptions,
  realtimeStatusFromDelay,
  realtimeStatusFromQuote,
  ageMsFromEpochSeconds,
  freshnessFromAge,
  activeRealtimePaneCount,
  filterSnapshotsBySymbols,
  selectSnapshotsForWorkerEntries,
  requiredStudiesPresent,
  classifySnapshotFailure,
  classifySnapshotException,
} from '../src/core/realtime.js';

const target = { id: 'stalled-chart', url: 'https://www.tradingview.com/chart/test/' };
const snapshotOptions = normalizeSnapshotOptions();
const never = () => new Promise(() => {});

function snapshotClient() {
  return {
    Runtime: {
      enable: async () => {},
      evaluate: async () => ({ result: { value: { panes: [{ success: true }] } } }),
    },
    close: async () => {},
  };
}

for (const phase of ['attach', 'enable', 'evaluate']) {
  test(`snapshot releases the topology lock after stalled CDP ${phase}`, { timeout: 2000 }, async () => {
    const lock = createMutationLock();
    const client = snapshotClient();
    let closed = false;
    client.close = async () => { closed = true; };
    if (phase !== 'attach') client.Runtime[phase] = never;
    const snapshot = lock.run('realtime_snapshot', () => readTarget(target, snapshotOptions, {
      connect: phase === 'attach' ? never : async () => client,
      timeoutMs: 20,
    }));
    const launch = lock.run('tv_launch', async () => 'launch reached');
    const result = await snapshot;
    assert.equal(result.success, false);
    assert.match(result.error, /timed out/);
    assert.deepEqual(result.panes, []);
    assert.equal(closed, phase !== 'attach');
    assert.equal(await launch, 'launch reached');
    assert.equal(lock.status().locked, false);
  });
}

test('late CDP attachment is closed without reading after the lock is released', { timeout: 2000 }, async () => {
  let finishAttach;
  let closed = false;
  let enabled = false;
  const client = snapshotClient();
  client.close = async () => { closed = true; };
  client.Runtime.enable = async () => { enabled = true; };
  const result = await readTarget(target, snapshotOptions, {
    connect: () => new Promise(resolve => { finishAttach = resolve; }),
    timeoutMs: 20,
  });
  assert.equal(result.success, false);
  finishAttach(client);
  await nextTurn();
  assert.equal(closed, true);
  assert.equal(enabled, false);
});

test('stalled CDP close terminates the socket before the next lock holder runs', { timeout: 2000 }, async () => {
  const lock = createMutationLock();
  const client = snapshotClient();
  let terminated = false;
  client.close = never;
  client._ws = { terminate: () => { terminated = true; } };
  const snapshot = lock.run('realtime_snapshot', () => readTarget(target, snapshotOptions, {
    connect: async () => client,
    closeTimeoutMs: 20,
  }));
  const next = lock.run('tv_launch', async () => assert.equal(terminated, true));
  assert.equal((await snapshot).success, true);
  await next;
  assert.equal(lock.status().locked, false);
});

test('successful snapshot closes its CDP client and preserves pane identity', async () => {
  const client = snapshotClient();
  let closed = false;
  client.close = async () => { closed = true; };
  const result = await readTarget(target, snapshotOptions, { connect: async () => client });
  assert.equal(result.success, true);
  assert.equal(closed, true);
  assert.equal(result.chart_id, 'test');
  assert.equal(result.panes[0].target_id, target.id);
  assert.equal(result.panes[0].chart_id, 'test');
});

test('snapshot options use compact fast defaults', () => {
  assert.deepEqual(normalizeSnapshotOptions({}), {
    mode: 'fast',
    bars: 1,
    includeStudies: false,
    studyFilters: [],
  });
});

test('decision mode enables recent bars and study values by default', () => {
  assert.deepEqual(normalizeSnapshotOptions({ mode: 'decision' }), {
    mode: 'decision',
    bars: 12,
    includeStudies: true,
    studyFilters: [],
  });
});

test('snapshot options validate bar bounds and mode', () => {
  assert.throws(() => normalizeSnapshotOptions({ bars: 0 }), /bars must be/);
  assert.throws(() => normalizeSnapshotOptions({ bars: 101 }), /bars must be/);
  assert.throws(() => normalizeSnapshotOptions({ mode: 'other' }), /mode must be/);
});

test('realtime status is only inferred when TradingView exposes numeric delay', () => {
  assert.equal(realtimeStatusFromDelay(0), 'realtime');
  assert.equal(realtimeStatusFromDelay(15), 'delayed');
  assert.equal(realtimeStatusFromDelay(null), 'unknown');
  assert.equal(realtimeStatusFromDelay(undefined), 'unknown');
});

test('resident quote realtime status prefers TradingView live mode signals', () => {
  assert.equal(realtimeStatusFromQuote({ is_delay: false }), 'realtime');
  assert.equal(realtimeStatusFromQuote({ update_mode: 'streaming' }), 'realtime');
  assert.equal(realtimeStatusFromQuote({ is_delay: true, update_mode: 'streaming' }), 'delayed');
  assert.equal(realtimeStatusFromQuote({ delay_minutes: 15 }), 'delayed');
  assert.equal(realtimeStatusFromQuote({}), 'unknown');
});

test('quote age converts TradingView epoch seconds to retrieval milliseconds', () => {
  assert.equal(ageMsFromEpochSeconds(1000, 1002500), 2500);
  assert.equal(ageMsFromEpochSeconds(1005, 1002500), 0, 'future timestamps clamp at zero');
  assert.equal(ageMsFromEpochSeconds(null, 1002500), null);
});

test('last-trade freshness is decision-useful and threshold-driven', () => {
  assert.equal(freshnessFromAge(1999, 5000), 'fresh');
  assert.equal(freshnessFromAge(5000, 5000), 'fresh');
  assert.equal(freshnessFromAge(5001, 5000), 'stale');
  assert.equal(freshnessFromAge(null, 5000), 'unknown');
});

test('realtime pane discovery ignores stale hidden widgets after layout downsizing', () => {
  const observable = { value: () => 1 };

  assert.equal(activeRealtimePaneCount(observable, 8), 1);
  assert.equal(activeRealtimePaneCount(4, 8), 4);
  assert.equal(activeRealtimePaneCount(8, 4), 4);
  assert.equal(activeRealtimePaneCount(null, 8), 8);
});

test('symbol filtering is exact for expressions and never collapses to a component', () => {
  const snapshots = [
    { resolved_symbol: 'EX1:AAA/EX2:BBB' },
    { resolved_symbol: 'EX2:BBB' },
  ];
  assert.deepEqual(
    filterSnapshotsBySymbols(snapshots, ['EX1:AAA/EX2:BBB']),
    { snapshots: [snapshots[0]], missing: [], ambiguous: [] },
  );
  assert.deepEqual(
    filterSnapshotsBySymbols(snapshots, ['AAA/BBB']),
    { snapshots: [], missing: ['AAA/BBB'], ambiguous: [] },
  );
});

test('expression filtering accepts TradingView canonical display only with full exact pro_name proof', () => {
  const proven = {
    resolved_symbol: 'BATS:QQQ/BATS:SPY',
    _symbol_identity: {
      full_name: 'BATS:QQQ/BATS:SPY',
      pro_name: 'NASDAQ:QQQ/AMEX:SPY',
      base_name: ['NASDAQ:QQQ', 'AMEX:SPY'],
      type: 'spread',
    },
  };
  const componentsOnly = {
    resolved_symbol: 'BATS:QQQ/BATS:SPY',
    _symbol_identity: {
      full_name: 'BATS:QQQ/BATS:SPY',
      pro_name: null,
      base_name: ['NASDAQ:QQQ', 'AMEX:SPY'],
      type: 'spread',
    },
  };

  assert.deepEqual(
    filterSnapshotsBySymbols([proven], ['NASDAQ:QQQ/AMEX:SPY']),
    { snapshots: [proven], missing: [], ambiguous: [] },
  );
  assert.deepEqual(
    filterSnapshotsBySymbols([componentsOnly], ['NASDAQ:QQQ/AMEX:SPY']),
    { snapshots: [], missing: ['NASDAQ:QQQ/AMEX:SPY'], ambiguous: [] },
  );
});

test('qualified symbol filtering accepts only metadata-proven TradingView canonicalization', () => {
  const proven = {
    resolved_symbol: 'BATS:QQQ',
    _symbol_identity: {
      name: 'QQQ',
      pro_name: 'NASDAQ:QQQ',
      listed_exchange: 'NASDAQ',
    },
  };
  const unproven = {
    resolved_symbol: 'BATS:QQQ',
    _symbol_identity: {
      name: 'QQQ',
      listed_exchange: 'NYSE',
    },
  };

  assert.deepEqual(
    filterSnapshotsBySymbols([proven], ['NASDAQ:QQQ']),
    { snapshots: [proven], missing: [], ambiguous: [] },
  );
  assert.deepEqual(
    filterSnapshotsBySymbols([unproven], ['NASDAQ:QQQ']),
    { snapshots: [], missing: ['NASDAQ:QQQ'], ambiguous: [] },
  );
});

test('bare symbol filtering resolves one unique exchange-qualified resident symbol', () => {
  const snapshots = [
    { resolved_symbol: 'EX:AAA', pane_index: 0 },
    { resolved_symbol: 'EX:BBB', pane_index: 1 },
  ];
  assert.deepEqual(
    filterSnapshotsBySymbols(snapshots, ['AAA']),
    { snapshots: [snapshots[0]], missing: [], ambiguous: [] },
  );
});

test('bare symbol filtering fails closed when multiple exchanges are resident', () => {
  const snapshots = [
    { resolved_symbol: 'EX1:AAA' },
    { resolved_symbol: 'EX2:AAA' },
  ];
  assert.deepEqual(
    filterSnapshotsBySymbols(snapshots, ['AAA']),
    {
      snapshots: [],
      missing: [],
      ambiguous: [{ requested_symbol: 'AAA', candidates: ['EX1:AAA', 'EX2:AAA'] }],
    },
  );
});

test('exact symbol filtering returns every resident pane for the exact resolved symbol', () => {
  const snapshots = [
    { resolved_symbol: 'EX:AAA', resolution: '1' },
    { resolved_symbol: 'EX:AAA', resolution: '5' },
  ];
  assert.deepEqual(
    filterSnapshotsBySymbols(snapshots, ['EX:AAA']),
    { snapshots, missing: [], ambiguous: [] },
  );
});

test('omitting symbol filters returns every resident snapshot', () => {
  const snapshots = [{ resolved_symbol: 'EX:AAA' }, { resolved_symbol: 'EX:BBB' }];
  assert.deepEqual(
    filterSnapshotsBySymbols(snapshots),
    { snapshots, missing: [], ambiguous: [] },
  );
});


test('resident worker selection accepts TradingView canonical venue when identity metadata proves it', () => {
  const entry = {
    handle: 'qqq',
    key: 'NASDAQ:QQQ|5',
    symbol: 'NASDAQ:QQQ',
    timeframe: '5',
    studies: [],
    groups: [],
    assignment: { target_id: 'worker-target', pane_index: 0 },
  };
  const snapshot = {
    target_id: 'worker-target',
    resolved_symbol: 'BATS:QQQ',
    resolution: '5',
    chart_id: 'shared-chart',
    pane_index: 0,
    studies: [],
    success: true,
    _symbol_identity: {
      name: 'QQQ',
      full_name: 'BATS:QQQ',
      pro_name: 'NASDAQ:QQQ',
      base_name: ['NASDAQ:QQQ'],
      listed_exchange: 'NASDAQ',
      exchange: 'Cboe One',
    },
  };

  const selected = selectSnapshotsForWorkerEntries([entry], [snapshot]);
  assert.equal(selected.unmatched.length, 0);
  assert.equal(selected.snapshots.length, 1);
  assert.equal(selected.snapshots[0].resolved_symbol, 'BATS:QQQ');
});

test('worker selection matches exact symbol and normalized timeframe without exposing pane layout', () => {
  const entry = {
    handle: 'logical-a',
    key: 'EX:AAA|5',
    symbol: 'EX:AAA',
    timeframe: '5',
    studies: [],
    groups: ['group:a'],
    assignment: null,
  };
  const snapshot = {
    resolved_symbol: 'EX:AAA',
    resolution: '5m',
    chart_id: 'chart-1',
    pane_index: 3,
    studies: [],
    success: true,
  };

  const selected = selectSnapshotsForWorkerEntries([entry], [snapshot]);
  assert.equal(selected.unmatched.length, 0);
  assert.equal(selected.snapshots.length, 1);
  assert.equal(selected.snapshots[0].worker_handle, 'logical-a');
  assert.deepEqual(selected.snapshots[0].worker_groups, ['group:a']);
});

test('worker selection prefers persisted chart/pane assignment over duplicate symbol matches', () => {
  const entry = {
    handle: 'logical-a',
    key: 'EX:AAA|5',
    symbol: 'EX:AAA',
    timeframe: '5',
    studies: [],
    groups: [],
    assignment: { chart_id: 'chart-2', pane_index: 1 },
  };
  const snapshots = [
    { resolved_symbol: 'EX:AAA', resolution: '5', chart_id: 'chart-1', pane_index: 0, studies: [], success: true },
    { resolved_symbol: 'EX:AAA', resolution: '5', chart_id: 'chart-2', pane_index: 1, studies: [], success: true },
  ];

  const selected = selectSnapshotsForWorkerEntries([entry], snapshots);
  assert.equal(selected.unmatched.length, 0);
  assert.equal(selected.snapshots[0].chart_id, 'chart-2');
  assert.equal(selected.snapshots[0].pane_index, 1);
});

test('worker selection prefers target id when duplicate tabs share one chart id', () => {
  const entry = {
    handle: 'logical-a',
    key: 'EX:AAA|5',
    symbol: 'EX:AAA',
    timeframe: '5',
    studies: [],
    groups: [],
    assignment: { target_id: 'target-2', chart_id: 'shared-chart', pane_index: 0 },
  };
  const snapshots = [
    { target_id: 'target-1', resolved_symbol: 'EX:AAA', resolution: '5', chart_id: 'shared-chart', pane_index: 0, studies: [], success: true },
    { target_id: 'target-2', resolved_symbol: 'EX:AAA', resolution: '5', chart_id: 'shared-chart', pane_index: 0, studies: [], success: true },
  ];

  const selected = selectSnapshotsForWorkerEntries([entry], snapshots);
  assert.equal(selected.unmatched.length, 0);
  assert.equal(selected.snapshots[0].target_id, 'target-2');
});

test('worker selection fails closed when resident symbol/timeframe match is ambiguous', () => {
  const entry = {
    handle: 'logical-a',
    key: 'EX:AAA|5',
    symbol: 'EX:AAA',
    timeframe: '5',
    studies: [],
    groups: [],
    assignment: null,
  };
  const snapshots = [
    { resolved_symbol: 'EX:AAA', resolution: '5', chart_id: 'chart-1', pane_index: 0, studies: [], success: true },
    { resolved_symbol: 'EX:AAA', resolution: '5', chart_id: 'chart-2', pane_index: 0, studies: [], success: true },
  ];

  const selected = selectSnapshotsForWorkerEntries([entry], snapshots);
  assert.equal(selected.snapshots.length, 0);
  assert.equal(selected.unmatched[0].reason, 'ambiguous_resident_match');
});

test('worker selection never collapses a requested expression to a component', () => {
  const entry = {
    handle: 'expr',
    key: 'EX1:AAA/EX2:BBB|5',
    symbol: 'EX1:AAA/EX2:BBB',
    timeframe: '5',
    studies: [],
    groups: [],
    assignment: null,
  };
  const selected = selectSnapshotsForWorkerEntries([entry], [
    { resolved_symbol: 'EX2:BBB', resolution: '5', chart_id: 'chart-1', pane_index: 0, studies: [], success: true },
  ]);
  assert.equal(selected.snapshots.length, 0);
  assert.equal(selected.unmatched[0].reason, 'not_resident');
});

test('required studies can disambiguate otherwise identical resident charts', () => {
  const entry = {
    handle: 'study-specific',
    key: 'EX:AAA|5|ALPHA',
    symbol: 'EX:AAA',
    timeframe: '5',
    studies: ['Alpha'],
    groups: [],
    assignment: null,
  };
  const snapshots = [
    { resolved_symbol: 'EX:AAA', resolution: '5', chart_id: 'chart-1', pane_index: 0, studies: [{ name: 'Beta' }], success: true },
    { resolved_symbol: 'EX:AAA', resolution: '5', chart_id: 'chart-2', pane_index: 0, studies: [{ name: 'Alpha' }], success: true },
  ];
  const selected = selectSnapshotsForWorkerEntries([entry], snapshots);
  assert.equal(selected.unmatched.length, 0);
  assert.equal(selected.snapshots[0].chart_id, 'chart-2');
});


test('stale persisted assignment is rejected and fallback finds the live matching pane', () => {
  const entry = {
    handle: 'logical-a',
    key: 'EX:AAA|5',
    symbol: 'EX:AAA',
    timeframe: '5',
    studies: [],
    groups: [],
    assignment: { chart_id: 'stale-chart', pane_index: 0 },
  };
  const snapshots = [
    { resolved_symbol: 'EX:OTHER', resolution: '5', chart_id: 'stale-chart', pane_index: 0, studies: [], success: true },
    { resolved_symbol: 'EX:AAA', resolution: '5', chart_id: 'live-chart', pane_index: 2, studies: [], success: true },
  ];

  const selected = selectSnapshotsForWorkerEntries([entry], snapshots);
  assert.equal(selected.unmatched.length, 0);
  assert.equal(selected.snapshots[0].chart_id, 'live-chart');
});


test('parameterized study inputs disambiguate otherwise identical resident charts', () => {
  const entry = {
    handle: 'parameterized',
    key: 'EX:AAA|5|PARAM',
    symbol: 'EX:AAA',
    timeframe: '5',
    studies: [{ name: 'Parameter Study', inputs: { length: 20 } }],
    groups: [],
    assignment: null,
  };
  const snapshots = [
    {
      resolved_symbol: 'EX:AAA',
      resolution: '5',
      chart_id: 'chart-1',
      pane_index: 0,
      studies: [{ name: 'Parameter Study', inputs: { length: 9 }, values: {} }],
      success: true,
    },
    {
      resolved_symbol: 'EX:AAA',
      resolution: '5',
      chart_id: 'chart-2',
      pane_index: 0,
      studies: [{ name: 'Parameter Study', inputs: { length: 20 }, values: {} }],
      success: true,
    },
  ];

  const selected = selectSnapshotsForWorkerEntries([entry], snapshots);
  assert.equal(selected.unmatched.length, 0);
  assert.equal(selected.snapshots[0].chart_id, 'chart-2');
});


test('worker selection accepts a uniquely resolved exchange-qualified form for a bare ticker', () => {
  const entry = {
    handle: 'bare',
    key: 'AAA|5',
    symbol: 'AAA',
    timeframe: '5',
    studies: [],
    groups: [],
    assignment: null,
  };
  const snapshots = [
    { resolved_symbol: 'EX:AAA', resolution: '5', chart_id: 'chart-1', pane_index: 0, studies: [], success: true },
  ];
  const selected = selectSnapshotsForWorkerEntries([entry], snapshots);
  assert.equal(selected.unmatched.length, 0);
  assert.equal(selected.snapshots[0].resolved_symbol, 'EX:AAA');
});

test('Desktop 3.4.x VWAP/EMA indicators verify against manifest aliases and typed inputs', () => {
  const required = { studies: [
    { name: 'VWAP', inputs: {} },
    { name: 'EXPONENTIAL MOVING AVERAGE', inputs: { length: 20 } },
    { name: 'EXPONENTIAL MOVING AVERAGE', inputs: { length: 9 } },
    { name: 'VOLUME', inputs: {} },
  ] };
  const present = { studies: [
    { name: 'Volume-weighted average price', inputs: { in_1: { v: 'Session', t: 'text' } } },
    { name: 'Exponential moving average', inputs: { in_0: { v: 20, t: 'integer' } } },
    { name: 'Exponential moving average', inputs: { in_0: { v: 9, t: 'integer' } } },
    { name: 'Volume', inputs: { length: { v: 20, t: 'integer' } } },
  ] };
  assert.equal(requiredStudiesPresent(required, present), true);
  assert.equal(requiredStudiesPresent(
    { studies: [{ name: 'EMA', inputs: { length: 20 } }] }, present), true);

  const badEma = { studies: present.studies.map(study =>
    study.name === 'Exponential moving average'
      ? { ...study, inputs: { in_0: { v: 9, t: 'integer' } } } : study) };
  assert.equal(requiredStudiesPresent(required, badEma), false,
    'EMA20 must not pass against EMA9');
  assert.equal(requiredStudiesPresent(required,
    { studies: present.studies.filter(study => !study.name.startsWith('Volume-weighted')) }), false,
  'VWAP must not pass against volume alone');
  assert.equal(requiredStudiesPresent({ studies: [
    { name: 'VOLUME', inputs: { length: 21 } },
  ] }, present), false, 'typed Volume length must still be checked');
  assert.equal(requiredStudiesPresent({ studies: [
    { name: 'SIMPLE MOVING AVERAGE', inputs: { length: 20 } },
  ] }, present), false, 'unknown indicator aliases must not match');
  assert.equal(requiredStudiesPresent({ studies: [
    { name: 'EMA', inputs: { unknown_param: 20 } },
  ] }, present), false, 'unknown input keys must fail closed');
});


test('extended session worker does not silently read regular or nonworker candles', () => {
  const entry = { handle:'nvda', symbol:'NASDAQ:NVDA', timeframe:'1', groups:['session:extended'], assignment:{target_id:'worker',pane_index:0} };
  const worker = { target_id:'worker',pane_index:0,resolved_symbol:'NASDAQ:NVDA',resolution:'1', metadata:{chart_session:'regular'} };
  const personal = {...worker,target_id:'personal',metadata:{chart_session:'extended'}};
  assert.equal(selectSnapshotsForWorkerEntries([entry],[worker,personal]).unmatched.length,1);
  assert.equal(selectSnapshotsForWorkerEntries([entry],[{...worker,metadata:{chart_session:'extended'}},personal]).snapshots[0].target_id,'worker');
});

test('session-pinned worker survives rotated CDP target id via its persisted chart id', () => {
  const entry = { handle:'nvda', symbol:'NASDAQ:NVDA', timeframe:'1', groups:['session:extended'],
    assignment:{target_id:'old-target',chart_id:'layout6',pane_index:0} };
  const pane = { target_id:'new-target',chart_id:'layout6',pane_index:0,resolved_symbol:'NASDAQ:NVDA',resolution:'1',metadata:{chart_session:'extended'} };
  const personal = { ...pane, target_id:'personal', chart_id:'mine' };
  const picked = selectSnapshotsForWorkerEntries([entry],[personal,pane]);
  assert.equal(picked.unmatched.length,0);
  assert.equal(picked.snapshots[0].target_id,'new-target');
  // A duplicate tab of the same layout is ambiguous and fails closed.
  const dup = selectSnapshotsForWorkerEntries([entry],[pane,{...pane,target_id:'dup-target'}]);
  assert.equal(dup.unmatched[0].reason,'ambiguous_resident_match');
  // Wrong pane content in the same layout still never matches.
  assert.equal(selectSnapshotsForWorkerEntries([entry],[{...pane,metadata:{chart_session:'regular'}}]).unmatched.length,1);
});

test('failed snapshots carry a stable error code', () => {
  const base = { success:false, target_count:2, missing_handles:[], missing_groups:[], unmatched_worker_entries:[],
    ambiguous_symbols:[], missing:[], failed_count:0, errors:[] };
  assert.equal(classifySnapshotFailure({...base,success:true}),undefined);
  assert.equal(classifySnapshotFailure({...base,target_count:0}),'NO_CHART_TARGETS');
  assert.equal(classifySnapshotFailure({...base,missing_groups:['x']}),'WORKER_SELECTION_UNKNOWN');
  assert.equal(classifySnapshotFailure({...base,unmatched_worker_entries:[{reason:'not_resident'}]}),'WORKER_NOT_RESIDENT');
  assert.equal(classifySnapshotFailure({...base,unmatched_worker_entries:[{reason:'not_resident'},{reason:'ambiguous_resident_match'}]}),'WORKER_AMBIGUOUS');
  assert.equal(classifySnapshotFailure({...base,missing:['AAPL']}),'SYMBOL_NOT_RESIDENT');
  assert.equal(classifySnapshotFailure({...base,ambiguous_symbols:['MU']}),'SYMBOL_AMBIGUOUS');
  assert.equal(classifySnapshotFailure({...base,failed_count:1}),'PANE_READ_FAILED');
  assert.equal(classifySnapshotFailure({...base,errors:[{error:'x'}]}),'TARGET_READ_FAILED');
  assert.equal(classifySnapshotFailure(base),'NO_MATCHING_PANES');
  assert.equal(classifySnapshotException(new Error('bars must be an integer between 1 and 100')),'INVALID_ARGUMENT');
  assert.equal(classifySnapshotException(new Error('DTV topology mutation lock timed out after 60000ms while waiting for "x".')),'TOPOLOGY_LOCK_TIMEOUT');
  assert.equal(classifySnapshotException(new Error('CDP target list failed (HTTP 500)')),'CDP_UNAVAILABLE');
  assert.equal(classifySnapshotException(new Error('boom')),'HANDLER_EXCEPTION');
});
