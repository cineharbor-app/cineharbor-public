import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LEFT, autoIn, leftLines, searchQuestion, stuckRows, turnsLine } from '../../web/src/stuckwords.ts';
import { readStuck, type StuckAnswer } from '../../web/src/homereads.ts';

// The words of Home's "downloads with no source" card that are built from Core's numbers (web/src/stuckwords.ts):
// the button's question says the card's own count, and each row says what the owner needs to decide about it.
const he = (await import('../../web/src/i18n/he.ts')).default as unknown as Record<string, unknown>;
const en = (await import('../../web/src/i18n/en.ts')).default as unknown as Record<string, unknown>;
/** The page's `t`, as far as these words need it: the sentence of a key with its {{numbers}} put in. */
const words = (dict: Record<string, unknown>) => (key: string, o: Record<string, unknown> = {}) => {
  const s = key.split('.').reduce<unknown>((x, k) => (x as Record<string, unknown>)?.[k], dict);
  if (typeof s !== 'string') throw new Error(`no words for ${key}`);
  return s.replace(/\{\{(\w+)\}\}/g, (_, k: string) => {
    if (!(k in o)) throw new Error(`${key}: nothing given for {{${k}}}`);
    return String(o[k]);
  });
};
const root = path.resolve(import.meta.dirname, '..', '..');

test('every reason Core gives for leaving a download out has its sentence with its number, in both languages', () => {
  // The union as Core writes it (core/src/engines/stuck.ts), so a new reason there cannot reach the question unsaid.
  const src = fs.readFileSync(path.join(root, 'core/src/engines/stuck.ts'), 'utf8');
  const core = [...(src.match(/export type Left = ([^;]+);/)?.[1] ?? '').matchAll(/'(\w+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual([...LEFT].sort(), core);
  for (const dict of [he, en]) for (const why of LEFT) assert.match(words(dict)(`stuck.left.${why}`, { n: 3 }), /3/, why);
  // The card (no button) leaves the searches under way to its own line above.
  assert.deepEqual(leftLines({ job: 2, tapped: 1 }, words(en), { job: false }), ['For 1 a search was made in the last hours, so not again yet.']);
  assert.deepEqual(leftLines({}, words(en)), []);
});

test('"automatic search in about N hours" is said from Core\'s time for the row, in hours, then in days; nothing when Core names none', () => {
  const H = 3_600_000;
  const t = words(en);
  assert.equal(autoIn(null, t), null);
  assert.equal(autoIn(undefined, t), null);
  assert.equal(autoIn(18 * H, t), 'Automatic search in about 18 hours');
  assert.equal(autoIn(16.5 * H, t), 'Automatic search in about 17 hours');
  assert.equal(autoIn(10 * 60_000, t), 'Automatic search in about an hour');
  assert.equal(autoIn(0, t), 'Automatic search in about an hour');
  assert.equal(autoIn(47 * H, t), 'Automatic search in about 47 hours');
  assert.equal(autoIn(48 * H, t), 'Automatic search in about 2 days');
  assert.equal(autoIn(69 * H, t), 'Automatic search in about 3 days');
  for (const key of ['autoHour', 'autoHours', 'autoDays']) assert.ok(words(he)(`stuck.row.${key}`, { n: 5 }).length > 0);
});

test('an answer without the reasons (a Core from before them) is not read as the group: the card builds its words from them', async () => {
  const answer = (body: unknown) => async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const good: StuckAnswer = { count: 0, rows: [], searchable: 0, left: {}, jobs: 0, slowUnder: null, lastPass: null, autoInMs: null, replaced: 0 };
  assert.deepEqual(await readStuck(answer(good)), good);
  await assert.rejects(readStuck(answer({ count: 1, rows: [], searchable: 1, jobs: 0, slow: true, lastPass: null, replaced: 0 })));
  await assert.rejects(readStuck(answer({ ...good, left: null })));
});

// --- Home's list of the stuck ones, one row each (the owner, Nov 26: enough to decide whether to look for another version).

const H = 3_600_000;
const NOW = Date.parse('2026-11-26T12:00:00Z');
const answerOf = (rows: StuckAnswer['rows']): StuckAnswer => {
  const left: StuckAnswer['left'] = {};
  for (const r of rows) if (r.left) left[r.left] = (left[r.left] ?? 0) + 1;
  return { count: rows.length, rows, searchable: rows.filter((r) => !r.left).length, left, jobs: 0, slowUnder: null, lastPass: null, autoInMs: null, replaced: 0 };
};
const [FILM, EP, PACK, LOOSE] = ['a', 'b', 'c', 'd'].map((c) => c.repeat(40));

test('each row names the download as its card does, says how far it got, its size and how long nobody shared it, and what is going on with it', () => {
  const data = answerOf([
    { hash: FILM, since: NOW - 3 * 24 * H - H, triedMs: 50 * H, long: true, progress: 0.42, size: 4e9, autoInMs: 5 * H },
    { hash: EP, since: NOW - 5 * H, triedMs: 5 * H, long: false, progress: 0.31, size: 1.2e9, autoInMs: 40 * H, job: 'search', left: 'job' },
    { hash: PACK, since: NOW - 2 * 24 * H, triedMs: 40 * H, long: false, progress: 0.6, left: 'kept', autoInMs: null },
  ]);
  const items = [
    { hash: FILM.toUpperCase(), title: 'The Made Up Film', subtitle: null, kind: 'movie' as const },
    { hash: EP, title: 'Harbor Lights', subtitle: 'S01E02 · The Pier', kind: 'tv' as const },
  ];
  const rows = stuckRows(data, items, { paused: false, now: NOW }, words(en));
  const byHash = Object.fromEntries(rows.map((r) => [r.hash, r]));
  assert.deepEqual(
    [byHash[FILM].title, byHash[FILM].episode, byHash[FILM].listed, byHash[FILM].percent, byHash[FILM].size, byHash[FILM].waited, byHash[FILM].state, byHash[FILM].search],
    ['The Made Up Film', null, true, 42, 4e9, 'No source for 3 day(s)', 'Automatic search in about 5 hours', true],
  );
  assert.deepEqual([byHash[EP].title, byHash[EP].episode, byHash[EP].waited, byHash[EP].state, byHash[EP].search], ['Harbor Lights', 'S01E02', 'No source for 5 hour(s)', words(en)('stuck.job.search'), false]);
  // Home lists no card for it, and Core sent no name: still a title, never a blank.
  assert.equal(byHash[PACK].listed, false);
  assert.ok(byHash[PACK].title.length > 0);
  assert.deepEqual([byHash[PACK].state, byHash[PACK].search, byHash[PACK].size], [words(en)('stuck.row.kept'), false, null]);
  // The one that can be searched for comes first, then the longest waiting.
  assert.deepEqual(rows.map((r) => r.hash), [FILM, PACK, EP]);
});

test('a row Home has no card for says the name the download program gives it; a season pack says how many episodes', () => {
  const data = answerOf([
    { hash: LOOSE, since: NOW - 2 * H, triedMs: 2 * H, long: false, progress: 0.1, name: 'Made.Up.Release.2020.1080p-GRP', left: 'outside', autoInMs: null },
    { hash: EP, since: NOW - 2 * H, triedMs: 2 * H, long: false, progress: 0.5, autoInMs: null },
  ]);
  const items = [1, 2, 3].map((n) => ({ hash: EP, title: 'Harbor Lights', subtitle: `S01E0${n}`, kind: 'tv' as const }));
  const rows = stuckRows(data, items, { paused: false, now: NOW }, words(en));
  const loose = rows.find((r) => r.hash === LOOSE)!;
  assert.deepEqual([loose.title, loose.listed, loose.ltr, loose.state], ['Made.Up.Release.2020.1080p-GRP', false, true, words(en)('stuck.row.outside')]);
  const pack = rows.find((r) => r.hash === EP)!;
  assert.deepEqual([pack.title, pack.episode, pack.state], ['Harbor Lights', '3 episodes', null]);
});

test('while downloads are paused no row offers a search, and a row that could be searched for says why not', () => {
  const data = answerOf([
    { hash: FILM, since: NOW - 30 * H, triedMs: 30 * H, long: false, progress: 0.42, autoInMs: null },
    { hash: EP, since: NOW - 30 * H, triedMs: 30 * H, long: false, progress: 0.4, left: 'pack', autoInMs: null },
  ]);
  const rows = stuckRows(data, [], { paused: true, now: NOW }, words(en));
  assert.deepEqual(rows.map((r) => [r.search, r.state]), [[false, words(en)('stuck.row.paused')], [false, words(en)('stuck.row.pack')]]);
  // Hebrew has every sentence the rows use.
  const heRows = stuckRows(answerOf([...data.rows, { hash: LOOSE, since: NOW - 30 * H, triedMs: 30 * H, long: false, left: 'tapped', autoInMs: null }]), [], { paused: false, now: NOW }, words(he));
  assert.ok(heRows.every((r) => r.title && r.waited));
  for (const key of ['days', 'hours', 'autoHour', 'autoHours', 'autoDays', 'episodes', 'unnamed', 'paused', 'pack', 'kept', 'outside', 'tapped']) assert.ok(words(he)(`stuck.row.${key}`, { n: 2 }).length > 0, key);
});

test('a row from a Core of before these figures still shows: the percent of its last gain, no size, no due time', () => {
  const data = answerOf([{ hash: FILM, since: NOW - 30 * H, triedMs: 30 * H, long: false }]);
  const [r] = stuckRows(data, [], { paused: false, now: NOW }, words(en));
  assert.deepEqual([r.percent, r.size, r.state, r.search], [null, null, null, true]);
});

test('a download the stuck limit stopped says it waits its turn to look for a source, and the card says how many wait theirs', () => {
  const data = { ...answerOf([
    { hash: FILM, since: NOW - 30 * H, triedMs: 3 * H, long: false, progress: 0.42, autoInMs: null, turn: true as const },
    { hash: EP, since: NOW - 30 * H, triedMs: 3 * H, long: false, progress: 0.4, autoInMs: 9 * H },
  ]), turns: 1, turnMost: 30 };
  for (const dict of [en, he]) {
    const rows = stuckRows(data, [], { paused: false, now: NOW }, words(dict));
    assert.equal(rows.find((r) => r.hash === FILM)!.state, words(dict)('stuck.row.turn'));
    assert.equal(rows.find((r) => r.hash === EP)!.state, words(dict)('stuck.row.autoHours', { n: 9 }));
    // Still offered a search by hand: waiting its turn is no reason to refuse one.
    assert.equal(rows.find((r) => r.hash === FILM)!.search, true);
  }
  assert.equal(turnsLine(data, words(en)), '1 of them wait their turn: only 30 look for a source at once, so the computer is not overloaded.');
  assert.match(turnsLine(data, words(he))!, /^1 מהן מחכות לתור שלהן: רק 30 /);
  // None waiting (or a Core from before the limit): no line.
  assert.equal(turnsLine({ turns: 0, turnMost: 30 }, words(en)), null);
  assert.equal(turnsLine({}, words(en)), null);
});
