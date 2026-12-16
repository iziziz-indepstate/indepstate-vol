const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadBreadthNotes } = require('../src/main/breadth-notes-source.cjs');

test('reads existing note snapshots and picks up a filled template on the next request', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'is-vol-breadth-notes-'));
  const writeNote = (date, contents) => fs.writeFile(path.join(directory, `${date}. SPX. Breadth.md`), contents);
  await writeNote('2026-12-15', [
    '\uFEFF- Date:: [[2026-12-15]]', '# Metrics', '- S5TH::46.91, down, -4.46%',
    '- S5FI:: 34.99%, down, -13.28%', '- S5TW:: 0', '# Analysis', '- S5FI:: 90'
  ].join('\r\n'));
  await writeNote('2026-12-16', '# Metrics\n- S5FI::\n');

  const initial = await loadBreadthNotes({ directory });
  assert.deepEqual(initial.series, [{
    noteDate: '2026-12-15', closeDate: null, filename: '2026-12-15. SPX. Breadth.md',
    S5TW: 0, S5FI: 34.99, S5TH: 46.91
  }]);
  assert.equal(initial.latestNoteDate, '2026-12-16');
  assert.deepEqual(initial.warnings, []);

  await writeNote('2026-12-16', '- Breadth Close Date:: [[2026-12-15]]\n# Metrics\n- S5FI:: 26.24\n- S5TH:: 101\n');
  const refreshed = await loadBreadthNotes({ directory, startDate: '2026-12-16' });
  assert.equal(refreshed.series.length, 1);
  assert.equal(refreshed.latest.S5FI, 26.24);
  assert.equal(refreshed.latest.closeDate, '2026-12-15');
  assert.equal(refreshed.latest.S5TH, null);
  assert.match(refreshed.warnings[0], /S5TH/);
});

test('reads market snapshots from a note even when breadth is blank', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'is-vol-market-notes-'));
  await fs.writeFile(path.join(directory, '2026-12-16. SPX. Breadth.md'), [
    '# Metrics', '- S5FI::', '- VIX:: 24.66, down, -2.91%', '- VIXMO:: 25.42',
    '- Implied Vol 9D:: 25.27%', '- Realized Vol 9D-Dynamics:: +5.72', '- HYG:: 76.07',
    '- HYG/LQD:: 0.7309', '- HYG/IEF::', '- VXHYG:: 7.55', '- VXLQD:: 6.88',
    '# Analysis', '- VIX:: 99'
  ].join('\n'));
  const result = await loadBreadthNotes({ directory });
  assert.equal(result.latest, null);
  assert.equal(result.marketSnapshots.length, 1);
  const [snapshot] = result.marketSnapshots;
  assert.equal(snapshot.noteDate, '2026-12-16');
  assert.equal(snapshot.volatility.VIX, 24.66);
  assert.equal(snapshot.volatility.IV9D, 25.27);
  assert.equal(snapshot.volatility.RV9D, null);
  assert.equal(snapshot.credit.HYG_LQD, 0.7309);
  assert.equal(snapshot.credit.HYG_IEF, null);
  assert.equal(snapshot.credit.VXHYG, 7.55);
  assert.deepEqual(result.warnings, []);
});
