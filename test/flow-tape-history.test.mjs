import assert from 'node:assert/strict';
import test from 'node:test';
import { createFlowTapeHistory, flowTapeLookbackMinutes } from '../src/shared/flow-tape-history.mjs';
import { buildFlowTapeProfile } from '../src/shared/flow-tape-profile.mjs';
import { flowTapeWidget, prepareFlowTapeChart } from '../src/renderer/widgets/flow-tape-widget.js';
import { hasTapeDots, tapeBarVolume } from '../src/renderer/widgets/flow-tape-plot.mjs';
import { normalizeWidgetParamValue, shouldRefreshOnWidgetParamChange, WIDGET_PARAM_NAMES } from '../src/renderer/widgets/widget-params.js';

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

  assert.deepEqual(observations.lookbacks(start + 30 * minute).map(({ history }) => history && [...history]),
    [currentWindow, null, previousWindow]);
  assert.deepEqual(observations.lookbacks(start + 30 * minute + 7_000).map(({ history }) => history && [...history]),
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

  const chart = prepareFlowTapeChart(profile);
  assert.deepEqual(chart.data.labels, ['7000', '6950']);
  assert.equal(hasTapeDots(chart.rows[0].history), false);
  assert.equal(hasTapeDots(chart.rows[1].history), true);
  assert.deepEqual(chart.lookbackMinutes, [5, 15, 30]);
  assert.equal(chart.maxVolume, 850);
  assert.equal(tapeBarVolume(chart.rows[0].call, 'buy', true), 425);
  assert.equal(Object.hasOwn(flowTapeWidget.buildProfile(current, { config }).rows[0], 'history'), false);
  assert.equal(Object.hasOwn(flowTapeWidget.buildProfile(current, { config: {} }, { lookbacks: [] }).rows[0], 'history'), false);
});

test('Track replays by execution time and keeps sides separate across strikes and option types', () => {
  const first = snapshot(7000, 'BUY', 100);
  first.tape.records[0].executionTimeMs = start;
  const second = snapshot(7000, 'SELL', 20);
  second.tape.records[0].executed_at = new Date(start + minute).toISOString();
  const third = snapshot(7000, 'BUY', 10);
  third.tape.records[0].executionTimeMs = start + 2 * minute;
  const past = [second, first, snapshot(6950, 'SELL', 9, 'PUT')];
  const current = [third, ...past.slice(0, 2), snapshot(7000, 'SELL', 120, 'PUT'),
    snapshot(7100, 'BUY', 100), snapshot(7100, 'SELL', 120)];
  const widget = { config: { flowTapeDisplay: 'track', flowTapeLookbackMinContracts: 9 } };
  const options = { lookbacks: [{ time: start + 2 * minute, history: past }] };
  const build = () => flowTapeWidget.buildProfile(current, widget, options);
  const amounts = (volume) => [volume.sell, volume.buy];
  assert.equal(normalizeWidgetParamValue(WIDGET_PARAM_NAMES.FLOW_TAPE_DISPLAY, 'track'), 'track');

  const profile = build();
  assert.deepEqual(amounts(profile.rows[0].call), [120, 0]);
  assert.deepEqual(amounts(profile.rows[1].call), [10, 90]);
  assert.deepEqual(amounts(profile.rows[1].put), [120, 0]);
  assert.deepEqual(profile.rows[1].history[0], { call: [-20, 80], put: [0, 0] });
  assert.deepEqual(prepareFlowTapeChart(profile).data.labels, ['7100', '7000', '6950']);

  widget.config.flowTapeLookbackMinContracts = 10;
  assert.deepEqual(prepareFlowTapeChart(build()).data.labels, ['7100', '7000']);
  const pastOnly = prepareFlowTapeChart(flowTapeWidget.buildProfile([], widget, options));
  assert.deepEqual(pastOnly.data.labels, ['7000']);
  assert.equal(pastOnly.maxVolume, 80);

  widget.config.flowTapeDisplay = 'net';
  assert.equal(build().rows[1].call.net, 90);
  widget.config.flowTapeDisplay = 'gross';
  assert.deepEqual(amounts(build().rows[1].call), [20, 110]);
  widget.config.flowTapeDisplay = 'track';
  assert.deepEqual(amounts(build().rows[1].call), [10, 90]);
});

test('lookback minimum filters signed NET dots without changing current bars or historical values', () => {
  const widget = { config: { flowTapeDisplay: 'net', flowTapeGreenMinutes: 5 } };
  const current = [snapshot(7000, 'BUY', 2)];
  const past = [
    snapshot(7000, 'BUY', 9),
    snapshot(6950, 'SELL', 10, 'PUT'),
    snapshot(6900, 'BUY', 29),
    snapshot(6900, 'SELL', 20)
  ];
  const options = { lookbacks: [{ time: start, history: past }] };
  const buildChart = () => prepareFlowTapeChart(flowTapeWidget.buildProfile(current, widget, options));
  const defaultChart = buildChart();
  assert.equal(defaultChart.lookbackMinContracts, 10);
  assert.deepEqual(defaultChart.data.labels, ['7000', '6950']);
  assert.deepEqual(defaultChart.rows[0].history[0], { call: 9, put: 0 });
  assert.equal(defaultChart.maxVolume, 10);

  widget.config.flowTapeLookbackMinContracts = 11;
  const higherThreshold = buildChart();
  assert.deepEqual(higherThreshold.data.labels, ['7000']);
  assert.equal(higherThreshold.maxVolume, 2);

  widget.config.flowTapeLookbackMinContracts = 0;
  assert.deepEqual(buildChart().data.labels, ['7000', '6950', '6900']);

  const param = 'flowTapeLookbackMinContracts';
  assert.equal(shouldRefreshOnWidgetParamChange(param), true);
  assert.equal(normalizeWidgetParamValue(param, '', undefined), 10);
  assert.equal(normalizeWidgetParamValue(param, '25', 10), 25);
  assert.equal(normalizeWidgetParamValue(param, '-1', 25), 25);
  assert.equal(normalizeWidgetParamValue(param, '0', 25), 0);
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
  assert.deepEqual(observations.lookbacks(now, minutes).map(({ time, history }) => ({ time, history: [...history] })),
    minutes.map((value, index) => ({
    time: now - value * minute, history: histories[index]
  })));
  assert.equal(observations.lookbacks(now, [0, 15, 60])[0], null);
});

test('rolling lookbacks share completed chunks while retaining exact windows across front eviction', () => {
  const observations = createFlowTapeHistory();
  const initial = Array.from({ length: 300 }, (_, i) => ({ index: i }));
  let latest = initial;
  observations.record(initial, start, 1);
  const firstView = observations.lookbacks(start + minute, [1])[0].history;
  for (let index = 300; index < 560; index++) {
    const previous = latest;
    latest = [...previous.slice(1), { index }];
    observations.record(latest, start + (index - 299) * 1000, 1, previous);
    if (index === 300) {
      const second = observations.lookbacks(start + minute + 1000, [1])[0].history;
      assert.equal(firstView.chunks[1], second.chunks[1]);
    }
  }
  assert.deepEqual([...firstView], initial);
  assert.deepEqual([...observations.lookbacks(start + minute + 260_000, [1])[0].history], latest);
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
  const chart = prepareFlowTapeChart(profile);
  assert.deepEqual(chart.lookbackMinutes, [0, 20, 30]);
  assert.deepEqual(chart.rows[1].history, [null, { call: 25, put: 0 }, null]);

  for (const disabledConfig of [
    { flowTapeLookbackEnabled: false },
    { flowTapeYellowMinutes: 0, flowTapeRedMinutes: 0 }
  ]) {
    const disabled = prepareFlowTapeChart(flowTapeWidget.buildProfile(current, { config: { ...config, ...disabledConfig } }, options));
    assert.deepEqual(disabled.data.labels, ['7000']);
    assert.equal(disabled.rows[0].history, undefined);
    assert.equal(tapeBarVolume(disabled.rows[0].call, 'buy', true), 425);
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
