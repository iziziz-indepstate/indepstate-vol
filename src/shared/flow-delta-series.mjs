export function buildFlowDeltaSeries(history, scope) {
  const minutes = new Map();
  let date = '';
  let rejected = 0;
  let unclassified = 0;
  let firstClassified = Infinity;

  for (const snapshot of history) {
    if (snapshot?.provider !== 'tape-contract') continue;
    for (const trade of snapshot.tape?.records ?? []) {
      const event = trade.flowDelta;
      if (!event?.date || event.date < date) continue;
      if (event.date > date) {
        date = event.date;
        minutes.clear();
        rejected = 0;
        unclassified = 0;
        firstClassified = Infinity;
      }
      if (scope === '0dte' && !event.zeroDte) continue;
      if (!Number.isFinite(event.ms) || !Number.isFinite(event.amount)) {
        rejected += 1;
        continue;
      }
      const minute = Math.floor(event.ms / 60_000);
      const point = minutes.get(minute) ?? { ms: event.ms, value: 0 };
      point.ms = Math.max(point.ms, event.ms);
      point.value += event.amount;
      const type = trade.call_put;
      if (type === 'PUT' || type === 'P' || type === 'CALL' || type === 'C') {
        firstClassified = Math.min(firstClassified, event.ms);
        const key = type === 'PUT' || type === 'P' ? 'put' : 'call';
        point[key] = (point[key] ?? 0) + event.amount;
      } else {
        unclassified += 1;
      }
      minutes.set(minute, point);
    }
  }

  let value = 0;
  let put = 0;
  let call = 0;
  const points = [...minutes.values()].sort((a, b) => a.ms - b.ms).map((point) => {
    value += point.value;
    put += point.put ?? 0;
    call += point.call ?? 0;
    return { ms: point.ms, value, ...(point.ms >= firstClassified ? { put, call } : {}) };
  });
  return { points, rejected, unclassified };
}
