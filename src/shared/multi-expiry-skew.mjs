import { calculateZeroDteSkewPoint, normalizeSkewDelta, skewSessionDate } from './zero-dte-skew-calculations.mjs';

const rthTime = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit',
  second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23'
});

export function normalizeRthStartOffset(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(390, Math.max(0, Math.trunc(number))) : 0;
}

function isRth(timestamp, startOffset = 0) {
  const parts = Object.fromEntries(rthTime.formatToParts(timestamp).map(({ type, value }) => [type, value]));
  const seconds = Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second)
    + Number(parts.fractionalSecond) / 1000;
  return parts.weekday !== 'Sat' && parts.weekday !== 'Sun' && seconds >= 9.5 * 3600 + startOffset * 60 && seconds <= 16 * 3600;
}

export function normalizeSkewExpirations(values) {
  return [...new Set((Array.isArray(values) ? values : []).map((v) => String(v).replaceAll('-', ''))
    .filter((v) => {
      if (!/^\d{8}$/.test(v)) return false;
      const date = new Date(`${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6)}T00:00:00Z`);
      return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10).replaceAll('-', '') === v;
    }))];
}

export function skewIdentity(source, expiration, targetDelta) {
  return { dataSourceId: source.id, symbol: String(source.providerConfig?.ticker || source.providerConfig?.root || '').toUpperCase(),
    expiration, targetDelta: normalizeSkewDelta(targetDelta) };
}

export function normalizeSkewSide(value) {
  return ['put', 'call', 'both', 'spread'].includes(value) ? value : 'spread';
}

export function migrateMultiExpirySkewConfig(widget) {
  if (widget?.type !== 'multi-expiry-skew') return false;
  widget.config ||= {};
  let changed = false;
  if (widget.config.side == null) { widget.config.side = 'spread'; changed = true; }
  if (!Array.isArray(widget.config.hiddenSeries)) {
    widget.config.hiddenSeries = normalizeSkewExpirations(widget.config.hiddenExpirations).map((expiry) => `${expiry}:spread`);
    changed = true;
  }
  return changed;
}

// Preserve each valid measurement independently when backfilling partial snapshots.
export function mergeSkewPoint(previous, incoming) {
  if (!previous) return incoming;
  const merged = { ...previous, ...incoming };
  for (const key of ['skew', 'atmIV', 'atmStrike', 'putWing', 'callWing']) {
    if (!Number.isFinite(incoming[key]) && Number.isFinite(previous[key])) merged[key] = previous[key];
  }
  for (const side of ['put', 'call']) {
    if (!Number.isFinite(incoming[side]?.iv) && Number.isFinite(previous[side]?.iv)) merged[side] = previous[side];
  }
  return merged;
}

export function mergeSkewPoints(...groups) {
  const points = new Map();
  for (const p of groups.flat()) {
    const time = Date.parse(p?.timestamp);
    if (!Number.isFinite(time)) continue;
    points.set(time, mergeSkewPoint(points.get(time), p));
  }
  return [...points.values()].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

export function calculateMultiExpiryPoints(history, config) {
  return normalizeSkewExpirations(config.expirations).map((expiration) => ({ expiration,
    points: mergeSkewPoints((history || []).map((s) => {
      const { timestamp, sessionDate, targetDelta, skew, put, call, atmIV, atmStrike, putWing, callWing, warning } = calculateZeroDteSkewPoint(s, { expiration, targetDelta: config.targetDelta });
      return { timestamp: Number.isFinite(new Date(timestamp ?? '').getTime()) ? new Date(timestamp).toISOString() : null,
        expiration, sessionDate, targetDelta, skew, put, call, atmIV, atmStrike, putWing, callWing,
        warning };
    })) }));
}

export function normalizeSkewSmoothing(value) {
  return value === 'ma5' || value === 'ma15' ? value : 'linear';
}

export function skewRangeTime(value) {
  return /^(?:[01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(value || '') ? (value.length === 5 ? `${value}:00` : value) : '';
}

export function skewLocalDate(now = new Date()) {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

export function skewDisplayRange(config = {}, now = new Date()) {
  const boundary = (date, time, end) => {
    if (date === 'today') date = skewLocalDate(now);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return end ? Infinity : -Infinity;
    const normalizedTime = skewRangeTime(time);
    if (normalizedTime || !end) return new Date(`${date}T${normalizedTime || '00:00:00'}`).getTime();
    // Advance the calendar day in local time, including days with DST changes.
    const nextDay = new Date(`${date}T00:00:00`);
    nextDay.setDate(nextDay.getDate() + 1);
    return nextDay.getTime() - 1;
  };
  // RTH uses a daily offset from the New York opening; dates bound local calendar days.
  const start = boundary(config.startDate, config.rthOnly === true ? '' : config.startTime, false);
  const end = boundary(config.endDate, config.rthOnly === true ? '' : config.endTime, true);
  // Archive files use New York dates; local boundaries can fall in adjacent files.
  return { start, end, archive: {
    startDate: Number.isFinite(start) ? skewSessionDate(start) : '',
    endDate: Number.isFinite(end) ? skewSessionDate(end) : ''
  } };
}

export function createMultiExpirySeries(expirations, config = {}, range = skewDisplayRange(config)) {
  const smoothing = normalizeSkewSmoothing(config.smoothing);
  const windowSize = smoothing === 'ma5' ? 5 : smoothing === 'ma15' ? 15 : 1;
  const { start, end } = range;
  const startOffset = normalizeRthStartOffset(config.rthStartOffsetMinutes);
  const rthOnly = config.rthOnly === true;
  const side = normalizeSkewSide(config.side);
  const metrics = side === 'both' ? ['put', 'call'] : [side];
  const series = { x: [], lines: expirations.flatMap((expiration) => metrics.map((metric) => ({
    id: `${expiration}:${metric}`, metric, expiration, meta: [], data: []
  }))) };
  const { x, lines } = series;
  const windows = lines.map(() => []);
  const counts = lines.map(() => 0);
  const primary = lines.filter((line) => line.metric === metrics[0]);
  const valueOf = (line, point) => point?.[line.metric === 'spread' ? 'skew' : `${line.metric}Wing`];
  let missingAtm = 0;

  function appendRows(rows) {
    for (const [time, points] of [...rows].sort(([a], [b]) => a - b)) {
      x.push(time);
      lines.forEach((line, i) => {
        const point = points.get(line.expiration) || null;
        const value = valueOf(line, point);
        line.meta.push(point);
        if (line.metric === metrics[0] && point && !Number.isFinite(point.atmIV)) missingAtm++;
        if (!Number.isFinite(value)) {
          // A timestamp from another expiry is distinct from an observed invalid value.
          line.data.push(point ? null : undefined);
          return;
        }
        const window = windows[i];
        window.push(value * 100);
        if (window.length > windowSize) window.shift();
        line.data.push(window.reduce((sum, sample) => sum + sample, 0) / window.length);
        counts[i]++;
      });
    }
  }

  function update(updates) {
    const rows = new Map();
    let earliest = Infinity;
    for (const { expiration, points } of updates) {
      for (const point of points) {
        const timestamp = Date.parse(point?.timestamp);
        if (!Number.isFinite(timestamp) || timestamp < start || timestamp > end
          || (rthOnly && !isRth(timestamp, startOffset))) continue;
        const time = timestamp / 1000;
        if (!rows.has(time)) rows.set(time, new Map());
        const row = rows.get(time);
        row.set(expiration, mergeSkewPoint(row.get(expiration), point));
        earliest = Math.min(earliest, time);
      }
    }
    if (!rows.size) return false;
    if (earliest <= x.at(-1)) {
      // Rebuild only the suffix affected by late observations or corrections.
      let first = 0, end = x.length;
      while (first < end) {
        const mid = Math.floor((first + end) / 2);
        if (x[mid] < earliest) first = mid + 1;
        else end = mid;
      }
      for (let j = first; j < x.length; j++) {
        if (!rows.has(x[j])) rows.set(x[j], new Map());
        const row = rows.get(x[j]);
        for (const line of primary) {
          const previous = line.meta[j];
          if (!previous) continue;
          if (!Number.isFinite(previous.atmIV)) missingAtm--;
          const incoming = row.get(line.expiration);
          row.set(line.expiration, incoming ? mergeSkewPoint(previous, incoming) : previous);
        }
      }
      lines.forEach((line, i) => {
        for (let j = first; j < x.length; j++) if (Number.isFinite(line.data[j])) counts[i]--;
        line.meta.length = first;
        line.data.length = first;
        const window = [];
        for (let j = first - 1; j >= 0 && window.length < windowSize - 1; j--) {
          const value = valueOf(line, line.meta[j]);
          if (Number.isFinite(value)) window.push(value * 100);
        }
        windows[i] = window.reverse();
      });
      x.length = first;
    }
    appendRows(rows);
    return true;
  }

  return { series, update, counts, get missingAtm() { return missingAtm; } };
}

export function buildMultiExpirySeries(lines, config = {}) {
  const result = createMultiExpirySeries(lines.map((line) => line.expiration), config);
  result.update(lines);
  return result.series;
}
