import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeStore } from './fakestore.ts';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-placebytitle-'));
const { checkPlaced, matchByTitle, placeConfirm, placeProposal, PLACED_KEY, PLACE_WAIT_MS } = await import('../src/engines/placebytitle.ts');
const { MANUAL_KEY } = await import('../src/engines/manualimport.ts');
const { blockedButImported } = await import('../src/engines/queuemsg.ts');

// "Put each file in its own episode" (Nov 28). A season pack that counts each two-part story as one numbers every later
// file one lower than the library's list. The shows engine put its files into the wrong episodes and refused the one
// that fell on a joined file. Each file is matched by the TITLE in its name; the stand-in engine below holds the
// library as the reports showed it. Titles are made up.

const H = 'e5'.repeat(20);
const DIR = '/data/.downloads/Made.Up.Show.S07.1080p.WEB-DL-GRP';
const EPS = [
  { id: 708, seasonNumber: 7, episodeNumber: 8, title: 'Lantern Night' },
  { id: 709, seasonNumber: 7, episodeNumber: 9, title: 'Salt and Iron (1)' },
  { id: 710, seasonNumber: 7, episodeNumber: 10, title: 'Salt and Iron (2)' },
  { id: 711, seasonNumber: 7, episodeNumber: 11, title: 'Broken Glass' },
  { id: 712, seasonNumber: 7, episodeNumber: 12, title: 'Bloodline' },
  { id: 713, seasonNumber: 7, episodeNumber: 13, title: 'Last Light (1)' },
  { id: 714, seasonNumber: 7, episodeNumber: 14, title: 'Last Light (2)' },
];
// The pack's files, numbered its way; each size tells the file (the library's files of the pack are links to them).
const PACK: [string, number][] = [
  ['Made.Up.Show.S07E08.Lantern.Night.1080p.WEB-DL-GRP.mkv', 108],
  ['Made.Up.Show.S07E09.Salt.and.Iron.Parts.1.and.2.1080p.WEB-DL-GRP.mkv', 109],
  ['Made.Up.Show.S07E10.Broken.Glass.1080p.WEB-DL-GRP.mkv', 110],
  ['Made.Up.Show.S07E11.Bloodline.1080p.WEB-DL-GRP.mkv', 111],
  ['Made.Up.Show.S07E12.Last.Light.Parts.1.and.2.1080p.WEB-DL-GRP.mkv', 112],
  ['Made.Up.Show.S07E13.Behind.the.Scenes.1080p.WEB-DL-GRP.mkv', 113],
];
// The library now: E08 is the pack's own (a link); E09-E10 and E13-E14 are joined files of an earlier, right release;
// E11 holds the pack's "E11" (Bloodline), E12 the pack's "E12" (Last Light).
const LIB = [
  { id: 1, size: 108, sceneName: 'Made.Up.Show.S07E08.Lantern.Night.1080p.WEB-DL-GRP' },
  { id: 2, size: 902, sceneName: 'Made.Up.Show.S07E09E10.Salt.and.Iron.1080p.WEB-OTHER' },
  { id: 3, size: 111, sceneName: 'Made.Up.Show.S07E11.Bloodline.1080p.WEB-DL-GRP' },
  { id: 4, size: 112, sceneName: 'Made.Up.Show.S07E12.Last.Light.Parts.1.and.2.1080p.WEB-DL-GRP' },
  { id: 5, size: 905, sceneName: 'Made.Up.Show.S07E13E14.Last.Light.1080p.WEB-OTHER' },
];
const FILE_OF: Record<number, number> = { 708: 1, 709: 2, 710: 2, 711: 3, 712: 4, 713: 5, 714: 5 };
const JOINED = 'Episode file on disk contains more episodes than this file contains';

function engine(o: { pack?: [string, number][]; lib?: typeof LIB; fileOf?: Record<number, number>; episodeFiles?: 'fail'; history?: unknown[] | 'fail'; onPost?: () => void } = {}) {
  const posts: { name: string; importMode: string; files: { path: string; episodeIds: number[]; downloadId: string }[] }[] = [];
  const fileOf = o.fileOf ?? FILE_OF;
  const lib = o.lib ?? LIB;
  return {
    posts,
    get: async (p: string) => {
      if (p.startsWith('/queue')) return { records: EPS.map((e) => ({ id: 900 + e.episodeNumber, downloadId: H.toUpperCase(), seriesId: 3, episodeId: e.id, trackedDownloadState: 'importBlocked', outputPath: DIR })) };
      if (p.startsWith('/manualimport')) return (o.pack ?? PACK).map(([n, size]) => ({ path: `${DIR}/${n}`, relativePath: n, size, episodes: [], quality: { quality: { id: 3 } }, languages: [], releaseGroup: 'GRP', rejections: n.includes('E10.') ? [{ reason: JOINED }] : [{ reason: 'Episode file already imported at 11/26/2026 22:43:10' }] }));
      if (p === '/episode?seriesId=3') return EPS.map((e) => ({ ...e, hasFile: !!fileOf[e.id], episodeFileId: fileOf[e.id] }));
      if (p === '/episodefile?seriesId=3') return o.episodeFiles === 'fail' ? Promise.reject(new Error('timeout')) : lib;
      if (p === '/series/3') return { title: 'Made Up Show', tvdbId: 7001, year: 2019 };
      if (p.startsWith('/history/series?seriesId=3')) return o.history === 'fail' ? Promise.reject(new Error('timeout')) : (o.history ?? []);
      throw new Error(`unexpected ${p}`);
    },
    post: async (_p: string, body: never) => {
      o.onPost?.();
      posts.push(body);
      return { id: 41 };
    },
  };
}
const memory = () => new FakeStore();
const short = (f: { name: string }) => f.name.replace('Made.Up.Show.', '').replace('.1080p.WEB-DL-GRP.mkv', '');

test('each file goes to the episode its title names: the misnumbered ones are sent, each saying what it replaces; the rest stay', async () => {
  const a = await placeProposal(engine() as never, H);
  assert.ok(a.ok);
  const by = Object.fromEntries(a.proposal.files.map((f) => [short(f), f]));
  assert.deepEqual(Object.fromEntries(Object.entries(by).map(([k, f]) => [k, [f.state, f.to.map((e) => e.number)]])), {
    'S07E08.Lantern.Night': ['inPlace', [8]],
    'S07E09.Salt.and.Iron.Parts.1.and.2': ['inPlace', [9, 10]],
    'S07E10.Broken.Glass': ['send', [11]],
    'S07E11.Bloodline': ['send', [12]],
    'S07E12.Last.Light.Parts.1.and.2': ['inPlace', [13, 14]],
    'S07E13.Behind.the.Scenes': ['unsure', []],
  });
  // What each replaces: the library's E11 holds the next episode, its E12 the two parts after that.
  assert.deepEqual(by['S07E10.Broken.Glass'].replaces, [{ episode: { id: 711, season: 7, number: 11, title: 'Broken Glass' }, holds: [{ season: 7, number: 12, title: 'Bloodline' }] }]);
  assert.deepEqual(by['S07E11.Bloodline'].replaces[0].holds?.map((h) => h.number), [13, 14]);
  // The engine's own words, file by file.
  assert.equal(by['S07E10.Broken.Glass'].engineSays, JOINED);
});

test('the OK sends one manual import, as Copy, with each file\'s episode by its title; the intent is saved before it is sent', async () => {
  const store = memory();
  let savedFirst = false;
  const e = engine({ onPost: () => (savedFirst = !!store.get<unknown[]>(PLACED_KEY)?.length && !!store.get<unknown[]>(MANUAL_KEY)?.length) });
  const p = await placeProposal(e as never, H);
  assert.ok(p.ok);
  const paths = p.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
  const a = await placeConfirm(e as never, store, H, paths, () => {});
  assert.deepEqual(a, { ok: true, files: 2 });
  assert.ok(savedFirst, 'sent before the intent was saved');
  assert.equal(e.posts.length, 1);
  assert.equal(e.posts[0].name, 'ManualImport');
  assert.equal(e.posts[0].importMode, 'Copy', 'never Move: the pack goes on seeding');
  assert.deepEqual(e.posts[0].files.map((f) => [short({ name: path.basename(f.path) }), f.episodeIds, f.downloadId]), [['S07E11.Bloodline', [712], H.toUpperCase()], ['S07E10.Broken.Glass', [711], H.toUpperCase()]]);
  // A second tap within its time sends nothing more.
  assert.deepEqual(await placeConfirm(e as never, store, H, paths, () => {}), { ok: true, files: 2, already: true });
  assert.equal(e.posts.length, 1);
});

test('a file is never sent when what it would replace cannot be told, or holds an episode nothing brings back', async () => {
  // The pack lacks its "E12": the library's E12 holds a file no pack file is, with no scene name to tell it.
  const lib = LIB.map((f) => (f.id === 4 ? { ...f, size: 412, sceneName: null } : f));
  const a = await placeProposal(engine({ lib: lib as never }) as never, H);
  assert.ok(a.ok);
  const by = Object.fromEntries(a.proposal.files.map((f) => [short(f), f.state]));
  assert.equal(by['S07E11.Bloodline'], 'kept', 'would replace a file whose content is not known');
  assert.equal(by['S07E10.Broken.Glass'], 'kept', 'would replace the only copy of Bloodline, which is no longer brought back');
});

test('a plan that changed since the sheet, or an engine that did not answer, sends nothing', async () => {
  const e = engine();
  assert.deepEqual(await placeConfirm(e as never, memory(), H, [`${DIR}/${PACK[2][0]}`], () => {}), { ok: false, why: 'changed' });
  const silent = engine({ episodeFiles: 'fail' });
  assert.deepEqual(await placeConfirm(silent as never, memory(), H, [`${DIR}/${PACK[2][0]}`, `${DIR}/${PACK[3][0]}`], () => {}), { ok: false, why: 'unknown' });
  assert.equal(e.posts.length + silent.posts.length, 0);
});

test('a name\'s title, matched: one title, the parts of a two-part story, the numbers of a joined file; none or two is unsure', () => {
  const nums = (n: string) => {
    const m = matchByTitle(n, EPS);
    return m.sure ? m.episodes.map((e) => e.episodeNumber) : 'unsure';
  };
  assert.deepEqual(nums('Made.Up.Show.S07E10.Broken.Glass.1080p.mkv'), [11]);
  assert.deepEqual(nums('Made.Up.Show.S07E12.Last.Light.Part.2.1080p.mkv'), [14]);
  assert.deepEqual(nums('Made.Up.Show.S07E09E10.Salt.and.Iron.1080p'), [9, 10]);
  assert.equal(nums('Made.Up.Show.S07E12.Last.Light.1080p.mkv'), 'unsure', 'which part is not said');
  assert.equal(nums('Made.Up.Show.S07E13.1080p.mkv'), 'unsure', 'no title in the name');
  assert.equal(nums('Made.Up.Show.S07E11.Bloodline.and.Broken.Glass.mkv'), 'unsure', 'two titles');
  assert.equal(nums('Made.Up.Show.S06E11.Bloodline.mkv'), 'unsure', 'another season');
});

test('what came in is checked by the library\'s files; seen in full, the pack is let go like one the library holds; short of it after the wait, named', async () => {
  const store = memory();
  const e0 = engine();
  const p = await placeProposal(e0 as never, H);
  assert.ok(p.ok);
  await placeConfirm(e0 as never, store, H, p.proposal.files.filter((f) => f.state === 'send').map((f) => f.path), () => {});
  // Not yet imported: nothing decided before the wait is over.
  assert.equal(await checkPlaced(e0 as never, store, H), null);
  // Imported: E11 and E12 are now the pack's files (links: the same sizes).
  const after = engine({ lib: [...LIB, { id: 6, size: 110, sceneName: null }, { id: 7, size: 111, sceneName: null }] as never, fileOf: { ...FILE_OF, 711: 6, 712: 7 } });
  assert.equal(await checkPlaced(after as never, store, H), 'ok');
  // Not complete (one file was unsure): not let go. Complete: let go.
  const recs = EPS.map((ep) => ({ id: ep.id, downloadId: H.toUpperCase(), seriesId: 3, episodeId: ep.id, trackedDownloadState: 'importBlocked', statusMessages: [{ title: PACK[2][0], messages: [JOINED] }] }));
  const ok = (h: string) => store.get<{ hash: string; checked?: string; complete: boolean }[]>(PLACED_KEY)!.some((r) => r.hash === h && r.checked === 'ok' && r.complete);
  assert.deepEqual(blockedButImported(recs, () => EPS, ok), []);
  store.set(PLACED_KEY, store.get<{ complete: boolean }[]>(PLACED_KEY)!.map((r) => ({ ...r, complete: true })));
  assert.deepEqual(blockedButImported(recs, () => EPS, ok).map((g) => g.downloadId), [H]);
  // Another one that never came in: partial after the wait, with the episodes named.
  const s2 = memory();
  await placeConfirm(e0 as never, s2, H, p.proposal.files.filter((f) => f.state === 'send').map((f) => f.path), () => {});
  // The tries left are used first (each sends the file again by itself); then it is said.
  let at = Date.now() + PLACE_WAIT_MS + 1;
  for (let i = 0; i < 2; i++) assert.equal(await checkPlaced(e0 as never, s2, H, (at += PLACE_WAIT_MS)), null);
  assert.equal(await checkPlaced(e0 as never, s2, H, at + PLACE_WAIT_MS), 'partial');
  assert.deepEqual(s2.get<{ missing: { number: number }[] }[]>(PLACED_KEY)![0].missing.map((x) => x.number), [11, 12]);
});

test('the routes: a bad request is refused, a changed plan answers 409, an OK answers at once', async () => {
  const Fastify = (await import('fastify')).default;
  const { manualImportRoutes } = await import('../src/routes/manualimport.ts');
  const e = engine();
  const app = Fastify();
  await manualImportRoutes(app as never, { stack: { engines: () => ({ sonarr: e, radarr: e }) } as never, state: memory() });
  assert.equal((await app.inject({ method: 'GET', url: '/api/import/place?hash=nothex' })).statusCode, 400);
  const look = await app.inject({ method: 'GET', url: `/api/import/place?hash=${H}` });
  assert.equal(look.json().proposal.files.filter((f: { state: string }) => f.state === 'send').length, 2);
  assert.equal((await app.inject({ method: 'POST', url: '/api/import/place', payload: { hash: H, paths: [`${DIR}/${PACK[2][0]}`] } })).statusCode, 409);
  const ok = await app.inject({ method: 'POST', url: '/api/import/place', payload: { hash: H, paths: [`${DIR}/${PACK[2][0]}`, `${DIR}/${PACK[3][0]}`] } });
  assert.deepEqual(ok.json(), { ok: true, files: 2 });
  await app.close();
});

test('State now has a line for the packs put in their own episodes, and marks a check that never ended', async () => {
  const { placedStateLine } = await import('../src/engines/placebytitle.ts');
  const now = Date.now();
  const get = (recs: unknown[]) => <T>() => recs as T;
  assert.deepEqual(placedStateLine(get([]), now).broken, []);
  const line = placedStateLine(get([{ hash: H, at: now - 2 * 3_600_000, files: [], complete: true }, { hash: 'x', at: now - 60_000, files: [], complete: true, checked: 'ok' }]), now);
  assert.equal(line.state, '30 d: 2 pack(s) · 1 came in · 0 not all · 1 being checked');
  assert.deepEqual(line.broken, ['1 placement(s) sent more than an hour ago and never checked']);
});

// Nov 28, on the owner's Mac (0.9.328): every file was held back. The library's joined files (E09-E10, E13-E14 here) came
// from a release whose file names carry no quality and no group ("Show.s07e09&e10.Title"): the engine keeps no scene name
// for such a file (Sonarr's SceneChecker), so what they hold "could not be told". The joined two-part file at the end was
// then "kept", the file that replaces the slot holding its pack copy "would lose" it, and so on down the whole chain.
// Their own import records still name them: the file each one was imported from (`droppedPath`, by `fileId`).
const REAL_LIB = LIB.map((f) => (f.id === 2 || f.id === 5 ? { ...f, sceneName: null } : f));
const IMPORTS = [
  { eventType: 'downloadFolderImported', episodeId: 709, sourceTitle: 'Made.Up.Show.s07e09&e10.Salt.and.Iron', data: { fileId: '2', droppedPath: '/data/.downloads/Made.Up.Show.S07/Made.Up.Show.s07e09&e10.Salt.and.Iron.mkv' } },
  { eventType: 'downloadFolderImported', episodeId: 713, sourceTitle: 'Made.Up.Show.s07e13&e14.Last.Light', data: { fileId: '5', droppedPath: '/data/.downloads/Made.Up.Show.S07/Made.Up.Show.s07e13&e14.Last.Light.mkv' } },
];

test('a library file with no scene name is told by the file it was imported from: the whole chain is sent together, nothing held back', async () => {
  const a = await placeProposal(engine({ lib: REAL_LIB as never, history: IMPORTS }) as never, H);
  assert.ok(a.ok);
  const by = Object.fromEntries(a.proposal.files.map((f) => [short(f), f.state]));
  assert.deepEqual(by, {
    'S07E08.Lantern.Night': 'inPlace',
    'S07E09.Salt.and.Iron.Parts.1.and.2': 'inPlace',
    'S07E10.Broken.Glass': 'send',
    'S07E11.Bloodline': 'send',
    'S07E12.Last.Light.Parts.1.and.2': 'inPlace',
    'S07E13.Behind.the.Scenes': 'unsure',
  });
});

test('with no scene name and no import record the content stays unknown: held back, and the reason is said for the report', async () => {
  const logs: string[] = [];
  for (const history of [[], 'fail'] as const) {
    const a = await placeProposal(engine({ lib: REAL_LIB as never, history: history as never }) as never, H, (m) => logs.push(m));
    assert.ok(a.ok);
    assert.equal(a.proposal.files.find((f) => short(f) === 'S07E09.Salt.and.Iron.Parts.1.and.2')!.state, 'kept');
  }
  // Each file's state and why, one line per file, in Core's log (and so in the report).
  assert.ok(logs.some((l) => /S07E09\.Salt\.and\.Iron.*kept.*S07E09.*no scene name and no import record/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /S07E11\.Bloodline.*kept.*would lose S07E13/.test(l)) || logs.some((l) => /S07E11\.Bloodline.*kept/.test(l)), logs.join('\n'));
});

// Nov 28: a season numbered by the shows engine with a two-part story as two episodes, while the pack and Plex count it
// as one. Plex already shows each file as the episode its title names; moving the files to the engine's numbers would
// put Plex out of step. Plex's own numbering of the season is asked first: each file is found there by its size (the
// library's files are links to the pack's), under the episode whose title the file's name carries.
type PlexEp = { season: number; index: number; title: string; sizes: number[] };
const PLEX_RIGHT: PlexEp[] = [
  { season: 7, index: 8, title: 'Lantern Night', sizes: [108] },
  { season: 7, index: 9, title: 'Salt and Iron', sizes: [902] },
  { season: 7, index: 10, title: 'Broken Glass', sizes: [110] },
  { season: 7, index: 11, title: 'Bloodline', sizes: [111] },
  { season: 7, index: 12, title: 'Last Light', sizes: [112] },
];

test('Plex already shows each file of the season as its own episode: the whole season is held back, and nothing is sent', async () => {
  const asked: unknown[] = [];
  const plex = async (show: unknown) => (asked.push(show), PLEX_RIGHT);
  const logs: string[] = [];
  const a = await placeProposal(engine() as never, H, (m) => logs.push(m), plex);
  assert.ok(a.ok);
  assert.deepEqual(a.proposal.plexHeld, [7]);
  assert.equal(a.proposal.plexUnknown, undefined);
  const held = a.proposal.files.filter((f) => f.plexRight);
  assert.deepEqual(held.map(short), ['S07E10.Broken.Glass', 'S07E11.Bloodline']);
  assert.ok(held.every((f) => f.state === 'kept'));
  assert.equal(a.proposal.files.filter((f) => f.state === 'send').length, 0);
  assert.deepEqual(asked, [{ tvdbId: 7001, title: 'Made Up Show', year: 2019 }]);
  assert.ok(logs.some((l) => /Plex already shows/.test(l)), logs.join('\n'));
  // The OK of the sheet before (two files) is now a changed plan: nothing is sent.
  const e = engine();
  assert.deepEqual(await placeConfirm(e as never, memory(), H, [`${DIR}/${PACK[2][0]}`, `${DIR}/${PACK[3][0]}`], () => {}, plex), { ok: false, why: 'changed' });
  assert.equal(e.posts.length, 0);
});

test('Plex shows a file under another episode\'s title: the season is not held back, and the plan is as without Plex', async () => {
  const plex = async () => PLEX_RIGHT.map((p) => (p.index === 11 ? { ...p, title: 'Broken Glass' } : p.index === 10 ? { ...p, title: 'Lantern Night' } : p));
  const a = await placeProposal(engine() as never, H, () => {}, plex);
  assert.ok(a.ok);
  assert.deepEqual(a.proposal.plexHeld, []);
  assert.deepEqual(a.proposal.files.filter((f) => f.state === 'send').map(short), ['S07E10.Broken.Glass', 'S07E11.Bloodline']);
  // A file Plex does not have at all proves nothing either.
  const a2 = await placeProposal(engine() as never, H, () => {}, async () => PLEX_RIGHT.filter((p) => p.index !== 10));
  assert.ok(a2.ok);
  assert.equal(a2.proposal.files.filter((f) => f.state === 'send').length, 2);
});

test('Plex that cannot be asked is said so, and the plan stays as it was', async () => {
  for (const plex of [async () => null, async () => Promise.reject(new Error('timeout')), undefined]) {
    const a = await placeProposal(engine() as never, H, () => {}, plex as never);
    assert.ok(a.ok);
    assert.equal(a.proposal.plexUnknown, true);
    assert.deepEqual(a.proposal.plexHeld, []);
    assert.equal(a.proposal.files.filter((f) => f.state === 'send').length, 2);
  }
});

test("a release's tags and its group are never read as an episode's title (KiNGS, FLUX, PROPER, REPACK)", async () => {
  const eps = [
    { id: 1, seasonNumber: 1, episodeNumber: 3, title: 'Iron Gate' },
    { id: 2, seasonNumber: 1, episodeNumber: 4, title: 'Kings' },
    { id: 3, seasonNumber: 1, episodeNumber: 5, title: 'Flux' },
    { id: 4, seasonNumber: 1, episodeNumber: 6, title: 'Proper' },
  ];
  const ids = (n: string) => matchByTitle(n, eps).episodes.map((e) => e.id);
  assert.deepEqual(ids('Made.Up.Show.S01E03.Iron.Gate.1080p.WEB-DL.DDP2.0.x264-KiNGS.mkv'), [1]);
  assert.deepEqual(ids('Made.Up.Show.S01E03.Iron.Gate-FLUX'), [1]);
  // Sound and streaming tags before the resolution, and a group that is also a title.
  assert.deepEqual(ids('Made.Up.Show.S01E03.Iron.Gate.NF.WEB-DL.DDP5.1-Kings'), [1]);
  assert.deepEqual(ids('Made.Up.Show.S01E03.Iron.Gate.AMZN.DD+2.0.Flux'), [1]);
  assert.deepEqual(ids('Made.Up.Show.S01E03.Iron.Gate.ATVP.AAC2.0.H.264-FLUX'), [1]);
  assert.deepEqual(ids('Made.Up.Show.S01E03.Iron.Gate.PROPER.REPACK.720p.HDTV.x264-GRP'), [1]);
  assert.deepEqual(ids('Made Up Show (1993) - S01E04 - Kings [WEBDL-1080p].mkv'), [2]);
  // A title that IS one of those words still matches when it comes before the tags.
  assert.deepEqual(ids('Made.Up.Show.S01E05.Flux.1080p.WEB-DL-GRP'), [3]);
  assert.deepEqual(ids('Made.Up.Show.S01E06.Proper.1080p.WEB-DL-GRP'), []); // "Proper" is a tag word: not sure, never sent
});

test("a pack's placement waits while the same show's season is being put in place from its library files", async () => {
  const e = engine();
  const store = memory();
  store.set('library.seasonPlace', [{ seriesId: 3, season: 7, phase: 'sending' }]);
  const a = await placeProposal(e as never, H);
  assert.ok(a.ok);
  const paths = a.proposal.files.filter((f) => f.state === 'send').map((f) => f.path);
  assert.deepEqual(await placeConfirm(e as never, store, H, paths, () => {}), { ok: false, why: 'busy' });
  assert.equal(e.posts.length, 0);
});
