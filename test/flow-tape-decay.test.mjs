import assert from 'node:assert/strict';
import test from 'node:test';
import { createFlowTapePlot } from '../src/renderer/widgets/flow-tape-plot.mjs';
import { flowTapeWidget } from '../src/renderer/widgets/flow-tape-widget.js';
import { normalizeWidgetParamValue, shouldRefreshOnWidgetParamChange, WIDGET_PARAM_NAMES } from '../src/renderer/widgets/widget-params.js';

test('Flow Tape decay defaults to five minutes and zero disables it', () => {
  const param = WIDGET_PARAM_NAMES.FLOW_TAPE_DECAY_MINUTES;
  assert.equal(normalizeWidgetParamValue(param, '', undefined), 5);
  assert.equal(normalizeWidgetParamValue(param, '', 2.5), 2.5);
  assert.equal(normalizeWidgetParamValue(param, '-1', 0), 0);
  assert.equal(normalizeWidgetParamValue(param, '0', 5), 0);
  assert.equal(shouldRefreshOnWidgetParamChange(param), true);
});

test('Flow Tape draws mode-specific bars, decay and historical dots', (t) => {
  const minute = 60_000;
  const start = 10 * minute;
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const bars = [];
  const dots = [];
  const noop = () => {};
  const paint = {
    globalAlpha: 1,
    setTransform: noop, clearRect: noop, beginPath: noop, moveTo: noop, lineTo: noop, stroke: noop,
    fillText: noop, fill: noop,
    arc(x, y) { dots.push([this.fillStyle, x, y]); },
    createPattern: () => 'hatch',
    fillRect(_x, _y, width) { bars.push([this.fillStyle, this.globalAlpha, width]); }
  };
  let frame;
  let timer;
  const view = {
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    requestAnimationFrame(draw) { frame = draw; return 1; },
    cancelAnimationFrame() { frame = undefined; },
    setTimeout(run) { timer = run; return 1; },
    clearTimeout() { timer = undefined; }
  };
  paint.canvas = {
    ownerDocument: { defaultView: view, createElement: () => ({ getContext: () => paint }) },
    getContext: () => paint
  };
  const plot = createFlowTapePlot(paint.canvas);
  function draw() {
    bars.length = 0;
    frame();
    frame = undefined;
    return bars.map(([color, alpha, width]) => [color, Math.round(alpha * 100), width]);
  }
  const rows = [{
    strike: 6000,
    call: { buy: 10, sell: 5, net: 5, matched: 5, buyTimeMs: start, sellTimeMs: start - 5 * minute },
    put: { buy: 5, sell: 0, net: 5, matched: 0 }
  }];
  const geometry = { scale: 10, spotPosition: null };
  plot.resize(306, 30);
  plot.setDecayMinutes(5);
  plot.update(rows, { ...geometry, net: false });
  assert.deepEqual(draw(), [['hatch', 20, 50], ['#f97316', 100, 100], ['hatch', 100, 50], ['#3b82f6', 100, 50]]);

  now += 2.5 * minute;
  timer();
  assert.deepEqual(draw(), [['hatch', 20, 50], ['#f97316', 60, 100], ['hatch', 60, 50], ['#3b82f6', 100, 50]]);
  now += 2.5 * minute;
  timer();
  assert.deepEqual(draw(), [['hatch', 20, 50], ['#f97316', 20, 100], ['hatch', 20, 50], ['#3b82f6', 100, 50]]);
  assert.equal(timer, undefined);

  rows[0].call.sellTimeMs = now;
  plot.update(rows, { ...geometry, net: true });
  assert.deepEqual(draw(), [['#f97316', 100, 50], ['#3b82f6', 100, 50]]);
  assert.ok(timer);
  plot.setDecayMinutes(0);
  assert.equal(timer, undefined);
  assert.deepEqual(draw(), [['#f97316', 100, 50], ['#3b82f6', 100, 50]]);

  plot.setDecayMinutes(5);
  draw();
  assert.ok(timer);
  plot.destroy();
  assert.equal(timer, undefined);

  const trade = (side, size, time) => ({
    provider: 'tape-contract',
    tape: { records: [{ strike: 6000, call_put: 'CALL', aggressor_buy_sell: side, size_contracts: size, executionTimeMs: time }] }
  });
  const past = [trade('BUY', 10, now - 5 * minute), trade('SELL', 4, now - 2.5 * minute)];
  const trackWidget = { config: { flowTapeDisplay: 'track' } };
  const trackOptions = { lookbacks: [{ time: now - 2.5 * minute, history: past }] };
  const current = [...past, trade('BUY', 2, now)];
  const trackRows = flowTapeWidget.buildProfile(current, trackWidget, trackOptions).rows;
  const trackPlot = createFlowTapePlot(paint.canvas);
  trackPlot.resize(306, 30);
  trackPlot.setDecayMinutes(5);
  trackPlot.update(trackRows, { ...geometry, net: false, minContracts: 4 });
  assert.deepEqual(draw(), [['#f97316', 60, 20], ['#f97316', 100, 80]]);
  assert.deepEqual(dots.splice(0), [['#4ade80', 141, 7.5], ['#4ade80', 241, 7.5]]);

  now += 2.5 * minute;
  const afterSell = flowTapeWidget.buildProfile([...current, trade('SELL', 1, now)], trackWidget, trackOptions).rows;
  trackPlot.update(afterSell, { ...geometry, net: false, minContracts: 5 });
  assert.deepEqual(draw(), [['#f97316', 100, 30], ['#f97316', 60, 70]]);
  assert.deepEqual(dots, [['#4ade80', 241, 7.5]]);
  trackPlot.destroy();
});
