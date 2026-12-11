import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Canary, CANARY_KEY, CANARY_WAIT_KEY, canaryBroken, canaryWords, importLine, routingLine, type CanaryRecord, type CanaryWait } from '../src/system/canary.ts';
import { addMovie, setCanaryClaim } from '../src/engines/library.ts';
import { PROFILE_NAME } from '../src/engines/provision.ts';
import { STAGE_CLOCK } from '../src/system/stageclock.ts';

const H = 3_600_000;
const DAY = 24 * H;

const T0 = Date.parse('2026-12-02T10:00:00Z');

type Movie = { id: number; title: string; path: string; added: string; tmdbId?: number; monitored?: boolean; hasFile?: boolean; isAvailable?: boolean; tags?: number[]; movieFile?: { path: string } };

/** A made-up Radarr (its films, queue and tags) and qBittorrent's list. */
function world() {
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null), set: (k: string, v: unknown) => void (v === null ? mem.delete(k) : mem.set(k, structuredClone(v))) };
  const movies: Movie[] = [
    { id: 1, title: 'Has A File', path: '/data/Movies/Has A File (2015)', added: '2015-01-01T00:00:00Z', hasFile: true },
    { id: 2, title: 'Queued Already', path: '/data/Movies/Queued Already (2016)', added: '2016-01-01T00:00:00Z' },
    { id: 3, title: 'Not Wanted', path: '/data/Movies/Not Wanted (2016)', added: '2016-02-01T00:00:00Z', monitored: false },
    { id: 4, title: 'On Another Disk', path: '/disks/fast-ssd/Movies/On Another Disk (2016)', added: '2016-03-01T00:00:00Z' },
    { id: 5, title: 'Paper Lantern', path: '/data/Movies/Paper Lantern (2017)', added: '2017-05-01T00:00:00Z', tags: [7] },
    { id: 6, title: 'Copper Field', path: '/data/Movies/Copper Field (2019)', added: '2019-05-01T00:00:00Z' },
    { id: 11, title: 'Glass Harbor', path: '/data/Movies/Glass Harbor (2010)', added: '2010-01-01T00:00:00Z' },
    { id: 12, title: 'Salt Road', path: '/data/Movies/Salt Road (2011)', added: '2011-01-01T00:00:00Z' },
    { id: 13, title: 'Quiet Orchard', path: '/data/Movies/Quiet Orchard (2012)', added: '2012-01-01T00:00:00Z' },
    { id: 14, title: 'Iron Kite', path: '/data/Movies/Iron Kite (2013)', added: '2013-01-01T00:00:00Z' },
  ];
  // What the engine's search finds for each film (a public site by default); 'silent': the search does not answer.
  const releases = new Map<number, Record<string, unknown>[] | 'silent'>();
  const found = (id: number) => releases.get(id) ?? [{ guid: `open-${id}`, indexerId: 2, indexer: 'Open Bay', title: `Film ${id} 1080p`, seeders: 14, protocol: 'torrent', approved: true }];
  const grabs: { guid: string; indexerId: number }[] = [];
  const searches: number[] = [];
  const queue: { movieId: number; downloadClient?: string; downloadId?: string }[] = [{ movieId: 2, downloadClient: 'CineHarbor qBittorrent', downloadId: 'Q2' }];
  const rows: { hash: string; category: string; save_path: string; auto_tmm: boolean }[] = [];
  const puts: { path: string; body: Movie }[] = [];
  const commands: unknown[] = [];
  const adds: { root: string; tags: number[]; search: boolean }[] = [];
  const closed: string[] = [];
  const clock = { t: T0 };
  const w2 = { quiet: null as string | null, ready: true, silentMovies: false };
  const logs: string[] = [];
  const limits = new Map<string, number | undefined>();
  const radarr = {
    get: async <T>(p: string, ms?: number): Promise<T> => {
      limits.set(p, ms);
      if (p === '/movie') {
        if (w2.silentMovies) throw new Error('timed out');
        return structuredClone(movies) as T;
      }
      if (p === '/qualityprofile') return [{ id: 1, name: PROFILE_NAME }] as T;
      const byTmdb = /^\/movie\?tmdbId=(\d+)$/.exec(p);
      if (byTmdb) return structuredClone(movies.filter((m) => m.tmdbId === Number(byTmdb[1]))) as T;
      const lookup = /^\/movie\/lookup\/tmdb\?tmdbId=(\d+)$/.exec(p);
      if (lookup) return { title: `Night Ferry ${lookup[1]}`, year: 2026, tmdbId: Number(lookup[1]), folder: `Night Ferry ${lookup[1]} (2026)`, tags: [] } as T;
      if (p.startsWith('/queue')) return { records: structuredClone(queue) } as T;
      if (p === '/tag') return [{ id: 7, label: 'family' }, { id: 9, label: 'disk-oak-tree' }] as T;
      const search = /^\/release\?movieId=(\d+)$/.exec(p);
      if (search) {
        searches.push(Number(search[1]));
        const r = found(Number(search[1]));
        if (r === 'silent') throw new Error('timed out');
        return structuredClone(r) as T;
      }
      const id = Number(/^\/movie\/(\d+)$/.exec(p)?.[1]);
      const m = movies.find((x) => x.id === id);
      if (!m) throw Object.assign(new Error(`HTTP 404 http://radarr/api/v3/movie/${id}: NotFound`), { status: 404 });
      return structuredClone(m) as T;
    },
    put: async <T>(p: string, body: unknown): Promise<T> => {
      puts.push({ path: p, body: body as Movie });
      Object.assign(movies.find((m) => m.id === (body as Movie).id)!, body);
      return body as T;
    },
    post: async <T>(p: string, body: unknown): Promise<T> => {
      if (p === '/release') grabs.push(body as { guid: string; indexerId: number });
      else if (p === '/movie') {
        // An add: Radarr makes the folder from the root and the film's own folder name.
        const b = body as Movie & { rootFolderPath: string; folder: string; addOptions: unknown };
        const m: Movie = { id: 20 + movies.length, title: b.title, tmdbId: b.tmdbId, path: `${b.rootFolderPath}/${b.folder}`, added: new Date(clock.t).toISOString(), tags: b.tags ?? [] };
        movies.push(m);
        adds.push({ root: b.rootFolderPath, tags: b.tags ?? [], search: (b.addOptions as { searchForMovie: boolean }).searchForMovie });
        return structuredClone(m) as T;
      } else commands.push(body);
      return {} as T;
    },
  };
  const links = new Map<string, number>();
  const canary = new Canary({
    state,
    radarr: () => radarr as never,
    torrents: async () => structuredClone(rows),
    toHost: (p) => p.replace('/disks/oak-tree', '/Volumes/Oak Tree/CineHarbor').replace('/data', '/Volumes/Main/CineHarbor'),
    stat: async (p) => ({ nlink: BigInt(links.get(p) ?? 1) }),
    close: (slug) => void closed.push(slug),
    quiet: () => w2.quiet,
    ready: () => w2.ready,
    log: (m) => void logs.push(m),
    now: () => clock.t,
  });
  // Core's own adds (the owner's, Discovery's, Telegram's) go through addMovie, which asks the canary first.
  setCanaryClaim((tmdbId, back) => canary.claim(tmdbId, back));
  const add = (tmdbId: number) => addMovie({ radarr } as never, tmdbId, 'owner');
  return { state, movies, queue, rows, puts, commands, adds, add, closed, clock, canary, links, w2, logs, limits, releases, grabs, searches };
}

/** Every wanted film of the made-up Radarr is one the canary cannot take: queued, not out yet, or homed off Main. */
function noneFits(w: ReturnType<typeof world>) {
  w.queue.push({ movieId: 5, downloadClient: 'CineHarbor qBittorrent', downloadId: 'Q5' }, { movieId: 6, downloadClient: 'CineHarbor qBittorrent', downloadId: 'Q6' });
  for (const id of [11, 12]) w.movies.find((m) => m.id === id)!.isAvailable = false;
  for (const id of [13, 14]) Object.assign(w.movies.find((m) => m.id === id)!, { path: `/disks/fast-ssd/Movies/Film ${id}` });
}

test('the canary is the newest wanted film with no file and nothing queued, one public release its search found is taken, and nothing else is routed to the disk', async () => {
  const w = world();
  await w.canary.look('oak-tree');
  // One PUT (no file moved): the disk's folder and its tag, the film's own tags kept; one search, after the PUT (the
  // release then carries the disk's tag), and its public release taken.
  assert.deepEqual(w.puts.map((p) => p.path), ['/movie/6?moveFiles=false']);
  assert.equal(w.puts[0].body.path, '/disks/oak-tree/Movies/Copper Field (2019)');
  assert.deepEqual(w.puts[0].body.tags, [9]);
  assert.deepEqual(w.searches, [6]);
  assert.deepEqual(w.grabs, [{ guid: 'open-6', indexerId: 2 }]);
  assert.deepEqual(w.commands, [], 'no search of its own by the engine: it could take a private-site release');
  // Looked at again and again: nothing more is routed or searched while it waits for a grab.
  await w.canary.look('oak-tree');
  await w.canary.look('oak-tree');
  assert.equal(w.puts.length, 1);
  assert.equal(w.grabs.length, 1);
  assert.equal(w.searches.length, 1);
  // Grabbed by the disk's own client, in its category and folder, automatic management off: the routing proof passed.
  w.queue.push({ movieId: 6, downloadClient: 'CineHarbor qBittorrent oak-tree', downloadId: 'ABC' });
  w.rows.push({ hash: 'abc', category: 'movies-oak-tree', save_path: '/disks/oak-tree/.disk-downloads', auto_tmm: false });
  await w.canary.look('oak-tree');
  const c = w.state.get<CanaryRecord>(CANARY_KEY)!;
  assert.equal(c.phase, 'grabbed');
  assert.equal(routingLine(c), 'Proof: routing: the canary "Copper Field" was grabbed by "CineHarbor qBittorrent oak-tree"; category movies-oak-tree, save path /disks/oak-tree/.disk-downloads, automatic management off → passed');
  // Imported on the disk, two links on the Mac: linked.
  const file = '/disks/oak-tree/Movies/Copper Field (2019)/Copper Field.mkv';
  Object.assign(w.movies[5], { hasFile: true, movieFile: { path: file } });
  w.links.set('/Volumes/Oak Tree/CineHarbor/Movies/Copper Field (2019)/Copper Field.mkv', 2);
  await w.canary.look('oak-tree');
  assert.equal(importLine(w.state.get(CANARY_KEY)), 'Import: "Copper Field" linked (links 2)');
  assert.deepEqual(canaryBroken(w.state.get(CANARY_KEY)), []);
  assert.deepEqual(w.closed, []);
});

test("a canary grabbed by Main's client fails the routing proof and closes the disk", async () => {
  const w = world();
  await w.canary.look('oak-tree');
  w.queue.push({ movieId: 6, downloadClient: 'CineHarbor qBittorrent', downloadId: 'abc' });
  w.rows.push({ hash: 'abc', category: 'movies', save_path: '/data/.downloads', auto_tmm: false });
  await w.canary.look('oak-tree');
  const c = w.state.get<CanaryRecord>(CANARY_KEY)!;
  assert.equal(c.phase, 'routing failed');
  assert.deepEqual(w.closed, ['oak-tree']);
  assert.match(canaryBroken(c).join(), /not routed to its disk \(grabbed by "CineHarbor qBittorrent", category movies, save path \/data\/.downloads\); the disk is closed/);
});

test('a canary nobody grabs in three hours goes back to Main and the next newest is tried, five films in all', async () => {
  const w = world();
  assert.equal(STAGE_CLOCK.canaryGrabHours, 3);
  assert.equal(STAGE_CLOCK.canaryFilms, 5);
  await w.canary.look('oak-tree');
  w.clock.t = T0 + 3 * H - 60_000;
  await w.canary.look('oak-tree');
  assert.equal(w.puts.length, 1, 'not before its time');
  w.clock.t = T0 + 3 * H + 1;
  await w.canary.look('oak-tree');
  // Back as it was: its old folder, its own tags only.
  assert.equal(w.movies[5].path, '/data/Movies/Copper Field (2019)');
  assert.deepEqual(w.movies[5].tags, []);
  const c = w.state.get<CanaryRecord>(CANARY_KEY)!;
  assert.equal(c.n, 2);
  assert.equal(c.title, 'Paper Lantern');
  await w.canary.look('oak-tree');
  assert.deepEqual(w.grabs.map((g) => g.guid), ['open-6', 'open-5']);
  // Three more films, three hours each, none grabbed: newest first, never one tried before.
  for (let i = 0; i < 4; i++) {
    w.clock.t += 3 * H + 1;
    await w.canary.look('oak-tree');
    await w.canary.look('oak-tree');
  }
  assert.deepEqual(w.grabs.map((g) => g.guid), ['open-6', 'open-5', 'open-14', 'open-13', 'open-12']);
  const end = w.state.get<CanaryRecord>(CANARY_KEY)!;
  assert.equal(end.phase, 'failed');
  assert.equal(end.n, 5);
  assert.match(canaryBroken(end).join(), /not grabbed in 3 hours; 5 films tried, none grabbed/);
  // Every film is back on Main; the sixth is never tried.
  assert.ok(w.movies.every((m) => !m.path.startsWith('/disks/oak-tree')));
  w.clock.t += DAY;
  await w.canary.look('oak-tree');
  assert.equal(w.grabs.length, 5);
});

test('no canary is sent while downloads are paused or only new titles download', async () => {
  const w = world();
  w.w2.quiet = 'downloads are paused';
  await w.canary.look('oak-tree');
  assert.equal(w.puts.length, 0);
  assert.equal(w.state.get(CANARY_KEY), null);
  w.w2.quiet = null;
  await w.canary.look('oak-tree');
  assert.equal(w.puts.length, 1);
});

test('the canary goes back to Main when its disk closes or drains or the kill switch is turned on, and a film deleted from Radarr ends it', async () => {
  const w = world();
  await w.canary.look('oak-tree');
  assert.equal(w.movies[5].path, '/disks/oak-tree/Movies/Copper Field (2019)');
  await w.canary.putBack('the disk takes no new titles');
  assert.equal(w.movies[5].path, '/data/Movies/Copper Field (2019)');
  assert.deepEqual(w.movies[5].tags, []);
  assert.equal(w.state.get<CanaryRecord>(CANARY_KEY)!.phase, 'returned');
  // Deleted from Radarr meanwhile: the canary ends and another one is chosen (no wait for ever).
  const d = world();
  await d.canary.look('oak-tree');
  d.movies.splice(5, 1);
  await d.canary.look('oak-tree');
  assert.equal(d.state.get<CanaryRecord>(CANARY_KEY)!.phase, 'gone');
  await d.canary.look('oak-tree');
  assert.equal(d.state.get<CanaryRecord>(CANARY_KEY)!.title, 'Paper Lantern');
});

test('every reason the canary waits is said once in the log when it changes, and on State now: paused, only new titles, Radarr not answering, no wanted film that fits with its counts', async () => {
  const w = world();
  const said = () => w.logs.filter((l) => l.includes('no canary yet'));
  w.w2.quiet = 'downloads are paused';
  await w.canary.look('oak-tree');
  await w.canary.look('oak-tree');
  w.w2.quiet = 'only new titles download';
  await w.canary.look('oak-tree');
  w.w2.quiet = null;
  w.w2.silentMovies = true;
  await w.canary.look('oak-tree');
  await w.canary.look('oak-tree');
  // The film list of a big library is slow to come: this one read waits 5 minutes.
  assert.equal(w.limits.get('/movie'), 5 * 60_000);
  w.w2.silentMovies = false;
  noneFits(w);
  await w.canary.look('oak-tree');
  await w.canary.look('oak-tree');
  const fits = 'no wanted film fits (monitored missing 8, of them queued 3, not available 2, not under /data 3); the next film added becomes the canary';
  assert.deepEqual(said(), [
    'Disk placement: no canary yet — downloads are paused',
    'Disk placement: no canary yet — only new titles download',
    'Disk placement: no canary yet — Radarr did not answer (its film list, in 5 minutes)',
    `Disk placement: no canary yet — ${fits}`,
  ]);
  assert.equal(w.puts.length, 0);
  const wait = w.state.get<CanaryWait>(CANARY_WAIT_KEY)!;
  assert.equal(wait.why, fits);
  assert.equal(routingLine(null, wait), `Proof: routing: no canary yet (${fits}, since ${new Date(T0).toISOString()})`);
  assert.equal(canaryWords(null, wait), `no canary yet — ${fits} (since ${new Date(T0).toISOString()})`);
});

test('with no wanted film that fits, the next film added becomes the canary: homed on the disk at its add with its tag and no search of the engine, then its own search takes a public release', async () => {
  const w = world();
  noneFits(w);
  await w.canary.look('oak-tree');
  const m = await w.add(501);
  // One POST: the disk's folder and tag, and no search of the engine's own (it could take the private site's release).
  assert.deepEqual(w.adds, [{ root: '/disks/oak-tree/Movies', tags: [9], search: false }]);
  const c = w.state.get<CanaryRecord>(CANARY_KEY)!;
  assert.deepEqual([c.phase, c.title, c.movieId, c.n, c.atAdd, c.newPath, c.oldPath], ['routed', 'Night Ferry 501', m.id, 1, true, '/disks/oak-tree/Movies/Night Ferry 501 (2026)', '/data/Movies/Night Ferry 501 (2026)']);
  assert.equal(w.state.get(CANARY_WAIT_KEY), null, 'it waits no more');
  await w.canary.look('oak-tree');
  assert.deepEqual(w.searches, [m.id]);
  assert.deepEqual(w.grabs, [{ guid: `open-${m.id}`, indexerId: 2 }]);
  assert.deepEqual(w.commands, []);
  assert.equal(w.puts.length, 0, 'nothing to move: it was homed there at its add');
  // One canary only: the next add is an ordinary one (its own home, the engine's search).
  await w.add(502);
  assert.deepEqual(w.adds[1], { root: '/data/Movies', tags: [], search: true });
  // The disk no longer ready for it (closed, the kill switch, the stage moved on): an add is an ordinary one.
  const r = world();
  noneFits(r);
  await r.canary.look('oak-tree');
  r.w2.ready = false;
  await r.add(503);
  assert.deepEqual(r.adds, [{ root: '/data/Movies', tags: [], search: true }]);
  assert.equal(r.state.get(CANARY_KEY), null);
  setCanaryClaim(() => null);
});

test('an add cut by a restart before its canary was saved is taken up from Radarr by its film, or dropped when Radarr has none', async () => {
  const w = world();
  noneFits(w);
  await w.canary.look('oak-tree');
  // The claim is saved, then Core stops before the add answered: the film is in Radarr on the disk, no record of it.
  assert.ok(w.canary.claim(501, '/data/Movies'));
  w.movies.push({ id: 31, title: 'Night Ferry 501', tmdbId: 501, path: '/disks/oak-tree/Movies/Night Ferry 501 (2026)', added: new Date(T0).toISOString(), tags: [9] });
  assert.equal(w.canary.claim(502, '/data/Movies'), null, 'one claim at a time');
  await w.canary.look('oak-tree');
  assert.equal(w.state.get(CANARY_KEY), null, 'the add may still be answering');
  w.clock.t = T0 + 11 * 60_000;
  await w.canary.look('oak-tree');
  const c = w.state.get<CanaryRecord>(CANARY_KEY)!;
  assert.deepEqual([c.movieId, c.phase, c.atAdd, c.oldPath], [31, 'routed', true, '/data/Movies/Night Ferry 501 (2026)']);
  // Not in Radarr (the add failed with Core gone): the claim is dropped and the canary waits again.
  const r = world();
  noneFits(r);
  await r.canary.look('oak-tree');
  assert.ok(r.canary.claim(601, '/data/Movies'));
  r.clock.t = T0 + 11 * 60_000;
  await r.canary.look('oak-tree');
  assert.equal(r.state.get(CANARY_KEY), null);
  assert.ok(r.canary.claim(602, '/data/Movies'), 'a new add may claim it again');
  setCanaryClaim(() => null);
});
