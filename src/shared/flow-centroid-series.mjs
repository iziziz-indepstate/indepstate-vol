import { newYorkDate } from './option-flow-tick-calculations.mjs';
import { isSpxEarlyClose } from './spx-session.mjs';

const minuteMs = 60_000;
const bucketMs = 5 * minuteMs;
const observationWeightHalfLifeMinutes = 30;
const forecastSlopeHalfLifeMinutes = 30;
const forecastDecayPerMinute = Math.LN2 / forecastSlopeHalfLifeMinutes;
const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
const absoluteTime = /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i;
const optionSides = new Map([['C', 'call'], ['CALL', 'call'], ['P', 'put'], ['PUT', 'put']]);

function tradeTime(trade) {
  const ms = trade.executionTimeMs ?? trade.flowDelta?.ms;
  if (Number.isFinite(ms)) return ms;
  const timestamp = trade.executed_at || trade.timestamp;
  return absoluteTime.test(timestamp ?? '') ? Date.parse(timestamp) : NaN;
}

function createSession(date, ms) {
  const [hours, minutes] = clock.format(ms).split(':').map(Number);
  const midnight = Math.floor(ms / minuteMs) * minuteMs - (hours * 60 + minutes) * minuteMs;
  return {
    open: midnight + (9 * 60 + 30) * minuteMs,
    close: midnight + (isSpxEarlyClose(date) ? 13 : 16) * 60 * minuteMs,
    projectionBounds: {
      call: { min: Infinity, max: -Infinity },
      put: { min: Infinity, max: -Infinity }
    },
    buckets: new Map()
  };
}

function spotPrice(value) {
  const price = Number(typeof value === 'string' ? value.replace(/[$,]/g, '') : value);
  return Number.isFinite(price) && price > 0 ? price : null;
}

function addSpot(bucket, ms, price) {
  const candle = bucket.candle ??= { open: price, high: price, low: price, close: price };
  candle.high = Math.max(candle.high, price);
  candle.low = Math.min(candle.low, price);
  // Conflicting prices at the same timestamp use the same tie-break in live and archive.
  if (ms < bucket.firstSpotMs || (ms === bucket.firstSpotMs && price > candle.open)) {
    bucket.firstSpotMs = ms;
    candle.open = price;
  }
  if (ms > bucket.lastSpotMs || (ms === bucket.lastSpotMs && price > candle.close)) {
    bucket.lastSpotMs = ms;
    candle.close = price;
  }
}

function fitLinearProjection(samples, side, { min, max }) {
  if (samples.length < 2) return null;

  const start = samples[0].ms;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (const point of samples) {
    const x = (point.ms - start) / bucketMs;
    const y = point[side];
    sumX += x;
    sumY += y;
    sumXX += x * x;
    sumXY += x * y;
  }
  const n = samples.length;
  const slope = (n * sumXY - sumX * sumY) / (n * sumXX - sumX * sumX);
  const intercept = (sumY - slope * sumX) / n;
  return (ms) => {
    if (ms < start) return null;
    const projected = intercept + slope * (ms - start) / bucketMs;
    return Math.max(min, Math.min(max, projected));
  };
}

function fitDecayingProjection(samples, side, { min, max }) {
  if (samples.length < 3) return null;

  const anchor = samples.at(-1);
  let sumWeights = 0;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (const point of samples) {
    const x = (point.ms - anchor.ms) / minuteMs;
    const y = point[side] - anchor[side];
    const weight = 2 ** (x / observationWeightHalfLifeMinutes);
    sumWeights += weight;
    sumX += weight * x;
    sumY += weight * y;
    sumXX += weight * x * x;
    sumXY += weight * x * y;
  }
  const slope = (sumWeights * sumXY - sumX * sumY) / (sumWeights * sumXX - sumX * sumX);
  return (ms) => {
    if (ms < anchor.ms) return null;
    const elapsedMinutes = (ms - anchor.ms) / minuteMs;
    // Integrate the decaying slope starting at the latest observed centroid.
    const effectiveMinutes = -Math.expm1(-forecastDecayPerMinute * elapsedMinutes) / forecastDecayPerMinute;
    const projected = anchor[side] + slope * effectiveMinutes;
    return Math.max(min, Math.min(max, projected));
  };
}

function appendSession(points, session, fitProjection) {
  const times = [...session.buckets.keys()].sort((a, b) => a - b);
  if (!times.length) return;
  if (points.length) points.push({ ms: null });
  const sessionPoints = [];
  for (let ms = times[0]; ms <= times.at(-1); ms += bucketMs) {
    const bucket = session.buckets.get(ms);
    const callVolume = bucket?.call.volume ?? 0;
    const putVolume = bucket?.put.volume ?? 0;
    sessionPoints.push({
      ms,
      candle: bucket?.candle ?? null,
      call: callVolume ? bucket.call.total / callVolume : null,
      put: putVolume ? bucket.put.total / putVolume : null,
      callVolume,
      putVolume
    });
  }
  const beforeClose = sessionPoints.filter(({ ms }) => ms < session.close);
  const callProjection = fitProjection(beforeClose.filter(({ call }) => call !== null), 'call', session.projectionBounds.call);
  const putProjection = fitProjection(beforeClose.filter(({ put }) => put !== null), 'put', session.projectionBounds.put);
  for (const point of sessionPoints) points.push({
    ...point,
    callProjection: point.ms <= session.close ? callProjection?.(point.ms) ?? null : null,
    putProjection: point.ms <= session.close ? putProjection?.(point.ms) ?? null : null
  });
  if (callProjection || putProjection) {
    for (let ms = times.at(-1) + bucketMs; ms <= session.close; ms += bucketMs) {
      points.push({ ms, callProjection: callProjection?.(ms) ?? null, putProjection: putProjection?.(ms) ?? null });
    }
  }
  return session.close;
}

export function normalizeFlowCentroidProjection(value) {
  return value === 'decaying' ? 'decaying' : 'linear';
}

export function buildFlowCentroidSeries(history, { rthOnly = true, projection } = {}) {
  const fitProjection = normalizeFlowCentroidProjection(projection) === 'decaying'
    ? fitDecayingProjection
    : fitLinearProjection;
  const sessions = new Map();
  for (const snapshot of history) {
    if (snapshot?.provider !== 'tape-contract' || snapshot.gammaClock) continue;
    for (const trade of snapshot.tape?.records ?? []) {
      if (trade?.underlying !== 'SPX' && trade?.underlying !== 'SPXW') continue;
      const time = tradeTime(trade);
      if (!Number.isFinite(time)) continue;
      const date = trade.executionDate || trade.flowDelta?.date || newYorkDate(time);
      let session = sessions.get(date);
      if (!session) {
        session = createSession(date, time);
        sessions.set(date, session);
      }
      if (rthOnly && (trade.flowDelta?.rth === false || time < session.open || time >= session.close)) continue;
      const price = spotPrice(trade.underlying_price);
      const side = trade.expiration === date ? optionSides.get(trade.call_put) : undefined;
      const volume = Number(trade.size_contracts);
      const strike = Number(trade.strike);
      const hasCentroidTrade = Boolean(side) && Number.isFinite(volume) && volume > 0
        && Number.isFinite(strike) && strike > 0;
      if (price === null && !hasCentroidTrade) continue;

      const ms = session.open + Math.floor((time - session.open) / bucketMs) * bucketMs;
      let bucket = session.buckets.get(ms);
      if (!bucket) {
        bucket = {
          candle: null, firstSpotMs: Infinity, lastSpotMs: -Infinity,
          call: { total: 0, volume: 0 }, put: { total: 0, volume: 0 }
        };
        session.buckets.set(ms, bucket);
      }
      if (price !== null) addSpot(bucket, time, price);
      if (hasCentroidTrade) {
        bucket[side].total += strike * volume;
        bucket[side].volume += volume;
        if (time < session.close) {
          const bounds = session.projectionBounds[side];
          bounds.min = Math.min(bounds.min, strike);
          bounds.max = Math.max(bounds.max, strike);
        }
      }
    }
  }

  const points = [];
  let lastSessionClose = null;
  for (const date of [...sessions.keys()].sort()) {
    lastSessionClose = appendSession(points, sessions.get(date), fitProjection) ?? lastSessionClose;
  }
  return { points, lastSessionClose };
}
