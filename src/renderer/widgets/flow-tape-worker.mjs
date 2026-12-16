import { calculateFlowTapeWidgetProfile, finishFlowTapeCalculation } from '../../shared/flow-tape-profile.mjs';

const widget = { config: {} };
const snapshots = new Map();
let windows = new Map();
let lastProfile;

self.addEventListener('message', ({ data }) => {
  if (data.kind === 'snapshot') {
    snapshots.set(data.id, { ...data.snapshot, tape: { records: [] } });
    return;
  }
  if (data.kind === 'records') {
    snapshots.get(data.id).tape.records.push(...data.records);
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
    const profile = finishFlowTapeCalculation(calculateFlowTapeWidgetProfile(history, widget, { now: data.now, lookbacks }));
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
