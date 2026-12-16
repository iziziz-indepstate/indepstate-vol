import { ensureChartJsRuntime } from './widget-renderers.js';

const states = new WeakMap();
const colors = ['#38bdf8', '#f59e0b', '#a78bfa'];
const escape = (value) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

function value(number, unit = '', signed = false) {
  return Number.isFinite(number) ? `${signed && number > 0 ? '+' : ''}${number.toFixed(2)}${unit}` : '—';
}

function sourceDate(source, date) {
  if (!source?.latestDate) return 'Unavailable';
  const provider = { yahoo: 'Yahoo', cboe: 'Cboe', fred: 'FRED' }[source.provider] ?? source.provider;
  const status = source.stale ? ' · stale cache' : source.latestDate < date ? ' · awaiting update' : '';
  return `${provider} · ${source.latestDate}${status}`;
}

function breadthReading(row) {
  const { breadth, breadthSnapshot } = row;
  const observation = breadth ?? breadthSnapshot;
  if (!observation) return 'No breadth observation for this date';
  return `${breadth ? 'Confirmed close' : 'Journal snapshot'} · SMA50 ${value(observation.S5FI, '%')}`;
}

function overview(result) {
  const { latest: row, diagnosis, sources, latestNote, latestBreadthClose, retrospective } = result;
  const status = { improving: 'Easing', worsening: 'Worsening', neutral: 'Mixed or steady', unknown: 'Unavailable', pressure: 'Under pressure', stable: 'Stable' };
  const assessment = (key) => `${status[diagnosis.states[key]]}${diagnosis.journalEvidence[key] ? ' · journal signal' : ''}`;
  const readings = [
    ['SPX', `${status[diagnosis.states.spx]} · 5D ${value(row.spxReturn[5], '%', true)} · 20D drawdown ${value(row.drawdown[20], '%')}`, sourceDate(sources.SPX, row.date)],
    ['Volatility', `${assessment('volatility')} · VIX ${value(row.VIX)} · response ${value(row.vixResponse.standardizedResidual, 'σ', true)}`, sourceDate(sources.VIX, row.date)],
    ['Credit', `${assessment('credit')} · HY ${value(row.HY_OAS, ' bp')} · IG ${value(row.IG_OAS, ' bp')}`,
      `HY ${sourceDate(sources.HY_OAS, row.date)} · IG ${sourceDate(sources.IG_OAS, row.date)}`],
    ['Breadth', `${status[diagnosis.states.breadth]} · ${breadthReading(row)}`, [
      latestNote ? `Latest note ${latestNote.noteDate} · SMA50 ${value(latestNote.S5FI, '%')}` : 'No journal data in range',
      latestBreadthClose ? `Latest confirmed close ${latestBreadthClose}` : 'No confirmed close in range'
    ].join(' · ')]
  ];
  return `<div class="ivrv-freshness">Session ${escape(row.date)}${retrospective ? ' · retrospective view' : ''}</div>
    <h3>${diagnosis.preliminary ? 'Preliminary · ' : ''}${escape(diagnosis.headline)}</h3>
    <dl class="sell-off-readings">${readings.map(([label, reading, source]) => `<div><dt>${label}</dt>
      <dd>${escape(reading)}<small>${escape(source)}</small></dd></div>`).join('')}</dl>`;
}

function datasetsFor(rows, specs) {
  return specs.map(([label, read, color, snapshot = false]) => ({
    label, data: rows.map(read), borderColor: color, backgroundColor: color, borderWidth: 1.5,
    showLine: !snapshot, spanGaps: false, pointRadius: snapshot ? 2 : (context) => {
      const { dataset: { data }, dataIndex } = context;
      return data[dataIndex] != null && data[dataIndex - 1] == null && data[dataIndex + 1] == null ? 2 : 0;
    }
  }));
}

function sharedHover(state) {
  return {
    id: 'sell-off-shared-session',
    afterEvent(chart, args) {
      if (args.replay) return;
      const next = args.inChartArea && args.event.type !== 'mouseout' ? chart.scales.x.getValueForPixel(args.event.x) : null;
      if (next === state.hoverIndex) return;
      state.hoverIndex = next;
      args.changed = true;
      for (const peer of state.charts) if (peer !== chart) peer.draw();
    },
    afterDatasetsDraw({ ctx, chartArea, scales }) {
      if (state.hoverIndex === null) return;
      const x = scales.x.getPixelForValue(state.hoverIndex);
      ctx.save();
      ctx.strokeStyle = '#9ca3af';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, chartArea.top);
      ctx.lineTo(x, chartArea.bottom);
      ctx.stroke();
      ctx.restore();
    }
  };
}

function destroyCharts(state) {
  for (const chart of state.charts) chart.destroy();
  state.charts = [];
  state.hoverIndex = null;
}

function chartSpecs() {
  return [
    ['SPX · index points', [['SPX', (r) => r.SPX, colors[0]]]],
    ['VIX term structure · vol points', [
      ['VIX9D', (r) => r.VIX9D, colors[0]], ['VIX', (r) => r.VIX, colors[1]], ['VIX3M', (r) => r.VIX3M, colors[2]]
    ]],
    ['VIX response · vol points', [
      ['Actual change', (r) => r.vixResponse.actualChange, colors[0]], ['Expected change', (r) => r.vixResponse.expectedChange, colors[1]],
      ['Residual', (r) => r.vixResponse.residual, colors[2]]
    ]],
    ['Realized volatility · % annualized', [
      ['RV5', (r) => r.rv[5], colors[0]], ['RV20', (r) => r.rv[20], colors[1]], ['RV60', (r) => r.rv[60], colors[2]]
    ]],
    ['Credit spreads · bp', [['High yield', (r) => r.HY_OAS, colors[0]], ['Investment grade', (r) => r.IG_OAS, colors[1]]]],
    ['Journal volatility · vol points', [
      ['VIX', (r) => r.journalSnapshot?.volatility?.VIX ?? null, colors[0]],
      ['VIXMO', (r) => r.journalSnapshot?.volatility?.VIXMO ?? null, colors[1]]
    ]],
    ['Journal IV and RV · %', [['IV9D', '#38bdf8'], ['RV9D', '#a78bfa'], ['IV30D', '#f59e0b'], ['RV30D', '#a3e635']].map(([key, color]) => [
      key, (r) => r.journalSnapshot?.volatility?.[key] ?? null, color
    ])],
    ['Journal credit volatility · vol points', [
      ['VXHYG', (r) => r.journalSnapshot?.credit?.VXHYG ?? null, colors[0]],
      ['VXLQD', (r) => r.journalSnapshot?.credit?.VXLQD ?? null, colors[1]]
    ]],
    ['S&P 500 above moving averages · %', [['S5TW', 20], ['S5FI', 50], ['S5TH', 200]].flatMap(([key, days], index) => [
      [`${days}D close`, (r) => r.breadth?.[key] ?? null, colors[index]],
      [`${days}D note`, (r) => r.breadthSnapshot?.[key] ?? null, colors[index], true]
    ])]
  ];
}

function renderCharts(Chart, content, rows, state, specs) {
  const hover = sharedHover(state);
  const labels = rows.map(({ date }) => date);
  content.querySelectorAll('canvas').forEach((canvas, index) => {
    state.charts.push(new Chart(canvas, {
      type: 'line', data: { labels, datasets: datasetsFor(rows, specs[index][1]) }, plugins: [hover],
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        interaction: { mode: 'index', intersect: false },
        plugins: { legend: { labels: { color: '#eaeaf0', boxWidth: 10 } } },
        scales: {
          x: { offset: true, ticks: { color: '#aaaab5', maxTicksLimit: 7, maxRotation: 0 } },
          y: { afterFit: (scale) => { scale.width = 52; }, ticks: { color: '#aaaab5', maxTicksLimit: 5 } }
        }
      }
    }));
  });
}

function details(result) {
  const { latest: row, sources, warnings, latestJournal } = result;
  const volatility = latestJournal.volatility?.volatility;
  const credit = latestJournal.credit?.credit;
  const ratios = [credit?.HYG_LQD, credit?.HYG_IEF].map((number) => Number.isFinite(number) ? number.toFixed(4) : '—');
  return `<p class="ivrv-freshness">SPX new low ${Object.entries(row.newLow).filter(([, hit]) => hit).map(([days]) => `${days}D`).join(' / ') || '—'}
    · Downside sensitivity ${value(row.downsideSensitivity, ' pts per 1% SPX drop')}
    · RV20 after 5 flat sessions ${value(row.flatRv20[5], '%')}</p>
    <p class="ivrv-freshness">VIX9D ${escape(sourceDate(sources.VIX9D, row.date))} · VIX3M ${escape(sourceDate(sources.VIX3M, row.date))}</p>
    ${volatility ? `<p class="ivrv-freshness">Volatility note ${escape(latestJournal.volatility.noteDate)} · VIX ${value(volatility.VIX)} · VIXMO ${value(volatility.VIXMO)} · MOVE ${value(volatility.MOVE)} · SKEW ${value(volatility.SKEW)}</p>` : ''}
    ${credit ? `<p class="ivrv-freshness">Credit note ${escape(latestJournal.credit.noteDate)} · HYG ${value(credit.HYG)} · LQD ${value(credit.LQD)} · HYG/LQD ${ratios[0]} · HYG/IEF ${ratios[1]} · VXHYG ${value(credit.VXHYG)} · VXLQD ${value(credit.VXLQD)}</p>` : ''}
    ${warnings.map((warning) => `<p class="ivrv-warning">${escape(warning)}</p>`).join('')}`;
}

export const sellOffExhaustionWidget = {
  type: 'sell-off-exhaustion', defaultTitle: 'Analysis. Sell-off Exhaustion Monitor', mode: 'table', gridSpan: 6, providerKey: null,
  refreshOnDashboardRefresh: false,
  defaultConfig: { startDate: '', endDate: '', notesDirectory: '' },
  destroy(container) {
    const state = states.get(container);
    if (!state) return;
    clearInterval(state.timer);
    destroyCharts(state);
    states.delete(container);
  },
  async render({ container, widget, onConfigChange }) {
    sellOffExhaustionWidget.destroy(container);
    const state = { charts: [], hoverIndex: null, pending: false };
    states.set(container, state);
    const current = () => states.get(container) === state;
    const config = { ...sellOffExhaustionWidget.defaultConfig, ...widget.config };
    container.innerHTML = `<div class="ivrv-controls sell-off-controls">
      <label>Start date<input type="date" data-sell-off-config="startDate" value="${escape(config.startDate)}"></label>
      <label>End date<input type="date" data-sell-off-config="endDate" value="${escape(config.endDate)}"></label>
      <label>Breadth notes folder<input type="text" data-sell-off-config="notesDirectory" value="${escape(config.notesDirectory)}" placeholder="Default journal folder"></label>
      <button type="button" class="btn" data-sell-off-refresh>Refresh</button>
    </div><div class="rc-widget" data-sell-off-content><p role="status">Loading market observations…</p></div>`;
    const button = container.querySelector('[data-sell-off-refresh]');
    const content = container.querySelector('[data-sell-off-content]');
    const directory = container.querySelector('[data-sell-off-config="notesDirectory"]');

    async function load(forceRefresh = false) {
      if (!current() || state.pending) return;
      state.pending = true;
      button.disabled = true;
      try {
        const result = await window.appBridge.getSellOffExhaustion({ ...config, forceRefresh });
        if (!current()) return;
        destroyCharts(state);
        directory.placeholder = result.notesDirectory || 'Absolute journal folder';
        const specs = chartSpecs();
        content.innerHTML = `${overview(result)}${details(result)}<div class="sell-off-charts">
          ${specs.map(([heading]) => `<div><h4>${escape(heading)}</h4><div class="vixeq-plot">
            <canvas role="img" aria-label="${escape(heading)}"></canvas></div></div>`).join('')}
        </div>`;
        try {
          const Chart = await ensureChartJsRuntime();
          if (current()) renderCharts(Chart, content, result.series, state, specs);
        } catch (error) {
          if (!current()) return;
          destroyCharts(state);
          content.querySelector('.sell-off-charts').textContent = `Charts unavailable. ${error.message}`;
        }
      } catch (error) {
        if (!current()) return;
        destroyCharts(state);
        content.innerHTML = `<p class="ivrv-error" role="status">${escape(error.message)}</p>`;
      } finally {
        state.pending = false;
        if (current()) button.disabled = false;
      }
    }

    for (const control of container.querySelectorAll('[data-sell-off-config]')) {
      control.addEventListener('change', () => {
        widget.config ??= {};
        widget.config[control.dataset.sellOffConfig] = control.value;
        onConfigChange();
      });
    }
    button.addEventListener('click', () => load(true));
    state.timer = setInterval(() => load(), 5 * 60_000);
    await load();
  }
};
