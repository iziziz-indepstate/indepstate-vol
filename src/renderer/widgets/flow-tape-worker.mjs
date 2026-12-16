import { calculateFlowTapeWidgetProfile, finishFlowTapeCalculation } from '../../shared/flow-tape-profile.mjs';
import { calculateFlowSeries } from '../../shared/flow-series-calculations.mjs';

const widget = { config: {} };
const snapshots = new Map();
let windows = new Map();
let lastProfile;

self.addEventListener('message', ({ data }) => {
  if (data.kind === 'upload') {
    for (const { id, snapshot, records } of data.chunks) {
      if (snapshot) snapshots.set(id, { ...snapshot, tape: { records: [] } });
      snapshots.get(id).tape.records.push(...records);
    }
    return;
  }

  try {
    const nextWindows = new Map();
    function readWindow(window) {
      if (!window) return null;
      if (!nextWindows.has(window.id)) {
        nextWindows.set(window.id, windows.get(window.id) ?? window.snapshots.map((id) => snapshots.get(id)));
      }
      return nextWindows.get(window.id);
    }

    widget.config = data.config;
    const history = readWindow(data.history);
    const lookbacks = data.lookbacks?.map((view) => view && {
      time: view.time, history: readWindow(view.history)
    }) ?? null;
    const profile = data.series
      ? Object.fromEntries(data.series.map(({ id, type, config }) => [id, calculateFlowSeries(type, history, config)]))
      : finishFlowTapeCalculation(calculateFlowTapeWidgetProfile(history, widget, { now: data.now, lookbacks }));
    windows = nextWindows;
    const retained = new Set([data.history, ...(data.lookbacks ?? []).map((view) => view?.history)]
      .flatMap((window) => window?.snapshots ?? []));
    for (const id of snapshots.keys()) {
      if (!retained.has(id)) snapshots.delete(id);
    }
    self.postMessage(profile === lastProfile ? { unchanged: true } : { profile });
    lastProfile = profile;
  } catch (error) {
    self.postMessage({ error: error.message });
  }
});
