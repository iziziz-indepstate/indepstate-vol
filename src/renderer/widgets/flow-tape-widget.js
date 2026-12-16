import { buildFlowTapeProfile } from '../../shared/flow-tape-profile.mjs';
import { FLOW_TAPE_DOTS, flowTapeLookbackMinutes } from '../../shared/flow-tape-history.mjs';

const contracts = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const compactContracts = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const spotPrice = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const optionTypes = [
  { key: 'call', label: 'Call', color: '#f97316' },
  { key: 'put', label: 'Put', color: '#3b82f6' }
];
const sides = ['sell', 'buy'];

function formatNet(value) {
  if (value == null) return '—';
  return `${value > 0 ? '+' : ''}${contracts.format(value === 0 ? 0 : value)}`;
}

function hasHistoricalNet(history) {
  return history?.some((entry) => entry?.call || entry?.put) ?? false;
}

function renderLane(strike, type, volume, maxVolume, { netMode, history, showDots }) {
  const netValue = volume?.net ?? 0;
  const bars = sides.map((side) => {
    const total = netMode ? netValue * (side === 'sell' ? -1 : 1) : volume?.[side] ?? 0;
    if (total <= 0) return '<div class="flow-tape-half"></div>';
    const width = 80 * total / maxVolume;
    const matched = netMode ? 0 : volume.matched;
    const matchedWidth = 100 * matched / total;
    const name = `${contracts.format(strike)} ${type.label}`;
    const net = formatNet(netValue);
    const detail = netMode ? `${name} NET ${net} contracts`
      : `${name} ${side.toUpperCase()} ${contracts.format(total)} contracts · Matched ${contracts.format(matched)} · Net ${net}`;
    const label = total >= 1000 ? compactContracts.format(total) : contracts.format(total);
    return `<div class="flow-tape-half" style="--volume-width:${width}%">
      <div class="flow-tape-bar${matched === total ? ' flow-tape-bar-matched' : ''}" ${history ? 'aria-hidden="true"' : `tabindex="0" role="img" aria-label="${detail}" title="${detail}"`} style="--matched-width:${matchedWidth}%">
        ${matched > 0 ? '<span class="flow-tape-matched"></span>' : ''}
      </div>
      <span class="flow-tape-volume" aria-hidden="true">${label}</span>
    </div>`;
  }).join('');
  const dots = showDots ? history.map((values, index) => {
    const value = values?.[type.key];
    if (value == null) return '';
    const position = 50 + 40 * value / maxVolume;
    return `<span class="flow-tape-dot flow-tape-age-${FLOW_TAPE_DOTS[index].color}" style="--dot-position:${position}%" aria-hidden="true"></span>`;
  }).join('') : '';
  return `<div class="flow-tape-lane" style="--option-color:${type.color}">${bars}${dots}</div>`;
}

function renderTooltip({ strike, history }, lookbackMinutes) {
  const values = history.map((entry, index) => {
    const minutes = lookbackMinutes[index];
    if (minutes === 0) return '';
    return `<tr><th scope="row"><i class="flow-tape-swatch flow-tape-age-${FLOW_TAPE_DOTS[index].color}"></i>${minutes}m ago</th>
      <td>${formatNet(entry?.call)}</td><td>${formatNet(entry?.put)}</td></tr>`;
  }).join('');
  return `<strong>${contracts.format(strike)}</strong>
    <table><thead><tr><td></td><th scope="col">Call</th><th scope="col">Put</th></tr></thead>
      <tbody>${values}</tbody></table>`;
}

function rowLabel({ strike, call, put, history }, lookbackMinutes) {
  const label = (name, value) => `${name} ${value == null ? 'unavailable' : formatNet(value)}`;
  return [`Strike ${contracts.format(strike)}. Current ${label('Call', call?.net ?? 0)}, ${label('Put', put?.net ?? 0)}`,
    ...history.flatMap((entry, index) => {
      const minutes = lookbackMinutes[index];
      return minutes === 0 ? [] : [`${minutes} minutes ago: ${label('Call', entry?.call)}, ${label('Put', entry?.put)}`];
    })].join('. ');
}

function bindTooltip(host) {
  const document = host.ownerDocument;
  const tooltip = document.createElement('div');
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  tooltip.className = 'flow-tape-tooltip';
  tooltip.setAttribute('popover', 'manual');
  tooltip.setAttribute('aria-hidden', 'true');
  const selector = '[data-flow-tape-strike]';
  let rows = new Map();
  let lookbackMinutes;
  let pointer = null;
  let shownStrike = null;

  function hide() {
    if (shownStrike != null && tooltip.isConnected) tooltip.hidePopover();
    shownStrike = null;
  }

  function display(row, x, y) {
    const data = rows.get(row?.dataset.flowTapeStrike);
    if (!data) return hide();
    if (!tooltip.isConnected) host.append(tooltip);
    if (shownStrike !== data.strike) {
      tooltip.innerHTML = renderTooltip(data, lookbackMinutes);
      tooltip.showPopover();
      shownStrike = data.strike;
    }

    const width = tooltip.offsetWidth;
    const height = tooltip.offsetHeight;
    const viewport = document.documentElement;
    const left = x + width + 16 <= viewport.clientWidth ? x + 12 : x - width - 12;
    const top = y + height + 16 <= viewport.clientHeight ? y + 12 : y - height - 12;
    tooltip.style.left = `${Math.max(4, left)}px`;
    tooltip.style.top = `${Math.max(4, top)}px`;
  }

  function refresh() {
    if (pointer) {
      const { x, y } = pointer;
      const row = document.elementFromPoint(x, y)?.closest(selector);
      if (row && host.contains(row)) return display(row, x, y);
    }
    const row = document.activeElement?.closest(selector);
    if (!row || !host.contains(row)) return hide();
    const bounds = row.getBoundingClientRect();
    display(row, bounds.left + Math.min(bounds.width / 2, 220), bounds.bottom);
  }

  host.addEventListener('pointermove', (event) => {
    pointer = { x: event.clientX, y: event.clientY };
    refresh();
  }, options);
  host.addEventListener('pointerleave', () => {
    pointer = null;
    refresh();
  }, options);
  host.addEventListener('focusin', refresh, options);
  host.addEventListener('focusout', (event) => {
    if (!pointer && !host.contains(event.relatedTarget)) hide();
  }, options);
  host.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hide();
  }, options);

  return {
    replace(markup, nextRows, nextLookbackMinutes) {
      const focused = document.activeElement?.closest(selector);
      const strike = host.contains(focused) ? focused.dataset.flowTapeStrike : null;
      hide();
      host.innerHTML = markup;
      rows = new Map(nextRows.filter((row) => row.history).map((row) => [String(row.strike), row]));
      lookbackMinutes = nextLookbackMinutes;
      if (strike != null) host.querySelector(`[data-flow-tape-strike="${strike}"]`)?.focus({ preventScroll: true });
      refresh();
    },
    destroy() {
      listeners.abort();
      hide();
    }
  };
}

function spotPosition(rows, spot) {
  if (spot == null || !rows.length || spot > rows[0].strike || spot < rows.at(-1).strike) return null;
  const index = rows.findIndex(({ strike }) => strike <= spot);
  const lower = rows[index].strike;
  if (lower === spot) return 100 * (index + 0.5) / rows.length;
  const upper = rows[index - 1].strike;
  return 100 * (index + 0.5 - (spot - lower) / (upper - lower)) / rows.length;
}

function createChart(host) {
  let markup;
  const tooltip = host.ownerDocument ? bindTooltip(host) : null;
  return {
    data: { labels: [], datasets: [] },
    update({ rows: profileRows, maxVolume: grossMax, netMode, spot, lookbackMinutes = flowTapeLookbackMinutes() }) {
      const rows = netMode ? profileRows.filter(({ call, put, history }) =>
        call?.net || put?.net || hasHistoricalNet(history)) : profileRows;
      const maxVolume = netMode ? rows.reduce((max, { call, put, history }) => {
        const values = [call?.net ?? 0, put?.net ?? 0];
        for (const entry of history ?? []) {
          if (entry) values.push(entry.call, entry.put);
        }
        return Math.max(max, ...values.map(Math.abs));
      }, 0) : grossMax;
      const fields = netMode ? ['net'] : sides;
      this.data.labels = rows.map(({ strike }) => String(strike));
      this.data.datasets = optionTypes.flatMap(({ key, label, color }) => fields.map((field) => ({
        label: `${label} ${field.toUpperCase()}`,
        borderColor: color,
        data: rows.map((row) => row[key] ? row[key][field] * (field === 'sell' ? -1 : 1) : null),
        pointMeta: rows.map((row) => row[key])
      })));

      const position = spotPosition(rows, spot);
      const marker = position == null ? '' : `;--spot-position:${position}%`;
      const price = spot == null ? '' : `<span class="flow-tape-spot">Spot ${spotPrice.format(spot)}</span>`;
      const ages = rows[0]?.history ? `<span class="flow-tape-ages">${FLOW_TAPE_DOTS.map(({ color }, index) => {
        const minutes = lookbackMinutes[index];
        return minutes === 0 ? '' : `<span><i class="flow-tape-swatch flow-tape-age-${color}"></i>${minutes}m</span>`;
      }).join('')}</span>` : '';
      const header = rows.length ? `
        <div class="flow-tape-header">
          <div class="flow-tape-legend"><span>${netMode ? 'Net contracts' : 'Contracts'}</span><span class="flow-tape-call">Call</span><span class="flow-tape-put">Put</span>${netMode ? '' : '<span class="flow-tape-legend-matched">Matched</span>'}${price}${ages}</div>
          <div class="flow-tape-axis"><span>Strike</span><span>SELL</span><span>BUY</span></div>
        </div>` : price && `<div class="flow-tape-header flow-tape-legend">${price}</div>`;
      const profile = rows.length ? `
        <div class="flow-tape-strikes" role="region" aria-label="Strike profile" style="--strike-count:${rows.length}${marker}">
          ${rows.map(({ strike, call, put, history }) => {
            const laneOptions = { netMode, history, showDots: hasHistoricalNet(history) };
            return `<div class="flow-tape-row"${history ? ` tabindex="0" role="group" data-flow-tape-strike="${strike}" aria-label="${rowLabel({ strike, call, put, history }, lookbackMinutes)}"` : ''}>
              <span class="flow-tape-strike">${contracts.format(strike)}</span>
              <div class="flow-tape-lanes">
                ${renderLane(strike, optionTypes[0], call, maxVolume, laneOptions)}
                ${renderLane(strike, optionTypes[1], put, maxVolume, laneOptions)}
              </div>
            </div>`;
          }).join('')}
        </div>` : `<p class="flow-tape-empty">${profileRows.length ? 'No net volume' : 'No tape trades'} in the selected range.</p>`;
      const next = header + profile;
      if (next === markup) return;
      markup = next;
      if (tooltip) tooltip.replace(next, rows, lookbackMinutes);
      else host.innerHTML = next;
    },
    destroy() {
      tooltip?.destroy();
      host.replaceChildren();
    }
  };
}

export const flowTapeWidget = {
  type: 'flow-tape',
  providerKey: 'tape-contract',
  defaultTitle: 'Flow. Tape',
  mode: 'strike-profile',
  chartRuntime: 'strike-profile',
  gridSpan: 3,
  heightUnits: 3,
  requiresHistory: true,
  controls: { flowTape: true },
  defaultConfig: {
    flowTapeDisplay: 'gross', flowTapeZeroDte: false, flowTapeMinStrike: '', flowTapeMaxStrike: '', flowTapeIgnoreRange: false
  },
  buildProfile(history, widget, { now = Date.now(), lookbacks = null } = {}) {
    const config = widget?.config;
    const netMode = config?.flowTapeDisplay === 'net';
    const profile = buildFlowTapeProfile(history, config, now);
    const lookbackMinutes = flowTapeLookbackMinutes(config);
    if (!netMode || lookbacks == null || config?.flowTapeLookbackEnabled === false || !lookbackMinutes.some(Boolean)) {
      return { ...profile, netMode };
    }

    const rows = new Map(profile.rows.map((row) => [row.strike, row]));
    const historicalRows = lookbackMinutes.map((minutes, index) => {
      const view = lookbacks[index];
      if (minutes === 0 || !view?.history) return null;
      const past = buildFlowTapeProfile(view.history, config, view.time);
      for (const { strike } of past.rows) {
        if (!rows.has(strike)) rows.set(strike, { strike, call: null, put: null });
      }
      return new Map(past.rows.map((row) => [row.strike, row]));
    });
    for (const row of rows.values()) {
      row.history = historicalRows.map((byStrike) => {
        if (!byStrike) return null;
        const past = byStrike.get(row.strike);
        return { call: past?.call?.net ?? 0, put: past?.put?.net ?? 0 };
      });
    }
    return { ...profile, netMode, lookbackMinutes, rows: [...rows.values()].sort((a, b) => b.strike - a.strike) };
  },
  createChart
};
