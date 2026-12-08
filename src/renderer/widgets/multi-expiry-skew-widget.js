import { ensureUPlotRuntime } from './widget-renderers.js';
import { normalizeSkewDelta, skewSessionDate } from '../../shared/zero-dte-skew-calculations.mjs';
import { createMultiExpirySeries, mergeSkewPoint, normalizeSkewExpirations, normalizeSkewSmoothing, skewIdentity, skewDisplayRange, skewLocalDate, normalizeSkewSide, migrateMultiExpirySkewConfig, normalizeRthStartOffset } from '../../shared/multi-expiry-skew.mjs';
import { skewHistorySession } from '../skew-history.js';

const states = new WeakMap();
const backfills = new WeakMap();
const colors = ['#a78bfa', '#38bdf8', '#fb923c', '#34d399', '#fb7185', '#facc15'];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dateInput = (v) => /^\d{8}$/.test(v || '') ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6)}` : v || '';

export function multiExpiryVisibilityOptions(lines, config, change, current = () => true,
  showPoints = (_plot, index) => lines[index - 1].data.filter(Number.isFinite).length === 1) {
  let pending = false;
  const hiddenSeries = () => config.hiddenSeries || (config.hiddenExpirations || []).map((expiry) => `${expiry}:spread`);
  const id = (line) => line.id || `${line.expiration}:${line.metric || 'spread'}`;
  const expirations = [...new Set(lines.map((line) => line.expiration))];
  return {
    series: [{}, ...lines.map((line) => ({ label: `${line.expiration} ${ { put: 'Put', call: 'Call', spread: 'Put − Call' }[line.metric || 'spread']}`,
      stroke: colors[expirations.indexOf(line.expiration) % colors.length], width: 1.5,
      dash: line.metric === 'call' ? [6, 4] : [],
      show: !hiddenSeries().includes(id(line)),
      spanGaps: true, points: { show: showPoints, size: 4 } }))],
    hooks: { setSeries: [(plot, _index, options) => {
      if (typeof options.show !== 'boolean' || pending || !current()) return;
      pending = true;
      // Legend isolation may toggle several lines in one event; persist the final state once.
      queueMicrotask(() => {
        pending = false;
        if (!current()) return;
        const hidden = new Set(hiddenSeries());
        lines.forEach((line, i) => {
          if (plot.series[i + 1].show === false) hidden.add(id(line));
          else hidden.delete(id(line));
        });
        if (hidden.size === hiddenSeries().length && hiddenSeries().every((key) => hidden.has(key))) return;
        config.hiddenSeries = [...hidden];
        change();
      });
    }] }
  };
}

function dateControl(label, key, timeKey, config) {
  const date = config[key];
  const mode = date === 'today' ? 'today' : date ? 'date' : '';
  return `<div class="multi-skew-date-bound"><label>${label} <select data-skew-date-mode="${key}" aria-label="${label} date mode">
      <option value="today"${mode === 'today' ? ' selected' : ''}>Today</option>
      <option value="date"${mode === 'date' ? ' selected' : ''}>Date</option>
      <option value=""${mode === '' ? ' selected' : ''}>No limit</option>
    </select></label>
    ${mode === 'date' ? `<input data-skew-setting="${key}" type="date" aria-label="${label} date" value="${esc(date)}" />` : ''}
    ${config.rthOnly ? '' : `<input data-skew-setting="${timeKey}" type="time" step="1" aria-label="${label} time (local)" title="Local chart time; requires ${label} date" value="${esc(config[timeKey])}" />`}
    </div>`;
}

function controls(config) {
  return `<div class="straddle-controls">
    <label>D <input data-skew-setting="targetDelta" type="number" min="0.01" max="0.49" step="0.01" value="${config.targetDelta}" /></label>
    <label>Side <select data-skew-setting="side">${[
      ['put', 'Put'], ['call', 'Call'], ['both', 'Both'], ['spread', 'Put − Call']
    ].map(([value, label]) => `<option value="${value}"${config.side === value ? ' selected' : ''}>${label}</option>`).join('')}</select></label>
    <label>Smoothing <select data-skew-setting="smoothing">${[
      ['linear', 'Linear'], ['ma5', 'Moving average 5 points'], ['ma15', 'Moving average 15 points']
    ].map(([value, label]) => `<option value="${value}"${config.smoothing === value ? ' selected' : ''}>${label}</option>`).join('')}</select></label>
    </div><details data-skew-expirations${config.expirationsExpanded !== false ? ' open' : ''}><summary>Settings</summary>
    <div class="straddle-controls">
    <label class="straddle-checkbox" title="Mon–Fri, 09:30–16:00 America/New_York"><input data-skew-setting="rthOnly" type="checkbox"${config.rthOnly ? ' checked' : ''} /> RTH only</label>
    ${config.rthOnly ? `<label title="Daily offset from 09:30 America/New_York">RTH start + (min) <input data-skew-setting="rthStartOffsetMinutes" type="number" min="0" max="390" step="1" value="${config.rthStartOffsetMinutes}" /></label>` : ''}
    ${dateControl('From', 'startDate', 'startTime', config)}
    ${dateControl('To', 'endDate', 'endTime', config)}
    </div><div class="multi-skew-expirations">
    ${config.expirations.map((expiry, i) => `<div class="multi-skew-expiry"><label>Exp <input data-skew-expiry="${i}" type="date" value="${esc(dateInput(expiry))}" /></label><button type="button" class="btn btn-compact" data-skew-remove="${i}" aria-label="Remove expiration">×</button></div>`).join('')}
    <button type="button" class="btn btn-compact" data-skew-add>Add expiration</button></div></details>`;
}

export function destroyMultiExpirySkewWidget(container) {
  const previous = states.get(container);
  if (previous?.midnightTimer != null) window.clearTimeout(previous.midnightTimer);
  previous?.unsubscribe?.forEach((unsubscribe) => unsubscribe());
  previous?.observer?.disconnect();
  previous?.chart?.destroy();
  states.delete(container);
}

function bindControls(container, config, live, change) {
  container.innerHTML = `${controls(config)}<div data-skew-status class="multi-skew-status">Loading history…</div><div data-skew-chart class="multi-skew-chart"></div>`;
  const expirationDetails = container.querySelector('[data-skew-expirations]');
  expirationDetails.addEventListener('toggle', () => {
    if (!live() || expirationDetails.open === (config.expirationsExpanded !== false)) return;
    config.expirationsExpanded = expirationDetails.open;
    change({ refresh: false });
  });
  container.querySelectorAll('[data-skew-setting]').forEach((input) => input.addEventListener('change', () => {
    const key = input.dataset.skewSetting;
    config[key] = key === 'rthOnly' ? input.checked : key === 'targetDelta' ? normalizeSkewDelta(input.value) : key === 'rthStartOffsetMinutes' ? normalizeRthStartOffset(input.value) : input.value;
    change();
  }));
  container.querySelectorAll('[data-skew-date-mode]').forEach((input) => input.addEventListener('change', () => {
    config[input.dataset.skewDateMode] = input.value === 'date' ? skewLocalDate() : input.value;
    change();
  }));
  container.querySelectorAll('[data-skew-expiry]').forEach((input) => input.addEventListener('change', () => {
    config.expirations[Number(input.dataset.skewExpiry)] = input.value.replaceAll('-', '');
    change();
  }));
  container.querySelectorAll('[data-skew-remove]').forEach((button) => button.addEventListener('click', () => {
    config.expirations.splice(Number(button.dataset.skewRemove), 1);
    change();
  }));
  container.querySelector('[data-skew-add]').addEventListener('click', () => { config.expirations.push(''); change(); });
}

function backfillHistory(widget, source, sourceGeneration, config, identities, history, snapshot) {
  const keys = new Map(identities.map((identity) => [JSON.stringify(identity), identity.expiration]));
  const previous = backfills.get(widget);
  const sameSource = previous?.sourceGeneration === sourceGeneration;
  const expirations = [...keys].filter(([key]) => !sameSource || !previous.keys.has(key)).map(([, expiration]) => expiration);
  const task = expirations.length
    ? skewHistorySession.capture(source, [{ ...widget, config: { ...config, expirations } }], [...(history || []), ...(snapshot ? [snapshot] : [])])
    : Promise.all([previous?.task, skewHistorySession.retry(source.id)]);
  backfills.set(widget, { keys, sourceGeneration, task });
  return task;
}

function queuePoints(state, expiration, points) {
  const changes = state.changes.get(expiration);
  const { startDate, endDate } = state.range.archive;
  for (const point of points) {
    const time = Date.parse(point.timestamp);
    const date = skewSessionDate(time);
    if ((startDate && date < startDate) || (endDate && date > endDate)) continue;
    changes.set(time, mergeSkewPoint(changes.get(time), point));
  }
}

async function loadArchive(state) {
  let canReuse = true;
  const warnings = [];
  const lines = await Promise.all(state.identities.map(async (identity) => {
    let points = [];
    try {
      if (!window.appBridge?.loadSkewHistory) throw new Error('Skew history loader is unavailable');
      const result = await window.appBridge.loadSkewHistory({ identity, ...state.range.archive });
      if (result?.ok !== true) throw new Error(result?.error || 'Skew history load failed');
      points = (result.documents || []).flatMap((document) => document.points);
      warnings.push(...(result.warnings || []).map((warning) => warning.message));
    } catch (err) {
      canReuse = false;
      warnings.push(err.message);
    }
    return { expiration: identity.expiration, points };
  }));
  return { canReuse, warnings, lines };
}

function updateHistory(state, archive) {
  const lines = state.identities.map((identity, i) => {
    const { expiration } = identity;
    const changes = state.changes.get(expiration);
    if (archive) queuePoints(state, expiration, skewHistorySession.pending(identity));
    const points = archive ? archive.lines[i].points.concat([...changes.values()]) : [...changes.values()];
    changes.clear();
    let latest = state.latest.get(expiration);
    for (const point of points) {
      const time = Date.parse(point.timestamp);
      if (!latest || time >= latest.time) {
        latest = { time, point: mergeSkewPoint(latest?.time === time ? latest.point : null, point) };
      }
    }
    state.latest.set(expiration, latest);
    return { expiration, points };
  });
  return state.result.update(lines);
}

function historyWarnings(state, side) {
  const warnings = [...state.warnings];
  for (const identity of state.identities) {
    const saveError = skewHistorySession.error(identity);
    if (saveError) warnings.push(`Save failed (will retry): ${saveError}`);
    const warning = state.latest.get(identity.expiration)?.point.warning;
    if (!warning) continue;
    const relevant = warning.split('; ').filter((message) =>
      message === 'No valid ATM pair' ? side !== 'spread'
        : message === 'No put delta bracket' ? side !== 'call'
          : message === 'No call delta bracket' ? side !== 'put' : true);
    if (relevant.length) warnings.push(`${identity.expiration}: ${relevant.join('; ')}`);
  }
  if (side !== 'spread' && state.result.missingAtm) {
    warnings.push(`${state.result.missingAtm} observations lack ATM IV; wing history requires original snapshots`);
  }
  return warnings;
}

export const multiExpirySkewWidget = {
  type: 'multi-expiry-skew', defaultTitle: 'Skew. Multi-Expiry', mode: 'table', gridSpan: 3, heightUnits: 2, requiresHistory: true,
  defaultConfig: { side: 'both', rthStartOffsetMinutes: 0, hiddenSeries: [], targetDelta: 0.25, expirations: [], hiddenExpirations: [], expirationsExpanded: true, startDate: 'today', endDate: 'today', startTime: '', endTime: '', smoothing: 'linear', rthOnly: false },
  destroy: destroyMultiExpirySkewWidget,
  async render({ container, source, sourceGeneration = 0, snapshot, history, widget, widgetData, onConfigChange, isCurrent = () => true }) {
    widget.config ||= {};
    migrateMultiExpirySkewConfig({ type: 'multi-expiry-skew', config: widget.config });
    let config = { ...multiExpirySkewWidget.defaultConfig, ...widget.config };
    config.side = normalizeSkewSide(config.side);
    config.hiddenSeries = [...config.hiddenSeries];
    config.expirations = Array.isArray(config.expirations) ? [...config.expirations] : [];
    config.hiddenExpirations = normalizeSkewExpirations(config.hiddenExpirations);
    config.targetDelta = normalizeSkewDelta(config.targetDelta);
    config.smoothing = normalizeSkewSmoothing(config.smoothing);
    config.rthOnly = config.rthOnly === true;
    config.rthStartOffsetMinutes = normalizeRthStartOffset(config.rthStartOffsetMinutes);
    const expirations = normalizeSkewExpirations(config.expirations);
    const identities = source ? expirations.map((expiration) => skewIdentity(source, expiration, config.targetDelta)) : [];
    const now = new Date();
    const range = skewDisplayRange(config, now);
    const signature = (value) => JSON.stringify([identities, sourceGeneration, range.start, range.end, value]);
    let state = states.get(container);
    const live = () => states.get(container) === state;
    const current = () => live() && isCurrent() && state.render === render;
    const change = (options) => {
      widget.config = { ...config };
      if (options?.refresh === false) state.key = signature(config);
      onConfigChange?.(options);
    };
    if (state?.widget !== widget || state.key !== signature(config)) {
      destroyMultiExpirySkewWidget(container);
      state = { widget, key: signature(config), config, identities, range };
      states.set(container, state);
      bindControls(container, config, live, change);
      if (identities.length && (config.startDate === 'today' || config.endDate === 'today')) {
        const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
        state.midnightTimer = globalThis.window?.setTimeout?.(() => {
          if (live()) onConfigChange?.({ persist: false });
        }, tomorrow - now);
      }
    } else {
      config = state.config;
    }
    const render = Symbol();
    state.render = render;
    const status = container.querySelector('[data-skew-status]');
    if (!source || !expirations.length) { status.textContent = 'Add fixed expiration dates to start recording Skew.'; return; }
    if (state.range.start > state.range.end) {
      status.textContent = 'From must be on or before To.'; return;
    }
    try {
      if (!state.result) {
        state.result = createMultiExpirySeries(expirations, config, state.range);
        state.changes = new Map(expirations.map((expiry) => [expiry, new Map()]));
        state.latest = new Map();
        state.unsubscribe = identities.map((identity) =>
          skewHistorySession.subscribe(identity, (points) => queuePoints(state, identity.expiration, points)));
      }
      if (!state.loaded) {
        state.loading ||= (async () => {
          await backfillHistory(widget, source, sourceGeneration, config, identities, history, snapshot);
          return loadArchive(state);
        })();
      }
      const archive = state.loading ? await state.loading : null;
      if (!current()) return;
      if (archive) {
        state.loaded = archive.canReuse;
        state.warnings = archive.warnings;
        state.loading = null;
      }
      if (updateHistory(state, archive)) state.chartDirty = true;
      const { series, counts } = state.result;
      const warnings = historyWarnings(state, config.side);
      const pointCount = counts.reduce((total, count) => total + count, 0);
      status.textContent = `${pointCount} points${warnings.length ? ` · ${[...new Set(warnings)].join(' | ')}` : ''}`;
      widgetData?.publish?.({ type: 'multi-expiry-skew', status: warnings.length ? 'warning' : 'ok', config, series, warnings });
      if (state.chart) {
        if (state.chartDirty) state.chart.setData([series.x, ...series.lines.map((line) => line.data)]);
        state.chartDirty = false;
        return;
      }
      if (!pointCount) return;
      const UPlot = await ensureUPlotRuntime();
      if (!current()) return;
      const host = container.querySelector('[data-skew-chart]');
      const chartSize = () => ({ width: Math.max(180, host.clientWidth),
        height: Math.max(80, host.clientHeight - (state.chart?.root.querySelector('.u-legend')?.getBoundingClientRect().height ?? 24)) });
      const options = {
        ...chartSize(),
        cursor: { drag: { x: false, y: false } }, legend: { show: true },
        // Ordinal spacing compresses time gaps while labels/hover keep the actual timestamps.
        scales: { x: { time: true, distr: 2 }, y: { range: (_u, min, max) => {
          const pad = Math.max((max - min) * 0.1, 0.1);
          return [min - pad, max + pad];
        } } },
        axes: [{ stroke: '#a1a1aa', grid: { show: false } }, { stroke: '#a1a1aa', size: 55, label: 'Skew (vol pts)',
          values: (_u, ticks) => ticks.map((v) => `${v.toFixed(2)}`), grid: { stroke: '#ffffff18' } }],
        ...multiExpiryVisibilityOptions(series.lines, config, () => change({ refresh: false }), live,
          (_plot, index) => counts[index - 1] === 1)
      };
      state.chart = new UPlot(options, [series.x, ...series.lines.map((line) => line.data)], host);
      state.chartDirty = false;
      state.chart.setSize(chartSize());
      if (typeof ResizeObserver !== 'undefined') {
        state.observer = new ResizeObserver(() => { if (live()) state.chart.setSize(chartSize()); });
        state.observer.observe(host);
      }
    } catch (err) { if (current()) status.textContent = `Skew: ${err.message}`; }
  }
};
