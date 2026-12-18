import { calculateFlowSeries } from '../../shared/flow-series-calculations.mjs';
import { FLOW_DELTA_CUSTOM_RANGE, normalizeFlowDeltaStrikeFilter, parseFlowDeltaRange } from '../../shared/flow-delta-series.mjs';
import { formatSkippedTrades } from './option-flow-chart.js';

const tooltipDollars = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', notation: 'compact', minimumFractionDigits: 0, maximumFractionDigits: 1
});
const compactDollars = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 2
});
const easternTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', second: '2-digit'
});
const easternDate = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
});
const compressedScaleThresholdUsd = 1_000_000;

const totalSeries = { field: 'value', label: 'Cumulative signed delta (USD)', seriesKey: 'signedDeltaUsd' };
const splitSeries = [
  { field: 'put', label: 'Put delta (USD)', seriesKey: 'putDeltaUsd', borderColor: '#3b82f6' },
  { field: 'call', label: 'Call delta (USD)', seriesKey: 'callDeltaUsd', borderColor: '#f97316' }
];
const sliceColors = {
  otm: { value: '#38bdf8', put: '#38bdf8', call: '#fde047' },
  atm: { value: '#f59e0b', put: '#3b82f6', call: '#ffaf33' },
  itm: { value: '#a78bfa', put: '#a78bfa', call: '#f97316' }
};

const minuteOf = (ms) => Math.floor(ms / 60_000);

function alignPoints(points, timeline) {
  const updates = new Map(points.map((point) => [minuteOf(point.ms), point]));
  let latest = null;
  return timeline.map(({ ms, date }) => {
    if (date && latest?.date !== date) latest = null;
    latest = updates.get(minuteOf(ms)) ?? latest;
    return latest;
  });
}

function formatTooltipDollars(value) {
  const rounded = Math.abs(value) < 1_000 ? Math.sign(value) * Math.round(Math.abs(value)) || 0 : value;
  return tooltipDollars.format(rounded);
}

function describeTotal(last, split, format = compactDollars.format) {
  if (!split) return last?.value == null ? 'No usable trades' : format(last.value);
  if (last?.put == null) return 'No classified trades';
  return `Put ${format(last.put)} · Call ${format(last.call)}`;
}

function describeStrikeFilter(config) {
  const filter = normalizeFlowDeltaStrikeFilter(config?.flowDeltaStrikeFilter);
  if (filter === 'all') return 'All strikes';
  if (filter !== 'custom') return filter.toUpperCase();
  const { min, max } = parseFlowDeltaRange(config?.flowDeltaCustomRange) ?? parseFlowDeltaRange(FLOW_DELTA_CUSTOM_RANGE);
  return `|Δ| ${min}–${max}`;
}

function mergeSliceTimeline(slices, split) {
  const minutes = new Map();
  for (const { points } of slices) {
    for (const point of points) {
      if (split && point.put == null) continue;
      const minute = minuteOf(point.ms);
      if (!minutes.has(minute) || minutes.get(minute).ms < point.ms) minutes.set(minute, point);
    }
  }
  return [...minutes.values()].sort((a, b) => a.ms - b.ms);
}

function sliceSummary({ slice, points, zeroDte }, latestDate, split, compare) {
  const total = (series) => {
    const last = series.at(-1);
    return last && last.date === latestDate ? describeTotal(last, split, formatTooltipDollars) : '—';
  };
  const name = slice.toUpperCase();
  return compare ? `${name}: 0DTE ${total(zeroDte)} · All ${total(points)}` : `${name}: ${total(points)}`;
}

export const flowDeltaWidget = {
  type: 'flow-delta',
  providerKey: 'tape-contract',
  mode: 'timeseries-custom',
  chartRuntime: 'uplot',
  defaultTitle: 'Flow. Delta',
  color: '#38bdf8',
  gridSpan: 3,
  requiresHistory: true,
  optionFlow: true,
  flowDelta: true,
  showZeroLine: true,
  hoverTooltip: 'nearest-line',
  defaultConfig: {
    flowDeltaScope: 'all', flowDeltaView: 'total', flowDeltaRthOnly: true,
    flowDeltaStrikeFilter: 'all', flowDeltaCustomRange: FLOW_DELTA_CUSTOM_RANGE, flowDeltaScale: 'compressed'
  },
  controls: { flowDeltaScope: true, flowDeltaView: true, flowDeltaRthOnly: true, flowDeltaStrikeFilter: true },
  buildTimeSeries(history, widget) {
    return flowDeltaWidget.formatFlowSeries(calculateFlowSeries('flow-delta', history, widget?.config ?? {}), widget);
  },
  formatFlowSeries({ points = [], trades, rejected, unclassified, zeroDte, missingOptionDelta, slices }, widget) {
    const scope = widget?.config?.flowDeltaScope;
    const split = widget?.config?.flowDeltaView === 'split';
    const compare = scope === 'compare';
    const filterName = slices ? '' : describeStrikeFilter(widget?.config);
    const visiblePoints = slices ? mergeSliceTimeline(slices, split)
      : split ? points.filter((point) => point.put != null) : points;
    const showDate = visiblePoints[0]?.date !== visiblePoints.at(-1)?.date;
    const allSummary = describeTotal(points.at(-1), split);
    const noDelta = missingOptionDelta > 0 && missingOptionDelta === trades - rejected;
    const hasPoints = slices ? slices.some(({ points }) => points.length) : points.length > 0;
    let totals;
    if (missingOptionDelta !== undefined && !hasPoints && trades > rejected) {
      totals = [noDelta ? 'No data for this slice: option delta unavailable' : 'No trades match this delta slice'];
    } else if (slices) {
      const latestDate = visiblePoints.at(-1)?.date;
      totals = slices.map((slice) => sliceSummary(slice, latestDate, split, compare));
    } else if (compare) {
      const lastZeroDte = zeroDte.at(-1)?.date === points.at(-1)?.date ? zeroDte.at(-1) : null;
      totals = [`0DTE ${describeTotal(lastZeroDte, split)}`, `All ${allSummary}`];
    } else {
      totals = [allSummary];
    }
    const details = [
      formatSkippedTrades(rejected, trades),
      missingOptionDelta ? `Missing option delta: ${missingOptionDelta.toLocaleString('en-US')} skipped` : '',
      split && unclassified ? `Unclassified trades ${unclassified}` : ''
    ].filter(Boolean).join(' · ');
    const labels = visiblePoints.map(({ ms }) => new Date(ms).toISOString());
    const series = split ? splitSeries : [totalSeries];
    const lines = (slices ?? [{ points, zeroDte }]).flatMap(({ slice, points, zeroDte }) => {
      const values = slices ? alignPoints(points, visiblePoints) : visiblePoints;
      return compare ? [
        { slice, prefix: '0DTE', values: alignPoints(zeroDte, visiblePoints) },
        { slice, prefix: 'All', values, overlay: true }
      ] : [{ slice, values }];
    });
    const summary = [...totals, details].filter(Boolean);
    return {
      labels,
      title: summary.join(' · '),
      chartOptions: {
        flowDeltaSummary: slices ? '' : summary.join('\n'),
        flowDeltaLegendSummary: slices ? summary.join('\n') : '',
        compactLegend: Boolean(slices),
        flowDeltaAsinh: slices && widget?.config?.flowDeltaScale !== 'linear' ? compressedScaleThresholdUsd : 0
      },
      datasets: lines.flatMap(({ slice, prefix, values, overlay }) => series.map(({ field, label, seriesKey, borderColor }) => {
        const sliceName = slice?.toUpperCase();
        const metric = slice && !split ? 'Delta (USD)' : label;
        const name = [sliceName, prefix, metric].filter(Boolean).join(' ');
        const expiration = prefix ?? (scope === '0dte' ? '0DTE' : '');
        const tooltipName = [sliceName ?? filterName, expiration, metric].filter(Boolean).join(' ');
        const color = sliceColors[slice]?.[field] ?? borderColor;
        const data = values.map((point) => point?.[field] ?? null);
        const pointMeta = labels.map((timestamp, index) => ({ timestamp, value: data[index] }));
        return {
          label: name,
          seriesKey: [slice, prefix, seriesKey].filter(Boolean).join('-'),
          borderColor: overlay ? `${color ?? flowDeltaWidget.color}99` : color,
          ...(overlay ? { borderDash: [4, 4], drawOrder: -1 } : {}),
          data,
          pointMeta,
          tooltipFormatter({ dataIndex }) {
            const point = pointMeta[dataIndex];
            if (point?.value == null) return [];
            const ms = Date.parse(point.timestamp);
            const date = showDate ? `${easternDate.format(ms)} ` : '';
            return [`${date}${easternTime.format(ms)} ET`, `${tooltipName}: ${formatTooltipDollars(point.value)}`];
          }
        };
      }))
    };
  }
};
