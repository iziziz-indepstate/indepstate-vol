import { buildFlowDeltaSeries } from '../../shared/flow-delta-series.mjs';
import { formatSkippedTrades } from './option-flow-chart.js';

const dollars = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 2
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

const totalSeries = { field: 'value', label: 'Cumulative signed delta (USD)', seriesKey: 'signedDeltaUsd' };
const splitSeries = [
  { field: 'put', label: 'Put delta (USD)', seriesKey: 'putDeltaUsd', borderColor: '#3b82f6' },
  { field: 'call', label: 'Call delta (USD)', seriesKey: 'callDeltaUsd', borderColor: '#f97316' }
];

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

function describeTotal(last, split) {
  if (!split) return last?.value == null ? 'No usable trades' : compactDollars.format(last.value);
  if (last?.put == null) return 'No classified trades';
  return `Put ${compactDollars.format(last.put)} · Call ${compactDollars.format(last.call)}`;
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
  defaultConfig: { flowDeltaScope: 'all', flowDeltaView: 'total', flowDeltaRthOnly: true },
  controls: { flowDeltaScope: true, flowDeltaView: true, flowDeltaRthOnly: true },
  buildTimeSeries(history, widget) {
    const scope = widget?.config?.flowDeltaScope;
    const split = widget?.config?.flowDeltaView === 'split';
    const compare = scope === 'compare';
    const options = { rthOnly: widget?.config?.flowDeltaRthOnly !== false };
    const { points, trades, rejected, unclassified } = buildFlowDeltaSeries(history, scope, options);
    const visiblePoints = split ? points.filter((point) => point.put != null) : points;
    const showDate = visiblePoints[0]?.date !== visiblePoints.at(-1)?.date;
    const zeroDte = compare ? buildFlowDeltaSeries(history, '0dte', options).points : [];
    const allSummary = describeTotal(points.at(-1), split);
    const totals = compare
      ? [`0DTE ${describeTotal(zeroDte.at(-1)?.date === points.at(-1)?.date ? zeroDte.at(-1) : null, split)}`, `All ${allSummary}`]
      : [allSummary];
    const details = [
      formatSkippedTrades(rejected, trades),
      split && unclassified ? `Unclassified trades ${unclassified}` : ''
    ].filter(Boolean).join(' · ');
    const labels = visiblePoints.map(({ ms }) => new Date(ms).toISOString());
    const series = split ? splitSeries : [totalSeries];
    const lines = compare ? [
      { prefix: '0DTE', values: alignPoints(zeroDte, visiblePoints) },
      { prefix: 'All', values: visiblePoints, overlay: true }
    ] : [{ values: visiblePoints }];
    return {
      labels,
      title: [...totals, details].filter(Boolean).join(' · '),
      chartOptions: { flowDeltaSummary: [...totals, details].filter(Boolean).join('\n') },
      datasets: lines.flatMap(({ prefix, values, overlay }) => series.map(({ field, label, seriesKey, borderColor }) => {
        const name = prefix ? `${prefix} ${label}` : label;
        const data = values.map((point) => point?.[field] ?? null);
        const pointMeta = labels.map((timestamp, index) => ({ timestamp, value: data[index] }));
        return {
          label: name,
          seriesKey: prefix ? `${prefix}-${seriesKey}` : seriesKey,
          borderColor: overlay ? `${borderColor ?? flowDeltaWidget.color}99` : borderColor,
          ...(overlay ? { borderDash: [4, 4], drawOrder: -1 } : {}),
          data,
          pointMeta,
          tooltipFormatter({ dataIndex }) {
            const point = pointMeta[dataIndex];
            if (point?.value == null) return [];
            const ms = Date.parse(point.timestamp);
            const date = showDate ? `${easternDate.format(ms)} ` : '';
            return [`${date}${easternTime.format(ms)} ET`, `${name}: ${dollars.format(point.value)}`];
          }
        };
      }))
    };
  }
};
