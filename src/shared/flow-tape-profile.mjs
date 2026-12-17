import { isZeroDte, newYorkDate } from './option-flow-tick-calculations.mjs';
import { flowTapeLookbackMinutes, normalizeFlowTapeLookbackMinContracts } from './flow-tape-history.mjs';

const profilesByWidget = new WeakMap();

function positiveNumber(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function strikeRange(config) {
  if (config.flowTapeIgnoreRange === true) return [-Infinity, Infinity];
  let min = positiveNumber(config.flowTapeMinStrike) ?? -Infinity;
  let max = positiveNumber(config.flowTapeMaxStrike) ?? Infinity;
  if (min > max) [min, max] = [max, min];
  return [min, max];
}

function* aggregate(history, today, min, max) {
  const seen = new Map();
  const strikes = new Map();
  let crossStrikeDuplicate = false;
  let maxVolume = 0;
  let spot = null;
  let spotTime = -Infinity;
  let processed = 0;
  for (const snapshot of history) {
    if (snapshot?.provider !== 'tape-contract') continue;
    const snapshotSpot = positiveNumber(snapshot.px);
    const snapshotTime = Date.parse(snapshot.time);
    const time = Number.isFinite(snapshotTime) ? snapshotTime : -Infinity;
    if (snapshotSpot != null && time >= spotTime) {
      spot = snapshotSpot;
      spotTime = time;
    }
    for (const trade of snapshot.tape?.records ?? []) {
      if (++processed === 2048) {
        processed = 0;
        yield;
      }
      if (!trade) continue;
      if (today && !(snapshot.historical ? isZeroDte(trade) : trade.expiration === today)) continue;
      const strike = positiveNumber(trade.strike);
      const size = positiveNumber(trade.size_contracts);
      const type = trade.call_put === 'CALL' || trade.call_put === 'C' ? 'call'
        : trade.call_put === 'PUT' || trade.call_put === 'P' ? 'put' : null;
      const side = trade.aggressor_buy_sell === 'BUY' ? 'buy'
        : trade.aggressor_buy_sell === 'SELL' ? 'sell' : null;
      if (!strike || strike < min || strike > max || !size || !type || !side) continue;

      const key = trade._dedupeKey;
      if (key) {
        const firstStrike = seen.get(key);
        if (firstStrike !== undefined) {
          if (firstStrike !== strike) crossStrikeDuplicate = true;
          continue;
        }
        seen.set(key, strike);
      }

      let row = strikes.get(strike);
      if (!row) {
        row = { strike, call: null, put: null };
        strikes.set(strike, row);
      }
      const volume = row[type] ?? { buy: 0, sell: 0 };
      volume[side] += size;
      if (!snapshot.historical && Number.isFinite(trade.executionTimeMs)) {
        const timeKey = side === 'buy' ? 'buyTimeMs' : 'sellTimeMs';
        volume[timeKey] = Math.max(volume[timeKey] ?? -Infinity, trade.executionTimeMs);
      }
      maxVolume = Math.max(maxVolume, volume[side]);
      row[type] = volume;
    }
  }

  const rows = [...strikes.values()].sort((a, b) => b.strike - a.strike);
  for (const { call, put } of rows) {
    for (const volume of [call, put]) {
      if (!volume) continue;
      volume.matched = Math.min(volume.buy, volume.sell);
      volume.net = volume.buy - volume.sell;
    }
  }
  return { profile: { rows, maxVolume, spot }, crossStrikeDuplicate };
}

export function buildFlowTapeProfile(history, config = {}, now = Date.now()) {
  const today = config.flowTapeZeroDte === true ? newYorkDate(now) : null;
  const [min, max] = strikeRange(config);
  return finishFlowTapeCalculation(aggregate(history, today, min, max)).profile;
}

export function finishFlowTapeCalculation(calculation) {
  for (let step = calculation.next(); ; step = calculation.next()) {
    if (step.done) return step.value;
  }
}

// Tape windows are immutable. Reuse just the windows read by the preceding refresh.
export function createFlowTapeProfileReader(config = {}, previous) {
  const windows = new WeakMap();
  const [min, max] = strikeRange(config);
  return {
    windows,
    *read(history, now) {
      const today = config.flowTapeZeroDte === true ? newYorkDate(now) : null;
      const key = today ?? 'all';
      let views = windows.get(history);
      if (!views) {
        views = new Map();
        windows.set(history, views);
      }
      if (views.has(key)) return views.get(key).filtered;

      const cached = previous?.get(history)?.get(key);
      const full = cached?.full ?? (yield* aggregate(history, today, -Infinity, Infinity));
      const filtered = cached?.min === min && cached.max === max
        ? cached.filtered : yield* filter(full, history, today, min, max);
      views.set(key, { full, min, max, filtered });
      return filtered;
    }
  };
}

function* filter({ profile, crossStrikeDuplicate }, history, today, min, max) {
  if (!profile.rows.length || (profile.rows[0].strike <= max && profile.rows.at(-1).strike >= min)) return profile;
  // With conflicting copies, dedupe must use the first record inside the range.
  if (crossStrikeDuplicate) return (yield* aggregate(history, today, min, max)).profile;
  const rows = profile.rows.filter(({ strike }) => strike >= min && strike <= max);
  const maxVolume = rows.reduce((max, { call, put }) =>
    Math.max(max, call?.buy ?? 0, call?.sell ?? 0, put?.buy ?? 0, put?.sell ?? 0), 0);
  return { rows, maxVolume, spot: profile.spot };
}

export function* calculateFlowTapeWidgetProfile(history, widget, { now = Date.now(), lookbacks = null } = {}) {
  const config = { ...widget?.config };
  const netMode = config?.flowTapeDisplay === 'net';
  const previous = profilesByWidget.get(widget);
  const { read, windows } = createFlowTapeProfileReader(config, previous?.windows);
  const profile = yield* read(history, now);
  const lookbackMinutes = flowTapeLookbackMinutes(config);
  const lookbackMinContracts = normalizeFlowTapeLookbackMinContracts(config.flowTapeLookbackMinContracts);
  const showHistory = netMode && lookbacks != null && config?.flowTapeLookbackEnabled !== false && lookbackMinutes.some(Boolean);
  const historicalProfiles = [];
  if (showHistory) {
    for (const [index, minutes] of lookbackMinutes.entries()) {
      const view = lookbacks[index];
      historicalProfiles.push(minutes && view?.history ? yield* read(view.history, view.time) : null);
    }
  }
  if (previous?.profile === profile && previous.netMode === netMode
      && (!showHistory || previous.result.lookbackMinContracts === lookbackMinContracts)
      && historicalProfiles.length === previous.historicalProfiles.length
      && historicalProfiles.every((past, index) => past === previous.historicalProfiles[index]
        && lookbackMinutes[index] === previous.lookbackMinutes[index])) {
    return previous.result;
  }

  let result = { ...profile, netMode };
  if (showHistory) {
    const rows = new Map(profile.rows.map((row) => [row.strike, { ...row }]));
    const historicalRows = historicalProfiles.map((past) => {
      if (!past) return null;
      for (const { strike } of past.rows) {
        if (!rows.has(strike)) rows.set(strike, { strike, call: null, put: null });
      }
      return new Map(past.rows.map((row) => [row.strike, row]));
    });
    for (const row of rows.values()) {
      row.history = historicalRows.map((byStrike) => {
        if (!byStrike) return null;
        const past = byStrike.get(row.strike);
        return { call: past?.call?.net ?? 0, put: past?.put?.net ?? 0 };
      });
    }
    result = { ...result, lookbackMinutes, lookbackMinContracts, rows: [...rows.values()].sort((a, b) => b.strike - a.strike) };
  }
  if (widget) profilesByWidget.set(widget, { windows, profile, netMode, historicalProfiles, lookbackMinutes, result });
  return result;
}
