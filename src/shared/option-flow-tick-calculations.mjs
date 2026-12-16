import { parseOptionFlowStrikeWindow } from './option-flow-strike-window.mjs';

const SERIES = [
  { key: 'boughtCalls', label: 'Bought calls', color: '#22c55e', type: 'CALL', side: 'BUY' },
  { key: 'soldCalls', label: 'Sold calls', color: '#ef4444', type: 'CALL', side: 'SELL' },
  { key: 'boughtPuts', label: 'Bought puts', color: '#38bdf8', type: 'PUT', side: 'BUY' },
  { key: 'soldPuts', label: 'Sold puts', color: '#f59e0b', type: 'PUT', side: 'SELL' }
];

const BALANCED_SERIES = [
  { key: 'callsBalance', label: 'Calls balance', color: '#22c55e' },
  { key: 'putsBalance', label: 'Puts balance', color: '#38bdf8' },
  { key: 'directionalBalance', label: 'Directional balance', color: '#f59e0b' },
  { key: 'imbalance', label: 'Imbalance', color: '#a855f7' }
];

const FLOW_DISPLAY_MODES = Object.freeze({
  CUMULATIVE: 'cumulative',
  LINEAR: 'linear',
  MA_1M: 'ma-1m',
  MA_3M: 'ma-3m',
  MA_5M: 'ma-5m',
  MA_15M: 'ma-15m'
});

const FLOW_DISPLAY_WINDOW_MINUTES = Object.freeze({
  [FLOW_DISPLAY_MODES.MA_1M]: 1,
  [FLOW_DISPLAY_MODES.MA_3M]: 3,
  [FLOW_DISPLAY_MODES.MA_5M]: 5,
  [FLOW_DISPLAY_MODES.MA_15M]: 15
});

const executionDayFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
});

export function newYorkDate(ms) {
  return executionDayFormat.format(ms);
}

export function isZeroDte(record) {
  let date = record.executionDate;
  if (!date && Number.isFinite(record.flowDelta?.ms)) date = record.flowDelta.date;
  if (!date) {
    for (const raw of [record.executed_at, record.timestamp]) {
      if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(raw || '')) continue;
      const ms = Date.parse(raw);
      if (!Number.isFinite(ms)) continue;
      date = newYorkDate(ms);
      break;
    }
  }
  return Boolean(date && date === record.expiration);
}

function toNumber(value) {
  const normalized = typeof value === 'string' ? value.trim().replace(/[$,%\s]/g, '') : value;
  if (normalized == null || normalized === '') return null;
  const number = Number(normalized);
  return Number.isFinite(number) ? number : null;
}

function tapeRecords(snapshot) {
  return Array.isArray(snapshot?.tape?.records) ? snapshot.tape.records : [];
}

function tickObservations(history) {
  const minutes = new Map();
  const observations = [];
  for (const snapshot of Array.isArray(history) ? history : []) {
    if (snapshot?.provider !== 'tape-contract' || snapshot.gammaClock) continue;
    const records = tapeRecords(snapshot);
    const undated = [];
    for (const record of records) {
      const ms = record?.executionTimeMs ?? record?.flowDelta?.ms;
      if (!Number.isFinite(ms)) {
        undated.push(record);
        continue;
      }
      const minute = Math.floor(ms / 60_000);
      let point = minutes.get(minute);
      if (!point) {
        point = { records: [], ms, px: null, spotMs: -Infinity };
        minutes.set(minute, point);
      }
      point.records.push(record);
      point.ms = Math.max(point.ms, ms);
      const price = toNumber(record.underlying_price);
      if (price > 0 && (ms > point.spotMs || (ms === point.spotMs && price > point.px))) {
        point.px = price;
        point.spotMs = ms;
      }
    }
    // Keep source snapshots for legacy trades whose execution time is unavailable.
    if (undated.length || !records.length) {
      observations.push({ records: undated, time: snapshot.time,
        px: snapshotPx(snapshot, records), atmSource: snapshot.atmSource || null });
    }
  }
  if (!minutes.size) return observations;
  for (const point of minutes.values()) {
    observations.push({
      records: point.records,
      time: new Date(point.ms).toISOString(),
      px: point.px,
      atmSource: { provider: 'tape.underlying_price',
        warning: point.px == null ? 'No valid underlying_price in this execution minute.' : null }
    });
  }
  return observations.sort((a, b) => timeMs(a.time) - timeMs(b.time));
}

function labelForTime(value) {
  const dt = new Date(value || 0);
  return Number.isNaN(dt.getTime()) ? String(value || '') : dt.toLocaleTimeString();
}

function timeMs(value) {
  const dt = new Date(value || 0);
  return Number.isNaN(dt.getTime()) ? null : dt.getTime();
}

function strikesAroundAtm(records, px, strikeWindow) {
  const strikes = Array.from(new Set(
    records
      .map((record) => toNumber(record?.strike))
      .filter(Number.isFinite)
  )).sort((a, b) => a - b);
  if (strikeWindow === 'ALL') return new Set(strikes);
  if (!Number.isFinite(px)) return new Set();
  if (!strikes.length) return new Set();
  let atmIdx = 0;
  for (let idx = 1; idx < strikes.length; idx += 1) {
    if (Math.abs(strikes[idx] - px) < Math.abs(strikes[atmIdx] - px)) atmIdx = idx;
  }
  const count = Math.abs(Number(strikeWindow));
  const from = Math.max(0, atmIdx - (String(strikeWindow).startsWith('+') ? 0 : count));
  const to = Math.min(strikes.length - 1, atmIdx + (String(strikeWindow).startsWith('-') ? 0 : count));
  return new Set(strikes.slice(from, to + 1));
}

function snapshotPx(snapshot, records) {
  const direct = toNumber(snapshot?.px);
  if (Number.isFinite(direct) && direct > 0) return direct;
  return records
    .map((record) => toNumber(record?.underlying_price))
    .find((value) => Number.isFinite(value) && value > 0) ?? null;
}

function recordBucket(record) {
  const type = String(record?.call_put || '').trim().toUpperCase();
  const side = String(record?.aggressor_buy_sell || '').trim().toUpperCase();
  return SERIES.find((series) => series.type === type && series.side === side)?.key || null;
}

function normalizeFlowDisplayMode(value) {
  return Object.values(FLOW_DISPLAY_MODES).includes(value) ? value : FLOW_DISPLAY_MODES.CUMULATIVE;
}

function emptySeriesValues() {
  return Object.fromEntries(SERIES.map((series) => [series.key, 0]));
}

function balancesFromTotals(totals) {
  const callsBalance = totals.boughtCalls - totals.soldCalls;
  const putsBalance = totals.boughtPuts - totals.soldPuts;
  const directionalBalance = callsBalance - putsBalance;
  const grossContracts = totals.boughtCalls + totals.soldCalls + totals.boughtPuts + totals.soldPuts;
  return {
    callsBalance,
    putsBalance,
    directionalBalance,
    imbalance: grossContracts > 0 ? directionalBalance / grossContracts : 0
  };
}

function windowTotals(points, pointIdx, windowMinutes, startIdx) {
  const currentMs = points[pointIdx]?.timeMs;
  if (!Number.isFinite(currentMs)) return { ...points[pointIdx]?.increments };

  const fromMs = currentMs - (windowMinutes * 60 * 1000);
  const totals = emptySeriesValues();
  for (let idx = startIdx; idx <= pointIdx; idx += 1) {
    const point = points[idx];
    if (!Number.isFinite(point?.timeMs)) continue;
    if (point.timeMs < fromMs || point.timeMs > currentMs) continue;
    for (const series of SERIES) totals[series.key] += point.increments[series.key];
  }
  return totals;
}

function calculateFlowPoints(history, config = {}, scope = 'all') {
  const strikeWindow = parseOptionFlowStrikeWindow(config.strikeWindow ?? config.strikeRange) ?? 3;
  const labels = [];
  const groups = (scope === 'compare' ? ['0dte', 'all'] : [scope])
    .map((key) => ({ key, totals: emptySeriesValues(), meta: [] }));
  let trades = 0;
  let rejected = 0;

  for (const { records, time, px, atmSource } of tickObservations(history)) {
    const allowedStrikes = strikesAroundAtm(records, px, strikeWindow);
    const snapshotGroups = groups.map((group) => ({ group, increments: emptySeriesValues(), matchedRecords: 0 }));

    for (const record of records) {
      if (config.excludeFlaggedTrades === true && String(record?.condition_flag ?? '').trim()) continue;
      const strike = toNumber(record?.strike);
      if (strike !== null && !allowedStrikes.has(strike)) continue;
      const key = scope !== 'all' && record && isZeroDte(record) ? '0dte' : 'all';
      if (scope === '0dte' && key !== '0dte') continue;
      trades += 1;
      const bucket = recordBucket(record);
      const size = toNumber(record?.size_contracts);
      if (strike === null || !bucket || size === null || size <= 0) {
        rejected += 1;
        continue;
      }
      for (const entry of snapshotGroups) {
        if (entry.group.key !== key) continue;
        entry.increments[bucket] += size;
        entry.matchedRecords += 1;
      }
    }

    labels.push(labelForTime(time));
    const context = {
      timestamp: time,
      timeMs: timeMs(time),
      px,
      strikeWindow,
      atmSource,
      allowedStrikes: Array.from(allowedStrikes),
      records: records.length
    };
    for (const { group, increments, matchedRecords } of snapshotGroups) {
      for (const series of SERIES) group.totals[series.key] += increments[series.key];
      group.meta.push({
        ...context, matchedRecords, increments,
        totals: { ...group.totals },
        balances: balancesFromTotals(group.totals)
      });
    }
  }

  return { labels, groups, strikeWindow, trades, rejected };
}

function applyFlowDisplayMode(meta, config = {}) {
  const displayMode = normalizeFlowDisplayMode(config.flowDisplayMode);
  const windowMinutes = FLOW_DISPLAY_WINDOW_MINUTES[displayMode] || null;
  if (displayMode === FLOW_DISPLAY_MODES.LINEAR) {
    return meta.map((point) => ({
      ...point,
      displayMode,
      flowWindowMinutes: null,
      displayTotals: { ...point.increments },
      displayBalances: balancesFromTotals(point.increments)
    }));
  }
  if (!windowMinutes) {
    return meta.map((point) => ({
      ...point,
      displayMode,
      flowWindowMinutes: null,
      displayTotals: { ...point.totals },
      displayBalances: { ...point.balances }
    }));
  }

  const chronological = meta.every(({ timeMs }, i) =>
    Number.isFinite(timeMs) && (!i || meta[i - 1].timeMs <= timeMs));
  let first = 0;
  return meta.map((point, idx) => {
    if (chronological) {
      const cutoff = point.timeMs - windowMinutes * 60_000;
      while (meta[first].timeMs < cutoff) first++;
    }
    const displayTotals = windowTotals(meta, idx, windowMinutes, first);
    return {
      ...point,
      displayMode,
      flowWindowMinutes: windowMinutes,
      displayTotals,
      displayBalances: balancesFromTotals(displayTotals)
    };
  });
}

export function buildOptionFlowTickSeries(history, config = {}) {
  const scope = config.flowDeltaScope === '0dte' || config.flowDeltaScope === 'compare' ? config.flowDeltaScope : 'all';
  const compare = scope === 'compare';
  const { labels, groups, strikeWindow, trades, rejected } = calculateFlowPoints(history, config, scope);
  const displayed = groups.map(({ key, meta }) => ({ key, meta: applyFlowDisplayMode(meta, config) }));

  return {
    labels,
    datasets: displayed.flatMap(({ key, meta }) => SERIES.map((series) => {
      const overlay = compare && key === 'all';
      return {
        seriesKey: compare ? `${key}-${series.key}` : series.key,
        ...(compare ? { bucketKey: series.key } : {}),
        label: compare ? `${overlay ? 'All' : '0DTE'} · ${series.label}` : series.label,
        data: meta.map((point) => point.displayTotals[series.key]),
        borderColor: overlay ? `${series.color}99` : series.color,
        ...(overlay ? { borderDash: [4, 4], drawOrder: -1 } : {}),
        pointMeta: meta
      };
    })),
    summary: {
      strikeWindow,
      trades,
      rejected,
      flowDisplayMode: normalizeFlowDisplayMode(config.flowDisplayMode),
      flowWindowMinutes: FLOW_DISPLAY_WINDOW_MINUTES[normalizeFlowDisplayMode(config.flowDisplayMode)] || null,
      totals: displayed[0].meta.at(-1)?.displayTotals || emptySeriesValues()
    }
  };
}

export function buildOptionFlowBalancedTickSeries(history, config = {}) {
  const { labels, groups, strikeWindow } = calculateFlowPoints(history, config);
  const meta = applyFlowDisplayMode(groups[0].meta, config);
  const values = Object.fromEntries(BALANCED_SERIES.map((series) => [series.key, []]));

  for (const point of meta) {
    for (const series of BALANCED_SERIES) values[series.key].push(point.displayBalances[series.key]);
  }

  return {
    labels,
    datasets: BALANCED_SERIES.map((series) => ({
      seriesKey: series.key,
      label: series.label,
      data: values[series.key],
      borderColor: series.color,
      pointMeta: meta
    })),
    summary: {
      strikeWindow,
      flowDisplayMode: normalizeFlowDisplayMode(config.flowDisplayMode),
      flowWindowMinutes: FLOW_DISPLAY_WINDOW_MINUTES[normalizeFlowDisplayMode(config.flowDisplayMode)] || null,
      balances: meta.at(-1)?.displayBalances || Object.fromEntries(BALANCED_SERIES.map((series) => [series.key, 0]))
    }
  };
}

export { SERIES as OPTION_FLOW_TICK_SERIES };
export { BALANCED_SERIES as OPTION_FLOW_BALANCED_TICK_SERIES };
export { FLOW_DISPLAY_MODES as OPTION_FLOW_DISPLAY_MODES };
