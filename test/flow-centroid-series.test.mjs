import assert from 'node:assert/strict';
import test from 'node:test';
import { buildFlowCentroidSeries } from '../src/shared/flow-centroid-series.mjs';
import { flowCentroidWidget } from '../src/renderer/widgets/flow-centroid-widget.js';

function trade(date, utcTime, fields = {}) {
  return {
    executed_at: `${date}T${utcTime}Z`, underlying: 'SPX', expiration: date,
    strike: 6900, call_put: 'CALL', size_contracts: 1, underlying_price: 6905,
    ...fields
  };
}

function snapshot(records, historical = false) {
  return { provider: 'tape-contract', historical, tape: { records } };
}

test('builds tape candles and independently weights the call and put centroids by contracts', () => {
  const date = '2026-12-14';
  const records = [
    trade(date, '14:34:30', { strike: 6920, size_contracts: 3, underlying_price: '$6,909.00' }),
    trade(date, '14:31:00', { call_put: 'P', strike: 6850, size_contracts: 2, underlying_price: 6913 }),
    trade(date, '14:30:01', { expiration: '2026-12-15', underlying_price: 6906 }),
    trade(date, '14:34:25', { call_put: 'PUT', size_contracts: 3, underlying_price: 6899 }),
    trade(date, '14:31:02'),
    trade(date, '14:31:09', { underlying: 'SPY', underlying_price: 650 }),
    trade(date, '14:40:00', { underlying: 'SPXW', strike: 6925, underlying_price: 6912 })
  ];
  const series = buildFlowCentroidSeries([snapshot(records.slice(0, 3)), snapshot(records.slice(3))]);
  assert.deepEqual(series, buildFlowCentroidSeries([snapshot(records, true)]));
  assert.deepEqual(series.points[0], {
    ms: Date.parse(`${date}T14:30:00Z`),
    candle: { open: 6906, high: 6913, low: 6899, close: 6909 },
    call: 6915, put: 6880,
    callVolume: 4, putVolume: 5,
    callProjection: 6915, putProjection: null
  });
  assert.equal(series.points[1].candle, null);
  assert.equal(series.points[1].call, null);
  assert.equal(series.points[1].callProjection, 6920);
  assert.equal(series.points[2].put, null);
  assert.deepEqual(series.points.at(-1), {
    ms: Date.parse(`${date}T21:00:00Z`), callProjection: 6925, putProjection: null
  });

  const chart = flowCentroidWidget.formatFlowSeries(series);
  assert.equal(chart.datasets[0].candles[0].close, 6909);
  assert.deepEqual(chart.datasets[3].borderDash, [5, 4]);
  assert.match(chart.datasets[0].tooltipFormatter({ dataIndex: 0 }).join('\n'), /5 contracts/);
});

test('uses the entire supplied slice and gives each session an independent fit through its own close', () => {
  const early = '2026-11-27';
  const regular = '2026-11-30';
  const records = [
    trade(early, '17:40:00', { strike: 6900 }),
    trade(early, '17:45:00', { strike: 6930 }),
    trade(early, '17:55:00', { strike: 6910 }),
    trade(early, '18:00:00', { strike: 8000, underlying_price: 8000 }),
    trade(regular, '14:29:59', { strike: 8000, underlying_price: 8000 }),
    trade(regular, '14:31:00', { strike: 6915 }),
    trade(regular, '14:37:00', { strike: 6915 })
  ];
  const { points } = buildFlowCentroidSeries([snapshot(records, true)]);
  const separator = points.findIndex(({ ms }) => ms === null);
  const earlyClose = points[separator - 1];
  assert.equal(earlyClose.ms, Date.parse(`${early}T18:00:00Z`));
  assert.equal(earlyClose.candle, undefined);
  assert.equal(earlyClose.callProjection.toFixed(2), '6917.14');
  const regularOpen = points[separator + 1];
  assert.equal(regularOpen.ms, Date.parse(`${regular}T14:30:00Z`));
  assert.equal(regularOpen.call, 6915);
  assert.equal(points.at(-1).ms, Date.parse(`${regular}T21:00:00Z`));
  assert.equal(points.at(-1).callProjection, 6915);
});

test('retains the partial last bucket without manufacturing prices or extrapolating one point', () => {
  const date = '2026-08-03';
  const records = [
    trade(date, '13:33:19', { underlying_price: '' }),
    trade(date, '13:33:19', { strike: 6910, underlying_price: 6918 }),
    trade(date, '13:33:19', { strike: 6910, underlying_price: 6917 }),
    trade(date, '13:33:20', { underlying_price: 6895, size_contracts: 0 })
  ];
  const { points } = buildFlowCentroidSeries([snapshot(records)]);
  assert.equal(points.length, 1);
  assert.equal(points[0].ms, Date.parse(`${date}T13:30:00Z`));
  assert.deepEqual(points[0].candle, { open: 6918, high: 6918, low: 6895, close: 6895 });
  assert.equal(points[0].callVolume, 3);
  assert.equal(points[0].callProjection, null);
  assert.equal(points[0].put, null);
});

test('shows a live premarket-only slice by default and offers the regular-hours filter', () => {
  const date = '2026-12-17';
  const history = [snapshot([
    trade(date, '08:24:58', { flowDelta: { rth: false }, strike: 6910 }),
    trade(date, '08:30:30', { flowDelta: { rth: false }, strike: 6910, underlying_price: 6907 })
  ])];
  const chart = flowCentroidWidget.buildTimeSeries(history, { config: { displayPointLimit: 0 } });
  assert.equal(chart.labels[0], `${date}T08:20:00.000Z`);
  assert.equal(chart.datasets[0].candles[2].close, 6907);
  assert.equal(chart.labels.at(-1), `${date}T21:00:00.000Z`);
  assert.equal(chart.datasets[3].data.at(-1), 6910);

  const rth = flowCentroidWidget.buildTimeSeries(history, { config: { flowDeltaRthOnly: true } });
  assert.deepEqual(rth.labels, []);
  assert.match(rth.chartOptions.summary, /Turn off RTH Only/);
});

test('post-close observations remain visible without biasing the cash-close fit', () => {
  const date = '2026-12-17';
  const { points, lastSessionClose } = buildFlowCentroidSeries([snapshot([
    trade(date, '20:52:00', { strike: 6910 }),
    trade(date, '20:57:00', { strike: 6915 }),
    trade(date, '21:06:00', { strike: 7400, flowDelta: { rth: false } })
  ])], { rthOnly: false });
  assert.equal(points.find(({ ms }) => ms === lastSessionClose).callProjection, 6915);
  assert.equal(points.at(-1).call, 7400);
  assert.equal(points.at(-1).callProjection, null);
});

test('caps each premarket projection at its own traded strike range, not its centroid range', () => {
  const date = '2026-12-17';
  const { points } = buildFlowCentroidSeries([snapshot([
    trade(date, '08:25:00', { strike: 6900 }),
    trade(date, '08:26:00', { strike: 6850, call_put: 'PUT' }),
    trade(date, '08:30:00', { strike: 6900, size_contracts: 3 }),
    trade(date, '08:30:01', { strike: 6940 }),
    trade(date, '08:30:02', { strike: 6800, call_put: 'PUT' }),
    trade(date, '08:30:03', { strike: 9000, expiration: '2026-12-18' }),
    trade(date, '08:30:04', { strike: 4000, size_contracts: 0, call_put: 'PUT' })
  ])], { rthOnly: false });

  assert.equal(points[1].call, 6910);
  assert.equal(points[1].put, 6800);
  assert.equal(points.at(-1).callProjection, 6940);
  assert.equal(points.at(-1).putProjection, 6800);
  assert.ok(points.every(({ callProjection }) => callProjection >= 6900 && callProjection <= 6940));
  assert.ok(points.every(({ putProjection }) => putProjection >= 6800 && putProjection <= 6850));
});

test('Last keeps recent observations and leaves room for the projection without changing the fit', () => {
  const date = '2026-12-17';
  const start = Date.parse(`${date}T06:00:00Z`);
  const records = Array.from({ length: 110 }, (_, index) => trade(date, '06:00:00', {
    executed_at: new Date(start + index * 300_000).toISOString(),
    strike: index < 99 ? 7000 - index : 6900
  }));
  const history = [snapshot(records)];
  const full = flowCentroidWidget.buildTimeSeries(history, { config: { displayPointLimit: '' } });
  const defaults = flowCentroidWidget.buildTimeSeries(history, { config: {} });
  const last = flowCentroidWidget.buildTimeSeries(history, { config: { displayPointLimit: 5 } });
  const suffix = 106;

  assert.equal(full.labels.at(-1), `${date}T21:00:00.000Z`);
  assert.deepEqual(defaults.labels, full.labels.slice(11, 111));
  assert.deepEqual(last.labels, full.labels.slice(suffix, 111));
  assert.deepEqual(last.datasets[0].candles, full.datasets[0].candles.slice(suffix, 111));
  assert.deepEqual(last.datasets[3].data, full.datasets[3].data.slice(suffix, 111));
  assert.equal(last.datasets[0].candles.at(-1), null);
  assert.equal(last.datasets[3].data.at(-1), full.datasets[3].data[110]);
  assert.equal(last.chartOptions.summary, full.chartOptions.summary);
  assert.equal(last.datasets[0].tooltipFormatter({ dataIndex: 0 })[0],
    full.datasets[0].tooltipFormatter({ dataIndex: suffix })[0]);
});

test('a short observed series fills the remaining Last slots with the projection up to the session close', () => {
  const date = '2026-12-17';
  const history = [snapshot([
    trade(date, '20:37:00', { strike: 6900 }),
    trade(date, '20:42:00', { strike: 6910 }),
    trade(date, '20:47:00', { strike: 6920 })
  ])];
  const limited = flowCentroidWidget.buildTimeSeries(history, { config: { displayPointLimit: 5 } });
  assert.equal(limited.labels.length, 5);
  assert.equal(limited.labels.at(-1), `${date}T20:55:00.000Z`);
  assert.deepEqual(limited.datasets[1].data, [6900, 6910, 6920, null, null]);
  assert.deepEqual(limited.datasets[3].data, [6900, 6910, 6920, 6920, 6920]);

  const throughClose = flowCentroidWidget.buildTimeSeries(history, { config: { displayPointLimit: 100 } });
  assert.equal(throughClose.labels.length, 6);
  assert.equal(throughClose.labels.at(-1), `${date}T21:00:00.000Z`);

  const single = flowCentroidWidget.buildTimeSeries(history, { config: { displayPointLimit: 1 } });
  assert.deepEqual(single.labels, [`${date}T20:45:00.000Z`]);
});
