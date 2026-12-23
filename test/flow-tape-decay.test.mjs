import assert from 'node:assert/strict';
import test from 'node:test';
import { createFlowTapePlot } from '../src/renderer/widgets/flow-tape-plot.mjs';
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

  const trackRows = [{
    strike: 6000, call: { buy: 8, sell: 2, matched: 0 },
    history: [{ call: [-2, 8], put: [0, 0] }]
  }];
  const trackPlot = createFlowTapePlot(paint.canvas);
  trackPlot.resize(306, 30);
  trackPlot.update(trackRows, { ...geometry, net: false, track: true, minContracts: 2 });
  assert.deepEqual(draw(), [['#f97316', 100, 20], ['#f97316', 100, 80]]);
  assert.deepEqual(dots.splice(0), [['#4ade80', 161, 7.5], ['#4ade80', 261, 7.5]]);
  trackPlot.update(trackRows, { ...geometry, net: false, track: true, minContracts: 3 });
  draw();
  assert.deepEqual(dots, [['#4ade80', 261, 7.5]]);
  trackPlot.destroy();
});
