import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { aboutShow, filesToGet, packIsSd, packSeasons, startSeriesPacks, takeSeriesPack, type PackResult } from '../src/engines/seriespacks.ts';

test('multi-season packs by name: ranges and "complete series"; a single season is not one', () => {
  assert.deepEqual(packSeasons('Beverly.Hills.90210.S01-S10.1080p.WEB-DL'), { from: 1, to: 10 });
  assert.deepEqual(packSeasons('Beverly Hills 90210 S01-10 720p'), { from: 1, to: 10 });
  assert.deepEqual(packSeasons('Star Trek Enterprise Seasons 1-4 BluRay'), { from: 1, to: 4 });
  assert.deepEqual(packSeasons('Star Trek Enterprise Season 1 to 4 1080p'), { from: 1, to: 4 });
  assert.equal(packSeasons('Beverly Hills 90210 - The Complete Series (1990) DVDRip'), 'all');
  assert.equal(packSeasons('Star.Trek.Enterprise.Complete.Series.1080p'), 'all');
  assert.equal(packSeasons('Star.Trek.Enterprise.S02.1080p.BluRay'), null);
  assert.equal(packSeasons('Star.Trek.Enterprise.S02E14.1080p'), null);
  assert.equal(packSeasons('Show S03-S03 x'), null);
});

test('a pack is about the show only when its name starts with the show', () => {
  assert.ok(aboutShow('Beverly.Hills.90210.S01-S10.1080p', 'Beverly Hills, 90210'));
  assert.ok(!aboutShow('Melrose.Place.S01-S07', 'Beverly Hills, 90210'));
  assert.ok(!aboutShow('The.Beverly.Hillbillies.S01-S09', 'Beverly Hills, 90210'));
});

test('files to get: the missing episodes (with subtitles), one season, or all — never samples', () => {
  const files = [
    { index: 0, name: 'P/S01/Show.S01E01.mkv' },
    { index: 1, name: 'P/S01/Show.S01E02.mkv' },
    { index: 2, name: 'P/S01/Show.S01E02.en.srt' },
    { index: 3, name: 'P/S02/Show.S02E01.mkv' },
    { index: 4, name: 'P/S02/Sample/Show.S02E01.sample.mkv' },
    { index: 5, name: 'P/info.nfo' },
  ];
  assert.deepEqual(filesToGet(files, { kind: 'missing' }, [{ season: 1, episode: 2 }, { season: 2, episode: 1 }]), [1, 2, 3]);
  assert.deepEqual(filesToGet(files, { kind: 'season', season: 1 }, []), [0, 1, 2]);
  assert.deepEqual(filesToGet(files, { kind: 'all' }, []), [0, 1, 2, 3]);
  assert.deepEqual(filesToGet(files, { kind: 'missing' }, []), []);
});

test('a whole-show pack end to end: only the missing files; when done Sonarr imports the folder, then the torrent goes', async () => {
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  let progress = 0;
  let cmdStatus = 'started';
  const prio: string[] = [];
  const posted: unknown[] = [];
  const deleted: string[] = [];
  const title = 'Show.S01-S02.1080p-GRP';
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        torrents: async () => (deleted.length ? [] : [{ hash: 'H', name: title, category: 'cineharbor-packs', tracker: 'udp://open/a', added_on: Math.floor(Date.now() / 1000), progress, state: progress >= 1 ? 'stalledUP' : 'downloading', content_path: '/data/.downloads/packs/Show.S01-S02' }]),
        files: async () => [{ index: 0, name: 'S01/Show.S01E01.mkv' }, { index: 1, name: 'S01/Show.S01E02.mkv' }, { index: 2, name: 'S02/Show.S02E01.mkv' }],
        setFilePriority: async (_h: string, ids: number[], p: number) => void prio.push(`${ids.join(',')}=${p}`),
        deleteTorrents: async (h: string[], files: boolean) => void deleted.push(`${h.join()}:${files}`),
      },
      sonarr: {
        get: async (path: string) =>
          path.startsWith('/episode?')
            ? [
                { seasonNumber: 1, episodeNumber: 1, hasFile: true, airDateUtc: '1990-01-01' },
                { seasonNumber: 1, episodeNumber: 2, hasFile: cmdStatus === 'completed', airDateUtc: '1990-01-08' },
                { seasonNumber: 2, episodeNumber: 1, hasFile: cmdStatus === 'completed', airDateUtc: '1991-01-01' },
              ]
            : { status: cmdStatus },
        post: async (_p: string, body: unknown) => (posted.push(body), { id: 9 }),
      },
    }),
  };
  state.set('packs.series', [{ seriesId: 1, show: 'Show', title, mode: { kind: 'missing' }, at: Date.now() }]);
  const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
  await new Promise((r) => setTimeout(r, 70));
  assert.deepEqual(prio, ['0=0', '1,2=1']);
  assert.deepEqual(posted, []);
  progress = 1;
  await new Promise((r) => setTimeout(r, 70));
  assert.deepEqual(posted, [{ name: 'DownloadedEpisodesScan', path: '/data/.downloads/packs/Show.S01-S02', importMode: 'Move' }]);
  assert.deepEqual(deleted, []);
  cmdStatus = 'completed';
  await new Promise((r) => setTimeout(r, 70));
  stop();
  assert.deepEqual(deleted, ['H:true']);
  assert.deepEqual(state.get('packs.series'), []);
});

test('DVD-quality packs are told apart from HD ones', () => {
  assert.ok(packIsSd('Beverly Hills 90210 (1990-2000 Complete Series) DVDRIP'));
  assert.ok(packIsSd('Show.S01-S05.DVDRip.XviD-GRP'));
  assert.ok(packIsSd('Show S01-S03 480p'));
  assert.ok(!packIsSd('Show.S01-S05.1080p.BluRay'));
  assert.ok(!packIsSd('Show.S01-S05.720p.DVDRip.upscale'));
  assert.ok(!packIsSd('Show Complete Series WEB-DL'));
});

test('a DVD-quality pack: before the import the show is set to accept DVD quality (no extra search)', async () => {
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const calls: string[] = [];
  const title = 'Show (1990-2000 Complete Series) DVDRIP';
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        torrents: async () => [{ hash: 'H', name: title, category: 'cineharbor-packs', added_on: Math.floor(Date.now() / 1000), progress: 1, state: 'stalledUP', content_path: '/data/.downloads/packs/Show' }],
        files: async () => [{ index: 0, name: 'S01/Show.S01E01.avi' }],
        setFilePriority: async () => {},
        deleteTorrents: async () => {},
      },
      sonarr: {
        get: async (path: string) =>
          path.startsWith('/episode?')
            ? [{ seasonNumber: 1, episodeNumber: 1, hasFile: false, airDateUtc: '1990-01-01' }]
            : path === '/qualityprofile'
              ? [{ id: 1, name: 'CineHarbor' }, { id: 2, name: 'CineHarbor + DVD' }]
              : path.startsWith('/series/')
                ? { id: 1, title: 'Show', qualityProfileId: 1 }
                : { status: 'started' },
        put: async (path: string, body: { qualityProfileId: number }) => void calls.push(`put ${path} ${body.qualityProfileId}`),
        post: async (_p: string, body: { name: string }) => (calls.push(`post ${body.name}`), { id: 9 }),
      },
    }),
  };
  state.set('packs.series', [{ seriesId: 1, show: 'Show', title, mode: { kind: 'missing' }, at: Date.now() }]);
  const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
  await new Promise((r) => setTimeout(r, 70));
  stop();
  assert.deepEqual(calls, ['put /series/1 2', 'post DownloadedEpisodesScan']);
});

const packStack = (o: { title: string; progress: () => number; eps: () => unknown; deleted: string[]; cmd: () => string }) => ({
  status: async () => ({ phase: 'ready' }),
  engines: () => ({
    qbit: {
      torrents: async () => (o.deleted.length ? [] : [{ hash: 'H', name: o.title, category: 'cineharbor-packs', added_on: Math.floor(Date.now() / 1000), progress: o.progress(), state: o.progress() >= 1 ? 'stalledUP' : 'downloading', content_path: '/p' }]),
      files: async () => [{ index: 0, name: 'S01/Show.S01E01.mkv' }, { index: 1, name: 'S01/Show.S01E02.mkv' }],
      setFilePriority: async () => {},
      deleteTorrents: async (h: string[]) => void o.deleted.push(h.join()),
    },
    sonarr: {
      get: async (path: string) => {
        if (path.startsWith('/episode?')) {
          const r = o.eps();
          if (r instanceof Error) throw r;
          return r;
        }
        return { status: o.cmd() };
      },
      post: async () => ({ id: 9 }),
    },
  }),
});

test('series pack: Sonarr not answering is never "nothing missing" — the pack is not deleted', async () => {
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const deleted: string[] = [];
  const title = 'Show.S01-S02.1080p';
  state.set('packs.series', [{ seriesId: 1, show: 'Show', title, mode: { kind: 'missing' }, at: Date.now() }]);
  const stop = startSeriesPacks(packStack({ title, progress: () => 0, eps: () => new Error('timeout'), deleted, cmd: () => 'started' }) as never, state as never, () => {}, 20);
  await new Promise((r) => setTimeout(r, 70));
  stop();
  assert.deepEqual(deleted, []);
  assert.equal((state.get('packs.series') as unknown[]).length, 1);
});

test('series pack: "imported" by Sonarr but episodes still missing — the files are kept, not deleted', async () => {
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const deleted: string[] = [];
  const title = 'Show.S01-S02.1080p';
  let p = 0;
  const logs: string[] = [];
  state.set('packs.series', [{ seriesId: 1, show: 'Show', title, mode: { kind: 'missing' }, at: Date.now() }]);
  const eps = () => [{ seasonNumber: 1, episodeNumber: 1, hasFile: false, airDateUtc: '1990-01-01' }, { seasonNumber: 1, episodeNumber: 2, hasFile: false, airDateUtc: '1990-01-08' }];
  const stop = startSeriesPacks(packStack({ title, progress: () => p, eps, deleted, cmd: () => 'completed' }) as never, state as never, (m) => logs.push(m), 20);
  await new Promise((r) => setTimeout(r, 50));
  p = 1;
  await new Promise((r) => setTimeout(r, 90));
  stop();
  assert.deepEqual(deleted, []);
  const jobs = state.get('packs.series') as { kept?: boolean }[];
  assert.equal(jobs[0].kept, true);
  assert.ok(logs.some((l) => /did not import 2 of 2/.test(l)));
});

test('series pack: two packs taken close together never claim each other’s torrent by guessing', async () => {
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const now = Math.floor(Date.now() / 1000);
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        torrents: async () => [
          { hash: 'A', name: 'renamed-a', category: 'cineharbor-packs', added_on: now, progress: 0, state: 'metaDL' },
          { hash: 'B', name: 'renamed-b', category: 'cineharbor-packs', added_on: now, progress: 0, state: 'metaDL' },
        ],
        files: async () => [],
      },
      sonarr: { get: async () => [] },
    }),
  };
  state.set('packs.series', [
    { seriesId: 1, show: 'One', title: 'One.S01-S03', mode: { kind: 'missing' }, at: Date.now() },
    { seriesId: 2, show: 'Two', title: 'Two.S01-S05', mode: { kind: 'missing' }, at: Date.now() },
  ]);
  const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
  await new Promise((r) => setTimeout(r, 50));
  stop();
  const jobs = state.get('packs.series') as { hash?: string }[];
  assert.deepEqual(jobs.map((j) => j.hash), [undefined, undefined]);
});

// The real store hands out a fresh copy on every read: a change kept only in a round's own copy is lost.
const copyState = () => {
  const mem = new Map<string, string>();
  return { get: <T>(k: string) => (mem.has(k) ? (JSON.parse(mem.get(k)!) as T) : null), set: (k: string, v: unknown) => void mem.set(k, JSON.stringify(v)) };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('a DVD-quality pack: when Sonarr does not answer in the DVD step, nothing is imported yet; the show is switched to DVD first on a later round', async () => {
  for (const failing of ['/series/1', '/qualityprofile']) {
    const state = copyState();
    const calls: string[] = [];
    let failed = false;
    const title = 'Show.S01-S02.DVDRip.XviD';
    const stack = {
      status: async () => ({ phase: 'ready' }),
      engines: () => ({
        qbit: {
          torrents: async () => [{ hash: 'd', name: title, category: 'cineharbor-packs', added_on: Math.floor(Date.now() / 1000), progress: 1, state: 'stalledUP', content_path: `/data/downloads/packs/${title}` }],
          deleteTorrents: async () => {},
        },
        sonarr: {
          get: async (p: string) => {
            if (p === failing && !failed) {
              failed = true; // one slow answer; Sonarr is fine afterwards
              throw new Error('timeout');
            }
            if (p === '/series/1') return { id: 1, qualityProfileId: 1 };
            if (p === '/qualityprofile') return [{ id: 1, name: 'CineHarbor' }, { id: 2, name: 'CineHarbor + DVD' }];
            if (p.startsWith('/command/')) return { status: 'started' };
            throw new Error(p);
          },
          post: async (_p: string, b: { name: string }) => (calls.push(`post ${b.name}`), { id: 9 }),
          put: async (p: string, b: { qualityProfileId: number }) => void calls.push(`put ${p} ${b.qualityProfileId}`),
        },
      }),
    };
    state.set('packs.series', [{ seriesId: 1, show: 'Show', title, mode: { kind: 'missing' }, at: Date.now(), hash: 'd', selected: true, wantedEps: ['1:1'] }]);
    const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
    await sleep(120);
    stop();
    assert.deepEqual(calls, ['put /series/1 2', 'post DownloadedEpisodesScan'], `failing ${failing}`);
    assert.equal(state.get<{ sdReady?: boolean }[]>('packs.series')![0].sdReady, true);
  }
});

test('a whole-show pack taken "everything" whose file names do not name their episode is kept after the import, never deleted on an empty check', async () => {
  const state = copyState();
  const deleted: string[] = [];
  const logs: string[] = [];
  const title = 'Show Complete Series DVDRip';
  let progress = 0;
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        torrents: async () => [{ hash: 'a', name: title, category: 'cineharbor-packs', added_on: Math.floor(Date.now() / 1000), progress, state: progress >= 1 ? 'stalledUP' : 'downloading', content_path: `/data/downloads/packs/${title}` }],
        files: async () => [{ index: 0, name: `${title}/Season 1/01 - Pilot.avi` }, { index: 1, name: `${title}/Season 1/Show.S01E02.avi` }],
        setFilePriority: async () => {},
        deleteTorrents: async (h: string[], f: boolean) => void deleted.push(`${h.join()}:${f}`),
      },
      sonarr: {
        get: async (p: string) => {
          if (p.startsWith('/series/')) return { qualityProfileId: 2 };
          if (p === '/qualityprofile') return [{ id: 2, name: 'CineHarbor + DVD' }];
          if (p.startsWith('/command/')) return { status: 'completed' };
          // Only the file that names its episode was imported.
          if (p.startsWith('/episode')) return [{ seasonNumber: 1, episodeNumber: 1, hasFile: false, airDateUtc: '1990-01-01' }, { seasonNumber: 1, episodeNumber: 2, hasFile: progress >= 1, airDateUtc: '1990-01-08' }];
          throw new Error(p);
        },
        post: async () => ({ id: 3 }),
      },
    }),
  };
  state.set('packs.series', [{ seriesId: 1, show: 'Show', title, mode: { kind: 'all' }, at: Date.now() }]);
  const stop = startSeriesPacks(stack as never, state as never, (m) => void logs.push(m), 20);
  await sleep(60);
  progress = 1;
  await sleep(100);
  stop();
  assert.deepEqual(deleted, []);
  assert.equal(state.get<{ kept?: boolean }[]>('packs.series')![0].kept, true);
  assert.ok(logs.some((l) => /1 of the pack's files do not say which episode/.test(l)), logs.join(' | '));
});

test('an import cut short (Sonarr restarted: the command is "orphaned") is asked for once more; when it brings the rest, the pack is removed', async () => {
  const state = copyState();
  const deleted: string[] = [];
  const posted: string[] = [];
  let imported = false;
  const title = 'Show.S01-S02.1080p';
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        torrents: async () => (deleted.length ? [] : [{ hash: 'a', name: title, category: 'cineharbor-packs', tracker: 'udp://open/a', added_on: Math.floor(Date.now() / 1000), progress: 1, state: 'stalledUP', content_path: `/data/downloads/packs/${title}` }]),
        deleteTorrents: async (h: string[], f: boolean) => void deleted.push(`${h.join()}:${f}`),
      },
      sonarr: {
        get: async (p: string) => {
          if (p === '/command/9') return { status: 'orphaned' };
          if (p.startsWith('/command/')) return { status: 'completed' };
          if (p.startsWith('/episode')) return [{ seasonNumber: 1, episodeNumber: 1, hasFile: true }, { seasonNumber: 2, episodeNumber: 1, hasFile: imported }];
          throw new Error(p);
        },
        post: async (_p: string, b: { name: string }) => {
          posted.push(b.name);
          imported = true; // the fresh scan imports the rest
          return { id: 10 };
        },
      },
    }),
  };
  // Importing for a minute when Sonarr restarted.
  state.set('packs.series', [{ seriesId: 1, show: 'Show', title, mode: { kind: 'missing' }, at: Date.now() - 3_600_000, hash: 'a', selected: true, wantedEps: ['1:1', '2:1'], unparsed: 0, commandId: 9, scanAt: Date.now() - 60_000 }]);
  const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
  await sleep(200);
  stop();
  assert.deepEqual(posted, ['DownloadedEpisodesScan']);
  assert.deepEqual(deleted, ['a:true']);
  assert.deepEqual(state.get('packs.series'), []);
});

test('a whole-show pack remembers its torrent when it is taken (magnet, hex or base32, or .torrent), so two packs taken close together are each followed, whatever their torrents are named', async () => {
  const state = copyState();
  const added: string[] = [];
  const stack = {
    engines: () => ({
      prowlarr: { baseUrl: 'http://localhost:9696' },
      qbit: {
        createCategory: async () => {},
        addTorrentUrl: async (u: string) => void added.push(u),
        addTorrentFile: async (_b: Buffer, name: string) => void added.push(name),
      },
    }),
  };
  const info = 'd6:lengthi5e4:name25:Gamma.Complete.Series.mkv12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae';
  const file = Buffer.from(`d8:announce14:http://x/annce4:info${info}e`, 'latin1');
  const gamma = createHash('sha1').update(Buffer.from(info, 'latin1')).digest('hex');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(new Uint8Array(file), { status: 200 })) as typeof fetch;
  const r = (title: string, more: Partial<PackResult>): PackResult => ({ guid: title, indexerId: 1, indexer: 'Public', title, size: 1, seeders: 9, seasons: 'all', sd: false, ...more });
  try {
    await takeSeriesPack(stack as never, state as never, r('Alpha.S01-S06.1080p', { magnetUrl: `magnet:?xt=urn:btih:${'AB'.repeat(20)}&dn=x` }), 1, 'Alpha', { kind: 'missing' });
    // base32 of twenty 0xff bytes
    await takeSeriesPack(stack as never, state as never, r('Beta.S01-S04.720p', { magnetUrl: `magnet:?dn=y&xt=urn:btih:${'7'.repeat(32)}` }), 2, 'Beta', { kind: 'missing' });
    await takeSeriesPack(stack as never, state as never, r('Gamma.Complete.Series', { downloadUrl: 'http://prowlarr:9696/dl/1' }), 3, 'Gamma', { kind: 'all' });
    // The same pack taken twice is followed once.
    await takeSeriesPack(stack as never, state as never, r('Alpha.S01-S06.1080p', { magnetUrl: `magnet:?xt=urn:btih:${'ab'.repeat(20)}` }), 1, 'Alpha', { kind: 'missing' });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(added.length, 4);
  const jobs = state.get<{ show: string; hash?: string }[]>('packs.series')!;
  assert.deepEqual(jobs.map((j) => [j.show, j.hash]), [['Alpha', 'ab'.repeat(20)], ['Beta', 'f'.repeat(40)], ['Gamma', gamma]]);

  // The torrents carry other names than the releases: each job still follows its own.
  const torrents = [
    { hash: 'f'.repeat(40), name: 'beta-s1-s4-x265', category: 'cineharbor-packs', added_on: Math.floor(Date.now() / 1000), progress: 0.2, state: 'downloading' },
    { hash: 'ab'.repeat(20), name: 'Alpha Complete Collection', category: 'cineharbor-packs', added_on: Math.floor(Date.now() / 1000), progress: 0.3, state: 'downloading' },
    { hash: gamma, name: 'gamma', category: 'cineharbor-packs', added_on: Math.floor(Date.now() / 1000), progress: 0.1, state: 'downloading' },
  ];
  const round = { status: async () => ({ phase: 'ready' }), engines: () => ({ qbit: { torrents: async () => torrents, files: async () => [] }, sonarr: { get: async () => [] } }) };
  const stop = startSeriesPacks(round as never, state as never, () => {}, 20);
  await sleep(60);
  stop();
  assert.deepEqual(state.get<{ show: string; hash?: string }[]>('packs.series')!.map((j) => [j.show, j.hash]), [['Alpha', 'ab'.repeat(20)], ['Beta', 'f'.repeat(40)], ['Gamma', gamma]]);
});

test('a followed pack missing from one qBittorrent listing (qBittorrent still loading after its own restart) is still followed; one gone for 10 minutes is let go', async () => {
  const t = { hash: 'h', name: 'Show.S01-S03.1080p', category: 'cineharbor-packs', added_on: Math.floor(Date.now() / 1000) - 3600, progress: 0.4, state: 'downloading' };
  const other = { hash: 'o', name: 'Other.S01E01', category: 'tv', added_on: 0, progress: 1, state: 'stalledUP' };
  // An empty listing, then one with only another torrent, then the pack is back.
  for (const first of [[], [other]]) {
    const state = copyState();
    let calls = 0;
    const stack = {
      status: async () => ({ phase: 'ready' }),
      engines: () => ({
        qbit: { torrents: async () => (++calls === 1 ? first : [other, t]), files: async () => [{ index: 0, name: 'Show.S01E01.mkv' }], setFilePriority: async () => {}, deleteTorrents: async () => {} },
        sonarr: { get: async () => [{ seasonNumber: 1, episodeNumber: 1, hasFile: false, airDateUtc: '2001-01-01' }] },
      }),
    };
    state.set('packs.series', [{ seriesId: 1, show: 'Show', title: t.name, mode: { kind: 'missing' }, hash: 'h', selected: true, wantedEps: ['1:1'], at: Date.now() - 3_600_000 }]);
    const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
    await sleep(90);
    stop();
    const jobs = state.get<{ missingSince?: number }[]>('packs.series')!;
    assert.equal(jobs.length, 1, `listing ${JSON.stringify(first)}: read ${calls} times`);
    assert.equal(jobs[0].missingSince, undefined);
  }
  const state = copyState();
  const logs: string[] = [];
  const stack = { status: async () => ({ phase: 'ready' }), engines: () => ({ qbit: { torrents: async () => [other] } }) };
  state.set('packs.series', [{ seriesId: 1, show: 'Show', title: t.name, mode: { kind: 'missing' }, hash: 'h', selected: true, at: Date.now() - 3_600_000, missingSince: Date.now() - 11 * 60_000 }]);
  const stop = startSeriesPacks(stack as never, state as never, (m) => void logs.push(m), 20);
  await sleep(50);
  stop();
  assert.deepEqual(state.get('packs.series'), []);
  assert.ok(logs.some((l) => /no longer in qBittorrent/.test(l)));
});

test('one pack round at a time, also when the engines\' status is slow to answer (Docker after the Mac wakes up)', async () => {
  const { startPartialPacks } = await import('../src/engines/partialpack.ts');
  for (const start of [startSeriesPacks, startPartialPacks]) {
    const state = copyState();
    let inside = 0;
    let most = 0;
    let rounds = 0;
    const stack = {
      status: async () => {
        await sleep(50); // longer than the round period
        return { phase: 'ready' };
      },
      engines: () => ({
        qbit: {
          torrents: async () => {
            rounds++;
            most = Math.max(most, ++inside);
            await sleep(30);
            inside--;
            return [];
          },
        },
      }),
    };
    state.set('packs.series', [{ seriesId: 1, show: 'Show', title: 'Show.S01-S02', mode: { kind: 'missing' }, at: Date.now() }]);
    state.set('packs.partial', [{ title: 'Show.S01', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() }]);
    const stop = start(stack as never, state as never, () => {}, 10);
    await sleep(300);
    stop();
    await sleep(100);
    assert.ok(rounds >= 2, `${rounds} rounds`);
    assert.equal(most, 1);
  }
});

test('one pack qBittorrent refuses to set up does not lose the progress the round made on the others', async () => {
  const state = copyState();
  const now = Math.floor(Date.now() / 1000);
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        torrents: async () => [
          { hash: 'a', name: 'One.S01-S02', category: 'cineharbor-packs', added_on: now, progress: 0, state: 'downloading' },
          { hash: 'b', name: 'Two.S01-S02', category: 'cineharbor-packs', added_on: now, progress: 0, state: 'downloading' },
        ],
        files: async (h: string) => [{ index: 0, name: `${h}/X.S01E01.mkv` }],
        setFilePriority: async (h: string) => {
          if (h === 'b') throw new Error('qBittorrent timeout');
        },
      },
      sonarr: { get: async () => [{ seasonNumber: 1, episodeNumber: 1, hasFile: false, airDateUtc: '2001-01-01' }] },
    }),
  };
  state.set('packs.series', [
    { seriesId: 1, show: 'One', title: 'One.S01-S02', mode: { kind: 'missing' }, hash: 'a', at: Date.now() },
    { seriesId: 2, show: 'Two', title: 'Two.S01-S02', mode: { kind: 'missing' }, hash: 'b', at: Date.now() },
  ]);
  const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
  await sleep(70);
  stop();
  const jobs = state.get<{ hash: string; selected?: boolean }[]>('packs.series')!;
  assert.deepEqual(jobs.map((j) => [j.hash, !!j.selected]), [['a', true], ['b', false]]);
});

test('one-episode packs: one pack qBittorrent refuses to set up does not lose the progress the round made on the others', async () => {
  const { startPartialPacks } = await import('../src/engines/partialpack.ts');
  const state = copyState();
  const now = Math.floor(Date.now() / 1000);
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        torrents: async () => [{ hash: 'a', name: 'One.S01', added_on: now, progress: 0, state: 'downloading' }, { hash: 'b', name: 'Two.S01', added_on: now, progress: 0, state: 'downloading' }],
        files: async () => [{ index: 0, name: 'X.S01E01.mkv' }, { index: 1, name: 'X.S01E02.mkv' }],
        setFilePriority: async (h: string) => {
          if (h === 'b') throw new Error('qBittorrent timeout');
        },
      },
      sonarr: { get: async () => ({ hasFile: false, episodeFileId: 0 }) },
    }),
  };
  state.set('packs.partial', [
    { title: 'One.S01', seriesId: 1, episodeId: 11, season: 1, episode: 1, at: Date.now(), hash: 'a' },
    { title: 'Two.S01', seriesId: 2, episodeId: 21, season: 1, episode: 1, at: Date.now(), hash: 'b' },
  ]);
  const stop = startPartialPacks(stack as never, state as never, () => {}, 20);
  await sleep(70);
  stop();
  const jobs = state.get<{ hash: string; selected?: boolean }[]>('packs.partial')!;
  assert.deepEqual(jobs.map((j) => [j.hash, !!j.selected]), [['a', true], ['b', false]]);
});

test('a pack cancelled on Home while a round runs stays cancelled: the round does not write its old copy back', async () => {
  const state = copyState();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered = false;
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        torrents: async () => [{ hash: 'c', name: 'Show.S01-S02', category: 'cineharbor-packs', added_on: Math.floor(Date.now() / 1000), progress: 0.2, state: 'downloading' }],
        files: async () => [{ index: 0, name: 'Show.S01E01.mkv' }],
      },
      sonarr: {
        get: async () => {
          entered = true;
          await gate; // Sonarr slow (up to 60 s)
          return null;
        },
      },
    }),
  };
  state.set('packs.series', [{ seriesId: 1, show: 'Show', title: 'Show.S01-S02', mode: { kind: 'missing' }, hash: 'c', at: Date.now() }]);
  const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
  try {
    while (!entered) await sleep(5);
    // Cancel on Home: the job is taken out of the list.
    state.set('packs.series', []);
    release();
    await sleep(30);
  } finally {
    stop();
  }
  assert.deepEqual(state.get('packs.series'), []);
});

test('an empty qBittorrent listing decides nothing at first; one that stays empty for half an hour lets the followed packs go', async () => {
  const job = (missingSince?: number) => ({ seriesId: 1, show: 'Show', title: 'Show.S01-S03.1080p', mode: { kind: 'missing' }, hash: 'h', selected: true, at: Date.now() - 3 * 3_600_000, ...(missingSince ? { missingSince } : {}) });
  // The owner removed every torrent in qBittorrent's own page: its list stays empty for good.
  const stack = { status: async () => ({ phase: 'ready' }), engines: () => ({ qbit: { torrents: async () => [] } }) };
  const run = async (first: ReturnType<typeof job>) => {
    const state = copyState();
    const logs: string[] = [];
    state.set('packs.series', [first]);
    const stop = startSeriesPacks(stack as never, state as never, (m) => void logs.push(m), 20);
    await sleep(70);
    stop();
    return { jobs: state.get<{ missingSince?: number }[]>('packs.series')!, logs };
  };
  // The first empty listings: still followed, and the time it went missing is noted.
  const fresh = await run(job());
  assert.equal(fresh.jobs.length, 1);
  assert.ok(fresh.jobs[0].missingSince, 'nothing counts the empty listings, so the pack would be followed for ever');
  // Ten minutes are not enough for an EMPTY listing (qBittorrent can take long to load a big list).
  assert.equal((await run(job(Date.now() - 11 * 60_000))).jobs.length, 1);
  // Half an hour of empty listings is real.
  const gone = await run(job(Date.now() - 31 * 60_000));
  assert.deepEqual(gone.jobs, []);
  assert.equal(gone.logs.filter((l) => /no longer in qBittorrent/.test(l)).length, 1);
});

test('a DVD-quality pack whose show cannot be switched to DVD quality says so once in the log, and goes on trying', async () => {
  const state = copyState();
  const logs: string[] = [];
  const title = 'Show.S01-S02.DVDRip.XviD';
  let asked = 0;
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: { torrents: async () => [{ hash: 'd', name: title, category: 'cineharbor-packs', tracker: 'udp://open/a', added_on: Math.floor(Date.now() / 1000), progress: 1, state: 'stalledUP', content_path: `/data/downloads/packs/${title}` }], deleteTorrents: async () => {} },
      sonarr: {
        get: async (p: string) => {
          if (p === '/series/1') return { id: 1, qualityProfileId: 1 };
          // The DVD profile is missing (the engines were set up by an older version): the switch fails every round.
          if (p === '/qualityprofile') return (asked++, [{ id: 1, name: 'CineHarbor' }]);
          throw new Error(p);
        },
        post: async () => ({ id: 9 }),
        put: async () => {},
      },
    }),
  };
  state.set('packs.series', [{ seriesId: 1, show: 'Show', title, mode: { kind: 'missing' }, at: Date.now(), hash: 'd', selected: true, wantedEps: ['1:1'] }]);
  const stop = startSeriesPacks(stack as never, state as never, (m) => void logs.push(m), 20);
  // Until four rounds have asked, five seconds at most: a fixed 120 ms held only two rounds on a busy machine.
  for (const end = Date.now() + 5_000; asked < 4 && Date.now() < end; ) await sleep(10);
  stop();
  assert.ok(asked >= 4, `asked ${asked} times: the round must go on trying`);
  assert.equal(logs.filter((l) => /DVD/.test(l) && /waits|cannot|could not/.test(l)).length, 1, `the owner sees a pack at 100% that is never imported, and the log says: ${JSON.stringify(logs)}`);
  assert.equal(state.get<unknown[]>('packs.series')!.length, 1);
});

// A public whole-show pack (Show.S01-S02) that brings 1:1, 1:2, 2:1 and 2:2, with singles in Sonarr's queue
// beside it. `torrents` is what qBittorrent lists (the pack is added to it); `queue` what Sonarr's queue holds.
type Single = { id: number; seriesId?: number; ep: [number, number]; hash: string; indexer?: string };
function singlesStack(o: {
  singles: () => Single[];
  torrents: () => { hash: string; state: string; progress: number; dlspeed?: number; tracker?: string }[];
  queue?: () => unknown;
  trackers?: (h: string) => Promise<string[]>;
  prefix: string;
}) {
  const deleted: string[] = [];
  let queueReads = 0;
  const pack = { hash: `${o.prefix}pack`, name: 'Show.S01-S02.1080p', category: 'cineharbor-packs', tracker: 'udp://open/a', added_on: Math.floor(Date.now() / 1000), progress: 0.3, state: 'downloading', dlspeed: 900_000, num_complete: 40 };
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      qbit: {
        torrents: async () => [pack, ...o.torrents().map((t) => ({ category: 'tv', added_on: 0, num_complete: 1, dlspeed: 0, tracker: 'udp://open/a', ...t }))],
        trackers: o.trackers ?? (async () => []),
        files: async () => ['S01/Show.S01E01.mkv', 'S01/Show.S01E02.mkv', 'S02/Show.S02E01.mkv', 'S02/Show.S02E02.mkv'].map((name, index) => ({ index, name })),
        setFilePriority: async () => {},
        deleteTorrents: async () => {},
      },
      sonarr: {
        get: async (p: string) => {
          if (p.startsWith('/queue')) {
            queueReads++;
            const r = o.queue?.();
            if (r instanceof Error) throw r;
            return { records: o.singles().map((s) => ({ id: s.id, seriesId: s.seriesId ?? 1, episodeId: 1000 + s.id, episode: { seasonNumber: s.ep[0], episodeNumber: s.ep[1] }, seasonNumber: s.ep[0], downloadId: s.hash.toUpperCase(), indexer: s.indexer ?? 'SomePublic' })) };
          }
          if (p.startsWith('/episode?')) return [[1, 1], [1, 2], [1, 3], [2, 1], [2, 2]].map(([s, e]) => ({ seasonNumber: s, episodeNumber: e, hasFile: s === 1 && e === 3, airDateUtc: '1995-01-01' }));
          throw new Error(p);
        },
        post: async () => ({ id: 9 }),
        delete: async (p: string) => void deleted.push(p),
      },
    }),
  };
  return { stack, deleted, queueReads: () => queueReads, packHash: pack.hash };
}
const dropOf = (id: number) => `/queue/${id}?removeFromClient=true&blocklist=false&skipRedownload=true`;
const publicJob = (packHash: string, more: Record<string, unknown> = {}) => ({ seriesId: 1, show: 'Show', title: 'Show.S01-S02.1080p', mode: { kind: 'missing' }, hash: packHash, at: Date.now(), ...more });

test('a public whole-show pack drops the stuck single episodes it brings from Sonarr\'s queue; the moving ones, and a stuck pack in the queue, stay', async () => {
  const state = copyState();
  const logs: string[] = [];
  const singles: Single[] = [
    { id: 11, ep: [1, 1], hash: 'fa' }, // stalled: goes
    { id: 12, ep: [1, 2], hash: 'fb' }, // moving fast: stays
    { id: 13, ep: [2, 1], hash: 'fc' }, // waiting in line: goes
    { id: 14, ep: [2, 2], hash: 'fp' }, // a season pack in the queue (two records share its torrent): stays
    { id: 15, ep: [2, 3], hash: 'fp' },
  ];
  const torrents = () => [
    { hash: 'fa', state: 'stalledDL', progress: 0.05 },
    { hash: 'fb', state: 'downloading', progress: 0.2, dlspeed: 3_000_000 },
    { hash: 'fc', state: 'queuedDL', progress: 0 },
    { hash: 'fp', state: 'stalledDL', progress: 0.01 },
  ];
  const { stack, deleted, packHash } = singlesStack({ singles: () => singles, torrents, prefix: 'f' });
  state.set('packs.series', [publicJob(packHash)]);
  const stop = startSeriesPacks(stack as never, state as never, (m) => void logs.push(m), 20);
  try {
    await sleep(80);
    assert.deepEqual(deleted, [dropOf(11), dropOf(13)]);
    assert.equal(logs.filter((l) => /2 stuck single episodes/.test(l) && /Show\.S01-S02\.1080p/.test(l)).length, 1, logs.join(' | '));
  } finally {
    stop();
  }
});

test('a public whole-show pack leaves alone the stuck singles of episodes it does not bring, and those of other shows', async () => {
  const state = copyState();
  const singles: Single[] = [
    { id: 21, ep: [1, 3], hash: 'ga' }, // the pack has no file for it
    { id: 22, ep: [3, 1], hash: 'gb' }, // a season the pack does not hold
    { id: 23, seriesId: 2, ep: [1, 1], hash: 'gc' }, // another show's S01E01
    { id: 24, ep: [1, 1], hash: 'gd' }, // the pack brings it: goes
  ];
  const torrents = () => ['ga', 'gb', 'gc', 'gd'].map((hash) => ({ hash, state: 'stalledDL', progress: 0.02 }));
  const { stack, deleted, packHash } = singlesStack({ singles: () => singles, torrents, prefix: 'g' });
  state.set('packs.series', [publicJob(packHash)]);
  const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
  try {
    await sleep(80);
    assert.deepEqual(deleted, [dropOf(24)]);
  } finally {
    stop();
  }
});

test('a public whole-show pack drops no single while downloads are slowed for a viewing, paused, or "new only" is on, and tries again once they are not', async () => {
  const holds: [string, (s: ReturnType<typeof copyState>) => void][] = [
    ['slowed for a viewing', (s) => s.set('viewing.slow', { at: Date.now(), prevUp: 10240, prevDl: 10240 })],
    ['a viewing that ended a minute ago', (s) => s.set('viewing.state', { on: false, since: null, endedAt: Date.now() - 60_000 })],
    ['downloads paused', (s) => s.set('downloads.paused', { at: new Date().toISOString() })],
    ['new only', (s) => s.set('downloads.newOnly', { at: new Date().toISOString(), mode: 'new', finish: [], held: [], allow: [] })],
  ];
  for (const [what, hold] of holds) {
    const state = copyState();
    hold(state);
    const singles: Single[] = [{ id: 41, ep: [1, 1], hash: 'ia' }];
    const { stack, deleted, packHash } = singlesStack({ singles: () => singles, torrents: () => [{ hash: 'ia', state: 'stalledDL', progress: 0.02 }], prefix: 'i' });
    state.set('packs.series', [publicJob(packHash)]);
    const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
    try {
      await sleep(70);
      assert.deepEqual(deleted, [], what);
      // The hold is over: the next round makes the pass.
      for (const k of ['viewing.slow', 'viewing.state', 'downloads.paused', 'downloads.newOnly']) state.set(k, null);
      await sleep(70);
      assert.deepEqual(deleted, [dropOf(41)], what);
    } finally {
      stop();
    }
  }
});

test('a public whole-show pack drops no single when Sonarr\'s queue cannot be read, and tries again on a later round', async () => {
  const state = copyState();
  let fail = true;
  const singles: Single[] = [{ id: 51, ep: [1, 1], hash: 'ja' }];
  const { stack, deleted, packHash } = singlesStack({ singles: () => singles, torrents: () => [{ hash: 'ja', state: 'stalledDL', progress: 0.02 }], queue: () => (fail ? new Error('timeout') : undefined), prefix: 'j' });
  state.set('packs.series', [publicJob(packHash)]);
  const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
  try {
    await sleep(70);
    assert.deepEqual(deleted, []);
    fail = false;
    await sleep(70);
    assert.deepEqual(deleted, [dropOf(51)]);
  } finally {
    stop();
  }
});

test('a public whole-show pack lets go of its stuck singles once only: a single stuck later is left to Sonarr', async () => {
  const state = copyState();
  const singles: Single[] = [{ id: 61, ep: [1, 1], hash: 'ka' }];
  const { stack, deleted, packHash, queueReads } = singlesStack({ singles: () => singles, torrents: () => singles.map((s) => ({ hash: s.hash, state: 'stalledDL', progress: 0.02 })), prefix: 'k' });
  state.set('packs.series', [publicJob(packHash)]);
  const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
  try {
    await sleep(70);
    assert.deepEqual(deleted, [dropOf(61)]);
    const reads = queueReads();
    // Sonarr grabs the episode again, and it gets stuck too.
    singles.splice(0, 1, { id: 62, ep: [1, 1], hash: 'kb' });
    await sleep(70);
    assert.deepEqual(deleted, [dropOf(61)]);
    assert.equal(queueReads(), reads, 'the queue is not read again for a pass already made');
  } finally {
    stop();
  }
});

test('a public whole-show pack tries again next round to drop a single Sonarr refused to take off its queue, or one left when a viewing began during the deletes', async () => {
  for (const what of ['refused', 'viewing'] as const) {
    const state = copyState();
    const singles: Single[] = [{ id: 81, ep: [1, 1], hash: `m${what}a` }, { id: 82, ep: [1, 2], hash: `m${what}b` }];
    const { stack, deleted, packHash } = singlesStack({ singles: () => singles.filter((s) => !deleted.includes(dropOf(s.id))), torrents: () => singles.map((s) => ({ hash: s.hash, state: 'stalledDL', progress: 0.02 })), prefix: `m${what}` });
    let first = true;
    const asked: string[] = [];
    const engines = stack.engines;
    stack.engines = () => {
      const e = engines();
      const del = e.sonarr.delete;
      e.sonarr.delete = async (p: string) => {
        asked.push(p);
        if (first) {
          first = false;
          if (what === 'refused') throw new Error('Sonarr: 500');
          await del(p);
          state.set('viewing.slow', { at: Date.now(), prevUp: 10240, prevDl: 10240 });
          return;
        }
        await del(p);
      };
      return e;
    };
    state.set('packs.series', [publicJob(packHash)]);
    const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
    try {
      await sleep(70);
      if (what === 'viewing') {
        assert.deepEqual(deleted, [dropOf(81)], 'no delete after the viewing began');
        assert.equal(state.get<{ singlesFreed?: boolean }[]>('packs.series')![0].singlesFreed, undefined, 'a pass cut short is not done');
        state.set('viewing.slow', null);
        await sleep(70);
      }
      assert.deepEqual([...deleted].sort(), [dropOf(81), dropOf(82)], what);
      // The refused one asked again on a later round; the one that went is not asked again.
      if (what === 'refused') assert.deepEqual(asked, [dropOf(81), dropOf(82), dropOf(81)]);
      assert.equal(state.get<{ singlesFreed?: boolean }[]>('packs.series')![0].singlesFreed, true, what);
    } finally {
      stop();
    }
  }
});

test('a kept public whole-show pack drops no single: the singles may be the only way left to the episodes it did not bring', async () => {
  const state = copyState();
  // The same round also follows a public pack of another show that is not kept: its stuck single goes, so the
  // pass runs here and only the kept job's own rule keeps the first single.
  const singles: Single[] = [{ id: 91, ep: [1, 1], hash: 'na' }, { id: 92, seriesId: 2, ep: [1, 1], hash: 'nb' }];
  const other = { hash: 'npack2', name: 'Other.S01-S02.1080p', category: 'cineharbor-packs', state: 'downloading', progress: 0.3, dlspeed: 900_000 };
  const { stack, deleted, packHash } = singlesStack({ singles: () => singles, torrents: () => [{ hash: 'na', state: 'stalledDL', progress: 0.02 }, { hash: 'nb', state: 'stalledDL', progress: 0.02 }, other], prefix: 'n' });
  state.set('packs.series', [
    publicJob(packHash, { selected: true, wantedEps: ['1:1'], unparsed: 0, kept: true, checkedAt: Date.now() }),
    publicJob(other.hash, { seriesId: 2, show: 'Other', title: other.name }),
  ]);
  const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
  try {
    await sleep(80);
    assert.deepEqual(deleted, [dropOf(92)]);
  } finally {
    stop();
  }
});

test('a whole-show pack cancelled on Home while the pass reads Sonarr\'s queue, or between two of its deletes, drops no more singles', async () => {
  // While Sonarr's queue is read (up to two minutes when Sonarr is slow): the cancel route deletes the torrent
  // and removes the job. Neither copy would come if the single went too.
  {
    const state = copyState();
    const singles: Single[] = [{ id: 101, ep: [1, 1], hash: 'oa' }];
    const { stack, deleted, packHash } = singlesStack({ singles: () => singles, torrents: () => [{ hash: 'oa', state: 'stalledDL', progress: 0.02 }], queue: () => void state.set('packs.series', []), prefix: 'o' });
    state.set('packs.series', [publicJob(packHash)]);
    const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
    try {
      await sleep(60);
    } finally {
      stop();
    }
    assert.deepEqual(state.get('packs.series'), []);
    assert.deepEqual(deleted, [], 'cancelled during the queue read');
  }
  // During the first delete.
  {
    const state = copyState();
    const singles: Single[] = [{ id: 102, ep: [1, 1], hash: 'pa' }, { id: 103, ep: [1, 2], hash: 'pb' }];
    const { stack, deleted, packHash } = singlesStack({ singles: () => singles, torrents: () => singles.map((s) => ({ hash: s.hash, state: 'stalledDL', progress: 0.02 })), prefix: 'p' });
    const engines = stack.engines;
    stack.engines = () => {
      const e = engines();
      const del = e.sonarr.delete;
      e.sonarr.delete = async (p: string) => {
        await del(p);
        state.set('packs.series', []);
      };
      return e;
    };
    state.set('packs.series', [publicJob(packHash)]);
    const stop = startSeriesPacks(stack as never, state as never, () => {}, 20);
    try {
      await sleep(60);
    } finally {
      stop();
    }
    assert.deepEqual(deleted, [dropOf(102)], 'cancelled during the first delete: the second single stays');
  }
});
