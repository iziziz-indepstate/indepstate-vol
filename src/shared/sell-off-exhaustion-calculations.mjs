import { calculateVixResponse } from './vix-response-calculations.mjs';

const BREADTH_KEYS = ['S5TW', 'S5FI', 'S5TH'];
const CREDIT_KEYS = ['HY_OAS', 'IG_OAS'];
const RV_WINDOWS = [5, 10, 20, 60];
export const DIAGNOSIS_VERSION = 2;

function difference(current, previous) {
  return Number.isFinite(current) && Number.isFinite(previous) ? current - previous : null;
}

function percentageChange(current, previous) {
  return previous > 0 && current > 0 ? 100 * (current / previous - 1) : null;
}

function realizedVolatility(returns, size) {
  if (returns.length !== size || returns.some((value) => !Number.isFinite(value))) return null;
  const mean = returns.reduce((sum, value) => sum + value, 0) / size;
  return 100 * Math.sqrt(252 * returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / size);
}

function selectBreadth(snapshots, sessionDates) {
  const closes = new Map();
  const notes = new Map();
  for (const note of snapshots) {
    if (sessionDates.has(note.closeDate)) closes.set(note.closeDate, note);
    else if (!note.closeDate && sessionDates.has(note.noteDate)) notes.set(note.noteDate, note);
  }
  return { closes, notes };
}

export function calculateSellOffExhaustion({ sessions, histories, breadthNotes, marketSnapshots = [] }) {
  const market = Object.fromEntries(Object.entries(histories).map(([key, bars]) => [key, new Map(bars.map(({ date, close }) => [date, close]))]));
  const response = calculateVixResponse({ sessions, spxBars: histories.SPX, vixBars: histories.VIX });
  const { closes, notes } = selectBreadth(breadthNotes, new Set(sessions));
  const journal = new Map(marketSnapshots.map((snapshot) => [snapshot.noteDate, snapshot]));
  const prices = sessions.map((date) => market.SPX.get(date) ?? null);
  const returns = prices.map((price, index) => price > 0 && prices[index - 1] > 0 ? Math.log(price / prices[index - 1]) : null);

  return sessions.map((date, index) => {
    const row = Object.fromEntries(Object.entries(market).map(([key, values]) => [key, values.get(date) ?? null]));
    for (const key of CREDIT_KEYS) if (row[key] !== null) row[key] *= 100;
    const spxReturn = Object.fromEntries([1, 5, 10, 20].map((size) => [size, percentageChange(row.SPX, prices[index - size])]));
    const drawdown = Object.fromEntries([20, 63, 252].map((size) => {
      const window = prices.slice(Math.max(0, index - size + 1), index + 1);
      return [size, window.length === size && window.every((value) => value > 0) ? percentageChange(row.SPX, Math.max(...window)) : null];
    }));
    const newLow = Object.fromEntries([5, 10, 20].map((size) => {
      const prior = prices.slice(Math.max(0, index - size), index);
      return [size, row.SPX > 0 && prior.length === size && prior.every((value) => value > 0) ? row.SPX < Math.min(...prior) : null];
    }));
    const rv = Object.fromEntries(RV_WINDOWS.map((size) => [size, realizedVolatility(returns.slice(Math.max(0, index - size + 1), index + 1), size)]));
    const flatRv20 = Object.fromEntries([1, 3, 5, 10].map((ahead) => [ahead, rv[20] === null ? null : realizedVolatility([
      ...returns.slice(index - 19 + ahead, index + 1), ...Array(ahead).fill(0)
    ], 20)]));
    const breadth = closes.get(date) ?? null;
    const breadthSnapshot = notes.get(date) ?? null;
    const previousClose = closes.get(sessions[index - 5]);
    const previousSnapshot = notes.get(sessions[index - 5]);
    const breadthChange5 = Object.fromEntries(BREADTH_KEYS.map((key) => [key, difference(breadth?.[key], previousClose?.[key])]));
    const snapshotChange5 = Object.fromEntries(BREADTH_KEYS.map((key) => [key, difference(breadthSnapshot?.[key], previousSnapshot?.[key])]));
    const creditChange5 = Object.fromEntries(CREDIT_KEYS.map((key) => [key,
      difference(row[key], market[key].get(sessions[index - 5]) * 100)]));
    const vixResponse = response[index];
    const downsideSensitivity = vixResponse.spxReturn <= -0.1 && vixResponse.actualChange !== null
      ? vixResponse.actualChange / -vixResponse.spxReturn : null;
    const journalSnapshot = journal.get(date) ?? null;
    const previousJournal = journal.get(sessions[index - 5]);
    const journalChange5 = {
      volatility: ['VIX', 'VIXMO'].map((key) => difference(journalSnapshot?.volatility?.[key], previousJournal?.volatility?.[key])),
      credit: ['VXHYG', 'VXLQD'].map((key) => difference(journalSnapshot?.credit?.[key], previousJournal?.credit?.[key]))
    };
    return {
      date, ...row, spxReturn, drawdown, newLow, rv, flatRv20, breadth, breadthSnapshot, breadthChange5, snapshotChange5, creditChange5,
      journalSnapshot, journalChange5,
      vixResponse, downsideSensitivity, nearSpread: difference(row.VIX9D, row.VIX), termSpread: difference(row.VIX, row.VIX3M)
    };
  });
}

function journalSignal(changes, threshold) {
  if (changes?.length !== 2 || !changes.every(Number.isFinite)) return 'unknown';
  if (changes.every((change) => change >= threshold)) return 'worsening';
  if (changes.every((change) => change <= -threshold)) return 'improving';
  return 'neutral';
}

export function diagnoseSellOff(row) {
  const hasSpx = row?.spxReturn[5] != null && row.drawdown[20] !== null;
  const pressure = hasSpx && (row.spxReturn[5] <= -1 || row.drawdown[20] <= -3 || row.newLow[5]);
  const vol = row?.vixResponse.spxReturn <= -0.1 ? row.vixResponse.standardizedResidual : null;
  const credit = row ? Object.values(row.creditChange5) : [];
  const creditReady = credit.length > 0 && credit.every(Number.isFinite);
  const snapshotVol = journalSignal(row?.journalChange5?.volatility, 1);
  const snapshotCredit = journalSignal(row?.journalChange5?.credit, 0.25);
  const journalEvidence = {
    volatility: !Number.isFinite(vol) && snapshotVol !== 'unknown',
    credit: !creditReady && snapshotCredit !== 'unknown'
  };
  const breadthClose = row?.breadthChange5.S5FI ?? null;
  const breadthSnapshot = row?.snapshotChange5.S5FI ?? null;
  const breadth = breadthClose ?? breadthSnapshot;
  const states = {
    spx: !hasSpx ? 'unknown' : pressure ? 'pressure' : 'stable',
    volatility: Number.isFinite(vol) ? (vol <= -0.5 ? 'improving' : vol >= 0.5 ? 'worsening' : 'neutral') : snapshotVol,
    credit: creditReady ? (credit.some((value) => value >= 3) ? 'worsening' : credit.every((value) => value <= 0) ? 'improving' : 'neutral') : snapshotCredit,
    breadth: breadth === null ? 'unknown' : breadth >= 2 ? 'improving' : breadth <= -2 ? 'worsening' : 'neutral'
  };
  const signals = [states.volatility, states.credit, states.breadth];
  const preliminary = signals.includes('unknown') || breadthClose === null || Object.values(journalEvidence).some(Boolean);
  const improving = signals.filter((state) => state === 'improving').length;
  const worsening = signals.filter((state) => state === 'worsening').length;
  let headline = 'Insufficient evidence';
  if (hasSpx && !pressure) headline = 'No active sell-off in SPX';
  else if (hasSpx && improving && worsening) headline = 'Signals diverge';
  else if (hasSpx && improving >= 2) headline = 'Signs of selling pressure easing';
  else if (hasSpx && worsening >= 2) headline = 'Selling pressure is intensifying';
  else if (hasSpx && signals.some((state) => state !== 'unknown')) headline = 'Selling pressure remains';
  return { version: DIAGNOSIS_VERSION, headline, preliminary, states, journalEvidence };
}
