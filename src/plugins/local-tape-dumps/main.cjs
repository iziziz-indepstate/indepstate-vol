const fs = require('node:fs/promises');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { SCHEMA, attachTapeContractAtmPrice, normalizeTapeRecord } = require('../tape-contract-datasource/receiver.cjs');
const { executionMs, parseSignedDeltaUsd, tapeAnalyticsForBatch } = require('../tape-contract-datasource/flow-delta.cjs');
const { CAPTURE_ZONE, FILTER_SLUG, FILE_NAME, COLUMNS, isDate, readCsv, captureZoneForRows } = require('./format.cjs');

const TRADE_TIME = /^(\d{4}-\d{2}-\d{2})[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/;

function number(value) {
  return parseSignedDeltaUsd({ signed_delta_usd: value });
}

function normalizeTrade(row, captureZone) {
  const date = TRADE_TIME.exec(row.timestamp)?.[1];
  if (!date) return null;
  const segment = row.timezone === 'ETH' ? 'ETH' : undefined;
  // The exporter uses ETH in place of its browser time zone for extended hours.
  const timezone = segment ? captureZone : (row.timezone || captureZone);
  // Recorder files include an absolute time to distinguish repeated wall times at a DST change.
  const absolute = row.executed_at ? Date.parse(row.executed_at) : NaN;
  const ms = Number.isFinite(absolute) && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(row.executed_at)
    ? absolute : executionMs({ timestamp: row.timestamp, timezone }, 0, 0);
  if (!Number.isFinite(ms)) return null;
  const timestamp = new Date(ms).toISOString();
  const record = normalizeTapeRecord({
    ...row, timestamp, timezone,
    strike: number(row.strike),
    trade_price: number(row.trade_price),
    size_contracts: number(row['size/contracts']),
    premium: number(row.premium),
    bid: number(row.bid),
    ask: number(row.ask),
    mid: number(row.mid),
    underlying_price: number(row.underlying_price),
    aggressor_buy_sell: row['aggressor/buy_sell'],
    condition_flag: row['condition/flag'],
    trade_id_sequence: row['trade_id/sequence'],
    iv: number(row.IV.replace(/%$/, '')),
    delta: number(row.delta),
    gamma: number(row.gamma)
  });
  if (!record.underlying || !isDate(record.expiration) || !(record.strike > 0) || !(record.size_contracts > 0)) return null;
  record.oi = number(row.oi);
  if (row.IV.endsWith('%')) record.iv_unit = 'percent';
  else if (row.iv_unit) record.iv_unit = row.iv_unit;
  if (row.option_delta) record.option_delta = row.option_delta;
  if (segment) record.session_segment = segment;
  return { date, ms, record };
}

function parseCapture(csv, startDate, endDate) {
  const [header, ...rows] = readCsv(csv);
  if (!header || !COLUMNS.every((key) => header.includes(key))) return null;
  const indices = COLUMNS.map((key) => header.indexOf(key));
  const timestampIndex = header.indexOf('timestamp');
  if (rows.length && !rows.some((row) => TRADE_TIME.test(row[timestampIndex]?.trim()))) return null;
  const captureZone = captureZoneForRows(rows, header.indexOf('timezone'));
  const optionalColumns = ['executed_at', 'option_delta', 'iv_unit']
    .map((key) => [key, header.indexOf(key)]).filter(([, index]) => index >= 0);
  const trades = [];
  let skipped = 0;
  for (const fields of rows) {
    if (fields.length !== header.length) { skipped++; continue; }
    const row = Object.fromEntries(COLUMNS.map((key, index) => [key, fields[indices[index]].trim()]));
    for (const [key, index] of optionalColumns) row[key] = fields[index].trim();
    const trade = normalizeTrade(row, captureZone);
    if (!trade) { skipped++; continue; }
    if ((!startDate || trade.date >= startDate) && (!endDate || trade.date <= endDate)) trades.push(trade);
  }
  return { trades, skipped };
}

function addCapture(merged, trades) {
  // Capture-local IDs can change. Keep the highest multiplicity observed in
  // any single capture so identical prints in one capture remain separate.
  const occurrences = new Map();
  for (const trade of trades) {
    const r = trade.record;
    const identity = JSON.stringify([trade.ms, r.session_segment, r.underlying, r.expiration,
      r.strike, r.call_put, r.trade_price, r.size_contracts, r.premium,
      r.aggressor_buy_sell, r.condition_flag, r.exchange]);
    const occurrence = (occurrences.get(identity) || 0) + 1;
    occurrences.set(identity, occurrence);
    const key = `${identity}:${occurrence}`;
    if (!merged.has(key)) {
      r._dedupeKey = key;
      merged.set(key, trade);
    }
  }
}

function snapshotHistory(trades) {
  const buckets = new Map();
  for (const trade of trades.sort((a, b) => a.ms - b.ms)) {
    const minute = Math.floor(trade.ms / 60_000);
    const bucket = buckets.get(minute) || { records: [], time: trade.record.timestamp };
    bucket.records.push(trade.record);
    bucket.time = trade.record.timestamp;
    buckets.set(minute, bucket);
  }
  return Array.from(buckets.values(), ({ records, time }) => {
    const analytics = tapeAnalyticsForBatch(records.map((record) => ({ ...record, signed_delta_usd: record.delta })), time, Date.parse(time), CAPTURE_ZONE);
    for (let i = 0; i < records.length; i++) Object.assign(records[i], analytics[i]);
    // Contract Data is a capture-time aggregate, without execution timestamps.
    // Observed strikes come from the tape so later aggregates cannot leak into past points.
    return attachTapeContractAtmPrice({
      provider: 'tape-contract', schema: SCHEMA, historical: true, time,
      tape: { records, count: records.length }, contract: { records: [], count: 0 }
    });
  });
}

async function loadTapeDumpHistory({ directory, filter, startDate = '', endDate = '' } = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('Enter an absolute path to the tape dumps folder');
  if (typeof filter !== 'string' || !FILTER_SLUG.test(filter)) throw new Error('Enter a valid Flow Dump Suffix');
  if ((startDate && !isDate(startDate)) || (endDate && !isDate(endDate)) || (startDate && endDate && startDate > endDate)) {
    throw new Error('Enter a valid trade date range');
  }
  const files = await fs.readdir(directory, { withFileTypes: true })
    .catch((err) => { throw new Error(`Cannot read tape dumps folder (${err.code || err.message})`); });
  const merged = new Map();
  let skipped = 0;
  let unsupported = 0;
  let filesRead = 0;
  for (const entry of files.sort((a, b) => b.name.localeCompare(a.name))) {
    if (!entry.isFile() || FILE_NAME.exec(entry.name)?.[2].toLowerCase() !== filter.toLowerCase()) continue;
    try {
      const capture = parseCapture(await fs.readFile(path.join(directory, entry.name), 'utf8'), startDate, endDate);
      if (!capture) { unsupported++; continue; }
      filesRead++;
      skipped += capture.skipped;
      addCapture(merged, capture.trades);
    } catch (err) {
      throw new Error(`${entry.name}: ${err.code || err.message}`);
    }
  }
  let trades = [...merged.values()];
  if (!startDate && !endDate && trades.length) {
    const latest = trades.reduce((date, trade) => trade.date > date ? trade.date : date, '');
    trades = trades.filter((trade) => trade.date === latest);
  }
  return { history: snapshotHistory(trades), tradeCount: trades.length, filesRead, skipped, unsupported };
}

function loadTapeDumpHistoryInWorker(config) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'archive-worker.cjs'), { workerData: config });
    worker.once('message', ({ result, error }) => error ? reject(new Error(error)) : resolve(result));
    worker.once('error', reject);
    worker.once('messageerror', reject);
    worker.once('exit', (code) => reject(new Error(`Tape dump worker exited before returning history (${code})`)));
  });
}

function activateLocalTapeDumps(context) {
  return context.ipc.handle('local-tape-dumps:get-snapshot', (_event, config) => {
    const load = () => loadTapeDumpHistoryInWorker(config);
    return context.profiler?.measure
      ? context.profiler.measure('local-tape-dumps:get-snapshot', { filter: config?.filter }, load)
      : load();
  });
}

module.exports = { activateLocalTapeDumps, loadTapeDumpHistory, loadTapeDumpHistoryInWorker };
