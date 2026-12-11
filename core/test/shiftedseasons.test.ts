// The report's section "Seasons whose files may sit in the wrong episodes" (engines/shiftedseasons.ts). A season pack
// that counts a two-part story as one was imported with every later file one episode early, and nobody saw it until
// the owner looked. The section reads what each library file holds by the title in its own names, never by its number,
// and asks Plex whether it agrees. Read-only. The stand-in engine answers in the shapes Sonarr v4 gives. Titles are
// made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shiftedSeasonsSection, shiftedLine, type Get } from '../src/engines/shiftedseasons.ts';
import type { PlexAsk, PlexEpisode } from '../src/engines/placebytitle.ts';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const ep = (seriesId: number, season: number, n: number, title: string, fileId?: number) => ({
  id: seriesId * 1000 + season * 100 + n,
  seriesId,
  seasonNumber: season,
  episodeNumber: n,
  title,
  hasFile: fileId != null,
  episodeFileId: fileId ?? 0,
  monitored: true,
});
const file = (seriesId: number, id: number, season: number, size: number, relativePath: string, sceneName: string | null = null) => ({
  id,
  seriesId,
  seasonNumber: season,
  relativePath,
  path: `/data/library/tv/${relativePath}`,
  size,
  sceneName,
});
const imported = (fileId: number, droppedPath: string, sourceTitle: string) => ({ eventType: 'downloadFolderImported', sourceTitle, data: { fileId: String(fileId), droppedPath, importedPath: '/data/library/tv/x.mkv' } });

// 1. Shifted: the pack's "S07E10 Broken Glass" sits in E10, its "E11 Bloodline" in E11, its "E12 Last Light" in E12.
//    The library's own renamed path says E10's title; the dropped file's name says what the file really is.
const SHIFT_EPS = [ep(1, 7, 8, 'Lantern Night', 11), ep(1, 7, 9, 'Salt and Iron (1)', 12), ep(1, 7, 10, 'Salt and Iron (2)', 13), ep(1, 7, 11, 'Broken Glass', 14), ep(1, 7, 12, 'Bloodline', 15), ep(1, 7, 13, 'Last Light (1)'), ep(1, 7, 14, 'Last Light (2)')];
const PACK = '/data/.downloads/Made.Up.Show.S07.1080p.WEB-DL-GRP';
const SHIFT_FILES = [
  file(1, 11, 7, 108, 'Made Up Show/Season 07/Made Up Show - S07E08 - Lantern Night.mkv'),
  file(1, 12, 7, 109, 'Made Up Show/Season 07/Made Up Show - S07E09 - Salt and Iron (1).mkv'),
  file(1, 13, 7, 110, 'Made Up Show/Season 07/Made Up Show - S07E10 - Salt and Iron (2).mkv'),
  file(1, 14, 7, 111, 'Made Up Show/Season 07/Made Up Show - S07E11 - Broken Glass.mkv'),
  file(1, 15, 7, 112, 'Made Up Show/Season 07/Made Up Show - S07E12 - Bloodline.mkv'),
];
const SHIFT_HISTORY = [
  imported(11, `${PACK}/Made.Up.Show.S07E08.Lantern.Night.1080p.WEB-DL-GRP.mkv`, 'Made.Up.Show.S07.1080p.WEB-DL-GRP'),
  imported(12, `${PACK}/Made.Up.Show.S07E09.Salt.and.Iron.Parts.1.and.2.1080p.WEB-DL-GRP.mkv`, 'Made.Up.Show.S07.1080p.WEB-DL-GRP'),
  imported(13, `${PACK}/Made.Up.Show.S07E10.Broken.Glass.1080p.WEB-DL-GRP.mkv`, 'Made.Up.Show.S07.1080p.WEB-DL-GRP'),
  imported(14, `${PACK}/Made.Up.Show.S07E11.Bloodline.1080p.WEB-DL-GRP.mkv`, 'Made.Up.Show.S07.1080p.WEB-DL-GRP'),
  imported(15, `${PACK}/Made.Up.Show.S07E12.Last.Light.Parts.1.and.2.1080p.WEB-DL-GRP.mkv`, 'Made.Up.Show.S07.1080p.WEB-DL-GRP'),
];

// 2. Right: each file's scene name carries its own episode's title.
const RIGHT_EPS = [ep(2, 1, 1, 'Low Tide', 21), ep(2, 1, 2, 'High Water', 22)];
const RIGHT_FILES = [
  file(2, 21, 1, 201, 'Quiet Harbor/Season 01/Quiet Harbor - S01E01 - Low Tide.mkv', 'Quiet.Harbor.S01E01.Low.Tide.720p.HDTV-GRP'),
  file(2, 22, 1, 202, 'Quiet Harbor/Season 01/Quiet Harbor - S01E02 - High Water.mkv', 'Quiet.Harbor.S01E02.High.Water.720p.HDTV-GRP'),
];

// 3. The files sit one early in the shows engine, but Plex shows each file under the title it carries: leave as is.
const PLEXRIGHT_EPS = [ep(3, 2, 1, 'Red Sky (1)', 31), ep(3, 2, 2, 'Red Sky (2)', 32), ep(3, 2, 3, 'North Wind', 33), ep(3, 2, 4, 'Dry Dock')];
const PLEXRIGHT_FILES = [
  file(3, 31, 2, 301, 'Iron Coast/Season 02/Iron Coast - S02E01 - Red Sky (1).mkv', 'Iron.Coast.S02E01.Red.Sky.Parts.1.and.2.1080p.WEB-GRP'),
  file(3, 32, 2, 302, 'Iron Coast/Season 02/Iron Coast - S02E02 - Red Sky (2).mkv', 'Iron.Coast.S02E02.North.Wind.1080p.WEB-GRP'),
  file(3, 33, 2, 303, 'Iron Coast/Season 02/Iron Coast - S02E03 - North Wind.mkv', 'Iron.Coast.S02E03.Dry.Dock.1080p.WEB-GRP'),
];

// 4. No evidence: no scene name, no import record, and a path with no number or title.
const BLANK_EPS = [ep(4, 1, 1, 'Opening', 41), ep(4, 1, 2, 'Closing', 42)];
const BLANK_FILES = [file(4, 41, 1, 401, 'Blank Pages/Season 01/episode one.mkv'), file(4, 42, 1, 402, 'Blank Pages/Season 01/episode two.mkv')];

const SERIES = [
  { id: 1, title: 'Made Up Show', sortTitle: 'made up show', year: 2001, tvdbId: 1001, statistics: { episodeFileCount: 5, totalEpisodeCount: 7 } },
  { id: 2, title: 'Quiet Harbor', sortTitle: 'quiet harbor', year: 2010, tvdbId: 1002, statistics: { episodeFileCount: 2, totalEpisodeCount: 2 } },
  { id: 3, title: 'Iron Coast', sortTitle: 'iron coast', year: 2015, tvdbId: 1003, statistics: { episodeFileCount: 3, totalEpisodeCount: 4 } },
  { id: 4, title: 'Blank Pages', sortTitle: 'blank pages', year: 1999, tvdbId: 1004, statistics: { episodeFileCount: 2, totalEpisodeCount: 2 } },
  { id: 5, title: 'Not Yet', sortTitle: 'not yet', year: 2026, tvdbId: 1005, statistics: { episodeFileCount: 0, totalEpisodeCount: 8 } },
];
const ANSWERS: Record<number, { eps: unknown; files: unknown; history: unknown }> = {
  1: { eps: SHIFT_EPS, files: SHIFT_FILES, history: SHIFT_HISTORY },
  2: { eps: RIGHT_EPS, files: RIGHT_FILES, history: [] },
  3: { eps: PLEXRIGHT_EPS, files: PLEXRIGHT_FILES, history: [] },
  4: { eps: BLANK_EPS, files: BLANK_FILES, history: [] },
};

/** A stand-in shows engine: answers by path, fails for the paths in `fail`, and records what was asked. */
function engine(fail: (p: string) => boolean = () => false, onCall?: () => void) {
  const asked: string[] = [];
  const get = (async (p: string) => {
    asked.push(p);
    onCall?.();
    if (fail(p)) throw new Error('timeout');
    if (p === '/series') return SERIES;
    const id = Number(/seriesId=(\d+)/.exec(p)?.[1]);
    if (p.startsWith('/episode?')) return ANSWERS[id].eps;
    if (p.startsWith('/episodefile?')) return ANSWERS[id].files;
    if (p.startsWith('/history/series?')) return ANSWERS[id].history;
    throw new Error(`not asked for: ${p}`);
  }) as Get;
  return { get, asked };
}

/** Plex: Made Up Show numbered as the engine (shifted); Iron Coast with each file under the title it carries. */
const plex: PlexAsk = async (show) => {
  const P = (season: number, index: number, title: string, sizes: number[]): PlexEpisode => ({ season, index, title, sizes });
  if (show.tvdbId === 1001) return [P(7, 8, 'Lantern Night', [108]), P(7, 9, 'Salt and Iron (1)', [109]), P(7, 10, 'Salt and Iron (2)', [110]), P(7, 11, 'Broken Glass', [111]), P(7, 12, 'Bloodline', [112])];
  // Plex counts the two-part story as one, as the pack does.
  if (show.tvdbId === 1003) return [P(2, 1, 'Red Sky', [301]), P(2, 2, 'North Wind', [302]), P(2, 3, 'Dry Dock', [303])];
  return null;
};

test('a season whose files carry the titles of other episodes is named, with what Plex shows; a right one, and one Plex already shows right, are told apart', async () => {
  const { get, asked } = engine();
  const r = await shiftedSeasonsSection(get, plex, { now: () => NOW });
  const lines = r.text.split('\n');
  assert.equal(lines[0], 'Seasons that may be shifted: 2 (of 4 seasons read in 4 shows); could not tell: 1', r.text);
  const shifted = lines.find((l) => l.startsWith('Made Up Show (2001) S07:'));
  assert.equal(shifted, 'Made Up Show (2001) S07: 3 files hold another episode\'s title (E10 holds E11 · Broken Glass, E11 holds E12 · Bloodline, E12 holds E13+E14 · Last Light) — Plex shows: shifted, as the shows engine', r.text);
  const plexRight = lines.find((l) => l.startsWith('Iron Coast (2015) S02:'));
  assert.ok(plexRight?.endsWith('— Plex shows them right; leave as is'), r.text);
  assert.match(plexRight!, /2 files hold another episode's title \(E02 holds E03 · North Wind, E03 holds E04 · Dry Dock\)/);
  assert.ok(lines.includes('Could not tell (no name of their files carries a title): Blank Pages (1999) S01'), r.text);
  assert.ok(!r.text.includes('Quiet Harbor'), r.text);
  assert.deepEqual(r.kept, { at: NOW, flagged: 2, read: 4, couldNotTell: 1, showsLeft: 0, notKnown: 0 });
  // Read-only, and a show with no file is not read.
  assert.ok(asked.every((p) => p === '/series' || /^\/(episode|episodefile)\?seriesId=[1-4]$|^\/history\/series\?seriesId=[1-4]&eventType=3$/.test(p)), asked.join(' '));
});

test('Plex not set up is "not asked"; Plex not answering is "not known"', async () => {
  const r = await shiftedSeasonsSection(engine().get, null, { now: () => NOW });
  assert.match(r.text, /Made Up Show \(2001\) S07: .* — Plex shows: not asked \(Plex not connected\)/);
  const silent: PlexAsk = () => new Promise(() => {});
  const late = await shiftedSeasonsSection(engine().get, silent, { now: () => NOW, plexMs: 20 });
  assert.match(late.text, /Made Up Show \(2001\) S07: .* — Plex shows: not known \(Plex did not answer\)/);
});

test('a shows engine that did not answer is "not known", never "none"', async () => {
  const none = await shiftedSeasonsSection(engine((p) => p === '/series').get, plex, { now: () => NOW });
  assert.equal(none.text, 'not known (the shows engine did not answer)');
  assert.equal(none.kept, null);
  const one = await shiftedSeasonsSection(engine((p) => p === '/episodefile?seriesId=1').get, plex, { now: () => NOW });
  assert.match(one.text, /^Seasons that may be shifted: at least 1 \(of 3 seasons read in 3 shows\); could not tell: 1; not known: 1 show/);
  assert.ok(one.text.includes('Made Up Show (2001): not known (the shows engine did not answer)'), one.text);
  // A missing history only takes away one way of telling. The library's own (renamed) path then says only what the
  // engine already thinks: the season is not told, never "right".
  const noHistory = await shiftedSeasonsSection(engine((p) => p.startsWith('/history/series?seriesId=1')).get, plex, { now: () => NOW });
  assert.match(noHistory.text, /^Seasons that may be shifted: 1 \(of 4 seasons read in 4 shows\); could not tell: 2$/m);
  assert.ok(noHistory.text.includes('Could not tell (no name of their files carries a title): Blank Pages (1999) S01, Made Up Show (2001) S07'), noHistory.text);
  assert.ok(!noHistory.text.includes('Made Up Show (2001) S07:'), noHistory.text);
});

test('when the time is up the shows left are counted as not read', async () => {
  let t = NOW;
  const { get } = engine(() => false, () => (t += 3_000));
  const r = await shiftedSeasonsSection(get, plex, { now: () => t, totalMs: 10_000, at: 1 });
  assert.match(r.text, /\nnot finished: [1-3] shows not read \(time was up\)$/, r.text);
  assert.ok(r.kept!.showsLeft > 0);
  assert.match(r.text.split('\n')[0], /^Seasons that may be shifted: at least /);
});

test('State now counts the seasons that may be shifted as a plain line, never a fault', () => {
  assert.equal(shiftedLine(null), null);
  const l = shiftedLine({ at: NOW, flagged: 2, read: 40, couldNotTell: 3, showsLeft: 5, notKnown: 0 });
  assert.deepEqual(l, { machine: 'Seasons that may be shifted', state: '2 (of 40 read)', detail: 'could not tell: 3; not read: 5 shows; counted by the report at 2026-11-28T12:00Z (the section "Seasons whose files may sit in the wrong episodes")', broken: [] });
});

// Nov 29: the report said "Plex shows: shifted, as the shows engine" of a season whose sheet held every file back
// because Plex already showed each one under its own title. Plex's title of one story was spelled otherwise than the
// file's ("The Wishing Ponies" against "Wishing Ponies"): the report's matcher missed it and fell to "shifted". One shared
// comparison (engines/numbering.ts `plexLook`) now answers both.
test('a season Plex shows rightly under titles spelled a little otherwise is "right" in the report, as on the sheet', async () => {
  const eps = [ep(6, 1, 1, 'Lone Rider (1)', 61), ep(6, 1, 2, 'Lone Rider (2)', 62), ep(6, 1, 3, 'Paper Kite', 63), ep(6, 1, 4, 'Wishing Ponies')];
  const files = [
    file(6, 61, 1, 601, 'Plain Valley/Season 01/Plain Valley - S01E01 - Lone Rider (1).mkv', 'Plain.Valley.S01E01.Lone.Rider.Parts.1.and.2.480p.WEB-DL-GRP'),
    file(6, 62, 1, 602, 'Plain Valley/Season 01/Plain Valley - S01E02 - Lone Rider (2).mkv', 'Plain.Valley.S01E02.Paper.Kite.480p.WEB-DL-GRP'),
    file(6, 63, 1, 603, 'Plain Valley/Season 01/Plain Valley - S01E03 - Paper Kite.mkv', 'Plain.Valley.S01E03.Wishing.Ponies.480p.WEB-DL-GRP'),
  ];
  const get = (async (p: string) => {
    if (p === '/series') return [{ id: 6, title: 'Plain Valley', sortTitle: 'plain valley', year: 1993, tvdbId: 1006, statistics: { episodeFileCount: 3 } }];
    if (p.startsWith('/episode?')) return eps;
    if (p.startsWith('/episodefile?')) return files;
    if (p.startsWith('/history/series?')) return [];
    throw new Error(p);
  }) as Get;
  const tmdb: PlexAsk = async () => [
    { season: 1, index: 1, title: 'Lone Rider', sizes: [601] },
    { season: 1, index: 2, title: 'Paper Kite', sizes: [602] },
    { season: 1, index: 3, title: 'The Wishing Ponies', sizes: [603] },
  ];
  const r = await shiftedSeasonsSection(get, tmdb, { now: () => NOW });
  assert.match(r.text, /Plain Valley \(1993\) S01: .* — Plex shows them right; leave as is/, r.text);
  // The sheet's check (placebytitle.ts `plexNumbering`) says the same of the same files: the season is held back.
  const { plexNumbering } = await import('../src/engines/placebytitle.ts');
  const held = await plexNumbering({ get: async () => ({ tvdbId: 1006, title: 'Plain Valley', year: 1993 }) } as never, 6, [
    { state: 'send', to: [{ id: 6103, season: 1, number: 3, title: 'Paper Kite' }], size: 602, name: 'Plain.Valley.S01E02.Paper.Kite.480p.WEB-DL-GRP' },
    { state: 'send', to: [{ id: 6104, season: 1, number: 4, title: 'Wishing Ponies' }], size: 603, name: 'Plain.Valley.S01E03.Wishing.Ponies.480p.WEB-DL-GRP' },
  ], tmdb);
  assert.deepEqual(held.held, [1]);
});

test("the show's page names no season Plex already shows rightly while it counts like the shows engine; in another order it still names it", async () => {
  const { shiftedOfShow } = await import('../src/engines/shiftedseasons.ts');
  const base = engine().get;
  const get = (async (p: string, ms?: number) => (p === '/series/3' ? SERIES[2] : base(p, ms))) as Get;
  const P = (index: number, title: string, sizes: number[]): PlexEpisode => ({ season: 2, index, title, sizes });
  const sameOrder: PlexAsk = async () => Object.assign([P(1, 'Red Sky (1)', [301]), P(2, 'Red Sky (2)', []), P(3, 'North Wind', [302]), P(4, 'Dry Dock', [303])], { ordering: 'aired' });
  assert.deepEqual(await shiftedOfShow(get, 3, 1000, null, sameOrder), []);
  assert.deepEqual((await shiftedOfShow(get, 3, 1000, null, plex))!.map((s) => s.season), [2]);
  // Plex silent: named as before.
  assert.deepEqual((await shiftedOfShow(get, 3, 1000, null, async () => null))!.map((s) => s.season), [2]);
});
