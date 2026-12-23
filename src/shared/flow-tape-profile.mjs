import { isZeroDte, newYorkDate } from './option-flow-tick-calculations.mjs';
import {
  flowTapeHistoryEnabled, flowTapeLookbackMinutes, normalizeFlowTapeDisplay, normalizeFlowTapeLookbackMinContracts
} from './flow-tape-history.mjs';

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

function trackTradeTime(trade, snapshotTime) {
  if (Number.isFinite(trade.executionTimeMs)) return trade.executionTimeMs;
  if (Number.isFinite(trade.flowDelta?.ms)) return trade.flowDelta.ms;
  for (const raw of [trade.executed_at, trade.timestamp]) {
    if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(raw || '')) continue;
    const time = Date.parse(raw);
    if (Number.isFinite(time)) return time;
  }
  return snapshotTime;
}

function* aggregate(history, today, min, max, trackMode) {
  const seen = new Map();
  const strikes = new Map();
  const tradesByVolume = trackMode ? new Map() : null;
  let crossStrikeDuplicate = false;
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
      const tradeTime = trackMode ? trackTradeTime(trade, time) : trade.executionTimeMs;
      if (tradesByVolume) {
        let trades = tradesByVolume.get(volume);
        if (!trades) {
          trades = [];
          tradesByVolume.set(volume, trades);
        }
        trades.push({ side, size, time: tradeTime });
      } else {
        volume[side] += size;
      }
      if (!snapshot.historical && Number.isFinite(tradeTime)) {
        const timeKey = side === 'buy' ? 'buyTimeMs' : 'sellTimeMs';
        volume[timeKey] = Math.max(volume[timeKey] ?? -Infinity, tradeTime);
      }
      row[type] = volume;
    }
  }

  let maxVolume = 0;
  const rows = [...strikes.values()].sort((a, b) => b.strike - a.strike);
  for (const { call, put } of rows) {
    for (const volume of [call, put]) {
      if (!volume) continue;
      if (tradesByVolume) {
        // Stable sort preserves source order for trades with the same timestamp.
        const trades = tradesByVolume.get(volume).sort((a, b) => a.time - b.time);
        for (const { side, size } of trades) {
          if (++processed === 2048) {
            processed = 0;
            yield;
          }
          const opposite = side === 'buy' ? 'sell' : 'buy';
          volume[side] += size;
          volume[opposite] = Math.max(0, volume[opposite] - size);
        }
      }
      maxVolume = Math.max(maxVolume, volume.buy, volume.sell);
      volume.matched = trackMode ? 0 : Math.min(volume.buy, volume.sell);
      volume.net = volume.buy - volume.sell;
    }
  }
  return { profile: { rows, maxVolume, spot }, crossStrikeDuplicate };
}

export function buildFlowTapeProfile(history, config = {}, now = Date.now()) {
  const today = config.flowTapeZeroDte === true ? newYorkDate(now) : null;
  const [min, max] = strikeRange(config);
  return finishFlowTapeCalculation(aggregate(history, today, min, max, config.flowTapeDisplay === 'track')).profile;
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
  const trackMode = config.flowTapeDisplay === 'track';
  return {
    windows,
    *read(history, now) {
      const today = config.flowTapeZeroDte === true ? newYorkDate(now) : null;
      const key = `${trackMode ? 'track' : 'totals'}:${today ?? 'all'}`;
      let views = windows.get(history);
      if (!views) {
        views = new Map();
        windows.set(history, views);
      }
      if (views.has(key)) return views.get(key).filtered;

      const cached = previous?.get(history)?.get(key);
      const full = cached?.full ?? (yield* aggregate(history, today, -Infinity, Infinity, trackMode));
      const filtered = cached?.min === min && cached.max === max
        ? cached.filtered : yield* filter(full, history, today, min, max, trackMode);
      views.set(key, { full, min, max, filtered });
      return filtered;
    }
  };
}

function* filter({ profile, crossStrikeDuplicate }, history, today, min, max, trackMode) {
  if (!profile.rows.length || (profile.rows[0].strike <= max && profile.rows.at(-1).strike >= min)) return profile;
  // With conflicting copies, dedupe must use the first record inside the range.
  if (crossStrikeDuplicate) return (yield* aggregate(history, today, min, max, trackMode)).profile;
  const rows = profile.rows.filter(({ strike }) => strike >= min && strike <= max);
  const maxVolume = rows.reduce((max, { call, put }) =>
    Math.max(max, call?.buy ?? 0, call?.sell ?? 0, put?.buy ?? 0, put?.sell ?? 0), 0);
  return { rows, maxVolume, spot: profile.spot };
}

function historicalVolume(volume, trackMode) {
  if (!trackMode) return volume?.net ?? 0;
  return [volume?.sell ? -volume.sell : 0, volume?.buy ?? 0];
}

export function* calculateFlowTapeWidgetProfile(history, widget, { now = Date.now(), lookbacks = null } = {}) {
  const config = { ...widget?.config };
  const display = normalizeFlowTapeDisplay(config.flowTapeDisplay);
  const trackMode = display === 'track';
  const previous = profilesByWidget.get(widget);
  const { read, windows } = createFlowTapeProfileReader(config, previous?.windows);
  const profile = yield* read(history, now);
  const lookbackMinutes = flowTapeLookbackMinutes(config);
  const lookbackMinContracts = normalizeFlowTapeLookbackMinContracts(config.flowTapeLookbackMinContracts);
  const showHistory = lookbacks != null && flowTapeHistoryEnabled(config) && lookbackMinutes.some(Boolean);
  const historicalProfiles = [];
  if (showHistory) {
    for (const [index, minutes] of lookbackMinutes.entries()) {
      const view = lookbacks[index];
      historicalProfiles.push(minutes && view?.history ? yield* read(view.history, view.time) : null);
    }
  }
  if (previous?.profile === profile && previous.display === display
      && (!showHistory || previous.result.lookbackMinContracts === lookbackMinContracts)
      && historicalProfiles.length === previous.historicalProfiles.length
      && historicalProfiles.every((past, index) => past === previous.historicalProfiles[index]
        && lookbackMinutes[index] === previous.lookbackMinutes[index])) {
    return previous.result;
  }

  let result = { ...profile, netMode: display === 'net', trackMode };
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
        return { call: historicalVolume(past?.call, trackMode), put: historicalVolume(past?.put, trackMode) };
      });
    }
    result = { ...result, lookbackMinutes, lookbackMinContracts, rows: [...rows.values()].sort((a, b) => b.strike - a.strike) };
  }
  if (widget) profilesByWidget.set(widget, { windows, profile, display, historicalProfiles, lookbackMinutes, result });
  return result;
}
