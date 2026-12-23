const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { activateLocalTapeDumps, loadTapeDumpHistory } = require('../src/plugins/local-tape-dumps/main.cjs');

const header = 'timestamp,timezone,underlying,expiration,strike,call_put,trade_price,size/contracts,premium,bid,ask,mid,underlying_price,aggressor/buy_sell,condition/flag,trade_id/sequence,complex_order_id,exchange,IV,delta,gamma,oi,tape_id';

function trade(date, clock, id, { zone = 'Asia/Nicosia', expiration = date, delta = '1.2M', gamma = '-35K',
  cp = 'PUT', side = 'SELL', size = 15, strike = '7,020', spot = '$7,033.3' } = {}) {
  return `${date} ${clock},${zone},SPX,${expiration},"${strike}",${cp},$40.8,${size},$61K,40.8,40.9,40.85,"${spot}",${side},"A, ""B""",${id},,CBOE,33.10%,${delta},${gamma},628,${id}`;
}

async function archive(t, files) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'is-vol-tape-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await Promise.all(Object.entries(files).map(([name, csv]) => fs.writeFile(path.join(directory, name), csv)));
  return { directory, filter: 'weekly-50k' };
}

test('the archive IPC handler loads tape in a worker and preserves validation errors', async (t) => {
  const date = '2026-12-10';
  const folder = await archive(t, { '2026-12-11-weekly-50k-flow.csv': `${header}\n${trade(date, '16:41:11', 'trade')}` });
  let load;
  activateLocalTapeDumps({ ipc: { handle(channel, handler) {
    assert.equal(channel, 'local-tape-dumps:get-snapshot');
    load = handler;
  } } });
  assert.deepEqual(await load(null, folder), await loadTapeDumpHistory(folder));
  await assert.rejects(load(null, { ...folder, startDate: 'invalid' }), /valid trade date range/);
});

test('reads execution dates, normalizes current CSV, and merges repeated captures', async (t) => {
  const folder = await archive(t, {
    '2026-12-11-weekly-50k-flow.csv': [
      `\uFEFF${header}`,
      trade('2026-12-10', '16:41:11', 'new'),
      trade('2026-12-10', '16:41:11', 'another'),
      trade('2026-12-10', '23:53:55', 'eth', { zone: 'ETH', expiration: '2026-12-11' })
    ].join('\r\n'),
    '2026-12-10-weekly-50k-flow.csv': `${header}\n${trade('2026-12-10', '16:41:11', 'old')}\n${trade('2026-12-09', '16:41:11', 'earlier')}`,
    '2026-12-09-weekly-50k-flow.csv': 'timestamp,timezone,delta\n16:00:00,ETH,8M',
    '2026-12-12-weekly-50k-flow.csv': `${header}\n${trade('2026-12-11', '16:41:11', 'legacy').replace('2026-12-11 16:41:11', '"16:41:11, 12-11"')}`,
    '2026-12-12-spx-1dte-50k-flow.csv': `${header}\n${trade('2026-12-11', '16:41:11', 'other-filter')}`
  });
  const last = await loadTapeDumpHistory(folder);
  assert.equal(last.unsupported, 2);
  assert.equal(last.tradeCount, 3);
  assert.equal(last.history.length, 2);
  const [regular, eth] = last.history;
  assert.equal(regular.time, '2026-12-10T14:41:11.000Z');
  assert.equal(regular.px, 7033.3);
  const row = regular.tape.records[0];
  assert.equal(row.condition_flag, 'A, "B"');
  assert.equal(row.gamma, -35_000);
  assert.equal(row.strike, 7020);
  assert.equal(row.flowDelta.amount, 1_200_000);
  assert.ok(Number.isFinite(row.flowDelta.absOptionDelta));
  assert.notEqual(row._dedupeKey, regular.tape.records[1]._dedupeKey);
  assert.equal(eth.tape.records[0].session_segment, 'ETH');
  assert.equal(eth.time, '2026-12-10T21:53:55.000Z');
  assert.equal(eth.tape.records[0].flowDelta.rth, false);
  assert.equal(eth.tape.records[0].flowDelta.amount, 1_200_000);
  const { buildFlowDeltaSeries } = await import('../src/shared/flow-delta-series.mjs');
  assert.equal(buildFlowDeltaSeries(last.history, 'all').points.at(-1).value, 2_400_000);
  assert.equal(buildFlowDeltaSeries(last.history, 'all', { rthOnly: false }).points.at(-1).value, 3_600_000);
  const earlier = await loadTapeDumpHistory({ ...folder, startDate: '2026-12-09', endDate: '2026-12-09' });
  assert.equal(earlier.tradeCount, 1);
  assert.equal(earlier.history[0].time.slice(0, 10), '2026-12-09');
  const empty = await loadTapeDumpHistory({ ...folder, startDate: '2026-12-11' });
  assert.deepEqual(empty.history, []);
  await assert.rejects(loadTapeDumpHistory({ ...folder, startDate: '2026-12-11', endDate: '2026-12-10' }), /valid trade date range/);
  await assert.rejects(loadTapeDumpHistory({ ...folder, directory: path.join(folder.directory, 'missing') }), /Cannot read tape dumps folder/);
});

test('passes more than 200 points through Flow and restarts the session totals', async (t) => {
  const dates = ['2026-12-09', '2026-12-10'];
  const rows = dates.flatMap((date) => Array.from({ length: 106 }, (_, index) => {
    const iso = new Date(Date.parse(`${date}T16:30:00Z`) + index * 60_000).toISOString();
    return trade(date, iso.slice(11, 19), `${date}:${index}`);
  }));
  const folder = await archive(t, { '2026-12-11-weekly-50k-flow.csv': [header, ...rows].join('\n') });
  const { history } = await loadTapeDumpHistory({ ...folder, startDate: dates[0], endDate: dates[1] });
  const { buildFlowDeltaSeries } = await import('../src/shared/flow-delta-series.mjs');
  const { gammaFlowWidget, gammaImbalanceWidget } = await import('../src/renderer/widgets/gamma-flow-widget.js');
  const { getWidgetDefinition } = await import('../src/renderer/widgets/index.js');
  assert.equal(history.length, 212);
  const { points } = buildFlowDeltaSeries(history, 'all');
  assert.equal(points.length, 212);
  assert.equal(points[105].value, 127_200_000);
  assert.equal(points[106].value, 1_200_000);
  const gamma = gammaFlowWidget.buildTimeSeries(history, { config: { gammaMode: 'revalued' } });
  assert.equal(gamma.labels.length, 212);
  assert.equal(gamma.datasets[0].data[105], -3_710_000);
  assert.equal(gamma.datasets[0].data[106], -35_000);
  assert.equal(gamma.summary.settings.gammaMode, 'executed');
  const imbalance = gammaImbalanceWidget.buildTimeSeries(history, { config: { gammaAnalysis: 'relative' } });
  assert.equal(imbalance.datasets[0].label, 'Raw B');
  assert.equal(imbalance.datasets[0].data.at(-1), -1);
  for (const type of ['option-flow-tick', 'option-flow-balanced-tick']) {
    const widget = getWidgetDefinition(type);
    assert.equal(widget.buildTimeSeries(history, { config: widget.defaultConfig }).labels.length, 212);
  }
});

test('saves the Flow source per tab and keeps both source configurations on switching', async () => {
  const { setTabFlowProvider, sourceForWidget, normalizeTabDataSources } = await import('../src/shared/data-sources.mjs');
  const getDefinition = (type) => ({ providerKey: type === 'flow' ? 'tape-contract' : 'tradingview' });
  const live = { id: 'one', widgets: [{ type: 'flow' }, { type: 'other' }] };
  normalizeTabDataSources(live, getDefinition);
  const archive = structuredClone(live);
  archive.id = 'two';
  archive.dataSources = [];
  normalizeTabDataSources(archive, getDefinition);
  const original = archive.dataSources[0];
  original.providerConfig.pollSec = 12;
  const { source } = setTabFlowProvider(archive, 'local-tape-dumps');
  source.providerConfig.filter = 'spx-1dte-50k';
  const restored = normalizeTabDataSources(JSON.parse(JSON.stringify(archive)), getDefinition);
  assert.equal(sourceForWidget(restored, archive.widgets[0], getDefinition).providerConfig.filter, 'spx-1dte-50k');
  assert.equal(sourceForWidget(restored, archive.widgets[1], getDefinition).providerKey, 'tradingview');
  assert.equal(sourceForWidget(live, archive.widgets[0], getDefinition).providerKey, 'tape-contract');
  assert.equal(setTabFlowProvider(restored, 'tape-contract').source.providerConfig.pollSec, 12);
  assert.equal(setTabFlowProvider(restored, 'local-tape-dumps').source.providerConfig.filter, 'spx-1dte-50k');
});

test('Flow. Tape uses the selected archive range and keeps Call and Put balances separate', async (t) => {
  const [first, second] = ['2026-12-09', '2026-12-10'];
  const buyCall = trade(first, '16:41:11', 'buy-call', { cp: 'CALL', side: 'BUY', size: 120 });
  const folder = await archive(t, {
    '2026-12-10-weekly-50k-flow.csv': [header, buyCall].join('\n'),
    '2026-12-11-weekly-50k-flow.csv': [
      header, buyCall,
      trade(second, '16:41:11', 'sell-call', { cp: 'CALL', size: 40 }),
      trade(second, '16:42:11', 'buy-put', { side: 'BUY', size: 20 }),
      trade(first, '16:42:11', 'sell-put', { size: 60 }),
      trade(second, '16:43:11', 'later-expiry', { size: 20, expiration: '2026-12-11', spot: '$7,027.5' }),
      trade(second, '16:44:11', 'higher-strike', { strike: '7,030', spot: '' })
    ].join('\n')
  });
  const { getWidgetDefinition } = await import('../src/renderer/widgets/index.js');
  const { normalizeTabDataSources, setTabFlowProvider, sourceForWidget } = await import('../src/shared/data-sources.mjs');
  const widget = { type: 'flow-tape', config: {} };
  const definition = getWidgetDefinition(widget.type);
  const tab = { id: 'tab', widgets: [widget] };
  normalizeTabDataSources(tab, getWidgetDefinition);
  assert.equal(sourceForWidget(tab, widget, getWidgetDefinition).providerKey, 'tape-contract');
  const { source } = setTabFlowProvider(tab, 'local-tape-dumps');
  assert.equal(sourceForWidget(tab, widget, getWidgetDefinition), source);
  Object.assign(source.providerConfig, folder, { startDate: first, endDate: second });
  const { history } = await loadTapeDumpHistory(source.providerConfig);
  const profile = definition.buildProfile(history, widget);
  assert.equal(profile.maxVolume, 120);
  assert.equal(profile.spot, 7027.5);
  assert.deepEqual(profile.rows.map((row) => row.strike), [7030, 7020]);
  assert.deepEqual(profile.rows[1], {
    strike: 7020,
    call: { buy: 120, sell: 40, matched: 40, net: 80 },
    put: { buy: 20, sell: 80, matched: 20, net: -60 }
  });

  const { trimSnapshotForWidgets } = await import('../src/shared/snapshot-trim.mjs');
  const live = history.map(({ historical, ...snapshot }) => trimSnapshotForWidgets(snapshot, {
    providerKey: 'tape-contract', widgets: [widget]
  }));
  const amounts = (volume) => volume && { buy: volume.buy, sell: volume.sell, matched: volume.matched, net: volume.net };
  const withoutTradeTimes = (profile) => ({
    ...profile,
    rows: profile.rows.map(({ strike, call, put }) => ({ strike, call: amounts(call), put: amounts(put) }))
  });
  assert.deepEqual(withoutTradeTimes(definition.buildProfile([...live, live[0]], widget)), profile);
  const { buildFlowTapeProfile } = await import('../src/shared/flow-tape-profile.mjs');
  const liveZeroDte = buildFlowTapeProfile(live, { flowTapeZeroDte: true }, Date.parse('2026-12-11T00:30:00Z'));
  assert.equal(liveZeroDte.rows[1].call.net, -40);
  assert.equal(liveZeroDte.rows[1].put.net, 20);

  widget.config = { flowTapeZeroDte: true, flowTapeMinStrike: 7020, flowTapeMaxStrike: 7020 };
  const filtered = definition.buildProfile(history, widget);
  assert.equal(filtered.rows.length, 1);
  assert.equal(filtered.rows[0].put.net, -40);
  assert.equal(definition.buildProfile(history, { config: { ...widget.config, flowTapeIgnoreRange: true } }).rows.length, 2);

  source.providerConfig.startDate = second;
  const { history: secondDay } = await loadTapeDumpHistory(source.providerConfig);
  assert.equal(definition.buildProfile(secondDay, widget).rows[0].call.net, -40);

  const { prepareFlowTapeChart } = await import('../src/renderer/widgets/flow-tape-widget.js');
  const { tapeBarDetail, optionTypes } = await import('../src/renderer/widgets/flow-tape-plot.mjs');
  const gross = prepareFlowTapeChart(profile);
  assert.equal(profile.spot, 7027.5);
  assert.equal(gross.position, 0.375);
  assert.equal(tapeBarDetail(gross.rows[1], optionTypes[0], 'buy', false), 'Call BUY 120 contracts · Matched 40 · Net +80');
  assert.equal(tapeBarDetail(gross.rows[1], optionTypes[1], 'sell', false), 'Put SELL 80 contracts · Matched 20 · Net -60');
  assert.equal(filtered.spot, 7027.5);
  assert.equal(prepareFlowTapeChart(filtered).position, null);

  const netWidget = { config: { flowTapeDisplay: 'net' } };
  const netProfile = definition.buildProfile(history, netWidget);
  assert.deepEqual(withoutTradeTimes(definition.buildProfile([...live, live[0]], netWidget)), netProfile);
  const net = prepareFlowTapeChart(netProfile);
  assert.equal(net.position, 0.375);
  assert.equal(tapeBarDetail(net.rows[1], optionTypes[0], 'buy', true), 'Call NET +80 contracts');
  assert.equal(tapeBarDetail(net.rows[1], optionTypes[1], 'sell', true), 'Put NET -60 contracts');
  assert.equal(tapeBarDetail(net.rows[1], optionTypes[1], 'buy', true), '');
  assert.deepEqual(net.data.datasets.map(({ label, data }) => ({ label, data })), [
    { label: 'Call NET', data: [null, 80] },
    { label: 'Put NET', data: [-15, -60] }
  ]);
  const trackWidget = { config: { flowTapeDisplay: 'track' } };
  const track = prepareFlowTapeChart(definition.buildProfile([...history].reverse(), trackWidget));
  assert.deepEqual(track.data.datasets.map(({ label, data }) => ({ label, data })), [
    { label: 'Call SELL', data: [null, -40] },
    { label: 'Call BUY', data: [null, 80] },
    { label: 'Put SELL', data: [-15, -60] },
    { label: 'Put BUY', data: [0, 0] }
  ]);
  assert.equal(track.rows[1].history, undefined);
  const buy = { strike: 7020, call_put: 'CALL', size_contracts: 120, aggressor_buy_sell: 'BUY' };
  const sell = { ...buy, aggressor_buy_sell: 'SELL' };
  const balanced = prepareFlowTapeChart(definition.buildProfile([{ provider: 'tape-contract', tape: { records: [buy, sell] } }], netWidget));
  assert.deepEqual(balanced.data.labels, []);
  assert.match(balanced.emptyText, /No net volume/);

  const noTrades = definition.buildProfile([], widget);
  assert.match(prepareFlowTapeChart(noTrades).emptyText, /No tape trades/);
  assert.equal(noTrades.spot, null);
});
