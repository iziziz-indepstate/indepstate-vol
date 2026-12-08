import { calculateMultiExpiryPoints, mergeSkewPoint, normalizeSkewExpirations, skewIdentity } from '../shared/multi-expiry-skew.mjs';

// Pending writes survive resets. A bounded fingerprint cache avoids replaying recent writes.
export function createSkewHistorySession(getBridge) {
  const entries = new Map();
  const recent = new Map();
  const recentLimit = 2048;
  function entryFor(identity) {
    const key = JSON.stringify(identity);
    if (!entries.has(key)) entries.set(key, { key, identity, pending: new Map(), listeners: new Set(), error: '', flight: null });
    return entries.get(key);
  }

  function release(entry) {
    if (!entry.flight && !entry.pending.size && !entry.listeners.size) entries.delete(entry.key);
  }

  function notify(entry, points) {
    for (const listener of entry.listeners) listener(points);
  }

  async function flush(entry) {
    if (entry.flight) return entry.flight;
    if (!entry.pending.size) { release(entry); return; }
    entry.flight = (async () => {
      while (entry.pending.size) {
        const batch = [...entry.pending.entries()];
        try {
          const bridge = getBridge();
          if (!bridge?.saveSkewHistory) throw new Error('Skew history writer is unavailable');
          const result = await bridge.saveSkewHistory({ identity: entry.identity, points: batch.map(([, item]) => item.point) });
          if (result?.ok !== true) throw new Error(result?.error || 'Skew history write failed');
          const committed = new Map((result.points || []).map((point) => [Date.parse(point.timestamp), point]));
          const changes = [];
          for (const [time, item] of batch) {
            const key = `${entry.key}:${time}`;
            recent.delete(key);
            recent.set(key, item.fingerprint);
            if (recent.size > recentLimit) recent.delete(recent.keys().next().value);
            if (entry.pending.get(time) === item) {
              entry.pending.delete(time);
              changes.push(committed.get(time) || item.point);
            } else {
              changes.push(mergeSkewPoint(committed.get(time) || item.point, entry.pending.get(time).point));
            }
          }
          entry.error = '';
          notify(entry, changes);
        } catch (err) {
          entry.error = err.message;
          const changes = [];
          for (const item of entry.pending.values()) {
            if (item.reported) continue;
            item.reported = true;
            changes.push(item.point);
          }
          notify(entry, changes);
          break;
        }
      }
    })();
    try { await entry.flight; } finally { entry.flight = null; release(entry); }
  }
  function retry(sourceId) {
    return Promise.all([...entries.values()]
      .filter((entry) => entry.identity.dataSourceId === sourceId && entry.pending.size)
      .map(flush));
  }

  function capture(source, widgets, history) {
    const identities = new Map();
    for (const widget of widgets || []) {
      if (widget.type !== 'multi-expiry-skew') continue;
      for (const expiration of normalizeSkewExpirations(widget.config?.expirations)) {
        const identity = skewIdentity(source, expiration, widget.config?.targetDelta);
        identities.set(JSON.stringify(identity), identity);
      }
    }
    for (const identity of identities.values()) {
      const [line] = calculateMultiExpiryPoints(history, { expirations: [identity.expiration], targetDelta: identity.targetDelta });
      if (!line.points.length) continue;
      const entry = entryFor(identity);
      for (const point of line.points) {
        const time = Date.parse(point.timestamp);
        const previous = entry.pending.get(time);
        const key = `${entry.key}:${time}`;
        const fingerprint = JSON.stringify(point);
        if (previous?.fingerprint === fingerprint || (!previous && recent.get(key) === fingerprint)) continue;
        entry.pending.set(time, { fingerprint, point: mergeSkewPoint(previous?.point, point) });
      }
      release(entry);
    }
    return retry(source.id);
  }

  function subscribe(identity, listener) {
    const entry = entryFor(identity);
    entry.listeners.add(listener);
    return () => { entry.listeners.delete(listener); release(entry); };
  }

  return {
    capture,
    retry,
    subscribe,
    pending: (identity) => [...(entries.get(JSON.stringify(identity))?.pending.values() || [])].map(({ point }) => point),
    error: (identity) => entries.get(JSON.stringify(identity))?.error || ''
  };
}

export const skewHistorySession = createSkewHistorySession(() => globalThis.window?.appBridge);
