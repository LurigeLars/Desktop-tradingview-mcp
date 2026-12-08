import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { getStrategyResults, getTrades } from '../src/core/data.js';

// Fake TradingView page whose strategy behaves like the live one measured for
// #209: after a timeframe or input change it keeps reporting "completed" with
// the previous report until the recalculation starts.
function page() {
  const series = { sym: 'NYMEX:BZ1!', res: '5', loading: false,
    symbol() { return this.sym; }, interval() { return this.res; },
    isLoading() { return this.loading; }, isCompleted() { return !this.loading; } };
  const report = net => ({ performance: { all: { netProfit: net, numberOfWiningTrades: 1, numberOfLosingTrades: 0 } } });
  const strat = { _turnaround: 'st1', _studyModified: false, loading: false, rd: report(100),
    orders: [{ id: 1, tp: 'le', b: true, e: 'x', p: 91.2, q: 1, tm: 5 }],
    id() { return 'S1'; }, series() { return series; }, metaInfo() { return { isTVScriptStrategy: true, description: 'Demo Strategy' }; },
    reportData() { return this.rd; }, ordersData() { return this.orders; },
    isLoading() { return this.loading; }, isCompleted() { return !this.loading; },
    properties() { return { visible: { value: () => true } }; } };
  const chart = { _chartWidget: { model: () => ({ model: () => ({ dataSources: () => [strat] }) }) } };
  const ctx = { window: { TradingViewApi: { _activeChartWidgetWV: { value: () => chart } }, TradingView: {} } };
  ctx.window.window = ctx.window;
  let clock = 0;
  const hooks = [];
  const deps = {
    evaluate: async expr => { hooks.shift()?.(); return runInNewContext(expr, ctx.window); },
    sleep: async ms => { clock += ms; },
    now: () => clock,
  };
  return { series, strat, report, deps, hooks };
}

describe('strategy report freshness (#209)', () => {
  it('returns a settled report bound to the current chart', async () => {
    const p = page();
    const r = await getStrategyResults({ _deps: p.deps });
    assert.equal(r.success, true);
    assert.equal(r.metrics.net_profit, 100);
    assert.deepEqual({ ...r.chart }, { symbol: 'NYMEX:BZ1!', resolution: '5' });
  });

  it('waits out an input change instead of returning the previous report', async () => {
    const p = page();
    // First readiness poll sees the old report; then the input change lands
    // (_studyModified, new turnaround), recalculates and publishes a new one.
    p.hooks.push(() => {}, () => {}, () => { p.strat._studyModified = true; p.strat._turnaround = 'st2'; },
      () => { p.strat._studyModified = false; p.strat.loading = true; },
      () => { p.strat.loading = false; p.strat.rd = p.report(-50); });
    const r = await getStrategyResults({ _deps: p.deps });
    assert.equal(r.success, true);
    assert.equal(r.metrics.net_profit, -50);
  });

  it('fails closed when the report never settles', async () => {
    const p = page();
    p.series.loading = true;
    const r = await getTrades({ _deps: p.deps });
    assert.equal(r.success, false);
    assert.equal(r.error_code, 'STRATEGY_REPORT_NOT_READY');
    assert.match(r.error, /series_loading/);
    assert.deepEqual(r.trades, []);
  });

  it('rejects a report whose chart changed between the settle wait and the read', async () => {
    const p = page();
    // unhide, 4 readiness polls (750 ms settle at 250 ms steps), then the read.
    p.hooks.push(() => {}, () => {}, () => {}, () => {}, () => {}, () => { p.series.res = '1'; });
    const r = await getTrades({ _deps: p.deps });
    assert.equal(r.success, false);
    assert.equal(r.error_code, 'STRATEGY_REPORT_CHANGED');
  });
});
