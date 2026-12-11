// The "Move all" rig of moveall.test.ts, copied (that file was kept unedited while the sites' parts were split off), for
// the tests that drive Move all through the list of private sites: two library disks as temp folders, fake engines over
// them, a fake qBittorrent, and a MoveAll with the Mac's side replaced. Not a test file itself.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MoveAll, type MoveRun } from '../src/system/moveall.ts';
import { registerLibraryDisks } from '../src/notify/imports.ts';

export type Item = { id: number; title: string; path: string; sizeOnDisk?: number; hasFile?: boolean; statistics?: { sizeOnDisk?: number; episodeFileCount?: number } };
export type QueueRec = { id: number; downloadId: string; movieId?: number; seriesId?: number; episodeId?: number; episode?: { seasonNumber: number; episodeNumber: number }; indexer?: string; title?: string; added?: string };

export function write(file: string, bytes: number) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes, 7));
}

/** Two library disks (main and "tm") as temp folders, fake engines over them, and a MoveAll with the Mac's side replaced. */
export function rig(opts: { movies?: Item[]; shows?: Item[]; state?: Map<string, unknown>; root?: string } = {}) {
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
  // (`qbit` too: a test may make its trackers question fail.)
  return { q, root, main, tm, mem, state, calls, engine, torrents, qbit, scans, logs, copies, hooks, run, host };
}

/** Ticks until the run is done or nothing changes any more (each tick is one round of the background work). */
export async function until(x: ReturnType<typeof rig>, done: (r: MoveRun | null) => boolean, rounds = 30) {
  for (let i = 0; i < rounds && !done(x.run()); i++) await x.q.tick();
}

