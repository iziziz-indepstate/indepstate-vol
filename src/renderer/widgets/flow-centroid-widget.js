import { calculateFlowSeries } from '../../shared/flow-series-calculations.mjs';
import { normalizeDisplayPointLimit } from './option-flow-chart.js';

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
});
const price = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const quantity = new Intl.NumberFormat('en-US');
const catalog = [
  { field: 'call', label: 'Call centroid', color: '#2dd4bf' },
  { field: 'put', label: 'Put centroid', color: '#fb7185' },
  { field: 'callProjection', label: 'Call projection', color: '#2dd4bf', projected: true },
  { field: 'putProjection', label: 'Put projection', color: '#fb7185', projected: true }
];

export const flowCentroidWidget = {
  type: 'flow-centroids',
  providerKey: 'tape-contract',
  mode: 'timeseries-custom',
  chartRuntime: 'uplot',
  fitPlotToCard: true,
  pointSpacingPx: 8,
  defaultTitle: 'Flow. Strike Centroids',
  color: '#2dd4bf',
  gridSpan: 3,
  requiresHistory: true,
  optionFlow: true,
  flowEasternTime: true,
  hoverTooltip: true,
  defaultConfig: { flowDeltaRthOnly: false, displayPointLimit: 100, flowCentroidProjection: 'linear' },
  controls: { flowDeltaRthOnly: true, displayPointLimit: true, flowCentroidProjection: true },
  buildTimeSeries(history, widget) {
    return flowCentroidWidget.formatFlowSeries(calculateFlowSeries('flow-centroids', history, widget?.config), widget);
  },
  formatFlowSeries({ points: fullPoints, lastSessionClose }, widget) {
    const limit = normalizeDisplayPointLimit(widget?.config?.displayPointLimit ?? flowCentroidWidget.defaultConfig.displayPointLimit);
    let points = fullPoints;
    if (limit !== null) {
      const observedEnd = fullPoints.findLastIndex((point) => point.candle || point.call != null || point.put != null) + 1;
      const hasFutureProjection = observedEnd < fullPoints.length;
      // When observations fill the window, leave one slot for the dashed extension.
      const observationLimit = hasFutureProjection && limit > 1 ? limit - 1 : limit;
      const start = Math.max(0, observedEnd - observationLimit);
      points = fullPoints.slice(start, start + limit);
    }
    const labels = points.map(({ ms }) => ms === null ? '' : new Date(ms).toISOString());
    const tooltipFormatter = ({ dataIndex }) => {
      const point = points[dataIndex];
      if (point?.ms == null) return [];
      const info = [];
      if (point.candle) {
        const { open, high, low, close } = point.candle;
        info.push(`SPX · O ${price.format(open)} · H ${price.format(high)} · L ${price.format(low)} · C ${price.format(close)}`);
      }
      for (const { field, label, projected } of catalog) {
        const value = point[field];
        if (value == null) continue;
        const volume = projected ? '' : ` · ${quantity.format(point[`${field}Volume`])} contracts`;
        info.push(`${label} ${price.format(value)}${volume}`);
      }
      return info.length ? [`${clock.format(point.ms)} ET`, ...info] : [];
    };
    const close = fullPoints.findLast(({ ms }) => ms === lastSessionClose);
    const projectedClose = catalog.filter(({ field, projected }) => projected && close?.[field] != null)
      .map(({ field, label }) => `${label} ${price.format(close[field])}`);
    const rthOnly = widget?.config?.flowDeltaRthOnly === true;
    const summary = points.length
      ? ['SPX OHLC from tape · 5m · 0DTE centroids', ...projectedClose].join(' · ')
      : rthOnly ? 'No usable SPX trades in regular hours · Turn off RTH Only to include extended hours'
        : 'No usable timestamped SPX trades in the source range';
    return {
      labels,
      chartOptions: { summary },
      datasets: [{
        label: 'SPX candles',
        borderColor: '#7d9bb4',
        data: points.map((point) => point.candle?.close ?? null),
        candles: points.map((point) => point.candle ?? null),
        drawOrder: -1,
        tooltipFormatter
      }, ...catalog.map(({ field, label, color, projected }) => ({
        label,
        data: points.map((point) => point[field] ?? null),
        borderColor: color,
        borderWidth: projected ? 1 : 2,
        borderDash: projected ? [5, 4] : [],
        drawOrder: projected ? 0 : 1,
        tooltipFormatter
      }))]
    };
  }
};
