// 6 December 2026, the owner's Home: two private site season packs taken from the show page with "Only the episodes I am
// missing" ticked, for seasons with no episode missing. CineHarbor took them, switched every file off, and left them
// "seeding in part until ratio 1" - with 0 bytes downloaded and 0 uploaded, a ratio that never comes, so they would sit
// for ever on Home as "Waiting for sources".
//  - Prevent: such a pack is not offered for download (the show page) and not taken (by hand or at midnight).
//  - Clean up: a pack CineHarbor switched to take nothing that downloaded and uploaded nothing at all owes the private site
//    nothing; it is removed from the download program (never a file) half an hour after the switch.
//  - Until then Home says so plainly, under the show's own name and poster.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PackFacts } from '../src/engines/verdict.ts';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-packnothing-'));
const { packNothingMissing, packCovers, showOfRelease, startSeriesPacks, NONE_KEY } = await import('../src/engines/seriespacks.ts');
const { stateNow } = await import('../src/system/statenow.ts');
const { verdictOf } = await import('../src/engines/verdict.ts');

const copyState = (init: Record<string, unknown> = {}) => {
  const mem = new Map<string, string>(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return { get: <T>(k: string) => (mem.has(k) ? (JSON.parse(mem.get(k)!) as T) : null), set: (k: string, v: unknown) => void mem.set(k, JSON.stringify(v)) };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 2_000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await sleep(5);
};
const GiB = 2 ** 30;
const MIN = 60_000;
const TITLE = 'Harbor.Lights.S07.720p.WEBRip-GRP';
const ep = (season: number, episode: number, o: Record<string, unknown> = {}) => ({ seasonNumber: season, episodeNumber: episode, hasFile: true, airDateUtc: '2020-01-01T00:00:00Z', ...o });

// ---------- prevent: which seasons a pack covers, and whether any of their episodes is missing ----------

test('a season pack whose every aired episode is in the library has nothing missing; one missing aired episode, or a season the shows engine does not list, is not "nothing missing"', () => {
  const eps = [ep(7, 1), ep(7, 2), ep(7, 3, { hasFile: false, airDateUtc: '2999-01-01T00:00:00Z' }), ep(8, 1, { hasFile: false })];
  assert.deepEqual(packCovers(TITLE), [7]);
  // Season 7: every aired episode is there (episode 3 has not aired yet). Season 8 misses its first episode.
  assert.equal(packNothingMissing(TITLE, eps), true);
  assert.equal(packNothingMissing('Harbor.Lights.S08.1080p.WEB-DL-GRP', eps), false);
  // A season the shows engine lists no episode of: not known, offered as before.
  assert.equal(packNothingMissing('Harbor.Lights.S09.1080p.WEB-DL-GRP', eps), false);
  // An episode with no air date counts as missing, as the pack round counts it.
  assert.equal(packNothingMissing(TITLE, [ep(7, 1), ep(7, 2, { hasFile: false, airDateUtc: undefined })]), false);
  // Several seasons, and a whole show.
  assert.deepEqual(packCovers('Harbor.Lights.S01-S03.1080p.WEB-DL-GRP'), [1, 2, 3]);
  assert.equal(packNothingMissing('Harbor.Lights.S07-S08.1080p.WEB-DL-GRP', eps), false);
  assert.equal(packNothingMissing('Harbor.Lights.Complete.Series.1080p-GRP', [ep(1, 1), ep(2, 1), ep(0, 1, { hasFile: false })]), true);
  assert.equal(packNothingMissing('Harbor.Lights.Complete.Series.1080p-GRP', [ep(1, 1), ep(2, 1, { hasFile: false })]), false);
  // A name that tells no season: not known.
  assert.equal(packCovers('Harbor.Lights.1080p-GRP'), null);
  assert.equal(packNothingMissing('Harbor.Lights.1080p-GRP', [ep(1, 1)]), false);
  // An episode release is no pack; an empty answer tells nothing.
  assert.equal(packNothingMissing('Harbor.Lights.S07E01.720p-GRP', eps), false);
  assert.equal(packNothingMissing(TITLE, []), false);
});

// ---------- clean up: the seeding guard ----------

type Row = Record<string, unknown> & { hash: string };
const switched = (hash: string, minutesAgo: number) => ({ hash, seriesId: 4, show: 'Harbor Lights', title: TITLE, at: Date.now() - minutesAgo * MIN, why: 'none-missing' });

test('on Home, a pack that takes nothing and got nothing reads "Waiting", not "Waiting for sources", with its plain line in both languages', async () => {
  const { cardLine, lineWords, statusWord } = await import('../../web/src/homecard.ts');
  const en = (await import('../../web/src/i18n/en.ts')).default as unknown as Record<string, Record<string, Record<string, string>>>;
  const he = (await import('../../web/src/i18n/he.ts')).default as unknown as Record<string, Record<string, Record<string, string>>>;
  const o = { held: false, downloadsPaused: false };
  for (const note of ['packNothingNeeded', 'packNothingTaken'] as const) {
    const item = { status: 'downloading', progress: 0, speed: 0, seeds: 0, phase: 'orphan' as const, verdict: { note } };
    assert.deepEqual(statusWord(item, o), { key: 'status.waiting', tone: 'plain' });
    const line = cardLine(item, { viewing: null });
    assert.deepEqual(line, { tone: 'note', key: `verdict.note.${note}` });
    for (const dict of [en, he]) assert.ok(dict.verdict.note[note]?.length > 20, note);
    assert.match(lineWords(line!, (k) => k.split('.').reduce<unknown>((v, p) => (v as Record<string, unknown>)?.[p], en) as string, 'en', new Date()), /removed by itself shortly/);
  }
  assert.match(en.verdict.note.packNothingNeeded, /every episode/);
  // The same row without the verdict (a download with no sources) is still "Waiting for sources".
  assert.deepEqual(statusWord({ status: 'downloading', progress: 0, speed: 0, seeds: 0, phase: 'orphan' }, o), { key: 'status.stalled', tone: 'amber' });
});
const siteAnswer = (names: string[]) =>
  new Response(JSON.stringify({ status: 'success', response: { results: names.map((n, i) => ({ groupName: n, torrents: [{ torrentId: i + 1, release: n, size: GiB, seeders: 3, leechers: 0 }] })) } }), { status: 200 });

// ---------- Home: the show of a pack no job follows and nothing wrote down (the owner asked about the two posters) ----------

test('a pack release is matched to its show by the words before its season part, only when exactly one show of the list fits', () => {
  const shows = [
    { id: 4, title: 'Harbor Lights', year: 2011 },
    { id: 5, title: 'Harbor', year: 2015 },
    { id: 6, title: 'Night Ferry (1993)', year: 1993 },
    { id: 7, title: 'Night Ferry (2023)', year: 2023 },
    { id: 8, title: '1923', year: 2022 },
  ];
  assert.equal(showOfRelease('Harbor.Lights.S22.720p.WEBRip.x264-GRP', shows)?.id, 4);
  assert.equal(showOfRelease('Harbor Lights S01 1080p WEB-DL AAC2.0 H.264-GRP', shows)?.id, 4);
  assert.equal(showOfRelease('Harbor.Lights.2011.S03.1080p-GRP', shows)?.id, 4);
  // Another year in the name is another show of the same name.
  assert.equal(showOfRelease('Harbor.Lights.2019.S01.1080p-GRP', shows), null);
  // "Harbor" alone is a show of its own: never taken for "Harbor Lights" (or the other way round).
  assert.equal(showOfRelease('Harbor.S02.1080p-GRP', shows)?.id, 5);
  // Two shows of the name and no year to choose between them: none.
  assert.equal(showOfRelease('Night.Ferry.S01.720p-GRP', shows), null);
  assert.equal(showOfRelease('Night.Ferry.2023.S01.720p-GRP', shows)?.id, 7);
  // A year that is the show's own name.
  assert.equal(showOfRelease('1923.S02.1080p-GRP', shows)?.id, 8);
  // No season part, or no show of the name: none.
  assert.equal(showOfRelease('Harbor.Lights.1080p-GRP', shows), null);
  assert.equal(showOfRelease('Quiet.Orchard.S01.1080p-GRP', shows), null);
  assert.equal(showOfRelease('Harbor.Lights.S01.1080p-GRP', []), null);
});

test('a number after the season that is not a second season is not read as a range: "S01.10.Episodes" is season 1', () => {
  assert.deepEqual(packCovers('Harbor.Lights.S01.10.Episodes.1080p.WEB-DL-GRP'), [1]);
  assert.deepEqual(packCovers('Harbor Lights S02 13 Episodes 720p'), [2]);
  assert.deepEqual(packCovers('Harbor.Lights.S01-1080p.WEB-GRP'), [1]);
  // A second season is written with its S, or right after a dash.
  assert.deepEqual(packCovers('Harbor.Lights.S01-S03.1080p.WEB-DL-GRP'), [1, 2, 3]);
  assert.deepEqual(packCovers('Harbor.Lights.S01-03.1080p.WEB-DL-GRP'), [1, 2, 3]);
  assert.deepEqual(packCovers('Harbor.Lights.S01S02.1080p.WEB-DL-GRP'), [1, 2]);
  assert.deepEqual(packCovers('Harbor.Lights.S01.S02.1080p.WEB-DL-GRP'), [1, 2]);
  assert.deepEqual(packCovers('Harbor Lights S01 - S04 1080p'), [1, 2, 3, 4]);
});

test('a pack whose files were chosen brings only the seasons it takes an episode of', async () => {
  const { packBrings } = await import('../src/engines/seriespacks.ts');
  const job = { title: 'Harbor.Lights.S01-S03.1080p.WEB-DL-GRP', mode: { kind: 'missing' as const } };
  assert.deepEqual(packBrings(job), [1, 2, 3]);
  assert.deepEqual(packBrings({ ...job, selected: true, wantedEps: ['1:4', '3:1', '3:2'] }), [1, 3]);
  assert.deepEqual(packBrings({ ...job, title: 'Harbor.Lights.COMPLETE.1080p-GRP', selected: true, wantedEps: ['2:1'] }), [2]);
  // Files that do not name their episode: which seasons they are cannot be told, the name stays.
  assert.deepEqual(packBrings({ ...job, selected: true, wantedEps: ['1:4'], unparsed: 3 }), [1, 2, 3]);
  // Nothing chosen of any season, kept, or switched to take nothing: it brings nothing.
  assert.equal(packBrings({ ...job, selected: true, wantedEps: [] }), null);
  assert.equal(packBrings({ ...job, kept: true }), null);
  assert.equal(packBrings({ ...job, takeNone: 5 }), null);
});
