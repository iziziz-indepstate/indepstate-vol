const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const queues = new Map();
const dayCache = new Map();
const dayCacheLimit = 16 * 1024 * 1024;
let cachedBytes = 0;
const kind = 'multi-expiry-skew-history';
const dateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const defaultSkewHistoryDir = (app) => path.join(app.getPath('documents'), 'IS-VOL', 'Data', 'Skew');
function identityOf(value) {
  if (!value?.dataSourceId || !value?.symbol || !/^\d{8}$/.test(value?.expiration || '')
    || !Number.isFinite(value?.targetDelta) || value.targetDelta < 0.01 || value.targetDelta > 0.49) throw new Error('Invalid skew history identity');
  return { dataSourceId: String(value.dataSourceId), symbol: String(value.symbol), expiration: value.expiration, targetDelta: value.targetDelta };
}
const keyOf = (identity) => JSON.stringify(identityOf(identity));
const hashOf = (key) => crypto.createHash('sha256').update(key).digest('hex').slice(0, 24);
const stampOf = (stat) => `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

function forgetDay(file) {
  const cached = dayCache.get(file);
  if (cached) cachedBytes -= cached.bytes;
  dayCache.delete(file);
}

function rememberDay(file, stamp, document, bytes) {
  forgetDay(file);
  if (bytes > dayCacheLimit) return;
  while (cachedBytes + bytes > dayCacheLimit) forgetDay(dayCache.keys().next().value);
  dayCache.set(file, { stamp, document, bytes });
  cachedBytes += bytes;
}

async function readDay(file) {
  const stamp = stampOf(await fs.stat(file, { bigint: true }));
  const cached = dayCache.get(file);
  if (cached?.stamp === stamp) {
    dayCache.delete(file);
    dayCache.set(file, cached);
    return cached.document;
  }
  const contents = await fs.readFile(file, 'utf8');
  const document = JSON.parse(contents);
  if (!validDocument(document)) throw new Error('Invalid skew history document');
  if (stamp === stampOf(await fs.stat(file, { bigint: true }))) {
    rememberDay(file, stamp, document, Buffer.byteLength(contents));
  }
  return document;
}
function dateOf(timestamp) {
  const parts = Object.fromEntries(dateFormatter.formatToParts(new Date(timestamp)).map((p) => [p.type, p.value]));
  return `${parts.year}${parts.month}${parts.day}`;
}
function validPoint(p) {
  return p && Number.isFinite(Date.parse(p.timestamp)) && (p.skew === null || Number.isFinite(p.skew))
    && ['atmIV', 'atmStrike', 'putWing', 'callWing'].every((key) => p[key] == null || Number.isFinite(p[key]))
    && ['put', 'call'].every((side) => p[side] == null ||
      ((p[side].iv === null || Number.isFinite(p[side].iv)) && Array.isArray(p[side].contracts)
        && p[side].contracts.every((q) => q && ['delta', 'strike', 'iv'].every((key) => Number.isFinite(q[key])))));
}
function validDocument(document) {
  return document?.kind === kind && document.version === 1 && /^\d{8}$/.test(document.date)
    && Array.isArray(document.points) && document.points.every((p) => validPoint(p) && dateOf(p.timestamp) === document.date);
}
async function saveSkewHistory(directory, payload) {
  const { mergeSkewPoint } = await import('../shared/multi-expiry-skew.mjs');
  const identity = identityOf(payload.identity);
  const key = keyOf(identity);
  const hash = hashOf(key);
  const groups = new Map();
  const committed = [];
  for (const point of payload.points || []) {
    if (!validPoint(point)) throw new Error('Invalid skew history point');
    const date = dateOf(point.timestamp);
    if (!groups.has(date)) groups.set(date, []);
    groups.get(date).push(point);
  }
  await fs.mkdir(directory, { recursive: true });
  for (const [date, points] of groups) {
    const file = path.join(directory, `skew_${date}_${identity.expiration}_${hash}.json`);
    const operation = (queues.get(file) || Promise.resolve()).catch(() => {}).then(async () => {
      let existing;
      try { existing = await readDay(file); }
      catch (err) {
        if (err.code !== 'ENOENT') {
          if (err instanceof SyntaxError || err.message === 'Invalid skew history document') {
            throw new Error('Invalid existing skew history document', { cause: err });
          }
          throw err;
        }
      }
      if (existing && (existing.date !== date || keyOf(existing.identity) !== key)) throw new Error('Invalid existing skew history document');
      const merged = new Map((existing?.points || []).map((p) => [Date.parse(p.timestamp), p]));
      for (const p of points) {
        const t = Date.parse(p.timestamp);
        merged.set(t, mergeSkewPoint(merged.get(t), p));
      }
      const document = { kind, version: 1, date, identity, updatedAt: new Date().toISOString(),
        points: [...merged.values()].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)) };
      const contents = JSON.stringify(document);
      await fs.writeFile(`${file}.tmp`, contents, 'utf8');
      await fs.rename(`${file}.tmp`, file);
      forgetDay(file);
      const stat = await fs.stat(file, { bigint: true }).catch(() => null);
      if (stat) rememberDay(file, stampOf(stat), document, Buffer.byteLength(contents));
      for (const point of points) committed.push(merged.get(Date.parse(point.timestamp)));
    });
    queues.set(file, operation);
    try { await operation; } finally { if (queues.get(file) === operation) queues.delete(file); }
  }
  return { ok: true, points: committed };
}
async function loadSkewHistory(directory, params) {
  const identity = identityOf(params.identity);
  const key = keyOf(identity);
  const hash = hashOf(key);
  const start = params.startDate?.replaceAll('-', '');
  const end = params.endDate?.replaceAll('-', '');
  const documents = [], warnings = [];
  let entries;
  try { entries = await fs.readdir(directory); } catch (err) { if (err.code === 'ENOENT') return { ok: true, documents, warnings }; throw err; }
  for (const filename of entries.filter((name) => name.endsWith('.json')).sort()) {
    const named = /^skew_(\d{8})_(\d{8})_([a-f0-9]{24})\.json$/.exec(filename);
    if (named && (named[2] !== identity.expiration || named[3] !== hash
      || (start && named[1] < start) || (end && named[1] > end))) continue;
    try {
      const file = path.join(directory, filename);
      await queues.get(file)?.catch(() => {});
      const document = await readDay(file);
      if (keyOf(document.identity) !== key) continue;
      if (start && document.date < start) continue;
      if (end && document.date > end) continue;
      documents.push(document);
    } catch (err) { warnings.push({ file: filename, message: err.message }); }
  }
  return { ok: true, documents, warnings };
}
module.exports = { defaultSkewHistoryDir, saveSkewHistory, loadSkewHistory };
