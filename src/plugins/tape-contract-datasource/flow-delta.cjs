const { computedMarketHolidays } = require('../../main/trading-calendar-provider.cjs');
const { isSpxEarlyClose } = require('../../shared/spx-session.mjs');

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
  if (isSpxEarlyClose(date)) return '13:00:00.000';
  return expiresToday ? '16:00:00.000' : '16:15:00.000';
}

function positiveMarketNumber(value) {
  const parsed = Number(String(value ?? '').trim().replace(/[$,]/g, ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function tradeVolatility(record) {
  const raw = String(record.iv ?? '').trim();
  const volatility = positiveMarketNumber(raw.replace(/%$/, ''));
  if (volatility === null) return null;
  if (raw.endsWith('%') || record.iv_unit === 'percent') return volatility / 100;
  if (record.iv_unit === 'decimal') return volatility;
  // Legacy prints contain either a decimal or the displayed percentage.
  return volatility > 1 ? volatility / 100 : volatility;
}

// Standard normal CDF approximation, with absolute error below 8e-8.
function normalCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const tail = Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * t
    * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x < 0 ? tail : 1 - tail;
}

function isStandardSpxExpiration(date) {
  const day = new Date(`${date}T00:00:00Z`);
  const monthlyFriday = day.getUTCDay() === 5 && day.getUTCDate() >= 15 && day.getUTCDate() <= 21;
  if (monthlyFriday) return true;
  if (day.getUTCDay() !== 4 || day.getUTCDate() < 14 || day.getUTCDate() > 20) return false;
  const friday = new Date(day.getTime() + 86_400_000).toISOString().slice(0, 10);
  return regularClose(friday, true) === null;
}

function optionDeltaMagnitude(record, root, ms, execution, expiryTimes) {
  const supplied = String(record.option_delta ?? '').trim().replace('−', '-');
  if (supplied !== '') {
    const magnitude = Math.abs(Number(supplied));
    if (magnitude <= 1) return magnitude;
  }
  if (!execution) return null;
  const side = String(record.call_put ?? '').trim().toUpperCase();
  const call = side === 'C' || side === 'CALL';
  if (!call && side !== 'P' && side !== 'PUT') return null;
  const spot = positiveMarketNumber(record.underlying_price);
  const strike = positiveMarketNumber(record.strike);
  const volatility = tradeVolatility(record);
  if (!spot || !strike || !volatility) return null;

  const expiration = String(record.expiration ?? '').trim();
  if (!validDate(expiration)) return null;
  // Some Tape exports label SPXW prints as SPX. Standard AM contracts cannot trade
  // during the regular session on their settlement date.
  const tradedAtSettlementOpen = execution.date === expiration && execution.clock >= OPEN;
  const key = `${root}:${expiration}:${tradedAtSettlementOpen}`;
  if (!expiryTimes.has(key)) {
    const amSettled = root === 'SPX' && !tradedAtSettlementOpen && isStandardSpxExpiration(expiration);
    const clock = amSettled ? OPEN : regularClose(expiration, true);
    const end = clock
      ? executionMs({ executed_at: `${expiration}T${clock}` }, ms, ms) : NaN;
    expiryTimes.set(key, end);
  }
  const years = (expiryTimes.get(key) - ms) / (365 * 86_400_000);
  if (!(years > 0)) return null;

  // Black–Scholes with zero net carry and discounting. Tape has no rates or forward per trade.
  const width = volatility * Math.sqrt(years);
  const d1 = (Math.log(spot) - Math.log(strike)) / width + width / 2;
  return normalCdf(call ? d1 : -d1);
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
  const expiryTimes = new Map();
  return records.map((record, index) => {
    const ms = executions[index];
    const execution = Number.isFinite(ms) ? localTime(ms) : null;
    const analytics = execution ? { executionDate: execution.date, executionTimeMs: ms } : {};
    const root = String(record.underlying ?? '').trim().toUpperCase();
    if (root !== 'SPX' && root !== 'SPXW') return analytics;
    const { date, clock } = execution ?? received;
    const zeroDte = String(record.expiration ?? '').trim() === date;
    const close = regularClose(date, zeroDte);
    const absOptionDelta = optionDeltaMagnitude(record, root, ms, execution, expiryTimes);
    analytics.flowDelta = {
      date, ms: execution ? ms : null, amount: execution ? parseSignedDeltaUsd(record) : null, zeroDte,
      rth: Boolean(close && clock >= OPEN && clock <= close),
      ...(Number.isFinite(absOptionDelta) ? { absOptionDelta } : {})
    };
    return analytics;
  });
}

module.exports = { tapeAnalyticsForBatch, tapeExecutionsForBatch, parseSignedDeltaUsd, executionMs, localTime };
