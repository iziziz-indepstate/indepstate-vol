const path = require('path');
const { app, BrowserWindow, dialog, ipcMain, Menu } = require('electron');
const { loadState, saveUiState } = require('./store.cjs');
const { appConfigPath, readAppConfig, readTradingViewCookie, saveTapeDumpRecorderConfig } = require('./app-config.cjs');
const { loadLocalMarketSeries } = require('./local-market-data.cjs');
const { loadBreadthNotes } = require('./breadth-notes-source.cjs');
const { createMarketDataService } = require('./market-data-providers.cjs');
const { createRealizedCorrelationService } = require('./realized-correlation-provider.cjs');
const { createCorrelationHarService, createHarScheduler } = require('./correlation-har-service.cjs');
const { createTradingCalendarProvider } = require('./trading-calendar-provider.cjs');
const { createVixResponseService } = require('./vix-response-service.cjs');
const { createVixeqDynamicsService } = require('./vixeq-dynamics-service.cjs');
const { createSellOffExhaustionService } = require('./sell-off-exhaustion-service.cjs');
const { startAutoUpdater } = require('./auto-updater.cjs');
const { startMcpServer } = require('./mcp-server.cjs');
const { defaultRawSnapshotDir, saveRawSnapshotAsync } = require('./raw-snapshot-store.cjs');
const { defaultSkewHistoryDir, saveSkewHistory, loadSkewHistory } = require('./skew-history-store.cjs');
const {
  defaultAtmStraddleSnapshotDir,
  loadAtmStraddleSnapshotsAsync,
  saveAtmStraddleSnapshotAsync
} = require('./atm-straddle-snapshot-store.cjs');
const { createDataSourceLifecycleRegistry } = require('./data-source-lifecycle.cjs');
const profiler = require('./profiler.cjs');

app.setName('IS-VOL');

let mainWindow = null;
let mcpServer = null;
let persistedState = null;
let scheduledStateSaveTimer = null;
let scheduledStateSavePromise = Promise.resolve();
let dataSourceLifecycleRegistry = null;
let dataSourceLifecycleTimer = null;
let mainPluginCleanup = null;
let quitFlush = null;
let harScheduler = null;
let rendererCommandSeq = 0;
const pendingRendererCommands = new Map();
const rendererRunningTabIds = new Set();

const DEFAULT_STATE = {
  activeTabId: 'tab-1',
  tabs: [
    {
      id: 'tab-1',
      title: 'SPY Skew',
      providerKey: 'tradingview',
      providerConfig: {
        apiBase: 'https://scanner.tradingview.com',
        ticker: 'AMEX:SPY',
        root: 'SPY',
        expiryStart: '',
        expiryEnd: '',
        yahooSymbol: 'SPY',
        pollSec: 5,
        keepPoints: 200
      },
      widgets: [
        { id: 'w-atm-1', type: 'atm-skew-line', title: 'ATM Call-Put Skew' },
        { id: 'w-tail-1', type: 'tail-skew-line', title: 'Tail Put-Call Skew', config: { tailSteps: 3 } }
      ]
    },
    {
      id: 'tab-2',
      title: 'nDate Put Skew',
      providerKey: 'tradingview',
      providerConfig: {
        apiBase: 'https://scanner.tradingview.com',
        ticker: 'AMEX:SPY',
        root: 'SPY',
        expiryStart: '',
        expiryEnd: '',
        yahooSymbol: 'SPY',
        pollSec: 5,
        keepPoints: 200
      },
      widgets: [
        {
          id: 'w-ndate-1',
          type: 'ndate-skew-velocity-put-line',
          title: 'nDate-Skew-Velocity-Put',
          config: { baseStrike: 500, expiryStart: '', expiryEnd: '' }
        },
        {
          id: 'w-ndate-call-1',
          type: 'ndate-skew-velocity-call-line',
          title: 'nDate-Skew-Velocity-Call',
          config: { baseStrike: 500, expiryStart: '', expiryEnd: '' }
        }
      ]
    }
  ],
  historyBySource: {}
};

const SKEW_METRICS = [
  {
    key: 'dAtm',
    compute: ({ atmPutIv, atmCallIv }) => {
      if (atmPutIv == null || atmCallIv == null) return null;
      return atmCallIv - atmPutIv;
    }
  }
];

function profilerEnabledFromLaunch() {
  const argv = process.argv.map((arg) => String(arg).toLowerCase());
  const env = String(process.env.IS_VOL_PROFILER || '').toLowerCase();
  return argv.includes('--profile')
    || argv.includes('--profiler')
    || argv.includes('--is-vol-profiler')
    || ['1', 'true', 'yes', 'on'].includes(env);
}

function savePersistedStateNow(detail = {}) {
  if (!persistedState) return Promise.resolve();
  harScheduler?.sync();
  return profiler.measure('state:save-scheduled', detail, () => saveUiState(app.getPath('userData'), persistedState));
}

function cancelScheduledStateSave() {
  if (!scheduledStateSaveTimer) return;
  clearTimeout(scheduledStateSaveTimer);
  scheduledStateSaveTimer = null;
}

function schedulePersistedStateSave(detail = {}, delayMs = 2500) {
  const effectiveDelayMs = Math.max(60000, Number(delayMs) || 0);
  if (scheduledStateSaveTimer) return;
  scheduledStateSaveTimer = setTimeout(() => {
    scheduledStateSaveTimer = null;
    scheduledStateSavePromise = savePersistedStateNow(detail)
      .catch((err) => console.warn('Failed to save scheduled state', err));
  }, effectiveDelayMs);
}

async function flushScheduledStateSave() {
  if (scheduledStateSaveTimer) {
    clearTimeout(scheduledStateSaveTimer);
    scheduledStateSaveTimer = null;
    await savePersistedStateNow({ reason: 'flush' });
  }
  await scheduledStateSavePromise;
}

function createWindow() {
  const win = new BrowserWindow({
    title: 'IS-VOL',
    width: 1300,
    height: 900,
    icon: path.join(__dirname, '../../assets/app.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  win.loadFile(path.join(__dirname, '../renderer/index.html'));
  win.on('page-title-updated', (event) => {
    event.preventDefault();
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  mainWindow = win;
}

function sendDataSourceCommandToRenderer(tabId, command, dataSourceId) {
  const runningId = dataSourceId || tabId;
  if (!mainWindow || mainWindow.isDestroyed()) {
    return Promise.resolve({ ok: false, error: 'Renderer window is not available', running: rendererRunningTabIds.has(runningId) });
  }

  const requestId = `datasource-command-${Date.now()}-${rendererCommandSeq += 1}`;
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      pendingRendererCommands.delete(requestId);
      resolve({ ok: false, error: `Timed out running datasource command: ${command}`, running: rendererRunningTabIds.has(runningId) });
    }, 30000);
    pendingRendererCommands.set(requestId, { resolve, timeout, tabId, dataSourceId });
    mainWindow.webContents.send('datasource:command', { requestId, tabId, command, dataSourceId });
  });
}

function syncDataSourcesFromRenderer(payload = {}) {
  rendererRunningTabIds.clear();
  for (const tabId of Array.isArray(payload.runningTabIds) ? payload.runningTabIds : []) {
    if (tabId) rendererRunningTabIds.add(tabId);
  }
  dataSourceLifecycleRegistry?.syncDataSources(Array.isArray(payload.tabs) ? payload.tabs : []);
  return dataSourceLifecycleRegistry?.getUiExtensions() || {};
}

function patchDataSourceConfig(tabId, partial, dataSourceId) {
  if (!tabId || !partial || typeof partial !== 'object') return { ok: false, error: 'tabId and partial config are required' };
  const current = persistedState || loadState(app.getPath('userData'), DEFAULT_STATE);
  const tabs = Array.isArray(current.tabs) ? current.tabs : [];
  const tab = tabs.find((item) => item.id === tabId);
  if (!tab) return { ok: false, error: `Unknown datasource tab: ${tabId}` };
  const source = dataSourceId ? tab.dataSources?.find((item) => item.id === dataSourceId) : tab;
  if (!source) return { ok: false, error: 'Unknown data source' };
  source.providerConfig = { ...(source.providerConfig || {}), ...partial };
  persistedState = { ...current, tabs };
  schedulePersistedStateSave({ reason: 'datasource-config-patch', tabId });
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('datasource:config-patch', { tabId, dataSourceId, partial });
  }
  return { ok: true };
}

async function activateMainPlugins(appConfig, configFile) {
  const { activateMainAppPlugins, appMainPluginManifests } = require('../plugins/main-index.cjs');
  mainPluginCleanup = activateMainAppPlugins(appMainPluginManifests, {
    appConfig,
    tapeDumpDirectory: path.join(path.dirname(configFile), 'Data', 'Tape Dumps'),
    saveTapeDumpRecorder: (settings) => saveTapeDumpRecorderConfig(configFile, settings),
    chooseTapeDumpDirectory: async (event) => {
      const owner = BrowserWindow.fromWebContents(event.sender);
      const options = { title: 'Choose a Tape CSV recording folder', properties: ['openDirectory', 'createDirectory'] };
      const result = await (owner ? dialog.showOpenDialog(owner, options) : dialog.showOpenDialog(options));
      return result.canceled ? null : result.filePaths[0];
    },
    ipc: {
      handle(channel, listener) {
        ipcMain.handle(channel, listener);
        return () => ipcMain.removeHandler(channel);
      }
    },
    profiler,
    dataSources: {
      registerLifecycle: (descriptor) => dataSourceLifecycleRegistry.registerLifecycle(descriptor)
    }
  });
}

function startDataSourceLifecycleLoop() {
  if (dataSourceLifecycleTimer) clearInterval(dataSourceLifecycleTimer);
  dataSourceLifecycleTimer = setInterval(() => {
    dataSourceLifecycleRegistry?.tick()
      .then(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('datasource:lifecycle-ui-updated', dataSourceLifecycleRegistry.getUiExtensions());
        }
      })
      .catch((err) => console.warn('DataSource lifecycle tick failed', err));
  }, 15000);
}

app.whenReady().then(async () => {
  profiler.setEnabled(profilerEnabledFromLaunch());
  const configFile = appConfigPath(app);
  const appConfig = await readAppConfig(configFile).catch((err) => console.warn(err.message));
  startAutoUpdater();
  Menu.setApplicationMenu(null);
  const marketDataService = createMarketDataService({
    cacheDir: path.join(app.getPath('userData'), 'market-data-cache')
  });
  const correlationService = createRealizedCorrelationService({
    cacheDir: path.join(app.getPath('userData'), 'realized-correlation-cache')
  });
  const tradingCalendarProvider = createTradingCalendarProvider({
    cacheDir: path.join(app.getPath('userData'), 'trading-calendar-cache')
  });
  const vixResponseService = createVixResponseService({
    marketData: createMarketDataService({ cacheDir: path.join(app.getPath('userData'), 'vix-response-cache') }),
    getMarketHolidays: tradingCalendarProvider.getMarketHolidays
  });
  const vixeqDynamicsService = createVixeqDynamicsService({
    marketData: createMarketDataService({ cacheDir: path.join(app.getPath('userData'), 'vixeq-dynamics-cache') }),
    getMarketHolidays: tradingCalendarProvider.getMarketHolidays
  });
  const sellOffExhaustionService = createSellOffExhaustionService({
    marketData: createMarketDataService({
      cacheDir: path.join(app.getPath('userData'), 'sell-off-exhaustion-cache'),
      fetchImpl: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(12_000) })
    }),
    getMarketHolidays: tradingCalendarProvider.getMarketHolidays,
    defaultNotesDirectory: path.join(app.getPath('documents'), 'IS', 'indepstate', 'Journal', 'Days')
  });
  const harService = createCorrelationHarService({ directory: path.join(app.getPath('documents'), 'IS-VOL', 'Data', 'Correlation-HAR'),
    getMarketHolidays: (date) => tradingCalendarProvider.getMarketHolidays(date) });
  harScheduler = createHarScheduler({ service: harService,
    getTabs: () => (persistedState || loadState(app.getPath('userData'), DEFAULT_STATE)).tabs });
  harScheduler.sync();
  dataSourceLifecycleRegistry = createDataSourceLifecycleRegistry({
    command: sendDataSourceCommandToRenderer,
    patchConfig: patchDataSourceConfig,
    isRunning: (tabId) => rendererRunningTabIds.has(tabId)
  });

  ipcMain.handle('state:load', async () => {
    persistedState = loadState(app.getPath('userData'), DEFAULT_STATE);
    return persistedState;
  });

  ipcMain.handle('state:save', async (_evt, state) => {
    const current = persistedState || loadState(app.getPath('userData'), DEFAULT_STATE);
    persistedState = {
      ...current,
      activeTabId: state?.activeTabId || current.activeTabId,
      tabs: Array.isArray(state?.tabs) ? state.tabs : current.tabs,
      historyBySource: state?.historyBySource && typeof state.historyBySource === 'object'
        ? state.historyBySource
        : (current.historyBySource || {})
    };
    cancelScheduledStateSave();
    harScheduler.sync();
    await profiler.measure('state:save', {
      tabs: Array.isArray(persistedState?.tabs) ? persistedState.tabs.length : 0
    }, () => saveUiState(app.getPath('userData'), persistedState));
    return { ok: true };
  });

  ipcMain.handle('datasource:sync-tabs', async (_evt, payload) => {
    return { ok: true, lifecycleUiByTab: syncDataSourcesFromRenderer(payload || {}) };
  });

  ipcMain.handle('datasource:command', async (_evt, payload) => {
    const tabId = payload?.tabId;
    const command = payload?.command;
    if (!tabId || !['start', 'stop', 'refresh'].includes(command)) {
      return { ok: false, error: 'Invalid datasource command' };
    }
    return sendDataSourceCommandToRenderer(tabId, command, payload?.dataSourceId);
  });

  ipcMain.handle('datasource:lifecycle-ui', async () => ({
    ok: true,
    lifecycleUiByTab: dataSourceLifecycleRegistry?.getUiExtensions() || {}
  }));

  ipcMain.handle('datasource:update-lifecycle-settings', async (_evt, payload) => {
    const tabId = payload?.tabId;
    const lifecycleId = payload?.lifecycleId;
    const values = payload?.values && typeof payload.values === 'object' ? payload.values : {};
    if (!tabId || !lifecycleId) return { ok: false, error: 'tabId and lifecycleId are required' };
    const current = {
      ...(persistedState || loadState(app.getPath('userData'), DEFAULT_STATE)),
      tabs: Array.isArray(payload?.tabs) ? payload.tabs : (persistedState || loadState(app.getPath('userData'), DEFAULT_STATE)).tabs
    };
    const tab = (Array.isArray(current.tabs) ? current.tabs : []).find((item) => item.id === tabId);
    const source = payload?.dataSourceId ? tab?.dataSources?.find((item) => item.id === payload.dataSourceId) : tab;
    if (!source) return { ok: false, error: 'Unknown data source' };
    if (source) {
      source.providerConfig ||= {};
      source.providerConfig.lifecycleSettings ||= {};
      source.providerConfig.lifecycleSettings[lifecycleId] = values;
      persistedState = current;
      schedulePersistedStateSave({ reason: 'datasource-lifecycle-settings', tabId, lifecycleId });
    }
    syncDataSourcesFromRenderer({
      tabs: current.tabs,
      runningTabIds: Array.isArray(payload?.runningTabIds) ? payload.runningTabIds : Array.from(rendererRunningTabIds)
    });
    return { ok: true, lifecycleUiByTab: dataSourceLifecycleRegistry?.getUiExtensions() || {} };
  });

  ipcMain.on('datasource:command-result', (_evt, result) => {
    const request = pendingRendererCommands.get(result?.requestId);
    if (!request) return;
    clearTimeout(request.timeout);
    pendingRendererCommands.delete(result.requestId);
    if (Array.isArray(result?.runningTabIds)) {
      rendererRunningTabIds.clear();
      for (const id of result.runningTabIds) rendererRunningTabIds.add(id);
    } else {
      const id = request.dataSourceId || request.tabId;
      if (result?.running) rendererRunningTabIds.add(id);
      else rendererRunningTabIds.delete(id);
    }
    request.resolve(result || { ok: true, running: rendererRunningTabIds.has(request.tabId) });
  });

  ipcMain.handle('state:save-ui', async (_evt, uiState) => {
    const current = persistedState || loadState(app.getPath('userData'), DEFAULT_STATE);
    persistedState = {
      ...current,
      activeTabId: uiState?.activeTabId || current.activeTabId,
      tabs: Array.isArray(uiState?.tabs) ? uiState.tabs : current.tabs
    };
    cancelScheduledStateSave();
    harScheduler.sync();
    await profiler.measure('state:save-ui', {
      tabs: Array.isArray(persistedState?.tabs) ? persistedState.tabs.length : 0
    }, () => saveUiState(app.getPath('userData'), persistedState));
    return { ok: true };
  });

  ipcMain.handle('state:append-history-point', async (_evt, payload) => {
    const tabId = payload?.dataSourceId || payload?.tabId;
    if (!tabId) return { ok: false, error: 'tabId is required' };
    const current = persistedState || loadState(app.getPath('userData'), DEFAULT_STATE);
    const historyBySource = {
      ...(current.historyBySource || {})
    };
    const rows = Array.isArray(historyBySource[tabId]) ? [...historyBySource[tabId]] : [];
    rows.push(payload.point);
    const keep = Math.max(20, Number(payload.keep) || 200);
    while (rows.length > keep) rows.shift();
    historyBySource[tabId] = rows;
    persistedState = {
      ...current,
      historyBySource
    };
    profiler.push({
      name: 'state:append-history-point',
      detail: {
        tabId,
        keep,
        history: rows.length
      },
      durationMs: 0
    });
    return { ok: true, history: rows.length };
  });

  ipcMain.handle('raw-snapshot:save', async (_evt, payload) => {
    return profiler.measure('raw-snapshot:save', {
      tabId: payload?.tab?.id,
      providerKey: payload?.tab?.providerKey
    }, () => saveRawSnapshotAsync(defaultRawSnapshotDir(app), payload || {}));
  });

  ipcMain.handle('atm-straddle-snapshot:save', async (_evt, payload) => {
    return profiler.measure('atm-straddle-snapshot:save', {
      symbol: payload?.snapshot?.symbol,
      tenor: payload?.snapshot?.tenor,
      expiry: payload?.snapshot?.expiry
    }, () => saveAtmStraddleSnapshotAsync(defaultAtmStraddleSnapshotDir(app), payload || {}));
  });

  ipcMain.handle('skew-history:save', (_evt, payload) => saveSkewHistory(defaultSkewHistoryDir(app), payload));
  ipcMain.handle('skew-history:load', (_evt, params) => loadSkewHistory(defaultSkewHistoryDir(app), params));

  ipcMain.handle('atm-straddle-snapshot:load', async (_evt, params) => {
    return profiler.measure('atm-straddle-snapshot:load', {
      tenor: params?.tenor,
      startDate: params?.startDate,
      endDate: params?.endDate
    }, () => loadAtmStraddleSnapshotsAsync(defaultAtmStraddleSnapshotDir(app), params || {}));
  });

  ipcMain.handle('market-data:load-local-series', async (_evt, source) => {
    return loadLocalMarketSeries(source);
  });

  ipcMain.handle('market-data:get-daily-history', async (_evt, params) => {
    return profiler.measure('market-data:get-daily-history', {
      symbol: params?.symbol,
      provider: params?.provider,
      dataMode: params?.dataMode
    }, () => marketDataService.getDailyHistory(params || {}));
  });

  ipcMain.handle('market-data:get-realized-correlation-inputs', async (_evt, params) => {
    return profiler.measure('market-data:get-realized-correlation-inputs', {
      startDate: params?.startDate, endDate: params?.endDate
    }, () => correlationService.getInputs(params || {}));
  });
  ipcMain.handle('market-data:get-correlation-har-state', (_evt, params) => harService.getState({ refresh: params?.refresh === true }));
  ipcMain.handle('market-data:get-vix-response', (_evt, params) => vixResponseService.getState({
    spxProvider: params?.spxProvider, ivProvider: params?.ivProvider,
    startDate: params?.startDate, endDate: params?.endDate, forceRefresh: params?.forceRefresh === true
  }));
  ipcMain.handle('market-data:get-vixeq-dynamics', (_evt, params) => vixeqDynamicsService.getState({
    startDate: params?.startDate, endDate: params?.endDate,
    vixeqLocalSource: params?.vixeqLocalSource, forceRefresh: params?.forceRefresh === true
  }));
  ipcMain.handle('market-data:get-breadth-notes', (_evt, params) => loadBreadthNotes({
    directory: params?.directory, startDate: params?.startDate, endDate: params?.endDate
  }));
  ipcMain.handle('market-data:get-sell-off-exhaustion', (_evt, params) => sellOffExhaustionService.getState({
    startDate: params?.startDate, endDate: params?.endDate, notesDirectory: params?.notesDirectory,
    forceRefresh: params?.forceRefresh === true
  }));

  ipcMain.handle('tradingview:get-snapshot', async (_evt, params) => {
    const { TradingViewProvider } = await import('../shared/tradingview-provider.js');
    const provider = new TradingViewProvider({
      marketCalendar: tradingCalendarProvider,
      cookie: await readTradingViewCookie(configFile)
    });
    return profiler.measure('tradingview:get-snapshot', {
      ticker: params?.ticker,
      root: params?.root,
      expiryStart: params?.expiryStart || params?.expiry,
      expiryEnd: params?.expiryEnd
    }, () => provider.fetchSnapshot(params || {}, SKEW_METRICS));
  });

  ipcMain.handle('theblock:get-snapshot', async (_evt, params) => {
    const { TheBlockProvider } = await import('../shared/theblock-provider.js');
    const provider = new TheBlockProvider();
    return profiler.measure('theblock:get-snapshot', {
      chartIds: Array.isArray(params?.chartIds) ? params.chartIds.length : null
    }, () => provider.fetchSnapshot(params || {}));
  });

  ipcMain.handle('profiler:export', async (_evt, rendererEvents) => {
    return profiler.exportEvents(app.getPath('userData'), rendererEvents || []);
  });

  ipcMain.handle('profiler:is-enabled', async () => profiler.isEnabled());

  await activateMainPlugins(appConfig, configFile)
    .catch((err) => console.warn('Failed to activate main plugins', err));
  createWindow();
  startDataSourceLifecycleLoop();
  mcpServer = startMcpServer({
    getWindow: () => mainWindow
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', (event) => {
  if (quitFlush) {
    event.preventDefault();
    return;
  }
  harScheduler?.stop();
  const stateFlush = scheduledStateSaveTimer ? flushScheduledStateSave() : null;
  if (mcpServer) {
    mcpServer.close().catch(() => {});
    mcpServer = null;
  }
  if (dataSourceLifecycleTimer) {
    clearInterval(dataSourceLifecycleTimer);
    dataSourceLifecycleTimer = null;
  }
  const pluginFlush = mainPluginCleanup?.();
  mainPluginCleanup = null;
  dataSourceLifecycleRegistry?.cleanup();
  if (stateFlush || pluginFlush) {
    event.preventDefault();
    quitFlush = Promise.allSettled([stateFlush, pluginFlush]).finally(() => {
      quitFlush = null;
      app.quit();
    });
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
