import { buildFlowTapeProfile } from '../../shared/flow-tape-profile.mjs';

const contracts = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const compactContracts = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const spotPrice = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const optionTypes = [
  { key: 'call', label: 'Call', color: '#f97316' },
  { key: 'put', label: 'Put', color: '#3b82f6' }
];
const sides = ['sell', 'buy'];

function renderLane(strike, type, volume, maxVolume, netMode) {
  const netValue = volume?.net ?? 0;
  const net = `${netValue > 0 ? '+' : ''}${contracts.format(netValue)}`;
  const bars = sides.map((side) => {
    const total = netMode ? netValue * (side === 'sell' ? -1 : 1) : volume?.[side] ?? 0;
    if (total <= 0) return '<div class="flow-tape-half"></div>';
    const width = 80 * total / maxVolume;
    const matched = netMode ? 0 : volume.matched;
    const matchedWidth = 100 * matched / total;
    const name = `${contracts.format(strike)} ${type.label}`;
    const detail = netMode ? `${name} NET ${net} contracts`
      : `${name} ${side.toUpperCase()} ${contracts.format(total)} contracts · Matched ${contracts.format(matched)} · Net ${net}`;
    const label = total >= 1000 ? compactContracts.format(total) : contracts.format(total);
    return `<div class="flow-tape-half" style="--volume-width:${width}%">
      <div class="flow-tape-bar${matched === total ? ' flow-tape-bar-matched' : ''}" tabindex="0" role="img" aria-label="${detail}" title="${detail}" style="--matched-width:${matchedWidth}%">
        ${matched > 0 ? '<span class="flow-tape-matched"></span>' : ''}
      </div>
      <span class="flow-tape-volume" aria-hidden="true">${label}</span>
    </div>`;
  }).join('');
  return `<div class="flow-tape-lane" style="--option-color:${type.color}">${bars}</div>`;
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
  return {
    data: { labels: [], datasets: [] },
    update({ rows: profileRows, maxVolume: grossMax, netMode, spot }) {
      const rows = netMode ? profileRows.filter(({ call, put }) => call?.net || put?.net) : profileRows;
      const maxVolume = netMode ? rows.reduce((max, { call, put }) =>
        Math.max(max, Math.abs(call?.net ?? 0), Math.abs(put?.net ?? 0)), 0) : grossMax;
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
      const header = rows.length ? `
        <div class="flow-tape-header">
          <div class="flow-tape-legend"><span>${netMode ? 'Net contracts' : 'Contracts'}</span><span class="flow-tape-call">Call</span><span class="flow-tape-put">Put</span>${netMode ? '' : '<span class="flow-tape-legend-matched">Matched</span>'}${price}</div>
          <div class="flow-tape-axis"><span>Strike</span><span>SELL</span><span>BUY</span></div>
        </div>` : price && `<div class="flow-tape-header flow-tape-legend">${price}</div>`;
      const profile = rows.length ? `
        <div class="flow-tape-strikes" role="region" aria-label="Strike profile" style="--strike-count:${rows.length}${marker}">
          ${rows.map(({ strike, call, put }) => `<div class="flow-tape-row">
            <span class="flow-tape-strike">${contracts.format(strike)}</span>
            <div class="flow-tape-lanes">
              ${renderLane(strike, optionTypes[0], call, maxVolume, netMode)}
              ${renderLane(strike, optionTypes[1], put, maxVolume, netMode)}
            </div>
          </div>`).join('')}
        </div>` : `<p class="flow-tape-empty">${profileRows.length ? 'No net volume' : 'No tape trades'} in the selected range.</p>`;
      const next = header + profile;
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
  defaultConfig: {
    flowTapeDisplay: 'gross', flowTapeZeroDte: false, flowTapeMinStrike: '', flowTapeMaxStrike: '', flowTapeIgnoreRange: false
  },
  buildProfile: (history, widget) => ({
    ...buildFlowTapeProfile(history, widget?.config),
    netMode: widget?.config?.flowTapeDisplay === 'net'
  }),
  createChart
};
