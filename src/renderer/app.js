import { migrateMultiExpirySkewConfig } from '../shared/multi-expiry-skew.mjs';
import { DATA_SOURCE_LABELS, ensureDataSource, normalizeTabDataSources, setTabFlowProvider, sourceForWidget, sourceView, widgetProviderKey } from '../shared/data-sources.mjs';
import { TradingViewProvider } from '../shared/tradingview-provider.js';
import { tradingViewStatusNotice } from '../shared/tradingview-data-status.mjs';
import { TheBlockProvider } from '../shared/theblock-provider.js';
import { getWidgetDefinition, widgetDefinitions } from './widgets/index.js';
import { migrateWidgetTitles } from './widget-title-migrations.mjs';
import { migrateDailyPriceWidgetConfig } from '../shared/straddle-daily-config.mjs';
import { createWidgetCard, createWidgetChartForDefinition } from './widgets/widget-renderers.js';
import { skewMetrics } from './widgets/metrics.js';
import { skewHistorySession } from './skew-history.js';
import { mountWidgetGridLayout } from './widget-grid-layout.js';
import { createWidgetEventBus } from './widget-event-bus.js';
import { createWidgetDataPublishBus } from './widget-data-publish-bus.js';
import { activateAppPlugins, appPluginManifests } from '../plugins/index.js';
import {
  applicableWidgetExtensions,
  normalizeWidgetPluginConfig,
  writeWidgetExtensionControlValue
} from './widget-extensions.js';
import {
  collectExpiryPlaceholderKeys,
  isFlowTapeLookbackParam,
  normalizeWidgetParamValue,
  shouldRefreshOnWidgetParamChange,
  WIDGET_PARAM_DATASET,
  WIDGET_PARAM_NAMES
} from './widgets/widget-params.js';
import {
  createChartRuntimeData,
  createDashboardRuntimeSnapshot,
  createMcpRuntimeStore
} from '../shared/mcp-runtime-store.mjs';
import { trimSnapshotForWidgets } from '../shared/snapshot-trim.mjs';
import {
  createFlowTapeHistory, flowTapeLookbackMinutes, normalizeFlowTapeDecayMinutes, normalizeFlowTapeLookbackMinContracts
} from '../shared/flow-tape-history.mjs';
import { createFlowTapeProfileClient } from './widgets/flow-tape-profile-client.mjs';
import { captureGammaAnchor } from '../shared/gamma-flow-calculations.mjs';
import { syncGammaFlowControls } from './widgets/gamma-flow-controls.js';

const providers = {
  tradingview: {
    fetchSnapshot: (config, metrics) => (
      typeof window.appBridge?.getTradingViewSnapshot === 'function'
        ? window.appBridge.getTradingViewSnapshot(config)
        : new TradingViewProvider().fetchSnapshot(config, metrics)
    )
  },
  theblock: {
    fetchSnapshot: (config) => (
      typeof window.appBridge?.getTheBlockSnapshot === 'function'
        ? window.appBridge.getTheBlockSnapshot(config)
        : new TheBlockProvider().fetchSnapshot(config)
    )
  },
  'tape-contract': {
    fetchSnapshot: (config) => window.appBridge.getDataSourceSnapshot('tape-contract', config)
  },
  'local-tape-dumps': {
    fetchHistory: (config) => window.appBridge.getDataSourceSnapshot('local-tape-dumps', config)
  }
};

const tapeDumpFields = {
  tapeDumpDirectory: 'directory',
  tapeDumpFilter: 'filter',
  tapeDumpStartDate: 'startDate',
  tapeDumpEndDate: 'endDate'
};
const tapeDumpRefreshHint = 'Use Refresh once to load tape dumps';

const state = {
  activeTabId: null,
  tabs: [],
  historyBySource: {}
};

const tabTimers = new Map();
const tabTickInFlight = new Map();
const sourceGenerations = new Map();
const latestBySource = new Map();
const flowTapeHistoryBySource = new Map();
const flowSeriesBySource = new Map();
const selectedSourceByTab = new Map();
const sourceRefreshInFlight = new Set();
const tabStatus = {};
const chartInstances = new Map();
const chartCreations = new Map();
let chartGeneration = 0;
let disposeWidgetGridLayout = null;
const widgetDataStore = new Map();
const mcpRuntimeStore = createMcpRuntimeStore();
const widgetEventBus = createWidgetEventBus();
const widgetDataPublishBus = createWidgetDataPublishBus();
const lifecycleUiByTab = {};
let tabContextTargetId = null;
let renameTargetTabId = null;
let draggedTabId = null;
let historySidecarWidgetId = null;
let persistUiTimer = null;
let persistTimer = null;
let persistInFlight = false;
let persistQueued = false;
let lastPersistStartedAt = 0;

const $ = (id) => document.getElementById(id);
const HISTORY_SNAPSHOT_PALETTE = ['#7dffb3', '#7aa2ff', '#f97316', '#eab308', '#d946ef', '#06b6d4', '#ef4444', '#f472b6'];
const PROFILE_MAX_EVENTS = 1200;
const profileEvents = [];
let profilerEnabled = false;

function pushProfileEvent(event) {
  if (!profilerEnabled) return;
  profileEvents.push({
    ts: new Date().toISOString(),
    process: 'renderer',
    ...event
  });
  while (profileEvents.length > PROFILE_MAX_EVENTS) profileEvents.shift();
}

function profileDuration(name, start, detail = {}) {
  if (!profilerEnabled) return 0;
  const durationMs = performance.now() - start;
  const event = {
    name,
    detail,
    durationMs: Number(durationMs.toFixed(2))
  };
  pushProfileEvent(event);
  if (durationMs >= 80) console.info('[IS-VOL profiler]', event);
  return durationMs;
}

async function profileMeasure(name, detail, fn) {
  if (!profilerEnabled) return fn();
  const start = performance.now();
  try {
    return await fn();
  } finally {
    profileDuration(name, start, detail);
  }
}

function summarizeProfileEvents() {
  const groups = new Map();
  for (const event of profileEvents) {
    const curr = groups.get(event.name) || { name: event.name, count: 0, total: 0, max: 0 };
    curr.count += 1;
    curr.total += event.durationMs || 0;
    curr.max = Math.max(curr.max, event.durationMs || 0);
    groups.set(event.name, curr);
  }
  return Array.from(groups.values())
    .map((row) => ({
      name: row.name,
      count: row.count,
      avgMs: Number((row.total / row.count).toFixed(2)),
      maxMs: Number(row.max.toFixed(2))
    }))
    .sort((a, b) => b.maxMs - a.maxMs);
}

window.isVolProfiler = {
  enabled: () => profilerEnabled,
  clear: () => {
    profileEvents.length = 0;
    return { ok: true };
  },
  events: () => [...profileEvents],
  summary: () => summarizeProfileEvents(),
  export: async () => {
    if (!profilerEnabled) {
      const result = { ok: false, error: 'Profiler is disabled. Restart with --profile or IS_VOL_PROFILER=1.' };
      console.info('[IS-VOL profiler]', result.error);
      return result;
    }
    const result = await window.appBridge.exportProfilerEvents?.([...profileEvents]);
    console.info('[IS-VOL profiler] exported', result);
    return result;
  }
};

async function exportProfilerToStatus() {
  try {
    if (!profilerEnabled) {
      setStatus('profiler disabled • restart with --profile or IS_VOL_PROFILER=1');
      return { ok: false };
    }
    const result = await window.isVolProfiler.export();
    setStatus(`profiler exported: ${result?.file || 'ok'}`);
    return result;
  } catch (err) {
    const message = err?.message || String(err);
    setStatus(`profiler export failed: ${message}`);
    console.warn('Failed to export profiler events', err);
    return null;
  }
}

function historySnapshotColor(idx) {
  return HISTORY_SNAPSHOT_PALETTE[idx % HISTORY_SNAPSHOT_PALETTE.length];
}

function activeTab() {
  return state.tabs.find((t) => t.id === state.activeTabId);
}

function viewForSourceId(sourceId) {
  for (const tab of state.tabs) {
    const source = tab.dataSources?.find((item) => item.id === sourceId);
    if (source) return sourceView(tab, source, getWidgetDefinition);
  }
  return null;
}

function selectedSource(tab = activeTab()) {
  if (!tab) return null;
  return tab.dataSources?.find((source) => source.id === selectedSourceByTab.get(tab.id)) || tab.dataSources?.[0] || null;
}

function selectedSourceView(tab = activeTab()) {
  return sourceView(tab, selectedSource(tab), getWidgetDefinition);
}

function widgetHistory(tab, widget) {
  const source = sourceForWidget(tab, widget, getWidgetDefinition);
  return source ? state.historyBySource[source.id] || [] : [];
}

function widgetLatest(tab, widget) {
  const source = sourceForWidget(tab, widget, getWidgetDefinition);
  return source ? latestBySource.get(source.id) || widgetHistory(tab, widget).at(-1) || null : null;
}

function tabIsRunning(tab) {
  return Boolean(tab?.dataSources?.some((source) => tabTimers.has(source.id)));
}

function invalidateSource(sourceId) {
  sourceGenerations.set(sourceId, (sourceGenerations.get(sourceId) || 0) + 1);
  tabTickInFlight.delete(sourceId);
}

function showSourceStatuses() {
  const tab = activeTab();
  const root = $('dataSourceStatuses');
  if (root) root.textContent = (tab?.dataSources || []).map((source) => {
    const label = DATA_SOURCE_LABELS[source.providerKey] || source.providerKey;
    const status = tabStatus[source.id] || (source.providerKey === 'local-tape-dumps' ? tapeDumpRefreshHint : 'ready');
    return `${label}: ${status}`;
  }).join(' | ');
  const notice = $('tradingViewDataNotice');
  if (notice) {
    const source = selectedSource(tab);
    notice.hidden = source?.providerKey !== 'tradingview';
    const status = tradingViewStatusNotice(latestBySource.get(source?.id));
    notice.textContent = notice.hidden ? '' : status.text;
    notice.className = `datasource-data-notice is-${status.level}`;
  }
}

function isActiveTabId(tabId) {
  return Boolean(tabId) && state.activeTabId === tabId;
}

function defaultExpiry() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}


function populateWidgetTypeSelect() {
  const select = $('widgetTypeSelect');
  if (!select) return;

  const prev = select.value;
  select.innerHTML = '';

  const sortedDefinitions = [...widgetDefinitions].sort((a, b) => (
    (a.defaultTitle || a.type).localeCompare(b.defaultTitle || b.type, 'en', { sensitivity: 'base', numeric: true })
  ));
  for (const definition of sortedDefinitions) {
    const option = document.createElement('option');
    option.value = definition.type;
    option.textContent = definition.defaultTitle || definition.type;
    select.appendChild(option);
  }

  if (prev && widgetDefinitions.some((definition) => definition.type === prev)) {
    select.value = prev;
  }
}

function setStatus(text) {
  $('globalStatus').textContent = text;
}

function setTabStatus(tabId, text) {
  if (!tabId) return;
  tabStatus[tabId] = text;
  const view = viewForSourceId(tabId);
  if (state.activeTabId === (view?.tabId || tabId)) { setStatus(text); showSourceStatuses(); }
}

function formatStatusUpdateTime(value) {
  const dt = value ? new Date(value) : new Date();
  if (Number.isNaN(dt.getTime())) return 'n/a';
  return dt.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function formatExpiryPlaceholderStatus(point) {
  const values = point?.expiryPlaceholders;
  if (!values || typeof values !== 'object') return '';
  const parts = ['today', 'tomorrow', 'nextWeek', 'nextMonth']
    .filter((key) => values[key])
    .map((key) => `${key}=${values[key]}`);
  return parts.length ? ` • placeholders ${parts.join(' ')}` : '';
}

function collectWidgetExpiryPlaceholderKeys(tab) {
  const keys = new Set();
  for (const widget of tab?.widgets || []) {
    for (const key of collectExpiryPlaceholderKeys(widget?.config?.expiration)) keys.add(key);
  }
  return Array.from(keys);
}

function setPollState(isRunning) {
  const dot = $('pollStateDot');
  dot.classList.toggle('is-running', isRunning);
  dot.classList.toggle('is-stopped', !isRunning);
}

function updatePollingControlsForActiveTab() {
  const tab = activeTab();
  const running = tabIsRunning(tab);
  const pollable = (tab?.dataSources || []).filter((source) => providers[source.providerKey]?.fetchSnapshot);
  const allRunning = pollable.length > 0 && pollable.every((source) => tabTimers.has(source.id));
  const refreshing = Boolean(tab?.dataSources?.some((source) => sourceRefreshInFlight.has(source.id)));
  const startBtn = $('startBtn');
  startBtn.disabled = !pollable.length || allRunning || refreshing;
  startBtn.classList.toggle('is-active', running);
  startBtn.setAttribute('aria-pressed', String(running));
  $('stopBtn').disabled = !running;
  $('refreshBtn').disabled = !tab?.dataSources?.length || refreshing;
  $('clearSnapshotBtn').disabled = !tab?.dataSources?.length;
  setPollState(running || refreshing);
  $('pollStateDot').classList.toggle('is-partial', running && !allRunning);
  $('pollStateDot').title = running && !allRunning ? 'Some data sources are running' : allRunning ? 'All data sources are running' : 'Stopped';
  showSourceStatuses();
}

function updateLifecycleUiFromResponse(response) {
  const next = response?.lifecycleUiByTab || response;
  if (!next || typeof next !== 'object') return;
  Object.keys(lifecycleUiByTab).forEach((key) => delete lifecycleUiByTab[key]);
  Object.assign(lifecycleUiByTab, next);
}

function runningTabIds() {
  return Array.from(tabTimers.keys());
}

async function syncDataSourcesToMain() {
  if (typeof window.appBridge?.syncDataSources !== 'function') return;
  const response = await window.appBridge.syncDataSources({
    tabs: state.tabs,
    runningTabIds: runningTabIds()
  });
  updateLifecycleUiFromResponse(response);
  renderDataSourceLifecycleControls(activeTab());
}

function lifecycleSettingsFor(tab, lifecycleId) {
  if (tab?.dataSources) tab = selectedSourceView(tab);
  if (!tab) return {};
  tab.providerConfig ||= {};
  tab.providerConfig.lifecycleSettings ||= {};
  tab.providerConfig.lifecycleSettings[lifecycleId] ||= {};
  return tab.providerConfig.lifecycleSettings[lifecycleId];
}

function normalizeLifecycleControlValue(control, value) {
  if (control?.type === 'checkbox') return Boolean(value);
  if (control?.type === 'time') {
    const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/);
    if (!match) return '';
    return `${match[1].padStart(2, '0')}:${match[2]}`;
  }
  if (control?.type === 'time-list') {
    const source = Array.isArray(value) ? value : String(value || '').split(/[,\s]+/);
    return Array.from(new Set(
      source
        .map((item) => normalizeLifecycleControlValue({ type: 'time' }, item))
        .filter(Boolean)
    )).sort();
  }
  if (control?.type === 'number') {
    const number = Number(value);
    return Number.isFinite(number) ? number : '';
  }
  return value == null ? '' : String(value);
}

function valueForLifecycleControl(tab, lifecycle, control) {
  const settings = lifecycleSettingsFor(tab, lifecycle.id);
  if (settings[control.name] !== undefined) return normalizeLifecycleControlValue(control, settings[control.name]);
  if (lifecycle.values?.[control.name] !== undefined) return normalizeLifecycleControlValue(control, lifecycle.values[control.name]);
  return normalizeLifecycleControlValue(control, control.defaultValue);
}

function createLifecycleTimeListRow(lifecycleId, controlName, labelText, time, index) {
  const row = document.createElement('div');
  row.className = 'lifecycle-time-row';
  const input = document.createElement('input');
  input.type = 'text';
  input.inputMode = 'numeric';
  input.placeholder = 'HH:mm';
  input.pattern = '^\\d{1,2}:\\d{2}$';
  input.value = time || '';
  input.dataset.lifecycleId = lifecycleId;
  input.dataset.lifecycleControl = controlName;
  input.dataset.lifecycleTimeListIndex = String(index);
  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'btn btn-compact btn-icon-only';
  removeBtn.title = `Remove ${time || labelText}`;
  removeBtn.setAttribute('aria-label', `Remove ${time || labelText}`);
  removeBtn.dataset.lifecycleId = lifecycleId;
  removeBtn.dataset.lifecycleTimeListRemove = controlName;
  removeBtn.dataset.lifecycleTimeListIndex = String(index);
  removeBtn.textContent = 'x';
  row.appendChild(input);
  row.appendChild(removeBtn);
  return row;
}

function renderDataSourceLifecycleControls(tab) {
  if (tab?.dataSources) tab = selectedSourceView(tab);
  const root = $('dataSourceLifecycleControls');
  if (!root) return;
  const lifecycles = tab?.id ? (lifecycleUiByTab[tab.id] || []) : [];
  root.hidden = !lifecycles.length;
  root.innerHTML = '';
  if (!lifecycles.length || !tab) return;

  for (const lifecycle of lifecycles) {
    const section = document.createElement('section');
    section.className = 'lifecycle-section';

    const title = document.createElement('h3');
    title.className = 'lifecycle-title';
    title.textContent = lifecycle.title || lifecycle.id;
    section.appendChild(title);

    const grid = document.createElement('div');
    grid.className = 'lifecycle-grid';
    for (const control of Array.isArray(lifecycle.controls) ? lifecycle.controls : []) {
      const value = valueForLifecycleControl(tab, lifecycle, control);
      const label = document.createElement('label');
      if (control.type === 'time-list') {
        label.className = 'lifecycle-time-list-field';
        const header = document.createElement('div');
        header.className = 'lifecycle-time-list-header';
        const text = document.createElement('span');
        text.textContent = control.label || control.name;
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'btn btn-compact btn-icon-only';
        addBtn.title = `Add ${control.label || control.name}`;
        addBtn.setAttribute('aria-label', `Add ${control.label || control.name}`);
        addBtn.dataset.lifecycleId = lifecycle.id;
        addBtn.dataset.lifecycleTimeListAdd = control.name;
        addBtn.textContent = '+';
        header.appendChild(text);
        header.appendChild(addBtn);
        label.appendChild(header);

        const list = document.createElement('div');
        list.className = 'lifecycle-time-list';
        const times = Array.isArray(value) && value.length ? value : [''];
        times.forEach((time, index) => {
          list.appendChild(createLifecycleTimeListRow(
            lifecycle.id,
            control.name,
            control.label || control.name,
            time,
            index
          ));
        });
        label.appendChild(list);
        grid.appendChild(label);
        continue;
      }
      const input = document.createElement('input');
      input.dataset.lifecycleId = lifecycle.id;
      input.dataset.lifecycleControl = control.name;
      input.type = control.type === 'checkbox' ? 'checkbox' : (control.type === 'time' ? 'text' : control.type);
      if (control.type === 'time') {
        input.inputMode = 'numeric';
        input.placeholder = 'HH:mm';
        input.pattern = '^\\d{1,2}:\\d{2}$';
      }
      if (control.min != null) input.min = String(control.min);
      if (control.max != null) input.max = String(control.max);
      if (control.type === 'checkbox') {
        label.className = 'checkbox-field';
        input.checked = Boolean(value);
        label.appendChild(input);
        const text = document.createElement('span');
        text.textContent = control.label || control.name;
        label.appendChild(text);
      } else {
        label.textContent = control.label || control.name;
        input.value = value == null ? '' : String(value);
        label.appendChild(input);
      }
      grid.appendChild(label);
    }
    section.appendChild(grid);
    root.appendChild(section);
  }
}

function lifecycleControlFor(tab, lifecycleId, controlName, fallbackType = 'text') {
  if (tab?.dataSources) tab = selectedSourceView(tab);
  if (!tab) return {};
  const lifecycle = (lifecycleUiByTab[tab?.id] || []).find((item) => item.id === lifecycleId);
  return (lifecycle?.controls || []).find((item) => item.name === controlName) || { name: controlName, type: fallbackType };
}

function writeLifecycleSettings(tab, lifecycleId, controlName, value) {
  if (tab?.dataSources) tab = selectedSourceView(tab);
  if (!tab) return;
  const control = lifecycleControlFor(tab, lifecycleId, controlName);
  const settings = lifecycleSettingsFor(tab, lifecycleId);
  settings[controlName] = normalizeLifecycleControlValue(control, value);
  persistUiState();
  if (typeof window.appBridge?.updateDataSourceLifecycleSettings !== 'function') return;
  window.appBridge.updateDataSourceLifecycleSettings({
    tabId: tab.tabId,
    dataSourceId: tab.id,
    lifecycleId,
    values: { ...settings },
    tabs: state.tabs,
    runningTabIds: runningTabIds()
  }).then((response) => {
    updateLifecycleUiFromResponse(response);
    renderDataSourceLifecycleControls(activeTab());
  }).catch((err) => console.warn('Failed to update datasource lifecycle settings', err));
}

function readTimeListInputs(tab, lifecycleId, controlName) {
  return Array.from(document.querySelectorAll(
    `input[data-lifecycle-id="${lifecycleId}"][data-lifecycle-control="${controlName}"][data-lifecycle-time-list-index]`
  )).map((input) => input.value);
}

function persist() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (persistInFlight) {
    persistQueued = true;
    return;
  }

  persistInFlight = true;
  persistQueued = false;
  lastPersistStartedAt = Date.now();
  const start = performance.now();
  window.appBridge.saveState({
    activeTabId: state.activeTabId,
    tabs: state.tabs
  }).catch((err) => {
    console.warn('Failed to persist dashboard state', err);
  }).finally(() => {
    profileDuration('persist:saveState', start, {
      tabs: state.tabs.length,
      historyPoints: Object.values(state.historyBySource || {}).reduce((acc, rows) => acc + (Array.isArray(rows) ? rows.length : 0), 0)
    });
    persistInFlight = false;
    if (persistQueued) schedulePersist(500);
  });
}

function schedulePersist(delayMs = 1500) {
  const elapsed = Date.now() - lastPersistStartedAt;
  const effectiveDelay = elapsed > 30000 ? 0 : delayMs;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persist();
  }, effectiveDelay);
}

function saveRawSnapshotDeferred(payload) {
  if (typeof window.appBridge.saveRawSnapshot !== 'function') return;
  setTimeout(() => {
    const start = performance.now();
    window.appBridge.saveRawSnapshot(payload)
      .then(() => profileDuration('rawSnapshot:save', start, {
        tabId: payload?.tab?.id,
        providerKey: payload?.tab?.providerKey
      }))
      .catch((err) => console.warn('Failed to save raw snapshot', err));
  }, 750);
}

function persistUiState() {
  if (typeof window.appBridge.saveUiState === 'function') {
    window.appBridge.saveUiState({
      activeTabId: state.activeTabId,
      tabs: state.tabs
    });
    return;
  }
  persist();
}

function schedulePersistUiState(delayMs = 250) {
  if (persistUiTimer) clearTimeout(persistUiTimer);
  persistUiTimer = setTimeout(() => {
    persistUiTimer = null;
    persistUiState();
  }, delayMs);
}

function tabSupportsHistorySnapshots(tab) {
  if (!tab || !Array.isArray(tab.widgets)) return false;
  return tab.widgets.some((widget) => {
    const type = String(widget?.type || '');
    const definition = getWidgetDefinition(type);
    return Boolean(definition) && ((definition.mode || 'timeseries') !== 'table' || Boolean(definition.requiresHistory));
  });
}

function ensureTabHistoryPolicy(tab) {
  if (tab?.dataSources) {
    for (const source of tab.dataSources) ensureTabHistoryPolicy(sourceView(tab, source, getWidgetDefinition));
    return;
  }
  if (!tab?.id) return;
  if (!tabSupportsHistorySnapshots(tab)) {
    state.historyBySource[tab.id] = [];
    flowTapeHistoryBySource.delete(tab.id);
    return;
  }
  if (!Array.isArray(state.historyBySource[tab.id])) state.historyBySource[tab.id] = [];
}

function normalizeProviderConfig(providerConfig = {}) {
  if (providerConfig.saveRawSnapshots == null) providerConfig.saveRawSnapshots = true;
  if (providerConfig.compactHistorySnapshots == null) providerConfig.compactHistorySnapshots = true;
  return providerConfig;
}

function shouldSaveRawSnapshots(tab) {
  return tab?.providerConfig?.saveRawSnapshots !== false;
}

function shouldCompactHistorySnapshots(tab) {
  return tab?.providerConfig?.compactHistorySnapshots !== false;
}

function updateProviderConfigVisibility(providerKey) {
  document.querySelectorAll('[data-provider-setting]').forEach((node) => {
    const allowed = String(node.dataset.providerSetting || '')
      .split(/\s+/)
      .filter(Boolean);
    node.hidden = !allowed.includes(providerKey);
  });
}

function trimHistoryForTab(tab) {
  if (!tab?.id || !Array.isArray(state.historyBySource[tab.id])) return;
  if (!shouldCompactHistorySnapshots(tab)) return;
  state.historyBySource[tab.id] = state.historyBySource[tab.id].map((snapshot) => trimSnapshotForWidgets(snapshot, tab));
}

function applyTabToForm(tab) {
  const flow = tab?.dataSources.find((source) => ['tape-contract', 'local-tape-dumps'].includes(source.providerKey));
  $('flowDataSourceField').hidden = !flow;
  $('flowDataSource').value = flow?.providerKey || 'tape-contract';
  const select = $('dataSourceSelect');
  select.replaceChildren();
  for (const source of tab?.dataSources || []) {
    const option = document.createElement('option');
    option.value = source.id;
    option.textContent = DATA_SOURCE_LABELS[source.providerKey] || source.providerKey;
    select.appendChild(option);
  }
  tab = selectedSourceView(tab);
  select.value = tab?.id || '';
  select.disabled = !tab;
  $('dataSourceConfig').querySelectorAll('input').forEach((input) => { input.disabled = !tab; });
  updateProviderConfigVisibility(tab?.providerKey || '');
  for (const id of ['saveRawSnapshots', 'compactHistorySnapshots']) {
    $(id).closest('label').hidden = !tab || tab.providerKey === 'local-tape-dumps';
  }
  showSourceStatuses();
  if (!tab) { renderDataSourceLifecycleControls(null); return; }
  tab.providerConfig = normalizeProviderConfig(tab.providerConfig || {});
  updateProviderConfigVisibility(tab.providerKey);
  $('apiBase').value = tab.providerConfig.apiBase || '';
  $('ticker').value = tab.providerConfig.ticker || '';
  $('root').value = tab.providerConfig.root || '';
  $('expiryStart').value = tab.providerConfig.expiryStart || tab.providerConfig.expiry || defaultExpiry();
  $('expiryEnd').value = tab.providerConfig.expiryEnd || '';
  $('yahooSymbol').value = tab.providerConfig.yahooSymbol || '';
  $('pollSec').value = String(tab.providerConfig.pollSec ?? 5);
  $('keepPoints').value = String(tab.providerConfig.keepPoints ?? 200);
  $('saveRawSnapshots').checked = shouldSaveRawSnapshots(tab);
  $('compactHistorySnapshots').checked = shouldCompactHistorySnapshots(tab);
  for (const [id, key] of Object.entries(tapeDumpFields)) $(id).value = tab.providerConfig[key] || '';
  renderDataSourceLifecycleControls(tab);
}

function readFormToTab(tab) {
  tab = selectedSource(tab);
  if (!tab) return;
  const providerKey = tab.providerKey;
  if (providerKey === 'local-tape-dumps') {
    tab.providerConfig = Object.fromEntries(Object.entries(tapeDumpFields).map(([id, key]) => [key, $(id).value.trim()]));
    return;
  }
  const nextConfig = {
    ...(tab.providerConfig || {}),
    saveRawSnapshots: $('saveRawSnapshots').checked,
    compactHistorySnapshots: $('compactHistorySnapshots').checked
  };
  Object.assign(nextConfig, { pollSec: Number($('pollSec').value) || 5, keepPoints: Number($('keepPoints').value) || 200 });
  if (providerKey === 'tradingview') {
    Object.assign(nextConfig, {
      apiBase: $('apiBase').value.trim(),
      ticker: $('ticker').value.trim(),
      root: $('root').value.trim(),
      expiryStart: $('expiryStart').value.trim(),
      expiryEnd: $('expiryEnd').value.trim(),
      yahooSymbol: $('yahooSymbol').value.trim(),
      pollSec: Number($('pollSec').value) || 5,
      keepPoints: Number($('keepPoints').value) || 200
    });
  } else if (providerKey === 'tape-contract') {
    Object.assign(nextConfig, {
      root: $('root').value.trim(),
      pollSec: Number($('pollSec').value) || 5,
      keepPoints: Number($('keepPoints').value) || 200
    });
  }
  tab.providerConfig = normalizeProviderConfig(nextConfig);
  updateProviderConfigVisibility(providerKey);
}

function renderTabs() {
  const tabsRoot = $('tabs');
  const scrollLeft = tabsRoot.scrollLeft;
  const previousActiveTabId = tabsRoot.querySelector('.tab.active')?.dataset.tabId;
  tabsRoot.innerHTML = '';
  let activeTabItem;

  for (const tab of state.tabs) {
    const item = document.createElement('div');
    const isActive = tab.id === state.activeTabId;
    item.className = isActive ? 'tab active' : 'tab';
    if (isActive) activeTabItem = item;
    item.draggable = true;
    item.dataset.tabId = tab.id;

    const btn = document.createElement('button');
    btn.className = 'tab-title';
    btn.textContent = tab.title;
    btn.onclick = () => {
      state.activeTabId = tab.id;
      applyTabToForm(tab);
      renderTabs();
      renderWidgets();
      setStatus(tabStatus[tab.id] || 'ready');
      updatePollingControlsForActiveTab();
      renderDataSourceLifecycleControls(tab);
      persistUiState();
    };
    item.addEventListener('contextmenu', (evt) => {
      evt.preventDefault();
      showTabContextMenu(tab.id, evt.clientX, evt.clientY);
    });
    item.addEventListener('dragstart', (evt) => {
      draggedTabId = tab.id;
      item.classList.add('is-dragging');
      if (evt.dataTransfer) {
        evt.dataTransfer.effectAllowed = 'move';
        evt.dataTransfer.setData('text/plain', tab.id);
      }
    });
    item.addEventListener('dragend', () => {
      draggedTabId = null;
      item.classList.remove('is-dragging');
      tabsRoot.querySelectorAll('.tab.is-drag-over').forEach((node) => node.classList.remove('is-drag-over'));
    });
    item.addEventListener('dragover', (evt) => {
      if (!draggedTabId || draggedTabId === tab.id) return;
      evt.preventDefault();
      item.classList.add('is-drag-over');
      if (evt.dataTransfer) evt.dataTransfer.dropEffect = 'move';
    });
    item.addEventListener('dragleave', () => {
      item.classList.remove('is-drag-over');
    });
    item.addEventListener('drop', (evt) => {
      evt.preventDefault();
      item.classList.remove('is-drag-over');
      const fromTabId = draggedTabId || evt.dataTransfer?.getData('text/plain');
      if (!fromTabId || fromTabId === tab.id) return;

      const fromIdx = state.tabs.findIndex((x) => x.id === fromTabId);
      const toIdx = state.tabs.findIndex((x) => x.id === tab.id);
      if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;

      const [moved] = state.tabs.splice(fromIdx, 1);
      const insertAt = fromIdx < toIdx ? toIdx - 1 : toIdx;
      state.tabs.splice(insertAt, 0, moved);
      renderTabs();
      persistUiState();
    });

    item.appendChild(btn);
    tabsRoot.appendChild(item);
  }

  tabsRoot.scrollLeft = scrollLeft;
  if (activeTabItem && previousActiveTabId !== state.activeTabId) {
    const viewport = tabsRoot.getBoundingClientRect();
    const active = activeTabItem.getBoundingClientRect();
    if (active.left < viewport.left) {
      tabsRoot.scrollLeft += active.left - viewport.left;
    } else if (active.right > viewport.right) {
      tabsRoot.scrollLeft += active.right - viewport.right;
    }
  }
}

function hideTabContextMenu() {
  const menu = $('tabContextMenu');
  menu.hidden = true;
  tabContextTargetId = null;
}

function showTabContextMenu(tabId, x, y) {
  const menu = $('tabContextMenu');
  tabContextTargetId = tabId;
  menu.hidden = false;
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  $('tabDeleteAction').disabled = state.tabs.length <= 1;
}

function deleteTabById(tabId) {
  if (!tabId || state.tabs.length <= 1) return;

  const idx = state.tabs.findIndex((x) => x.id === tabId);
  if (idx === -1) return;

  for (const source of state.tabs[idx].dataSources || []) {
    stopTabPolling(source.id);
    invalidateSource(source.id);
    delete state.historyBySource[source.id];
    flowTapeHistoryBySource.delete(source.id);
    latestBySource.delete(source.id);
    delete tabStatus[source.id];
  }
  for (const widget of state.tabs[idx].widgets || []) clearWidgetData(tabId, widget.id);
  selectedSourceByTab.delete(tabId);
  state.tabs.splice(idx, 1);
  delete tabStatus[tabId];
  mcpRuntimeStore.clearTab(tabId);

  if (state.activeTabId === tabId) {
    const next = state.tabs[idx] || state.tabs[idx - 1] || state.tabs[0];
    state.activeTabId = next?.id || null;
  }

  if (state.activeTabId) applyTabToForm(activeTab());
  renderTabs();
  renderWidgets();
  setStatus(tabStatus[state.activeTabId] || 'ready');
  updatePollingControlsForActiveTab();
  syncDataSourcesToMain().catch((err) => console.warn('Failed to sync deleted datasource', err));
  persistUiState();
}

function renameTabById(tabId, nextTitleRaw) {
  const tab = state.tabs.find((x) => x.id === tabId);
  if (!tab) return;
  const trimmed = String(nextTitleRaw || '').trim();
  if (!trimmed) return;
  tab.title = trimmed;
  renderTabs();
  persistUiState();
}

function openRenameTabModal(tabId) {
  const tab = state.tabs.find((x) => x.id === tabId);
  if (!tab) return;
  renameTargetTabId = tabId;
  $('renameTabInput').value = tab.title;
  $('renameTabModal').hidden = false;
  $('renameTabInput').focus();
  $('renameTabInput').select();
}

function closeRenameTabModal() {
  $('renameTabModal').hidden = true;
  renameTargetTabId = null;
}

function destroyCharts() {
  chartGeneration += 1;
  chartCreations.clear();
  for (const { client, request } of flowSeriesBySource.values()) {
    request?.abort();
    client.destroy();
  }
  flowSeriesBySource.clear();
  for (const { chart, definition, widget, eventPort, flowTapeRefresh } of chartInstances.values()) {
    flowTapeRefresh?.abort();
    if (chart && typeof chart.destroy === 'function') chart.destroy();
    eventPort?.destroy?.();
    if (typeof definition?.destroy === 'function') {
      const target = document.getElementById(`widget-body-${widget.id}`);
      if (target) definition.destroy(target);
    }
  }
  chartInstances.clear();
}

function widgetDataKey(tabId, widgetId) {
  return `${tabId || ''}:${widgetId || ''}`;
}

function publishWidgetData(tabId, widgetId, data, sourceSnapshotTime = null) {
  if (!tabId || !widgetId) return;
  const tab = state.tabs.find((item) => item.id === tabId) || null;
  const widget = tab?.widgets?.find((item) => item.id === widgetId) || null;
  const definition = widget ? getWidgetDefinition(widget.type) : null;
  const output = {
    ...data,
    tabId,
    widgetId,
    updatedAt: new Date().toISOString()
  };
  widgetDataStore.set(widgetDataKey(tabId, widgetId), output);
  mcpRuntimeStore.set(tabId, widgetId, {
    kind: 'table',
    mode: 'table',
    type: data?.type || null,
    status: data?.status || 'ok',
    title: data?.title || null,
    sourceSnapshotTime,
    output
  });
  widgetDataPublishBus.publish({
    tab,
    widget,
    definition,
    output,
    sourceSnapshotTime
  });
}

function clearWidgetData(tabId, widgetId) {
  if (!tabId || !widgetId) return;
  widgetDataStore.delete(widgetDataKey(tabId, widgetId));
  mcpRuntimeStore.clear(tabId, widgetId);
}

function publishMcpWidgetRuntimeData(tabId, widgetId, data) {
  if (!tabId || !widgetId) return;
  mcpRuntimeStore.set(tabId, widgetId, data);
}

function chartRuntimeDataForWidget(tabId, widgetId) {
  const tab = activeTab();
  if (!tab || tab.id !== tabId || !widgetId) return null;
  const entry = chartInstances.get(widgetId);
  if (!entry?.chart || entry.mode === 'table') return null;
  const history = widgetHistory(tab, entry.widget);
  const latest = widgetLatest(tab, entry.widget);
  return createChartRuntimeData({
    widget: entry.widget,
    definition: entry.definition,
    labels: entry.chart?.data?.labels || [],
    datasets: entry.chart?.data?.datasets || [],
    title: entry.chart?.options?.plugins?.title?.text || '',
    historyLength: history.length,
    sourceSnapshotTime: latest?.time || null
  });
}

function runtimeDataForWidget(tabId, widgetId) {
  return mcpRuntimeStore.get(tabId, widgetId) || chartRuntimeDataForWidget(tabId, widgetId);
}

function dashboardRuntimeSnapshot() {
  return createDashboardRuntimeSnapshot({
    state,
    widgetDefinitions,
    getRuntimeData: runtimeDataForWidget
  });
}

function bindMcpRuntimeBridge() {
  if (typeof window.appBridge?.onMcpRuntimeStateRequest !== 'function') return;
  window.appBridge.onMcpRuntimeStateRequest((message) => {
    const requestId = message?.requestId;
    if (!requestId) return;
    try {
      window.appBridge.sendMcpRuntimeStateResponse({
        requestId,
        payload: dashboardRuntimeSnapshot()
      });
    } catch (err) {
      window.appBridge.sendMcpRuntimeStateResponse({
        requestId,
        error: err?.message || String(err)
      });
    }
  });
}

function bindWidgetEventSubscribers() {
  activateAppPlugins(appPluginManifests, {
    eventBus: widgetEventBus,
    widgetDataEvents: widgetDataPublishBus,
    getWidgetDefinition,
    appBridge: window.appBridge,
    clipboard: {
      writeText: (text) => navigator.clipboard.writeText(text)
    },
    setStatus
  });
}

function readWidgetDataByType(tab, type) {
  if (!tab || !type) return [];
  return (tab.widgets || [])
    .filter((widget) => widget.type === type)
    .map((widget) => widgetDataStore.get(widgetDataKey(tab.id, widget.id)))
    .filter(Boolean);
}

function getHiddenSnapshotSeriesLabels(widget) {
  const hidden = widget?.config?.hiddenSnapshotSeriesLabels;
  return Array.isArray(hidden) ? hidden.filter((label) => typeof label === 'string' && label.trim()) : [];
}

function getSelectedHistorySnapshotTimes(widget) {
  const selected = widget?.config?.historySnapshotTimes;
  if (!Array.isArray(selected)) return [];
  return selected
    .map((value) => String(value || '').trim())
    .filter(Boolean);
}

function shouldUseCommonHistoryStrikeRange(widget) {
  return widget?.config?.commonHistoryStrikeRange === true;
}

function shouldHideCurrentSnapshotSeries(widget) {
  return widget?.config?.hideCurrentSnapshotSeries === true;
}

function formatSnapshotOptionLabel(snapshot, idxFromEnd) {
  const dt = new Date(snapshot?.time || 0);
  const isValid = !Number.isNaN(dt.getTime());
  const timeText = isValid ? dt.toLocaleString() : String(snapshot?.time || `Snapshot ${idxFromEnd}`);
  return idxFromEnd > 0 ? `${timeText} (-${idxFromEnd})` : timeText;
}

function historyOptionId(widgetId, time, idx) {
  return `history-${widgetId}-${String(time).replace(/[^a-zA-Z0-9_-]/g, '-')}-${idx}`;
}

function collectHistoricalComparisons(history, widget) {
  const selectedTimes = getSelectedHistorySnapshotTimes(widget);
  const selectedSet = new Set(selectedTimes);
  if (!selectedSet.size || !Array.isArray(history) || history.length < 2) return [];

  const latest = history[history.length - 1];
  const useHistoryColors = selectedTimes.length > 1;
  const colorByTime = new Map(selectedTimes.map((time, idx) => [time, useHistoryColors ? historySnapshotColor(idx) : null]));
  const out = [];
  for (let idx = history.length - 2; idx >= 0; idx -= 1) {
    const snapshot = history[idx];
    const time = String(snapshot?.time || '');
    if (!selectedSet.has(time)) continue;
    const idxFromEnd = Math.max(1, history.length - 1 - idx);
    out.push({
      snapshot,
      time,
      idxFromEnd,
      label: formatSnapshotOptionLabel(snapshot, idxFromEnd),
      historyColor: colorByTime.get(time) || null,
      isLatestDuplicate: snapshot === latest
    });
  }
  return out.filter((item) => !item.isLatestDuplicate);
}

function updateWidgetHistoryControls(root, tab) {
  const widget = tab.widgets.find((w) => w.id === historySidecarWidgetId);
  const history = widgetHistory(tab, widget);
  const latest = history.at(-1) || null;
  const latestTime = String(latest?.time || '');
  const hasComparableHistory = history.length > 1;
  root.querySelectorAll('[data-widget-history-toggle-widget-id]').forEach((toggle) => {
    const target = tab.widgets.find((w) => w.id === toggle.dataset.widgetHistoryToggleWidgetId);
    const available = widgetHistory(tab, target).length > 1;
    toggle.disabled = !available;
    toggle.classList.toggle('is-empty', !available);
  });

  const sidecar = root.querySelector('[data-history-sidecar]');
  const sidecarBody = root.querySelector('[data-history-sidecar-body]');
  const sidecarTitle = root.querySelector('[data-history-sidecar-title]');
  const sidecarClose = root.querySelector('[data-history-sidecar-close]');
  const sidecarDelete = root.querySelector('[data-history-sidecar-delete]');

  if (!sidecar || !sidecarBody || !sidecarTitle || !sidecarClose || !sidecarDelete) return;

  if (!hasComparableHistory || !widget || !String(widget?.type || '').startsWith('ndate-skew-')) {
    sidecar.hidden = true;
    sidecarBody.innerHTML = '';
    sidecarTitle.textContent = 'history';
    sidecarDelete.disabled = true;
    return;
  }

  widget.config ||= {};
  const selectedHistoryTimes = getSelectedHistorySnapshotTimes(widget).filter((time) => time !== latestTime);
  const selectedTimes = new Set(selectedHistoryTimes);
  const commonRangeChecked = shouldUseCommonHistoryStrikeRange(widget) ? ' checked' : '';
  const hideCurrentChecked = shouldHideCurrentSnapshotSeries(widget) ? ' checked' : '';
  const selectedColorByTime = new Map();
  if (selectedHistoryTimes.length > 1) {
    selectedHistoryTimes.forEach((time, idx) => selectedColorByTime.set(time, historySnapshotColor(idx)));
  }
  const optionsHtml = [];
  for (let idx = history.length - 2; idx >= 0; idx -= 1) {
    const snapshot = history[idx];
    const time = String(snapshot?.time || '');
    if (!time) continue;
    const idxFromEnd = history.length - 1 - idx;
    const selected = selectedTimes.has(time) ? ' checked' : '';
    const optionId = historyOptionId(widget.id, time, idxFromEnd);
    const historyColor = selectedColorByTime.get(time);
    const colorStyle = historyColor ? ` style="--history-color: ${historyColor}"` : '';
    const swatch = historyColor ? '<span class="widget-history-swatch" aria-hidden="true"></span>' : '';
    optionsHtml.push(`
      <label class="widget-history-option${historyColor ? ' is-colored' : ''}" for="${optionId}"${colorStyle}>
        <input id="${optionId}" type="checkbox" value="${time}"${selected} data-widget-history-option-widget-id="${widget.id}" />
        ${swatch}
        <span>${formatSnapshotOptionLabel(snapshot, idxFromEnd)}</span>
      </label>
    `);
  }

  sidecarTitle.textContent = `history • ${widget.title || widget.type}`;
  sidecarBody.innerHTML = optionsHtml.length
    ? `<label class="widget-history-option widget-history-setting">
        <input type="checkbox"${commonRangeChecked} data-widget-history-common-range-widget-id="${widget.id}" />
        <span>common strike range</span>
      </label>
      <label class="widget-history-option widget-history-setting">
        <input type="checkbox"${hideCurrentChecked} data-widget-history-hide-current-widget-id="${widget.id}" />
        <span>hide current</span>
      </label>${optionsHtml.join('')}`
    : '<div class="widget-history-empty">no history</div>';
  sidecar.hidden = false;
  sidecarClose.disabled = false;
  sidecarDelete.disabled = optionsHtml.length === 0;
}

function syncHiddenSnapshotSeriesLabels(widget, chart) {
  if (!widget || !chart) return;
  widget.config ||= {};
  const hiddenLabels = chart.data.datasets
    .filter((dataset, idx) => !chart.isDatasetVisible(idx))
    .map((dataset, idx) => dataset?.label || `Series ${idx + 1}`);
  widget.config.hiddenSnapshotSeriesLabels = hiddenLabels;
}

function applyHiddenSnapshotSeriesLabels(widget, chart) {
  if (!widget || !chart) return;
  const hiddenLabels = new Set(getHiddenSnapshotSeriesLabels(widget));
  chart.data.datasets.forEach((dataset, idx) => {
    const label = dataset?.label || `Series ${idx + 1}`;
    chart.setDatasetVisibility(idx, !hiddenLabels.has(label));
  });
}

function isNDateSnapshotWidget(widget, definition) {
  return (definition?.mode || 'timeseries') === 'snapshot-series'
    && String(widget?.type || definition?.type || '').startsWith('ndate-');
}

function ensureSingleNDateSnapshotSeriesVisible(widget, definition, chart, baseDatasetsCount) {
  if (!isNDateSnapshotWidget(widget, definition) || !chart || baseDatasetsCount !== 1) return;
  const dataset = chart.data.datasets?.[0];
  if (!dataset) return;

  chart.setDatasetVisibility(0, true);
  chart.options.plugins.legend.display = true;

  const label = dataset?.label || 'Series 1';
  const hiddenLabels = getHiddenSnapshotSeriesLabels(widget).filter((hiddenLabel) => hiddenLabel !== label);
  widget.config ||= {};
  widget.config.hiddenSnapshotSeriesLabels = hiddenLabels;
}

function syncLinkedHistoryVisibility(chart) {
  if (!chart) return;
  chart.data.datasets.forEach((dataset, idx) => {
    if (!Array.isArray(dataset?.linkedHistoryIndices) || !dataset.linkedHistoryIndices.length) return;
    const baseVisible = chart.isDatasetVisible(idx);
    dataset.linkedHistoryIndices.forEach((linkedIdx) => {
      if (!Number.isInteger(linkedIdx)) return;
      if (linkedIdx < 0 || linkedIdx >= chart.data.datasets.length) return;
      chart.setDatasetVisibility(linkedIdx, baseVisible);
    });
  });
}

function sortChartLabels(labels, referenceLabels = []) {
  const uniqueLabels = Array.from(new Set((labels || []).map((label) => String(label))));
  const numeric = uniqueLabels.every((label) => Number.isFinite(Number(label)));
  if (!numeric) return uniqueLabels.sort((a, b) => a.localeCompare(b));

  const reference = (referenceLabels || []).map(Number).filter(Number.isFinite);
  const descending = reference.length >= 2 && reference[0] > reference[reference.length - 1];
  return uniqueLabels.sort((a, b) => descending ? Number(b) - Number(a) : Number(a) - Number(b));
}

function numericRangeForDataset(labels, data) {
  let min = Infinity;
  let max = -Infinity;
  (labels || []).forEach((label, idx) => {
    const x = Number(label);
    const y = Array.isArray(data) ? data[idx] : null;
    if (!Number.isFinite(x) || !Number.isFinite(Number(y))) return;
    min = Math.min(min, x);
    max = Math.max(max, x);
  });
  return min <= max ? { min, max } : null;
}

function commonNumericRange(seriesSpecs) {
  const ranges = (seriesSpecs || [])
    .map((spec) => numericRangeForDataset(spec?.labels, spec?.data))
    .filter(Boolean);
  if (ranges.length < 2) return null;

  const min = Math.max(...ranges.map((range) => range.min));
  const max = Math.min(...ranges.map((range) => range.max));
  return min <= max ? { min, max } : null;
}

function outerNumericRange(seriesSpecs) {
  const ranges = (seriesSpecs || [])
    .map((spec) => numericRangeForDataset(spec?.labels, spec?.data))
    .filter(Boolean);
  if (!ranges.length) return null;

  const min = Math.min(...ranges.map((range) => range.min));
  const max = Math.max(...ranges.map((range) => range.max));
  return min <= max ? { min, max } : null;
}

function finiteLabelSetForDataset(labels, data) {
  const out = new Set();
  (labels || []).forEach((label, idx) => {
    const x = Number(label);
    const y = Array.isArray(data) ? data[idx] : null;
    if (Number.isFinite(x) && Number.isFinite(Number(y))) out.add(String(label));
  });
  return out;
}

function commonFiniteLabels(seriesSpecs) {
  const sets = (seriesSpecs || [])
    .map((spec) => finiteLabelSetForDataset(spec?.labels, spec?.data))
    .filter((set) => set.size > 0);
  if (sets.length < 2) return null;

  let common = new Set(sets[0]);
  for (const set of sets.slice(1)) {
    common = new Set([...common].filter((label) => set.has(label)));
  }
  return common.size ? common : null;
}

function labelInRange(label, range) {
  if (!range) return true;
  const numeric = Number(label);
  return Number.isFinite(numeric) && numeric >= range.min && numeric <= range.max;
}

function labelAllowed(label, range = null, allowedLabels = null) {
  if (allowedLabels && !allowedLabels.has(String(label))) return false;
  return labelInRange(label, range);
}

function datasetPointsForLabels(labels, data, pointMeta = [], range = null, allowedLabels = null) {
  const points = [];
  const meta = [];
  (labels || []).forEach((label, idx) => {
    if (!labelAllowed(label, range, allowedLabels)) return;
    const y = Array.isArray(data) ? data[idx] : null;
    if (!Number.isFinite(Number(y))) return;
    points.push({ x: String(label), y });
    meta.push(Array.isArray(pointMeta) ? pointMeta[idx] ?? null : null);
  });
  return { points, meta };
}

function convertDatasetToPointData(dataset, sourceLabels, range = null, allowedLabels = null) {
  const { points, meta } = datasetPointsForLabels(sourceLabels, dataset?.data, dataset?.pointMeta, range, allowedLabels);
  return {
    ...dataset,
    data: points,
    pointMeta: Array.isArray(dataset?.pointMeta) ? meta : dataset?.pointMeta
  };
}

function mergeChartOptions(target, source) {
  if (!target || !source || typeof source !== 'object') return;
  for (const [key, value] of Object.entries(source)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      target[key] ||= {};
      mergeChartOptions(target[key], value);
    } else {
      target[key] = value;
    }
  }
}

async function ensureWidgetChartEntry(widget) {
  if (chartCreations.has(widget.id)) return chartCreations.get(widget.id);
  const pending = createWidgetChartEntry(widget);
  chartCreations.set(widget.id, pending);
  try { return await pending; }
  finally { if (chartCreations.get(widget.id) === pending) chartCreations.delete(widget.id); }
}

async function createWidgetChartEntry(widget) {
  const generation = chartGeneration;
  const definition = getWidgetDefinition(widget?.type);
  if (!widget?.id || !definition || widget.collapsed) return null;
  if ((definition.mode || 'timeseries') === 'table') return chartInstances.get(widget.id) || null;
  const existing = chartInstances.get(widget.id);
  if (existing?.chart) return existing;

  const host = document.getElementById(`chart-${widget.id}`);
  if (!host) return null;

  const eventPort = Array.isArray(definition.eventContracts) && definition.eventContracts.length
    ? widgetEventBus.registerSource({
      tabId: activeTab()?.id || null,
      widgetId: widget.id,
      widgetType: widget.type,
      contracts: definition.eventContracts
    })
    : null;
  const chart = await createWidgetChartForDefinition(host, definition, {
    eventPort,
    onLegendVisibilityChange: () => {
      if (!['snapshot-series', 'timeseries-custom'].includes(definition.mode || 'timeseries')) return;
      syncHiddenSnapshotSeriesLabels(widget, chart);
      persistUiState();
    }
  });
  if (!chart || generation !== chartGeneration || !host.isConnected) {
    chart?.destroy?.();
    eventPort?.destroy();
    return null;
  }
  const entry = {
    chart,
    mode: definition.mode || 'timeseries',
    metric: definition.metric,
    definition,
    widget,
    eventPort
  };
  chartInstances.set(widget.id, entry);
  return entry;
}

function destroyWidgetChartEntry(widgetId) {
  const entry = chartInstances.get(widgetId);
  if (!entry) return;
  if (entry.mode === 'table') return;
  entry.flowTapeRefresh?.abort();
  if (entry.chart && typeof entry.chart.destroy === 'function') entry.chart.destroy();
  entry.eventPort?.destroy?.();
  chartInstances.delete(widgetId);
}

function updateWidgetCollapsedCard(card, widget) {
  card.classList.toggle('widget-card-collapsed', Boolean(widget.collapsed));
  const handle = card.querySelector('[data-widget-collapse-handle]');
  if (handle) {
    handle.setAttribute('aria-expanded', widget.collapsed ? 'false' : 'true');
    handle.setAttribute('title', `Double-click to ${widget.collapsed ? 'expand' : 'collapse'}`);
  }
}

async function renderWidgets() {
  const profileStart = performance.now();
  disposeWidgetGridLayout?.();
  disposeWidgetGridLayout = null;
  destroyCharts();
  const tab = activeTab();
  const renderTabId = tab?.id || null;
  const renderGeneration = chartGeneration;
  const root = $('widgetsRoot');

  if (!tab) {
    root.innerHTML = '<p>No active tab.</p>';
    return;
  }

  const grid = document.createElement('div');
  grid.className = 'widget-grid';

  for (const widget of tab.widgets) {
    const definition = getWidgetDefinition(widget.type);
    if (!definition) continue;

    if (migrateDailyPriceWidgetConfig(widget)) persistUiState();
    if (migrateMultiExpirySkewConfig(widget)) persistUiState();
    if (definition.defaultConfig) {
      widget.config ||= {};
      Object.entries(definition.defaultConfig).forEach(([k, v]) => {
        if (widget.config[k] == null) widget.config[k] = v;
      });
    }
    normalizeWidgetPluginConfig(widget, appPluginManifests);

    grid.appendChild(createWidgetCard(widget, definition, {
      widgetExtensions: applicableWidgetExtensions(appPluginManifests, widget, definition),
      archive: widgetProviderKey(tab, definition) === 'local-tape-dumps'
    }));
  }

  const sidecar = document.createElement('aside');
  sidecar.className = 'widgets-history-sidecar';
  sidecar.setAttribute('data-history-sidecar', 'true');
  sidecar.hidden = true;
  sidecar.innerHTML = `
    <div class="widgets-history-sidecar-header">
      <span data-history-sidecar-title>history</span>
      <div class="widgets-history-sidecar-actions">
        <button type="button" class="btn widgets-history-sidecar-delete" data-history-sidecar-delete>delete unselected</button>
        <button type="button" class="btn btn-icon widgets-history-sidecar-close" data-history-sidecar-close aria-label="Close history panel">✕</button>
      </div>
    </div>
    <div class="widgets-history-sidecar-body" data-history-sidecar-body></div>
  `;

  root.replaceChildren(sidecar, grid);
  disposeWidgetGridLayout = mountWidgetGridLayout(grid);

  for (const widget of tab.widgets) {
    const definition = getWidgetDefinition(widget.type);
    if (!definition) continue;

    if ((definition.mode || 'timeseries') === 'table') {
      const eventPort = Array.isArray(definition.eventContracts) && definition.eventContracts.length
        ? widgetEventBus.registerSource({
          tabId: tab.id,
          widgetId: widget.id,
          widgetType: widget.type,
          contracts: definition.eventContracts
        })
        : null;
      chartInstances.set(widget.id, {
        chart: null,
        mode: 'table',
        metric: null,
        definition,
        widget,
        eventPort
      });
      continue;
    }

    await ensureWidgetChartEntry(widget);
    if (!isActiveTabId(renderTabId) || renderGeneration !== chartGeneration) return;
  }

  root.querySelectorAll('[data-widget-id]').forEach((btn) => {
    btn.addEventListener('click', (evt) => {
      const wid = evt.target.getAttribute('data-widget-id');
      tab.widgets = tab.widgets.filter((w) => w.id !== wid);
      clearWidgetData(tab.id, wid);
      ensureTabHistoryPolicy(tab);
      renderWidgets();
      persistUiState();
    });
  });

  let draggedWidgetId = null;
  const isInteractiveWidgetControl = (node) => Boolean(
    node?.closest?.('input, textarea, select, option, button, [contenteditable="true"], label')
  );

  root.querySelectorAll('.widget-card[data-widget-card-id]').forEach((card) => {
    const cardWidgetId = card.dataset.widgetCardId;
    let canDragWidgetFromHeader = false;

    const setDragEnabled = (enabled) => {
      card.draggable = Boolean(enabled);
      if (enabled) {
        card.removeAttribute('data-drag-disabled');
      } else {
        card.setAttribute('data-drag-disabled', 'true');
      }
    };

    card.addEventListener('focusin', (evt) => {
      if (!isInteractiveWidgetControl(evt.target)) return;
      setDragEnabled(false);
    });

    card.addEventListener('focusout', () => {
      const activeInsideCard = card.contains(document.activeElement);
      if (!activeInsideCard) setDragEnabled(true);
    });

    card.addEventListener('pointerdown', (evt) => {
      canDragWidgetFromHeader = Boolean(evt.target.closest('.widget-title')) && !isInteractiveWidgetControl(evt.target);
      if (isInteractiveWidgetControl(evt.target)) setDragEnabled(false);
    });

    card.addEventListener('pointerup', () => {
      const activeInsideCard = card.contains(document.activeElement);
      if (!activeInsideCard) setDragEnabled(true);
      canDragWidgetFromHeader = false;
    });

    card.addEventListener('pointercancel', () => {
      canDragWidgetFromHeader = false;
    });

    card.querySelector('[data-widget-collapse-handle]')?.addEventListener('dblclick', (evt) => {
      if (isInteractiveWidgetControl(evt.target)) return;
      const target = tab.widgets.find((w) => w.id === cardWidgetId);
      if (!target) return;

      evt.preventDefault();
      target.collapsed = !target.collapsed;
      updateWidgetCollapsedCard(card, target);
      if (target.collapsed) {
        destroyWidgetChartEntry(target.id);
      } else {
        ensureWidgetChartEntry(target)
          .then(() => refreshWidget(target.id, { refreshDependents: false }))
          .catch((err) => console.error('Failed to expand widget chart', err));
      }
      persistUiState();
    });

    card.addEventListener('dragstart', (evt) => {
      if (isInteractiveWidgetControl(evt.target) || !canDragWidgetFromHeader) {
        evt.preventDefault();
        return;
      }
      draggedWidgetId = cardWidgetId;
      card.classList.add('is-dragging');
      evt.dataTransfer.effectAllowed = 'move';
      evt.dataTransfer.setData('text/plain', cardWidgetId);
    });

    card.addEventListener('dragend', () => {
      draggedWidgetId = null;
      canDragWidgetFromHeader = false;
      card.classList.remove('is-dragging');
      root.querySelectorAll('.widget-card.drag-over').forEach((x) => x.classList.remove('drag-over'));
      if (!card.contains(document.activeElement)) setDragEnabled(true);
    });

    card.addEventListener('dragover', (evt) => {
      evt.preventDefault();
      evt.dataTransfer.dropEffect = 'move';
      if (draggedWidgetId && draggedWidgetId !== cardWidgetId) card.classList.add('drag-over');
    });

    card.addEventListener('dragleave', () => {
      card.classList.remove('drag-over');
    });

    card.addEventListener('drop', (evt) => {
      evt.preventDefault();
      card.classList.remove('drag-over');

      const fromId = draggedWidgetId || evt.dataTransfer.getData('text/plain');
      const toId = cardWidgetId;
      if (!fromId || !toId || fromId === toId) return;

      const fromIdx = tab.widgets.findIndex((w) => w.id === fromId);
      const toIdx = tab.widgets.findIndex((w) => w.id === toId);
      if (fromIdx === -1 || toIdx === -1) return;

      const [moved] = tab.widgets.splice(fromIdx, 1);
      const insertAt = fromIdx < toIdx ? toIdx - 1 : toIdx;
      tab.widgets.splice(insertAt, 0, moved);

      renderWidgets();
      persistUiState();
    });
  });

  const widgetParamSelector = '[data-widget-param-widget-id][data-widget-param-name]';
  const widgetExtensionSelector = '[data-widget-extension-widget-id][data-widget-extension-plugin-id][data-widget-extension-control]';

  function setWidgetParamValue(wid, paramName, rawValue) {
    const target = tab.widgets.find((w) => w.id === wid);
    if (!target || !paramName) return false;
    if (target.type !== 'flow-tape' && (isFlowTapeLookbackParam(paramName)
      || paramName === WIDGET_PARAM_NAMES.FLOW_TAPE_LOOKBACK_ENABLED
      || paramName === WIDGET_PARAM_NAMES.FLOW_TAPE_DECAY_MINUTES)) return false;
    if (paramName === WIDGET_PARAM_NAMES.FLOW_CENTROID_PROJECTION && target.type !== 'flow-centroids') return false;
    if (target.type !== 'flow-delta' && (paramName === WIDGET_PARAM_NAMES.FLOW_DELTA_STRIKE_FILTER
      || paramName === WIDGET_PARAM_NAMES.FLOW_DELTA_CUSTOM_RANGE
      || paramName === WIDGET_PARAM_NAMES.FLOW_DELTA_SCALE)) return false;

    target.config ||= {};
    const definition = getWidgetDefinition(target.type);
    const currentValue = target.config[paramName];
    const nextValue = normalizeWidgetParamValue(paramName, rawValue, currentValue, {
      targetDeltaMax: definition?.controls?.targetDeltaMax,
      strikeInputType: definition?.controls?.strikeInputType === 'text' ? 'text' : 'number'
    });
    target.config[paramName] = nextValue;
    if (definition?.gammaFlow && ((paramName === 'gammaStrikeScope' && nextValue === 'anchored'
      && !target.config.gammaAnchorStrikes) || (paramName === 'gammaAnchorAt' && nextValue !== currentValue))) {
      const history = widgetHistory(tab, target);
      const at = target.config.gammaAnchorAt || history.at(-1)?.time || new Date().toISOString();
      const anchor = captureGammaAnchor(history, at);
      target.config.gammaAnchorAt = at;
      target.config.gammaAnchorStrike = anchor?.atm ?? '';
      target.config.gammaAnchorStrikes = anchor?.strikes.join(',') ?? '';
      root.querySelectorAll(widgetParamSelector).forEach((input) => {
        if (input.dataset.widgetParamWidgetId === wid && input.dataset.widgetParamName === 'gammaAnchorAt') input.value = at;
      });
    }
    if (definition?.gammaFlow) syncGammaFlowControls(root, target, definition.controls?.gammaAnalysis);
    return true;
  }

  root.querySelectorAll(widgetParamSelector).forEach((input) => {
    const wid = input.dataset[WIDGET_PARAM_DATASET.WIDGET_ID];
    const paramName = input.dataset[WIDGET_PARAM_DATASET.PARAM_NAME];
    const isCustomDeltaRange = paramName === WIDGET_PARAM_NAMES.FLOW_DELTA_CUSTOM_RANGE;
    const commitsOnChange = isCustomDeltaRange || isFlowTapeLookbackParam(paramName)
      || paramName === WIDGET_PARAM_NAMES.FLOW_TAPE_DECAY_MINUTES;
    const isStrikeFilter = paramName === WIDGET_PARAM_NAMES.FLOW_TAPE_MIN_STRIKE
      || paramName === WIDGET_PARAM_NAMES.FLOW_TAPE_MAX_STRIKE;
    let strikeInputTimer;

    function applyInput() {
      const rawValue = input.type === 'checkbox' ? input.checked : input.value;
      if (!setWidgetParamValue(wid, paramName, rawValue)) return;
      if (shouldRefreshOnWidgetParamChange(paramName)) {
        refreshWidget(wid).catch((err) => console.error('Failed to refresh widget param input', err));
      }
      schedulePersistUiState();
    }

    input.addEventListener('input', () => {
      if (commitsOnChange) return;
      if (!isStrikeFilter) return applyInput();
      clearTimeout(strikeInputTimer);
      strikeInputTimer = setTimeout(() => {
        strikeInputTimer = undefined;
        if (input.isConnected && isActiveTabId(tab.id)) applyInput();
      }, 200);
    });

    input.addEventListener('change', (evt) => {
      if (isStrikeFilter) {
        clearTimeout(strikeInputTimer);
        strikeInputTimer = undefined;
      }
      const rawValue = evt.target.type === 'checkbox' ? evt.target.checked : evt.target.value;
      if (!setWidgetParamValue(wid, paramName, rawValue)) return;
      if (commitsOnChange) {
        input.value = tab.widgets.find((widget) => widget.id === wid).config[paramName];
      }
      if (shouldRefreshOnWidgetParamChange(paramName)) {
        refreshWidget(wid).catch((err) => console.error('Failed to refresh widget param change', err));
      }
      persistUiState();
    });

    if (isCustomDeltaRange) input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') input.blur();
    });

    input.addEventListener('click', (evt) => {
      if (!evt.ctrlKey) return;

      const sourceWidgetId = evt.target.dataset[WIDGET_PARAM_DATASET.WIDGET_ID];
      const paramName = evt.target.dataset[WIDGET_PARAM_DATASET.PARAM_NAME];
      const rawValue = evt.target.type === 'checkbox' ? evt.target.checked : evt.target.value;
      if (!sourceWidgetId || !paramName) return;

      let hasAnyUpdates = false;
      for (const widget of tab.widgets) {
        if (widget.id === sourceWidgetId) continue;
        hasAnyUpdates = setWidgetParamValue(widget.id, paramName, rawValue) || hasAnyUpdates;
      }
      if (!hasAnyUpdates) return;

      root.querySelectorAll(`${widgetParamSelector}[data-widget-param-name="${paramName}"]`).forEach((otherInput) => {
        if (otherInput.type === 'checkbox') {
          otherInput.checked = Boolean(rawValue);
        } else {
          otherInput.value = rawValue;
        }
      });

      if (shouldRefreshOnWidgetParamChange(paramName)) {
        Promise.all(
          tab.widgets
            .filter((widget) => widget.id !== sourceWidgetId)
            .map((widget) => refreshWidget(widget.id))
        ).catch((err) => console.error('Failed to refresh broadcast widget params', err));
      }
      persistUiState();
    });
  });

  root.querySelectorAll(widgetExtensionSelector).forEach((input) => {
    input.addEventListener('change', (evt) => {
      const wid = evt.target.dataset.widgetExtensionWidgetId;
      const pluginId = evt.target.dataset.widgetExtensionPluginId;
      const controlName = evt.target.dataset.widgetExtensionControl;
      const target = tab.widgets.find((w) => w.id === wid);
      if (!target || !pluginId || !controlName) return;
      const definition = getWidgetDefinition(target.type);
      const extensions = applicableWidgetExtensions(appPluginManifests, target, definition);
      const extension = extensions.find((item) => item.pluginId === pluginId);
      const rawValue = evt.target.type === 'checkbox' ? evt.target.checked : evt.target.value;
      if (!writeWidgetExtensionControlValue(target, extension, controlName, rawValue)) return;
      persistUiState();
    });
  });

  const applyHistorySelection = (widgetId, changedInput = null) => {
    const target = tab.widgets.find((w) => w.id === widgetId);
    if (!target) return false;
    target.config ||= {};
    const checked = Array.from(root.querySelectorAll(`input[data-widget-history-option-widget-id="${widgetId}"]:checked`))
      .map((node) => node.value);
    if (changedInput?.value) {
      const prev = Array.isArray(target.config.historySnapshotTimes) ? target.config.historySnapshotTimes.map(String) : [];
      if (changedInput.checked) {
        target.config.historySnapshotTimes = [...prev.filter((time) => checked.includes(time) && time !== changedInput.value), changedInput.value];
      } else {
        target.config.historySnapshotTimes = prev.filter((time) => checked.includes(time) && time !== changedInput.value);
      }
    } else {
      target.config.historySnapshotTimes = checked;
    }
    return true;
  };

  const closeHistorySidecar = () => {
    historySidecarWidgetId = null;
    updateWidgetHistoryControls(root, tab);
  };

  root.querySelectorAll('[data-widget-history-toggle-widget-id]').forEach((toggleBtn) => {
    toggleBtn.addEventListener('click', (evt) => {
      const widgetId = evt.currentTarget.dataset.widgetHistoryToggleWidgetId;
      if (!widgetId) return;

      if (evt.ctrlKey) {
        const sourceChecked = Array.from(root.querySelectorAll(`input[data-widget-history-option-widget-id="${widgetId}"]:checked`))
          .map((node) => node.value);
        const sourceWidget = tab.widgets.find((widget) => widget.id === widgetId);
        const sourceCommonRange = shouldUseCommonHistoryStrikeRange(sourceWidget);
        const sourceHideCurrent = shouldHideCurrentSnapshotSeries(sourceWidget);
        let hasChanges = false;
        for (const widget of tab.widgets) {
          if (!String(widget?.type || '').startsWith('ndate-skew-')) continue;
          widget.config ||= {};
          const prev = Array.isArray(widget.config.historySnapshotTimes) ? widget.config.historySnapshotTimes : [];
          const next = [...sourceChecked];
          if (JSON.stringify(prev) !== JSON.stringify(next)) {
            widget.config.historySnapshotTimes = next;
            hasChanges = true;
          }
          if (widget.config.commonHistoryStrikeRange !== sourceCommonRange) {
            widget.config.commonHistoryStrikeRange = sourceCommonRange;
            hasChanges = true;
          }
          if (widget.config.hideCurrentSnapshotSeries !== sourceHideCurrent) {
            widget.config.hideCurrentSnapshotSeries = sourceHideCurrent;
            hasChanges = true;
          }
        }
        if (hasChanges) {
          updateWidgetHistoryControls(root, tab);
          refreshNDateWidgets().catch((err) => console.error('Failed to refresh nDate history broadcast', err));
          persistUiState();
        }
        return;
      }

      if (toggleBtn.disabled) return;
      historySidecarWidgetId = historySidecarWidgetId === widgetId ? null : widgetId;
      updateWidgetHistoryControls(root, tab);
    });
  });

  root.querySelector('[data-history-sidecar-body]')?.addEventListener('change', (evt) => {
    const commonRangeWidgetId = evt.target?.dataset?.widgetHistoryCommonRangeWidgetId;
    if (commonRangeWidgetId) {
      const target = tab.widgets.find((w) => w.id === commonRangeWidgetId);
      if (!target) return;
      target.config ||= {};
      target.config.commonHistoryStrikeRange = Boolean(evt.target.checked);
      refreshWidget(commonRangeWidgetId).catch((err) => console.error('Failed to refresh history common range', err));
      persistUiState();
      return;
    }

    const hideCurrentWidgetId = evt.target?.dataset?.widgetHistoryHideCurrentWidgetId;
    if (hideCurrentWidgetId) {
      const target = tab.widgets.find((w) => w.id === hideCurrentWidgetId);
      if (!target) return;
      target.config ||= {};
      target.config.hideCurrentSnapshotSeries = Boolean(evt.target.checked);
      refreshWidget(hideCurrentWidgetId).catch((err) => console.error('Failed to refresh history hide current', err));
      persistUiState();
      return;
    }

    const widgetId = evt.target?.dataset?.widgetHistoryOptionWidgetId;
    if (!widgetId) return;
    if (!applyHistorySelection(widgetId, evt.target)) return;
    updateWidgetHistoryControls(root, tab);
    refreshWidget(widgetId).catch((err) => console.error('Failed to refresh history selection', err));
    persistUiState();
  });

  root.querySelector('[data-history-sidecar-close]')?.addEventListener('click', closeHistorySidecar);
  root.querySelector('[data-history-sidecar-delete]')?.addEventListener('click', () => {
    const widget = tab.widgets.find((w) => w.id === historySidecarWidgetId);
    if (!widget) return;

    const selected = new Set(getSelectedHistorySnapshotTimes(widget));
    const history = widgetHistory(tab, widget);
    const latest = history[history.length - 1] || null;
    const latestTime = String(latest?.time || '');

    const source = sourceForWidget(tab, widget, getWidgetDefinition);
    if (!source) return;
    state.historyBySource[source.id] = history.filter((snapshot) => {
      const time = String(snapshot?.time || '');
      if (!time) return false;
      if (time === latestTime) return true;
      return selected.has(time);
    });

    updateWidgetHistoryControls(root, tab);
    refreshCharts();
  });

  updateWidgetHistoryControls(root, tab);
  if (isActiveTabId(renderTabId)) refreshCharts();
  profileDuration('renderWidgets', profileStart, {
    tabId: renderTabId,
    widgets: tab.widgets?.length || 0
  });
}

function createWidgetRefreshContext(tab = activeTab(), widget) {
  if (!tab) return null;
  const history = widgetHistory(tab, widget);
  const latest = widgetLatest(tab, widget);
  return {
    tab,
    source: sourceForWidget(tab, widget, getWidgetDefinition),
    history,
    latest,
    publishChartRuntime: () => {}
  };
}

function flowSeriesRequest({ tab, source, history }) {
  const specs = tab.widgets.flatMap((widget) => {
    const definition = getWidgetDefinition(widget.type);
    if (widget.collapsed || !definition?.formatFlowSeries
      || sourceForWidget(tab, widget, getWidgetDefinition)?.id !== source.id) return [];
    return [{ id: widget.id, type: widget.type, config: { ...definition.defaultConfig, ...widget.config } }];
  });

  const settings = JSON.stringify(specs);
  let batch = flowSeriesBySource.get(source.id);
  if (!batch) {
    batch = { client: createFlowTapeProfileClient({ analytics: true }) };
    flowSeriesBySource.set(source.id, batch);
  }
  if (batch.settings !== settings) {
    batch.request?.abort();
    batch.request = new AbortController();
  } else if (batch.history === history) {
    return batch.result;
  }
  batch.settings = settings;
  batch.history = history;
  const { signal } = batch.request;
  const started = performance.now();
  batch.result = batch.client.buildSeries(history, specs, signal)
    .then((result) => {
      if (signal.aborted || !result) return null;
      profileDuration('flowSeries:build', started, { sourceId: source.id, widgets: specs.length, snapshots: history.length });
      return result;
    });
  return batch.result;
}

async function refreshChartEntry(entry, context = createWidgetRefreshContext(activeTab(), entry?.widget)) {
  const profileStart = performance.now();
  if (!entry || !context) return;
  const { chart, mode, metric, definition, widget } = entry;
  const { history, latest, publishChartRuntime } = context;
  if (widget?.collapsed || mode === 'table' || !chart) return;

  if (mode === 'strike-profile') {
    const now = Date.now();
    const source = context.source;
    const config = widget.config ?? {};
    chart.setDecayMinutes(source?.providerKey === 'tape-contract' ? normalizeFlowTapeDecayMinutes(config.flowTapeDecayMinutes) : 0);
    const minutes = flowTapeLookbackMinutes(config);
    const lookbacks = source?.providerKey === 'tape-contract' && config.flowTapeDisplay === 'net'
      && config.flowTapeLookbackEnabled !== false
      ? (flowTapeHistoryBySource.get(source.id)?.lookbacks(now, minutes) ?? [])
      : null;
    const viewKey = JSON.stringify([source?.id, config.flowTapeDisplay, config.flowTapeZeroDte,
      config.flowTapeMinStrike, config.flowTapeMaxStrike, config.flowTapeIgnoreRange, config.flowTapeLookbackEnabled, minutes,
      normalizeFlowTapeLookbackMinContracts(config.flowTapeLookbackMinContracts)]);
    // Let an active build finish when only the live data changes. The worker keeps just the latest queued window.
    if (entry.flowTapeViewKey !== viewKey) {
      entry.flowTapeRefresh?.abort();
      entry.flowTapeRefresh = new AbortController();
      entry.flowTapeViewKey = viewKey;
    }
    const refresh = entry.flowTapeRefresh;
    const profile = await chart.buildProfileAsync(history, widget, { now, lookbacks }, refresh.signal);
    if (!profile || refresh.signal.aborted) return;
    profileDuration('flowTape:buildProfile', profileStart, { widgetId: widget?.id, strikes: profile.rows.length });
    const renderStart = performance.now();
    chart.update(profile);
    profileDuration('flowTape:render', renderStart, { widgetId: widget?.id, strikes: profile.rows.length });
    return;
  }

  if (mode === 'snapshot-series' && typeof definition.buildSnapshotSeries === 'function') {
    const historicalComparisons = collectHistoricalComparisons(history, widget);

    const applySeriesToChart = (seriesToApply, widgetForSeries = widget) => {
      chart.data.labels = seriesToApply?.labels || [];

      if (Array.isArray(seriesToApply?.datasets) && seriesToApply.datasets.length) {
        chart.data.datasets = seriesToApply.datasets.map((dataset, idx) => ({
          label: dataset?.label || `Series ${idx + 1}`,
          data: Array.isArray(dataset?.data) ? dataset.data : [],
          borderWidth: 1,
          tension: 0.2,
          pointRadius: 0,
          pointHitRadius: 0,
          pointHoverRadius: 0,
          borderColor: dataset?.borderColor || definition.color || '#7aa2ff',
          pointMeta: Array.isArray(dataset?.pointMeta) ? dataset.pointMeta : [],
          tooltipFormatter: typeof dataset?.tooltipFormatter === 'function' ? dataset.tooltipFormatter : null
        }));
      } else {
        chart.data.datasets = [{
          label: definition.defaultTitle,
          data: seriesToApply?.values || [],
          borderWidth: 1,
          tension: 0.2,
          pointRadius: 0,
          pointHitRadius: 0,
          pointHoverRadius: 0,
          borderColor: definition.color || '#7aa2ff'
        }];
      }

      const sourceLabels = Array.isArray(chart.data.labels) ? chart.data.labels.map((label) => String(label)) : [];
      const rangeSpecs = chart.data.datasets.map((dataset) => ({
        labels: sourceLabels,
        data: dataset?.data
      }));
      const allLabels = new Set(sourceLabels);
      const historyDatasets = [];

      for (const comparison of historicalComparisons) {
        const historicalSeries = definition.buildSnapshotSeries(comparison.snapshot, widgetForSeries);
        if (!Array.isArray(historicalSeries?.labels) || !Array.isArray(historicalSeries?.datasets)) {
          const baseDataset = chart.data.datasets[0];
          if (!baseDataset) continue;
          const historicalLabels = (historicalSeries?.labels || []).map((label) => String(label));
          historicalLabels.forEach((label) => allLabels.add(label));
          rangeSpecs.push({
            labels: historicalLabels,
            data: Array.isArray(historicalSeries?.values) ? historicalSeries.values : []
          });
          historyDatasets.push({
            label: `${baseDataset.label} â€¢ ${comparison.label}`,
            data: Array.isArray(historicalSeries?.values) ? historicalSeries.values : [],
            borderWidth: 1,
            tension: 0.2,
            pointRadius: 0,
            pointHitRadius: 0,
            pointHoverRadius: 0,
            borderColor: comparison.historyColor || baseDataset.borderColor || definition.color || '#7aa2ff',
            borderDash: [6, 4],
            hiddenInLegend: true,
            sourceLabels: historicalLabels,
            pointMeta: [],
            tooltipFormatter: typeof baseDataset?.tooltipFormatter === 'function' ? baseDataset.tooltipFormatter : null
          });
          continue;
        }

        const historicalLabels = (historicalSeries.labels || []).map((label) => String(label));
        historicalLabels.forEach((label) => allLabels.add(label));
        for (let idx = 0; idx < chart.data.datasets.length; idx += 1) {
          const baseDataset = chart.data.datasets[idx];
          const seriesToUse = historicalSeries.datasets[idx] || historicalSeries.datasets.find((x) => x?.label === baseDataset.label);
          if (!seriesToUse) continue;
          rangeSpecs.push({
            labels: historicalLabels,
            data: Array.isArray(seriesToUse?.data) ? seriesToUse.data : []
          });
          historyDatasets.push({
            label: `${baseDataset.label} â€¢ ${comparison.label}`,
            data: Array.isArray(seriesToUse?.data) ? seriesToUse.data : [],
            borderWidth: 1,
            tension: 0.2,
            pointRadius: 0,
            pointHitRadius: 0,
            pointHoverRadius: 0,
            borderColor: comparison.historyColor || baseDataset.borderColor || definition.color || '#7aa2ff',
            borderDash: [6, 4],
            hiddenInLegend: true,
            baseDatasetIndex: idx,
            sourceLabels: historicalLabels,
            pointMeta: Array.isArray(seriesToUse?.pointMeta) ? seriesToUse.pointMeta : [],
            tooltipFormatter: typeof baseDataset?.tooltipFormatter === 'function' ? baseDataset.tooltipFormatter : null
          });
        }
      }

      return { allLabels, historyDatasets, rangeSpecs, sourceLabels };
    };

    let series = definition.buildSnapshotSeries(latest, widget);
    let built = applySeriesToChart(series);
    const useCommonStrikeRange = built.historyDatasets.length && shouldUseCommonHistoryStrikeRange(widget);
    const outerRange = useCommonStrikeRange ? outerNumericRange(built.rangeSpecs) : null;
    const seriesWidget = outerRange
      ? { ...widget, config: { ...(widget.config || {}), historyStrikeRangeBounds: outerRange } }
      : widget;

    if (outerRange) {
      series = definition.buildSnapshotSeries(latest, seriesWidget);
      built = applySeriesToChart(series, seriesWidget);
    }

    const hasMultipleBaseDatasets = chart.data.datasets.length > 1;
    const historyDatasets = built.historyDatasets;
    const baseDatasetsCount = chart.data.datasets.length;
    const sourceLabels = built.sourceLabels;
    const commonRange = outerRange;
    const targetLabels = sortChartLabels(Array.from(built.allLabels), sourceLabels)
      .filter((label) => labelAllowed(label, commonRange));
    chart.data.labels = targetLabels;
    chart.data.datasets = chart.data.datasets.map((dataset) => (
      convertDatasetToPointData(dataset, sourceLabels, commonRange)
    ));
    historyDatasets.forEach((dataset) => {
      const source = Array.isArray(dataset.sourceLabels) ? dataset.sourceLabels : [];
      delete dataset.sourceLabels;
      Object.assign(dataset, convertDatasetToPointData(dataset, source, commonRange));
    });

    chart.data.datasets.push(...historyDatasets);

    if (historyDatasets.length) {
      for (let idx = 0; idx < baseDatasetsCount; idx += 1) {
        const linked = [];
        for (let histIdx = baseDatasetsCount; histIdx < chart.data.datasets.length; histIdx += 1) {
          const dataset = chart.data.datasets[histIdx];
          if (dataset?.baseDatasetIndex === idx) linked.push(histIdx);
        }
        chart.data.datasets[idx].linkedHistoryIndices = linked;
      }
    }

    chart.options.plugins.legend.labels.generateLabels = (legendChart) => (
      (legendChart.data.datasets || []).map((dataset, datasetIndex) => ({
        text: dataset?.label || `Series ${datasetIndex + 1}`,
        datasetIndex,
        index: datasetIndex,
        hidden: !legendChart.isDatasetVisible(datasetIndex),
        strokeStyle: dataset?.borderColor || dataset?.backgroundColor || '#7aa2ff',
        fillStyle: dataset?.backgroundColor || dataset?.borderColor || '#7aa2ff',
        lineDash: Array.isArray(dataset?.borderDash) ? dataset.borderDash : []
      })).filter((item) => !legendChart.data.datasets[item.datasetIndex]?.hiddenInLegend)
    );
    chart.options.plugins.legend.display = hasMultipleBaseDatasets;
    applyHiddenSnapshotSeriesLabels(widget, chart);
    const baseVisibilityBeforeHideCurrent = chart.data.datasets
      .slice(0, baseDatasetsCount)
      .map((_, idx) => chart.isDatasetVisible(idx));
    if (historyDatasets.length && shouldHideCurrentSnapshotSeries(widget)) {
      for (let idx = 0; idx < baseDatasetsCount; idx += 1) {
        const linked = Array.isArray(chart.data.datasets[idx]?.linkedHistoryIndices)
          ? chart.data.datasets[idx].linkedHistoryIndices
          : [];
        linked.forEach((linkedIdx) => {
          if (!Number.isInteger(linkedIdx)) return;
          if (linkedIdx < 0 || linkedIdx >= chart.data.datasets.length) return;
          chart.setDatasetVisibility(linkedIdx, baseVisibilityBeforeHideCurrent[idx] !== false);
        });
        chart.setDatasetVisibility(idx, false);
      }
    } else {
      syncLinkedHistoryVisibility(chart);
    }
    ensureSingleNDateSnapshotSeriesVisible(widget, definition, chart, baseDatasetsCount);
    chart.update('none');
    publishChartRuntime(entry);
    profileDuration('refreshChartEntry', profileStart, {
      widgetId: widget?.id,
      type: widget?.type,
      mode,
      datasets: chart.data.datasets?.length || 0,
      labels: chart.data.labels?.length || 0
    });
    return;
  }

  if (mode === 'timeseries-custom' && typeof definition.buildTimeSeries === 'function') {
    let series;
    let flowSeries;
    let renderStart = profileStart;
    if (definition.formatFlowSeries && context.source && history.length) {
      try {
        const result = await flowSeriesRequest(context);
        if (!result || chartInstances.get(widget.id) !== entry || widget.collapsed) return;
        const calculated = result[widget.id];
        if (!calculated || calculated === entry.flowSeries) return;
        renderStart = performance.now();
        series = definition.formatFlowSeries(calculated, widget);
        flowSeries = calculated;
      } catch (error) {
        if (chartInstances.get(widget.id) !== entry || widget.collapsed) return;
        console.warn('Flow series worker failed, using renderer calculation', error);
      }
    }
    series ??= definition.buildTimeSeries(history, widget);
    chart.data.labels = Array.isArray(series?.labels) ? series.labels : [];
    chart.data.datasets = (Array.isArray(series?.datasets) ? series.datasets : []).map((dataset, idx) => ({
      ...dataset,
      type: dataset?.type,
      yAxisID: dataset?.yAxisID,
      label: dataset?.label || `Series ${idx + 1}`,
      data: Array.isArray(dataset?.data) ? dataset.data : [],
      borderWidth: dataset?.borderWidth ?? 1,
      tension: dataset?.tension ?? 0.2,
      pointRadius: dataset?.pointRadius ?? 0,
      pointHitRadius: 0,
      pointHoverRadius: 0,
      borderColor: dataset?.borderColor || definition.color || '#7aa2ff',
      backgroundColor: dataset?.backgroundColor,
      borderDash: dataset?.borderDash,
      pointMeta: Array.isArray(dataset?.pointMeta) ? dataset.pointMeta : [],
      tooltipFormatter: typeof dataset?.tooltipFormatter === 'function' ? dataset.tooltipFormatter : null
    }));
    if (series?.chartOptions) mergeChartOptions(chart.options, series.chartOptions);
    chart.options.plugins.legend.display = chart.data.datasets.length > 1;
    chart.options.plugins.title ||= {};
    chart.options.plugins.title.display = Boolean(series?.title);
    chart.options.plugins.title.text = series?.title || '';
    applyHiddenSnapshotSeriesLabels(widget, chart);
    chart.update('none');
    entry.flowSeries = flowSeries;
    publishChartRuntime(entry, series?.title || '');
    profileDuration('refreshChartEntry', renderStart, {
      widgetId: widget?.id,
      type: widget?.type,
      mode,
      datasets: chart.data.datasets?.length || 0,
      labels: chart.data.labels?.length || 0
    });
    return;
  }

  if (mode === 'timeseries-custom' && typeof definition.extractTimeSeriesValue === 'function') {
    chart.data.labels = history.map((x) => new Date(x.time).toLocaleTimeString());
    chart.data.datasets[0].data = history.map((x) => {
      const widgetSnapshot = x;
      return definition.extractTimeSeriesValue(widgetSnapshot, widget);
    });
    chart.options.plugins.legend.display = false;
    chart.update('none');
    publishChartRuntime(entry);
    profileDuration('refreshChartEntry', profileStart, {
      widgetId: widget?.id,
      type: widget?.type,
      mode,
      datasets: chart.data.datasets?.length || 0,
      labels: chart.data.labels?.length || 0
    });
    return;
  }

  chart.data.labels = history.map((x) => new Date(x.time).toLocaleTimeString());
  chart.data.datasets[0].data = history.map((x) => x[metric]);
  chart.options.plugins.legend.display = false;
  chart.update('none');
  publishChartRuntime(entry);
  profileDuration('refreshChartEntry', profileStart, {
    widgetId: widget?.id,
    type: widget?.type,
    mode,
    datasets: chart.data.datasets?.length || 0,
    labels: chart.data.labels?.length || 0
  });
}

async function refreshCharts(dataSourceId = null) {
  const generation = chartGeneration;
  const tab = activeTab();
  if (!tab) return;
  const tabId = tab.id;
  await Promise.all(tab.widgets.map((widget) => ensureWidgetChartEntry(widget)));
  if (!isActiveTabId(tabId) || generation !== chartGeneration) return;
  const entries = tab.widgets
    .filter((widget) => !dataSourceId || sourceForWidget(tab, widget, getWidgetDefinition)?.id === dataSourceId
      || getWidgetDefinition(widget.type)?.consumesWidgetData)
    .map((widget) => chartInstances.get(widget.id)).filter(Boolean);
  const renderEntry = (entry) => {
    if (entry.definition.refreshOnDashboardRefresh === false && entry.hasRendered) return;
    const context = createWidgetRefreshContext(tab, entry.widget);
    return entry.mode === 'table'
      ? renderTableWidgetEntry(entry, context.latest, context.history)
      : refreshChartEntry(entry, context);
  };
  const waitsForWidgetData = ({ definition }) => definition.consumesWidgetData && definition.waitForWidgetData !== false;
  await Promise.all(entries.filter((entry) => !waitsForWidgetData(entry)).map(renderEntry));
  if (!isActiveTabId(tabId) || generation !== chartGeneration) return;
  await Promise.all(entries.filter(waitsForWidgetData).map(renderEntry));
}

async function renderTableWidgetEntry(entry, latest, history) {
  const profileStart = performance.now();
  const { mode, definition, widget, eventPort } = entry || {};
  if (mode !== 'table' || typeof definition?.render !== 'function' || !widget?.id) return;

  const target = document.getElementById(`widget-body-${widget.id}`);
  if (!target) return;
  const tab = activeTab();
  const source = sourceForWidget(tab, widget, getWidgetDefinition);
  const generation = sourceGenerations.get(source?.id) || 0;
  const renderVersion = (entry.tableRenderVersion || 0) + 1;
  entry.tableRenderVersion = renderVersion;
  const isCurrent = () => activeTab() === tab && chartInstances.get(widget.id) === entry
    && entry.tableRenderVersion === renderVersion
    && generation === (sourceGenerations.get(source?.id) || 0);
  let publishedStructuredData = false;

  await definition.render({
    container: target,
    source,
    sourceGeneration: generation,
    isCurrent,
    snapshot: latest,
    history,
    widgets: tab?.widgets || [],
    widgetData: {
      publish: (data) => {
        if (!isCurrent()) return;
        publishedStructuredData = true;
        publishWidgetData(tab?.id, widget.id, data, latest?.time || null);
      },
      clear: () => clearWidgetData(tab?.id, widget.id),
      readByType: (type) => readWidgetDataByType(tab, type),
      subscribeByType: (type, callback) => widgetDataPublishBus.subscribe(({ tab: publishedTab, widget: producer, output }) => {
        if (isCurrent() && publishedTab?.id === tab?.id && producer?.type === type) callback(output);
      })
    },
    widget,
    eventPort,
    onConfigChange: ({ refresh = true, persist = true } = {}) => {
      if (persist) persistUiState();
      if (!refresh) return;
      refreshSingleTableWidget(widget.id)
        .then(() => {
          if (widget.type === 'atm-straddle') return refreshVolUpfrontWidgets();
          return null;
        })
        .catch((err) => console.error('Failed to refresh table widget', err));
    },
    onConfigBroadcast: (paramName, value) => {
      broadcastTableWidgetConfig(widget.id, paramName, value);
    }
  });
  if (!isCurrent()) return;
  if (!publishedStructuredData) {
    publishMcpWidgetRuntimeData(tab?.id, widget.id, {
      kind: 'table',
      mode: 'table',
      type: widget.type,
      status: 'no_data_contract',
      title: widget.title || definition.defaultTitle || widget.type,
      config: { ...(widget.config || {}) },
      sourceSnapshotTime: latest?.time || null,
      message: 'This table widget rendered in the UI but did not publish a structured data contract.'
    });
  }
  entry.hasRendered = true;
  profileDuration('renderTableWidgetEntry', profileStart, {
    widgetId: widget?.id,
    type: widget?.type,
    history: Array.isArray(history) ? history.length : 0
  });
}

async function refreshSingleTableWidget(widgetId) {
  const tab = activeTab();
  if (!tab || !widgetId) return;
  const tabId = tab.id;

  const entry = chartInstances.get(widgetId);
  if (!entry || entry.mode !== 'table') return;

  const history = widgetHistory(tab, entry.widget);
  const latest = widgetLatest(tab, entry.widget);
  if (!isActiveTabId(tabId)) return;
  await renderTableWidgetEntry(entry, latest, history);
}

async function refreshWidget(widgetId, options = {}) {
  const tab = activeTab();
  if (!tab || !widgetId) return;
  const tabId = tab.id;

  const entry = chartInstances.get(widgetId);
  if (!entry) return;

  const context = createWidgetRefreshContext(tab, entry.widget);
  if (!context) return;
  if (!isActiveTabId(tabId)) return;

  if (entry.mode === 'table') {
    await renderTableWidgetEntry(entry, context.latest, context.history);
  } else {
    await refreshChartEntry(entry, context);
  }

  if (options.refreshDependents === false) return;
  if (entry.widget?.type === 'atm-straddle') {
    await refreshVolUpfrontWidgets();
  }
}

async function refreshNDateWidgets() {
  const tab = activeTab();
  if (!tab) return;
  const tabId = tab.id;

  const tasks = Array.from(chartInstances.values())
    .filter((entry) => String(entry?.widget?.type || '').startsWith('ndate-skew-'))
    .map((entry) => refreshChartEntry(entry, createWidgetRefreshContext(tab, entry.widget)));
  await Promise.all(tasks);
}

function broadcastTableWidgetConfig(sourceWidgetId, paramName, value) {
  const tab = activeTab();
  if (!tab || !sourceWidgetId || !paramName) return;

  const sourceWidget = tab.widgets.find((widget) => widget.id === sourceWidgetId);
  if (!sourceWidget) return;

  const updatedWidgetIds = [];
  for (const widget of tab.widgets) {
    if (widget.id === sourceWidgetId || widget.type !== sourceWidget.type) continue;
    widget.config ||= {};
    widget.config[paramName] = value;
    updatedWidgetIds.push(widget.id);
  }

  if (!updatedWidgetIds.length) return;
  persistUiState();
  Promise.all(updatedWidgetIds.map((widgetId) => refreshSingleTableWidget(widgetId)))
    .then(() => {
      if (sourceWidget.type === 'atm-straddle') return refreshVolUpfrontWidgets();
      return null;
    })
    .catch((err) => console.error('Failed to broadcast table widget config', err));
}

async function refreshVolUpfrontWidgets() {
  const tab = activeTab();
  if (!tab) return;
  const tabId = tab.id;
  if (!isActiveTabId(tabId)) return;

  const tasks = [];
  for (const widget of tab.widgets || []) {
    if (widget.type === 'vol-upfront') tasks.push(refreshSingleTableWidget(widget.id));
  }
  await Promise.all(tasks);
}

function tickTabIfActive(tabId) {
  const dataSourceId = tabId;
  tabId = viewForSourceId(tabId)?.tabId || tabId;
  if (!isActiveTabId(tabId)) return;
  const tab = activeTab();
  const root = $('widgetsRoot');
  if (tab && root) updateWidgetHistoryControls(root, tab);
  refreshCharts(dataSourceId);
}

function addWidget(type) {
  const tab = activeTab();
  if (!tab) return;
  const definition = getWidgetDefinition(type);
  if (!definition) return;

  const wasRunning = tabIsRunning(tab);
  const previousCount = tab.dataSources.length;
  const source = ensureDataSource(tab, widgetProviderKey(tab, definition), defaultExpiry());
  if (tab.dataSources.length !== previousCount) {
    selectedSourceByTab.set(tab.id, source.id);
    applyTabToForm(tab);
    $('configBody').classList.remove('is-collapsed');
    $('toggleConfigBtn').setAttribute('aria-expanded', 'true');
    $('toggleConfigBtn').textContent = '▴';
    $('toggleConfigBtn').setAttribute('title', 'Hide config');
    $('toggleConfigBtn').setAttribute('aria-label', 'Hide config');
    syncDataSourcesToMain().catch(console.warn);
  }
  const widgetId = `w-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  tab.widgets.push({
    id: widgetId,
    type,
    title: definition.defaultTitle,
    config: { ...(definition.defaultConfig || {}) }
  });
  if (wasRunning && tab.dataSources.length !== previousCount) startTabPolling(source.id);
  renderWidgets();
  updatePollingControlsForActiveTab();
  persistUiState();
}

function addTab() {
  const id = `tab-${Date.now()}`;
  const tab = {
    id,
    title: `Tab ${state.tabs.length + 1}`,
    providerKey: 'tradingview',
    providerConfig: {
      apiBase: 'https://scanner.tradingview.com',
      ticker: 'AMEX:SPY',
      root: 'SPY',
      expiryStart: defaultExpiry(),
      expiryEnd: '',
      yahooSymbol: 'SPY',
      pollSec: 5,
      keepPoints: 200,
      saveRawSnapshots: true,
      compactHistorySnapshots: true
    },
    widgets: []
  };

  normalizeTabDataSources(tab, getWidgetDefinition, defaultExpiry());
  state.tabs.push(tab);
  tabStatus[id] = 'ready';
  state.activeTabId = id;
  applyTabToForm(tab);
  renderTabs();
  renderWidgets();
  updatePollingControlsForActiveTab();
  syncDataSourcesToMain().catch((err) => console.warn('Failed to sync added datasource', err));
  persistUiState();
}

async function tickTab(tabId) {
  const tickStart = performance.now();
  const tab = viewForSourceId(tabId);
  if (!tab) return;
  if (tabTickInFlight.has(tabId)) return;
  const request = {};
  tabTickInFlight.set(tabId, request);
  const generation = sourceGenerations.get(tabId) || 0;
  const isCurrent = () => Boolean(viewForSourceId(tabId)) && generation === (sourceGenerations.get(tabId) || 0);

  const provider = providers[tab.providerKey];
  if (!provider) {
    setTabStatus(tabId, `Unknown provider: ${tab.providerKey}`);
    tabTickInFlight.delete(tabId);
    return;
  }

  const trackFlowTape = tab.providerKey === 'tape-contract' && tab.widgets.some((widget) => widget.type === 'flow-tape');
  if (!trackFlowTape) flowTapeHistoryBySource.delete(tabId);
  const pollSec = Math.max(1, Number(tab.providerConfig.pollSec) || 5);
  const observeFlowTape = (history, previousHistory) => {
    if (!trackFlowTape) return;
    if (!flowTapeHistoryBySource.has(tabId)) flowTapeHistoryBySource.set(tabId, createFlowTapeHistory());
    flowTapeHistoryBySource.get(tabId).record(history, Date.now(), pollSec, previousHistory);
  };

  try {
    if (provider.fetchHistory) {
      if (!tab.providerConfig.directory) {
        setTabStatus(tabId, 'Choose a tape dumps folder');
        return;
      }
      setTabStatus(tabId, `Loading tape dumps (${tab.title})...`);
      const { history, tradeCount, filesRead, skipped, unsupported } = await provider.fetchHistory(tab.providerConfig);
      if (!isCurrent()) return;
      state.historyBySource[tabId] = history;
      latestBySource.delete(tabId);
      tickTabIfActive(tabId);
      const summary = tradeCount ? `${tradeCount} trades` : 'No trades for the selected filter and dates';
      const issues = [skipped ? `${skipped} unreadable rows` : '', unsupported ? `${unsupported} unsupported CSV files` : ''].filter(Boolean);
      setTabStatus(tabId, [summary, `${filesRead} CSV files read`, ...issues].join(' • '));
      return;
    }
    setTabStatus(tabId, `Loading snapshot (${tab.title})...`);
    let point = await profileMeasure('tick:fetchSnapshot', {
      tabId,
      providerKey: tab.providerKey,
      title: tab.title
    }, () => provider.fetchSnapshot({
      ...tab.providerConfig,
      expiryPlaceholderKeys: collectWidgetExpiryPlaceholderKeys(tab)
    }, skewMetrics));
    if (!isCurrent()) return;
    if (point?.noop && tab.providerKey === 'tape-contract' && tab.widgets.some((w) => getWidgetDefinition(w.type)?.gammaFlow)) {
      point = { ...point, noop: false, gammaClock: true,
        tape: { records: [], count: 0 }, contract: { records: [], count: 0 } };
    }
    if (point?.noop) {
      if (tab.providerKey === 'tradingview') {
        await skewHistorySession.retry(tab.id);
        if (!isCurrent()) return;
      }
      const updatedAt = formatStatusUpdateTime(point.time);
      const pending = point.stats?.pending || {};
      setTabStatus(tabId, `ok • ${tab.title} • updated=${updatedAt} • no new records • pending tape=${pending.tape ?? 0} contract=${pending.contract ?? 0}`);
      observeFlowTape(state.historyBySource[tabId] ?? []);
      const renderStart = performance.now();
      tickTabIfActive(tabId);
      profileDuration('tick:activeRenderTrigger', renderStart, { tabId, active: isActiveTabId(tabId), noop: true });
      profileDuration('tick:total', tickStart, { tabId, providerKey: tab.providerKey, noop: true });
      return;
    }
    latestBySource.set(tab.id, point);
    if (tab.providerKey === 'tradingview') {
      await skewHistorySession.capture(tab, tab.widgets, [point]);
      if (!isCurrent()) return;
    }
    if (!point.gammaClock && shouldSaveRawSnapshots(tab)) {
      const rawStart = performance.now();
      saveRawSnapshotDeferred({
        tab: {
          id: tab.tabId,
          dataSourceId: tab.id,
          title: tab.title,
          providerKey: tab.providerKey,
          providerConfig: tab.providerConfig
        },
        snapshot: point
      });
      profileDuration('tick:rawSnapshotEnqueue', rawStart, { tabId, providerKey: tab.providerKey });
    }

    const policyStart = performance.now();
    ensureTabHistoryPolicy(tab);
    const updatedAt = formatStatusUpdateTime(point.time);
    const placeholderStatus = formatExpiryPlaceholderStatus(point);
    if (!tabSupportsHistorySnapshots(tab)) {
      profileDuration('tick:historyPolicy', policyStart, { tabId, supportsHistory: false });
      const renderStart = performance.now();
      tickTabIfActive(tabId);
      profileDuration('tick:activeRenderTrigger', renderStart, { tabId, active: isActiveTabId(tabId) });
      setTabStatus(tabId, `ok • ${tab.title} • updated=${updatedAt} • history disabled (no history-input chart)${placeholderStatus}`);
      profileDuration('tick:total', tickStart, { tabId, providerKey: tab.providerKey, historyDisabled: true });
      return;
    }
    profileDuration('tick:historyPolicy', policyStart, { tabId, supportsHistory: true });

    const trimStart = performance.now();
    const storedPoint = shouldCompactHistorySnapshots(tab)
      ? trimSnapshotForWidgets(point, tab)
      : point;
    profileDuration('tick:trimSnapshot', trimStart, {
      tabId,
      compact: shouldCompactHistorySnapshots(tab),
      expiries: storedPoint?.byExpiry ? Object.keys(storedPoint.byExpiry).length : 0
    });
    const keepStart = performance.now();
    const keep = Math.max(20, Number(tab.providerConfig.keepPoints) || 200);
    const history = state.historyBySource[tabId];
    if (tab.providerKey === 'tape-contract') {
      // Older observations keep their exact window even after the current buffer evicts a point.
      const nextHistory = history.slice(-Math.floor(keep) + 1);
      nextHistory.push(storedPoint);
      state.historyBySource[tabId] = nextHistory;
      observeFlowTape(nextHistory, history);
    } else {
      history.push(storedPoint);
      while (history.length > keep) history.shift();
    }
    profileDuration('tick:historyKeep', keepStart, { tabId, keep, history: state.historyBySource[tab.id].length });

    const renderStart = performance.now();
    tickTabIfActive(tabId);
    profileDuration('tick:activeRenderTrigger', renderStart, { tabId, active: isActiveTabId(tabId) });
    if (point.provider === 'tape-contract') {
      setTabStatus(
        tabId,
        `ok • ${tab.title} • updated=${updatedAt} • tape=${point.tape?.count ?? 0} contract=${point.contract?.count ?? 0}`
      );
    } else if (point.theBlock?.latestDate) {
      const chartCount = Object.keys(point.theBlock?.charts || {}).length;
      setTabStatus(tabId, `ok • ${tab.title} • updated=${updatedAt} • The Block charts=${chartCount} • latest=${point.theBlock.latestDate}`);
    } else {
      setTabStatus(
        tabId,
        `ok • ${tab.title} • updated=${updatedAt} • px=${point.px?.toFixed(3) ?? 'n/a'} • lower=${point.lower ?? 'n/a'} upper=${point.upper ?? 'n/a'}${placeholderStatus}`
      );
    }
    profileDuration('tick:total', tickStart, { tabId, providerKey: tab.providerKey, history: state.historyBySource[tab.id]?.length || 0 });
  } catch (err) {
    if (!isCurrent()) return;
    observeFlowTape(null);
    setTabStatus(tabId, `error • ${tab.title}: ${err?.message || err}`);
    profileDuration('tick:error', tickStart, { tabId, providerKey: tab.providerKey, message: err?.message || String(err) });
  } finally {
    if (tabTickInFlight.get(tabId) === request) tabTickInFlight.delete(tabId);
  }
}

function startTabPolling(tabId) {
  const tab = viewForSourceId(tabId);
  if (!tab || !providers[tab.providerKey]?.fetchSnapshot) return;
  stopTabPolling(tabId);
  const poll = Math.max(1, Number(tab.providerConfig.pollSec) || 5);
  tickTab(tabId);
  const timer = setInterval(() => tickTab(tabId), poll * 1000);
  tabTimers.set(tabId, timer);
}

function stopTabPolling(tabId) {
  const timer = tabTimers.get(tabId);
  if (timer) clearInterval(timer);
  tabTimers.delete(tabId);
  if (timer) flowTapeHistoryBySource.get(tabId)?.record(null, Date.now(), 0);
}

async function executeDataSourceCommand(tabId, command, dataSourceId) {
  const tab = state.tabs.find((item) => item.id === tabId);
  if (!tab) throw new Error('Unknown tab');
  const sources = dataSourceId ? tab.dataSources.filter((source) => source.id === dataSourceId) : tab.dataSources;
  if (dataSourceId && !sources.length) throw new Error('Unknown data source');
  if (command === 'start') {
    for (const source of sources) if (!tabTimers.has(source.id)) startTabPolling(source.id);
  } else if (command === 'stop') {
    for (const source of sources) { stopTabPolling(source.id); setTabStatus(source.id, 'stopped'); }
  } else if (command === 'refresh') {
    const targets = sources.filter((source) => !sourceRefreshInFlight.has(source.id));
    targets.forEach((source) => sourceRefreshInFlight.add(source.id));
    updatePollingControlsForActiveTab();
    try { await Promise.allSettled(targets.map((source) => tickTab(source.id))); }
    finally { targets.forEach((source) => sourceRefreshInFlight.delete(source.id)); }
  }
  updatePollingControlsForActiveTab();
  await syncDataSourcesToMain();
}

async function requestDataSourceCommand(tabId, command) {
  if (typeof window.appBridge?.runDataSourceCommand === 'function') {
    const result = await window.appBridge.runDataSourceCommand({ tabId, command });
    if (result?.error) console.warn('DataSource command failed', result.error);
    updatePollingControlsForActiveTab();
    return result;
  }
  await executeDataSourceCommand(tabId, command);
  return { ok: true, running: tabIsRunning(state.tabs.find((tab) => tab.id === tabId)) };
}

function start() {
  const tab = activeTab();
  if (!tab) return;
  requestDataSourceCommand(tab.id, 'start').catch((err) => console.warn('Failed to start datasource', err));
}

function stop() {
  const tab = activeTab();
  if (!tab) return;
  requestDataSourceCommand(tab.id, 'stop').catch((err) => console.warn('Failed to stop datasource', err));
}

async function refreshActiveTabOnce() {
  const tab = activeTab();
  if (!tab) return;
  await requestDataSourceCommand(tab.id, 'refresh');
}

function clearActiveTabSnapshot() {
  const tab = activeTab();
  if (!tab) return;

  for (const source of tab.dataSources) {
    invalidateSource(source.id);
    state.historyBySource[source.id] = [];
    flowTapeHistoryBySource.delete(source.id);
    latestBySource.delete(source.id);
  }
  for (const widget of tab.widgets) {
    clearWidgetData(tab.id, widget.id);
    if (widget.config) { delete widget.config.historySnapshotTimes; }
  }
  mcpRuntimeStore.clearTab(tab.id);
  renderWidgets();
  setTabStatus(tab.id, `snapshot cleared • ${tab.title}`);
}

function bindTapeDumpRecorderSettings() {
  const bridge = window.appBridge;
  const form = $('tapeDumpRecorderForm');
  const fields = $('tapeDumpRecorderFields');
  const enabled = $('tapeDumpRecorderEnabled');
  const directory = $('tapeDumpRecorderDirectory');
  const suffix = $('tapeDumpRecorderSuffix');
  const interval = $('tapeDumpRecorderInterval');
  const status = $('tapeDumpRecorderStatus');

  function showSettings(settings) {
    enabled.checked = settings.enabled;
    directory.value = settings.directory;
    directory.placeholder = settings.defaultDirectory || 'Default recording folder';
    suffix.value = settings.suffix;
    interval.value = settings.intervalSeconds;
    status.textContent = settings.error || (settings.enabled ? 'Recording is on.' : 'Recording is off.');
  }

  if (typeof bridge.getTapeDumpRecorderSettings !== 'function') return;
  bridge.getTapeDumpRecorderSettings().then((settings) => {
    showSettings(settings);
    fields.disabled = false;
  }).catch((error) => { status.textContent = `Could not load recorder settings. ${error.message}`; });

  $('chooseTapeDumpRecorderDirectory').addEventListener('click', async () => {
    fields.disabled = true;
    try {
      const selected = await bridge.chooseTapeDumpRecorderDirectory();
      if (selected) directory.value = selected;
    } catch (error) {
      status.textContent = `Could not open the folder picker. ${error.message}`;
    } finally {
      fields.disabled = false;
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    fields.disabled = true;
    try {
      const settings = await bridge.saveTapeDumpRecorderSettings({
        enabled: enabled.checked, directory: directory.value, suffix: suffix.value, intervalSeconds: interval.valueAsNumber
      });
      showSettings(settings);
    } catch (error) {
      status.textContent = `Could not save recorder settings. ${error.message}`;
    } finally {
      fields.disabled = false;
    }
  });
}

function bindEvents() {
  bindTapeDumpRecorderSettings();
  window.addEventListener('keydown', (evt) => {
    if (!evt.ctrlKey || !evt.shiftKey || String(evt.key).toLowerCase() !== 'p') return;
    evt.preventDefault();
    exportProfilerToStatus();
  });

  $('startBtn').addEventListener('click', start);
  $('stopBtn').addEventListener('click', stop);
  $('refreshBtn').addEventListener('click', refreshActiveTabOnce);
  $('clearSnapshotBtn').addEventListener('click', clearActiveTabSnapshot);
  const tabsRoot = $('tabs');
  tabsRoot.addEventListener('wheel', (evt) => {
    if (evt.ctrlKey || evt.shiftKey || !evt.deltaY || evt.deltaX) return;
    if (tabsRoot.scrollWidth <= tabsRoot.clientWidth) return;

    const unit = evt.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
      : evt.deltaMode === WheelEvent.DOM_DELTA_PAGE ? tabsRoot.clientWidth : 1;
    evt.preventDefault();
    tabsRoot.scrollLeft += evt.deltaY * unit;
  }, { passive: false });
  $('addTabBtn').addEventListener('click', addTab);
  $('addWidgetBtn').addEventListener('click', () => addWidget($('widgetTypeSelect').value));
  $('toggleConfigBtn').addEventListener('click', () => {
    const body = $('configBody');
    const collapsed = body.classList.toggle('is-collapsed');
    const toggleBtn = $('toggleConfigBtn');
    toggleBtn.textContent = collapsed ? '▾' : '▴';
    toggleBtn.setAttribute('title', collapsed ? 'Show config' : 'Hide config');
    toggleBtn.setAttribute('aria-label', collapsed ? 'Show config' : 'Hide config');
    toggleBtn.setAttribute('aria-expanded', String(!collapsed));
  });
  $('tabRenameAction').addEventListener('click', () => {
    openRenameTabModal(tabContextTargetId);
    hideTabContextMenu();
  });
  $('tabDeleteAction').addEventListener('click', () => {
    deleteTabById(tabContextTargetId);
    hideTabContextMenu();
  });
  document.addEventListener('pointerdown', (evt) => {
    if (!evt.target.closest('#tabContextMenu') && !evt.target.closest('.tab')) {
      hideTabContextMenu();
    }
  });
  document.addEventListener('contextmenu', (evt) => {
    if (!evt.target.closest('.tab')) hideTabContextMenu();
  });
  $('renameTabSaveBtn').addEventListener('click', () => {
    renameTabById(renameTargetTabId, $('renameTabInput').value);
    closeRenameTabModal();
  });
  $('renameTabCancelBtn').addEventListener('click', closeRenameTabModal);
  $('renameTabInput').addEventListener('keydown', (evt) => {
    if (evt.key === 'Enter') {
      renameTabById(renameTargetTabId, $('renameTabInput').value);
      closeRenameTabModal();
    }
    if (evt.key === 'Escape') closeRenameTabModal();
  });
  $('renameTabModal').addEventListener('click', (evt) => {
    if (evt.target === $('renameTabModal')) closeRenameTabModal();
  });

  $('dataSourceSelect').addEventListener('change', () => {
    const tab = activeTab();
    if (!tab) return;
    selectedSourceByTab.set(tab.id, $('dataSourceSelect').value);
    applyTabToForm(tab);
  });

  $('flowDataSource').addEventListener('change', () => {
    const tab = activeTab();
    if (!tab) return;
    const changed = setTabFlowProvider(tab, $('flowDataSource').value);
    if (!changed) return;
    const { previous, source } = changed;
    const wasRunning = tabTimers.has(previous.id);
    stopTabPolling(previous.id);
    invalidateSource(previous.id);
    if (previous.providerKey === 'local-tape-dumps') delete state.historyBySource[previous.id];
    selectedSourceByTab.set(tab.id, source.id);
    for (const widget of sourceView(tab, source, getWidgetDefinition).widgets) clearWidgetData(tab.id, widget.id);
    applyTabToForm(tab);
    renderWidgets();
    updatePollingControlsForActiveTab();
    persistUiState();
    if (source.providerKey === 'local-tape-dumps') setTabStatus(source.id, tapeDumpRefreshHint);
    else if (wasRunning || tabIsRunning(tab)) startTabPolling(source.id);
    syncDataSourcesToMain().catch((err) => console.warn('Failed to sync Flow source', err));
  });

  for (const id of Object.keys(tapeDumpFields)) {
    $(id).addEventListener('change', () => {
      const tab = activeTab();
      const source = selectedSource(tab);
      if (source?.providerKey !== 'local-tape-dumps') return;
      readFormToTab(tab);
      invalidateSource(source.id);
      delete state.historyBySource[source.id];
      for (const widget of sourceView(tab, source, getWidgetDefinition).widgets) clearWidgetData(tab.id, widget.id);
      renderWidgets();
      persistUiState();
      setTabStatus(source.id, tapeDumpRefreshHint);
      syncDataSourcesToMain().catch((err) => console.warn('Failed to sync archive settings', err));
    });
  }

  ['apiBase', 'ticker', 'root', 'expiryStart', 'expiryEnd', 'yahooSymbol', 'pollSec', 'keepPoints', 'saveRawSnapshots', 'compactHistorySnapshots'].forEach((id) => {
    $(id).addEventListener('change', () => {
      const tab = activeTab();
      if (!tab) return;
      readFormToTab(tab);
      const source = selectedSource(tab);
      if (!source) return;
      invalidateSource(source.id);
      const view = sourceView(tab, source, getWidgetDefinition);
      if (['apiBase', 'ticker', 'root', 'expiryStart', 'expiryEnd', 'yahooSymbol'].includes(id)) {
        state.historyBySource[source.id] = [];
        flowTapeHistoryBySource.delete(source.id);
        latestBySource.delete(source.id);
        for (const widget of view.widgets) clearWidgetData(tab.id, widget.id);
        renderWidgets();
      } else {
        trimHistoryForTab(view);
        const keep = Math.max(20, Number(source.providerConfig.keepPoints) || 200);
        state.historyBySource[source.id] = (state.historyBySource[source.id] || []).slice(-keep);
        refreshCharts(source.id);
      }
      persistUiState();
      if (tabTimers.has(source.id)) startTabPolling(source.id);
      syncDataSourcesToMain().catch((err) => console.warn('Failed to sync datasource config', err));
    });
  });

  $('dataSourceLifecycleControls')?.addEventListener('change', (evt) => {
    const input = evt.target;
    const lifecycleId = input?.dataset?.lifecycleId;
    const controlName = input?.dataset?.lifecycleControl;
    const tab = activeTab();
    if (!tab || !lifecycleId || !controlName) return;
    const control = lifecycleControlFor(tab, lifecycleId, controlName, input.type);
    const rawValue = control.type === 'time-list'
      ? readTimeListInputs(tab, lifecycleId, controlName)
      : (input.type === 'checkbox' ? Boolean(input.checked) : input.value);
    const normalized = normalizeLifecycleControlValue(control, rawValue);
    if (control.type === 'time' && input.type !== 'checkbox') input.value = normalized;
    writeLifecycleSettings(tab, lifecycleId, controlName, normalized);
  });

  $('dataSourceLifecycleControls')?.addEventListener('click', (evt) => {
    const button = evt.target.closest('button');
    const tab = activeTab();
    if (!button || !tab) return;
    const lifecycleId = button.dataset.lifecycleId;
    const addControlName = button.dataset.lifecycleTimeListAdd;
    const removeControlName = button.dataset.lifecycleTimeListRemove;
    if (lifecycleId && addControlName) {
      const list = button.closest('.lifecycle-time-list-field')?.querySelector('.lifecycle-time-list');
      if (!list) return;
      const index = list.querySelectorAll('input[data-lifecycle-time-list-index]').length;
      list.appendChild(createLifecycleTimeListRow(
        lifecycleId,
        addControlName,
        addControlName,
        '',
        index
      ));
      list.querySelector(`input[data-lifecycle-time-list-index="${index}"]`)?.focus();
      return;
    }
    if (lifecycleId && removeControlName) {
      const index = Number(button.dataset.lifecycleTimeListIndex);
      const current = readTimeListInputs(tab, lifecycleId, removeControlName);
      const next = current.filter((_item, idx) => idx !== index);
      writeLifecycleSettings(tab, lifecycleId, removeControlName, next);
    }
  });
}

function bindDataSourceLifecycleBridge() {
  window.appBridge?.onDataSourceCommand?.(async (message) => {
    try {
      await executeDataSourceCommand(message?.tabId, message?.command, message?.dataSourceId);
      window.appBridge.sendDataSourceCommandResult?.({
        requestId: message?.requestId,
        ok: true,
        running: message?.dataSourceId ? tabTimers.has(message.dataSourceId) : tabIsRunning(state.tabs.find((tab) => tab.id === message?.tabId)),
        runningTabIds: runningTabIds()
      });
    } catch (err) {
      window.appBridge.sendDataSourceCommandResult?.({
        requestId: message?.requestId,
        ok: false,
        error: err?.message || String(err),
        running: message?.dataSourceId ? tabTimers.has(message.dataSourceId) : tabIsRunning(state.tabs.find((tab) => tab.id === message?.tabId)),
        runningTabIds: runningTabIds()
      });
    }
  });

  window.appBridge?.onDataSourceConfigPatch?.((message) => {
    const tab = state.tabs.find((item) => item.id === message?.tabId);
    const source = tab?.dataSources.find((item) => item.id === message?.dataSourceId);
    if (!source) return;
    source.providerConfig = normalizeProviderConfig({ ...source.providerConfig, ...(message.partial || {}) });
    invalidateSource(source.id);
    state.historyBySource[source.id] = [];
    flowTapeHistoryBySource.delete(source.id);
    latestBySource.delete(source.id);
    for (const widget of sourceView(tab, source, getWidgetDefinition).widgets) clearWidgetData(tab.id, widget.id);
    if (tab.id === state.activeTabId) { applyTabToForm(tab); renderWidgets(); }
    if (source.providerKey === 'local-tape-dumps') setTabStatus(source.id, tapeDumpRefreshHint);
    else if (tabTimers.has(source.id)) startTabPolling(source.id);
    persistUiState();
  });

  window.appBridge?.onDataSourceLifecycleUiUpdated?.((message) => {
    updateLifecycleUiFromResponse(message);
    renderDataSourceLifecycleControls(activeTab());
  });
}

async function init() {
  profilerEnabled = Boolean(await window.appBridge.isProfilerEnabled?.());
  bindMcpRuntimeBridge();
  bindDataSourceLifecycleBridge();
  bindWidgetEventSubscribers();
  populateWidgetTypeSelect();
  bindEvents();
  const loaded = await window.appBridge.loadState();
  state.tabs = loaded.tabs || [];
  migrateWidgetTitles(state.tabs);
  for (const tab of state.tabs) {
    for (const widget of tab.widgets || []) migrateDailyPriceWidgetConfig(widget);
  }
  state.activeTabId = loaded.activeTabId || state.tabs[0]?.id;
  state.historyBySource = loaded.historyBySource && typeof loaded.historyBySource === 'object'
    ? loaded.historyBySource
    : {};

  if (!state.tabs.length) addTab();

  for (const tab of state.tabs) {
    const legacyProviderConfig = tab.providerConfig || {};
    normalizeTabDataSources(tab, getWidgetDefinition, defaultExpiry());
    for (const source of tab.dataSources) {
      if (!source.providerConfig.expiryStart && source.providerKey === 'tradingview') source.providerConfig.expiryStart = source.providerConfig.expiry || defaultExpiry();
      ensureTabHistoryPolicy(sourceView(tab, source, getWidgetDefinition));
    }
    for (const widget of tab.widgets || []) {
      widget.config ||= {};
      if (widget.type === 'tail-skew-line' && widget.config.tailSteps == null) {
        widget.config.tailSteps = Math.max(1, Number(legacyProviderConfig.tailSteps) || 3);
      }
      if (!widget.config.expiryStart && widget.config.expiry) {
        widget.config.expiryStart = widget.config.expiry;
      }
    }
    for (const source of tab.dataSources) trimHistoryForTab(sourceView(tab, source, getWidgetDefinition));
  }

  if (!state.activeTabId) state.activeTabId = state.tabs[0].id;

  applyTabToForm(activeTab());
  renderTabs();
  renderWidgets();
  updatePollingControlsForActiveTab();
  setTabStatus(state.activeTabId, 'ready');
  await syncDataSourcesToMain();
  persistUiState();
  if (profilerEnabled) {
    console.info('[IS-VOL profiler] enabled: window.isVolProfiler.summary(), window.isVolProfiler.export(), window.isVolProfiler.clear()');
  }
}

init();
