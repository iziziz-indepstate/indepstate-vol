import { flowTapeLookbackMinutes } from '../../shared/flow-tape-history.mjs';

const recordsPerMessage = 1024;
const uploadSliceMs = 5;

function projectTrade(trade, historical) {
  if (!trade) return null;
  const { _dedupeKey, strike, size_contracts, call_put, aggressor_buy_sell, expiration } = trade;
  const projected = { _dedupeKey, strike, size_contracts, call_put, aggressor_buy_sell, expiration };
  if (historical) {
    const { executionDate, executed_at, timestamp, flowDelta } = trade;
    Object.assign(projected, { executionDate, executed_at, timestamp, flowDelta: flowDelta && { ms: flowDelta.ms, date: flowDelta.date } });
  }
  return projected;
}

function yieldToRenderer() {
  return globalThis.scheduler?.yield ? globalThis.scheduler.yield() : new Promise((resolve) => setTimeout(resolve, 0));
}

export function createFlowTapeProfileClient() {
  const worker = new Worker(new URL('./flow-tape-worker.mjs', import.meta.url), { type: 'module' });
  const ids = new WeakMap();
  let nextId = 0;
  let uploaded = new Set();
  let lastProfile;
  let waiting;
  let queued;
  let running = false;
  let closed = false;
  let failure;

  function idFor(object) {
    if (!ids.has(object)) ids.set(object, ++nextId);
    return ids.get(object);
  }

  function close(error) {
    if (closed) return;
    closed = true;
    failure = error;
    worker.terminate();
    if (error) {
      waiting?.reject(error);
      queued?.reject(error);
    } else {
      waiting?.resolve(null);
      queued?.resolve(null);
    }
    queued = null;
  }

  worker.addEventListener('error', (event) => {
    close(new Error(event.message || 'Flow Tape worker failed'));
  });
  worker.addEventListener('messageerror', () => close(new Error('Invalid Flow Tape worker reply')));
  worker.addEventListener('message', ({ data }) => {
    if (data.error) {
      close(new Error(data.error));
      return;
    }
    if (!data.unchanged) lastProfile = data.profile;
    waiting?.resolve(lastProfile);
  });

  async function calculate({ history, config, options, signal }) {
    const stopped = () => {
      if (failure) throw failure;
      return closed || signal.aborted;
    };
    if (stopped()) return null;
    const needed = new Map();
    function describeWindow(window) {
      if (!window) return null;
      const snapshots = [];
      for (const snapshot of window) {
        if (snapshot?.provider !== 'tape-contract') continue;
        const id = idFor(snapshot);
        needed.set(id, snapshot);
        snapshots.push(id);
      }
      return { id: idFor(window), snapshots };
    }

    const current = describeWindow(history);
    const minutes = flowTapeLookbackMinutes(config);
    const lookbacks = config.flowTapeDisplay === 'net' && config.flowTapeLookbackEnabled !== false
      ? options.lookbacks?.map((view, index) => {
        if (!view || !minutes[index]) return null;
        return { time: view.time, history: describeWindow(view.history) };
      }) ?? null : null;
    let sliceStart = performance.now();
    for (const [id, point] of needed) {
      if (uploaded.has(id)) continue;
      if (performance.now() - sliceStart >= uploadSliceMs) {
        await yieldToRenderer();
        if (stopped()) return null;
        sliceStart = performance.now();
      }
      const { provider, time, px, historical } = point;
      worker.postMessage({ kind: 'snapshot', id, snapshot: { provider, time, px, historical } });
      const records = point.tape?.records ?? [];
      for (let offset = 0; offset < records.length; offset += recordsPerMessage) {
        const batch = records.slice(offset, offset + recordsPerMessage).map((trade) => projectTrade(trade, historical));
        worker.postMessage({ kind: 'records', id, records: batch });
        if (performance.now() - sliceStart >= uploadSliceMs) {
          await yieldToRenderer();
          if (stopped()) return null;
          sliceStart = performance.now();
        }
      }
      uploaded.add(id);
    }

    const profile = await new Promise((resolve, reject) => {
      waiting = { resolve, reject };
      worker.postMessage({ kind: 'profile', history: current, lookbacks, config, now: options.now });
    });
    waiting = null;
    if (closed) return null;
    uploaded = new Set(needed.keys());
    return signal.aborted ? null : profile;
  }

  async function runQueue() {
    running = true;
    while (queued && !closed) {
      const job = queued;
      queued = null;
      try {
        job.resolve(await calculate(job));
      } catch (error) {
        close(error);
        job.reject(error);
      }
    }
    running = false;
  }

  return {
    build(history, config, options, signal) {
      if (closed) return failure ? Promise.reject(failure) : Promise.resolve(null);
      return new Promise((resolve, reject) => {
        queued?.resolve(null);
        queued = { history, config: { ...config }, options, signal, resolve, reject };
        if (!running) void runQueue();
      });
    },
    destroy() {
      if (!closed) close();
    }
  };
}
