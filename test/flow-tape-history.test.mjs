import assert from 'node:assert/strict';
import test from 'node:test';
import { createFlowTapeHistory, flowTapeLookbackMinutes } from '../src/shared/flow-tape-history.mjs';
import { buildFlowTapeProfile } from '../src/shared/flow-tape-profile.mjs';
import { flowTapeWidget } from '../src/renderer/widgets/flow-tape-widget.js';
import { normalizeWidgetParamValue, shouldRefreshOnWidgetParamChange } from '../src/renderer/widgets/widget-params.js';

const start = Date.parse('2026-12-15T15:00:00Z');
const minute = 60_000;

function snapshot(strike, side, size, type = 'CALL') {
  return {
    provider: 'tape-contract',
    tape: { records: [{ strike, aggressor_buy_sell: side, size_contracts: size, call_put: type }] }
  };
}

test('lookbacks retain the historical rolling window and report interruptions separately', () => {
  const observations = createFlowTapeHistory();
  const previousWindow = [snapshot(6950, 'BUY', 850)];
  const currentWindow = [snapshot(6950, 'SELL', 400)];
  observations.record(previousWindow, start, 5);
  observations.record(null, start + 10 * minute, 5);
  observations.record(currentWindow, start + 20 * minute, 5);

  assert.deepEqual(observations.lookbacks(start + 30 * minute).map(({ history }) => history),
    [currentWindow, null, previousWindow]);
  assert.deepEqual(observations.lookbacks(start + 30 * minute + 7_000).map(({ history }) => history),
    [currentWindow, null, previousWindow]);
  assert.deepEqual(observations.lookbacks(start + 30 * minute + 12_000).map(({ history }) => history),
    [null, null, null]);
});

test('live NET keeps historical strikes, separates zero from unavailable, and scales both bars and dots', () => {
  const config = { flowTapeDisplay: 'net', flowTapeMaxStrike: 7000, flowTapeGreenMinutes: 5, flowTapeYellowMinutes: 15 };
  const current = [snapshot(7000, 'BUY', 425), snapshot(7000, 'SELL', 100, 'PUT')];
  const profile = flowTapeWidget.buildProfile(current, { config }, {
    now: start + 30 * minute,
    lookbacks: [
      { time: start + 25 * minute, history: [snapshot(6950, 'BUY', 850), snapshot(7100, 'BUY', 1)] },
      { time: start + 15 * minute, history: [] },
      { time: start, history: null }
    ]
  });
  assert.deepEqual(profile.rows.map(({ strike }) => strike), [7000, 6950]);
  assert.deepEqual(profile.rows[1].history, [{ call: 850, put: 0 }, { call: 0, put: 0 }, null]);

  const host = { innerHTML: '' };
  flowTapeWidget.createChart(host).update(profile);
  assert.match(host.innerHTML, /data-flow-tape-strike="6950"/);
  const [zeroOnly, mixed] = host.innerHTML.split(/(?=<div class="flow-tape-row")/).slice(1);
  assert.match(zeroOnly, /5 minutes ago: Call 0, Put 0/);
  assert.doesNotMatch(zeroOnly, /class="flow-tape-dot/);
  assert.match(mixed, /flow-tape-dot flow-tape-age-yellow" style="--dot-position:50%"/);
  assert.match(host.innerHTML, /flow-tape-age-green"><\/i>5m/);
  assert.match(host.innerHTML, /flow-tape-age-yellow"><\/i>15m/);
  assert.match(host.innerHTML, /flow-tape-dot flow-tape-age-green" style="--dot-position:90%"/);
  assert.match(host.innerHTML, /--volume-width:40%/);
  assert.doesNotMatch(host.innerHTML, /flow-tape-dot flow-tape-age-red/);
  assert.doesNotMatch(host.innerHTML, / title=/);
  assert.equal(Object.hasOwn(flowTapeWidget.buildProfile(current, { config }).rows[0], 'history'), false);
  assert.equal(Object.hasOwn(flowTapeWidget.buildProfile(current, { config: {} }, { lookbacks: [] }).rows[0], 'history'), false);
});

test('lookback settings keep their color and use history beyond the default 30 minutes', () => {
  const config = { flowTapeGreenMinutes: 5, flowTapeYellowMinutes: '15', flowTapeRedMinutes: 60 };
  const minutes = flowTapeLookbackMinutes(config);
  assert.deepEqual(minutes, [5, 15, 60]);
  assert.deepEqual(flowTapeLookbackMinutes({ flowTapeGreenMinutes: 0, flowTapeYellowMinutes: 61 }), [0, 20, 30]);
  assert.equal(shouldRefreshOnWidgetParamChange('flowTapeGreenMinutes'), true);
  assert.equal(normalizeWidgetParamValue('flowTapeGreenMinutes', '1', 5), 1);
  assert.equal(normalizeWidgetParamValue('flowTapeGreenMinutes', '0', 5), 0);
  assert.equal(normalizeWidgetParamValue('flowTapeGreenMinutes', '', 5), 5);
  assert.equal(normalizeWidgetParamValue('flowTapeGreenMinutes', '5.5', 5), 5);

  const observations = createFlowTapeHistory();
  const now = start + 60 * minute;
  const histories = [5, 15, 60].map((size) => [snapshot(6950, 'BUY', size)]);
  observations.record(histories[2], start, 5);
  observations.record(histories[1], now - 15 * minute, 5);
  observations.record(histories[0], now - 5 * minute, 5);
  assert.deepEqual(observations.lookbacks(now, minutes), minutes.map((value, index) => ({
    time: now - value * minute, history: histories[index]
  })));
  assert.equal(observations.lookbacks(now, [0, 15, 60])[0], null);
});

test('lookback toggle and zero intervals hide historical values and labels', () => {
  const config = { flowTapeDisplay: 'net', flowTapeGreenMinutes: 0 };
  const current = [snapshot(7000, 'BUY', 425)];
  const options = { lookbacks: [
    { time: start, history: [snapshot(7100, 'BUY', 99)] },
    { time: start, history: [snapshot(6950, 'BUY', 25)] }
  ] };
  const profile = flowTapeWidget.buildProfile(current, { config }, options);
  assert.deepEqual(profile.rows.map(({ strike }) => strike), [7000, 6950]);
  const host = { innerHTML: '' };
  const chart = flowTapeWidget.createChart(host);
  chart.update(profile);
  assert.doesNotMatch(host.innerHTML, /flow-tape-age-green/);
  assert.match(host.innerHTML, /flow-tape-dot flow-tape-age-yellow/);
  assert.match(host.innerHTML, /20 minutes ago/);

  for (const disabledConfig of [
    { flowTapeLookbackEnabled: false },
    { flowTapeYellowMinutes: 0, flowTapeRedMinutes: 0 }
  ]) {
    chart.update(flowTapeWidget.buildProfile(current, { config: { ...config, ...disabledConfig } }, options));
    assert.doesNotMatch(host.innerHTML, /flow-tape-ages|flow-tape-dot|data-flow-tape-strike|6,950/);
    assert.match(host.innerHTML, /7,000 Call NET \+425 contracts/);
  }
  assert.equal(shouldRefreshOnWidgetParamChange('flowTapeLookbackEnabled'), true);
  assert.equal(normalizeWidgetParamValue('flowTapeLookbackEnabled', false, true), false);
});

test('unchanged tape windows reuse the chart profile and range edits preserve current and past scaling', () => {
  const widget = { config: { flowTapeDisplay: 'net' } };
  const current = [snapshot(6950, 'BUY', 425), snapshot(7000, 'SELL', 1000)];
  const past = [snapshot(6950, 'BUY', 35), snapshot(7000, 'BUY', 2500)];
  const options = { now: start + 10 * minute, lookbacks: [{ time: start, history: past }] };
  const initial = flowTapeWidget.buildProfile(current, widget, options);
  assert.equal(flowTapeWidget.buildProfile(current, widget, {
    now: options.now + 1000,
    lookbacks: [{ time: start + 1000, history: past }]
  }), initial);

  widget.config.flowTapeMaxStrike = 6950;
  const filtered = flowTapeWidget.buildProfile(current, widget, options);
  assert.equal(filtered.maxVolume, 425);
  assert.deepEqual(filtered.rows.map(({ strike }) => strike), [6950]);
  assert.deepEqual(filtered.rows[0].history[0], { call: 35, put: 0 });

  widget.config.flowTapeDisplay = 'gross';
  const gross = flowTapeWidget.buildProfile(current, widget, options);
  assert.equal(Object.hasOwn(gross.rows[0], 'history'), false);
  assert.equal(flowTapeWidget.buildProfile([...current, snapshot(6900, 'BUY', 20)], widget, options).rows.length, 2);
});

test('cached strike filters retain dedupe order and 0DTE follows the New York date of each view', () => {
  const midnight = Date.parse('2026-12-16T05:00:00Z');
  const history = [snapshot(6950, 'BUY', 100), snapshot(7000, 'SELL', 200)];
  Object.assign(history[0].tape.records[0], { _dedupeKey: 'duplicate', expiration: '2026-12-15' });
  Object.assign(history[1].tape.records[0], { _dedupeKey: 'duplicate', expiration: '2026-12-16' });
  const widget = { config: {} };

  flowTapeWidget.buildProfile(history, widget);
  widget.config.flowTapeMinStrike = 7000;
  const filtered = flowTapeWidget.buildProfile(history, widget);
  assert.deepEqual(filtered.rows, buildFlowTapeProfile(history, widget.config).rows);
  assert.equal(filtered.rows[0].call.sell, 200);

  widget.config = { flowTapeDisplay: 'net', flowTapeZeroDte: true };
  const profile = flowTapeWidget.buildProfile(history, widget, {
    now: midnight,
    lookbacks: [{ time: midnight - 10 * minute, history }]
  });
  assert.deepEqual(profile.rows.map(({ strike }) => strike), [7000, 6950]);
  assert.equal(profile.rows[0].call.net, -200);
  assert.deepEqual(profile.rows[1].history[0], { call: 100, put: 0 });
});

test('cooperative refresh builds the same large profile and skips cancelled work', async () => {
  const history = [snapshot(6950, 'BUY', 1)];
  history[0].tape.records = Array.from({ length: 10_000 }, (_, i) =>
    snapshot(6950 + i % 10, 'BUY', 1).tape.records[0]);
  const config = { flowTapeDisplay: 'net' };
  const options = { now: start + 10 * minute, lookbacks: [{ time: start, history }] };
  const signal = new AbortController().signal;
  assert.deepEqual(await flowTapeWidget.buildProfileAsync(history, { config }, options, signal),
    flowTapeWidget.buildProfile(history, { config }, options));
  assert.equal(await flowTapeWidget.buildProfileAsync(history, { config }, options, AbortSignal.abort()), null);
});
