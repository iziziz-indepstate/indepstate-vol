const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { executionMs, parseSignedDeltaUsd, tapeAnalyticsForBatch } = require('../src/plugins/tape-contract-datasource/flow-delta.cjs');
const { SCHEMA, createTapeContractStore, startTapeContractReceiver } = require('../src/plugins/tape-contract-datasource/receiver.cjs');

test('reads signed dollar fields without reinterpreting a legacy option Greek', () => {
  assert.equal(parseSignedDeltaUsd({ delta: '-3M' }), -3_000_000);
  assert.equal(parseSignedDeltaUsd({ delta: '$-800K' }), -800_000);
  assert.equal(parseSignedDeltaUsd({ delta: '($1,250.50)' }), -1250.5);
  assert.equal(parseSignedDeltaUsd({ delta: '2.8M' }), 2_800_000);
  assert.equal(parseSignedDeltaUsd({ signed_delta_usd: 0 }), 0);
  assert.equal(parseSignedDeltaUsd({ delta: '0.45' }), null);
});

test('prefers the supplied option delta and estimates legacy SPX prints using their execution time', () => {
  const timestamp = '2026-12-15T17:00:00Z';
  const base = { underlying: 'SPX', expiration: '2026-12-15', timestamp,
    strike: '7,000', underlying_price: '$7,000', iv: '20%', call_put: 'CALL', delta: '$12K' };
  const records = [
    { ...base, option_delta: '-0.45', iv: '' },
    base,
    { ...base, call_put: 'PUT', iv: 0.2, iv_unit: 'decimal' },
    { ...base, iv: '' },
    { ...base, timestamp: '2026-12-15T21:00:00Z' },
    { ...base, expiration: 'invalid' }
  ];
  const deltas = tapeAnalyticsForBatch(records, timestamp, Date.parse(timestamp), 'America/New_York')
    .map(({ flowDelta }) => flowDelta.absOptionDelta);
  assert.equal(deltas[0], 0.45);
  assert.ok(deltas[1] > 0.50 && deltas[1] < 0.51);
  assert.ok(deltas[2] > 0.49 && deltas[2] < 0.50);
  assert.deepEqual(deltas.slice(3), [undefined, undefined, undefined]);
});

test('filters both sides before accumulating delta and counts missing option deltas once', async () => {
  const { flowDeltaWidget } = await import('../src/renderer/widgets/flow-delta-widget.js');
  const { normalizeWidgetParamValue, shouldRefreshOnWidgetParamChange } = await import('../src/renderer/widgets/widget-params.js');
  const date = '2026-12-15';
  const start = Date.parse(`${date}T15:00:00Z`);
  const events = [
    [0.449, 10, 'CALL', true, true], [0.45, -20, 'PUT', true, true],
    [0.55, 30, 'CALL', false, true], [0.551, -40, 'PUT', false, true],
    [undefined, 50, 'CALL', true, true], [undefined, 60, 'CALL', false, false]
  ];
  const records = events.map(([absOptionDelta, amount, call_put, zeroDte, rth], i) => ({
    call_put, flowDelta: { date, ms: start + i * 60_000, amount, zeroDte, rth, absOptionDelta }
  }));
  const plot = (flowDeltaStrikeFilter, config = {}, tape = records) => flowDeltaWidget.buildTimeSeries(
    [{ provider: 'tape-contract', tape: { records: tape } }], { config: { flowDeltaStrikeFilter, ...config } });
  assert.equal(plot().datasets[0].data.at(-1), 30);
  assert.doesNotMatch(plot().title, /Missing option delta/);
  assert.equal(plot('otm').datasets[0].data.at(-1), 10);
  assert.equal(plot('itm').datasets[0].data.at(-1), -40);
  assert.deepEqual(plot('atm', { flowDeltaView: 'split' }).datasets.map(({ data }) => data), [[-20, -20], [0, 30]]);
  assert.deepEqual(plot('atm', { flowDeltaScope: 'compare' }).datasets.map(({ data }) => data), [[-20, -20], [0, 30]]);
  assert.match(plot('atm', { flowDeltaScope: 'compare' }).title, /Missing option delta: 1 skipped/);
  assert.match(plot('atm', { flowDeltaRthOnly: false }).title, /Missing option delta: 2 skipped/);
  assert.deepEqual(plot('atm', { flowDeltaScope: '0dte' }).datasets[0].data, [-20]);
  assert.deepEqual(plot('custom', { flowDeltaCustomRange: '0.55-0.55' }).datasets[0].data, [30]);
  assert.match(plot('atm', {}, records.slice(4)).title, /No data for this slice/);
  assert.match(plot('atm', {}, records.slice(0, 1)).title, /No trades match this delta slice/);
  assert.equal(normalizeWidgetParamValue('flowDeltaCustomRange', '0,2 – 0,7'), '0.2-0.7');
  assert.equal(normalizeWidgetParamValue('flowDeltaCustomRange', '0.8-0.2', '0.3-0.4'), '0.3-0.4');
  assert.ok(shouldRefreshOnWidgetParamChange('flowDeltaStrikeFilter'));
  assert.ok(shouldRefreshOnWidgetParamChange('flowDeltaCustomRange'));
});

test('shows OTM, ATM and ITM on one timeline without carrying balances across archive sessions', async () => {
  const { flowDeltaWidget } = await import('../src/renderer/widgets/flow-delta-widget.js');
  const { normalizeWidgetParamValue } = await import('../src/renderer/widgets/widget-params.js');
  const trade = (date, minute, absOptionDelta, amount, zeroDte, call_put = 'CALL') => ({
    call_put, flowDelta: { date, ms: Date.parse(`${date}T15:${minute}:00Z`), amount, absOptionDelta, zeroDte, rth: true }
  });
  const first = '2026-12-15';
  const second = '2026-12-16';
  const history = [{ provider: 'tape-contract', historical: true, tape: { records: [
    trade(first, '00', 0.3, 10, true),
    trade(first, '01', 0.45, -20, true, 'PUT'),
    trade(first, '01', 0.7, 30, false),
    trade(first, '02', undefined, 60, true),
    trade(second, '00', 0.55, -40, false, 'PUT')
  ] } }];
  const plot = (flowDeltaScope, flowDeltaView, options = {}) => flowDeltaWidget.buildTimeSeries(history, {
    config: { flowDeltaStrikeFilter: 'slices', flowDeltaScope, flowDeltaView, ...options }
  });
  assert.equal(normalizeWidgetParamValue('flowDeltaStrikeFilter', 'slices'), 'slices');
  const all = plot('all');
  assert.equal(all.chartOptions.compactLegend, true);
  assert.equal(all.chartOptions.flowDeltaSummary, '');
  assert.equal(all.chartOptions.flowDeltaLegendSummary.split('\n').slice(0, 3).join('\n'), 'OTM: —\nATM: -$40\nITM: —');
  assert.equal(all.chartOptions.flowDeltaAsinh, 1_000_000);
  const linear = plot('all', 'total', { flowDeltaScale: 'linear' });
  assert.equal(linear.chartOptions.flowDeltaAsinh, 0);
  assert.deepEqual(linear.datasets.map(({ data }) => data), all.datasets.map(({ data }) => data));
  assert.equal(linear.title, all.title);
  assert.equal(plot('all', 'total', { flowDeltaStrikeFilter: 'otm' }).chartOptions.flowDeltaAsinh, 0);
  assert.equal(normalizeWidgetParamValue('flowDeltaScale', undefined), 'compressed');
  assert.deepEqual(all.datasets.map(({ data }) => data), [[10, 10, null], [null, -20, -40], [null, 30, null]]);
  assert.equal(new Set(all.datasets.map(({ borderColor }) => borderColor)).size, 3);
  assert.match(all.title, /Missing option delta: 1 skipped/);
  assert.deepEqual(plot('0dte').datasets.map(({ data }) => data), [[10, 10], [null, -20], [null, null]]);
  const compare = plot('compare');
  assert.match(compare.chartOptions.flowDeltaLegendSummary, /ATM: 0DTE — · All -\$40\n/);
  assert.match(compare.chartOptions.flowDeltaLegendSummary, /Missing option delta: 1 skipped/);
  assert.deepEqual(compare.datasets.map(({ data }) => data), [
    [10, 10, null], [0, 0, null], [null, -20, null], [null, 0, -40], [null, null, null], [null, 30, null]
  ]);
  assert.deepEqual(compare.datasets.map(({ borderDash }) => Boolean(borderDash)), [false, true, false, true, false, true]);
  assert.match(compare.datasets[2].tooltipFormatter({ dataIndex: 1 })[1], /ATM 0DTE Delta/);
  assert.equal(compare.datasets[3].tooltipFormatter({ dataIndex: 2 })[1], 'ATM All Delta (USD): -$40');
  assert.match(compare.title, /Missing option delta: 1 skipped/);
  const split = plot('compare', 'split');
  assert.deepEqual(split.datasets.map(({ borderColor }) => borderColor), [
    '#38bdf8', '#fde047', '#38bdf899', '#fde04799',
    '#3b82f6', '#ffaf33', '#3b82f699', '#ffaf3399',
    '#a78bfa', '#f97316', '#a78bfa99', '#f9731699'
  ]);
  assert.match(split.chartOptions.flowDeltaLegendSummary, /Put -\$40 · Call \$0\n/);
  assert.equal(new Set(split.datasets.map(({ seriesKey }) => seriesKey)).size, 12);

  const large = flowDeltaWidget.buildTimeSeries([{ provider: 'tape-contract', tape: { records: [
    trade(first, '00', 0.3, 1200.34, true),
    trade(first, '00', 0.5, 4_000_000.34, true),
    trade(first, '00', 0.7, -1_250_000_000.34, true)
  ] } }], { config: { flowDeltaStrikeFilter: 'slices' } });
  assert.equal(large.chartOptions.flowDeltaLegendSummary, 'OTM: $1.2K\nATM: $4M\nITM: -$1.3B');
  assert.equal(large.datasets[2].tooltipFormatter({ dataIndex: 0 })[1], 'ITM Delta (USD): -$1.3B');
});

test('uses New York execution dates across DST and leaves undated previous-day prints unresolved', () => {
  const winter = Date.parse('2026-01-05T16:00:00Z');
  const summer = Date.parse('2026-07-07T16:00:00Z');
  assert.equal(executionMs({ timestamp: '09:30:01.000' }, winter, winter), Date.parse('2026-01-05T14:30:01Z'));
  assert.equal(executionMs({ timestamp: '09:30:01.000, 07-06' }, summer, summer), Date.parse('2026-07-06T13:30:01Z'));
  assert.equal(executionMs({ timestamp: '09:30:01.000' }, winter, summer), NaN);
  assert.equal(executionMs({ timestamp: '2026-07-30T09:30:00-04:00' }, summer, summer), Date.parse('2026-07-30T13:30:00Z'));
});

test('Flow. Delta uses only retained snapshots and clears both views with the source', async (t) => {
  const now = () => new Date('2026-07-07T15:00:00Z');
  const store = createTapeContractStore({ now, localZone: 'America/New_York' });
  const server = startTapeContractReceiver({ store, port: 0 });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const { trimSnapshotForWidgets } = await import('../src/shared/snapshot-trim.mjs');
  const { getWidgetDefinition } = await import('../src/renderer/widgets/index.js');
  const widget = getWidgetDefinition('flow-delta');
  const history = [];
  const base = { underlying: 'SPX', expiration: '2026-07-07', size_contracts: 9, aggressor_buy_sell: 'SELL' };
  async function post(records) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/tape-contract/batch`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schema: SCHEMA, kind: 'tape', sentAt: now().toISOString(), records })
    });
    assert.equal(response.status, 200);
    const snapshot = store.drainSnapshot();
    if (!snapshot.noop) history.push(trimSnapshotForWidgets(snapshot, {}));
  }
  const put = { ...base, timestamp: '10:15:00', call_put: 'PUT', delta: '-800K', trade_id_sequence: 'put' };
  const call = { ...base, timestamp: '10:30:00', call_put: 'CALL', delta: '3M', trade_id_sequence: 'call' };
  const laterExpiry = {
    ...base, expiration: '2026-07-08', timestamp: '10:31:00', call_put: 'CALL',
    delta: '100K', trade_id_sequence: 'later-expiry'
  };
  await post([call]);
  await post([put, call, laterExpiry]);
  const plot = (flowDeltaView, flowDeltaScope) => widget.buildTimeSeries(history, { config: { flowDeltaView, flowDeltaScope } });
  assert.equal(widget.defaultConfig.flowDeltaScope, 'all');
  assert.equal(widget.defaultConfig.flowDeltaView, 'total');
  assert.deepEqual(plot('total', 'all').datasets[0].data, [-800_000, 2_200_000, 2_300_000]);
  const split = plot('split', '0dte');
  assert.deepEqual(split.datasets.map(({ borderColor, data }) => ({ borderColor, data })), [
    { borderColor: '#3b82f6', data: [-800_000, -800_000] },
    { borderColor: '#f97316', data: [0, 3_000_000] }
  ]);
  assert.doesNotMatch(split.title, /First available trade/);
  assert.doesNotMatch(split.chartOptions.flowDeltaSummary, /First available trade/);

  history.shift();
  assert.deepEqual(plot('total', 'all').datasets[0].data, [-800_000, -700_000]);
  history.length = 0;
  assert.deepEqual(plot('total', 'all').datasets[0].data, []);
  assert.deepEqual(plot('split', '0dte').datasets.map(({ data }) => data), [[], []]);
  assert.match(plot('total', 'all').title, /No usable trades/);

  await post([{ ...call, timestamp: '10:32:00', delta: '1K', trade_id_sequence: 'after-reset' }]);
  assert.deepEqual(plot('total', 'all').datasets[0].data, [1000]);
});

test('preserves local-clock correction and marks prints after the early close as non-RTH', () => {
  const localNow = () => new Date('2026-12-10T19:06:00Z');
  const localStore = createTapeContractStore({ now: localNow, localZone: 'Asia/Nicosia' });
  const base = { underlying: 'SPX', expiration: '2026-12-10', timezone: 'America/New_York' };
  localStore.ingestEnvelope({ schema: SCHEMA, kind: 'tape', sentAt: localNow().toISOString(), records: [
    { ...base, timestamp: '21:05:57.000', delta: '2.9M', trade_id_sequence: 'live' },
    { ...base, timestamp: '19:37:00.000, 12-10', delta: '-40K', trade_id_sequence: 'older' }
  ] });
  assert.deepEqual(localStore.drainSnapshot().tape.records.map(({ flowDelta }) => [flowDelta.ms, flowDelta.amount]), [
    [Date.parse('2026-12-10T19:05:57Z'), 2_900_000],
    [Date.parse('2026-12-10T17:37:00Z'), -40_000]
  ]);

  const earlyNow = () => new Date('2026-11-27T18:20:00Z');
  const earlyStore = createTapeContractStore({ now: earlyNow, localZone: 'America/New_York' });
  earlyStore.ingestEnvelope({ schema: SCHEMA, kind: 'tape', sentAt: earlyNow().toISOString(), records: [
    { ...base, expiration: '2026-11-30', timestamp: '12:59:59', delta: '1K', trade_id_sequence: 'regular' },
    { ...base, expiration: '2026-11-30', timestamp: '13:00:01', delta: '2K', trade_id_sequence: 'after' }
  ] });
  assert.deepEqual(earlyStore.drainSnapshot().tape.records.map(({ flowDelta }) => [flowDelta.amount, flowDelta.rth]), [
    [1000, true], [2000, false]
  ]);
});

test('RTH Only defaults on and switching it off adds extended-hours trades to both comparison series', async () => {
  const { getWidgetDefinition } = await import('../src/renderer/widgets/index.js');
  const { normalizeWidgetParamValue, shouldRefreshOnWidgetParamChange } = await import('../src/renderer/widgets/widget-params.js');
  const now = () => new Date('2026-07-07T21:00:00Z');
  const store = createTapeContractStore({ now, localZone: 'America/New_York' });
  const base = { underlying: 'SPX', expiration: '2026-07-07', call_put: 'CALL' };
  store.ingestEnvelope({ schema: SCHEMA, kind: 'tape', sentAt: now().toISOString(), records: [
    { ...base, timestamp: '08:59:00', delta: '2K', trade_id_sequence: 'pre' },
    { ...base, timestamp: '09:30:00', delta: '3K', trade_id_sequence: 'rth' },
    { ...base, timestamp: '16:01:00', delta: '4K', trade_id_sequence: 'after-0dte' },
    { ...base, expiration: '2026-07-08', timestamp: '16:10:00', delta: '5K', trade_id_sequence: 'rth-later-expiration' },
    { ...base, expiration: '2026-07-08', timestamp: '16:16:00', delta: '6K', trade_id_sequence: 'after' }
  ] });
  const { trimSnapshotForWidgets } = await import('../src/shared/snapshot-trim.mjs');
  const history = [trimSnapshotForWidgets(store.drainSnapshot(), { widgets: [] })];
  const widget = getWidgetDefinition('flow-delta');
  const compare = (config) => widget.buildTimeSeries(history, { config: { flowDeltaScope: 'compare', ...config } });
  assert.equal(widget.defaultConfig.flowDeltaRthOnly, true);
  assert.deepEqual(compare({}).datasets.map(({ data }) => data), [[3000, 3000], [0, 5000]]);
  const off = normalizeWidgetParamValue('flowDeltaRthOnly', false);
  assert.equal(off, false);
  assert.ok(shouldRefreshOnWidgetParamChange('flowDeltaRthOnly'));
  assert.deepEqual(compare({ flowDeltaRthOnly: off }).datasets.map(({ data }) => data), [
    [2000, 5000, 9000, 9000, 9000], [0, 0, 0, 5000, 11_000]
  ]);
});

test('starts a new session from the latest retained execution date', async () => {
  const { buildFlowDeltaSeries } = await import('../src/shared/flow-delta-series.mjs');
  const record = (date, amount, zeroDte = true) => ({
    call_put: 'PUT', flowDelta: { date, ms: Date.parse(`${date}T14:00:00Z`), amount, zeroDte }
  });
  const history = [{ provider: 'tape-contract', tape: { records: [
    record('2026-07-07', 3000),
    record('2026-07-08', -2000, false),
    record('2026-07-07', 1000)
  ] } }];
  assert.deepEqual(buildFlowDeltaSeries(history, 'all').points.map(({ value }) => value), [-2000]);
  assert.deepEqual(buildFlowDeltaSeries(history, '0dte').points, []);
});

test('Flow. Delta reports the skipped share only above 10% of in-scope trades', async () => {
  const { flowDeltaWidget } = await import('../src/renderer/widgets/flow-delta-widget.js');
  const trade = (amount, { rth = true, zeroDte = true } = {}) => ({
    call_put: 'CALL', flowDelta: {
      date: '2026-07-07', ms: Date.parse('2026-07-07T14:00:00Z'), amount, rth, zeroDte
    }
  });
  const records = [
    ...Array.from({ length: 9 }, () => trade(100)),
    trade(null),
    trade(null, { rth: false }),
    trade(100, { zeroDte: false })
  ];
  const history = [{ provider: 'tape-contract', tape: { records } }];
  const plot = () => flowDeltaWidget.buildTimeSeries(history, { config: { flowDeltaScope: '0dte' } });
  assert.doesNotMatch(plot().chartOptions.flowDeltaSummary, /Skipped trades/);
  records.push(trade(null));
  assert.match(plot().chartOptions.flowDeltaSummary, /Skipped trades 2 \(18\.18%\)/);
});

test('comparison aligns 0DTE and All by minute and styles only the All overlay', async () => {
  const { getWidgetDefinition } = await import('../src/renderer/widgets/index.js');
  const { normalizeWidgetParamValue } = await import('../src/renderer/widgets/widget-params.js');
  const widget = getWidgetDefinition('flow-delta');
  const date = '2026-07-07';
  const trade = (clock, amount, zeroDte, call_put) => ({
    call_put, flowDelta: { date, ms: Date.parse(`${date}T${clock}Z`), amount, zeroDte }
  });
  const history = [{ provider: 'tape-contract', tape: { records: [
    trade('14:14:00', 100, false, 'CALL'),
    trade('14:15:00', -20, true, 'PUT'),
    trade('14:15:30', 5, false, 'CALL'),
    trade('14:16:00', 3, false, 'CALL')
  ] } }];
  const plot = (flowDeltaView) => widget.buildTimeSeries(history, {
    config: { flowDeltaView, flowDeltaScope: normalizeWidgetParamValue('flowDeltaScope', 'compare') }
  });
  const total = plot('total');
  assert.deepEqual(total.labels, ['14:14:00', '14:15:30', '14:16:00'].map((clock) => `${date}T${clock}.000Z`));
  assert.deepEqual(total.datasets.map(({ data }) => data), [[null, -20, -20], [100, 105, 108]]);
  assert.match(total.chartOptions.flowDeltaSummary, /All \$108/);
  assert.equal(total.datasets[0].borderDash, undefined);
  assert.deepEqual(total.datasets[1].borderDash, [4, 4]);
  assert.equal(total.datasets[1].borderColor, '#38bdf899');
  assert.equal(total.datasets[1].drawOrder, -1);

  const split = plot('split');
  assert.deepEqual(split.datasets.map(({ data, borderColor }) => [data, borderColor]), [
    [[null, -20, -20], '#3b82f6'],
    [[null, 0, 0], '#f97316'],
    [[0, 0, 0], '#3b82f699'],
    [[100, 105, 108], '#f9731699']
  ]);
  assert.equal(new Set(split.datasets.map(({ seriesKey }) => seriesKey)).size, 4);
});
