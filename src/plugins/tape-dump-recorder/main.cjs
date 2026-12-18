const fs = require('node:fs/promises');
const path = require('node:path');
const {
  CAPTURE_ZONE, COLUMNS, isDate, readCsv, captureZoneForRows
} = require('../local-tape-dumps/format.cjs');
const { executionMs, localTime, parseSignedDeltaUsd } = require('../tape-contract-datasource/flow-delta.cjs');

const RECORDER_COLUMNS = [...COLUMNS, 'executed_at', 'option_delta', 'iv_unit'];
const APPEND_BATCH_SIZE = 5_000;
const SHUTDOWN_IDLE_TIMEOUT_MS = 5000;

function csvRow(values) {
  return values.map((value) => {
    const text = String(value ?? '');
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }).join(',');
}

function captureDate(receivedAt) {
  const year = String(receivedAt.getFullYear()).padStart(4, '0');
  const month = String(receivedAt.getMonth() + 1).padStart(2, '0');
  const day = String(receivedAt.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function tradeRow(raw, trade, ms, receivedAt, sentAt) {
  const extended = raw.timezone === 'ETH' || raw.session_segment === 'ETH';
  if (!Number.isFinite(ms) && extended) {
    ms = executionMs(raw, Date.parse(sentAt), receivedAt.getTime(), { zoneOverride: CAPTURE_ZONE });
  }
  if (!Number.isFinite(ms) || !trade.underlying || !isDate(trade.expiration)
    || !(trade.strike > 0) || !(trade.size_contracts > 0)) return null;

  return {
    extended, ms, id: trade.trade_id_sequence,
    fields: {
      underlying: trade.underlying, expiration: trade.expiration, strike: trade.strike,
      call_put: trade.call_put, trade_price: trade.trade_price, 'size/contracts': trade.size_contracts,
      premium: raw.premium, bid: trade.bid, ask: trade.ask, mid: trade.mid, underlying_price: trade.underlying_price,
      'aggressor/buy_sell': trade.aggressor_buy_sell, 'condition/flag': trade.condition_flag,
      'trade_id/sequence': trade.trade_id_sequence, complex_order_id: trade.complex_order_id,
      exchange: trade.exchange, IV: trade.iv, delta: parseSignedDeltaUsd(raw), gamma: raw.gamma,
      oi: raw.oi, tape_id: raw.tape_id, executed_at: new Date(ms).toISOString(),
      option_delta: raw.option_delta, iv_unit: raw.iv_unit
    }
  };
}

function serializeTrade(trade, header, zone) {
  const { date, clock } = localTime(trade.ms, zone);
  const fields = { ...trade.fields, timestamp: `${date} ${clock}`, timezone: trade.extended ? 'ETH' : zone };
  return csvRow(header.map((column) => fields[column]));
}

function loadFileState(contents) {
  if (!contents) {
    return { header: RECORDER_COLUMNS, zone: CAPTURE_ZONE, ids: new Set(), prefix: `${csvRow(RECORDER_COLUMNS)}\n` };
  }
  const [header, ...rows] = readCsv(contents);
  if (!header || !COLUMNS.every((column) => header.includes(column))
    || rows.some((row) => row.length !== header.length)) {
    throw new Error('Existing file does not match the Tape Dumps CSV format');
  }
  const idIndex = header.indexOf('trade_id/sequence');
  const ids = new Set(rows.map((row) => row[idIndex].trim()).filter(Boolean));
  return {
    header, ids, zone: captureZoneForRows(rows, header.indexOf('timezone')),
    prefix: /[\r\n]$/.test(contents) ? '' : '\n'
  };
}

function sameFile(previous, current) {
  return previous?.ino === current.ino && previous.dev === current.dev
    && previous.size === current.size && previous.mtimeMs === current.mtimeMs;
}

async function appendBytes(file, bytes, originalSize) {
  let written = 0;
  try {
    while (written < bytes.length) {
      const { bytesWritten } = await file.write(bytes, written, bytes.length - written);
      if (!bytesWritten) throw new Error('Tape dump write made no progress');
      written += bytesWritten;
    }
  } catch (error) {
    if (written > 0 && (await file.stat()).size === originalSize + written) await file.truncate(originalSize);
    throw error;
  }
}

async function appendTrades(filename, trades, cached) {
  const file = await fs.open(filename, 'a+');
  try {
    const before = await file.stat();
    const state = sameFile(cached?.stat, before) ? cached : loadFileState(await file.readFile('utf8'));
    const ids = new Set();
    const lines = [];
    for (const trade of trades) {
      if (trade.id && (ids.has(trade.id) || state.ids.has(trade.id))) continue;
      lines.push(serializeTrade(trade, state.header, state.zone));
      if (trade.id) ids.add(trade.id);
    }
    if (lines.length > 0) {
      const bytes = Buffer.from(`${state.prefix}${lines.join('\n')}\n`);
      await appendBytes(file, bytes, before.size);
      state.prefix = '';
      for (const id of ids) state.ids.add(id);
    }
    state.stat = await file.stat();
    return state;
  } finally {
    await file.close();
  }
}

function createTapeDumpRecorder(initialSettings, { warn = console.warn } = {}) {
  const pending = new Map();
  const pausedByDate = new Map();
  let settings;
  let timer;
  let flushInProgress;
  let flushRequested = false;
  let cachedFilename;
  let cachedFile;
  let skipped = 0;
  let closed = false;
  let closing;
  let shutdownTimer;

  function recordingFile(date) {
    return path.join(settings.directory, `${date}-${settings.suffix}-flow.csv`);
  }

  function record(raw, normalized, ms, receivedAt, sentAt) {
    if (closed) return;
    const row = tradeRow(raw, normalized, ms, receivedAt, sentAt);
    if (!row) {
      skipped++;
      return;
    }
    const date = captureDate(receivedAt);
    const queue = settings ? pending : pausedByDate;
    const key = settings ? recordingFile(date) : date;
    if (!queue.has(key)) queue.set(key, []);
    queue.get(key).push(row);
  }

  async function writePending() {
    if (skipped) {
      warn(`Tape dump recorder skipped ${skipped} trades without a valid execution time or contract`);
      skipped = 0;
    }
    for (const filename of [...pending.keys()]) {
      const batch = pending.get(filename);
      pending.set(filename, []);
      let offset = 0;
      try {
        await fs.mkdir(path.dirname(filename), { recursive: true });
        // Yield between appends so a large backlog does not block the receiver.
        for (; offset < batch.length; offset += APPEND_BATCH_SIZE) {
          const chunk = batch.slice(offset, offset + APPEND_BATCH_SIZE);
          cachedFile = await appendTrades(filename, chunk, cachedFilename === filename ? cachedFile : null);
          cachedFilename = filename;
          shutdownTimer?.refresh();
        }
        if (!pending.get(filename).length) pending.delete(filename);
      } catch (error) {
        pending.set(filename, batch.slice(offset).concat(pending.get(filename)));
        warn(`Could not append tape dump ${filename}`, error);
      }
    }
  }

  function flush() {
    if (!flushInProgress) {
      flushInProgress = writePending()
        .catch((error) => warn('Could not write tape dumps', error))
        .finally(() => {
          flushInProgress = null;
          if (flushRequested) {
            flushRequested = false;
            return flush();
          }
          if (!settings && !pending.size) clearInterval(timer);
        });
    }
    return flushInProgress;
  }

  function flushImmediately() {
    if (flushInProgress) flushRequested = true;
    flush();
  }

  function configure(nextSettings) {
    if (closed) return;
    const previous = settings;
    settings = nextSettings;
    if (settings && settings.intervalSeconds !== previous?.intervalSeconds) {
      clearInterval(timer);
      timer = setInterval(flush, settings.intervalSeconds * 1000);
      timer.unref();
    }
    if (settings && pausedByDate.size) {
      for (const [date, rows] of pausedByDate) {
        const filename = recordingFile(date);
        const queued = pending.get(filename);
        pending.set(filename, queued?.length ? queued.concat(rows) : rows);
      }
      pausedByDate.clear();
      flushImmediately();
    } else if (previous && !settings) {
      flushImmediately();
    }
  }

  configure(initialSettings);

  function close() {
    if (closed) return closing;
    closed = true;
    clearInterval(timer);
    pausedByDate.clear();
    if (pending.size || flushInProgress || skipped) closing = finishPending();
    return closing;
  }

  async function finishPending() {
    try {
      await Promise.race([
        (async () => { await flushInProgress; await flush(); })(),
        new Promise((resolve) => { shutdownTimer = setTimeout(resolve, SHUTDOWN_IDLE_TIMEOUT_MS); })
      ]);
      if (pending.size) warn('Tape dump recorder closed with unwritten trades');
    } finally {
      clearTimeout(shutdownTimer);
      shutdownTimer = null;
    }
  }

  return { record, flush, close, configure };
}

module.exports = { createTapeDumpRecorder };
