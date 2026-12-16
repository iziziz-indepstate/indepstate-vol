import assert from 'node:assert/strict';
import test from 'node:test';
import { createFlowTapeHistory, flowTapeLookbackMinutes } from '../src/shared/flow-tape-history.mjs';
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
