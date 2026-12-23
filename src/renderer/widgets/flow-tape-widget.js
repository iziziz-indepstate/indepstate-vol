import { calculateFlowTapeWidgetProfile, finishFlowTapeCalculation } from '../../shared/flow-tape-profile.mjs';
import {
  FLOW_TAPE_DEFAULT_DECAY_MINUTES, FLOW_TAPE_DEFAULT_LOOKBACK_MIN_CONTRACTS, FLOW_TAPE_DOTS, flowTapeLookbackMinutes
} from '../../shared/flow-tape-history.mjs';
import { createFlowTapeProfileClient } from './flow-tape-profile-client.mjs';

import {
  createFlowTapePlot, formatContracts, formatNet, hasTapeDots, optionTypes, sides, tapeBarDetail, tapeHistoryScale, tapeSpotPosition
} from './flow-tape-plot.mjs';

const spotPrice = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function currentDetails(row, display) {
  return optionTypes.flatMap((type) => sides.map((side) =>
    tapeBarDetail(row, type, side, display === 'net', display === 'track'))).filter(Boolean);
}

function currentTooltip(row, display, bar) {
  const details = bar == null ? currentDetails(row, display) : [
    tapeBarDetail(row, optionTypes[Math.floor(bar / sides.length)], sides[bar % sides.length], display === 'net', display === 'track')
  ];
  return `<strong>${formatContracts(row.strike)}</strong>${details.map((detail) => `<div>${detail}</div>`).join('')}`;
}

function currentVolume(volume, display) {
  return display === 'track' ? [-(volume?.sell ?? 0), volume?.buy ?? 0] : volume?.net ?? 0;
}

function formatHistoryVolume(value) {
  return Array.isArray(value) ? value.map(formatNet).join(' / ') : formatNet(value);
}

function historicalTooltip({ strike, call, put, history }, lookbackMinutes, display) {
  const values = history.map((entry, index) => {
    const minutes = lookbackMinutes[index];
    if (minutes === 0) return '';
    return `<tr><th scope="row"><i class="flow-tape-swatch flow-tape-age-${FLOW_TAPE_DOTS[index].color}"></i>${minutes}m ago</th>
      <td>${formatHistoryVolume(entry?.call)}</td><td>${formatHistoryVolume(entry?.put)}</td></tr>`;
  }).join('');
  return `<strong>${formatContracts(strike)}</strong>
    <table><thead><tr><td></td><th scope="col">Call</th><th scope="col">Put</th></tr></thead>
      <tbody><tr><th scope="row">Now</th><td>${formatHistoryVolume(currentVolume(call, display))}</td><td>${formatHistoryVolume(currentVolume(put, display))}</td></tr>
      ${values}</tbody></table>`;
}

function rowLabel(row, display, lookbackMinutes) {
  const { strike, call, put, history } = row;
  if (!history) return [`Strike ${formatContracts(strike)}`, ...currentDetails(row, display)].join('. ');
  const label = (name, value) => `${name} ${value == null ? 'unavailable' : formatHistoryVolume(value)}`;
  return [`Strike ${formatContracts(strike)}. Current ${label('Call', currentVolume(call, display))}, ${label('Put', currentVolume(put, display))}`,
    ...history.flatMap((entry, index) => {
      const minutes = lookbackMinutes[index];
      return minutes === 0 ? [] : [`${minutes} minutes ago: ${label('Call', entry?.call)}, ${label('Put', entry?.put)}`];
    })].join('. ');
}

function bindTooltip(host, rowData, hitBar) {
  const document = host.ownerDocument;
  const view = document.defaultView;
  const tooltip = document.createElement('div');
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  const selector = '[data-flow-tape-strike]';
  tooltip.className = 'flow-tape-tooltip';
  tooltip.setAttribute('popover', 'manual');
  tooltip.setAttribute('aria-hidden', 'true');
  host.append(tooltip);

  let target = null;
  let pointerFocusRow = null;
  let suppressedRow = null;
  let frame = null;
  let content = '';
  let width = 0;
  let height = 0;
  let visible = false;
  let lookbackMinutes;
  let shownData;
  let shownMinutes;
  let shownBar;
  let shownDisplay;
  let display;

  function dismiss() {
    target = null;
    if (frame !== null) view.cancelAnimationFrame(frame);
    frame = null;
    if (visible) tooltip.hidePopover();
    visible = false;
  }

  function show() {
    frame = null;
    if (!target || !host.contains(target.row)) return dismiss();
    const { row, pointer } = target;
    const data = rowData(row);
    if (!data) return dismiss();
    const bar = !data.history && pointer ? hitBar(row, pointer) : null;
    if (bar === -1) return dismiss();
    let changed = false;
    if (shownData !== data || shownMinutes !== lookbackMinutes || shownBar !== bar || shownDisplay !== display) {
      const next = data.history ? historicalTooltip(data, lookbackMinutes, display) : currentTooltip(data, display, bar);
      changed = next !== content;
      if (changed) {
        tooltip.innerHTML = next;
        content = next;
      }
      shownData = data;
      shownMinutes = lookbackMinutes;
      shownBar = bar;
      shownDisplay = display;
    }
    if (!visible) tooltip.showPopover();
    if (!visible || changed) {
      width = tooltip.offsetWidth;
      height = tooltip.offsetHeight;
    }
    visible = true;

    const bounds = pointer ? null : row.getBoundingClientRect();
    const x = pointer?.x ?? bounds.left + Math.min(bounds.width / 2, 220);
    const y = pointer?.y ?? bounds.bottom;
    const left = x + width + 16 <= view.innerWidth ? x + 12 : x - width - 12;
    const top = y + height + 16 <= view.innerHeight ? y + 12 : y - height - 12;
    tooltip.style.left = `${Math.max(4, left)}px`;
    tooltip.style.top = `${Math.max(4, top)}px`;
  }

  function schedule() {
    if (frame === null) frame = view.requestAnimationFrame(show);
  }

  function pointerMove(event) {
    const row = event.target.closest(selector);
    if (suppressedRow && suppressedRow === row) return;
    suppressedRow = null;
    if (!row) {
      if (target?.pointer) dismiss();
      return;
    }
    target = { row, pointer: { x: event.clientX, y: event.clientY } };
    schedule();
  }

  host.addEventListener('pointerover', pointerMove, options);
  host.addEventListener('pointermove', pointerMove, options);
  host.addEventListener('pointerout', (event) => {
    const row = event.target.closest(selector);
    const destination = event.relatedTarget?.closest?.(selector);
    if (!row || row === destination) return;
    if (row === suppressedRow) suppressedRow = null;
    if (row === target?.row && target.pointer && (!destination || !host.contains(destination))) dismiss();
  }, options);
  host.addEventListener('pointerleave', () => {
    suppressedRow = null;
    if (target?.pointer) dismiss();
  }, options);
  host.addEventListener('pointercancel', dismiss, options);
  host.addEventListener('focusin', (event) => {
    const row = event.target.closest(selector);
    if (!row || row === pointerFocusRow) return;
    suppressedRow = null;
    target = { row, pointer: null };
    schedule();
  }, options);
  host.addEventListener('focusout', (event) => {
    if (target && !target.pointer && target.row === event.target) dismiss();
  }, options);
  view.addEventListener('keydown', (event) => {
    pointerFocusRow = null;
    if (event.key !== 'Escape' || !target) return;
    suppressedRow = target.row;
    dismiss();
  }, { ...options, capture: true });
  view.addEventListener('pointerdown', (event) => {
    const row = event.target.closest?.(selector);
    pointerFocusRow = host.contains(row) ? row : null;
    dismiss();
  }, { ...options, capture: true });
  view.addEventListener('scroll', () => {
    if (target?.pointer) dismiss();
    else if (target) schedule();
  }, { ...options, capture: true, passive: true });
  view.addEventListener('resize', dismiss, options);
  view.addEventListener('blur', dismiss, options);
  document.addEventListener('visibilitychange', dismiss, options);

  return {
    update(minutes, nextDisplay, layoutChanged) {
      lookbackMinutes = minutes;
      display = nextDisplay;
      if (!target) return;
      if ((layoutChanged && target.pointer) || !host.contains(target.row) || !rowData(target.row)) dismiss();
      else schedule();
    },
    destroy() {
      listeners.abort();
      dismiss();
      tooltip.remove();
    }
  };
}

function sameHistoryVolume(first, second) {
  return first === second || (Array.isArray(first) && Array.isArray(second)
    && first[0] === second[0] && first[1] === second[1]);
}

function sameRow(previous, row) {
  if (!previous) return false;
  for (const type of optionTypes) {
    if (previous[type.key]?.buy !== row[type.key]?.buy || previous[type.key]?.sell !== row[type.key]?.sell) return false;
  }
  if (previous.history === row.history) return true;
  return row.history && previous.history?.length === row.history.length
    && row.history.every((entry, index) => sameHistoryVolume(entry?.call, previous.history[index]?.call)
      && sameHistoryVolume(entry?.put, previous.history[index]?.put));
}

function createProfileView(host) {
  const document = host.ownerDocument;
  const header = document.createElement('div');
  const plot = document.createElement('div');
  const canvas = document.createElement('canvas');
  const rowTargets = document.createElement('div');
  const empty = document.createElement('p');
  const nodes = new Map();
  header.className = 'flow-tape-header';
  header.hidden = true;
  plot.className = 'flow-tape-strikes';
  plot.hidden = true;
  plot.setAttribute('role', 'region');
  plot.setAttribute('aria-label', 'Strike profile');
  canvas.setAttribute('aria-hidden', 'true');
  rowTargets.className = 'flow-tape-row-targets';
  plot.append(canvas, rowTargets);
  empty.className = 'flow-tape-empty';
  empty.hidden = true;
  host.replaceChildren(header, plot, empty);

  const drawing = createFlowTapePlot(canvas);
  const entryFor = (row) => nodes.get(Number(row.dataset.flowTapeStrike));
  const tooltip = bindTooltip(host, (row) => entryFor(row)?.data, (row, pointer) => drawing.hitBar(entryFor(row)?.index, pointer));
  let rows = [];
  let previousHeader;
  let previousMode;
  let previousMinutes;
  let width = 0;
  let height = 0;

  const observer = new document.defaultView.ResizeObserver(([entry]) => {
    const resized = height > 0 && (width !== entry.contentRect.width || height !== entry.contentRect.height);
    ({ width, height } = entry.contentRect);
    drawing.resize(width, height);
    if (resized) tooltip.update(previousMinutes, previousMode, true);
  });
  observer.observe(plot);

  return {
    setDecayMinutes: drawing.setDecayMinutes,
    update(nextRows, { legend, display, lookbackMinutes, lookbackMinContracts, maxVolume, position, emptyText }) {
      const hasRows = nextRows.length > 0;
      if (legend !== previousHeader || hasRows !== (rows.length > 0)) {
        header.innerHTML = legend;
        header.hidden = !legend;
        header.classList.toggle('flow-tape-legend', !hasRows);
        previousHeader = legend;
      }
      plot.hidden = !hasRows;
      empty.hidden = hasRows;
      if (!hasRows && empty.textContent !== emptyText) empty.textContent = emptyText;

      const orderChanged = rows.length !== nextRows.length || rows.some((row, i) => row.strike !== nextRows[i].strike);
      if (orderChanged) {
        const strikes = new Set(nextRows.map(({ strike }) => strike));
        for (const [strike, entry] of nodes) {
          if (!strikes.has(strike)) {
            entry.node.remove();
            nodes.delete(strike);
          }
        }
        plot.style.setProperty('--strike-count', nextRows.length);
      }
      const minutesChanged = lookbackMinutes.some((minutes, i) => minutes !== previousMinutes?.[i]);
      let nextNode = rowTargets.firstElementChild;
      for (const [index, row] of nextRows.entries()) {
        let entry = nodes.get(row.strike);
        if (!entry) {
          const node = document.createElement('div');
          node.className = 'flow-tape-row';
          node.dataset.flowTapeStrike = row.strike;
          node.tabIndex = 0;
          node.setAttribute('role', 'group');
          entry = { node, data: null, index };
          nodes.set(row.strike, entry);
        }
        entry.index = index;
        const { node, data } = entry;
        if (previousMode !== display || !sameRow(data, row) || (row.history && minutesChanged)) {
          node.setAttribute('aria-label', rowLabel(row, display, lookbackMinutes));
          entry.data = row;
        }
        if (orderChanged) {
          if (node !== nextNode) rowTargets.insertBefore(node, nextNode);
          nextNode = node.nextElementSibling;
        }
      }
      rows = nextRows;
      previousMode = display;
      if (minutesChanged) previousMinutes = lookbackMinutes;
      drawing.update(rows, {
        net: display === 'net', track: display === 'track', scale: maxVolume,
        spotPosition: position, minContracts: lookbackMinContracts
      });
      tooltip.update(previousMinutes, display, orderChanged);
    },
    destroy() {
      observer.disconnect();
      drawing.destroy();
      tooltip.destroy();
    }
  };
}

export function prepareFlowTapeChart(profile) {
  const { rows: profileRows, maxVolume: profileMax, netMode, trackMode, spot, lookbackMinutes = flowTapeLookbackMinutes(),
    lookbackMinContracts = FLOW_TAPE_DEFAULT_LOOKBACK_MIN_CONTRACTS } = profile;
  const display = trackMode ? 'track' : netMode ? 'net' : 'gross';
  const rows = display === 'gross' ? profileRows : profileRows.filter(({ call, put, history }) => {
    const hasCurrentBars = netMode ? call?.net || put?.net : call || put;
    return hasCurrentBars || hasTapeDots(history, lookbackMinContracts);
  });
  const fields = netMode ? ['net'] : sides;
  const data = {
    labels: rows.map(({ strike }) => String(strike)),
    datasets: optionTypes.flatMap(({ key, label, color }) => fields.map((field) => ({
      label: `${label} ${field.toUpperCase()}`,
      borderColor: color,
      data: rows.map((row) => row[key] ? row[key][field] * (field === 'sell' ? -1 : 1) : null),
      pointMeta: rows.map((row) => row[key])
    })))
  };
  const emptyText = `${netMode && profileRows.length ? 'No net volume' : 'No tape trades'} in the selected range.`;
  const maxVolume = display === 'gross' ? profileMax : tapeHistoryScale(rows, lookbackMinContracts, netMode, netMode ? 0 : profileMax);
  return { rows, netMode, display, maxVolume,
    position: tapeSpotPosition(rows, spot), lookbackMinutes, lookbackMinContracts, data, emptyText };
}

function createChart(host) {
  let lastProfile;
  let worker;
  let workerFailed = false;
  const view = createProfileView(host);
  return {
    data: { labels: [], datasets: [] },
    setDecayMinutes: view.setDecayMinutes,
    async buildProfileAsync(history, widget, options, signal) {
      if (!workerFailed) {
        try {
          worker ??= createFlowTapeProfileClient();
          return await worker.build(history, widget.config, options, signal);
        } catch (error) {
          worker?.destroy();
          worker = null;
          workerFailed = true;
          console.warn('Flow Tape worker failed, using renderer calculation', error);
        }
      }
      return buildProfileAsync(history, widget, options, signal);
    },
    update(profileData) {
      if (profileData === lastProfile) return;
      lastProfile = profileData;
      const { rows, display, maxVolume, position, lookbackMinutes, lookbackMinContracts, data, emptyText } = prepareFlowTapeChart(profileData);
      this.data = data;
      const { spot } = profileData;

      const price = spot == null ? '' : `<span class="flow-tape-spot">Spot ${spotPrice.format(spot)}</span>`;
      const ages = rows[0]?.history ? `<span class="flow-tape-ages">${FLOW_TAPE_DOTS.map(({ color }, index) => {
        const minutes = lookbackMinutes[index];
        return minutes === 0 ? '' : `<span><i class="flow-tape-swatch flow-tape-age-${color}"></i>${minutes}m</span>`;
      }).join('')}</span>` : '';
      const legend = rows.length ? `
        <div class="flow-tape-legend"><span>${display === 'net' ? 'Net contracts' : 'Contracts'}</span><span class="flow-tape-call">Call</span><span class="flow-tape-put">Put</span>${display === 'gross' ? '<span class="flow-tape-legend-matched">Matched</span>' : ''}${price}${ages}</div>
        <div class="flow-tape-axis"><span>Strike</span><span>SELL</span><span>BUY</span></div>` : price;
      view.update(rows, { legend, display, lookbackMinutes, lookbackMinContracts, maxVolume, position, emptyText });
    },
    destroy() {
      worker?.destroy();
      view.destroy();
      host.replaceChildren();
    }
  };
}

async function buildProfileAsync(history, widget, options, signal) {
  const calculation = calculateFlowTapeWidgetProfile(history, widget, options);
  let sliceStart = performance.now();
  while (!signal.aborted) {
    const step = calculation.next();
    if (step.done) return step.value;
    if (performance.now() - sliceStart >= 6) {
      if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
      else await new Promise((resolve) => setTimeout(resolve, 0));
      sliceStart = performance.now();
    }
  }
  return null;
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
    flowTapeDisplay: 'gross', flowTapeZeroDte: false, flowTapeMinStrike: '', flowTapeMaxStrike: '', flowTapeIgnoreRange: false,
    flowTapeDecayMinutes: FLOW_TAPE_DEFAULT_DECAY_MINUTES, flowTapeLookbackMinContracts: FLOW_TAPE_DEFAULT_LOOKBACK_MIN_CONTRACTS
  },
  buildProfile(history, widget, options) {
    return finishFlowTapeCalculation(calculateFlowTapeWidgetProfile(history, widget, options));
  },
  buildProfileAsync,
  createChart
};
