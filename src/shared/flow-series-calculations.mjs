import { buildFlowDeltaSeries } from './flow-delta-series.mjs';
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
    const options = { rthOnly: config.flowDeltaRthOnly !== false };
    const scope = config.flowDeltaScope;
    return {
      ...buildFlowDeltaSeries(history, scope, options),
      zeroDte: scope === 'compare' ? buildFlowDeltaSeries(history, '0dte', options).points : []
    };
  }
  if (type === 'option-flow-tick') return buildOptionFlowTickSeries(history, config);
  if (type === 'option-flow-balanced-tick') return buildOptionFlowBalancedTickSeries(history, config);
  throw new Error(`Unsupported Flow chart: ${type}`);
}
