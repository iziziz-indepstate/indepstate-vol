const fs = require('node:fs/promises');
const path = require('node:path');
const { isDate } = require('./trading-calendar-provider.cjs');

const NOTE_FILENAME = /^(\d{4}-\d{2}-\d{2})\. SPX\. Breadth\.md$/i;
const METRICS = ['S5TW', 'S5FI', 'S5TH'];
const JOURNAL_FIELDS = {
  volatility: {
    VIX: 'VIX', VIXMO: 'VIXMO', MOVE: 'MOVE', SKEW: 'SKEW',
    IV9D: 'Implied Vol 9D', RV9D: 'Realized Vol 9D', IV30D: 'Implied Vol 30D', RV30D: 'Realized Vol 30D'
  },
  credit: {
    HYG: 'HYG', LQD: 'LQD', HYG_LQD: 'HYG/LQD', HYG_IEF: 'HYG/IEF', VXHYG: 'VXHYG', VXLQD: 'VXLQD'
  }
};

function readDateField(header, field) {
  const raw = header.match(new RegExp(`^[ \\t]*[-*][ \\t]+${field}::[ \\t]*(.*)$`, 'im'))?.[1].trim();
  if (!raw) return null;
  const date = raw.match(/^\[\[(\d{4}-\d{2}-\d{2})\]\]$/)?.[1] ?? raw;
  if (!isDate(date)) throw new Error(`Invalid ${field} field.`);
  return date;
}

function parseNote(raw, noteDate, filename) {
  const text = raw.replace(/<!--[^]*?-->/g, '');
  const heading = /^#{1,6}[ \t]+Metrics[ \t]*$/im.exec(text);
  if (!heading) throw new Error('Metrics section missing.');

  const header = text.slice(0, heading.index);
  const declaredDate = readDateField(header, 'Date');
  if (declaredDate && declaredDate !== noteDate) throw new Error('Date field differs from filename.');
  const closeDate = readDateField(header, 'Breadth Close Date');
  if (closeDate && closeDate > noteDate) throw new Error('Breadth Close Date follows the note date.');

  const section = text.slice(heading.index + heading[0].length).split(/^#{1,6}[ \t]+/m, 1)[0];
  const fields = new Map();
  for (const [, label, value] of section.matchAll(/^[ \t]*[-*][ \t]+([^\n:]+)::[ \t]*(.*)$/gm)) {
    const key = label.trim().toUpperCase();
    fields.set(key, fields.has(key) ? null : value.trim());
  }
  const warnings = [];
  function readMetric(label, max = Infinity) {
    const value = fields.get(label.toUpperCase());
    if (value === null) {
      warnings.push(`${label} is repeated.`);
      return null;
    }
    if (!value) return null;
    const rawNumber = value.match(/^(\d+(?:\.\d+)?)[ \t]*%?(?=\s|,|$)/)?.[1];
    const number = Number(rawNumber);
    if (!Number.isFinite(number) || number > max) {
      warnings.push(max === 100 ? `${label} is not a percentage from 0 to 100.` : `${label} has no numeric level.`);
      return null;
    }
    return number;
  }
  const values = Object.fromEntries(METRICS.map((key) => [key, readMetric(key, 100)]));
  const market = Object.fromEntries(Object.entries(JOURNAL_FIELDS).map(([group, labels]) => {
    const metrics = Object.fromEntries(Object.entries(labels).map(([key, label]) => [key, readMetric(label)]));
    return [group, Object.values(metrics).some((value) => value !== null) ? metrics : null];
  }));
  return { row: { noteDate, closeDate, filename, ...values }, snapshot: { noteDate, ...market }, warnings };
}

async function loadBreadthNotes({ directory, startDate, endDate } = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory.trim())) {
    throw new Error('Select an absolute path to the breadth notes directory.');
  }
  if ((startDate != null && !isDate(startDate)) || (endDate != null && !isDate(endDate))
    || (startDate && endDate && startDate > endDate)) {
    throw new Error('Enter a valid breadth note date range.');
  }

  const root = path.resolve(directory.trim());
  const entries = await fs.readdir(root, { withFileTypes: true });
  const notes = entries.flatMap((entry) => {
    const noteDate = entry.isFile() ? entry.name.match(NOTE_FILENAME)?.[1] : null;
    return isDate(noteDate) && (!startDate || noteDate >= startDate) && (!endDate || noteDate <= endDate)
      ? [{ noteDate, filename: entry.name }] : [];
  }).sort((a, b) => a.filename.localeCompare(b.filename));

  const series = [];
  const marketSnapshots = [];
  const warnings = [];
  for (const { noteDate, filename } of notes) {
    try {
      const { row, snapshot, warnings: noteWarnings } = parseNote(await fs.readFile(path.join(root, filename), 'utf8'), noteDate, filename);
      warnings.push(...noteWarnings.map((message) => `${filename}: ${message}`));
      if (METRICS.some((key) => row[key] !== null)) series.push(row);
      if (snapshot.volatility || snapshot.credit) marketSnapshots.push(snapshot);
    } catch (error) {
      warnings.push(`${filename}: ${error.code ?? error.message}`);
    }
  }

  return {
    provider: 'local-breadth-notes',
    series,
    marketSnapshots,
    latestNoteDate: notes.at(-1)?.noteDate ?? null,
    latest: series.at(-1) ?? null,
    warnings
  };
}

module.exports = { loadBreadthNotes };
