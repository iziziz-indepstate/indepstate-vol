import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker as NodeWorker } from 'node:worker_threads';
import { createFlowTapeProfileClient } from '../src/renderer/widgets/flow-tape-profile-client.mjs';
import { calculateFlowTapeWidgetProfile, finishFlowTapeCalculation } from '../src/shared/flow-tape-profile.mjs';
import { calculateFlowSeries } from '../src/shared/flow-series-calculations.mjs';

test('Flow Tape worker retains snapshots, reads lookbacks and uploads only the new rolling batch', async (t) => {
  const sent = [];
  const originalWorker = globalThis.Worker;
  globalThis.Worker = class {
    constructor(url) {
      this.thread = new NodeWorker(`
        const { parentPort } = require('node:worker_threads');
        globalThis.self = {
          addEventListener: (type, handler) => parentPort.on(type, (data) => handler({ data })),
          postMessage: (data) => parentPort.postMessage(data)
        };
        import(${JSON.stringify(url.href)});
      `, { eval: true });
    }

    addEventListener(type, handler) {
      this.thread.on(type, type === 'message' ? (data) => handler({ data }) : handler);
    }

    postMessage(data) {
      if (data.kind === 'upload') {
        for (const { snapshot, records } of data.chunks) {
          if (snapshot) sent.push('snapshot');
          if (records.length) sent.push('records');
        }
      } else {
        sent.push(data.kind);
      }
      this.thread.postMessage(data);
    }

    terminate() {
      this.thread.terminate();
    }
  };
  const client = createFlowTapeProfileClient();
  t.after(() => {
    client.destroy();
    if (originalWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = originalWorker;
  });

  const now = Date.parse('2026-12-16T04:50:00Z');
  const expiration = '2026-12-15';
  const trade = { strike: 7000, size_contracts: 1, call_put: 'CALL', aggressor_buy_sell: 'BUY', expiration };
  const snapshot = (records, historical = false) => ({ provider: 'tape-contract', historical, tape: { records } });
  const live = snapshot(Array.from({ length: 1100 }, (_, i) => ({
    ...trade, _dedupeKey: `live-${i}`, executionTimeMs: i === 2 ? now : now - (i + 1) * 1000,
    aggressor_buy_sell: i === 1 ? 'SELL' : 'BUY'
  })));
  const archive = snapshot([{ ...trade, strike: 6950, flowDelta: { ms: now - 60_000, date: expiration } }], true);
  const history = [live];
  const options = { now, lookbacks: [{ time: now - 600_000, history: [archive] }, { time: now - 1_200_000, history: null }] };
  const config = { flowTapeDisplay: 'net', flowTapeZeroDte: true };
  const signal = () => new AbortController().signal;
  const expected = (window, settings) => finishFlowTapeCalculation(calculateFlowTapeWidgetProfile(window, { config: settings }, options));

  const initial = await client.build(history, config, options, signal());
  assert.deepEqual(initial, expected(history, config));
  assert.equal(initial.rows[0].call.buyTimeMs, now);
  assert.equal(initial.rows[0].call.sellTimeMs, now - 2000);
  assert.equal(sent.filter((kind) => kind === 'records').length, 3);
  sent.length = 0;
  assert.equal(await client.build(history, config, options, signal()), initial);
  assert.deepEqual(sent, ['profile']);

  const rolling = [live, snapshot([{ ...trade, strike: 7050 }])];
  const changed = { ...config, flowTapeMinStrike: 7000 };
  const obsoleteController = new AbortController();
  const obsolete = client.build(history, config, options, obsoleteController.signal);
  obsoleteController.abort();
  const result = await client.build(rolling, changed, options, signal());
  assert.equal(await obsolete, null);
  assert.deepEqual(result, expected(rolling, changed));
  assert.equal(sent.filter((kind) => kind === 'snapshot').length, 1);
  assert.equal(sent.filter((kind) => kind === 'records').length, 1);

  const trackConfig = { flowTapeDisplay: 'track' };
  const trackWindow = [snapshot([
    { ...trade, size_contracts: 20, aggressor_buy_sell: 'SELL', executed_at: new Date(now).toISOString() },
    { ...trade, size_contracts: 100, executionTimeMs: now - 60_000 }
  ])];
  const trackOptions = { now, lookbacks: [{ time: now - 600_000, history: trackWindow }] };
  const tracked = await client.build(trackWindow, trackConfig, trackOptions, signal());
  assert.deepEqual(tracked.rows[0].history[0].call, [-20, 80]);
  assert.deepEqual(tracked, finishFlowTapeCalculation(
    calculateFlowTapeWidgetProfile(trackWindow, { config: trackConfig }, trackOptions)));

  const analytics = createFlowTapeProfileClient({ analytics: true });
  t.after(() => analytics.destroy());
  const batch = [snapshot([
    { ...trade, underlying_price: 7000, executionTimeMs: now, executionDate: expiration,
      flowDelta: { date: expiration, ms: now, amount: 125, zeroDte: true, rth: true, absOptionDelta: 0.55 } },
    { ...trade, strike: 7010, condition_flag: 'FLAG', executionTimeMs: now - 60_000,
      flowDelta: { date: expiration, ms: now - 60_000, amount: -200, zeroDte: false, rth: false } }
  ], true)];
  const spxDate = '2026-12-15';
  const spxTime = Date.parse(`${spxDate}T14:35:12Z`);
  const spx = { ...trade, underlying: 'SPXW', executionDate: spxDate, executionTimeMs: spxTime,
    underlying_price: '$7,000', flowDelta: { date: spxDate, ms: spxTime, zeroDte: true, rth: true } };
  const spxRecords = [0, 5, 10].map((minutes) => ({
    ...spx, executionTimeMs: spxTime + minutes * 60_000
  }));
  batch.push(snapshot(spxRecords, true));
  const specs = [
    { id: 'a', type: 'flow-delta', config: { flowDeltaScope: 'compare', flowDeltaRthOnly: false, flowDeltaStrikeFilter: 'slices' } },
    { id: 'b', type: 'option-flow-tick', config: { strikeWindow: 'ALL', excludeFlaggedTrades: true, flowDisplayMode: 'ma-3m' } },
    { id: 'c', type: 'option-flow-balanced-tick', config: { strikeWindow: 'ALL' } },
    { id: 'd', type: 'flow-centroids', config: {} }
  ];
  assert.deepEqual(await analytics.buildSeries(batch, specs, signal()),
    Object.fromEntries(specs.map(({ id, type, config }) => [id, calculateFlowSeries(type, batch, config)])));
  const liveResult = await analytics.buildSeries([snapshot(spxRecords)], [specs.at(-1)], signal());
  const archiveResult = await analytics.buildSeries([batch.at(-1)], [specs.at(-1)], signal());
  assert.deepEqual(liveResult, archiveResult);
  assert.equal(liveResult.d.points[0].candle.close, 7000);
  assert.equal(liveResult.d.points.at(-1).callProjection, 7000);
  assert.equal(liveResult.d.points[0].callProjection, 7000);

  const decaying = { ...specs.at(-1), config: { flowCentroidProjection: 'decaying' } };
  const switched = await analytics.buildSeries([batch.at(-1)], [decaying], signal());
  assert.equal(switched.d.points[0].callProjection, null);
  assert.equal(switched.d.points.at(-1).callProjection, 7000);
});
