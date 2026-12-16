const { completedSessionDate } = require('./realized-correlation-provider.cjs');
const { isDate, threeMonthsBefore, tradingSessions } = require('./trading-calendar-provider.cjs');
const { loadBreadthNotes } = require('./breadth-notes-source.cjs');

const DAY = 86_400_000;
const FIRST_DATE = '1990-01-02';
const INPUTS = { SPX: 'yahoo', VIX: 'cboe', VIX9D: 'cboe', VIX3M: 'cboe', HY_OAS: 'fred', IG_OAS: 'fred' };

function createSellOffExhaustionService({ marketData, getMarketHolidays, defaultNotesDirectory, now = () => new Date() }) {
  async function loadSpx(params) {
    const primary = await marketData.getDailyHistory({ ...params, symbol: 'SPX', provider: 'yahoo' });
    const hasClosingSession = (source) => source.bars.some(({ date }) => date === params.endDate);
    if (primary.provider === 'fred' || hasClosingSession(primary)) return primary;

    try {
      const fallback = await marketData.getDailyHistory({
        ...params, symbol: 'SPX', provider: 'fred', fallbackProviders: []
      });
      return hasClosingSession(fallback) ? fallback : primary;
    } catch {
      return primary;
    }
  }

  async function getState({ startDate = '', endDate = '', notesDirectory = '', forceRefresh = false } = {}) {
    if ((startDate && !isDate(startDate)) || (endDate && !isDate(endDate))) throw new Error('Enter valid start and end dates.');
    const time = now();
    const cutoff = completedSessionDate(time);
    const end = endDate && endDate < cutoff ? endDate : cutoff;
    const start = startDate || threeMonthsBefore(end);
    if (start > end || end < FIRST_DATE) throw new Error('Choose a range with completed sessions on or after 1990-01-02.');
    const displayStart = start < FIRST_DATE ? FIRST_DATE : start;
    const warmup = Math.max(Date.parse(FIRST_DATE), Date.parse(displayStart) - 410 * DAY);
    const calendar = await getMarketHolidays(new Date(`${end}T12:00:00Z`), { startYear: new Date(warmup).getUTCFullYear() });
    const sessions = tradingSessions(warmup, Date.parse(end), calendar);
    const latestDate = sessions.at(-1);
    if (!latestDate || latestDate < displayStart) throw new Error('No completed sessions in the selected range.');

    const directory = typeof notesDirectory === 'string' && notesDirectory.trim() ? notesDirectory.trim() : defaultNotesDirectory;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(time);
    const noteCutoff = endDate && endDate < today ? endDate : today;
    const [results, notesResult] = await Promise.all([
      Promise.allSettled(Object.entries(INPUTS).map(async ([symbol, provider]) => {
        const params = { dataMode: 'hybrid', startDate: sessions[0], endDate: latestDate, forceRefresh };
        return symbol === 'SPX' ? loadSpx(params) : marketData.getDailyHistory({ ...params, symbol, provider });
      })),
      loadBreadthNotes({ directory, startDate: sessions[0], endDate: noteCutoff }).then((value) => ({ value }), (error) => ({ error }))
    ]);
    const sessionDates = new Set(sessions);
    const warnings = [];
    const sources = {};
    const histories = {};
    Object.keys(INPUTS).forEach((symbol, index) => {
      const result = results[index];
      const source = result.status === 'fulfilled' ? result.value : null;
      const bars = source?.bars.filter(({ date }) => sessionDates.has(date)) ?? [];
      histories[symbol] = bars;
      sources[symbol] = {
        provider: source?.provider ?? null,
        latestDate: bars.at(-1)?.date ?? null,
        stale: source?.cacheFresh === false,
        updatedAt: source?.updatedAt ?? null
      };
      if (!source) warnings.push(`${symbol} unavailable. ${result.reason?.message ?? result.reason}`);
      else if (source.warning) warnings.push(`${symbol}: ${source.warning}`);
    });

    const breadthNotes = notesResult.value?.series ?? [];
    const marketSnapshots = notesResult.value?.marketSnapshots ?? [];
    const latestNote = breadthNotes.findLast(({ noteDate }) => noteDate >= displayStart) ?? null;
    const latestJournal = Object.fromEntries(['volatility', 'credit'].map((group) => [group,
      marketSnapshots.findLast((snapshot) => snapshot.noteDate >= displayStart && snapshot[group]) ?? null
    ]));
    if (notesResult.error) warnings.push(`Breadth notes unavailable. ${notesResult.error.code ?? notesResult.error.message}`);
    else warnings.push(...notesResult.value.warnings);
    const { calculateSellOffExhaustion, diagnoseSellOff } = await import('../shared/sell-off-exhaustion-calculations.mjs');
    const series = calculateSellOffExhaustion({ sessions, histories, breadthNotes, marketSnapshots }).filter(({ date }) => date >= displayStart);
    const latest = series.at(-1);
    const latestBreadthClose = series.findLast(({ breadth }) => breadth?.S5FI != null)?.date ?? null;
    const diagnosis = diagnoseSellOff(latest);
    return {
      startDate: displayStart, endDate: end, series, latest, latestNote, latestJournal, latestBreadthClose, diagnosis, sources, warnings,
      notesDirectory: directory ?? '', retrospective: end < cutoff
    };
  }

  return { getState };
}

module.exports = { createSellOffExhaustionService };
