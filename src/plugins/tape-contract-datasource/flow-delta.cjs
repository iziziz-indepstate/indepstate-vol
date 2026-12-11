const { computedMarketHolidays } = require('../../main/trading-calendar-provider.cjs');

const NY = 'America/New_York';
const OPEN = '09:30:00.000';
const clocks = new Map();
const strictDate = /^\d{4}-\d{2}-\d{2}$/;
const absoluteTime = /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i;
const wallTime = /^(?:(\d{4}-\d{2}-\d{2})[T ])?(\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(?:,\s*(\d{2}-\d{2}))?$/;

function localTime(ms, zone = NY) {
  if (!clocks.has(zone)) {
    clocks.set(zone, new Intl.DateTimeFormat('sv-SE', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      fractionalSecondDigits: 3, hourCycle: 'h23'
    }));
  }
  const [date, clock] = clocks.get(zone).format(ms).replace(',', '.').split(' ');
  return { date, clock };
}

function validDate(date) {
  if (!strictDate.test(date)) return false;
  const ms = Date.parse(date);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date;
}

function executionMs(record, sentAt, receivedAt, { zoneOverride, allowFuture = false } = {}) {
  const raw = String(record.executed_at || record.timestamp || '').trim();
  if (absoluteTime.test(raw)) return Date.parse(raw);
  const match = raw.match(wallTime);
  if (!match) return NaN;
  const clock = `${match[2]}.${(match[3] || '').padEnd(3, '0')}`;
  const zone = zoneOverride || record.timezone || NY;
  try {
    const sent = localTime(sentAt, zone);
    let date = match[1] || record.execution_date;
    if (!date) {
      if (match[4]) {
        const monthDay = match[4];
        const year = Number(sent.date.slice(0, 4)) - Number(monthDay > sent.date.slice(5));
        date = `${year}-${monthDay}`;
      } else {
        // Undated live prints can only be placed on the sender's current local day.
        if (sent.date !== localTime(receivedAt, zone).date || (!allowFuture && clock > sent.clock)) return NaN;
        date = sent.date;
      }
    }
    if (!validDate(date)) return NaN;
    const wall = Date.parse(`${date}T${clock}Z`);
    if (!Number.isFinite(wall)) return NaN;
    const indicated = localTime(wall, zone);
    const ms = wall + (wall - Date.parse(`${indicated.date}T${indicated.clock}Z`));
    const result = localTime(ms, zone);
    return result.date === date && result.clock === clock ? ms : NaN;
  } catch {
    return NaN;
  }
}

function legacySpotGammaClock(record) {
  return record.timezone === NY
    && !record.executed_at && !record.execution_date
    && wallTime.test(String(record.timestamp || '').trim());
}

function spotGammaBatchZone(records, sent, received, localZone) {
  if (localZone === NY || Math.abs(received - sent) > 60_000) return undefined;
  // The legacy userscript labels browser wall time as New York. Require a live
  // print that is impossible in NY and recent in the local browser's zone.
  return records.some((record) => {
    if (!legacySpotGammaClock(record) || parseSignedDeltaUsd(record) === null) return false;
    const newYork = executionMs(record, sent, received, { allowFuture: true });
    const local = executionMs(record, sent, received, { zoneOverride: localZone });
    return newYork > sent + 60_000 && local <= sent && local >= sent - 15 * 60_000;
  }) ? localZone : undefined;
}

function parseSignedDeltaUsd(record) {
  const explicitUsd = record.signed_delta_usd != null && record.signed_delta_usd !== ''
    || /^(usd|signed_usd)$/i.test(String(record.delta_unit || '').trim());
  const raw = String(record.signed_delta_usd ?? record.delta ?? '').trim().replace('−', '-');
  const accounting = raw.startsWith('(') && raw.endsWith(')');
  const match = (accounting ? raw.slice(1, -1) : raw).replace(/\s/g, '').replace(/^\$([+-])/, '$1$')
    .match(/^([+-]?)(\$?)(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)([KMB]?)$/i);
  if (!match || (!explicitUsd && !match[2] && !match[4])) return null;
  const scale = { K: 1e3, M: 1e6, B: 1e9 }[match[4].toUpperCase()] || 1;
  const amount = Number(match[3].replace(/,/g, '')) * scale;
  return Number.isFinite(amount) ? (accounting || match[1] === '-' ? -amount : amount) : null;
}

const holidays = new Map();
function regularClose(date, expiresToday) {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  const year = Number(date.slice(0, 4));
  if (!holidays.has(year)) holidays.set(year, new Set(computedMarketHolidays(year)));
  if (day === 0 || day === 6 || holidays.get(year).has(date)) return null;
  const monthDay = date.slice(5);
  const dayOfMonth = Number(date.slice(8));
  const early = monthDay === '12-24' || monthDay === '07-03'
    || (date.slice(5, 7) === '11' && day === 5 && dayOfMonth >= 23 && dayOfMonth <= 29);
  if (early) return '13:00:00.000';
  return expiresToday ? '16:00:00.000' : '16:15:00.000';
}

function tapeExecutionsForBatch(records, sentAt, receivedAt, localZone) {
  const sent = Date.parse(sentAt);
  const batchZone = spotGammaBatchZone(records, sent, receivedAt, localZone);
  return records.map((record) => {
    const zoneOverride = batchZone && legacySpotGammaClock(record) ? batchZone : undefined;
    return executionMs(record, sent, receivedAt, { zoneOverride });
  });
}

function tapeAnalyticsForBatch(records, sentAt, receivedAt, localZone,
  executions = tapeExecutionsForBatch(records, sentAt, receivedAt, localZone)) {
  const received = localTime(receivedAt);
  return records.map((record, index) => {
    const ms = executions[index];
    const execution = Number.isFinite(ms) ? localTime(ms) : null;
    const analytics = execution ? { executionDate: execution.date, executionTimeMs: ms } : {};
    const root = String(record.underlying ?? '').trim().toUpperCase();
    if (root !== 'SPX' && root !== 'SPXW') return analytics;
    const { date, clock } = execution ?? received;
    const zeroDte = String(record.expiration ?? '').trim() === date;
    const close = regularClose(date, zeroDte);
    analytics.flowDelta = {
      date, ms: execution ? ms : null, amount: execution ? parseSignedDeltaUsd(record) : null, zeroDte,
      rth: Boolean(close && clock >= OPEN && clock <= close)
    };
    return analytics;
  });
}

module.exports = { tapeAnalyticsForBatch, tapeExecutionsForBatch, parseSignedDeltaUsd, executionMs, localTime };
