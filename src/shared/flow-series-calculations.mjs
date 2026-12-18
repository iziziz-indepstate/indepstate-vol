import { buildFlowDeltaSeries, FLOW_DELTA_SLICES } from './flow-delta-series.mjs';
import { buildFlowCentroidSeries } from './flow-centroid-series.mjs';
import { buildOptionFlowBalancedTickSeries, buildOptionFlowTickSeries } from './option-flow-tick-calculations.mjs';

export function calculateFlowSeries(type, history, config) {
  if (type === 'flow-centroids') {
    return buildFlowCentroidSeries(history, {
      rthOnly: config?.flowDeltaRthOnly === true,
      projection: config?.flowCentroidProjection
    });
  }
  if (type === 'flow-delta') {
    const scope = config.flowDeltaScope;
    const build = (strikeFilter) => {
      const options = {
        rthOnly: config.flowDeltaRthOnly !== false, strikeFilter, customRange: config.flowDeltaCustomRange
      };
      return {
        ...buildFlowDeltaSeries(history, scope, options),
        zeroDte: scope === 'compare' ? buildFlowDeltaSeries(history, '0dte', options).points : []
      };
    };
    if (config.flowDeltaStrikeFilter !== 'slices') return build(config.flowDeltaStrikeFilter);
    const slices = FLOW_DELTA_SLICES.map((slice) => ({ slice, ...build(slice) }));
    // Eligibility and missing delta are checked before the slice boundaries.
    const { trades, rejected, missingOptionDelta } = slices[0];
    return { slices, trades, rejected, missingOptionDelta,
      unclassified: slices.reduce((sum, slice) => sum + slice.unclassified, 0) };
  }
  if (type === 'option-flow-tick') return buildOptionFlowTickSeries(history, config);
  if (type === 'option-flow-balanced-tick') return buildOptionFlowBalancedTickSeries(history, config);
  throw new Error(`Unsupported Flow chart: ${type}`);
}
