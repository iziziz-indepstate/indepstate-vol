import { WIDGET_PARAM_NAMES, normalizeWidgetParamValue } from './widget-params.js';
import { parseOptionFlowStrikeWindow } from '../../shared/option-flow-strike-window.mjs';
import { normalizeFlowCentroidProjection } from '../../shared/flow-centroid-series.mjs';
import {
  FLOW_TAPE_DOTS, FLOW_TAPE_MAX_LOOKBACK_MINUTES, flowTapeLookbackMinutes, normalizeFlowTapeDecayMinutes,
  normalizeFlowTapeDisplay, normalizeFlowTapeLookbackMinContracts
} from '../../shared/flow-tape-history.mjs';
import { createWidgetExtensionControlsHtml } from '../widget-extensions.js';
import { gammaFlowControls } from './gamma-flow-controls.js';
import { flowAxisCalendar, flowTimeSplits, localFlowTime } from './option-flow-chart.js';
import { drawCandles, rangeWithCandles } from './ohlc-plot.mjs';

let chartJsLoadPromise = null;
let uPlotLoadPromise = null;
const POINT_CLICK_EVENT = 'chart.pointClick';
const lineHoverRadius = 8;
const flowDeltaAxisSize = 60;
const fixedPlotYAxisWidth = 46;
const fixedPlotRightPadding = 52;
const flowDeltaAxisFormat = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1
});
const flowDeltaAxisTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit'
});

function flowDeltaCompressedSplits(plot, _axis, min, max) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  const threshold = plot.scales.y.asinh;
  const magnitude = Math.max(-min, max);
  const firstDecade = 10 ** Math.floor(Math.log10(Math.max(0.1, Math.min(magnitude, threshold) / 100)));
  const zeroPos = plot.valToPos(0, 'y');
  const ticks = [0];
  for (const sign of [-1, 1]) {
    const edge = sign < 0 ? -min : max;
    let lastPos = zeroPos;
    for (let decade = firstDecade; decade <= edge; decade *= 10) {
      for (const unit of [1, 2, 5]) {
        const tick = decade * unit;
        if (tick > edge) break;
        const at = plot.valToPos(sign * tick, 'y');
        if (Math.abs(lastPos - at) < 26) continue;
        ticks.push(sign * tick);
        lastPos = at;
      }
    }
  }
  return ticks.sort((a, b) => a - b);
}

export function chartRuntimeForDefinition(definition) {
  return definition?.chartRuntime || 'chartjs';
}

function fitsPlotToCard(definition) {
  return definition?.fitPlotToCard || definition?.controls?.flowDeltaScope;
}

function fixedPointRange(width, spacing) {
  const slots = (width - fixedPlotYAxisWidth - fixedPlotRightPadding) / spacing;
  return { min: -0.5, max: Math.max(1, slots) - 0.5 };
}

export async function ensureChartJsRuntime() {
  if (window.Chart) return window.Chart;
  chartJsLoadPromise ||= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '../../node_modules/chart.js/dist/chart.umd.js';
    script.onload = () => (window.Chart ? resolve(window.Chart) : reject(new Error('Chart.js did not initialize')));
    script.onerror = () => reject(new Error('Unable to load Chart.js runtime'));
    document.head.appendChild(script);
  });
  return chartJsLoadPromise;
}

export async function ensureUPlotRuntime() {
  if (!document.querySelector('link[data-chart-runtime="uplot"]')) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '../../node_modules/uplot/dist/uPlot.min.css';
    link.dataset.chartRuntime = 'uplot';
    document.head.appendChild(link);
  }
  uPlotLoadPromise ||= import('../../../node_modules/uplot/dist/uPlot.esm.js');
  const mod = await uPlotLoadPromise;
  return mod.default || mod.uPlot || mod;
}

function flowTapeLookbackControls(widget) {
  const lookbackMinutes = flowTapeLookbackMinutes(widget.config);
  return `<div class="flow-tape-lookbacks" role="group" aria-label="Lookback">
    <label class="widget-control widget-control-checkbox">
      <input type="checkbox" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.FLOW_TAPE_LOOKBACK_ENABLED}"
        ${widget.config?.flowTapeLookbackEnabled !== false ? 'checked' : ''} />
      <span>Lookback (min)</span>
    </label>
    ${FLOW_TAPE_DOTS.map(({ param, color }, index) => `<label class="widget-control">
      <i class="flow-tape-swatch flow-tape-age-${color}" aria-hidden="true"></i>
      <input type="number" min="0" max="${FLOW_TAPE_MAX_LOOKBACK_MINUTES}" step="1" aria-label="${color} dot lookback in minutes"
        data-widget-param-widget-id="${widget.id}" data-widget-param-name="${param}" value="${lookbackMinutes[index]}" />
    </label>`).join('')}
    <label class="widget-control" title="Minimum absolute NET contracts for a lookback dot; 0 disables the minimum">
      Min contracts
      <input type="number" min="0" step="1" aria-label="Minimum NET contracts for a lookback dot"
        data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.FLOW_TAPE_LOOKBACK_MIN_CONTRACTS}"
        value="${normalizeFlowTapeLookbackMinContracts(widget.config?.flowTapeLookbackMinContracts)}" />
    </label>
  </div>`;
}

function flowDeltaStrikeControls(widget) {
  const { FLOW_DELTA_STRIKE_FILTER, FLOW_DELTA_CUSTOM_RANGE, FLOW_DELTA_SCALE } = WIDGET_PARAM_NAMES;
  const filter = normalizeWidgetParamValue(FLOW_DELTA_STRIKE_FILTER, widget.config?.flowDeltaStrikeFilter);
  const range = normalizeWidgetParamValue(FLOW_DELTA_CUSTOM_RANGE, widget.config?.flowDeltaCustomRange);
  const scale = normalizeWidgetParamValue(FLOW_DELTA_SCALE, widget.config?.flowDeltaScale);
  const options = [
    ['all', 'All strikes'], ['otm', 'OTM'], ['atm', 'ATM'], ['itm', 'ITM'],
    ['slices', 'OTM + ATM + ITM'], ['custom', 'Custom']
  ];
  return `<div class="flow-delta-strike-controls">
    <label class="widget-control" title="Strike delta filter">
      <select aria-label="Strike delta filter" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${FLOW_DELTA_STRIKE_FILTER}">
        ${options.map(([value, name]) => `<option value="${value}" ${value === filter ? 'selected' : ''}>${name}</option>`).join('')}
      </select>
    </label>
    <label class="widget-control flow-delta-custom-range" title="Inclusive absolute delta range from 0 to 1, for example 0.45-0.55">
      <input type="text" aria-label="Custom absolute delta range (min-max)" spellcheck="false"
        data-widget-param-widget-id="${widget.id}" data-widget-param-name="${FLOW_DELTA_CUSTOM_RANGE}" value="${range}" />
    </label>
    <label class="widget-control flow-delta-scale" title="Scale in USD. Compressed makes smaller moves easier to see.">
      <select aria-label="Flow Delta scale" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${FLOW_DELTA_SCALE}">
        <option value="compressed" ${scale === 'compressed' ? 'selected' : ''}>Compressed</option>
        <option value="linear" ${scale === 'linear' ? 'selected' : ''}>Linear</option>
      </select>
    </label>
  </div>`;
}

export function createWidgetCard(widget, definition, options = {}) {
  const card = document.createElement('article');
  card.className = 'widget-card';
  if ([2, 3].includes(definition?.heightUnits)) card.dataset.heightUnits = String(definition.heightUnits);
  if (definition?.gammaFlow) card.classList.add('widget-card-gamma');
  if (fitsPlotToCard(definition)) card.classList.add('widget-card-flow-expiration');
  if (definition?.flowDelta) card.classList.add('widget-card-flow-delta');
  if (definition?.controls?.flowTape) card.classList.add('widget-card-flow-tape');
  if (widget.collapsed) card.classList.add('widget-card-collapsed');
  if (definition?.mode === 'table' && definition?.wide !== false) card.classList.add('widget-card-wide');
  if (Number.isInteger(definition?.gridSpan) && definition.gridSpan > 1) {
    card.dataset.gridSpan = String(definition.gridSpan);
  }
  card.draggable = true;
  card.dataset.widgetCardId = widget.id;

  const controlsConfig = definition?.controls || (definition.mode === 'snapshot-series'
    ? { strike: true, expiryStart: true, expiryEnd: true, strikeInputType: 'number' }
    : {});

  const strikeValueRaw = widget?.config?.baseStrike ?? definition?.defaultConfig?.baseStrike ?? 500;
  const strikeValue = controlsConfig.strikeInputType === 'number'
    ? Number(strikeValueRaw)
    : String(strikeValueRaw ?? '');
  const strikeInputType = controlsConfig.strikeInputType === 'text' ? 'text' : 'number';

  const expiryStartValue = String(widget?.config?.expiryStart ?? widget?.config?.expiry ?? definition?.defaultConfig?.expiryStart ?? '');
  const expiryEndValue = String(widget?.config?.expiryEnd ?? definition?.defaultConfig?.expiryEnd ?? '');
  const tailStepsValue = Number(widget?.config?.tailSteps ?? definition?.defaultConfig?.tailSteps ?? 3);
  const strikeRangeValue = String(widget?.config?.strikeRange ?? definition?.defaultConfig?.strikeRange ?? '');
  const optionTypeValue = String(widget?.config?.optionType ?? definition?.defaultConfig?.optionType ?? 'put');
  const targetDeltaValue = Number(widget?.config?.targetDelta ?? definition?.defaultConfig?.targetDelta ?? 0.25);
  const strikeWindowValue = parseOptionFlowStrikeWindow(widget?.config?.strikeWindow ?? definition?.defaultConfig?.strikeWindow) ?? 3;
  const flowDisplayModeValue = String(widget?.config?.flowDisplayMode ?? definition?.defaultConfig?.flowDisplayMode ?? 'cumulative');
  const flowCentroidProjection = normalizeFlowCentroidProjection(widget.config?.flowCentroidProjection ?? definition?.defaultConfig?.flowCentroidProjection);
  const displayPointOffsetValue = String(widget?.config?.displayPointOffset ?? definition?.defaultConfig?.displayPointOffset ?? '');
  const displayPointLimitValue = String(widget?.config?.displayPointLimit ?? definition?.defaultConfig?.displayPointLimit ?? '');
  const expirationValue = String(widget?.config?.expiration ?? definition?.defaultConfig?.expiration ?? '');
  const timeRangeValue = String(widget?.config?.range ?? definition?.defaultConfig?.range ?? '1M');
  const mirrorXChecked = Boolean(widget?.config?.mirrorX ?? definition?.defaultConfig?.mirrorX);
  const isNDateSkewWidget = String(widget?.type || '').startsWith('ndate-skew-');
  const extensionControls = createWidgetExtensionControlsHtml(widget, options.widgetExtensions || []);
  const controls = Object.keys(controlsConfig).length || extensionControls
    ? `<div class="widget-controls widget-controls-inline">
        ${controlsConfig.gammaFlow ? gammaFlowControls(widget, controlsConfig.gammaAnalysis, options.archive) : ''}
        ${controlsConfig.flowTape ? `<label class="widget-control">View
          <select data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.FLOW_TAPE_DISPLAY}">
            <option value="gross" ${normalizeFlowTapeDisplay(widget.config?.flowTapeDisplay) === 'gross' ? 'selected' : ''}>Gross</option>
            <option value="net" ${widget.config?.flowTapeDisplay === 'net' ? 'selected' : ''}>NET</option>
            <option value="track" ${widget.config?.flowTapeDisplay === 'track' ? 'selected' : ''}>Track</option>
          </select>
        </label>
        <label class="widget-control widget-control-checkbox">
          <input type="checkbox" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.FLOW_TAPE_ZERO_DTE}" ${widget.config?.flowTapeZeroDte === true ? 'checked' : ''} />
          <span>0DTE</span>
        </label>
        <label class="widget-control">Min
          <input type="number" step="any" min="0" aria-label="Minimum strike" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.FLOW_TAPE_MIN_STRIKE}" value="${Number(widget.config?.flowTapeMinStrike) || ''}" />
        </label>
        <label class="widget-control">Max
          <input type="number" step="any" min="0" aria-label="Maximum strike" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.FLOW_TAPE_MAX_STRIKE}" value="${Number(widget.config?.flowTapeMaxStrike) || ''}" />
        </label>
        <label class="widget-control widget-control-checkbox">
          <input type="checkbox" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.FLOW_TAPE_IGNORE_RANGE}" ${widget.config?.flowTapeIgnoreRange === true ? 'checked' : ''} />
          <span>All strikes</span>
        </label>${options.archive ? '' : `<label class="widget-control" title="Minutes since the last trade until the bar reaches minimum opacity (0 disables decay)">Decay (min)
          <input type="number" step="any" min="0" aria-label="Decay in minutes" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.FLOW_TAPE_DECAY_MINUTES}" value="${normalizeFlowTapeDecayMinutes(widget.config?.flowTapeDecayMinutes)}" />
        </label>${flowTapeLookbackControls(widget)}`}` : ''}
        ${controlsConfig.flowDeltaScope ? `<label class="widget-control" title="Expiration">
          ${definition.flowDelta ? '' : 'Expiration'}
          <select aria-label="Expiration" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.FLOW_DELTA_SCOPE}">
            <option value="all" ${!['0dte', 'compare'].includes(widget?.config?.flowDeltaScope) ? 'selected' : ''}>All</option>
            <option value="0dte" ${widget?.config?.flowDeltaScope === '0dte' ? 'selected' : ''}>0DTE</option>
            <option value="compare" ${widget?.config?.flowDeltaScope === 'compare' ? 'selected' : ''}>0DTE + All</option>
          </select>
        </label>` : ''}
        ${controlsConfig.flowDeltaView ? `<label class="widget-control" title="View">
          ${definition.flowDelta ? '' : 'View'}
          <select aria-label="View" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.FLOW_DELTA_VIEW}">
            <option value="total" ${widget?.config?.flowDeltaView !== 'split' ? 'selected' : ''}>Total</option>
            <option value="split" ${widget?.config?.flowDeltaView === 'split' ? 'selected' : ''}>Put / Call</option>
          </select>
        </label>` : ''}
        ${controlsConfig.flowDeltaStrikeFilter ? flowDeltaStrikeControls(widget) : ''}
        ${controlsConfig.flowDeltaRthOnly ? `<label class="widget-control widget-control-checkbox" title="Regular trading hours only">
          <input type="checkbox" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.FLOW_DELTA_RTH_ONLY}" ${(widget?.config?.flowDeltaRthOnly ?? definition?.defaultConfig?.flowDeltaRthOnly) !== false ? 'checked' : ''} />
          <span>${definition.flowDelta ? 'RTH' : 'RTH Only'}</span>
        </label>` : ''}
        ${controlsConfig.flowCentroidProjection ? `<label class="widget-control">Projection
          <select data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.FLOW_CENTROID_PROJECTION}">
            <option value="linear" ${flowCentroidProjection === 'linear' ? 'selected' : ''}>Linear</option>
            <option value="decaying" ${flowCentroidProjection === 'decaying' ? 'selected' : ''}>Decaying</option>
          </select>
        </label>` : ''}
        ${controlsConfig.excludeFlaggedTrades ? `<label class="widget-control widget-control-checkbox" title="Exclude trades with a non-empty condition_flag">
          <input type="checkbox" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.EXCLUDE_FLAGGED_TRADES}" ${(widget?.config?.excludeFlaggedTrades ?? definition?.defaultConfig?.excludeFlaggedTrades) === true ? 'checked' : ''} />
          <span>Exclude flagged trades</span>
        </label>` : ''}
        ${controlsConfig.showUnderlying ? `<label class="widget-control widget-control-checkbox" title="Underlying price on a separate axis">
          <input type="checkbox" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.SHOW_UNDERLYING}" ${(widget?.config?.showUnderlying ?? definition?.defaultConfig?.showUnderlying) === true ? 'checked' : ''} />
          <span>BA</span>
        </label>` : ''}
        ${controlsConfig.strike ? `<label class="widget-control">S
          <input type="${strikeInputType}" class="widget-strike-input" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.BASE_STRIKE}" value="${strikeValue}" step="1" placeholder="ATM или 500" />
        </label>` : ''}
        ${controlsConfig.expiryStart ? `<label class="widget-control">E1
          <input type="text" class="widget-expiry-input" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.EXPIRY_START}" value="${expiryStartValue}" placeholder="20260420" />
        </label>` : ''}
        ${controlsConfig.expiryEnd ? `<label class="widget-control">E2
          <input type="text" class="widget-expiry-input" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.EXPIRY_END}" value="${expiryEndValue}" placeholder="20260424" />
        </label>` : ''}
        ${controlsConfig.strikeRange ? `<label class="widget-control">SR
          <input type="text" class="widget-sr-input" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.STRIKE_RANGE}" value="${strikeRangeValue}" placeholder="[5,5,5,10] или 10" />
        </label>` : ''}
        ${controlsConfig.tailSteps ? `<label class="widget-control">N
          <input type="number" min="1" class="widget-tail-steps-input" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.TAIL_STEPS}" value="${tailStepsValue}" />
        </label>` : ''}
        ${controlsConfig.optionType ? `<label class="widget-control">T
          <select class="widget-option-type-input" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.OPTION_TYPE}">
            <option value="put" ${optionTypeValue === 'put' ? 'selected' : ''}>put</option>
            <option value="call" ${optionTypeValue === 'call' ? 'selected' : ''}>call</option>
          </select>
        </label>` : ''}
        ${controlsConfig.targetDelta ? `<label class="widget-control">D
          <input type="number" min="0.01" max="${controlsConfig.targetDeltaMax ?? 0.99}" step="0.01" class="widget-target-delta-input" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.TARGET_DELTA}" value="${targetDeltaValue}" />
        </label>` : ''}
        ${controlsConfig.strikeWindow ? `<label class="widget-control">ATM
          <input type="text" class="widget-strike-window-input" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.STRIKE_WINDOW}" value="${strikeWindowValue}" placeholder="3 / +3 / -5 / ALL" title="3: around ATM; +3: ATM and higher; -5: ATM and lower; ALL: all strikes" />
        </label>` : ''}
        ${controlsConfig.flowDisplayMode ? `<label class="widget-control">Flow
          <select class="widget-flow-display-mode-input" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.FLOW_DISPLAY_MODE}">
            ${[
              ['cumulative', 'Cum'],
              ['linear', 'Linear'],
              ['ma-1m', 'MA 1m'],
              ['ma-3m', 'MA 3m'],
              ['ma-5m', 'MA 5m'],
              ['ma-15m', 'MA 15m']
            ].map(([value, label]) => `<option value="${value}" ${flowDisplayModeValue === value ? 'selected' : ''}>${label}</option>`).join('')}
          </select>
        </label>` : ''}
        ${controlsConfig.displayPointOffset ? `<label class="widget-control">From
          <input type="number" min="0" step="1" class="widget-display-point-offset-input" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.DISPLAY_POINT_OFFSET}" value="${displayPointOffsetValue}" placeholder="0" />
        </label>` : ''}
        ${controlsConfig.displayPointLimit ? `<label class="widget-control">Last
          <input type="number" min="0" step="1" class="widget-display-point-limit-input" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.DISPLAY_POINT_LIMIT}" value="${displayPointLimitValue}" placeholder="all" />
        </label>` : ''}
        ${controlsConfig.expiration ? `<label class="widget-control">Exp
          <input type="text" class="widget-expiration-input" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.EXPIRATION}" value="${expirationValue}" placeholder="20260612 or tomorrow" />
        </label>` : ''}
        ${controlsConfig.timeRange ? `<label class="widget-control">R
          <select class="widget-range-input" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.TIME_RANGE}">
            ${['1D', '1W', '1M', '6M'].map((range) => `<option value="${range}" ${timeRangeValue === range ? 'selected' : ''}>${range}</option>`).join('')}
          </select>
        </label>` : ''}
        ${controlsConfig.mirrorX ? `<label class="widget-control widget-control-checkbox" title="Mirror X">
          <input type="checkbox" data-widget-param-widget-id="${widget.id}" data-widget-param-name="${WIDGET_PARAM_NAMES.MIRROR_X}" ${mirrorXChecked ? 'checked' : ''} />
          <span>mirror x</span>
        </label>` : ''}
        ${isNDateSkewWidget ? `<div class="widget-control widget-history-control">
          <button type="button" class="widget-history-toggle" data-widget-history-toggle-widget-id="${widget.id}" title="History">H</button>
        </div>` : ''}
        ${extensionControls}
       </div>`
    : '';

  card.innerHTML = `
    <button class="btn btn-icon widget-remove-btn" data-widget-id="${widget.id}" aria-label="Remove widget" title="Remove widget">✕</button>
    <div class="widget-title" data-widget-collapse-handle="true" aria-expanded="${widget.collapsed ? 'false' : 'true'}" title="Double-click to ${widget.collapsed ? 'expand' : 'collapse'}">
      <h3>${widget.title || definition.defaultTitle}</h3>
      ${controls}
    </div>
    ${definition?.mode === 'table'
      ? `<div id="widget-body-${widget.id}" class="widget-body"></div>`
      : `<div id="chart-${widget.id}" class="widget-chart-host" data-chart-runtime="${chartRuntimeForDefinition(definition)}">${definition.createChart ? '' : `<canvas id="canvas-${widget.id}"></canvas>`}</div>`
    }
  `;

  return card;
}


function handleLegendClick(evt, legendItem, legend, onLegendVisibilityChange) {
  const chart = legend?.chart;
  const datasetIndex = Number.isInteger(legendItem?.datasetIndex)
    ? legendItem.datasetIndex
    : legendItem?.index;
  if (!chart || !Number.isInteger(datasetIndex)) return;
  const clickedDataset = chart.data.datasets?.[datasetIndex];
  const linkedHistoryIndices = Array.isArray(clickedDataset?.linkedHistoryIndices)
    ? clickedDataset.linkedHistoryIndices.filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < chart.data.datasets.length)
    : [];
  const clickGroup = [datasetIndex, ...linkedHistoryIndices];

  const isCtrlClick = Boolean(evt?.native?.ctrlKey || evt?.ctrlKey);
  const definition = chart.definition || chart.$widgetDefinition || {};
  const legendDatasetIndices = (chart.data.datasets || [])
    .map((dataset, idx) => dataset?.hiddenInLegend ? null : idx)
    .filter((idx) => idx != null);
  const isSoleNDateSnapshotSeries = (definition.mode || 'timeseries') === 'snapshot-series'
    && String(definition.type || '').startsWith('ndate-')
    && legendDatasetIndices.length === 1
    && legendDatasetIndices[0] === datasetIndex;
  if (isSoleNDateSnapshotSeries) {
    clickGroup.forEach((idx) => chart.setDatasetVisibility(idx, true));
    chart.update('none');
    if (typeof onLegendVisibilityChange === 'function') onLegendVisibilityChange(chart);
    return;
  }

  if (isCtrlClick) {
    const visibleIndices = chart.data.datasets
      .map((_, idx) => (chart.isDatasetVisible(idx) ? idx : null))
      .filter((idx) => idx != null);
    const allGroupVisible = clickGroup.every((idx) => chart.isDatasetVisible(idx));
    const visibleSet = new Set(visibleIndices);
    const isAlreadyIsolated = allGroupVisible
      && visibleIndices.length === clickGroup.length
      && clickGroup.every((idx) => visibleSet.has(idx));

    chart.data.datasets.forEach((_, idx) => {
      chart.setDatasetVisibility(idx, isAlreadyIsolated ? true : clickGroup.includes(idx));
    });
    chart.update('none');
    if (typeof onLegendVisibilityChange === 'function') onLegendVisibilityChange(chart);
    return;
  }

  const currentlyVisible = chart.isDatasetVisible(datasetIndex);
  clickGroup.forEach((idx) => chart.setDatasetVisibility(idx, !currentlyVisible));
  chart.update('none');
  if (typeof onLegendVisibilityChange === 'function') onLegendVisibilityChange(chart);
}

function generateDatasetLegendLabels(chart) {
  const datasets = Array.isArray(chart?.data?.datasets) ? chart.data.datasets : [];
  return datasets.map((dataset, datasetIndex) => {
    const color = dataset?.borderColor || dataset?.backgroundColor || '#7aa2ff';
    return {
      text: dataset?.label || `Series ${datasetIndex + 1}`,
      fillStyle: dataset?.backgroundColor || color,
      strokeStyle: color,
      lineWidth: dataset?.borderWidth ?? 1,
      fontColor: '#eaeaf0',
      hidden: !chart.isDatasetVisible(datasetIndex),
      datasetIndex,
      index: datasetIndex,
      pointStyle: dataset?.pointStyle || 'circle',
      lineDash: Array.isArray(dataset?.borderDash) ? dataset.borderDash : []
    };
  }).filter((item) => !datasets[item.datasetIndex]?.hiddenInLegend);
}

export function createWidgetChart(ctx, definition, options = {}) {
  return createChartJsWidgetChart(ctx, definition, options);
}

function createChartJsWidgetChart(ctx, definition, options = {}) {
  const onLegendVisibilityChange = options?.onLegendVisibilityChange;
  const hideXAxisValues = Boolean(definition?.hideXAxisValues);
  const chart = new Chart(ctx, {
    type: 'line',
    data: {
      labels: [],
      datasets: [{
        data: [],
        borderWidth: 1,
        tension: 0.2,
        pointRadius: 0,
        pointHitRadius: 0,
        pointHoverRadius: 0,
        borderColor: definition.color || '#7aa2ff'
      }]
    },
    options: {
      responsive: true,
      events: ['click'],
      animation: false,
      scales: {
        x: {
          ticks: {
            display: !hideXAxisValues
          }
        }
      },
      interaction: {
        mode: 'nearest',
        intersect: true
      },
      plugins: {
        title: {
          display: false,
          color: '#eaeaf0',
          font: { size: 11, weight: '600' },
          padding: { top: 0, bottom: 6 }
        },
        tooltip: {
          enabled: false
        },
        legend: {
          display: false,
          onClick: (evt, legendItem, legend) => handleLegendClick(evt, legendItem, legend, onLegendVisibilityChange),
          labels: {
            generateLabels: generateDatasetLegendLabels,
            color: '#eaeaf0',
            boxWidth: 8,
            boxHeight: 8,
            padding: 8,
            font: { size: 10 }
          }
        }
      }
    }
  });

  chart.$widgetDefinition = definition || {};
  return chart;
}

function dataValueAt(dataset, idx, label) {
  const data = Array.isArray(dataset?.data) ? dataset.data : [];
  const direct = data[idx];
  if (direct == null) return null;
  if (direct && typeof direct === 'object' && String(direct.x) === String(label)) {
    return direct.y != null && Number.isFinite(Number(direct.y)) ? Number(direct.y) : null;
  }
  if (Number.isFinite(Number(direct))) return Number(direct);
  const point = data.find((item) => item && typeof item === 'object' && String(item.x) === String(label));
  return Number.isFinite(Number(point?.y)) ? Number(point.y) : null;
}

function pointStrikeAt(dataset, idx, label) {
  const data = Array.isArray(dataset?.data) ? dataset.data : [];
  const direct = data[idx];
  if (direct && typeof direct === 'object' && String(direct.x) === String(label)) return direct.x;
  const point = data.find((item) => item && typeof item === 'object' && String(item.x) === String(label));
  if (point?.x != null) return point.x;
  return label;
}

function pointMetaAt(dataset, idx, label) {
  if (!Array.isArray(dataset?.pointMeta)) return null;
  const data = Array.isArray(dataset?.data) ? dataset.data : [];
  const direct = data[idx];
  if (direct && typeof direct === 'object' && String(direct.x) === String(label)) {
    return dataset.pointMeta[idx] ?? null;
  }
  const pointIdx = data.findIndex((item) => item && typeof item === 'object' && String(item.x) === String(label));
  return pointIdx >= 0 ? dataset.pointMeta[pointIdx] ?? null : null;
}

function axisValues(labels) {
  return (labels || []).map((_, idx) => idx);
}

function cssPx(node, fallback) {
  const value = Number.parseFloat(getComputedStyle(node).height);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
}

function seriesColor(dataset, fallback) {
  const color = dataset?.borderColor || dataset?.backgroundColor || fallback || '#7aa2ff';
  return Array.isArray(color) ? color[0] || fallback || '#7aa2ff' : color;
}

function seriesDash(dataset) {
  return Array.isArray(dataset?.borderDash) ? dataset.borderDash : [];
}

function supportsEvent(definition, eventType) {
  return (Array.isArray(definition?.eventContracts) ? definition.eventContracts : [])
    .some((contract) => contract?.type === eventType);
}

export class UPlotWidgetChart {
  constructor(UPlot, host, definition, options = {}) {
    this.UPlot = UPlot;
    this.host = host;
    this.definition = definition || {};
    if (this.definition.volPoints) this.host.classList.add('widget-chart-host-vol-points');
    this.eventPort = options?.eventPort || null;
    this.onLegendVisibilityChange = options?.onLegendVisibilityChange;
    this.data = {
      labels: [],
      datasets: [{
        data: [],
        borderWidth: 1,
        tension: 0.2,
        pointRadius: 0,
        pointHitRadius: 0,
        pointHoverRadius: 0,
        borderColor: this.definition.color || '#7aa2ff'
      }]
    };
    this.options = {
      plugins: {
        title: { display: false, text: '' },
        legend: { display: false, labels: {} }
      }
    };
    this._visible = [];
    this._plot = null;
    this._plotClickHandler = null;
    this._interestUnsubscribe = null;
    this._pointClickEnabled = false;
    this._plotSignature = '';
    this._lastBuild = { labels: [], visible: [] };
    this._legend = document.createElement('div');
    this._legend.className = 'widget-chart-legend';
    if (this.definition.flowDelta) {
      this._legendRow = document.createElement('div');
      this._legendRow.className = 'widget-flow-delta-legend-row';
      this._legendRow.replaceChildren(this._legend);
    }
    this._plotHost = document.createElement('div');
    this._plotHost.className = 'widget-uplot-host';
    if (this.definition.pointSpacingPx) this._plotHost.classList.add('widget-uplot-host-fixed-spacing');
    this._summary = document.createElement('div');
    const fitPlotToCard = fitsPlotToCard(this.definition);
    const compactSummary = this.definition.flowDelta || this.definition.fitPlotToCard;
    this._summary.className = compactSummary ? 'widget-flow-delta-summary' : 'widget-gamma-summary';
    if (!compactSummary) {
      this._summary.style.cssText = 'white-space:pre-wrap;font-size:11px;line-height:1.5;padding:4px 8px;max-height:160px;overflow:auto;flex-shrink:0';
    }
    this._summary.hidden = true;
    this._chartTitle = document.createElement('div');
    this._chartTitle.className = 'widget-chart-subtitle';
    this._chartTitle.hidden = true;
    this._tooltip = document.createElement('div');
    this._tooltip.className = 'widget-uplot-tooltip';
    this._tooltip.hidden = true;
    this.host.replaceChildren(this._chartTitle, this._legendRow ?? this._legend, this._summary, this._plotHost, this._tooltip);
    if (fitPlotToCard && typeof ResizeObserver !== 'undefined') {
      this._plotResizeObserver = new ResizeObserver(() => {
        const { width, height } = this._plotSize(this._lastBuild.labels.length);
        if (this._plot && width > 0 && height > 0 && (width !== this._plot.width || height !== this._plot.height)) {
          this._resizePlot({ width, height });
        }
      });
      this._plotResizeObserver.observe(this._plotHost);
    }
    this._bindEventInterest();
  }

  isDatasetVisible(idx) {
    if (this.data.datasets[idx]?.alwaysVisible) return true;
    return this._visible[idx] !== false;
  }

  setDatasetVisibility(idx, visible) {
    this._visible[idx] = Boolean(visible);
  }

  _legendDisplay() {
    return Boolean(this.options?.plugins?.legend?.display);
  }

  _visibleDatasets() {
    return (Array.isArray(this.data.datasets) ? this.data.datasets : [])
      .map((dataset, idx) => ({ dataset, idx }))
      .filter(({ dataset, idx }) => this.isDatasetVisible(idx) && !dataset?.hidden)
      .sort((a, b) => (a.dataset.drawOrder ?? 0) - (b.dataset.drawOrder ?? 0));
  }

  _buildData() {
    const labels = Array.isArray(this.data.labels) ? this.data.labels.map(String) : [];
    const xs = axisValues(labels);
    const columns = [xs];
    const visible = this._visibleDatasets();
    visible.forEach(({ dataset }) => {
      columns.push(labels.map((label, idx) => dataValueAt(dataset, idx, label)));
    });
    return { labels, columns, visible };
  }

  _plotSize(pointCount) {
    const flowPlot = fitsPlotToCard(this.definition) ? this._plotHost : null;
    const height = this.definition.gammaFlow || this.definition.volPoints ? 240
      : flowPlot?.clientHeight || cssPx(flowPlot ?? this.host, 240);
    const availableWidth = flowPlot?.clientWidth
      || Math.max(100, Math.round(this.host.clientWidth || this.host.getBoundingClientRect().width || 300));
    const spacing = this.definition.pointSpacingPx;
    const width = spacing ? Math.max(availableWidth,
      fixedPlotYAxisWidth + fixedPlotRightPadding + Math.max(1, pointCount) * spacing) : availableWidth;
    return { width, height };
  }

  _resizePlot(size) {
    const widthChanged = this._plot.width !== size.width;
    this._plot.setSize(size);
    if (widthChanged && this.definition.pointSpacingPx) {
      this._plot.setScale('x', fixedPointRange(size.width, this.definition.pointSpacingPx));
    }
  }

  _buildOptions(labels, visible) {
    const { width, height } = this._plotSize(labels.length);
    const spacing = this.definition.pointSpacingPx;
    const hideXAxisValues = Boolean(this.definition?.hideXAxisValues);
    const hasUnderlying = visible.some(({ dataset }) => dataset.yAxisID === 'underlying');
    const hasCandles = visible.some(({ dataset }) => dataset.candles);
    const eastern = this.definition.flowDelta || this.definition.flowEasternTime;
    const asinh = this.options.flowDeltaAsinh;
    return {
      width,
      height,
      ...(spacing ? { padding: [null, fixedPlotRightPadding, null, 0] } : {}),
      cursor: { show: false },
      legend: { show: false },
      scales: { x: { time: false,
        ...(spacing ? { range: (plot) => {
          const { min, max } = fixedPointRange(plot.width, spacing);
          return [min, max];
        } } : hasCandles ? { range: (_plot, min, max) => [(min ?? 0) - 0.6, (max ?? 0) + 0.6] } : {}) },
        ...(hasCandles ? { y: { range: (_plot, min, max) => rangeWithCandles(min, max,
          this._lastBuild.visible.find(({ dataset }) => dataset.candles)?.dataset.candles ?? []) } } : {}),
        ...(this.definition.showZeroLine ? { y: {
          ...(asinh ? { distr: 4, asinh } : {}),
          range: (_u, min, max) => {
            const low = Math.min(0, min ?? 0);
            const high = Math.max(0, max ?? 0);
            if (asinh) {
              const from = Math.asinh(low / asinh);
              const to = Math.asinh(high / asinh);
              const padding = Math.max(Math.asinh(0.1 / asinh), (to - from) * 0.08);
              return [Math.sinh(from - padding) * asinh, Math.sinh(to + padding) * asinh];
            }
            const padding = Math.max(0.1, (high - low) * 0.08);
            return [low - padding, high + padding];
          }
        } } : {}),
        ...(this.definition.gammaFlow ? {
          y: { range: (u, min, max) => this.options.scales?.y?.min != null ? [-1, 1]
            : [Math.min(0, min ?? 0) - Math.max(1, Math.abs(min || 0) * 0.05), Math.max(0, max ?? 0) + Math.max(1, Math.abs(max || 0) * 0.05)] },
          ivPressure: { auto: true }
        } : {}),
        ...(hasUnderlying ? { underlying: { auto: true } } : {}) },
      axes: [
        {
          show: !hideXAxisValues,
          ...(this.definition.optionFlow ? {
            splits: (plot, _axis, min, max) => {
              const labelWidth = this._flowCalendar.dateLabels.length ? 120 : 90;
              if (spacing) {
                const step = Math.ceil(labelWidth / spacing);
                return Array.from({ length: Math.ceil(this.data.labels.length / step) }, (_, index) => index * step);
              }
              const splits = flowTimeSplits(plot, min, max, this.data.labels.length, labelWidth);
              const plotWidth = plot.over?.clientWidth || plot.width - flowDeltaAxisSize;
              if (plotWidth >= labelWidth || !splits.length || (!this.definition.flowDelta && labelWidth === 90)) {
                return splits;
              }
              return [Math.floor((splits[0] + splits.at(-1)) / 2)];
            },
            values: (_, vals) => vals.map((x, index) => {
              const timestamp = this._flowTimestamps[x];
              const ms = Date.parse(timestamp);
              if (!Number.isFinite(ms)) return '';
              const day = this._flowCalendar.dateLabels[x];
              const time = eastern
                ? `${flowDeltaAxisTime.format(ms)}${index === 0 ? ' ET' : ''}`
                : localFlowTime(timestamp);
              return day ? `${day} ${time}` : time;
            })
          } : { values: (_, vals) => vals.map((x) => this.data.labels[x] ?? '') }),
          stroke: 'rgba(234,234,240,0.66)',
          grid: { show: false },
          ticks: { show: false },
          size: hideXAxisValues ? 0 : 24
        },
        {
          ...(this.definition.volPoints ? { label: 'vol pts',
            values: (_, vals) => vals.map((v) => Number(v).toFixed(2)) } : {}),
          ...(this.definition.flowDelta ? {
            ...(asinh ? { splits: flowDeltaCompressedSplits } : {}),
            values: (_, vals) => vals.map((value) => flowDeltaAxisFormat.format(value))
          } : {}),
          ...(this.definition.gammaFlow ? { values: (_, vals) => vals.map((v) => new Intl.NumberFormat('en-US', {
            notation: 'compact', maximumFractionDigits: 1
          }).format(v)) } : {}),
          stroke: 'rgba(234,234,240,0.66)',
          grid: { stroke: 'rgba(234,234,240,0.10)', width: 1 },
          size: spacing ? fixedPlotYAxisWidth
            : this.definition.flowDelta ? flowDeltaAxisSize : this.definition.volPoints ? 60 : 46
        },
        ...(visible.some(({ dataset }) => dataset.yAxisID === 'ivPressure') ? [{
          scale: 'ivPressure', side: 1, label: 'IV Pressure Z', size: 48,
          stroke: '#f59e0b', grid: { show: false }
        }] : []),
        ...(hasUnderlying ? [{
          scale: 'underlying', side: 1, label: 'Underlying', size: 76,
          font: '9px system-ui', labelFont: 'bold 9px system-ui',
          values: (_, vals) => vals.map((value) => Number(value).toFixed(2)),
          stroke: 'rgba(156,163,175,0.85)', grid: { show: false }
        }] : [])
      ],
      series: [
        {},
        ...visible.map(({ dataset }) => ({
          label: dataset?.label || 'Series',
          scale: dataset?.yAxisID || 'y',
          ...(this.definition.optionFlow || this.definition.showZeroLine ? { points: { show: false }, spanGaps: false } : {}),
          ...(dataset.candles ? { paths: () => null, points: { show: false } } : {}),
          stroke: seriesColor(dataset, this.definition.color),
          width: dataset?.borderWidth ?? 1,
          dash: seriesDash(dataset)
        }))
      ],
      ...(this.definition.optionFlow || this.definition.showZeroLine || hasCandles ? { hooks: {
        ...(hasCandles ? { drawSeries: [(plot, index) => {
          const candles = this._lastBuild.visible[index - 1]?.dataset.candles;
          if (candles) drawCandles(plot, candles);
        }] } : {}),
        draw: [(plot) => {
          const boundaries = this._flowCalendar?.boundaries ?? [];
          if (!boundaries.length && !this.definition.showZeroLine) return;
          const { ctx, bbox } = plot;
          ctx.save();
          ctx.setLineDash([4, 4]);
          if (boundaries.length) {
            ctx.strokeStyle = 'rgba(234,234,240,0.25)';
            ctx.beginPath();
            for (const index of boundaries) {
              const x = plot.valToPos(index - 0.5, 'x', true);
              if (x < bbox.left || x > bbox.left + bbox.width) continue;
              ctx.moveTo(x, bbox.top);
              ctx.lineTo(x, bbox.top + bbox.height);
            }
            ctx.stroke();
          }
          if (this.definition.showZeroLine) {
            const y = plot.valToPos(0, 'y', true);
            ctx.strokeStyle = 'rgba(234,234,240,0.45)';
            ctx.beginPath();
            ctx.moveTo(bbox.left, y);
            ctx.lineTo(bbox.left + bbox.width, y);
            ctx.stroke();
          }
          ctx.restore();
        }]
      } } : {})
    };
  }

  _updatePointClickEnabled() {
    this._pointClickEnabled = supportsEvent(this.definition, POINT_CLICK_EVENT)
      && Boolean(this.eventPort?.hasInterest?.(POINT_CLICK_EVENT));
  }

  _bindEventInterest() {
    this._updatePointClickEnabled();
    if (typeof this.eventPort?.onInterestChange !== 'function') return;
    this._interestUnsubscribe = this.eventPort.onInterestChange((type) => {
      if (type === POINT_CLICK_EVENT) this._updatePointClickEnabled();
    });
  }

  _nearestPointFromClick(evt) {
    if (!this._plot || !evt) return null;
    const rect = this._plot.over?.getBoundingClientRect?.();
    if (!rect) return null;
    const left = evt.clientX - rect.left;
    const top = evt.clientY - rect.top;
    if (left < 0 || top < 0 || left > rect.width || top > rect.height) return null;

    const labels = this._lastBuild.labels || [];
    const idx = this._plot.posToIdx(left);
    const label = labels[idx];
    if (label == null) return null;

    const candidates = (this._lastBuild.visible || [])
      .filter(({ dataset }) => !dataset?.hiddenInLegend)
      .map(({ dataset, idx: datasetIndex }) => {
        const y = dataValueAt(dataset, idx, label);
        if (!Number.isFinite(y)) return null;
        const xPos = this._plot.valToPos(idx, 'x');
        const yPos = this._plot.valToPos(y, 'y');
        const distance = Math.hypot(left - xPos, top - yPos);
        return {
          dataset,
          datasetIndex,
          strike: pointStrikeAt(dataset, idx, label),
          label,
          value: y,
          pointMeta: pointMetaAt(dataset, idx, label),
          distance
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.distance - b.distance);

    const nearest = candidates[0];
    return nearest && nearest.distance <= 10 ? nearest : null;
  }

  _handlePlotClick(evt) {
    if (!this._pointClickEnabled) return;
    const point = this._nearestPointFromClick(evt);
    if (!point) return;

    this.eventPort?.emit?.(POINT_CLICK_EVENT, {
      strike: point.strike,
      label: String(point.label),
      value: point.value,
      datasetLabel: point.dataset?.label || `Series ${point.datasetIndex + 1}`,
      datasetIndex: point.datasetIndex,
      pointMeta: point.pointMeta
    });
  }

  _nearestLineTooltip(x, y, idx) {
    const { labels, visible } = this._lastBuild;
    if (labels[idx] == null) return [];
    const plot = this._plot;
    const first = Math.max(0, idx - 1);
    const last = Math.min(labels.length - 1, idx + 1);
    let bestDistance = lineHoverRadius;
    let hit = null;
    // Visit lines in drawing order so the top line wins when segments overlap.
    for (const { dataset } of visible) {
      if (!dataset.tooltipFormatter) continue;
      const scale = dataset.yAxisID || 'y';
      let previous = null;
      for (let at = first; at <= last; at++) {
        const value = dataValueAt(dataset, at, labels[at]);
        if (!Number.isFinite(value)) {
          previous = null;
          continue;
        }
        const point = { x: plot.valToPos(at, 'x'), y: plot.valToPos(value, scale), at };
        const start = previous ?? point;
        const dx = point.x - start.x;
        const dy = point.y - start.y;
        const lengthSquared = dx * dx + dy * dy;
        const projection = lengthSquared ? ((x - start.x) * dx + (y - start.y) * dy) / lengthSquared : 0;
        const fraction = Math.max(0, Math.min(1, projection));
        const distance = Math.hypot(x - start.x - fraction * dx, y - start.y - fraction * dy);
        if (distance <= bestDistance) {
          bestDistance = distance;
          hit = { dataset, dataIndex: fraction < 0.5 ? start.at : at };
        }
        previous = point;
      }
    }
    return hit?.dataset.tooltipFormatter(hit) ?? [];
  }

  _bindPlotClick() {
    const over = this._plot?.over;
    if (!over || this._plotClickHandler) return;
    if (this.definition.hoverTooltip) {
      this._tooltipMove = (evt) => {
        const bounds = over.getBoundingClientRect();
        const position = evt.clientX - bounds.left;
        const idx = this._plot.posToIdx(position);
        let lines;
        if (this.definition.hoverTooltip === 'nearest-line') {
          lines = this._nearestLineTooltip(position, evt.clientY - bounds.top, idx);
        } else {
          const spacing = this.definition.pointSpacingPx;
          const onPoint = !spacing || Math.abs(this._plot.valToPos(idx, 'x') - position) <= spacing / 2;
          const dataset = this._lastBuild.visible.find(({ dataset }) => dataset.tooltipFormatter)?.dataset;
          lines = onPoint ? dataset?.tooltipFormatter?.({ dataIndex: idx, dataset }) || [] : [];
        }
        this._tooltip.textContent = lines.join('\n');
        this._tooltip.hidden = !lines.length;
        if (!lines.length) return;
        const rect = this._tooltip.getBoundingClientRect();
        this._tooltip.style.left = `${Math.max(8, Math.min(evt.clientX + 12, window.innerWidth - rect.width - 8))}px`;
        this._tooltip.style.top = `${Math.max(8, Math.min(evt.clientY + 12, window.innerHeight - rect.height - 8))}px`;
      };
      this._tooltipLeave = () => { this._tooltip.hidden = true; };
      over.addEventListener('mousemove', this._tooltipMove);
      over.addEventListener('mouseleave', this._tooltipLeave);
    }
    if (this.definition.gammaFlow) {
      this._gammaHover = (evt) => {
        if (!this.options.gammaDebug) return;
        const idx = this._plot.posToIdx(evt.clientX - over.getBoundingClientRect().left);
        const dataset = this.data.datasets[0];
        if (!dataset?.pointMeta?.[idx]) return;
        this._summary.textContent = dataset.tooltipFormatter?.({ dataIndex: idx, dataset })?.join('\n') || this.options.gammaSummary;
      };
      this._gammaLeave = () => { this._summary.textContent = this.options.gammaSummary || ''; };
      over.addEventListener('mousemove', this._gammaHover);
      over.addEventListener('mouseleave', this._gammaLeave);
    }
    this._plotClickHandler = (evt) => {
      this._handlePlotClick(evt);
    };
    over.addEventListener('click', this._plotClickHandler);
  }

  _unbindPlotClick() {
    const over = this._plot?.over;
    if (over && this._tooltipMove) over.removeEventListener('mousemove', this._tooltipMove);
    if (over && this._tooltipLeave) over.removeEventListener('mouseleave', this._tooltipLeave);
    this._tooltipMove = this._tooltipLeave = null;
    this._tooltip.hidden = true;
    if (over && this._gammaHover) over.removeEventListener('mousemove', this._gammaHover);
    if (over && this._gammaLeave) over.removeEventListener('mouseleave', this._gammaLeave);
    this._gammaHover = this._gammaLeave = null;
    if (over && this._plotClickHandler) over.removeEventListener('click', this._plotClickHandler);
    this._plotClickHandler = null;
  }

  _signatureFor(visible) {
    return visible.map(({ dataset, idx }) => JSON.stringify({
      idx,
      label: dataset?.label || `Series ${idx + 1}`,
      scale: dataset?.yAxisID || 'y',
      candles: Boolean(dataset?.candles),
      color: seriesColor(dataset, this.definition.color),
      width: dataset?.borderWidth ?? 1,
      dash: seriesDash(dataset)
    })).join('|');
  }

  _renderLegend() {
    const compact = this.options.compactLegend === true;
    this._legend.className = compact ? 'widget-chart-legend widget-chart-legend-compact' : 'widget-chart-legend';
    const datasets = Array.isArray(this.data.datasets) ? this.data.datasets : [];
    const visibleItems = datasets
      .map((dataset, datasetIndex) => ({ dataset, datasetIndex }))
      .filter(({ dataset }) => !dataset?.hiddenInLegend);
    if (!this._legendDisplay() || !visibleItems.length) {
      this._legend.replaceChildren();
      this._legend.hidden = true;
      this._compactLegendSignature = null;
      return;
    }

    this._legend.hidden = false;
    const signature = compact ? JSON.stringify(visibleItems.map(({ dataset, datasetIndex }) => [
      datasetIndex, dataset.label, seriesColor(dataset, this.definition.color), seriesDash(dataset)
    ])) : null;
    if (compact && signature === this._compactLegendSignature) {
      for (const button of this._legend.children) {
        const visible = this.isDatasetVisible(Number(button.dataset.datasetIndex));
        button.classList.toggle('is-hidden', !visible);
        button.setAttribute('aria-pressed', String(visible));
      }
      return;
    }
    this._compactLegendSignature = signature;
    this._legend.replaceChildren(...visibleItems.map(({ dataset, datasetIndex }) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'widget-chart-legend-item';
      const visible = this.isDatasetVisible(datasetIndex);
      if (!visible) btn.classList.add('is-hidden');
      btn.dataset.datasetIndex = String(datasetIndex);
      const swatch = document.createElement('span');
      swatch.className = 'widget-chart-legend-swatch';
      const color = seriesColor(dataset, this.definition.color);
      if ((this.definition.controls?.flowDeltaScope || this.definition.flowEasternTime) && seriesDash(dataset).length) {
        swatch.classList.add('is-dashed');
        swatch.style.color = color;
      } else {
        swatch.style.background = color;
      }
      const text = dataset?.label || `Series ${datasetIndex + 1}`;
      btn.append(swatch);
      if (compact) {
        btn.title = text;
        btn.setAttribute('aria-label', text);
        btn.setAttribute('aria-pressed', String(visible));
      } else {
        const label = document.createElement('span');
        label.textContent = text;
        btn.append(label);
      }
      btn.addEventListener('click', (evt) => {
        handleLegendClick(evt, { datasetIndex, index: datasetIndex }, { chart: this }, this.onLegendVisibilityChange);
      });
      return btn;
    }));
  }

  _renderFlowDeltaLegendSummary(text) {
    if (!this._legendRow) return;
    if (text && !this._legendInfo) {
      const info = document.createElement('div');
      info.className = 'widget-flow-delta-legend-info';
      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.className = 'widget-flow-delta-legend-info-trigger';
      trigger.textContent = 'i';
      trigger.setAttribute('aria-label', 'OTM, ATM and ITM totals');
      const tooltip = document.createElement('div');
      tooltip.className = 'widget-flow-delta-legend-tooltip';
      tooltip.id = `${this.host.id}-legend-totals`;
      tooltip.setAttribute('role', 'tooltip');
      trigger.setAttribute('aria-describedby', tooltip.id);
      info.append(trigger, tooltip);
      this._legendRow.append(info);
      this._legendInfo = info;
      this._legendSummary = tooltip;
    }
    if (this._legendInfo) {
      this._legendInfo.hidden = !text;
      if (this._legendSummary.textContent !== text) this._legendSummary.textContent = text;
    }
  }

  update() {
    this._chartTitle.hidden = !this.definition.volPoints;
    this._chartTitle.textContent = this.definition.volPoints
      ? [this.options.plugins?.title?.text, this.options.skewStatus].filter(Boolean).join(' · ') : '';
    const summary = this.options.summary || this.options.flowDeltaSummary || this.options.skippedTradesSummary
      || (this.options.gammaDebug ? this.options.gammaSummary : '');
    this._summary.hidden = !summary;
    this._summary.textContent = summary || '';
    this._renderLegend();
    this._renderFlowDeltaLegendSummary(this.options.flowDeltaLegendSummary || '');
    const { labels, columns, visible } = this._buildData();
    this._lastBuild = { labels, visible };
    if (this.definition.optionFlow) {
      const points = this.data.datasets[0]?.pointMeta;
      this._flowTimestamps = labels.map((label, index) => points?.[index]?.timestamp ?? label);
      this._flowCalendar = flowAxisCalendar(this._flowTimestamps, this.definition.flowDelta || this.definition.flowEasternTime);
    }
    const opts = this._buildOptions(labels, visible);
    const plotSignature = `${opts.scales.y?.asinh ?? 0}|${this._signatureFor(visible)}`;
    const shouldRecreate = this._plot && this._plotSignature !== plotSignature;
    if (shouldRecreate) {
      this._unbindPlotClick();
      this._plot.destroy();
      this._plot = null;
      this._plotHost.replaceChildren();
    }

    if (!this._plot) {
      this._plot = new this.UPlot(opts, columns, this._plotHost);
      this._plotSignature = plotSignature;
      this._bindPlotClick();
    } else {
      this._plot.setData(columns);
      this._resizePlot({ width: opts.width, height: opts.height });
    }
  }

  destroy() {
    this._plotResizeObserver?.disconnect();
    this._unbindPlotClick();
    this._interestUnsubscribe?.();
    this._interestUnsubscribe = null;
    this.eventPort?.destroy?.();
    this._plot?.destroy();
    this._plot = null;
    this.host.replaceChildren();
  }
}

export async function createWidgetChartForDefinition(host, definition, options = {}) {
  if (definition.createChart) return definition.createChart(host);
  const runtime = chartRuntimeForDefinition(definition);
  if (runtime === 'uplot') {
    const UPlot = await ensureUPlotRuntime();
    return new UPlotWidgetChart(UPlot, host, definition, options);
  }

  await ensureChartJsRuntime();
  const canvas = host.querySelector('canvas');
  const ctx = canvas?.getContext('2d');
  return ctx ? createChartJsWidgetChart(ctx, definition, options) : null;
}
