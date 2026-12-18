export const FLOW_DELTA_CUSTOM_RANGE = '0.45-0.55';
export const FLOW_DELTA_SLICES = Object.freeze(['otm', 'atm', 'itm']);
const FLOW_DELTA_STRIKE_FILTERS = ['all', ...FLOW_DELTA_SLICES, 'slices', 'custom'];

export function normalizeFlowDeltaStrikeFilter(value) {
  return FLOW_DELTA_STRIKE_FILTERS.includes(value) ? value : 'all';
}

export function parseFlowDeltaRange(value) {
  const match = /^(\d*(?:[.,]\d+)?)\s*[-–—]\s*(\d*(?:[.,]\d+)?)$/.exec(String(value ?? '').trim());
  if (!match?.[1] || !match[2]) return null;
  const min = Number(match[1].replace(',', '.'));
  const max = Number(match[2].replace(',', '.'));
  return min <= max && max <= 1 ? { min, max } : null;
}

function deltaInRange(delta, filter, range) {
  switch (filter) {
    case 'otm': return delta < 0.45;
    case 'atm': return delta >= 0.45 && delta <= 0.55;
    case 'itm': return delta > 0.55;
    default: return delta >= range.min && delta <= range.max;
  }
}

export function buildFlowDeltaSeries(history, scope, { rthOnly = true, strikeFilter, customRange } = {}) {
  const filter = strikeFilter === 'slices' ? 'all' : normalizeFlowDeltaStrikeFilter(strikeFilter);
  const range = filter === 'custom' ? parseFlowDeltaRange(customRange) ?? parseFlowDeltaRange(FLOW_DELTA_CUSTOM_RANGE) : null;
  const minutes = new Map();
  const points = [];
  const archive = history.some((snapshot) => snapshot?.historical === true);
  let date = '';
  let trades = 0;
  let rejected = 0;
  let missingOptionDelta = 0;
  let unclassified = 0;
  let firstClassified = Infinity;

  function appendSession() {
    let value = 0;
    let put = 0;
    let call = 0;
    for (const point of [...minutes.values()].sort((a, b) => a.ms - b.ms)) {
      value += point.value;
      put += point.put ?? 0;
      call += point.call ?? 0;
      points.push({ ms: point.ms, value, ...(archive ? { date } : {}),
        ...(point.ms >= firstClassified ? { put, call } : {}) });
    }
  }

  for (const snapshot of history) {
    if (snapshot?.provider !== 'tape-contract') continue;
    for (const trade of snapshot.tape?.records ?? []) {
      const event = trade.flowDelta;
      if (!event?.date || event.date < date || (rthOnly && event.rth === false)) continue;
      if (event.date > date) {
        if (archive) appendSession();
        else { trades = 0; rejected = 0; unclassified = 0; missingOptionDelta = 0; }
        date = event.date;
        minutes.clear();
        firstClassified = Infinity;
      }
      if (scope === '0dte' && !event.zeroDte) continue;
      trades += 1;
      if (!Number.isFinite(event.ms) || !Number.isFinite(event.amount)) {
        rejected += 1;
        continue;
      }
      if (filter !== 'all') {
        const delta = event.absOptionDelta;
        if (!Number.isFinite(delta) || delta < 0 || delta > 1) {
          missingOptionDelta += 1;
          continue;
        }
        if (!deltaInRange(delta, filter, range)) continue;
      }
      const minute = Math.floor(event.ms / 60_000);
      const point = minutes.get(minute) ?? { ms: event.ms, value: 0 };
      point.ms = Math.max(point.ms, event.ms);
      // Keep all execution minutes on the comparison timeline while excluding 0DTE from All.
      const amount = scope === 'compare' && event.zeroDte ? 0 : event.amount;
      point.value += amount;
      const type = trade.call_put;
      if (type === 'PUT' || type === 'P' || type === 'CALL' || type === 'C') {
        firstClassified = Math.min(firstClassified, event.ms);
        const key = type === 'PUT' || type === 'P' ? 'put' : 'call';
        point[key] = (point[key] ?? 0) + amount;
      } else {
        unclassified += 1;
      }
      minutes.set(minute, point);
    }
  }

  appendSession();
  return { points, trades, rejected, unclassified, ...(filter === 'all' ? {} : { missingOptionDelta }) };
}
