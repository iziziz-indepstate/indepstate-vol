import { flowTapeHistoryEnabled, flowTapeLookbackMinutes } from '../../shared/flow-tape-history.mjs';

const recordsPerMessage = 1024;
const snapshotsPerMessage = 128;
const uploadSliceMs = 5;

function projectTrade(trade, historical, analytics) {
  if (!trade) return null;
  const { _dedupeKey, strike, size_contracts, call_put, aggressor_buy_sell, expiration, executionTimeMs } = trade;
  const projected = { _dedupeKey, strike, size_contracts, call_put, aggressor_buy_sell, expiration, executionTimeMs };
  if (historical || analytics || !Number.isFinite(executionTimeMs)) {
    const { executionDate, executed_at, timestamp } = trade;
    Object.assign(projected, { executionDate, executed_at, timestamp });
  }
  if (analytics) {
    const { underlying, underlying_price, condition_flag, flowDelta } = trade;
    Object.assign(projected, { underlying, underlying_price, condition_flag, flowDelta });
  } else if ((historical || !Number.isFinite(executionTimeMs)) && trade.flowDelta) {
    const { ms, date } = trade.flowDelta;
    projected.flowDelta = { ms, date };
  }
  return projected;
}

function yieldToRenderer() {
  return globalThis.scheduler?.yield ? globalThis.scheduler.yield() : new Promise((resolve) => setTimeout(resolve, 0));
}

export function createFlowTapeProfileClient({ analytics = false } = {}) {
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

  async function calculate({ history, config, options, series, signal }) {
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
    const lookbacks = flowTapeHistoryEnabled(config)
      ? options.lookbacks?.map((view, index) => {
        if (!view || !minutes[index]) return null;
        return { time: view.time, history: describeWindow(view.history) };
      }) ?? null : null;
    let sliceStart = performance.now();
    let chunks = [];
    let recordCount = 0;
    function upload() {
      if (!chunks.length) return;
      worker.postMessage({ kind: 'upload', chunks });
      for (const { id, complete } of chunks) {
        if (complete) uploaded.add(id);
      }
      chunks = [];
      recordCount = 0;
    }

    for (const [id, point] of needed) {
      if (uploaded.has(id)) continue;
      const { provider, time, px, historical, gammaClock, atmSource } = point;
      const records = point.tape?.records ?? [];
      for (let offset = 0; offset === 0 || offset < records.length; offset += recordsPerMessage) {
        const end = offset + recordsPerMessage;
        const batch = records.slice(offset, end).map((trade) => projectTrade(trade, historical, analytics));
        if (recordCount + batch.length > recordsPerMessage) upload();
        const snapshot = offset === 0 ? { provider, time, px, historical, gammaClock, atmSource } : null;
        chunks.push({ id, snapshot, records: batch, complete: end >= records.length });
        recordCount += batch.length;
        if (recordCount >= recordsPerMessage || chunks.length >= snapshotsPerMessage) upload();
        if (performance.now() - sliceStart >= uploadSliceMs) {
          upload();
          await yieldToRenderer();
          if (stopped()) return null;
          sliceStart = performance.now();
        }
      }
    }
    upload();

    const profile = await new Promise((resolve, reject) => {
      waiting = { resolve, reject };
      worker.postMessage({ kind: 'profile', history: current, lookbacks, config, now: options.now, series });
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

  function enqueue(job) {
    if (closed) return failure ? Promise.reject(failure) : Promise.resolve(null);
    return new Promise((resolve, reject) => {
      queued?.resolve(null);
      queued = { ...job, resolve, reject };
      if (!running) void runQueue();
    });
  }

  return {
    build(history, config, options, signal) {
      return enqueue({ history, config: { ...config }, options, signal });
    },
    buildSeries(history, series, signal) {
      return enqueue({ history, config: {}, options: {}, series, signal });
    },
    destroy() {
      if (!closed) close();
    }
  };
}
