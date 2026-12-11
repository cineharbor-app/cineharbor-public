// "Move all" to another library disk, one title at a time, copied by Core on the Mac (system/moveall.ts), and
// "Cancel the move and bring everything back". Over fake engines, a fake qBittorrent and real folders in a temp
// folder: the two disks are two folders (a path outside /Volumes counts as mounted on any machine).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MoveAll, type MoveRun } from '../src/system/moveall.ts';
import { registerLibraryDisks } from '../src/notify/imports.ts';

type Item = { id: number; title: string; path: string; sizeOnDisk?: number; hasFile?: boolean; statistics?: { sizeOnDisk?: number; episodeFileCount?: number } };
type QueueRec = { id: number; downloadId: string; movieId?: number; seriesId?: number; episodeId?: number; episode?: { seasonNumber: number; episodeNumber: number }; indexer?: string; title?: string; added?: string };

function write(file: string, bytes: number) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes, 7));
}

/** Two library disks (main and "tm") as temp folders, fake engines over them, and a MoveAll with the Mac's side replaced. */
function rig(opts: { movies?: Item[]; shows?: Item[]; state?: Map<string, unknown>; root?: string } = {}) {
  const root = opts.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'moveall-'));
  const main = path.join(root, 'main', 'CineHarbor');
  const tm = path.join(root, 'tm', 'CineHarbor');
  for (const r of [main, tm]) for (const sub of ['Movies', 'TV']) fs.mkdirSync(path.join(r, sub), { recursive: true });
  registerLibraryDisks(() => [{ slug: 'tm', root: tm }]);
  const mem = opts.state ?? new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, structuredClone(v)) };
  const settings = { get: () => ({ libraryRoot: main, libraryDisks: [{ slug: 'tm', name: 'Second', root: tm }] }) };
  const calls: string[] = [];
  const engine = {
    movies: opts.movies ?? [],
    shows: opts.shows ?? [],
    down: false,
    commands: [] as { name: string; status: string; queued?: string }[],
    logs: [] as { time: string; message: string }[],
    queue: { movie: [] as QueueRec[], tv: [] as QueueRec[] },
  };
  const arr = (kind: 'movie' | 'tv') => {
    const list = () => (kind === 'movie' ? engine.movies : engine.shows);
    const word = kind === 'movie' ? 'movie' : 'series';
    const name = kind === 'movie' ? 'radarr' : 'sonarr';
    return {
      get: async (p: string) => {
        if (engine.down) throw new Error('timed out');
        if (p === `/${word}`) return structuredClone(list());
        const one = new RegExp(`^/${word}/(\\d+)$`).exec(p);
        if (one) return structuredClone(list().find((x) => x.id === Number(one[1])));
        if (p === '/command') return engine.commands;
        if (p.startsWith('/log')) return { records: [...engine.logs].reverse() };
        if (p.startsWith('/queue')) return { records: engine.queue[kind] };
        throw new Error(`no fake for GET ${p}`);
      },
      put: async (p: string, body: Item) => {
        if (engine.down) throw new Error('timed out');
        if (/editor/.test(p)) calls.push(`${name} BULK EDITOR`);
        const one = new RegExp(`^/${word}/(\\d+)\\?moveFiles=false$`).exec(p);
        if (!one) throw new Error(`no fake for PUT ${p}`);
        const it = list().find((x) => x.id === Number(one[1]))!;
        it.path = body.path;
        calls.push(`${name} path ${it.title}: ${body.path}`);
        return it;
      },
      post: async (p: string, body: { name: string }) => {
        if (engine.down) throw new Error('timed out');
        calls.push(`${name} ${body.name}`);
        return { id: 1 };
      },
      delete: async (p: string) => {
        calls.push(`${name} delete ${p}`);
        const id = Number(/\/queue\/(\d+)/.exec(p)?.[1]);
        engine.queue[kind] = engine.queue[kind].filter((r) => r.id !== id);
      },
    };
  };
  const torrents: { hash: string; name: string; tracker?: string; content_path?: string; save_path?: string; added_on?: number }[] = [];
  const qbit = {
    torrents: async () => torrents,
    trackers: async (hash: string) => [torrents.find((t) => t.hash === hash)?.tracker ?? ''],
    deleteTorrents: async (hashes: string[], files: boolean) => void calls.push(`qbit delete ${hashes.join(',')}${files ? ' with files' : ''}`),
  };
  const engines = { radarr: arr('movie'), sonarr: arr('tv'), qbit };
  const stack = {
    engines: () => engines,
    // A restart drops whatever the engine was doing (its own move among it).
    restartService: async (name: string) => {
      calls.push(`restart ${name}`);
      engine.commands = engine.commands.filter((c) => !(name === 'sonarr' ? /series/i : /movie/i).test(c.name));
    },
  };
  const scans: string[][] = [];
  const logs: string[] = [];
  const q = new MoveAll({
    settings: settings as never,
    stack: stack as never,
    state: state as never,
    log: (m) => void logs.push(m),
    plex: { scan: async (_k, folders) => void scans.push(folders) },
    slugs: () => ['tm'],
    hostRoot: (slug) => (slug === 'main' ? main : slug === 'tm' ? tm : null),
    diskName: (slug) => (slug === 'main' ? 'Main' : 'Second'),
  });
  const copies: string[] = [];
  const hooks: { beforeCopy?: (src: string, dst: string) => void | Promise<void> } = {};
  Object.assign(q as unknown as Record<string, unknown>, {
    copyFile: async (src: string, dst: string) => {
      await hooks.beforeCopy?.(src, dst);
      copies.push(path.relative(root, src));
      fs.copyFileSync(src, dst);
    },
    volumeId: async (r: string) => (r.startsWith(path.join(root, 'tm')) ? 'TM-UUID' : 'MAIN-UUID'),
    freeBytes: async () => 10e12,
    pollMs: 1,
    settleMs: 0,
    catchWindowMs: 200,
    // No round started by a tap in the background (each test ticks itself), and no wait before a next try.
    kick: false,
    retryMs: 0,
  });
  q.playingNow = async () => [];
  const run = () => state.get<MoveRun>('disks.moveAll');
  const host = (enginePath: string) => (enginePath.startsWith('/data') ? path.join(main, enginePath.slice(5)) : path.join(tm, enginePath.slice('/disks/tm'.length)));
  return { q, root, main, tm, mem, state, calls, engine, torrents, scans, logs, copies, hooks, run, host };
}

/** Ticks until the run is done or nothing changes any more (each tick is one round of the background work). */
async function until(x: ReturnType<typeof rig>, done: (r: MoveRun | null) => boolean, rounds = 30) {
  for (let i = 0; i < rounds && !done(x.run()); i++) await x.q.tick();
}

const film = (id: number, title: string, disk = '/data'): Item => ({ id, title, path: `${disk}/Movies/${title}`, sizeOnDisk: 3000, hasFile: true });
const show = (id: number, title: string, disk = '/data'): Item => ({ id, title, path: `${disk}/TV/${title}`, statistics: { sizeOnDisk: 2000, episodeFileCount: 2 } });

test('a move-all sends one title at a time', async () => {
  const x = rig({ movies: [film(1, 'Alder (2020)'), film(2, 'Birch (2021)')], shows: [show(11, 'Cedar')] });
  write(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv'), 3000);
  write(path.join(x.main, 'Movies/Birch (2021)/Birch.mkv'), 3000);
  write(path.join(x.main, 'TV/Cedar/Season 01/Cedar S01E01.mkv'), 1000);
  write(path.join(x.main, 'TV/Cedar/Season 01/Cedar S01E02.mkv'), 1000);
  // While a file is copied, every title other than the one being copied points where its files are, and at most
  // one title (this one) is anywhere but on a single disk.
  x.hooks.beforeCopy = () => {
    const paths = [...x.engine.movies, ...x.engine.shows].map((i) => x.host(i.path));
    for (const p of paths) assert.ok(fs.existsSync(p), `a title points where its files are not: ${p}`);
  };
  const r = await x.q.start('main', 'tm');
  assert.equal(r.total, 3);
  // Saved before anything else (rule 1), and the answer comes at once: nothing was copied by the tap itself.
  assert.equal(x.run()?.titles.length, 3);
  assert.deepEqual(x.copies, []);
  await until(x, (s) => s?.stage === 'done');
  assert.equal(x.run()?.stage, 'done');
  assert.ok(!x.calls.some((c) => /BULK/.test(c)), 'nothing is handed to the engine in bulk');
  // Each title: copied whole, then the engine told (without moving files) and rescanned, then the next one.
  const order = x.calls.filter((c) => / path |Rescan/.test(c));
  assert.deepEqual(order, [
    'radarr path Alder (2020): /disks/tm/Movies/Alder (2020)',
    'radarr RescanMovie',
    'radarr path Birch (2021): /disks/tm/Movies/Birch (2021)',
    'radarr RescanMovie',
    'sonarr path Cedar: /disks/tm/TV/Cedar',
    'sonarr RescanSeries',
  ]);
  assert.ok(fs.existsSync(path.join(x.tm, 'Movies/Birch (2021)/Birch.mkv')));
  assert.ok(!fs.existsSync(path.join(x.main, 'Movies/Birch (2021)/Birch.mkv')), 'the old copy goes once the new one is verified');
  assert.ok(x.scans.some((f) => f.includes(path.join(x.tm, 'TV/Cedar'))), 'Plex scans the new folder');
});

test('the engine\'s refresh in the middle of a move-all never marks a not-yet-moved title missing', async () => {
  const x = rig({ shows: [show(11, 'Cedar'), show(12, 'Dogwood')] });
  write(path.join(x.main, 'TV/Cedar/Cedar S01E01.mkv'), 1000);
  write(path.join(x.main, 'TV/Dogwood/Dogwood S01E01.mkv'), 1000);
  const missing = new Set<string>();
  // The engine's own periodic refresh, run in the middle of each copy: a title whose folder is not there loses its files.
  x.hooks.beforeCopy = () => {
    for (const s of x.engine.shows) if (!fs.existsSync(x.host(s.path))) missing.add(s.title);
  };
  await x.q.start('main', 'tm');
  await until(x, (s) => s?.stage === 'done');
  assert.equal(x.run()?.stage, 'done');
  assert.deepEqual([...missing], []);
});

test('a grab is left alone while a disk of the move is not connected (nothing can be told of its files)', async () => {
  const x = rig({ shows: [show(11, 'Cedar')] });
  write(path.join(x.main, 'TV/Cedar/Cedar S01E01.mkv'), 1000);
  await x.q.start('main', 'tm');
  x.engine.queue.tv = [{ id: 501, downloadId: 'AAA', seriesId: 11, episode: { seasonNumber: 1, episodeNumber: 1 }, indexer: 'Public', title: 'Cedar.S01E01.720p', added: new Date(Date.now() + 1000).toISOString() }];
  x.torrents.push({ hash: 'aaa', name: 'x', tracker: 'udp://open.example' });
  Object.assign(x.q as unknown as Record<string, unknown>, { mounted: (p: string) => !p.startsWith(x.tm) });
  assert.equal(await x.q.guard(), 0);
  assert.ok(!x.calls.some((c) => /delete/.test(c)));
});

test('a grab whose site cannot be told is left alone this round (rule 5)', async () => {
  const x = rig({ shows: [show(11, 'Cedar')] });
  write(path.join(x.main, 'TV/Cedar/Cedar S01E01.mkv'), 1000);
  await x.q.start('main', 'tm');
  x.engine.queue.tv = [{ id: 501, downloadId: 'AAA', seriesId: 11, indexer: '', added: new Date(Date.now() + 1000).toISOString() }];
  const qb = (x.q as unknown as { o: { stack: { engines: () => { qbit: { trackers: unknown } } } } }).o.stack.engines().qbit;
  qb.trackers = async () => {
    throw new Error('qBittorrent not answering');
  };
  x.torrents.push({ hash: 'aaa', name: 'x' });
  assert.equal(await x.q.guard(), 0);
  assert.ok(!x.calls.some((c) => /delete/.test(c)));
});

test('a restart in the middle of a move-all carries on from the saved queue', async () => {
  const x = rig({ movies: [film(1, 'Alder (2020)'), film(2, 'Birch (2021)')] });
  write(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv'), 3000);
  write(path.join(x.main, 'Movies/Birch (2021)/a.mkv'), 3000);
  write(path.join(x.main, 'Movies/Birch (2021)/b.srt'), 30);
  await x.q.start('main', 'tm');
  // Core stops in the middle of Birch's copy (the copy of its second file never returns).
  let reached!: () => void;
  const atCut = new Promise<void>((r) => (reached = r));
  x.hooks.beforeCopy = (src) => {
    if (src.endsWith('b.srt')) {
      reached();
      return new Promise<void>(() => {});
    }
  };
  void x.q.tick();
  await atCut;
  assert.equal(x.run()?.titles[0].phase, 'old-deleted');
  assert.equal(x.run()?.titles[1].phase, 'copying');
  // A new Core over the same store carries on with Birch, and copies nothing twice.
  const y = rig({ state: x.mem, root: x.root, movies: x.engine.movies });
  await until(y, (s) => s?.stage === 'done');
  assert.equal(y.run()?.stage, 'done');
  assert.deepEqual(y.copies, ['main/CineHarbor/Movies/Birch (2021)/b.srt']);
  assert.equal(y.engine.movies[1].path, '/disks/tm/Movies/Birch (2021)');
});

test('a title being moved stays watchable on its page', async () => {
  const x = rig({ movies: [film(1, 'Alder (2020)'), film(2, 'Birch (2021)')] });
  write(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv'), 3000);
  write(path.join(x.main, 'Movies/Birch (2021)/Birch.mkv'), 3000);
  await x.q.start('main', 'tm');
  // While Birch waits in line and while Alder is copied, each stays where Plex and the engine have its file.
  const seen: unknown[] = [];
  x.hooks.beforeCopy = () => {
    seen.push(x.q.placement('movie', 1), x.q.placement('movie', 2));
    assert.equal(x.engine.movies[0].path, '/data/Movies/Alder (2020)');
    assert.ok(fs.existsSync(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv')));
  };
  await x.q.tick();
  assert.deepEqual(seen[0], { n: 1, of: 2, to: 'tm', toName: 'Second', mode: 'move', now: true });
  assert.deepEqual(seen[1], { n: 2, of: 2, to: 'tm', toName: 'Second', mode: 'move', now: false });
  assert.equal(x.q.placement('movie', 1), null, 'moved: no longer "being moved"');
});

test('an unconfirmed title is looked at before the next is sent', async () => {
  const x = rig({ movies: [film(1, 'Alder (2020)'), film(2, 'Birch (2021)')] });
  write(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv'), 3000);
  write(path.join(x.main, 'Movies/Birch (2021)/Birch.mkv'), 3000);
  await x.q.start('main', 'tm');
  // Alder is copied; the engine stops answering when it is to be told.
  x.hooks.beforeCopy = (src) => {
    if (src.includes('Alder')) x.engine.down = true;
  };
  await x.q.tick();
  await x.q.tick();
  assert.equal(x.run()?.titles[0].phase, 'copied');
  assert.ok(!x.copies.some((c) => c.includes('Birch')), 'nothing of the next title is sent while this one is not confirmed');
  // The engine answers again: Alder is looked at and finished first, then Birch.
  x.engine.down = false;
  await until(x, (s) => s?.stage === 'done');
  assert.equal(x.engine.movies[0].path, '/disks/tm/Movies/Alder (2020)');
  assert.equal(x.engine.movies[1].path, '/disks/tm/Movies/Birch (2021)');
});

test('a title left split by a cut move is finished, and its old side is deleted only after the new side matches', async () => {
  const x = rig({ movies: [film(1, 'Alder (2020)')] });
  write(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv'), 3000);
  write(path.join(x.main, 'Movies/Alder (2020)/Alder.srt'), 40);
  await x.q.start('main', 'tm');
  // Cut half-way: the subtitle there, the film there only in part.
  write(path.join(x.tm, 'Movies/Alder (2020)/Alder.srt'), 40);
  write(path.join(x.tm, 'Movies/Alder (2020)/Alder.mkv'), 1000);
  const r = x.run()!;
  r.titles[0].phase = 'copying';
  x.state.set('disks.moveAll', r);
  x.hooks.beforeCopy = () => assert.ok(fs.existsSync(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv')), 'the old side is still there while the new one is completed');
  await until(x, (s) => s?.stage === 'done');
  assert.deepEqual(x.copies, ['main/CineHarbor/Movies/Alder (2020)/Alder.mkv']);
  assert.equal(fs.statSync(path.join(x.tm, 'Movies/Alder (2020)/Alder.mkv')).size, 3000);
  assert.ok(!fs.existsSync(path.join(x.main, 'Movies/Alder (2020)')));
});

test('a file a torrent seeds from is never deleted by a move', async () => {
  const x = rig({ movies: [film(1, 'Alder (2020)')] });
  write(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv'), 3000);
  write(path.join(x.main, 'Movies/Alder (2020)/Alder.srt'), 40);
  // qBittorrent seeds this very file (its content path inside the library, as the engines see it).
  x.torrents.push({ hash: 'ddd', name: 'Alder', content_path: '/data/Movies/Alder (2020)/Alder.mkv', save_path: '/data/Movies/Alder (2020)' });
  await x.q.start('main', 'tm');
  await until(x, (s) => s?.stage === 'done');
  assert.ok(fs.existsSync(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv')), 'the seeded file stays');
  assert.ok(!fs.existsSync(path.join(x.main, 'Movies/Alder (2020)/Alder.srt')));
  assert.deepEqual(x.run()?.titles[0].kept, ['Alder.mkv']);
});

test('nothing is deleted when what qBittorrent seeds cannot be read', async () => {
  const x = rig({ movies: [film(1, 'Alder (2020)')] });
  write(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv'), 3000);
  const qb = (x.q as unknown as { o: { stack: { engines: () => { qbit: { torrents: unknown } } } } }).o.stack.engines().qbit;
  qb.torrents = async () => {
    throw new Error('not answering');
  };
  await x.q.start('main', 'tm');
  await x.q.tick();
  assert.ok(fs.existsSync(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv')));
  assert.equal(x.run()?.titles[0].phase, 'scanned');
});

test('a title that plays when its turn comes waits; the queue goes on and comes back to it', async () => {
  const x = rig({ movies: [film(1, 'Alder (2020)'), film(2, 'Birch (2021)')] });
  write(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv'), 3000);
  write(path.join(x.main, 'Movies/Birch (2021)/Birch.mkv'), 3000);
  let playing = true;
  x.q.playingNow = async () => (playing ? [{ name: 'Living room', page: { kind: 'movie', id: 1 }, item: { kind: 'movie' } }] : []);
  await x.q.start('main', 'tm');
  await x.q.tick();
  assert.equal(x.engine.movies[1].path, '/disks/tm/Movies/Birch (2021)', 'the next title goes on');
  assert.equal(x.engine.movies[0].path, '/data/Movies/Alder (2020)', 'the one that plays waits');
  playing = false;
  await x.q.tick();
  assert.equal(x.engine.movies[0].path, '/data/Movies/Alder (2020)', 'two minutes after the viewing, not at once');
  const r = x.run()!;
  r.titles[0].playedAt = Date.now() - 3 * 60_000;
  x.state.set('disks.moveAll', r);
  await until(x, (s) => s?.stage === 'done');
  assert.equal(x.engine.movies[0].path, '/disks/tm/Movies/Alder (2020)');
});

test('"Pause the move" is saved: a restart keeps it paused, and Resume carries on', async () => {
  const x = rig({ movies: [film(1, 'Alder (2020)')] });
  write(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv'), 3000);
  await x.q.start('main', 'tm');
  x.q.setPaused(true);
  const y = rig({ state: x.mem, root: x.root, movies: x.engine.movies });
  await y.q.tick();
  assert.deepEqual(y.copies, []);
  y.q.setPaused(false);
  await until(y, (s) => s?.stage === 'done');
  assert.equal(y.run()?.stage, 'done');
});

test('during a viewing the copy pauses between files', async () => {
  const x = rig({ movies: [film(1, 'Alder (2020)')] });
  write(path.join(x.main, 'Movies/Alder (2020)/a.mkv'), 3000);
  write(path.join(x.main, 'Movies/Alder (2020)/b.mkv'), 3000);
  let viewing = false;
  x.q.viewingHold = () => viewing;
  await x.q.start('main', 'tm');
  x.hooks.beforeCopy = () => void (viewing = true);
  await x.q.tick();
  assert.equal(x.copies.length, 1, 'the file under way ends; the next waits');
  assert.equal(x.run()?.titles[0].phase, 'copying');
  viewing = false;
  x.hooks.beforeCopy = undefined;
  await until(x, (s) => s?.stage === 'done');
  assert.equal(x.copies.length, 2);
});

test('a second move-all while one runs is refused (one run at a time)', async () => {
  const x = rig({ movies: [film(1, 'Alder (2020)')] });
  write(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv'), 3000);
  await x.q.start('main', 'tm');
  await assert.rejects(() => x.q.start('main', 'tm'), /move_all_running/);
});

// ---- (h) Cancel the move and bring everything back ----

/** The state the engines' old bulk move left on Nov 21, in miniature: every path on the new disk, the files on both. */
function bulkLeftover() {
  const x = rig({
    shows: [show(11, 'Cedar', '/disks/tm'), show(12, 'Dogwood', '/disks/tm'), show(13, 'Elm', '/disks/tm')],
    movies: [film(1, 'Alder (2020)', '/disks/tm')],
  });
  // Cedar: never copied (files only on the original disk). Dogwood: moved whole. Elm: cut half-way.
  write(path.join(x.main, 'TV/Cedar/Cedar S01E01.mkv'), 1000);
  write(path.join(x.tm, 'TV/Dogwood/Dogwood S01E01.mkv'), 1000);
  write(path.join(x.main, 'TV/Elm/Elm S01E01.1080p.mkv'), 1500);
  write(path.join(x.tm, 'TV/Elm/Elm S01E02.mkv'), 1000);
  // A second copy of E01 the engine imported into the new folder during the move: never over the better one.
  write(path.join(x.tm, 'TV/Elm/Elm S01E01.720p.mkv'), 700);
  write(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv'), 3000);
  const since = Date.now() - 3_600_000;
  x.mem.set('disks.moves', [
    { id: 'j1', kind: 'tv', ids: [11, 12, 13], titles: ['Cedar', 'Dogwood', 'Elm'], to: 'tm', fromFolders: ['/data/TV'], fromPaths: ['/data/TV/Cedar', '/data/TV/Dogwood', '/data/TV/Elm'], toFolder: '/disks/tm/TV', bytes: 1, startedAt: since },
    { id: 'j2', kind: 'movie', ids: [1], titles: ['Alder (2020)'], to: 'tm', fromFolders: ['/data/Movies'], fromPaths: ['/data/Movies/Alder (2020)'], toFolder: '/disks/tm/Movies', bytes: 1, startedAt: since, finishedAt: since + 1, problem: 'interrupted' },
  ]);
  return x;
}

test('cancel waits for the engine\'s running bulk move to finish its current title, then stops it', async () => {
  const x = bulkLeftover();
  x.engine.commands = [{ name: 'MoveSeries', status: 'started', queued: new Date(Date.now() - 3_600_000).toISOString() }];
  x.engine.logs = [{ time: new Date().toISOString(), message: "Moving Dogwood from '/data/TV/Dogwood' to '/disks/tm/TV/Dogwood'" }];
  await x.q.cancel();
  assert.equal(x.run()?.mode, 'back');
  assert.equal(x.run()?.stage, 'stopping');
  await x.q.tick();
  assert.ok(!x.calls.includes('restart sonarr'), 'a title mid-copy is never cut on purpose');
  assert.ok(!x.calls.includes('restart radarr'), 'an engine with no move running is left alone');
  assert.equal(x.run()?.stage, 'stopping');
  // The title ends: the engine is restarted at once, between two titles, and the rest of its list is dropped.
  x.engine.logs.push({ time: new Date(Date.now() + 5).toISOString(), message: 'Dogwood moved successfully to /disks/tm/TV/Dogwood' });
  await x.q.tick();
  assert.equal(x.calls.filter((c) => c === 'restart sonarr').length, 1);
  assert.notEqual(x.run()?.stage, 'stopping');
});

test('cancel points every not-yet-moved title back to its real folder without moving files', async () => {
  const x = bulkLeftover();
  await x.q.cancel();
  // The first round after the engines are quiet: every title whose files are only on the original disk is pointed
  // back, before any byte is copied.
  x.hooks.beforeCopy = () => {
    assert.ok(x.calls.includes('sonarr path Cedar: /data/TV/Cedar'), 'pointed back before any copy');
    assert.ok(x.calls.includes('radarr path Alder (2020): /data/Movies/Alder (2020)'));
  };
  await x.q.tick();
  assert.ok(x.calls.includes('sonarr path Cedar: /data/TV/Cedar'));
  assert.ok(x.calls.includes('sonarr RescanSeries'));
  assert.ok(!x.copies.some((c) => c.includes('Cedar')), 'no bytes copied for a title pointed back');
});

test('cancel brings an already-moved title back one at a time, natively', async () => {
  const x = bulkLeftover();
  await x.q.cancel();
  await until(x, (s) => s?.stage === 'done');
  assert.equal(x.run()?.stage, 'done');
  assert.ok(fs.existsSync(path.join(x.main, 'TV/Dogwood/Dogwood S01E01.mkv')));
  assert.ok(!fs.existsSync(path.join(x.tm, 'TV/Dogwood/Dogwood S01E01.mkv')), 'the copy on the new disk goes once the original side matches');
  assert.equal(x.engine.shows.find((s) => s.id === 12)!.path, '/data/TV/Dogwood');
  assert.ok(x.copies.includes('tm/CineHarbor/TV/Dogwood/Dogwood S01E01.mkv'));
  // Elm, split: finished on the original disk; the engine's 720p import is not copied over the 1080p the owner had.
  assert.ok(fs.existsSync(path.join(x.main, 'TV/Elm/Elm S01E02.mkv')));
  assert.ok(!fs.existsSync(path.join(x.main, 'TV/Elm/Elm S01E01.720p.mkv')));
  assert.ok(fs.existsSync(path.join(x.main, 'TV/Elm/Elm S01E01.1080p.mkv')));
  assert.equal(x.engine.shows.find((s) => s.id === 13)!.path, '/data/TV/Elm');
  // The end check: nothing on the new disk, and the card's sentence.
  assert.deepEqual(x.run()?.end, { titlesOnNew: 0, mediaOnNew: 0, missingWithFile: 0 });
  assert.ok(x.q.status()?.allBack);
});

test('a restart in the middle of a cancel carries on', async () => {
  const x = bulkLeftover();
  x.engine.commands = [{ name: 'MoveSeries', status: 'started', queued: new Date(Date.now() - 3_600_000).toISOString() }];
  x.engine.logs = [{ time: new Date().toISOString(), message: 'Moving Dogwood' }];
  await x.q.cancel();
  await x.q.tick();
  x.engine.logs.push({ time: new Date(Date.now() + 5).toISOString(), message: 'Dogwood moved successfully to /disks/tm/TV/Dogwood' });
  // Cut in the middle of bringing the first title back (that copy never returns).
  let reached!: () => void;
  const atCut = new Promise<void>((r) => (reached = r));
  x.hooks.beforeCopy = () => {
    reached();
    return new Promise<void>(() => {});
  };
  void x.q.tick();
  await atCut;
  assert.equal(x.calls.filter((c) => c === 'restart sonarr').length, 1);
  assert.equal(x.run()?.mode, 'back');
  assert.equal(x.run()?.stage, 'moving');
  const y = rig({ state: x.mem, root: x.root, movies: x.engine.movies, shows: x.engine.shows });
  await until(y, (s) => s?.stage === 'done');
  assert.equal(y.run()?.stage, 'done');
  // The engine is not restarted a second time by the new Core, and what was pointed back is not done again.
  assert.ok(!y.calls.includes('restart sonarr'));
  assert.ok(!y.calls.includes('sonarr path Cedar: /data/TV/Cedar'));
  assert.ok(fs.existsSync(path.join(y.main, 'TV/Dogwood/Dogwood S01E01.mkv')));
  assert.equal(y.q.status()?.allBack, true);
});

test('a cancel never decides about a title whose files are on neither disk', async () => {
  const x = bulkLeftover();
  x.engine.shows.push(show(14, 'Fir', '/disks/tm'));
  await x.q.cancel();
  await until(x, (s) => s?.stage === 'done');
  assert.equal(x.engine.shows.find((s) => s.id === 14)!.path, '/disks/tm/TV/Fir');
  assert.equal(x.run()?.titles.find((t) => t.id === 14)?.phase, 'failed');
  assert.equal(x.q.status()?.allBack, false);
});

test('the report\'s move-all section counts each step of a cancel and names what it waits for', async () => {
  const { moveAllSection } = await import('../src/system/moveall.ts');
  const x = bulkLeftover();
  await x.q.cancel();
  await until(x, (s) => s?.stage === 'done');
  const text = moveAllSection(x.run(), Date.now());
  assert.match(text, /cancel: everything back from tm to main; stage done/);
  assert.match(text, /step 2, pointed back to their files \(nothing copied\): 2 of 2/);
  assert.match(text, /step 3, brought back whole: 1 of 1/);
  assert.match(text, /step 4, split titles finished on the original disk: 1 of 1/);
  assert.match(text, /end check: titles still on tm: 0; media files left there: 0; called missing with their file on disk: 0/);
  assert.equal(moveAllSection(null), 'no move-all of Core’s own');
});

test('a title in the move-all queue is not moved by the engine beside it', async () => {
  const { LibraryDisks } = await import('../src/system/librarydisks.ts');
  const x = rig({ movies: [film(1, 'Alder (2020)')] });
  write(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv'), 3000);
  await x.q.start('main', 'tm');
  const d = new LibraryDisks({ get: () => ({ libraryRoot: x.main, libraryDisks: [{ slug: 'tm', name: 'Second', root: x.tm }] }) } as never, {} as never, x.state as never, () => {}, { ensure: async () => {}, scan: async () => {} });
  await assert.rejects(() => d.move('movie', [1], 'tm'), /move_all_running/);
});

test('a cut film whose main video moved while a small extra stayed on the original disk never loses its main video', async () => {
  const x = rig({ movies: [film(1, 'Alder (2020)', '/disks/tm'), film(2, 'Birch (2021)', '/disks/tm')] });
  // The engine moved the main video (copied, then deleted at the source) and was cut copying the extra after it.
  write(path.join(x.tm, 'Movies/Alder (2020)/Alder.mkv'), 5000);
  write(path.join(x.tm, 'Movies/Alder (2020)/Alder-trailer.mkv'), 10);
  write(path.join(x.main, 'Movies/Alder (2020)/Alder-trailer.mkv'), 100);
  write(path.join(x.main, 'Movies/Birch (2021)/Birch.mkv'), 3000);
  const since = Date.now() - 3_600_000;
  x.mem.set('disks.moves', [
    { id: 'j2', kind: 'movie', ids: [1, 2], titles: ['Alder (2020)', 'Birch (2021)'], to: 'tm', fromFolders: ['/data/Movies'], fromPaths: ['/data/Movies/Alder (2020)', '/data/Movies/Birch (2021)'], toFolder: '/disks/tm/Movies', bytes: 1, startedAt: since, finishedAt: since + 1, problem: 'interrupted' },
  ]);
  await x.q.cancel();
  await until(x, (s) => s?.stage === 'done');
  assert.equal(x.run()?.stage, 'done');
  // The small extra on the original disk is no reason to call the film's main video a duplicate.
  assert.ok(fs.existsSync(path.join(x.tm, 'Movies/Alder (2020)/Alder.mkv')) || fs.existsSync(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv')), 'the only copy of the film was deleted');
  // What was left is said: the card does not say everything is back.
  assert.equal(x.q.status()?.allBack, false);
});

test('a disk that drops off while the cancel reads the engines\' lists leaves no title given up for it', async () => {
  const x = bulkLeftover();
  let gone = false;
  const q = x.q as unknown as Record<string, unknown>;
  // The new disk is away (its folder empty) from the moment the engines answered, until the next round.
  const items = (q.items as (k: string) => Promise<unknown>).bind(x.q);
  let first = true;
  q.items = async (k: string) => {
    const l = await items(k);
    if (first && k === 'tv') {
      first = false;
      gone = true;
    }
    return l;
  };
  q.mounted = (p: string) => !(gone && p.startsWith(x.tm));
  const hidden = `${x.tm}-away`;
  const realList = (q.list as (d: string) => unknown).bind(x.q);
  q.list = (d: string) => (gone && d.startsWith(x.tm) ? realList(d.replace(x.tm, hidden)) : realList(d));
  await x.q.cancel();
  await x.q.tick();
  assert.ok(!x.run()?.titles.some((t) => t.phase === 'failed'), 'a title was given up while its disk was away');
  gone = false;
  await until(x, (s) => s?.stage === 'done');
  assert.equal(x.q.status()?.allBack, true);
});

test('titles left as they were can be tried again: the same run goes on with them, and one whose files were on neither disk is looked at again, never decided blindly', async () => {
  const x = bulkLeftover();
  x.engine.shows.push(show(14, 'Fir', '/disks/tm'));
  await x.q.cancel();
  await until(x, (s) => s?.stage === 'done');
  assert.equal(x.q.status()?.failed, 1);
  assert.equal(x.q.status()?.allBack, false, 'never "everything is back" while a title is left');
  assert.equal(x.q.backOffer(), null, 'the old moves are not offered again');
  const id = x.run()!.id;
  // Still nowhere: tried again, looked at again, and left again with its reason — never pointed anywhere blindly.
  x.q.retryFailed();
  assert.equal(x.run()?.id, id, 'the same saved run');
  assert.equal(x.run()?.stage, 'moving');
  assert.deepEqual(x.run()?.titles.filter((t) => t.id === 14).map((t) => [t.phase, t.tries ?? 0]), [['queued', 0]]);
  await x.q.tick();
  assert.equal(x.engine.shows.find((s) => s.id === 14)!.path, '/disks/tm/TV/Fir');
  // Its files are found (a disk that was away came back): the next try points it back, and everything is back.
  write(path.join(x.main, 'TV/Fir/Fir S01E01.mkv'), 1000);
  const r = x.run()!;
  for (const t of r.titles) if (t.id === 14) Object.assign(t, { phase: 'failed', tries: 20 });
  Object.assign(r, { stage: 'done', endedAt: Date.now() });
  x.state.set('disks.moveAll', r);
  x.q.retryFailed();
  await until(x, (s) => s?.stage === 'done');
  assert.equal(x.engine.shows.find((s) => s.id === 14)!.path, '/data/TV/Fir');
  assert.equal(x.q.status()?.failed, 0);
  assert.equal(x.q.status()?.allBack, true);
  // Nothing left to try: refused.
  assert.throws(() => x.q.retryFailed(), /nothing_to_retry/);
});

test('a move-all that left titles where they were offers them again, and moves them in the same run', async () => {
  const x = rig({ movies: [film(1, 'Alder (2020)'), film(2, 'Birch (2021)')] });
  write(path.join(x.main, 'Movies/Alder (2020)/Alder.mkv'), 3000);
  write(path.join(x.main, 'Movies/Birch (2021)/Birch.mkv'), 3000);
  await x.q.start('main', 'tm');
  await until(x, (s) => s?.stage === 'done');
  const r = x.run()!;
  // As if Birch had failed 20 times (its old copy is still in place: a failed title is never deleted).
  Object.assign(r.titles[1], { phase: 'failed', tries: 20, error: 'copy_failed' });
  x.engine.movies[1].path = '/data/Movies/Birch (2021)';
  write(path.join(x.main, 'Movies/Birch (2021)/Birch.mkv'), 3000);
  x.state.set('disks.moveAll', r);
  assert.equal(x.q.status()?.failed, 1);
  x.q.retryFailed();
  await until(x, (s) => s?.stage === 'done');
  assert.equal(x.engine.movies[1].path, '/disks/tm/Movies/Birch (2021)');
  assert.equal(x.q.status()?.failed, 0);
});

test('a file whose size gives a time limit with a fraction is still copied (the copy is started at all)', async () => {
  // On the Mac a 2.4 GB episode gave a limit of 1243856.389 ms; Node refuses a timeout that is not a whole number, so the
  // copy failed before rsync ever ran, every try. The real copy is used here, not the tests' stand-in.
  const q = new MoveAll({} as never);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moveall-limit-'));
  const src = path.join(dir, 'Elm.S01E01.mkv');
  fs.writeFileSync(src, 'x');
  const copy = (q as unknown as { copyFile: (s: string, d: string, ms: number) => Promise<void> }).copyFile;
  const err = await copy(src, path.join(dir, 'copy.mkv'), 1243856.389).then(
    () => null,
    (e: NodeJS.ErrnoException) => e,
  );
  // Where rsync is missing (Linux test machines) the error is that it is missing, never a refused time limit.
  assert.notEqual(err?.code, 'ERR_OUT_OF_RANGE', String(err));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('closing a finished cancel never offers the same moves again', async () => {
  const x = bulkLeftover();
  await x.q.cancel();
  await until(x, (s) => s?.stage === 'done');
  assert.equal(x.q.status()?.allBack, true);
  assert.equal(x.q.backOffer(), null);
  // The owner's OK on "Everything is back" takes the ended run off the card: the old bulk moves stay handled.
  x.q.close();
  assert.equal(x.run(), null);
  assert.equal(x.q.backOffer(), null, 'the moves the cancel brought back are offered again');
  // A restart reads the same store: still not offered.
  const again = rig({ state: x.mem, root: x.root });
  assert.equal(again.q.backOffer(), null);
});

test('a cancel ended by an older version is not offered again once its card is closed', () => {
  const x = bulkLeftover();
  // A cancel saved by an older version, ended and still on the card.
  x.state.set('disks.moveAll', { id: 'b1', mode: 'back', from: 'tm', to: 'main', startedAt: Date.now() - 1000, since: 1, stage: 'done', endedAt: Date.now(), titles: [], uuids: {}, copiedBytes: 0, copyMs: 0 });
  assert.equal(x.q.backOffer(), null);
  x.q.close();
  assert.equal(x.q.backOffer(), null);
});

test('old bulk moves to a disk that is no longer a library disk are never offered', () => {
  const x = bulkLeftover();
  assert.notEqual(x.q.backOffer(), null, 'offered while the disk is a library disk');
  (x.q as unknown as { o: { slugs: () => string[] } }).o.slugs = () => [];
  assert.equal(x.q.backOffer(), null);
});

test('a cancel whose save failed leaves the cancel offered, never a hidden offer with no cancel', async () => {
  const x = bulkLeftover();
  // The store refuses the run itself (a full disk, a locked database): the tap fails and nothing is under way.
  const set = x.state.set;
  x.state.set = (k: string, v: unknown) => {
    if (k === 'disks.moveAll' && v) throw new Error('disk full');
    set(k, v);
  };
  await assert.rejects(() => x.q.cancel(), /disk full/);
  assert.equal(x.run(), null);
  assert.notEqual(x.q.backOffer(), null, 'the offer was hidden while no cancel exists');
  // The store works again: the owner's next tap starts the cancel.
  x.state.set = set;
  await x.q.cancel();
  assert.equal(x.run()?.mode, 'back');
});

test("a move of all waits while a season's files are in a holding folder of \"put each file in its own episode\"", async () => {
  const x = rig();
  x.state.set('library.seasonPlace', [{ seriesId: 7, season: 1, phase: 'sent' }]);
  await assert.rejects(x.q.start('main', 'tm'), /season_place_running/);
  x.state.set('library.seasonPlace', [{ seriesId: 7, season: 1, phase: 'done' }]);
  await assert.rejects(x.q.start('main', 'tm'), /nothing_to_move/); // past the season's run: refused only for having nothing
});
