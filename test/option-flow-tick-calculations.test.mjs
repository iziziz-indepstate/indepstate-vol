import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOptionFlowBalancedTickSeries,
  buildOptionFlowTickSeries
} from '../src/shared/option-flow-tick-calculations.mjs';
import {
  optionFlowBalancedTickWidget,
  optionFlowTickWidget
} from '../src/renderer/widgets/option-flow-tick-widget.js';
import { createWidgetCard } from '../src/renderer/widgets/widget-renderers.js';
import { trimSnapshotForWidgets } from '../src/shared/snapshot-trim.mjs';
import { createTapeContractStore, SCHEMA } from '../src/plugins/tape-contract-datasource/receiver.cjs';

test('TICK compares 0DTE and All in each display mode while retaining one underlying overlay', () => {
  const now = () => new Date('2026-07-08T01:00:00Z');
  const receiver = createTapeContractStore({ now, localZone: 'America/New_York' });
  const tape = [
    record('CALL', 'BUY', 2, 100, { underlying: 'SPY', executed_at: '2026-07-08T00:01:00Z', expiration: '2026-07-07' }),
    record('CALL', 'BUY', 5, 100, { underlying: 'SPY', executed_at: '2026-07-08T00:01:10Z', expiration: '2026-07-08' }),
    record('CALL', 'BUY', 11, 100, { underlying: 'SPY', executed_at: '2026-07-08T00:01:20Z', expiration: '2026-07-07', condition_flag: 'SPREAD' })
  ];
  receiver.ingestEnvelope({ schema: SCHEMA, kind: 'tape', sentAt: now().toISOString(), records: tape });
  const compact = trimSnapshotForWidgets(receiver.drainSnapshot(), { widgets: [] });
  assert.equal(compact.tape.records[0].executionDate, '2026-07-07');
  assert.equal(compact.tape.records[0].flowDelta, undefined);
  const history = [
    snapshot('2026-07-08T00:00:00Z', [record('CALL', 'BUY', 3, 100, { executionDate: '2026-07-07', expiration: '2026-07-07' })]),
    { ...compact, px: 100 }
  ];
  for (const [flowDisplayMode, zeroDte, remaining, all] of [
    ['cumulative', [3, 5], [0, 5], [3, 10]],
    ['linear', [3, 2], [0, 5], [3, 7]],
    ['ma-1m', [3, 2], [0, 5], [3, 7]]
  ]) {
    const config = { strikeWindow: 'ALL', excludeFlaggedTrades: true, flowDisplayMode, flowDeltaScope: 'compare', showUnderlying: true };
    const chart = optionFlowTickWidget.buildTimeSeries(history, { config });
    const zeroLine = chart.datasets.find((d) => d.seriesKey === '0dte-boughtCalls');
    const allLine = chart.datasets.find((d) => d.seriesKey === 'all-boughtCalls');
    assert.deepEqual(zeroLine.data, zeroDte);
    assert.deepEqual(allLine.data, remaining);
    assert.equal(zeroLine.borderDash, undefined);
    assert.deepEqual(allLine.borderDash, [4, 4]);
    assert.equal(allLine.borderColor, '#22c55e99');
    assert.equal(allLine.drawOrder, -1);
    assert.equal(chart.datasets.filter((d) => d.seriesKey === 'underlying').length, 1);
    const tooltip = allLine.tooltipFormatter({ dataset: allLine, dataIndex: 1 });
    assert.ok(tooltip.includes('Increment: 5'));
    assert.ok(tooltip.includes('Matched records: 1 / 3'));
    assert.deepEqual(buildOptionFlowTickSeries(history, { ...config, flowDeltaScope: '0dte' }).datasets[0].data, zeroDte);
    assert.deepEqual(buildOptionFlowTickSeries(history, { ...config, flowDeltaScope: 'all' }).datasets[0].data, all);
    assert.deepEqual(buildOptionFlowBalancedTickSeries(history, config).datasets[0].data, all);
  }
});

test('flag filtering recalculates both TICK widgets across display modes and preserves market context', () => {
  const rows = [undefined, null, '', '   ', 'SPREAD', 0, false].map((condition_flag, i) =>
    record('CALL', 'BUY', 1, 100, { condition_flag, underlying_price: 100, trade_id_sequence: String(i) }));
  // A flagged trade remains the source of the nearest observed strike and spot.
  const context = record('PUT', 'BUY', 50, 105, { condition_flag: 'X', underlying_price: 105 });
  const h = [snapshot('2026-10-12T10:00:00Z', [...rows, context]),
    snapshot('2026-10-12T10:00:30Z', [record('CALL', 'BUY', 2, 100)])];
  const compact = h.map((s) => trimSnapshotForWidgets(s, { widgets: [] }));
  assert.equal(compact[0].tape.records[4].condition_flag, 'SPREAD');
  for (const definition of [optionFlowTickWidget, optionFlowBalancedTickWidget]) {
    for (const flowDisplayMode of ['cumulative', 'linear', 'ma-1m', 'ma-3m', 'ma-5m', 'ma-15m']) {
      const config = { strikeWindow: 'ALL', flowDisplayMode, excludeFlaggedTrades: true };
      const filtered = definition.buildTimeSeries(h, { config });
      const meta = filtered.datasets[0].pointMeta;
      assert.equal(meta[0].increments.boughtCalls, 4);
      assert.equal(meta[0].increments.boughtPuts, 0);
      assert.equal(meta[0].matchedRecords, 4);
      assert.deepEqual(meta[0].allowedStrikes, [100, 105]);
      assert.equal(meta[1].totals.boughtCalls, 6);
      assert.deepEqual(definition.buildTimeSeries(compact, { config }), filtered);
      assert.equal(definition.buildTimeSeries(h, { config: { ...config, excludeFlaggedTrades: false } }).datasets[0].pointMeta[0].increments.boughtCalls, 7);
      assert.deepEqual(definition.buildTimeSeries(h, { config }), filtered);
    }
  }
  const contextOnly = snapshot(h[0].time, [context, ...rows], null);
  const point = buildOptionFlowTickSeries([contextOnly], { strikeWindow: 0, excludeFlaggedTrades: true }).datasets[0].pointMeta[0];
  assert.equal(point.px, 105);
  assert.deepEqual(point.allowedStrikes, [105]);
  assert.equal(point.matchedRecords, 0);
});

test('Flow. TICK reports the skipped share only above 10% of in-scope trades', () => {
  const zeroDte = { executionDate: '2026-07-07', expiration: '2026-07-07' };
  const records = [
    ...Array.from({ length: 9 }, () => record('CALL', 'BUY', 1, 100, zeroDte)),
    record('CALL', 'BUY', 0, 100, zeroDte),
    record('CALL', 'BUY', 0, 105, zeroDte),
    record('CALL', 'BUY', 0, 100, { ...zeroDte, condition_flag: 'SPREAD' }),
    record('CALL', 'BUY', 0, 100, { ...zeroDte, expiration: '2026-07-08' })
  ];
  const history = [snapshot('2026-07-07T14:00:00Z', records)];
  const config = { strikeWindow: 0, excludeFlaggedTrades: true, flowDeltaScope: '0dte' };
  const plot = () => optionFlowTickWidget.buildTimeSeries(history, { config });
  assert.equal(plot().chartOptions.skippedTradesSummary, '');
  records.push(record('CALL', 'BUY', 1, null, zeroDte));
  assert.equal(plot().chartOptions.skippedTradesSummary, 'Skipped trades 2 (18.18%)');
});

test('both widget cards restore signed and ALL values into a text ATM control', () => {
  const originalDocument = globalThis.document;
  globalThis.document = {
    createElement: () => ({ dataset: {}, classList: { add() {} } })
  };
  try {
    for (const definition of [optionFlowTickWidget, optionFlowBalancedTickWidget]) {
      for (const strikeWindow of [3, '+3', '-5', 'ALL']) {
        const card = createWidgetCard({ id: 'flow-test', type: definition.type, config: { strikeWindow } }, definition);
        assert.match(card.innerHTML, /class="widget-control">ATM\s+<input type="text"/);
        assert.ok(card.innerHTML.includes(`data-widget-param-name="strikeWindow" value="${strikeWindow}"`));
        assert.ok(card.innerHTML.includes('placeholder="3 / +3 / -5 / ALL"'));
      }
    }
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
});

function snapshot(time, records, px = 100) {
  return {
    provider: 'tape-contract',
    time,
    px,
    tape: { count: records.length, records },
    contract: { count: 0, records: [] }
  };
}

function record(callPut, side, size, strike, extra = {}) {
  return {
    call_put: callPut,
    aggressor_buy_sell: side,
    size_contracts: size,
    strike,
    ...extra
  };
}

test('linear flow uses each snapshot and preserves cumulative metadata and latest summary', () => {
  const history = [
    snapshot('2026-10-12T10:00:00Z', [
      record('CALL', 'BUY', 10, 100), record('PUT', 'SELL', 2, 100)
    ]),
    snapshot('2026-10-12T10:00:01Z', [
      record('CALL', 'BUY', 2, 100), record('CALL', 'SELL', 6, 100),
      record('PUT', 'BUY', 9, 100), record('PUT', 'SELL', 1, 100),
      record('CALL', 'BUY', 100, 130)
    ])
  ];
  const config = { strikeWindow: 0, flowDisplayMode: 'linear' };
  const tick = buildOptionFlowTickSeries(history, config);
  const balanced = buildOptionFlowBalancedTickSeries(history, config);
  assert.deepEqual(tick.datasets.map((d) => d.data), [[10, 2], [0, 6], [0, 9], [2, 1]]);
  assert.deepEqual(balanced.datasets.map((d) => d.data), [[10, -4], [-2, 8], [12, -12], [1, -12 / 18]]);
  for (const result of [tick, balanced]) {
    const meta = result.datasets[0].pointMeta[1];
    assert.equal(meta.displayMode, 'linear');
    assert.equal(meta.flowWindowMinutes, null);
    assert.deepEqual(meta.displayTotals, meta.increments);
    assert.deepEqual(meta.totals, { boughtCalls: 12, soldCalls: 6, boughtPuts: 9, soldPuts: 3 });
    assert.deepEqual(meta.balances, { callsBalance: 6, putsBalance: 6, directionalBalance: 0, imbalance: 0 });
    assert.equal(result.summary.flowDisplayMode, 'linear');
    assert.equal(result.summary.flowWindowMinutes, null);
  }
  assert.deepEqual(tick.summary.totals, tick.datasets[0].pointMeta[1].increments);
  assert.deepEqual(balanced.summary.balances, balanced.datasets[0].pointMeta[1].displayBalances);

  for (const build of [buildOptionFlowTickSeries, buildOptionFlowBalancedTickSeries]) {
    const zero = build([...history, snapshot('2026-10-12T10:00:02Z', [])], config);
    assert.deepEqual(zero.datasets.map((d) => d.data.at(-1)), [0, 0, 0, 0]);
    assert.deepEqual(build([], config).datasets.map((d) => d.data), [[], [], [], []]);
    const emptySummary = build([], config).summary;
    assert.deepEqual(Object.values(emptySummary.totals || emptySummary.balances), [0, 0, 0, 0]);
  }
});

test('both linear widgets restore selection, trim history and describe the mode in tooltips', () => {
  const originalDocument = globalThis.document;
  globalThis.document = { createElement: () => ({ dataset: {}, classList: { add() {} } }) };
  try {
    const history = [10, 2, 7].map((size, idx) => snapshot(`2026-10-12T10:00:0${idx}Z`, [record('CALL', 'BUY', size, 100)]));
    for (const definition of [optionFlowTickWidget, optionFlowBalancedTickWidget]) {
      const widget = JSON.parse(JSON.stringify({ id: 'linear-test', type: definition.type, config: {
        flowDisplayMode: 'linear', displayPointOffset: 1, displayPointLimit: 1
      } }));
      const card = createWidgetCard(widget, definition);
      assert.match(card.innerHTML, /<option value="cumulative"[^>]*>Cum<\/option>\s*<option value="linear" selected>Linear<\/option>/);
      const series = definition.buildTimeSeries(history, widget);
      assert.equal(series.labels.length, 1);
      assert.deepEqual(series.datasets[0].data, [7]);
      const dataset = series.datasets[0];
      assert.equal(dataset.pointMeta[0].totals.boughtCalls, 19);
      assert.ok(dataset.tooltipFormatter({ dataset, dataIndex: 0, parsed: { y: 7 } }).includes('Mode: linear'));
    }
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
});

for (const build of [buildOptionFlowTickSeries, buildOptionFlowBalancedTickSeries]) {
  test(`${build.name} selects signed observed strike windows and keeps metadata`, () => {
    const history = [snapshot('2026-10-12T10:00:00Z',
      [60, 90, 100, 105, 130, 200].map((strike) => record('CALL', 'BUY', 1, strike)))];
    for (const [strikeWindow, expected] of [
      [1, [90, 100, 105]], ['+3', [100, 105, 130, 200]],
      ['-5', [60, 90, 100]], [-1, [90, 100]],
      [0, [100]], ['+0', [100]], ['-0', [100]], ['+99', [100, 105, 130, 200]],
      ['ALL', [60, 90, 100, 105, 130, 200]], ['bad', [60, 90, 100, 105, 130, 200]]
    ]) {
      const result = build(history, { strikeWindow });
      const meta = result.datasets[0].pointMeta[0];
      assert.deepEqual(meta.allowedStrikes, expected);
      assert.equal(result.datasets[0].data[0], expected.length);
      assert.equal(meta.strikeWindow, strikeWindow === 'bad' ? 3 : strikeWindow === -1 ? '-1' : strikeWindow);
      assert.equal(result.summary.strikeWindow, meta.strikeWindow);
    }
    const tied = build([snapshot('2026-10-12T10:00:00Z', [
      record('CALL', 'BUY', 1, 105), record('CALL', 'BUY', 1, 95)
    ])], { strikeWindow: 0 });
    assert.deepEqual(tied.datasets[0].pointMeta[0].allowedStrikes, [95]);
  });

  test(`${build.name} ALL needs no underlying price and still validates records`, () => {
    const history = [snapshot('2026-10-12T10:00:00Z', [
      record('CALL', 'BUY', 10, 50), record('CALL', 'SELL', 2, 200),
      record('PUT', 'BUY', 3, 300), record('PUT', 'SELL', 1, 400),
      record('CALL', 'BUY', 9, null), record('CALL', 'BUY', 0, 500),
      record('CALL', 'HOLD', 9, 600), record('UNKNOWN', 'BUY', 9, 700)
    ], null)];
    const result = build(history, { strikeWindow: ' all ' });
    const meta = result.datasets[0].pointMeta[0];
    assert.equal(meta.px, null);
    assert.equal(meta.strikeWindow, 'ALL');
    assert.equal(meta.matchedRecords, 4);
    assert.deepEqual(meta.totals, { boughtCalls: 10, soldCalls: 2, boughtPuts: 3, soldPuts: 1 });
    assert.equal(build(history, { strikeWindow: '+3' }).datasets[0].data[0], 0);
  });
}

test('signed windows feed cumulative and MA totals and balanced values before display', () => {
  const history = ['10:00:00', '10:01:00', '10:04:00'].map((time) => snapshot(`2026-10-12T${time}Z`, [
    record('CALL', 'BUY', 50, 90), record('CALL', 'BUY', 10, 100),
    record('CALL', 'SELL', 2, 110), record('PUT', 'BUY', 3, 110), record('PUT', 'SELL', 1, 100)
  ]));
  for (const [flowDisplayMode, factor] of [['cumulative', 3], ['ma-1m', 1]]) {
    const config = { strikeWindow: '+1', flowDisplayMode };
    const tick = buildOptionFlowTickSeries(history, config);
    const balanced = buildOptionFlowBalancedTickSeries(history, config);
    assert.deepEqual(tick.datasets.map((d) => d.data.at(-1)), [10, 2, 3, 1].map((n) => n * factor));
    assert.deepEqual(balanced.datasets.map((d) => d.data.at(-1)), [8 * factor, 2 * factor, 6 * factor, 6 / 16]);
  }
});

test('both widget tooltips describe the configured strike window', () => {
  for (const widget of [optionFlowTickWidget, optionFlowBalancedTickWidget]) {
    for (const [strikeWindow, label] of [[3, '±3'], ['+3', '+3'], ['-5', '-5'], ['ALL', 'ALL']]) {
      const series = widget.buildTimeSeries([snapshot('2026-10-12T10:00:00Z', [record('CALL', 'BUY', 1, 100)])], { config: { strikeWindow } });
      const dataset = series.datasets[0];
      assert.ok(dataset.tooltipFormatter({ dataset, dataIndex: 0, parsed: { y: 1 } }).includes(`Strike window: ${label}`));
    }
  }
});

test('builds four cumulative option flow series from ATM strike window', () => {
  const result = buildOptionFlowTickSeries([
    snapshot('2026-10-12T10:00:00.000Z', [
      record('CALL', 'BUY', 10, 95),
      record('CALL', 'SELL', 3, 100),
      record('PUT', 'BUY', 5, 105),
      record('PUT', 'SELL', 7, 105)
    ]),
    snapshot('2026-10-12T10:01:00.000Z', [
      record('CALL', 'BUY', 2, 100),
      record('PUT', 'SELL', 4, 105)
    ])
  ], { strikeWindow: 1 });

  assert.equal(result.labels.length, 2);
  assert.deepEqual(result.datasets.map((dataset) => dataset.label), [
    'Bought calls',
    'Sold calls',
    'Bought puts',
    'Sold puts'
  ]);
  assert.deepEqual(result.datasets[0].data, [10, 12]);
  assert.deepEqual(result.datasets[1].data, [3, 3]);
  assert.deepEqual(result.datasets[2].data, [5, 5]);
  assert.deepEqual(result.datasets[3].data, [7, 11]);
});

test('filters by strike window and ignores invalid rows', () => {
  const result = buildOptionFlowTickSeries([
    snapshot('2026-10-12T10:00:00.000Z', [
      record('CALL', 'BUY', 10, 100),
      record('CALL', 'BUY', 10, 130),
      record('CALL', 'BUY', '', 100),
      record('CALL', 'HOLD', 10, 100),
      record('PUT', 'SELL', 4, 105)
    ])
  ], { strikeWindow: 1 });

  assert.deepEqual(result.datasets[0].data, [10]);
  assert.deepEqual(result.datasets[3].data, [4]);
  assert.equal(result.datasets[0].pointMeta[0].matchedRecords, 2);
});

test('falls back to tape underlying price when snapshot px is missing', () => {
  const result = buildOptionFlowTickSeries([
    snapshot('2026-10-12T10:00:00.000Z', [
      record('CALL', 'BUY', 10, 95, { underlying_price: '$100.00' }),
      record('CALL', 'BUY', 2, 115, { underlying_price: '$100.00' })
    ], null)
  ], { strikeWindow: 0 });

  assert.deepEqual(result.datasets[0].data, [10]);
  assert.equal(result.datasets[0].pointMeta[0].px, 100);
  assert.deepEqual(result.datasets[0].pointMeta[0].allowedStrikes, [95]);
});

test('parses formatted SPX tape prices for ATM selection', () => {
  const result = buildOptionFlowTickSeries([
    snapshot('2026-10-12T18:24:29.465Z', [
      record('PUT', 'BUY', 1, 7740, { underlying_price: '$7,799.8' }),
      record('PUT', 'SELL', 2, 7800, { underlying_price: '$7,799.8' })
    ], null)
  ], { strikeWindow: 0 });

  assert.equal(result.datasets[2].data[0], 0);
  assert.equal(result.datasets[3].data[0], 2);
  assert.equal(result.datasets[0].pointMeta[0].px, 7799.8);
  assert.deepEqual(result.datasets[0].pointMeta[0].allowedStrikes, [7800]);
});

test('builds cumulative balanced option flow series', () => {
  const result = buildOptionFlowBalancedTickSeries([
    snapshot('2026-10-12T10:00:00.000Z', [
      record('CALL', 'BUY', 10, 100),
      record('CALL', 'SELL', 3, 100),
      record('PUT', 'BUY', 5, 105),
      record('PUT', 'SELL', 8, 105)
    ]),
    snapshot('2026-10-12T10:01:00.000Z', [
      record('CALL', 'BUY', 2, 100),
      record('CALL', 'SELL', 6, 100),
      record('PUT', 'BUY', 9, 105),
      record('PUT', 'SELL', 1, 105)
    ])
  ], { strikeWindow: 1 });

  assert.deepEqual(result.datasets.map((dataset) => dataset.label), [
    'Calls balance',
    'Puts balance',
    'Directional balance',
    'Imbalance'
  ]);
  assert.deepEqual(result.datasets[0].data, [7, 3]);
  assert.deepEqual(result.datasets[1].data, [-3, 5]);
  assert.deepEqual(result.datasets[2].data, [10, -2]);
  assert.deepEqual(result.datasets[3].data, [10 / 26, -2 / 44]);
  assert.deepEqual(result.datasets[0].pointMeta[1].balances, {
    callsBalance: 3,
    putsBalance: 5,
    directionalBalance: -2,
    imbalance: -2 / 44
  });
});

test('balanced option flow uses the ATM strike window and ignores invalid rows', () => {
  const result = buildOptionFlowBalancedTickSeries([
    snapshot('2026-10-12T10:00:00.000Z', [
      record('CALL', 'BUY', 10, 100),
      record('CALL', 'SELL', 3, 100),
      record('CALL', 'BUY', 10, 130),
      record('CALL', 'BUY', '', 100),
      record('CALL', 'HOLD', 10, 100),
      record('PUT', 'SELL', 4, 105)
    ])
  ], { strikeWindow: 1 });

  assert.deepEqual(result.datasets[0].data, [7]);
  assert.deepEqual(result.datasets[1].data, [-4]);
  assert.deepEqual(result.datasets[2].data, [11]);
  assert.deepEqual(result.datasets[3].data, [11 / 17]);
  assert.equal(result.datasets[0].pointMeta[0].matchedRecords, 3);
});

test('balanced option flow parses formatted SPX tape prices for ATM selection', () => {
  const result = buildOptionFlowBalancedTickSeries([
    snapshot('2026-10-12T18:24:29.465Z', [
      record('PUT', 'BUY', 1, 7740, { underlying_price: '$7,799.8' }),
      record('PUT', 'SELL', 2, 7800, { underlying_price: '$7,799.8' }),
      record('CALL', 'BUY', 4, 7800, { underlying_price: '$7,799.8' })
    ], null)
  ], { strikeWindow: 0 });

  assert.deepEqual(result.datasets[0].data, [4]);
  assert.deepEqual(result.datasets[1].data, [-2]);
  assert.deepEqual(result.datasets[2].data, [6]);
  assert.deepEqual(result.datasets[3].data, [1]);
  assert.equal(result.datasets[0].pointMeta[0].px, 7799.8);
  assert.deepEqual(result.datasets[0].pointMeta[0].allowedStrikes, [7800]);
});

test('option flow tick MA modes use trailing timestamp window sums', () => {
  const history = [
    snapshot('2026-10-12T10:00:00.000Z', [
      record('CALL', 'BUY', 10, 100)
    ]),
    snapshot('2026-10-12T10:01:00.000Z', [
      record('CALL', 'SELL', 3, 100),
      record('PUT', 'BUY', 5, 105)
    ]),
    snapshot('2026-10-12T10:04:01.000Z', [
      record('CALL', 'BUY', 2, 100),
      record('PUT', 'SELL', 7, 105)
    ])
  ];

  const byMode = {
    'ma-1m': [2, 0, 0, 7],
    'ma-3m': [2, 0, 0, 7],
    'ma-5m': [12, 3, 5, 7],
    'ma-15m': [12, 3, 5, 7]
  };

  for (const [flowDisplayMode, expectedLastValues] of Object.entries(byMode)) {
    const result = buildOptionFlowTickSeries(history, { strikeWindow: 1, flowDisplayMode });
    assert.deepEqual(result.datasets.map((dataset) => dataset.data.at(-1)), expectedLastValues);
    assert.equal(result.datasets[0].pointMeta.at(-1).displayMode, flowDisplayMode);
    assert.equal(result.datasets[0].pointMeta.at(-1).flowWindowMinutes, Number(flowDisplayMode.match(/\d+/)[0]));
  }
});

test('balanced option flow MA modes derive balances from trailing timestamp window sums', () => {
  const history = [
    snapshot('2026-10-12T10:00:00.000Z', [
      record('CALL', 'BUY', 10, 100),
      record('PUT', 'SELL', 1, 105)
    ]),
    snapshot('2026-10-12T10:01:00.000Z', [
      record('CALL', 'SELL', 3, 100),
      record('PUT', 'BUY', 5, 105)
    ]),
    snapshot('2026-10-12T10:04:01.000Z', [
      record('CALL', 'BUY', 2, 100),
      record('PUT', 'SELL', 7, 105)
    ])
  ];

  const shortWindow = buildOptionFlowBalancedTickSeries(history, { strikeWindow: 1, flowDisplayMode: 'ma-3m' });
  assert.deepEqual(shortWindow.datasets.map((dataset) => dataset.data.at(-1)), [
    2,
    -7,
    9,
    1
  ]);
  assert.deepEqual(shortWindow.datasets[0].pointMeta.at(-1).displayBalances, {
    callsBalance: 2,
    putsBalance: -7,
    directionalBalance: 9,
    imbalance: 1
  });

  const longWindow = buildOptionFlowBalancedTickSeries(history, { strikeWindow: 1, flowDisplayMode: 'ma-5m' });
  assert.deepEqual(longWindow.datasets.map((dataset) => dataset.data.at(-1)), [
    9,
    -3,
    12,
    12 / 28
  ]);
});

test('balanced option flow MA imbalance returns zero when trailing window gross is zero', () => {
  const result = buildOptionFlowBalancedTickSeries([
    snapshot('2026-10-12T10:00:00.000Z', [
      record('CALL', 'HOLD', 10, 100),
      record('PUT', 'SELL', 5, 130)
    ])
  ], { strikeWindow: 0, flowDisplayMode: 'ma-1m' });

  assert.deepEqual(result.datasets.map((dataset) => dataset.data[0]), [0, 0, 0, 0]);
  assert.equal(result.datasets[0].pointMeta[0].displayBalances.imbalance, 0);
});

test('option flow widget display offset trims rendered points without changing cumulative calculation', () => {
  const result = optionFlowTickWidget.buildTimeSeries([
    snapshot('2026-10-12T10:00:00.000Z', [
      record('CALL', 'BUY', 10, 100)
    ]),
    snapshot('2026-10-12T10:01:00.000Z', [
      record('CALL', 'BUY', 2, 100),
      record('PUT', 'SELL', 4, 105)
    ])
  ], {
    config: {
      strikeWindow: 1,
      displayPointOffset: 1,
      displayPointLimit: ''
    }
  });

  assert.equal(result.labels.length, 1);
  assert.deepEqual(result.datasets[0].data, [12]);
  assert.deepEqual(result.datasets[3].data, [4]);
  assert.deepEqual(result.datasets[0].pointMeta[0].totals, {
    boughtCalls: 12,
    soldCalls: 0,
    boughtPuts: 0,
    soldPuts: 4
  });
});

test('balanced option flow widget display limit trims rendered points without changing MA calculation', () => {
  const result = optionFlowBalancedTickWidget.buildTimeSeries([
    snapshot('2026-10-12T10:00:00.000Z', [
      record('CALL', 'BUY', 10, 100)
    ]),
    snapshot('2026-10-12T10:01:00.000Z', [
      record('CALL', 'SELL', 3, 100),
      record('PUT', 'BUY', 5, 105)
    ]),
    snapshot('2026-10-12T10:04:01.000Z', [
      record('CALL', 'BUY', 2, 100),
      record('PUT', 'SELL', 7, 105)
    ])
  ], {
    config: {
      strikeWindow: 1,
      flowDisplayMode: 'ma-5m',
      displayPointOffset: 1,
      displayPointLimit: 1
    }
  });

  assert.equal(result.labels.length, 1);
  assert.deepEqual(result.datasets.map((dataset) => dataset.data[0]), [
    9,
    -2,
    11,
    11 / 27
  ]);
  assert.equal(result.datasets[0].pointMeta[0].flowWindowMinutes, 5);
});
