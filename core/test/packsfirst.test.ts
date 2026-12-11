// "When I ask to download a series, look for packs first" (the owner, Dec 4). He tapped "Download all missing" on an old
// sitcom with eleven seasons and about 250 episodes missing: the shows engine grabbed about a hundred single-episode
// torrents, many with no seeds, and the season-pack swap (every 3 h, only for STUCK seasons) came far too late. Now a
// show's or a large part of a show's download goes: a whole-show pack from the public sites (only the missing episodes'
// files), else each mostly-missing season's pack right away, else the episodes as before. Names are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-packsfirst-'));
const { startBringSearch, bringSearchTick, bringSearchReport, BRING_SEARCH_KEY } = await import('../src/engines/bringfrom.ts');
const { chooseFreePacks, chooseShowPack, packsFirstLine, showPackPays, takeThatFits } = await import('../src/engines/packsfirst.ts');
const { libraryRoutes } = await import('../src/routes/library.ts');

const SHOW = 'Velvet Lantern Inn';
type Ep = { id: number; seriesId: number; seasonNumber: number; episodeNumber: number; title: string; hasFile: boolean; episodeFileId: number; monitored: boolean; airDateUtc: string };
type Pack = { guid: string; indexerId: number; indexer: string; title: string; size: number; seeders: number | null; seasons: { from: number; to: number } | 'all'; sd: boolean; magnetUrl?: string };
type Rel = { guid: string; indexerId: number; indexer?: string; title: string; seeders?: number; size?: number; fullSeason?: boolean; protocol?: string; approved?: boolean; rejected?: boolean; rejections?: string[]; quality?: { quality?: { resolution?: number } } };
type Job = { phase: string; brought: number[]; searched?: number[] | null; unfollowed?: number[]; showPack?: { state: string; why?: string; title?: string; eps?: number[] }; pack?: string; ownerAsked?: { season: number | null } };

const pack = (title: string, seeders: number | null, seasons: Pack['seasons'] = 'all', o: Partial<Pack> = {}): Pack => ({ guid: `g-${title}`, indexerId: 3, indexer: 'PublicSite', title, size: 50e9, seeders, seasons, sd: /dvdrip|xvid/i.test(title), magnetUrl: `magnet:?xt=urn:btih:${'ab'.repeat(20)}`, ...o });
const seasonPack = (season: number, seeders: number, o: Partial<Rel> = {}): Rel => ({ guid: `s${season}-${seeders}`, indexerId: 4, indexer: 'PublicSite', title: `Velvet.Lantern.Inn.S${String(season).padStart(2, '0')}.1080p.WEB-DL.x264-GRP`, seeders, size: 9e9, fullSeason: true, protocol: 'torrent', approved: true, quality: { quality: { resolution: 1080 } }, ...o });

/**
 * A show of `seasons` seasons of ten episodes each, aired long ago. `has(s, e)`: the episode's file is in the library
 * (1080p unless `libRes`). The public sites answer `packs` (or are silent); the shows engine's season search `releases`.
 */
type Hit = { id: number; name: string; size: number; seeders: number; leechers: number; free: boolean };

test('following a show whole from the search page adds it without the engine\'s own search and starts the packs-first job', async () => {
  const posted: { addOptions?: { searchForMissingEpisodes?: boolean } }[] = [];
  const engine = {
    get: async (p: string) => (p === '/series' ? [] : p.startsWith('/series/lookup') ? [{ title: SHOW, tvdbId: 77 }] : p === '/qualityprofile' ? [{ id: 1, name: 'CineHarbor' }] : p === '/rootfolder' ? [{ path: '/data/TV' }] : p === '/tag' ? [] : []),
    post: async (_p: string, body: never) => (posted.push(body), { ...(body as object), id: 7 }),
    put: async () => ({}),
  };
  const started: [number, number | null, unknown][] = [];
  const app = Fastify();
  const state = new Map<string, unknown>();
  await libraryRoutes(app as never, { stack: { engines: () => ({ sonarr: engine, radarr: engine }) } as never, discovery: {} as never, db: {} as never, priority: { request() {} } as never, settings: { get: () => ({}) } as never, state: { get: (k: string) => state.get(k) ?? null, set: (k: string, v: unknown) => void state.set(k, v) } as never, bringSearch: (seriesId: number, season: number | null, o?: unknown) => (started.push([seriesId, season, o]), { started: true }) });
  const r = await app.inject({ method: 'POST', url: '/api/library/tv', payload: { tvdbId: 77, monitor: 'all' } });
  await app.close();
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(posted[0].addOptions?.searchForMissingEpisodes, false);
  assert.deepEqual(started, [[7, null, { fresh: true }]]);
});

test('the whole-show pack choice: well seeded, about this show, two missing seasons at least, within the profile, not SD while HD is wanted, not AV1 when a TV cannot play it', () => {
  const o = { show: SHOW, seasons: [1, 2, 3], allowed: [720, 1080], sdOk: false, notAv1: true };
  const c = chooseShowPack(
    [
      pack('Velvet.Lantern.Inn.S01-S03.1080p.WEB-DL.AV1-AAA', 90, { from: 1, to: 3 }),
      pack('Velvet.Lantern.Inn.S01-S03.2160p.WEB-DL.x265-BBB', 80, { from: 1, to: 3 }),
      pack('Velvet.Lantern.Inn.S01-S03.WEB-DL.x264-NORES', 70, { from: 1, to: 3 }),
      pack('Velvet.Lantern.Inn.S03-S05.1080p.WEB-DL.x264-CCC', 60, { from: 3, to: 5 }),
      pack('Velvet.Lantern.Inn.S01-S03.DVDRip.XviD-DDD', 50, { from: 1, to: 3 }),
      pack('Velvet.Lantern.Inn.S01-S03.720p.WEB-DL.x264-EEE', 4, { from: 1, to: 3 }),
      pack('Velvet.Lantern.Inn.S01-S03.720p.WEB-DL.x264-FFF', 9, { from: 1, to: 3 }),
    ],
    o,
  );
  assert.equal(c.pack?.title, 'Velvet.Lantern.Inn.S01-S03.720p.WEB-DL.x264-FFF');
  assert.deepEqual(c.refused, { av1: 1, quality: 2, seasons: 1, sd: 1, seeds: 1 });
  // Only standard definition exists for the show (its library files are SD): the DVD pack is fine then.
  assert.equal(chooseShowPack([pack('Velvet.Lantern.Inn.S01-S03.DVDRip.XviD-DDD', 50, { from: 1, to: 3 })], { ...o, sdOk: true }).pack?.title, 'Velvet.Lantern.Inn.S01-S03.DVDRip.XviD-DDD');
});

test('when a whole-show pack pays: two seasons at least, each with more than half of it missing', () => {
  const eps = (missing: Record<number, number>) => Object.entries(missing).flatMap(([s, n]) => Array.from({ length: 10 }, (_, i) => ({ id: Number(s) * 100 + i + 1, seasonNumber: Number(s), episodeNumber: i + 1, hasFile: i >= n, airDateUtc: '2001-01-01T00:00:00Z' })));
  assert.deepEqual(showPackPays(eps({ 1: 10, 2: 6, 3: 1 }), new Set(), Date.now()), [1, 2]);
  // Season 2 has half of it missing, not more: one season only, so no whole-show pack.
  assert.deepEqual(showPackPays(eps({ 1: 10, 2: 5, 3: 1 }), new Set(), Date.now()), []);
});

test('State now names the last decision and marks a pack search stuck', () => {
  const now = Date.now();
  const at = now - 3_600_000;
  const m = new Map<string, unknown>([[BRING_SEARCH_KEY, [{ seriesId: 7, season: null, at, phase: 'packs', phaseAt: at, brought: [], showPack: { at, state: 'looking', tries: 1 } }]]]);
  const l = packsFirstLine(<T,>(k: string) => (m.get(k) as T) ?? null, now);
  assert.match(l.state, /show 7: whole show: looking/);
  assert.equal(l.broken.length, 1);
});

// 7 Dec 2026, the owner: "if there are whole-series or whole-season packs on the private site that are freeleech, prioritise them".
const hit = (id: number, name: string, seeders: number, free = true, size = 40e9): Hit => ({ id, name, size, seeders, leechers: 0, free });

test('a whole-show pack of the quality the profile ranks highest is taken before one of more seasons in a lower quality', () => {
  const o = { show: SHOW, seasons: [1, 2, 3, 4], allowed: [720, 1080, 2160], sdOk: false, notAv1: false };
  const all1080 = pack('Velvet.Lantern.Inn.S01-S04.1080p.WEB-DL.x264-AAA', 90, { from: 1, to: 4 });
  const two2160 = pack('Velvet.Lantern.Inn.S01-S02.2160p.WEB-DL.x265-BBB', 20, { from: 1, to: 2 });
  assert.equal(chooseShowPack([all1080, two2160], o).pack?.title, two2160.title);
  // Too few seeds for it: the choice is as before.
  assert.equal(chooseShowPack([all1080, { ...two2160, seeders: 4 }], o).pack?.title, all1080.title);
  // The same quality: the most seasons, then the seeds, as before.
  const three1080 = pack('Velvet.Lantern.Inn.S01-S03.1080p.WEB-DL.x264-CCC', 200, { from: 1, to: 3 });
  assert.equal(chooseShowPack([three1080, all1080], o).pack?.title, all1080.title);
  // The profile's own order (`rank`, best first) decides when it is not the number of lines.
  assert.equal(chooseShowPack([all1080, two2160], { ...o, rank: [1080, 2160, 720] }).pack?.title, all1080.title);
});

test('a freeleech pack of the private site is chosen by the quality the profile ranks highest, then as before', () => {
  const hit = (id: number, name: string, seeders: number) => ({ id, name, size: 1e9, seeders, free: true });
  const covers = (name: string) => { const m = /S(\d\d)(?:-S(\d\d))?/.exec(name)!; return m[2] ? Array.from({ length: Number(m[2]) - Number(m[1]) + 1 }, (_, i) => Number(m[1]) + i) : [Number(m[1])]; };
  const o = { seasons: [1, 2, 3], whole: true, allowed: [1080, 2160], sdOk: false, notAv1: false, covers, haveAll: () => false, about: () => true, minSeeds: 3 };
  // One season: 2160p with enough seeds before 1080p with more.
  const per = chooseFreePacks([hit(1, 'Made.Up.Show.S01.1080p.WEB-DL-GRP', 40), hit(2, 'Made.Up.Show.S01.2160p.WEB-DL-GRP', 6), hit(3, 'Made.Up.Show.S02.2160p.WEB-DL-GRP', 2), hit(4, 'Made.Up.Show.S02.1080p.WEB-DL-GRP', 9)], { ...o, whole: false });
  assert.deepEqual(per.perSeason.map((x) => [x.season, x.hit.id]), [[1, 2], [2, 4]]);
  // A range of the whole show: the higher quality first, then the most seasons.
  const whole = chooseFreePacks([hit(5, 'Made.Up.Show.S01-S03.1080p.WEB-DL-GRP', 30), hit(6, 'Made.Up.Show.S01-S02.2160p.WEB-DL-GRP', 5)], o);
  assert.equal(whole.whole?.id, 6);
});

test('the resolutions a profile takes are read in its own order, best first', async () => {
  const { rankedResolutions } = await import('../src/engines/bringfrom.ts');
  const q = (resolution: number, allowed: boolean) => ({ allowed, quality: { resolution } });
  // The engine lists a profile from the lowest quality to the highest; a group's qualities count when the group is taken.
  const items = [q(480, false), q(720, true), { allowed: true, items: [q(1080, false), q(1080, false)] }, q(2160, true), { allowed: false, items: [q(2160, false)] }];
  assert.deepEqual(rankedResolutions(items), [2160, 1080, 720]);
  // A profile that puts 1080p above 2160p says so.
  assert.deepEqual(rankedResolutions([q(2160, true), q(1080, true)]), [1080, 2160]);
});
