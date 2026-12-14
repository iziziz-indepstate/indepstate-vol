import { isZeroDte, newYorkDate } from './option-flow-tick-calculations.mjs';

function positiveNumber(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

export function buildFlowTapeProfile(history, config = {}, now = Date.now()) {
  let min = positiveNumber(config.flowTapeMinStrike) ?? -Infinity;
  let max = positiveNumber(config.flowTapeMaxStrike) ?? Infinity;
  if (min > max) [min, max] = [max, min];
  if (config.flowTapeIgnoreRange === true) {
    min = -Infinity;
    max = Infinity;
  }

  const today = config.flowTapeZeroDte === true ? newYorkDate(now) : null;
  const seen = new Set();
  const strikes = new Map();
  let maxVolume = 0;
  let spot = null;
  let spotTime = -Infinity;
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
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);

      const row = strikes.get(strike) ?? { strike, call: null, put: null };
      const volume = row[type] ?? { buy: 0, sell: 0 };
      volume[side] += size;
      volume.matched = Math.min(volume.buy, volume.sell);
      volume.net = volume.buy - volume.sell;
      maxVolume = Math.max(maxVolume, volume[side]);
      row[type] = volume;
      strikes.set(strike, row);
    }
  }

  return { rows: [...strikes.values()].sort((a, b) => b.strike - a.strike), maxVolume, spot };
}
