import { isZeroDte, newYorkDate } from './option-flow-tick-calculations.mjs';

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
