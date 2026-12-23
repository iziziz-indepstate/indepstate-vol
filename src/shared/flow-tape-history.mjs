export const FLOW_TAPE_DOTS = [
  { color: 'green', param: 'flowTapeGreenMinutes', minutes: 10 },
  { color: 'yellow', param: 'flowTapeYellowMinutes', minutes: 20 },
  { color: 'red', param: 'flowTapeRedMinutes', minutes: 30 }
];
export const FLOW_TAPE_MAX_LOOKBACK_MINUTES = 60;
export const FLOW_TAPE_DEFAULT_LOOKBACK_MIN_CONTRACTS = 10;
export const FLOW_TAPE_DEFAULT_DECAY_MINUTES = 5;

export function normalizeFlowTapeDisplay(value) {
  return value === 'net' || value === 'track' ? value : 'gross';
}

export function flowTapeHistoryEnabled(config) {
  return normalizeFlowTapeDisplay(config?.flowTapeDisplay) !== 'gross' && config?.flowTapeLookbackEnabled !== false;
}

export function normalizeFlowTapeLookbackMinContracts(value, fallback = FLOW_TAPE_DEFAULT_LOOKBACK_MIN_CONTRACTS) {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return fallback;
  const contracts = Number(value);
  return Number.isSafeInteger(contracts) && contracts >= 0 ? contracts : fallback;
}

export function normalizeFlowTapeDecayMinutes(value, fallback = FLOW_TAPE_DEFAULT_DECAY_MINUTES) {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return fallback;
  const minutes = Number(value);
  return Number.isFinite(minutes) && minutes >= 0 ? minutes : fallback;
}

const minuteMs = 60_000;
const retentionMs = FLOW_TAPE_MAX_LOOKBACK_MINUTES * minuteMs;
const chunkSize = 128;

function tapeWindow(chunks, firstOffset, length) {
  return {
    chunks, firstOffset, length,
    *[Symbol.iterator]() {
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        for (let j = i === 0 ? firstOffset : 0; j < chunk.length; j++) yield chunk[j];
      }
    }
  };
}

function copyWindow(history) {
  const chunks = [];
  for (let i = 0; i < history.length; i += chunkSize) chunks.push(history.slice(i, i + chunkSize));
  return tapeWindow(chunks, 0, history.length);
}

function appendWindow(window, last, length) {
  const chunks = window.chunks.slice();
  const tail = chunks.at(-1);
  if (!tail || tail.length === chunkSize) chunks.push([last]);
  else chunks[chunks.length - 1] = [...tail, last];

  let firstOffset = window.firstOffset + window.length + 1 - length;
  let first = 0;
  while (firstOffset >= chunks[first].length) firstOffset -= chunks[first++].length;
  return tapeWindow(first ? chunks.slice(first) : chunks, firstOffset, length);
}

export function normalizeFlowTapeMinutes(value, fallback) {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return fallback;
  const minutes = Number(value);
  return Number.isInteger(minutes) && minutes >= 0 && minutes <= FLOW_TAPE_MAX_LOOKBACK_MINUTES
    ? minutes : fallback;
}

export function flowTapeLookbackMinutes(config) {
  return FLOW_TAPE_DOTS.map(({ param, minutes }) => normalizeFlowTapeMinutes(config?.[param], minutes));
}

export function createFlowTapeHistory() {
  const observations = [];
  let lastHistory;
  let lastWindow;

  function prune(now) {
    const firstRecent = observations.findIndex(({ time }) => time > now - retentionMs);
    // Keep the observation in effect when the oldest lookback starts.
    const keepFrom = firstRecent === -1 ? observations.length - 1 : firstRecent - 1;
    if (keepFrom > 0) observations.splice(0, keepFrom);
  }

  return {
    record(history, time, pollSec, previousHistory) {
      if (time < observations.at(-1)?.time) observations.length = 0;
      const maxAge = (2 * pollSec + 1) * 1000;
      if (time === observations.at(-1)?.time) observations.pop();
      if (history && history !== lastHistory) {
        // Live windows differ by one appended snapshot and may evict from the front.
        // Observations share complete chunks instead of holding a copy of the session list each second.
        lastWindow = lastWindow && previousHistory === lastHistory && history.length && history.length <= lastWindow.length + 1
          ? appendWindow(lastWindow, history.at(-1), history.length)
          : copyWindow(history);
        lastHistory = history;
      }
      observations.push({ history: history ? lastWindow : null, time, maxAge });
      prune(time);
    },
    lookbacks(now, lookbackMinutes = flowTapeLookbackMinutes()) {
      prune(now);
      return lookbackMinutes.map((minutes) => {
        if (minutes === 0) return null;
        const time = now - minutes * minuteMs;
        const observation = observations.findLast((entry) => entry.time <= time);
        const history = observation && time - observation.time <= observation.maxAge
          ? observation.history : null;
        return { time, history };
      });
    }
  };
}
