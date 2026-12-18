const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { COLUMNS, readCsv } = require('../src/plugins/local-tape-dumps/format.cjs');
const { loadTapeDumpHistory } = require('../src/plugins/local-tape-dumps/main.cjs');
const { SCHEMA, createTapeContractStore } = require('../src/plugins/tape-contract-datasource/receiver.cjs');
const { createTapeDumpRecorder } = require('../src/plugins/tape-dump-recorder/main.cjs');
const { recorderSettings } = require('../src/plugins/tape-dump-recorder/settings.cjs');

const execution = '2026-12-09T15:00:00.123Z';

function send(store, id, fields = {}) {
  return store.ingestEnvelope({ schema: SCHEMA, kind: 'tape', sentAt: execution, records: [{
    timestamp: execution, timezone: 'America/New_York', underlying: 'SPX', expiration: '2026-12-09',
    strike: 6820, call_put: 'PUT', trade_price: '$1.05', size_contracts: 2, aggressor_buy_sell: 'BUY',
    trade_id_sequence: id, signed_delta_usd: -1250, gamma: -0.02, oi: 34, tape_id: 'capture-id',
    condition_flag: 'comma, "quotes"', ...fields
  }] });
}

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'is-vol-tape-recorder-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('applies new settings to incoming trades without moving buffered trades', async (t) => {
  const directory = await fixture(t);
  const recorder = createTapeDumpRecorder(null);
  t.after(() => recorder.close());
  const store = createTapeContractStore({ onTapeAccepted: recorder.record, now: () => new Date(2026, 11, 9, 18) });
  send(store, 'not-enabled');
  assert.equal(store.drainSnapshot().tape.count, 1);
  await recorder.flush();
  assert.deepEqual(await fs.readdir(directory), []);
  recorder.configure(recorderSettings({ enabled: true, suffix: 'first' }, directory));
  send(store, 'save-as-first');
  recorder.configure(recorderSettings({ enabled: true, suffix: 'second', intervalSeconds: 30 }, directory));
  send(store, 'save-as-second');
  recorder.configure(null);
  const flushWhilePaused = recorder.flush();
  send(store, 'disabled-again');
  recorder.configure(recorderSettings({ enabled: true, suffix: 'third' }, directory));
  send(store, 'arrived-during-backfill');
  await flushWhilePaused;
  const third = await loadTapeDumpHistory({ directory, filter: 'third' });
  assert.deepEqual(third.history.flatMap((snapshot) => snapshot.tape.records.map((trade) => trade.trade_id_sequence)),
    ['disabled-again', 'arrived-during-backfill']);
  recorder.configure(null);
  send(store, 'closed-while-disabled');
  await recorder.close();
  const first = await loadTapeDumpHistory({ directory, filter: 'first' });
  const second = await loadTapeDumpHistory({ directory, filter: 'second' });
  assert.deepEqual(first.history.flatMap((snapshot) => snapshot.tape.records.map((trade) => trade.trade_id_sequence)), ['not-enabled', 'save-as-first']);
  assert.deepEqual(second.history.flatMap((snapshot) => snapshot.tape.records.map((trade) => trade.trade_id_sequence)), ['save-as-second']);
  assert.deepEqual((await fs.readdir(directory)).sort(), [
    '2026-12-09-first-flow.csv', '2026-12-09-second-flow.csv', '2026-12-09-third-flow.csv'
  ]);
});

test('live polls and the saved CSV use the same TICK strike window for an execution minute', async (t) => {
  const directory = await fixture(t);
  const recorder = createTapeDumpRecorder(recorderSettings({ enabled: true, suffix: 'spx-all' }, directory));
  t.after(() => recorder.close());
  let now = Date.parse(execution);
  const store = createTapeContractStore({ onTapeAccepted: recorder.record, now: () => new Date(now) });
  const { trimSnapshotForWidgets } = await import('../src/shared/snapshot-trim.mjs');
  const { buildOptionFlowTickSeries, buildOptionFlowBalancedTickSeries } = await import('../src/shared/option-flow-tick-calculations.mjs');
  const { buildFlowDeltaSeries } = await import('../src/shared/flow-delta-series.mjs');
  const live = [];
  for (let poll = 0; poll < 5; poll++) {
    const spot = 6800 + poll * 50;
    for (let strike = -3; strike <= 3; strike++) {
      now += 1_000;
      send(store, `${poll}:${strike}`, {
        timestamp: new Date(now).toISOString(),
        underlying_price: spot,
        strike: spot + strike * 5,
        iv: strike === 1 ? 0.2 : '20%',
        iv_unit: strike === 1 ? 'decimal' : undefined,
        option_delta: strike === 0 ? 0.35 : undefined,
        size_contracts: strike === 0 ? 100 : 50,
        call_put: 'CALL',
        condition_flag: ''
      });
    }
    live.push(trimSnapshotForWidgets(store.drainSnapshot(), { widgets: [] }));
  }
  await recorder.flush();
  const { history, tradeCount } = await loadTapeDumpHistory({ directory, filter: 'spx-all', startDate: '2026-12-09' });
  assert.equal(tradeCount, 35);
  assert.equal(live.length, 5);
  assert.equal(history.length, 1);
  assert.equal(buildOptionFlowTickSeries(live, { strikeWindow: 'ALL' }).summary.totals.boughtCalls, 2000);
  assert.equal(buildOptionFlowTickSeries(live, { strikeWindow: 3 }).summary.totals.boughtCalls, 400);
  for (const flowDisplayMode of ['cumulative', 'linear', 'ma-1m']) {
    const config = { strikeWindow: 3, flowDisplayMode };
    assert.deepEqual(buildOptionFlowTickSeries(live, config), buildOptionFlowTickSeries(history, config));
    assert.deepEqual(buildOptionFlowBalancedTickSeries(live, config), buildOptionFlowBalancedTickSeries(history, config));
  }
  assert.deepEqual(buildFlowDeltaSeries(live, 'all').points.map((point) => point.value),
    buildFlowDeltaSeries(history, 'all').points.map((point) => point.value));
  const deltas = (snapshots) => snapshots.flatMap(({ tape }) => tape.records.map(({ flowDelta }) => flowDelta.absOptionDelta));
  assert.deepEqual(deltas(live), deltas(history));
  assert.equal(deltas(history)[3], 0.35);
  const slice = { strikeFilter: 'custom', customRange: '0.35-0.35' };
  assert.equal(buildFlowDeltaSeries(history, 'all', slice).points.at(-1).value, -6250);
});

test('backfills drained trades and splits them by local receipt date', async (t) => {
  const directory = await fixture(t);
  const settings = recorderSettings({ enabled: true, suffix: 'SPX-All' }, directory);
  assert.equal(settings.intervalSeconds, 60);
  const recorder = createTapeDumpRecorder(null);
  t.after(() => recorder.close());
  let now = new Date(2026, 11, 9, 23, 59, 59);
  const store = createTapeContractStore({ onTapeAccepted: recorder.record, now: () => now });
  assert.equal(send(store, 'first').accepted, 1);
  assert.equal(send(store, 'first').duplicate, 1);
  assert.equal(store.drainSnapshot().tape.count, 1);
  now = new Date(2026, 11, 10, 0, 0, 1);
  const extendedExecution = '2026-10-25T01:30:00.123Z';
  send(store, 'extended', { timestamp: extendedExecution, timezone: 'ETH' });
  recorder.configure(settings);
  await Promise.all([recorder.flush(), recorder.flush()]);

  assert.deepEqual((await fs.readdir(directory)).sort(), ['2026-12-09-spx-all-flow.csv', '2026-12-10-spx-all-flow.csv']);
  const file = path.join(directory, '2026-12-09-spx-all-flow.csv');
  const [header, row] = readCsv(await fs.readFile(file, 'utf8'));
  assert.deepEqual(header.slice(0, COLUMNS.length), COLUMNS);
  assert.equal(row[header.indexOf('condition/flag')], 'comma, "quotes"');
  assert.equal(row[header.indexOf('oi')], '34');
  assert.equal(row[header.indexOf('tape_id')], 'capture-id');

  const dump = await loadTapeDumpHistory({ directory, filter: 'spx-all', startDate: '2026-10-25' });
  assert.equal(dump.tradeCount, 2);
  const [extended, regular] = dump.history.flatMap((snapshot) => snapshot.tape.records);
  assert.equal(extended.session_segment, 'ETH');
  assert.equal(extended.timestamp, extendedExecution);
  assert.equal(regular.timestamp, execution);
  assert.equal(regular.flowDelta.amount, -1250);
  assert.equal(regular.gamma, -0.02);
});

test('appends to an existing standard CSV after restart and ignores persisted stable IDs', async (t) => {
  const directory = await fixture(t);
  const settings = recorderSettings({ enabled: true, suffix: 'spx-all' }, directory);
  const receivedAt = new Date(2026, 11, 9, 18);
  const file = path.join(directory, '2026-12-09-spx-all-flow.csv');
  const before = `${COLUMNS.join(',')}\n2026-12-09 17:00:00.123,Asia/Nicosia,SPX,2026-12-09,6820,PUT,1.05,2,,,,,,BUY,,first,,,-0.5,-1250,-0.02,34,capture-id`;
  await fs.writeFile(file, before);
  const recorder = createTapeDumpRecorder(null);
  t.after(() => recorder.close());
  const store = createTapeContractStore({ onTapeAccepted: recorder.record, now: () => receivedAt });
  send(store, 'first', { condition_flag: '' });
  send(store, 'distinct', { condition_flag: '' });
  recorder.configure(settings);
  await recorder.close();
  const contents = await fs.readFile(file, 'utf8');
  assert.ok(contents.startsWith(`${before}\n`));
  const [header, ...rows] = readCsv(contents);
  assert.deepEqual(rows.map((row) => row[header.indexOf('trade_id/sequence')]), ['first', 'distinct']);
  const dump = await loadTapeDumpHistory({ directory, filter: 'spx-all' });
  assert.equal(dump.tradeCount, 2);
});

test('retries a failed append on the configured timer without dropping queued trades', async (t) => {
  const directory = await fixture(t);
  const receivedAt = new Date(2026, 11, 9, 18);
  const file = path.join(directory, '2026-12-09-spx-all-flow.csv');
  await fs.mkdir(file);
  let attempted;
  const failure = new Promise((resolve) => { attempted = resolve; });
  const settings = recorderSettings({ enabled: true, suffix: 'spx-all', intervalSeconds: 1 }, directory);
  const recorder = createTapeDumpRecorder(null, { warn: attempted });
  t.after(() => recorder.close());
  const store = createTapeContractStore({ onTapeAccepted: recorder.record, now: () => receivedAt });
  send(store, 'retry');
  recorder.configure(settings);
  let timeout;
  try {
    const watchdog = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Recorder did not retry on time')), 6000);
    });
    await Promise.race([failure, watchdog]);
    await fs.rmdir(file);
    const deadline = Date.now() + 4000;
    let contents = '';
    while (!contents.includes('retry') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      contents = await fs.readFile(file, 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
    }
    assert.match(contents, /retry/);
  } finally {
    clearTimeout(timeout);
  }
  assert.equal((await loadTapeDumpHistory({ directory, filter: 'spx-all' })).tradeCount, 1);
});

test('retries only the unwritten part of a backlog with missing trade IDs', async (t) => {
  const directory = await fixture(t);
  const receivedAt = new Date(2026, 11, 9, 18);
  const file = path.join(directory, '2026-12-09-spx-all-flow.csv');
  const originalOpen = fs.open;
  let attempts = 0;
  t.mock.method(fs, 'open', (filename, flags) => {
    if (filename === file && ++attempts === 2) throw new Error('Second append failed');
    return originalOpen(filename, flags);
  });
  const warnings = [];
  const recorder = createTapeDumpRecorder(null, { warn: (...args) => warnings.push(args) });
  t.after(() => recorder.close());
  const trade = { underlying: 'SPX', expiration: '2026-12-09', strike: 6820, size_contracts: 2, call_put: 'PUT' };
  const executions = 5_001;
  for (let i = 0; i < executions; i++) recorder.record(trade, trade, Date.parse(execution), receivedAt, execution);

  recorder.configure(recorderSettings({ enabled: true, suffix: 'spx-all' }, directory));
  await recorder.flush();
  assert.equal(warnings.length, 1);
  assert.equal(readCsv(await fs.readFile(file, 'utf8')).length, executions);

  await recorder.flush();
  assert.equal(readCsv(await fs.readFile(file, 'utf8')).length, executions + 1);
  assert.equal(attempts, 3);
});
