import { parseOptionFlowStrikeWindow } from '../../shared/option-flow-strike-window.mjs';
import { normalizeGammaParam } from '../../shared/gamma-flow-calculations.mjs';
import { normalizeFlowCentroidProjection } from '../../shared/flow-centroid-series.mjs';
import {
  FLOW_DELTA_CUSTOM_RANGE, normalizeFlowDeltaStrikeFilter, parseFlowDeltaRange
} from '../../shared/flow-delta-series.mjs';
import {
  FLOW_TAPE_DOTS, normalizeFlowTapeDecayMinutes, normalizeFlowTapeDisplay, normalizeFlowTapeLookbackMinContracts, normalizeFlowTapeMinutes
} from '../../shared/flow-tape-history.mjs';

export { collectExpiryPlaceholderKeys } from '../../shared/expiry-placeholders.mjs';

export const WIDGET_PARAM_NAMES = Object.freeze({
  BASE_STRIKE: 'baseStrike',
  EXPIRY_START: 'expiryStart',
  EXPIRY_END: 'expiryEnd',
  STRIKE_RANGE: 'strikeRange',
  TAIL_STEPS: 'tailSteps',
  OPTION_TYPE: 'optionType',
  TARGET_DELTA: 'targetDelta',
  STRIKE_WINDOW: 'strikeWindow',
  FLOW_DISPLAY_MODE: 'flowDisplayMode',
  FLOW_DELTA_SCOPE: 'flowDeltaScope',
  FLOW_DELTA_VIEW: 'flowDeltaView',
  FLOW_DELTA_RTH_ONLY: 'flowDeltaRthOnly',
  FLOW_DELTA_STRIKE_FILTER: 'flowDeltaStrikeFilter',
  FLOW_DELTA_CUSTOM_RANGE: 'flowDeltaCustomRange',
  FLOW_DELTA_SCALE: 'flowDeltaScale',
  FLOW_CENTROID_PROJECTION: 'flowCentroidProjection',
  FLOW_TAPE_DISPLAY: 'flowTapeDisplay',
  FLOW_TAPE_DECAY_MINUTES: 'flowTapeDecayMinutes',
  FLOW_TAPE_LOOKBACK_ENABLED: 'flowTapeLookbackEnabled',
  FLOW_TAPE_LOOKBACK_MIN_CONTRACTS: 'flowTapeLookbackMinContracts',
  FLOW_TAPE_ZERO_DTE: 'flowTapeZeroDte',
  FLOW_TAPE_MIN_STRIKE: 'flowTapeMinStrike',
  FLOW_TAPE_MAX_STRIKE: 'flowTapeMaxStrike',
  FLOW_TAPE_IGNORE_RANGE: 'flowTapeIgnoreRange',
  SHOW_UNDERLYING: 'showUnderlying',
  EXCLUDE_FLAGGED_TRADES: 'excludeFlaggedTrades',
  DISPLAY_POINT_OFFSET: 'displayPointOffset',
  DISPLAY_POINT_LIMIT: 'displayPointLimit',
  EXPIRATION: 'expiration',
  TIME_RANGE: 'range',
  MIRROR_X: 'mirrorX'
});

const FLOW_DISPLAY_MODES = new Set(['cumulative', 'linear', 'ma-1m', 'ma-3m', 'ma-5m', 'ma-15m']);
const flowTapeDotDefaults = new Map(FLOW_TAPE_DOTS.map(({ param, minutes }) => [param, minutes]));

export function isFlowTapeLookbackParam(paramName) {
  return flowTapeDotDefaults.has(paramName) || paramName === WIDGET_PARAM_NAMES.FLOW_TAPE_LOOKBACK_MIN_CONTRACTS;
}

export const WIDGET_PARAM_DATASET = Object.freeze({
  WIDGET_ID: 'widgetParamWidgetId',
  PARAM_NAME: 'widgetParamName'
});

export function normalizeWidgetParamValue(paramName, rawValue, currentValue, options = {}) {
  if (paramName.startsWith('gamma')) return normalizeGammaParam(paramName, rawValue, currentValue);
  const str = String(rawValue ?? '').trim();
  if (flowTapeDotDefaults.has(paramName)) {
    const fallback = normalizeFlowTapeMinutes(currentValue, flowTapeDotDefaults.get(paramName));
    return normalizeFlowTapeMinutes(str, fallback);
  }

  switch (paramName) {
    case WIDGET_PARAM_NAMES.BASE_STRIKE: {
      if (options.strikeInputType === 'text') return str || currentValue;
      const numeric = Number(str);
      return Number.isFinite(numeric) ? numeric : currentValue;
    }

    case WIDGET_PARAM_NAMES.TAIL_STEPS: {
      const numeric = Number(str);
      return Number.isFinite(numeric) ? Math.max(1, Math.floor(numeric)) : (currentValue || 3);
    }

    case WIDGET_PARAM_NAMES.TARGET_DELTA: {
      const numeric = Math.abs(Number(str));
      return Number.isFinite(numeric) ? Math.min(options.targetDeltaMax ?? 0.99, Math.max(0.01, numeric)) : (currentValue || 0.25);
    }

    case WIDGET_PARAM_NAMES.STRIKE_WINDOW: {
      return parseOptionFlowStrikeWindow(str) ?? (currentValue ?? 3);
    }

    case WIDGET_PARAM_NAMES.DISPLAY_POINT_OFFSET:
    case WIDGET_PARAM_NAMES.DISPLAY_POINT_LIMIT: {
      if (str === '') return '';
      const numeric = Math.abs(Number(str));
      return Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : (currentValue ?? '');
    }

    case WIDGET_PARAM_NAMES.OPTION_TYPE:
      return str === 'call' ? 'call' : 'put';

    case WIDGET_PARAM_NAMES.TIME_RANGE:
      return ['1D', '1W', '1M', '6M'].includes(str) ? str : (currentValue || '1M');

    case WIDGET_PARAM_NAMES.FLOW_DISPLAY_MODE:
      return FLOW_DISPLAY_MODES.has(str) ? str : (currentValue || 'cumulative');
    case WIDGET_PARAM_NAMES.FLOW_DELTA_SCOPE:
      return str === '0dte' || str === 'compare' ? str : 'all';
    case WIDGET_PARAM_NAMES.FLOW_DELTA_VIEW:
      return str === 'split' ? 'split' : 'total';
    case WIDGET_PARAM_NAMES.FLOW_DELTA_RTH_ONLY:
      return rawValue !== false && rawValue !== 'false';
    case WIDGET_PARAM_NAMES.FLOW_DELTA_STRIKE_FILTER:
      return normalizeFlowDeltaStrikeFilter(str);
    case WIDGET_PARAM_NAMES.FLOW_DELTA_SCALE:
      return str === 'linear' ? 'linear' : 'compressed';
    case WIDGET_PARAM_NAMES.FLOW_DELTA_CUSTOM_RANGE: {
      const { min, max } = parseFlowDeltaRange(str) ?? parseFlowDeltaRange(currentValue)
        ?? parseFlowDeltaRange(FLOW_DELTA_CUSTOM_RANGE);
      return `${min}-${max}`;
    }
    case WIDGET_PARAM_NAMES.FLOW_CENTROID_PROJECTION:
      return normalizeFlowCentroidProjection(str);
    case WIDGET_PARAM_NAMES.FLOW_TAPE_DISPLAY:
      return normalizeFlowTapeDisplay(str);
    case WIDGET_PARAM_NAMES.FLOW_TAPE_DECAY_MINUTES:
      return normalizeFlowTapeDecayMinutes(str, normalizeFlowTapeDecayMinutes(currentValue));
    case WIDGET_PARAM_NAMES.FLOW_TAPE_LOOKBACK_MIN_CONTRACTS:
      return normalizeFlowTapeLookbackMinContracts(str, normalizeFlowTapeLookbackMinContracts(currentValue));

    case WIDGET_PARAM_NAMES.SHOW_UNDERLYING:
    case WIDGET_PARAM_NAMES.EXCLUDE_FLAGGED_TRADES:
    case WIDGET_PARAM_NAMES.FLOW_TAPE_ZERO_DTE:
    case WIDGET_PARAM_NAMES.FLOW_TAPE_LOOKBACK_ENABLED:
    case WIDGET_PARAM_NAMES.FLOW_TAPE_IGNORE_RANGE:
      return rawValue === true || rawValue === 'true';

    case WIDGET_PARAM_NAMES.FLOW_TAPE_MIN_STRIKE:
    case WIDGET_PARAM_NAMES.FLOW_TAPE_MAX_STRIKE: {
      const strike = Number(str);
      return Number.isFinite(strike) && strike > 0 ? strike : '';
    }

    case WIDGET_PARAM_NAMES.MIRROR_X:
      return Boolean(rawValue);

    case WIDGET_PARAM_NAMES.EXPIRY_START:
    case WIDGET_PARAM_NAMES.EXPIRY_END:
    case WIDGET_PARAM_NAMES.EXPIRATION:
    case WIDGET_PARAM_NAMES.STRIKE_RANGE:
      return str;

    default:
      return str;
  }
}

export function shouldRefreshOnWidgetParamChange(paramName) {
  if (paramName.startsWith('gamma')) return true;
  return paramName === WIDGET_PARAM_NAMES.BASE_STRIKE
    || paramName === WIDGET_PARAM_NAMES.STRIKE_RANGE
    || paramName === WIDGET_PARAM_NAMES.TAIL_STEPS
    || paramName === WIDGET_PARAM_NAMES.OPTION_TYPE
    || paramName === WIDGET_PARAM_NAMES.TARGET_DELTA
    || paramName === WIDGET_PARAM_NAMES.STRIKE_WINDOW
    || paramName === WIDGET_PARAM_NAMES.SHOW_UNDERLYING
    || paramName === WIDGET_PARAM_NAMES.EXCLUDE_FLAGGED_TRADES
    || paramName === WIDGET_PARAM_NAMES.FLOW_DISPLAY_MODE
    || paramName === WIDGET_PARAM_NAMES.FLOW_DELTA_SCOPE
    || paramName === WIDGET_PARAM_NAMES.FLOW_DELTA_VIEW
    || paramName === WIDGET_PARAM_NAMES.FLOW_DELTA_RTH_ONLY
    || paramName === WIDGET_PARAM_NAMES.FLOW_DELTA_STRIKE_FILTER
    || paramName === WIDGET_PARAM_NAMES.FLOW_DELTA_CUSTOM_RANGE
    || paramName === WIDGET_PARAM_NAMES.FLOW_DELTA_SCALE
    || paramName === WIDGET_PARAM_NAMES.FLOW_CENTROID_PROJECTION
    || paramName === WIDGET_PARAM_NAMES.FLOW_TAPE_DISPLAY
    || paramName === WIDGET_PARAM_NAMES.FLOW_TAPE_DECAY_MINUTES
    || paramName === WIDGET_PARAM_NAMES.FLOW_TAPE_LOOKBACK_ENABLED
    || paramName === WIDGET_PARAM_NAMES.FLOW_TAPE_ZERO_DTE
    || paramName === WIDGET_PARAM_NAMES.FLOW_TAPE_MIN_STRIKE
    || paramName === WIDGET_PARAM_NAMES.FLOW_TAPE_MAX_STRIKE
    || paramName === WIDGET_PARAM_NAMES.FLOW_TAPE_IGNORE_RANGE
    || isFlowTapeLookbackParam(paramName)
    || paramName === WIDGET_PARAM_NAMES.DISPLAY_POINT_OFFSET
    || paramName === WIDGET_PARAM_NAMES.DISPLAY_POINT_LIMIT
    || paramName === WIDGET_PARAM_NAMES.EXPIRATION
    || paramName === WIDGET_PARAM_NAMES.TIME_RANGE
    || paramName === WIDGET_PARAM_NAMES.MIRROR_X;
}

