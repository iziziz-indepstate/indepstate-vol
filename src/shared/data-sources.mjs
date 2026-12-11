export const DATA_SOURCE_LABELS = {
  tradingview: 'TradingView',
  theblock: 'The Block',
  'tape-contract': 'Tape Contract',
  'local-tape-dumps': 'Local. Tape Dumps'
};

export function defaultSourceConfig(providerKey, expiry = '') {
  if (providerKey === 'local-tape-dumps') return { directory: '', filter: 'weekly-50k', startDate: '', endDate: '' };
  const common = { pollSec: 5, keepPoints: 200, saveRawSnapshots: true, compactHistorySnapshots: true };
  if (providerKey === 'tradingview') return {
    ...common, apiBase: 'https://scanner.tradingview.com', ticker: 'AMEX:SPY',
    root: 'SPY', expiryStart: expiry, expiryEnd: '', yahooSymbol: 'SPY'
  };
  return providerKey === 'tape-contract' ? { ...common, root: 'SPY' } : common;
}

export function widgetProviderKey(tab, definition) {
  return definition?.providerKey === 'tape-contract' && tab.flowProviderKey === 'local-tape-dumps'
    ? 'local-tape-dumps' : definition?.providerKey;
}

export function setTabFlowProvider(tab, providerKey) {
  if (!['tape-contract', 'local-tape-dumps'].includes(providerKey)) return null;
  const index = tab.dataSources.findIndex((source) => ['tape-contract', 'local-tape-dumps'].includes(source.providerKey));
  if (index < 0 || tab.dataSources[index].providerKey === providerKey) return null;
  const previous = tab.dataSources[index];
  const source = tab.inactiveFlowSource?.providerKey === providerKey
    ? tab.inactiveFlowSource
    : { id: `${tab.id}:source:${providerKey}`, providerKey, providerConfig: defaultSourceConfig(providerKey) };
  tab.flowProviderKey = providerKey;
  tab.dataSources[index] = source;
  tab.inactiveFlowSource = previous;
  return { previous, source };
}

export function ensureDataSource(tab, providerKey, expiry = '') {
  if (!providerKey) return null;
  tab.dataSources ||= [];
  let source = tab.dataSources.find((item) => item.providerKey === providerKey);
  if (!source) {
    source = { id: `${tab.id}:source:${providerKey}`, providerKey, providerConfig: defaultSourceConfig(providerKey, expiry) };
    tab.dataSources.push(source);
  }
  return source;
}

export function normalizeTabDataSources(tab, getDefinition, expiry = '') {
  if (!Array.isArray(tab.dataSources)) {
    tab.dataSources = [];
    if (tab.providerKey) {
      const source = ensureDataSource(tab, tab.providerKey, expiry);
      source.providerConfig = { ...source.providerConfig, ...(tab.providerConfig || {}) };
      if (!tab.providerConfig?.expiryStart && tab.providerConfig?.expiry) source.providerConfig.expiryStart = tab.providerConfig.expiry;
    }
  }
  // Preserve the first configuration when recovering duplicate providers.
  const seen = new Set();
  tab.dataSources = tab.dataSources.filter((source) => {
    if (!source?.providerKey || seen.has(source.providerKey)) return false;
    seen.add(source.providerKey);
    source.id ||= `${tab.id}:source:${source.providerKey}`;
    const saved = source.providerConfig || {};
    source.providerConfig = { ...defaultSourceConfig(source.providerKey, expiry), ...saved };
    if (source.providerKey === 'tradingview' && !saved.expiryStart && saved.expiry) source.providerConfig.expiryStart = saved.expiry;
    return true;
  });
  for (const widget of tab.widgets || []) ensureDataSource(tab, widgetProviderKey(tab, getDefinition(widget.type)), expiry);
  if (!tab.dataSources.length && !(tab.widgets || []).length) ensureDataSource(tab, 'tradingview', expiry);
  delete tab.providerKey;
  delete tab.providerConfig;
  return tab;
}

export function sourceForWidget(tab, widget, getDefinition) {
  const providerKey = tab && widgetProviderKey(tab, getDefinition(widget?.type));
  return tab?.dataSources?.find((source) => source.providerKey === providerKey) || null;
}

export function sourceView(tab, source, getDefinition) {
  if (!tab || !source) return null;
  return {
    ...source, tabId: tab.id, title: `${tab.title} / ${DATA_SOURCE_LABELS[source.providerKey] || source.providerKey}`,
    widgets: (tab.widgets || []).filter((widget) => widgetProviderKey(tab, getDefinition(widget.type)) === source.providerKey)
  };
}
