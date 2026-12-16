export const FLOW_TAPE_DOTS = [
  { color: 'green', param: 'flowTapeGreenMinutes', minutes: 10 },
  { color: 'yellow', param: 'flowTapeYellowMinutes', minutes: 20 },
  { color: 'red', param: 'flowTapeRedMinutes', minutes: 30 }
];
export const FLOW_TAPE_MAX_LOOKBACK_MINUTES = 60;

const minuteMs = 60_000;
const retentionMs = FLOW_TAPE_MAX_LOOKBACK_MINUTES * minuteMs;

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

  function prune(now) {
    const firstRecent = observations.findIndex(({ time }) => time > now - retentionMs);
    // Keep the observation in effect when the oldest lookback starts.
    const keepFrom = firstRecent === -1 ? observations.length - 1 : firstRecent - 1;
    if (keepFrom > 0) observations.splice(0, keepFrom);
  }

  return {
    record(history, time, pollSec) {
      if (time < observations.at(-1)?.time) observations.length = 0;
      const maxAge = (2 * pollSec + 1) * 1000;
      if (time === observations.at(-1)?.time) observations.pop();
      observations.push({ history, time, maxAge });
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
