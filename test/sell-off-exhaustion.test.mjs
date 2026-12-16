import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import service from '../src/main/sell-off-exhaustion-service.cjs';
import calendar from '../src/main/trading-calendar-provider.cjs';
import { calculateSellOffExhaustion, diagnoseSellOff } from '../src/shared/sell-off-exhaustion-calculations.mjs';

const JANUARY_SESSIONS = ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09', '2026-01-12'];

test('preserves session gaps and keeps journal snapshots separate from confirmed closes', () => {
  const rows = calculateSellOffExhaustion({
    sessions: JANUARY_SESSIONS,
    histories: {
      SPX: JANUARY_SESSIONS.map((date, index) => ({ date, close: 100 + index })),
      VIX: [], VIX9D: [], VIX3M: [],
      HY_OAS: [{ date: '2026-01-05', close: 3 }, { date: '2026-01-12', close: 3.04 }], IG_OAS: []
    },
    breadthNotes: [
      { noteDate: '2026-01-05', closeDate: null, S5FI: 30 },
      { noteDate: '2026-01-12', closeDate: '2026-01-09', S5FI: 40 },
      { noteDate: '2026-01-12', closeDate: null, S5FI: 35 }
    ],
    marketSnapshots: [
      { noteDate: '2026-01-05', volatility: { VIX: 27, VIXMO: 29 }, credit: { VXHYG: 8, VXLQD: 7 } },
      { noteDate: '2026-01-12', volatility: { VIX: 25, VIXMO: 26 }, credit: { VXHYG: 7.5, VXLQD: 6.5 } }
    ]
  });
  assert.equal(rows[4].breadth.S5FI, 40);
  const latest = rows.at(-1);
  assert.equal(latest.breadth, null);
  assert.equal(latest.breadthSnapshot.S5FI, 35);
  assert.equal(latest.snapshotChange5.S5FI, 5);
  assert.equal(latest.breadthChange5.S5FI, null);
  assert.equal(latest.creditChange5.HY_OAS, 4);
  assert.equal(latest.creditChange5.IG_OAS, null);
  assert.equal(latest.VIX, null);
  assert.equal(latest.IG_OAS, null);
  assert.deepEqual(latest.journalChange5, { volatility: [-2, -3], credit: [-0.5, -0.5] });
  assert.ok(latest.rv[5] > 0);
  assert.equal(latest.rv[20], null);
});

test('recalculates the diagnosis once credit has caught up and distinguishes disagreement', () => {
  const base = {
    spxReturn: { 5: -2 }, drawdown: { 20: -4 }, newLow: { 5: true },
    vixResponse: { spxReturn: -1, standardizedResidual: -0.75 },
    breadthChange5: { S5FI: 3 }, snapshotChange5: { S5FI: null }
  };
  const waiting = diagnoseSellOff({ ...base, creditChange5: { HY_OAS: null, IG_OAS: null } });
  assert.equal(waiting.headline, 'Signs of selling pressure easing');
  assert.equal(waiting.preliminary, true);
  const received = diagnoseSellOff({ ...base, creditChange5: { HY_OAS: 4, IG_OAS: -1 } });
  assert.equal(received.headline, 'Signals diverge');
  assert.equal(received.preliminary, false);

  const journal = diagnoseSellOff({ ...base, vixResponse: { spxReturn: -1, standardizedResidual: null },
    creditChange5: { HY_OAS: null, IG_OAS: null }, journalChange5: { volatility: [-2, -1], credit: [-0.5, -0.3] } });
  assert.equal(journal.headline, 'Signs of selling pressure easing');
  assert.equal(journal.preliminary, true);
  assert.deepEqual(journal.journalEvidence, { volatility: true, credit: true });

  const official = diagnoseSellOff({ ...base, creditChange5: { HY_OAS: 4, IG_OAS: -1 },
    journalChange5: { volatility: [2, 1], credit: [-0.5, -0.3] } });
  assert.deepEqual(official.states, received.states);
  assert.deepEqual(official.journalEvidence, { volatility: false, credit: false });
});

test('refreshes real-format notes and keeps market panels available if a source fails', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'is-vol-sell-off-'));
  const filename = path.join(directory, '2026-01-12. SPX. Breadth.md');
  await writeFile(filename, '# Metrics\n- S5FI:: 34.99, commentary, +2%\n');
  let creditReady = false;
  const monitor = service.createSellOffExhaustionService({
    defaultNotesDirectory: directory,
    now: () => new Date('2026-01-12T22:00:00Z'),
    getMarketHolidays: async () => [],
    marketData: {
      getDailyHistory: async ({ symbol, provider, startDate, endDate }) => {
        if (symbol === 'VIX3M') throw new Error('test outage');
        const dates = calendar.tradingSessions(Date.parse(startDate), Date.parse(endDate), []);
        if (symbol === 'IG_OAS' && !creditReady) dates.pop();
        return { provider, bars: dates.map((date) => ({ date, close: symbol === 'SPX' ? 6000 : 20 })) };
      }
    }
  });
  const before = await monitor.getState({ startDate: '2026-01-09' });
  assert.equal(before.latest.date, '2026-01-12');
  assert.equal(before.latest.SPX, 6000);
  assert.equal(before.latest.HY_OAS, 2000);
  assert.equal(before.latest.IG_OAS, null);
  assert.equal(before.latest.breadthSnapshot.S5FI, 34.99);
  assert.equal(before.latest.breadth, null);
  assert.match(before.warnings[0], /VIX3M unavailable/);

  creditReady = true;
  await writeFile(filename, '- Breadth Close Date:: [[2026-01-12]]\n# Metrics\n- S5FI:: 38\n');
  const after = await monitor.getState({ startDate: '2026-01-09' });
  assert.equal(after.latest.breadth.S5FI, 38);
  assert.equal(after.latestBreadthClose, '2026-01-12');
  assert.equal(after.latest.IG_OAS, 2000);
});

test('uses FRED for a lagging Yahoo SPX close only when FRED covers the completed session', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'is-vol-spx-fallback-'));
  const calls = [];
  let yahooHasClose = false;
  let fredHasClose = true;
  const monitor = service.createSellOffExhaustionService({
    defaultNotesDirectory: directory,
    now: () => new Date('2026-01-12T22:00:00Z'),
    getMarketHolidays: async () => [],
    marketData: {
      async getDailyHistory(params) {
        const { symbol, provider, endDate } = params;
        if (symbol !== 'SPX') return { provider, bars: [] };
        calls.push(params);
        const yahoo = provider === 'yahoo';
        const close = yahoo ? 6000 : 6100;
        const bars = [{ date: '2026-01-09', close }];
        if (yahoo ? yahooHasClose : fredHasClose) bars.push({ date: endDate, close: close + 50 });
        return { provider, bars };
      }
    }
  });
  const params = { startDate: '2026-01-09', forceRefresh: true };
  const fallback = await monitor.getState(params);
  assert.equal(fallback.sources.SPX.provider, 'fred');
  assert.deepEqual(fallback.series.map((row) => row.SPX), [6100, 6150]);
  assert.deepEqual(calls.map(({ provider }) => provider), ['yahoo', 'fred']);
  assert.deepEqual(calls[1].fallbackProviders, []);
  assert.equal(calls[1].forceRefresh, true);

  fredHasClose = false;
  const lagging = await monitor.getState(params);
  assert.equal(lagging.sources.SPX.provider, 'yahoo');
  assert.equal(lagging.sources.SPX.latestDate, '2026-01-09');
  assert.equal(lagging.latest.SPX, null);

  calls.length = 0;
  yahooHasClose = true;
  const primary = await monitor.getState(params);
  assert.equal(primary.sources.SPX.provider, 'yahoo');
  assert.equal(primary.latest.SPX, 6050);
  assert.deepEqual(calls.map(({ provider }) => provider), ['yahoo']);
});
