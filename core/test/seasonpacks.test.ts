import { test } from 'node:test';
import assert from 'node:assert/strict';
import { choosePack, firstThatFits, packChoice, packChoices, seasonAired, startSeasonPacks, stuck, stuckSeasons, type QueueItem, type TorrentInfo } from '../src/engines/seasonpacks.ts';

const t = (hash: string, state: string, progress = 0, num_complete = 1, dlspeed = 0): TorrentInfo => ({ hash, state, progress, num_complete, dlspeed });
const q = (id: number, seriesId: number, season: number, hash: string, indexer = 'Public'): QueueItem => ({ id, seriesId, episode: { seasonNumber: season }, downloadId: hash, indexer });

test('a season with 4+ stuck single episodes is a candidate; one already coming as a pack is not', () => {
  const queue = [q(1, 7, 8, 'a'), q(2, 7, 8, 'b'), q(3, 7, 8, 'c'), q(4, 7, 8, 'd'), q(5, 7, 8, 'e'), q(6, 7, 9, 'p'), q(7, 7, 9, 'p'), q(8, 7, 9, 'f'), q(9, 7, 9, 'g'), q(10, 7, 9, 'h'), q(11, 7, 9, 'i')];
  const torrents = ['a', 'b', 'c', 'd', 'f', 'g', 'h', 'i', 'p'].map((h) => t(h, 'stalledDL', 0, 2)).concat([t('e', 'downloading', 0.2, 30, 900_000)]);
  const s = stuckSeasons(queue, torrents);
  assert.deepEqual(s, [{ seriesId: 7, season: 8, queueIds: [1, 2, 3, 4], bestSeeds: 2 }]);
});

test('the pack: whole season, accepted (or only "already in queue"), well seeded; best score first', () => {
  const base = { indexerId: 1, protocol: 'torrent', fullSeason: true, seeders: 40 };
  const rs = [
    { ...base, guid: 'low', title: 'S08 720p', seeders: 80, customFormatScore: 0, rejected: true, rejections: ['Quality not wanted'] },
    { ...base, guid: 'ok', title: 'S08 1080p', customFormatScore: 100, rejected: true, rejections: ['An episode in the release is already in the queue'] },
    { ...base, guid: 'best', title: 'S08 2160p', customFormatScore: 300, approved: true, seeders: 12 },
    { ...base, guid: 'few', title: 'S08 2160p few', customFormatScore: 900, approved: true, seeders: 3 },
    { ...base, guid: 'single', title: 'S08E01', fullSeason: false, approved: true, customFormatScore: 999 },
  ];
  assert.equal(choosePack(rs, 2)?.guid, 'best');
  // The stuck ones have 5 seeders: a pack needs 15+.
  assert.equal(choosePack(rs, 5)?.guid, 'ok');
  assert.equal(choosePack([rs[0], rs[4]], 1), null);
});

test('only seasons that have fully aired', () => {
  const now = Date.parse('2026-11-07T00:00:00Z');
  const eps = [
    { seasonNumber: 8, airDateUtc: '1998-01-01T00:00:00Z' },
    { seasonNumber: 8, airDateUtc: '1998-05-01T00:00:00Z' },
    { seasonNumber: 9, airDateUtc: '2026-11-06T12:00:00Z' },
    { seasonNumber: 10 },
  ];
  assert.ok(seasonAired(eps, 8, now));
  assert.ok(!seasonAired(eps, 9, now));
  assert.ok(!seasonAired(eps, 10, now));
  assert.ok(!seasonAired(eps, 11, now));
});

test('one episode from a pack: its video and subtitles only — not the sample, not other episodes', async () => {
  const { episodesIn, filesForEpisode } = await import('../src/engines/partialpack.ts');
  assert.deepEqual(episodesIn('Show.S02E14.Stigma.1080p.mkv'), { season: 2, episodes: [14] });
  assert.deepEqual(episodesIn('Show - S02E31E32 - The Wedding.mkv'), { season: 2, episodes: [31, 32] });
  assert.deepEqual(episodesIn('show.2x14.avi'), { season: 2, episodes: [14] });
  assert.equal(episodesIn('Show.1080p.mkv'), null);
  const files = [
    { index: 0, name: 'Pack/Show.S02E13.mkv' },
    { index: 1, name: 'Pack/Show.S02E14.Stigma.mkv' },
    { index: 2, name: 'Pack/Subs/Show.S02E14.Stigma.heb.srt' },
    { index: 3, name: 'Pack/Sample/Show.S02E14.sample.mkv' },
    { index: 4, name: 'Pack/Show.S02E15.mkv' },
    { index: 5, name: 'Pack/info.nfo' },
  ];
  assert.deepEqual(filesForEpisode(files, 2, 14), [1, 2]);
  assert.equal(filesForEpisode(files, 2, 20), null);
  assert.equal(filesForEpisode(files, 3, 14), null);
});

// A file's name is read as 0.9.232 reads it, also for whole-series packs (seriespacks.ts): a name read as more episodes
// than the file holds would take a stuck single episode off the queue that nobody else brings.
test('a file named S01E05-06, S01E01-4K, S01E02-3D or S01E01-2nd.Cut is about its first episode only, as 0.9.232 reads it; S01E05-E06 is about both', async () => {
  const { episodesIn, filesForEpisode } = await import('../src/engines/partialpack.ts');
  assert.deepEqual(episodesIn('Show.S01E05-06.mkv'), { season: 1, episodes: [5] });
  assert.deepEqual(episodesIn('Show.S01E01-4K.mkv'), { season: 1, episodes: [1] });
  assert.deepEqual(episodesIn('Show.S01E02-3D.mkv'), { season: 1, episodes: [2] });
  assert.deepEqual(episodesIn('Show.S01E01-2nd.Cut.mkv'), { season: 1, episodes: [1] });
  assert.deepEqual(episodesIn('Show.S01E05-720p.mkv'), { season: 1, episodes: [5] });
  assert.deepEqual(episodesIn('Show.S01E05-E06.mkv'), { season: 1, episodes: [5, 6] });
  assert.equal(filesForEpisode([{ name: 'P/Show.S01E04.mkv' }, { name: 'P/Show.S01E05-06.mkv' }], 1, 6), null);
});

test('one episode from a pack, end to end: finds the pack, selects only that episode, frees the queue once imported', async () => {
  const { addPartialJob, startPartialPacks } = await import('../src/engines/partialpack.ts');
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const prio: string[] = [];
  const deleted: string[] = [];
  let imported = false;
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        torrents: async () => [{ hash: 'H1', name: 'Star.Trek.Enterprise.S02.1080p.BluRay-GRP', added_on: Math.floor(Date.now() / 1000), progress: 0, state: 'downloading' }],
        files: async () => [{ index: 0, name: 'S02/Star.Trek.Enterprise.S02E13.mkv' }, { index: 1, name: 'S02/Star.Trek.Enterprise.S02E14.mkv' }, { index: 2, name: 'S02/Star.Trek.Enterprise.S02E15.mkv' }],
        setFilePriority: async (_h: string, ids: number[], p: number) => void prio.push(`${ids.join(',')}=${p}`),
      },
      sonarr: {
        get: async (path: string) => (path.startsWith('/episode/') ? { hasFile: imported } : { records: [{ id: 7, downloadId: 'h1' }, { id: 8, downloadId: 'h1' }, { id: 9, downloadId: 'other' }] }),
        delete: async (path: string) => void deleted.push(path.split('?')[0]),
      },
    }),
  };
  addPartialJob(state as never, { title: 'Star.Trek.Enterprise.S02.1080p.BluRay-GRP', seriesId: 1, episodeId: 214, season: 2, episode: 14, at: Date.now() });
  const logs: string[] = [];
  const stop = startPartialPacks(stack as never, state as never, (m) => logs.push(m), 20);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(prio, ['0,2=0', '1=1']);
  assert.deepEqual(deleted, []);
  imported = true;
  await new Promise((r) => setTimeout(r, 80));
  stop();
  assert.deepEqual(deleted, ['/queue/7', '/queue/8']);
  assert.deepEqual(state.get('packs.partial'), []);
  assert.match(logs.join(' | '), /just that episode.*imported/);
});

test('two episodes from the same pack: both their files; the pack leaves the queue only when both are in', async () => {
  const { addPartialJob, startPartialPacks, partialSelection, reallyWanted, packTaken } = await import('../src/engines/partialpack.ts');
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const prio: string[] = [];
  const deleted: string[] = [];
  const has = new Set<number>();
  const title = 'Show.S02.1080p-GRP';
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        torrents: async () => [{ hash: 'H1', name: title, added_on: Math.floor(Date.now() / 1000), progress: 0, state: 'downloading' }],
        files: async () => [12, 13, 14, 15].map((n, i) => ({ index: i, name: `S02/Show.S02E${n}.mkv` })),
        setFilePriority: async (_h: string, ids: number[], p: number) => void prio.push(`${ids.join(',')}=${p}`),
      },
      sonarr: {
        get: async (path: string) => (path.startsWith('/episode/') ? { hasFile: has.has(Number(path.split('/')[2])) } : { records: [{ id: 7, downloadId: 'h1' }] }),
        delete: async (path: string) => void deleted.push(path.split('?')[0]),
      },
    }),
  };
  addPartialJob(state as never, { title, seriesId: 1, episodeId: 213, season: 2, episode: 13, at: Date.now() });
  const stop = startPartialPacks(stack as never, state as never, () => {}, 20);
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(packTaken(state as never, title));
  // The second episode of the same pack: chosen again, together with the first.
  addPartialJob(state as never, { title, seriesId: 1, episodeId: 214, season: 2, episode: 14, at: Date.now() });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(prio.at(-1), '1,2=1');
  assert.equal(prio.at(-2), '0,3=0');
  // Home / show page: only those two count as downloading.
  const sel = partialSelection(state as never);
  assert.ok(reallyWanted(sel, { downloadId: 'H1', episodeId: 213 }) && reallyWanted(sel, { downloadId: 'h1', episodeId: 214 }));
  assert.ok(!reallyWanted(sel, { downloadId: 'H1', episodeId: 215 }));
  assert.ok(reallyWanted(sel, { downloadId: 'OTHER', episodeId: 215 }));
  has.add(213);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(deleted, [], 'not while E14 is still coming');
  has.add(214);
  await new Promise((r) => setTimeout(r, 80));
  stop();
  assert.deepEqual(deleted, ['/queue/7']);
});

test('season pack bonus: beats better audio, not HDR; an SDR pack never reaches the HDR cutoff', async () => {
  const { SEASON_PACK_SCORE } = await import('../src/engines/provision.ts');
  const { formatScores, CUTOFF_FORMAT_SCORE } = await import('../src/engines/profiles.ts');
  const s = formatScores([]);
  assert.ok(SEASON_PACK_SCORE > s['CH: DD+'] && SEASON_PACK_SCORE > s['CH: Atmos']);
  assert.ok(SEASON_PACK_SCORE + s['CH: DD+'] > s['CH: DD+'] + s['CH: Atmos'], 'a pack with DD+ beats a single with DD+ and Atmos');
  assert.ok(SEASON_PACK_SCORE < s['CH: HDR'], 'HDR still wins over a pack without it');
  assert.ok(SEASON_PACK_SCORE + s['CH: DD+'] + s['CH: Atmos'] < CUTOFF_FORMAT_SCORE, 'an SDR pack never stops the HDR upgrade');
});

/** A Sonarr that remembers custom formats and profiles, with or without the "release type" condition. */
function fakeSonarr(releaseType: boolean) {
  const cfs: { id: number; name: string; specifications: unknown[] }[] = [];
  const profiles: { name: string; formatItems: { name: string; score: number }[] }[] = [];
  const schemaSpecs = [{ implementation: 'ReleaseTitleSpecification', fields: [{ name: 'value' }] }];
  if (releaseType) schemaSpecs.push({ implementation: 'ReleaseTypeSpecification', fields: [{ name: 'value', selectOptions: [{ value: 0, name: 'Unknown' }, { value: 1, name: 'Single Episode' }, { value: 2, name: 'Multi-Episode' }, { value: 3, name: 'Season Pack' }] } as never] });
  const items = ['HDTV-720p', 'WEBRip-720p', 'WEBDL-720p', 'Bluray-720p', 'HDTV-1080p', 'WEBRip-1080p', 'WEBDL-1080p', 'Bluray-1080p', 'HDTV-2160p', 'WEBRip-2160p', 'WEBDL-2160p', 'Bluray-2160p', 'SDTV', 'DVD'].map((name, i) => ({ quality: { id: i + 1, name }, items: [], allowed: false }));
  const c = {
    get: async (path: string) => {
      if (path === '/customformat') return cfs;
      if (path === '/customformat/schema') return schemaSpecs;
      if (path.startsWith('/customformat/')) return cfs.find((x) => x.id === Number(path.split('/')[2]));
      if (path === '/qualityprofile/schema') return { items };
      if (path === '/qualityprofile') return [];
      return path === '/rootfolder' ? [] : {};
    },
    post: async (path: string, body: { name: string; specifications: unknown[]; formatItems: { name: string; score: number }[] }) => {
      if (path === '/customformat') {
        const x = { ...body, id: cfs.length + 1 };
        cfs.push(x);
        return x;
      }
      if (path === '/qualityprofile') profiles.push(body);
      return {};
    },
    put: async (path: string, body: { id: number }) => {
      if (path.startsWith('/customformat/')) Object.assign(cfs.find((x) => x.id === body.id)!, body);
      return body;
    },
    delete: async () => ({}),
    upsertProvider: async () => ({}),
  };
  return { c, cfs, profiles };
}

test('provisioning: with "release type" Sonarr gets the season pack format scored +20; without it, nothing', async () => {
  const { provisionArr, SEASON_PACK_SCORE } = await import('../src/engines/provision.ts');
  const yes = fakeSonarr(true);
  await provisionArr(yes.c as never, 'tv', 'qbit', []);
  const pack = yes.cfs.find((x) => x.name === 'CH: Season pack');
  assert.ok(pack, 'format created');
  assert.deepEqual((pack!.specifications[0] as { fields: unknown[] }).fields, [{ name: 'value', value: 3 }]);
  assert.equal(yes.profiles[0].formatItems.find((x) => x.name === 'CH: Season pack')?.score, SEASON_PACK_SCORE);
  const no = fakeSonarr(false);
  const logs: string[] = [];
  await provisionArr(no.c as never, 'tv', 'qbit', [], undefined, (m) => logs.push(m));
  assert.ok(!no.cfs.some((x) => x.name === 'CH: Season pack'));
  assert.ok(!no.profiles[0].formatItems.some((x) => x.name === 'CH: Season pack'));
  assert.match(logs.join(' '), /cannot tell season packs apart/);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const copyState = () => {
  const mem = new Map<string, string>();
  return { get: <T>(k: string) => (mem.has(k) ? (JSON.parse(mem.get(k)!) as T) : null), set: (k: string, v: unknown) => void mem.set(k, JSON.stringify(v)) };
};

/** Four stuck singles of an old season (torrents <prefix>1…4); a well-seeded pack is found. `torrents` is read on every listing. */
function swapStack(
  torrents: () => unknown[],
  o: { trackers?: (h: string) => Promise<string[]>; indexer?: (n: number) => string | undefined; onRelease?: () => void; releases?: () => unknown[]; prefix?: string; onStatus?: () => void; onQueue?: (read: number) => Promise<void> | void } = {},
) {
  const deleted: string[] = [];
  const grabs: unknown[] = [];
  const queue = [1, 2, 3, 4].map((n) => ({ id: n, seriesId: 7, episodeId: 100 + n, episode: { seasonNumber: 2 }, downloadId: `${(o.prefix ?? 'h').toUpperCase()}${n}`, indexer: o.indexer ? o.indexer(n) : 'SomePublic' }));
  let queueReads = 0;
  const stack = {
    status: async () => (o.onStatus?.(), { phase: 'ready' }),
    engines: () => ({
      qbit: { torrents: async () => torrents(), trackers: o.trackers ?? (async () => []) },
      sonarr: {
        get: async (p: string) => {
          if (p.startsWith('/queue')) {
            await o.onQueue?.(++queueReads);
            return { records: queue };
          }
          if (p.startsWith('/episode')) return [1, 2, 3, 4].map(() => ({ seasonNumber: 2, airDateUtc: '2001-01-01' }));
          if (p.startsWith('/series')) return { title: 'Old Show' };
          if (p.startsWith('/release')) {
            o.onRelease?.();
            if (o.releases) return o.releases();
            return [{ guid: 'g', indexerId: 1, title: 'Old.Show.S02.1080p', seeders: 50, fullSeason: true, protocol: 'torrent', approved: true }];
          }
          throw new Error(p);
        },
        post: async (_p: string, b: unknown) => void grabs.push(b),
        delete: async (p: string) => void deleted.push(p),
      },
    }),
  };
  return { stack, deleted, grabs };
}

test('one episode from a pack as an upgrade: the pack stays in Sonarr\'s queue until the new file is in, not released because the old file is there', async () => {
  const { startPartialPacks } = await import('../src/engines/partialpack.ts');
  const state = copyState();
  const deleted: string[] = [];
  let fileId = 500; // the old 720p file
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        torrents: async () => [{ hash: 'p', name: 'Show.S01.1080p.BluRay', added_on: Math.floor(Date.now() / 1000), progress: 0, state: 'downloading' }],
        files: async () => [1, 2, 3].map((n) => ({ index: n - 1, name: `Show.S01.1080p.BluRay/Show.S01E0${n}.1080p.mkv` })),
        setFilePriority: async () => {},
      },
      sonarr: {
        get: async (p: string) => {
          if (p === '/episode/13') return { hasFile: true, episodeFileId: fileId };
          if (p.startsWith('/queue')) return { records: [{ id: 5, downloadId: 'P' }, { id: 6, downloadId: 'P' }] };
          throw new Error(p);
        },
        delete: async (p: string) => void deleted.push(p),
      },
    }),
  };
  state.set('packs.partial', [{ title: 'Show.S01.1080p.BluRay', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() }]);
  const stop = startPartialPacks(stack as never, state as never, () => {}, 20);
  try {
    await sleep(80);
    assert.deepEqual(deleted, []);
    assert.equal(state.get<unknown[]>('packs.partial')!.length, 1);
    fileId = 501; // the pack's file was imported
    await sleep(80);
  } finally {
    stop();
  }
  assert.deepEqual(deleted, [5, 6].map((id) => `/queue/${id}?removeFromClient=false&blocklist=false&skipRedownload=true`));
  assert.deepEqual(state.get('packs.partial'), []);
});

// The episode's own record cannot be read: Sonarr busy for minutes, or the episode renumbered after a
// TVDB change (404 for good). The pack's files are known.
const unreadableEpisode = (prio: string[], progress = 0.05) => ({
  status: async () => ({ phase: 'ready' }),
  engines: () => ({
    qbit: {
      torrents: async () => [{ hash: 'p', name: 'Show.S01.1080p', added_on: Math.floor(Date.now() / 1000), progress, state: 'downloading' }],
      files: async () => [1, 2, 3].map((n) => ({ index: n - 1, name: `Show.S01.1080p/Show.S01E0${n}.mkv` })),
      setFilePriority: async (_h: string, ids: number[], p: number) => void prio.push(`${ids.join(',')}=${p}`),
    },
    sonarr: {
      get: async (p: string) => {
        if (p.startsWith('/episode/')) throw new Error('HTTP 404 /episode/13');
        return { records: [] };
      },
      delete: async () => {},
    },
  }),
});

test('one episode from a pack: the season\'s other episodes are not downloaded just because Sonarr cannot say which file the episode has now', async () => {
  const { startPartialPacks } = await import('../src/engines/partialpack.ts');
  const state = copyState();
  const prio: string[] = [];
  state.set('packs.partial', [{ title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now(), hash: 'p' }]);
  const stop = startPartialPacks(unreadableEpisode(prio) as never, state as never, () => {}, 20);
  await sleep(100);
  stop();
  assert.deepEqual(prio.slice(0, 2), ['0,1=0', '2=1']);
  const [job] = state.get<{ selected?: boolean; imported?: boolean; fileId?: number }[]>('packs.partial')!;
  assert.equal(job.selected, true);
  assert.equal(job.imported, undefined, 'not counted as imported while its file before the pack is unknown');
});

test('one episode from a pack: a job is still let go after a week, also when Sonarr cannot tell its episode\'s file', async () => {
  const { startPartialPacks } = await import('../src/engines/partialpack.ts');
  const state = copyState();
  const logs: string[] = [];
  state.set('packs.partial', [{ title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() - 8 * 86_400_000, hash: 'p' }]);
  const stop = startPartialPacks(unreadableEpisode([]) as never, state as never, (m) => void logs.push(m), 20);
  await sleep(100);
  stop();
  assert.deepEqual(state.get('packs.partial'), []);
  assert.ok(logs.some((m) => /after a week/.test(m)));
});

test('one episode from a pack as an upgrade: a file first seen once the pack is complete may be the pack\'s own, so it never counts as the file before', async () => {
  const { startPartialPacks } = await import('../src/engines/partialpack.ts');
  const state = copyState();
  const deleted: string[] = [];
  let fileId = 501; // Sonarr answers again only after it imported the pack's file
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: { torrents: async () => [{ hash: 'p', name: 'Show.S01.1080p', added_on: Math.floor(Date.now() / 1000), progress: 1, state: 'stalledUP' }] },
      sonarr: {
        get: async (p: string) => {
          if (p === '/episode/13') return { hasFile: true, episodeFileId: fileId };
          if (p.startsWith('/queue')) return { records: [{ id: 5, downloadId: 'P' }] };
          throw new Error(p);
        },
        delete: async (p: string) => void deleted.push(p),
      },
    }),
  };
  state.set('packs.partial', [{ title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now(), hash: 'p', selected: true, whole: false }]);
  const stop = startPartialPacks(stack as never, state as never, () => {}, 20);
  await sleep(60);
  fileId = 502; // even a later change cannot be judged without the file before
  await sleep(60);
  stop();
  assert.deepEqual(deleted, [], 'taken off the queue on a guess');
  const [job] = state.get<{ fileId?: number; imported?: boolean }[]>('packs.partial')!;
  assert.equal(job.fileId, undefined);
  assert.equal(job.imported, undefined);
});

test('one episode from a pack: when Sonarr\'s queue cannot be read, or taking the pack off it fails, the job stays and it is tried again next round', async () => {
  const { startPartialPacks } = await import('../src/engines/partialpack.ts');
  for (const failing of ['read', 'delete']) {
    const state = copyState();
    const deleted: string[] = [];
    let failed = false;
    const once = () => !failed && (failed = true);
    const stack = {
      status: async () => ({ phase: 'ready' }),
      engines: () => ({
        qbit: { torrents: async () => [{ hash: 'p', name: 'Show.S01.1080p', added_on: Math.floor(Date.now() / 1000), progress: 1, state: 'stalledUP' }] },
        sonarr: {
          get: async (p: string) => {
            if (p === '/episode/13') return { hasFile: true };
            if (p.startsWith('/queue')) {
              if (failing === 'read' && once()) throw new Error('timeout'); // Sonarr busy for a minute
              return { records: deleted.length ? [] : [{ id: 5, downloadId: 'P' }] };
            }
            throw new Error(p);
          },
          delete: async (p: string) => {
            if (failing === 'delete' && once()) throw new Error('timeout');
            deleted.push(p);
          },
        },
      }),
    };
    // As this version stores a job whose files it chose: whether its pack downloads whole is answered (K17).
    state.set('packs.partial', [{ title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now(), hash: 'p', selected: true, whole: false, fileId: 0 }]);
    const stop = startPartialPacks(stack as never, state as never, () => {}, 20);
    await sleep(120);
    stop();
    assert.deepEqual(deleted, ['/queue/5?removeFromClient=false&blocklist=false&skipRedownload=true'], failing);
    assert.deepEqual(state.get('packs.partial'), [], failing);
  }
});

test('picking another pack for the same episode while a one-episode round runs: the new pack\'s job is the episode\'s, and the old one keeps the note of it', async () => {
  const { startPartialPacks, addPartialJob } = await import('../src/engines/partialpack.ts');
  const state = copyState();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered = false;
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: { torrents: async () => [{ hash: 'p', name: 'Show.S01.720p', added_on: Math.floor(Date.now() / 1000), progress: 0.1, state: 'downloading' }] },
      sonarr: {
        get: async (p: string) => {
          if (p === '/episode/13') {
            entered = true;
            await gate; // Sonarr slow (up to 60 s)
            return { hasFile: false };
          }
          throw new Error(p);
        },
      },
    }),
  };
  state.set('packs.partial', [{ title: 'Show.S01.720p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() - 60_000, hash: 'p', selected: true, whole: false, fileId: 0 }]);
  const stop = startPartialPacks(stack as never, state as never, () => {}, 20);
  try {
    while (!entered) await sleep(5);
    // The owner picks a better pack for the same episode (grab-pack → addPartialJob).
    addPartialJob(state as never, { title: 'Show.S01.1080p.BluRay', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() });
    release();
    await sleep(30);
  } finally {
    stop();
  }
  // The old job stays only with its note (`replacedBy`): its pack is let go once the new one is in qBittorrent.
  assert.deepEqual(state.get<{ title: string; replacedBy?: string }[]>('packs.partial')!.map((j) => [j.title, j.replacedBy?.split('|')[1]]), [['Show.S01.720p', 'Show.S01.1080p.BluRay'], ['Show.S01.1080p.BluRay', undefined]]);
});

test('while "finish what started" or "new only" is on, the season-pack swap neither takes a pack nor drops singles', async () => {
  for (const mode of ['finish', 'new']) {
    const state = copyState();
    state.set('downloads.newOnly', { at: new Date().toISOString(), mode, finish: ['n1', 'n2', 'n3', 'n4'], held: [], allow: [] });
    const torrents = () => [1, 2, 3, 4].map((n) => ({ hash: `n${n}`, state: 'stalledDL', progress: 0.05, dlspeed: 0, num_complete: 1, tracker: 'udp://open/a' }));
    const { stack, deleted, grabs } = swapStack(torrents, { prefix: 'n' });
    const stop = startSeasonPacks(stack as never, { get: () => ({ setupComplete: true }) } as never, state as never, () => {}, { firstDelayMs: 5, everyMs: 100_000 });
    await sleep(80);
    stop();
    assert.deepEqual({ grabs: grabs.length, deleted: deleted.length }, { grabs: 0, deleted: 0 }, mode);
  }
});

test('one episode from a pack: a pack Sonarr never takes off its queue is said once in the log, and the job is let go after a week like any other', async () => {
  const { startPartialPacks } = await import('../src/engines/partialpack.ts');
  const run = async (at: number) => {
    const state = copyState();
    const logs: string[] = [];
    const stack = {
      status: async () => ({ phase: 'ready' }),
      engines: () => ({
        qbit: { torrents: async () => [{ hash: 'p', name: 'Show.S01.1080p', added_on: Math.floor(at / 1000), progress: 1, state: 'stalledUP' }] },
        sonarr: {
          get: async (p: string) => {
            if (p === '/episode/13') return { hasFile: true };
            if (p.startsWith('/queue')) return { records: [{ id: 5, downloadId: 'P' }] };
            throw new Error(p);
          },
          // Sonarr refuses this record for good (a broken record: it answers an error every time).
          delete: async () => {
            throw new Error('HTTP 500');
          },
        },
      }),
    };
    state.set('packs.partial', [{ title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at, hash: 'p', selected: true, whole: false, fileId: 0 }]);
    const stop = startPartialPacks(stack as never, state as never, (m) => void logs.push(m), 20);
    await sleep(120);
    stop();
    return { jobs: state.get<unknown[]>('packs.partial')!, logs };
  };
  const young = await run(Date.now());
  assert.equal(young.jobs.length, 1, 'tried again every round');
  assert.equal(young.logs.filter((l) => /queue/.test(l)).length, 1, `said once, not never and not every round: ${JSON.stringify(young.logs)}`);
  const old = await run(Date.now() - 8 * 86_400_000);
  assert.deepEqual(old.jobs, [], 'a job that can never end would ask Sonarr every 15 seconds for ever');
  assert.ok(old.logs.some((l) => /week/.test(l)));
});

test('the season-pack swap skips its round while downloads are slowed for a viewing, and drops no single when a viewing began during the search', async () => {
  const torrents = () => [1, 2, 3, 4].map((n) => ({ hash: `v${n}`, state: 'stalledDL', progress: 0.05, dlspeed: 0, num_complete: 1, tracker: 'udp://open.tracker/announce' }));
  // Slowed when the round starts: no search, no grab, nothing dropped (under 2 MB/s every single looks stuck).
  {
    const state = copyState();
    state.set('viewing.slow', { at: Date.now(), prevUp: 10240, prevDl: 10240 });
    const { stack, deleted, grabs } = swapStack(torrents, { prefix: 'v' });
    const stop = startSeasonPacks(stack as never, { get: () => ({ setupComplete: true }) } as never, state as never, () => {}, { firstDelayMs: 5, everyMs: 100_000 });
    await sleep(80);
    stop();
    assert.equal(grabs.length, 0);
    assert.deepEqual(deleted, []);
  }
  // A viewing begins while the sites are searched: the pack is taken, the singles are left as they are.
  {
    const state = copyState();
    const logs: string[] = [];
    const { stack, deleted, grabs } = swapStack(torrents, { prefix: 'v', onRelease: () => state.set('viewing.slow', { at: Date.now(), prevUp: 0, prevDl: 0 }) });
    const stop = startSeasonPacks(stack as never, { get: () => ({ setupComplete: true }) } as never, state as never, (m) => void logs.push(m), { firstDelayMs: 5, everyMs: 100_000 });
    await sleep(80);
    stop();
    assert.equal(grabs.length, 1);
    assert.deepEqual(deleted, []);
    assert.match(logs.join('\n'), /slowed for a viewing/);
  }
});

test('no season pack is taken for singles read while downloads were slowed for a viewing, or just after', async () => {
  const torrents = () => [1, 2, 3, 4].map((n) => ({ hash: `w${n}`, state: 'stalledDL', progress: 0.05, dlspeed: 0, num_complete: 1, tracker: 'udp://open.tracker/announce' }));
  const swap = async (setup: (state: ReturnType<typeof copyState>) => Parameters<typeof swapStack>[1]) => {
    const state = copyState();
    const { stack, deleted, grabs } = swapStack(torrents, { prefix: 'w', ...setup(state) });
    const stop = startSeasonPacks(stack as never, { get: () => ({ setupComplete: true }) } as never, state as never, () => {}, { firstDelayMs: 5, everyMs: 100_000 });
    await sleep(80);
    stop();
    return { grabs: grabs.length, deleted: deleted.length };
  };
  const slowed = (state: ReturnType<typeof copyState>) => {
    state.set('viewing.state', { on: true, since: Date.now(), endedAt: null });
    state.set('viewing.slow', { at: Date.now(), prevUp: 10240, prevDl: 10240 });
  };
  // Slowed while the round waited for Docker, after its first check: the singles it then reads are not judged.
  assert.deepEqual(await swap((state) => ({ onStatus: () => slowed(state) })), { grabs: 0, deleted: 0 });
  // Slowed while the queue and the torrents were being read.
  assert.deepEqual(await swap((state) => ({ onQueue: () => slowed(state) })), { grabs: 0, deleted: 0 });
  // A viewing on with nothing slowed (both speeds at "don't slow"): not judged either.
  assert.deepEqual(await swap((state) => (state.set('viewing.state', { on: true, since: Date.now(), endedAt: null }), {})), { grabs: 0, deleted: 0 });
  // Speeds back a minute ago: still recovering. Five minutes after, the round runs as usual.
  assert.deepEqual(await swap((state) => (state.set('viewing.state', { on: false, since: null, endedAt: Date.now() - 60_000 }), {})), { grabs: 0, deleted: 0 });
  assert.deepEqual(await swap((state) => (state.set('viewing.state', { on: false, since: null, endedAt: Date.now() - 6 * 60_000 }), {})), { grabs: 1, deleted: 4 });
});

test('singles read while downloads were slowed are not dropped because the viewing ended during the queue read', async () => {
  const torrents = () => [1, 2, 3, 4].map((n) => ({ hash: `x${n}`, state: 'stalledDL', progress: 0.05, dlspeed: 0, num_complete: 1, tracker: 'udp://open.tracker/announce' }));
  const end = (state: ReturnType<typeof copyState>) => {
    state.set('viewing.state', { on: false, since: null, endedAt: Date.now() });
    state.set('viewing.slow', null);
  };
  // A viewing begins during the search, or as qBittorrent is read again, and ends while Sonarr's queue is
  // still being read: the speeds read were slowed ones, although the record is gone when the answers are in.
  for (const when of ['during the search', 'during the second read'] as const) {
    const state = copyState();
    const logs: string[] = [];
    let searched = false;
    const begin = () => {
      state.set('viewing.state', { on: true, since: Date.now(), endedAt: null });
      state.set('viewing.slow', { at: Date.now(), prevUp: 10240, prevDl: 10240 });
    };
    const { stack, deleted, grabs } = swapStack(
      () => {
        if (searched && when === 'during the second read') begin();
        return torrents();
      },
      {
        prefix: 'x',
        onRelease: () => {
          searched = true;
          if (when === 'during the search') begin();
        },
        onQueue: async (read) => {
          if (read !== 2) return;
          await sleep(5);
          end(state);
        },
      },
    );
    const stop = startSeasonPacks(stack as never, { get: () => ({ setupComplete: true }) } as never, state as never, (m) => void logs.push(m), { firstDelayMs: 5, everyMs: 100_000 });
    await sleep(80);
    stop();
    assert.equal(grabs.length, 1, when);
    assert.deepEqual(deleted, [], when);
    assert.match(logs.join('\n'), /left as they are/, when);
  }
});

test('a viewing that begins during the first single\'s delete stops the remaining deletes', async () => {
  const torrents = () => [1, 2, 3, 4].map((n) => ({ hash: `d${n}`, state: 'stalledDL', progress: 0.05, dlspeed: 0, num_complete: 1, tracker: 'udp://open.tracker/announce' }));
  const state = copyState();
  const { stack, deleted, grabs } = swapStack(torrents, { prefix: 'd' });
  const engines = stack.engines;
  stack.engines = () => {
    const e = engines();
    const del = e.sonarr.delete;
    e.sonarr.delete = async (p: string) => {
      await del(p);
      state.set('viewing.slow', { at: Date.now(), prevUp: 10240, prevDl: 10240 });
    };
    return e;
  };
  const stop = startSeasonPacks(stack as never, { get: () => ({ setupComplete: true }) } as never, state as never, () => {}, { firstDelayMs: 5, everyMs: 100_000 });
  await sleep(80);
  stop();
  assert.equal(grabs.length, 1);
  assert.equal(deleted.length, 1);
});

// A one-episode pack job at its week's end. Sonarr's queue holds the pack's records (5 and 6) and one of
// another download (7) until they are taken off; qBittorrent records every call but the two reads.
function weekStack(o: { queue?: () => 'fail' | 'answer'; del?: () => 'fail' | 'ok'; onQueue?: () => Promise<void> | void } = {}) {
  const deleted: string[] = [];
  const qbitCalls: string[] = [];
  let records = [{ id: 5, downloadId: 'P' }, { id: 6, downloadId: 'P' }, { id: 7, downloadId: 'OTHER' }];
  const qbit = new Proxy(
    {
      torrents: async () => [{ hash: 'p', name: 'Show.S01.1080p', added_on: Math.floor((Date.now() - 9 * 86_400_000) / 1000), progress: 0.4, state: 'stalledDL' }],
      // As the file choice left them: the episodes taken (E02, E03) on, E01 switched off.
      files: async () => [1, 2, 3].map((n) => ({ index: n - 1, name: `Show.S01.1080p/Show.S01E0${n}.mkv`, priority: n === 1 ? 0 : 1 })),
    } as Record<string, unknown>,
    { get: (t, k: string) => t[k] ?? (async () => void qbitCalls.push(k)) },
  );
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit,
      sonarr: {
        get: async (p: string) => {
          if (p.startsWith('/episode/')) return { hasFile: false };
          if (p.startsWith('/queue')) {
            await o.onQueue?.();
            if (o.queue?.() === 'fail') throw new Error('timeout');
            return { records };
          }
          throw new Error(p);
        },
        delete: async (p: string) => {
          if (o.del?.() === 'fail') throw new Error('HTTP 500');
          deleted.push(p);
          records = records.filter((r) => !p.startsWith(`/queue/${r.id}?`));
        },
      },
    }),
  };
  return { stack, deleted, qbitCalls };
}
const week = 7 * 86_400_000;
const offQueue = (ids: number[]) => ids.map((id) => `/queue/${id}?removeFromClient=false&blocklist=false&skipRedownload=true`);

test('one episode from a pack not in the library after a week: the pack is taken off Sonarr\'s queue and its torrent is left in qBittorrent to seed', async () => {
  const { startPartialPacks } = await import('../src/engines/partialpack.ts');
  const state = copyState();
  const logs: string[] = [];
  const { stack, deleted, qbitCalls } = weekStack();
  state.set('packs.partial', [{ title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() - week - 60_000, hash: 'p', selected: true, fileId: 0 }]);
  const stop = startPartialPacks(stack as never, state as never, (m) => void logs.push(m), 20);
  await sleep(120);
  stop();
  assert.deepEqual(deleted, offQueue([5, 6]), 'every record of the pack, and only of the pack, with the torrent left in qBittorrent');
  assert.deepEqual(qbitCalls, [], 'nothing deleted, stopped or changed in qBittorrent');
  assert.deepEqual(state.get('packs.partial'), []);
  const said = logs.filter((l) => /after a week/.test(l));
  assert.equal(said.length, 1, JSON.stringify(logs));
  assert.match(said[0], /taken off Sonarr's queue/);
  assert.match(said[0], /keeps seeding/);
  assert.match(said[0], /searched again/);
});

test('one episode from a pack after a week: while another episode taken from the same pack is still inside its week, the pack stays in Sonarr\'s queue; it is let go when the last of them ends', async () => {
  const { startPartialPacks } = await import('../src/engines/partialpack.ts');
  const state = copyState();
  const logs: string[] = [];
  const { stack, deleted } = weekStack();
  const old = { title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() - week - 60_000, hash: 'p', selected: true, fileId: 0 };
  const young = { title: 'Show.S01.1080p', seriesId: 1, episodeId: 12, season: 1, episode: 2, at: Date.now() - 86_400_000, hash: 'p', selected: true, fileId: 0 };
  state.set('packs.partial', [old, young]);
  const stop = startPartialPacks(stack as never, state as never, (m) => void logs.push(m), 20);
  try {
    await sleep(120);
    assert.deepEqual(deleted, [], 'Sonarr must keep tracking the pack for the episode still waited for');
    assert.deepEqual(state.get<{ episodeId: number }[]>('packs.partial')!.map((j) => j.episodeId), [12]);
    assert.ok(logs.some((l) => /after a week/.test(l) && /S01E03/.test(l)), JSON.stringify(logs));
    // The other episode's week ends too.
    state.set('packs.partial', state.get<(typeof young)[]>('packs.partial')!.map((j) => ({ ...j, at: Date.now() - week - 60_000 })));
    await sleep(120);
  } finally {
    stop();
  }
  assert.deepEqual(deleted, offQueue([5, 6]));
  assert.deepEqual(state.get('packs.partial'), []);
});

test('one episode from a pack after a week: when Sonarr\'s queue cannot be read, or Sonarr refuses to take the pack off it, the job stays and is tried again every round, and ends after one more day', async () => {
  const { startPartialPacks } = await import('../src/engines/partialpack.ts');
  for (const failing of ['read', 'delete'] as const) {
    const state = copyState();
    const logs: string[] = [];
    let broken = true;
    const { stack, deleted } = weekStack({
      queue: () => (failing === 'read' && broken ? 'fail' : 'answer'),
      del: () => (failing === 'delete' && broken ? 'fail' : 'ok'),
    });
    state.set('packs.partial', [{ title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() - week - 60_000, hash: 'p', selected: true, fileId: 0 }]);
    const stop = startPartialPacks(stack as never, state as never, (m) => void logs.push(m), 20);
    try {
      await sleep(120);
      assert.deepEqual(deleted, [], failing);
      assert.equal(state.get<unknown[]>('packs.partial')!.length, 1, `${failing}: a failed answer is not "done"`);
      assert.equal(logs.filter((l) => /after a week/.test(l)).length, 1, `${failing}: said once, then tried quietly: ${JSON.stringify(logs)}`);
      broken = false; // Sonarr answers again
      await sleep(120);
    } finally {
      stop();
    }
    assert.deepEqual(deleted, offQueue([5, 6]), failing);
    assert.deepEqual(state.get('packs.partial'), [], failing);
  }
  // Sonarr has not let go of the pack for a whole extra day: the job ends, and the log says the pack is still there.
  for (const failing of ['read', 'delete'] as const) {
    const state = copyState();
    const logs: string[] = [];
    const { stack, deleted } = weekStack({ queue: () => (failing === 'read' ? 'fail' : 'answer'), del: () => (failing === 'delete' ? 'fail' : 'ok') });
    const at = Date.now() - week - 86_400_000 - 60_000;
    state.set('packs.partial', [{ title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at, hash: 'p', selected: true, fileId: 0, releaseFailedAt: at + week + 60_000 }]);
    const stop = startPartialPacks(stack as never, state as never, (m) => void logs.push(m), 20);
    await sleep(120);
    stop();
    assert.deepEqual(deleted, [], failing);
    assert.deepEqual(state.get('packs.partial'), [], `${failing}: asked every 15 seconds for ever otherwise`);
    assert.ok(logs.some((l) => /still in Sonarr's queue/.test(l)), `${failing}: ${JSON.stringify(logs)}`);
  }
});

test('one episode from a pack after a week: another episode of the same pack taken while the queue is read keeps the pack in Sonarr\'s queue', async () => {
  const { startPartialPacks, addPartialJob } = await import('../src/engines/partialpack.ts');
  const state = copyState();
  const { stack, deleted } = weekStack({
    // The owner takes another episode of the same pack (grab-pack → addPartialJob, no new Sonarr grab).
    onQueue: () => addPartialJob(state as never, { title: 'Show.S01.1080p', seriesId: 1, episodeId: 11, season: 1, episode: 1, at: Date.now() }),
  });
  state.set('packs.partial', [{ title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() - week - 60_000, hash: 'p', selected: true, fileId: 0 }]);
  const stop = startPartialPacks(stack as never, state as never, () => {}, 20);
  await sleep(60);
  stop();
  assert.deepEqual(deleted, [], 'the new job needs Sonarr to keep tracking the pack');
  assert.deepEqual(state.get<{ episodeId: number; hash?: string }[]>('packs.partial')!.map((j) => [j.episodeId, j.hash]), [[11, 'p']]);
});

test('one episode from a pack whose week ended days ago while the engines were stopped: the first failed try still gives Sonarr its extra day', async () => {
  const { startPartialPacks } = await import('../src/engines/partialpack.ts');
  const state = copyState();
  const logs: string[] = [];
  const { stack, deleted } = weekStack({ queue: () => 'fail' });
  // Stop everything held the engines for three days past the job's week: no round ran meanwhile.
  state.set('packs.partial', [{ title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() - week - 3 * 86_400_000, hash: 'p', selected: true, fileId: 0 }]);
  const stop = startPartialPacks(stack as never, state as never, (m) => void logs.push(m), 20);
  await sleep(120);
  stop();
  assert.deepEqual(deleted, []);
  const [job] = state.get<{ releaseFailedAt?: number }[]>('packs.partial')!;
  assert.ok(job && job.releaseFailedAt && Date.now() - job.releaseFailedAt < 60_000, `kept, its extra day counted from now: ${JSON.stringify(logs)}`);
  assert.ok(!logs.some((l) => /still in Sonarr's queue/.test(l)));
});

test('one episode from a pack after a week: the pack is marked as being let go before its first delete and stays marked through every delete, so no episode can be taken from it in between', async () => {
  const { startPartialPacks, packTaken, packLetGo } = await import('../src/engines/partialpack.ts');
  const state = copyState();
  const logs: string[] = [];
  const seen: [boolean, boolean, boolean][] = [];
  const { stack, deleted } = weekStack({
    // What the grab-pack route would find if the owner tapped another episode of the pack right now.
    del: () => {
      const [job] = state.get<{ releasing?: number }[]>('packs.partial')!;
      seen.push([!!job?.releasing, packLetGo(state as never, 'Show.S01.1080p'), packTaken(state as never, 'Show.S01.1080p')]);
      return 'ok';
    },
  });
  state.set('packs.partial', [{ title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() - week - 60_000, hash: 'p', selected: true, fileId: 0 }]);
  const stop = startPartialPacks(stack as never, state as never, (m) => void logs.push(m), 20);
  await sleep(60);
  stop();
  assert.deepEqual(seen, [[true, true, false], [true, true, false]], 'marked, refused by the route, not "taken", at each delete');
  assert.deepEqual(deleted, offQueue([5, 6]));
  assert.deepEqual(state.get('packs.partial'), []);
  assert.ok(logs.some((l) => /S01E03/.test(l) && /taken off Sonarr's queue/.test(l)), JSON.stringify(logs));
});

// While a TV of the home is known not to play AV1 as it is (tv/av1lesson.ts), the chooser puts packs that are not
// AV1 first. Only the order changes: what is acceptable stays as it was.
const av1Base = { indexerId: 1, protocol: 'torrent', fullSeason: true, approved: true };
const av1Packs = [
  { ...av1Base, guid: 'av1', title: 'The.Lighthouse.Keepers.S03.2160p.WEB-DL.AV1-GRP', seeders: 90, customFormatScore: 300 },
  { ...av1Base, guid: 'plain', title: 'The.Lighthouse.Keepers.S03.1080p.WEB-DL.x265-GRP', seeders: 40, customFormatScore: 100 },
  { ...av1Base, guid: 'refused', title: 'The.Lighthouse.Keepers.S03.720p.x264-GRP', seeders: 99, customFormatScore: 500, approved: false, rejected: true, rejections: ['Quality not wanted'] },
];

const res = (resolution: number) => ({ quality: { quality: { resolution } } });

test('the preference never costs quality: a pack that is not AV1 in a lower resolution never replaces the AV1 pack that would be chosen', () => {
  const packs = [
    { ...av1Base, guid: 'av1-2160', title: 'The.Lighthouse.Keepers.S03.2160p.WEB-DL.AV1-GRP', seeders: 400, customFormatScore: 300, ...res(2160) },
    { ...av1Base, guid: 'plain-480', title: 'The.Lighthouse.Keepers.S03.480p.x264-GRP', seeders: 5, customFormatScore: 0, ...res(480) },
    { ...av1Base, guid: 'plain-1080', title: 'The.Lighthouse.Keepers.S03.1080p.x265-GRP', seeders: 90, customFormatScore: 250, ...res(1080) },
  ];
  assert.equal(choosePack(packs, 1, true)?.guid, 'av1-2160');
  assert.deepEqual(packChoice(packs, 1, true), { pack: packs[0], byPreference: false });
  // A pack whose resolution the engine does not say is not known to be as good.
  assert.equal(choosePack([packs[0], { ...av1Base, guid: 'plain-unknown', title: 'The.Lighthouse.Keepers.S03.x265-GRP', seeders: 90, customFormatScore: 250 }], 1, true)?.guid, 'av1-2160');
});

test('at the same resolution or a higher one, the best pack that is not AV1 is taken instead of the AV1 pack, and the choice says the preference decided', () => {
  const packs = [
    { ...av1Base, guid: 'av1', title: 'The.Lighthouse.Keepers.S03.1080p.WEB-DL.AV1-GRP', seeders: 90, customFormatScore: 300, ...res(1080) },
    { ...av1Base, guid: 'plain', title: 'The.Lighthouse.Keepers.S03.1080p.WEB-DL.x265-GRP', seeders: 40, customFormatScore: 100, ...res(1080) },
    { ...av1Base, guid: 'plain-better', title: 'The.Lighthouse.Keepers.S03.1080p.BluRay.x265-GRP', seeders: 10, customFormatScore: 200, ...res(1080) },
    { ...av1Base, guid: 'plain-low', title: 'The.Lighthouse.Keepers.S03.720p.x265-GRP', seeders: 500, customFormatScore: 250, ...res(720) },
    { ...av1Base, guid: 'refused', title: 'The.Lighthouse.Keepers.S03.2160p.x265-GRP', seeders: 99, customFormatScore: 500, approved: false, rejected: true, rejections: ['Quality not wanted'], ...res(2160) },
  ];
  assert.deepEqual(packChoice(packs, 1, true), { pack: packs[2], byPreference: true });
  // The pack chosen by the old order is not AV1: nothing to decide.
  assert.deepEqual(packChoice([{ ...packs[1], customFormatScore: 400 }, packs[0]], 1, true), { pack: { ...packs[1], customFormatScore: 400 }, byPreference: false });
});

test('an AV1 pack whose resolution the engine does not say is never replaced: nothing is known to be as good', () => {
  const packs = [
    { ...av1Base, guid: 'av1-unknown', title: 'The.Lighthouse.Keepers.S03.WEB-DL.AV1-GRP', seeders: 400, customFormatScore: 300 },
    { ...av1Base, guid: 'plain-480', title: 'The.Lighthouse.Keepers.S03.480p.x264-GRP', seeders: 50, customFormatScore: 0, ...res(480) },
    { ...av1Base, guid: 'plain-unknown', title: 'The.Lighthouse.Keepers.S03.x265-GRP', seeders: 50, customFormatScore: 0 },
  ];
  assert.deepEqual(packChoice(packs, 1, true), { pack: packs[0], byPreference: false });
  // And a pack whose resolution is not said never replaces one whose resolution is.
  assert.deepEqual(packChoice([{ ...packs[0], ...res(1080) }, packs[2]], 1, true), { pack: { ...packs[0], ...res(1080) }, byPreference: false });
});

test('an AV1 pack is still chosen when it is the only acceptable one', () => {
  assert.equal(choosePack([av1Packs[0], av1Packs[2]], 1, true)?.guid, 'av1');
  // And a pack the engine refuses is not made acceptable by not being AV1.
  assert.equal(choosePack([av1Packs[2]], 1, true), null);
});

test('with the preference off the choice is exactly the old one', () => {
  const packs = [
    { ...av1Base, guid: 'av1', title: 'The.Lighthouse.Keepers.S03.1080p.WEB-DL.AV1-GRP', seeders: 90, customFormatScore: 300, ...res(1080) },
    { ...av1Base, guid: 'plain', title: 'The.Lighthouse.Keepers.S03.1080p.WEB-DL.x265-GRP', seeders: 40, customFormatScore: 100, ...res(1080) },
  ];
  assert.equal(choosePack(packs, 1)?.guid, 'av1');
  assert.equal(choosePack(packs, 1, false)?.guid, 'av1');
  assert.deepEqual(packChoice(packs, 1, false), { pack: packs[0], byPreference: false });
});

test('the season-pack swap uses the preference only while a TV is known not to play AV1, and its log line says when the preference decided', async () => {
  const torrents = () => [1, 2, 3, 4].map((n) => ({ hash: `h${n}`, state: 'stalledDL', progress: 0, dlspeed: 0, num_complete: 1, tracker: 'udp://open.tracker/announce' }));
  const releases = () => [
    { guid: 'av1', indexerId: 1, title: 'Old.Show.S02.1080p.AV1-GRP', seeders: 90, fullSeason: true, protocol: 'torrent', approved: true, customFormatScore: 300, ...res(1080) },
    { guid: 'plain', indexerId: 1, title: 'Old.Show.S02.1080p.x265-GRP', seeders: 50, fullSeason: true, protocol: 'torrent', approved: true, customFormatScore: 100, ...res(1080) },
  ];
  const run = async (lessons: unknown) => {
    const state = copyState();
    const now = Date.now();
    state.set('tvs', [{ id: 'tv1', ip: 'den', name: 'Den TV', playerId: 'P1' }]);
    if (lessons) state.set('tv.av1', lessons);
    const lines: string[] = [];
    const { stack, grabs } = swapStack(torrents, { releases });
    const stop = startSeasonPacks(stack as never, { get: () => ({ setupComplete: true }) } as never, state as never, (m) => void lines.push(m), { firstDelayMs: 5, everyMs: 100_000 });
    await sleep(80);
    stop();
    void now;
    return { grabs, took: lines.find((l) => /took the season pack/.test(l)) ?? '' };
  };
  const now = Date.now();
  // No TV is known not to play AV1 (nothing learned, or the TV plays it): the old choice, and no word of a preference.
  for (const lessons of [null, { P1: { plays: 'yes', at: now, lastSeenAt: now, flipsAt: [] } }]) {
    const off = await run(lessons);
    assert.deepEqual(off.grabs, [{ guid: 'av1', indexerId: 1 }]);
    assert.ok(!/not AV1/.test(off.took), off.took);
  }
  const on = await run({ P1: { plays: 'no', at: now, lastSeenAt: now, flipsAt: [] } });
  assert.deepEqual(on.grabs, [{ guid: 'plain', indexerId: 1 }]);
  assert.match(on.took, /Old\.Show\.S02\.1080p\.x265-GRP — not AV1, because a TV here does not play it$/);
});

// The owner, Dec 9: "take the final quality from the start". A 1080p season pack was taken, and hours later the shows
// engine upgraded the season to 2160p: two downloads, and two seeding duties on the private site, for one season.
test('the pack of the quality the show\'s profile ranks highest is taken, as long as it is well seeded; else the choice is as before', () => {
  const base = { indexerId: 1, protocol: 'torrent', fullSeason: true, approved: true };
  const q = (resolution: number, qualityWeight: number) => ({ quality: { quality: { resolution } }, qualityWeight });
  const hd = { ...base, guid: 'hd', title: 'Made.Up.Show.S01.1080p.NF.WEB-DL.DDP2.0.x264-GRP', seeders: 41, customFormatScore: 500, ...q(1080, 1500) };
  const uhd = { ...base, guid: 'uhd', title: 'Made.Up.Show.S01.2160p.NF.WEB-DL.DDP5.1.H.265-GRP', seeders: 12, customFormatScore: 0, ...q(2160, 1900) };
  // The better format score no longer wins over the quality the season would be upgraded to anyway.
  assert.equal(choosePack([hd, uhd], 0)?.guid, 'uhd');
  // Too few seeds for a pack (today's own floor): today's choice.
  assert.equal(choosePack([hd, { ...uhd, seeders: 4 }], 0)?.guid, 'hd');
  // A quality the profile does not take is never chosen, whatever its rank.
  assert.equal(choosePack([hd, { ...uhd, approved: false, rejected: true, rejections: ['2160p is not wanted in profile'] }], 0)?.guid, 'hd');
  // The profile's own order decides, not the number of lines: a profile that puts 1080p on top keeps 1080p.
  assert.equal(choosePack([{ ...hd, qualityWeight: 1900 }, { ...uhd, qualityWeight: 1500 }], 0)?.guid, 'hd');
  // The same quality (a proper or a repack of it counts as the same): the format score, then the seeds, as before.
  assert.equal(choosePack([{ ...uhd, guid: 'uhd-b', customFormatScore: 50, qualityWeight: 1910 }, { ...uhd, customFormatScore: 80 }], 0)?.guid, 'uhd');
  assert.equal(choosePack([{ ...uhd, guid: 'uhd-b', seeders: 30 }, uhd], 0)?.guid, 'uhd-b');
  // The engine did not say a rank (for one pack is enough): the order is exactly the old one - the format score, then
  // the resolution, then the seeds (review, Dec 9: the resolution must not move ahead of the score on a guess).
  const bare = (r: typeof hd) => ({ ...r, qualityWeight: undefined });
  assert.equal(choosePack([bare(hd), bare(uhd)], 0)?.guid, 'hd');
  assert.equal(choosePack([hd, bare(uhd)], 0)?.guid, 'hd');
  assert.equal(choosePack([bare({ ...hd, customFormatScore: 0 }), bare(uhd)], 0)?.guid, 'uhd');
});

