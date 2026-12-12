import { buildFlowTapeProfile } from '../../shared/flow-tape-profile.mjs';

const contracts = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const compactContracts = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const optionTypes = [
  { key: 'call', label: 'Call', color: '#f97316' },
  { key: 'put', label: 'Put', color: '#3b82f6' }
];
const sides = ['sell', 'buy'];

function renderLane(strike, type, volume, maxVolume) {
  const bars = sides.map((side) => {
    const total = volume?.[side] ?? 0;
    if (!total) return '<div class="flow-tape-half"></div>';
    const width = 80 * total / maxVolume;
    const matchedWidth = 100 * volume.matched / total;
    const net = `${volume.net > 0 ? '+' : ''}${contracts.format(volume.net)}`;
    const detail = `${contracts.format(strike)} ${type.label} ${side.toUpperCase()} ${contracts.format(total)} contracts · Matched ${contracts.format(volume.matched)} · Net ${net}`;
    const label = total >= 1000 ? compactContracts.format(total) : contracts.format(total);
    return `<div class="flow-tape-half" style="--volume-width:${width}%">
      <div class="flow-tape-bar${volume.matched === total ? ' flow-tape-bar-matched' : ''}" tabindex="0" role="img" aria-label="${detail}" title="${detail}" style="--matched-width:${matchedWidth}%">
        <span class="flow-tape-matched"></span>
      </div>
      <span class="flow-tape-volume" aria-hidden="true">${label}</span>
    </div>`;
  }).join('');
  return `<div class="flow-tape-lane" style="--option-color:${type.color}">${bars}</div>`;
}

function createChart(host) {
  let markup;
  return {
    data: { labels: [], datasets: [] },
    update({ rows, maxVolume }) {
      this.data.labels = rows.map(({ strike }) => String(strike));
      this.data.datasets = optionTypes.flatMap(({ key, label, color }) => sides.map((side) => ({
        label: `${label} ${side.toUpperCase()}`,
        borderColor: color,
        data: rows.map((row) => row[key] ? row[key][side] * (side === 'sell' ? -1 : 1) : null),
        pointMeta: rows.map((row) => row[key])
      })));

      const next = rows.length ? `
        <div class="flow-tape-header">
          <div class="flow-tape-legend"><span>Contracts</span><span class="flow-tape-call">Call</span><span class="flow-tape-put">Put</span><span class="flow-tape-legend-matched">Matched</span></div>
          <div class="flow-tape-axis"><span>Strike</span><span>SELL</span><span>BUY</span></div>
        </div>
        <div class="flow-tape-strikes" role="region" aria-label="Strike profile" style="--strike-count:${rows.length}">
          ${rows.map(({ strike, call, put }) => `<div class="flow-tape-row">
            <span class="flow-tape-strike">${contracts.format(strike)}</span>
            <div class="flow-tape-lanes">
              ${renderLane(strike, optionTypes[0], call, maxVolume)}
              ${renderLane(strike, optionTypes[1], put, maxVolume)}
            </div>
          </div>`).join('')}
        </div>` : '<p class="flow-tape-empty">No tape trades in the selected range.</p>';
      if (next === markup) return;
      markup = next;
      host.innerHTML = next;
    },
    destroy() {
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
  defaultConfig: { flowTapeZeroDte: false, flowTapeMinStrike: '', flowTapeMaxStrike: '', flowTapeIgnoreRange: false },
  buildProfile: (history, widget) => buildFlowTapeProfile(history, widget?.config),
  createChart
};
