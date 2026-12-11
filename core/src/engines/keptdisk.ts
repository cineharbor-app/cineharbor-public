import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { keptShapeNumbers } from './keptshape.ts';

/**
 * The kept page answers (engines/kept.ts) written to the data folder, so that after a restart of Core a page is drawn
 * at once from what was known before it, said as such, while the engines are asked again.
 *
 * Core restarts several times a day (every update). Kept in memory only, every page (Home, Movies, TV Shows, Recently
 * watched) sat grey after each restart until the engines and Plex answered: "everything grey".
 *
 * - Only the routes with a shape number (the pages' own, see `PERSISTED_ROUTES`): each one's answer is already shown on its page,
 *   and carries no token, key or password (posters are TMDB's own addresses or Core's `/api/plex/thumb?path=`).
 * - One small file per route and key (`<hash>.json`), written whole to a `.tmp` and renamed: a file is never half
 *   written. At most once a minute per key (`writeEveryMs`): an answer that comes meanwhile is written at the end of
 *   that minute (one timer per key). Written in the background: a request never waits for the disk.
 * - At most `maxBytes` in all: the least recently written go first; one answer bigger than that alone is not written.
 * - Tagged with its route's shape number (engines/keptshape.ts), not with Core's version: an update (the restart this
 *   is for) keeps every answer whose shape did not change. A route whose number changed loses its own files at the
 *   start (the page of the new version may not read the old shape). Older than `maxAgeMs`: dropped too (a time with
 *   no day says too little).
 * - The owner changed something (`forget`): every file is removed. An answer from before a change must not come back
 *   after a restart (the rule of `KeptAnswers.changed`). A write begun before it is removed when it ends.
 * - "Could not read" a file is "nothing there": it is removed, and the page waits for the engines as before.
 */

/** The page routes whose last whole answer is written to disk: those with a shape number. Not the engines card
 *  (`/api/stack/status`: Docker's view of a moment ago, over Core's live phase, is no page's content after a restart),
 *  not a title's disk (disks come and go across a restart). */
export const PERSISTED_ROUTES: ReadonlySet<string> = new Set(Object.keys(keptShapeNumbers()));
/** At most once a minute per key. */
export const WRITE_EVERY_MS = 60_000;
/** The big lists (a whole library, one to two megabytes) at most every five minutes. */
export const BIG_LIST_EVERY_MS = 5 * 60_000;
/** Which routes are big lists, and the only keys they are written for (the library's two kinds). */
const BIG_LISTS: Record<string, ReadonlySet<string>> = { 'GET /api/library/:kind': new Set(['movie', 'tv']) };
/** An answer that did not change is written again only this long after it was (its time, `at`, moves on). */
export const UNCHANGED_EVERY_MS = 60 * 60_000;
/** All the files together. A whole film library's list is one to two megabytes. */
export const MAX_BYTES = 6 * 1024 * 1024;
/** An answer older than this is not brought back. */
export const MAX_AGE_MS = 12 * 60 * 60_000;
/** The files' own form (1: tagged with Core's version, dropped; 2: with the route's shape number). */
const FORMAT = 2;

export type KeptDiskOptions = {
  dir: string;
  /** Per route written, its shape number now (the routes not named here are not written). */
  shapes?: Record<string, number>;
  maxBytes?: number;
  writeEveryMs?: number;
  bigListEveryMs?: number;
  maxAgeMs?: number;
  now?: () => number;
  log?: (m: string) => void;
};

/** An answer brought back from disk. */
export type Restored = { key: string; route: string; at: number; value: unknown };

type File = { name: string; bytes: number; savedAt: number; hash?: string; at?: number };
/** Per key: its last write, its one timer, whether a write runs, and `dropped`, counted up by each drop of its file. */
type Pace = { lastWrite: number; timer?: NodeJS.Timeout; writing: boolean; again: boolean; dropped: number };

export class KeptDisk {
  readonly dir: string;
  private shapes: Record<string, number>;
  private maxBytes: number;
  private writeEveryMs: number;
  private bigListEveryMs: number;
  private maxAgeMs: number;
  private now: () => number;
  private log: (m: string) => void;
  private files = new Map<string, File>();
  private pace = new Map<string, Pace>();
  /** Counted up by `forget`: a write begun before it does not stay. */
  private generation = 0;
  private running = new Set<Promise<void>>();
  private told = new Set<string>();
  /** What the start brought back and dropped, and the writes since (for State now). */
  readonly stats = { restored: 0, dropped: 0, writes: 0 };
  /** Asks the memory for what to write of a key now (null: nothing, e.g. changed since). Set by `KeptAnswers`. */
  read: (key: string) => { value: unknown; at: number } | null = () => null;

  constructor(o: KeptDiskOptions) {
    this.dir = o.dir;
    this.shapes = o.shapes ?? keptShapeNumbers();
    this.maxBytes = o.maxBytes ?? MAX_BYTES;
    this.writeEveryMs = o.writeEveryMs ?? WRITE_EVERY_MS;
    this.bigListEveryMs = o.bigListEveryMs ?? BIG_LIST_EVERY_MS;
    this.maxAgeMs = o.maxAgeMs ?? MAX_AGE_MS;
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
  }

  wants(route: string): boolean {
    return Object.hasOwn(this.shapes, route);
  }

  /** Whether this key of `route` is written: a route with a shape number, and of a big list only its known keys. */
  private persists(key: string, route: string): boolean {
    if (!this.wants(route) || !key.startsWith(`${route} `)) return false;
    const only = BIG_LISTS[route];
    return !only || only.has(key.slice(route.length + 1));
  }

  private nameOf(key: string): string {
    return `${createHash('sha256').update(key).digest('hex').slice(0, 24)}.json`;
  }

  /**
   * Reads what is on disk, once, at the start (before Core listens: no request can come meanwhile). Oldest first.
   * Drops (and removes) what cannot be read, a shape that changed, a route not written any more, too old, over the cap.
   */
  load(): Restored[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const found: (Restored & { name: string; bytes: number; savedAt: number; hash: string })[] = [];
    const drop = (name: string) => {
      this.stats.dropped++;
      fs.rmSync(path.join(this.dir, name), { force: true });
    };
    for (const name of names) {
      try {
        if (!name.endsWith('.json')) {
          // A `.tmp` left by a write a restart cut off.
          drop(name);
          continue;
        }
        const text = fs.readFileSync(path.join(this.dir, name), 'utf8');
        const f = JSON.parse(text) as { v?: number; shape?: number; key?: string; route?: string; at?: number; savedAt?: number; value?: unknown };
        const ok =
          f.v === FORMAT &&
          typeof f.key === 'string' &&
          typeof f.route === 'string' &&
          this.persists(f.key, f.route) &&
          f.shape === this.shapes[f.route] &&
          name === this.nameOf(f.key) &&
          typeof f.at === 'number' &&
          typeof f.savedAt === 'number' &&
          f.value !== undefined &&
          this.now() - f.at <= this.maxAgeMs;
        if (!ok) drop(name);
        else found.push({ key: f.key!, route: f.route!, at: f.at!, value: f.value, name, bytes: Buffer.byteLength(text), savedAt: f.savedAt!, hash: hashOf(JSON.stringify(f.value)) });
      } catch {
        try {
          drop(name);
        } catch {
          /* Left as it is: read again (and dropped) at the next start. */
        }
      }
    }
    // The newest first while they fit; the rest go.
    found.sort((a, b) => b.savedAt - a.savedAt);
    let total = 0;
    const kept: typeof found = [];
    for (const f of found) {
      if (total + f.bytes > this.maxBytes) {
        drop(f.name);
        continue;
      }
      total += f.bytes;
      kept.push(f);
      this.files.set(f.key, { name: f.name, bytes: f.bytes, savedAt: f.savedAt, hash: f.hash, at: f.at });
    }
    this.stats.restored = kept.length;
    if (kept.length || this.stats.dropped) this.log(`Kept page answers: ${kept.length} brought back from before the restart (${Math.round(total / 1024)} KB), ${this.stats.dropped} dropped (a shape changed, too old, unreadable or over the cap)`);
    return kept.reverse().map(({ key, route, at, value }) => ({ key, route, at, value }));
  }

  /** A new whole answer of `key` is in memory: written now, or at the end of this key's minute. */
  offer(key: string, route: string): void {
    if (!this.persists(key, route)) return;
    const p = this.pace.get(key) ?? { lastWrite: -Infinity, writing: false, again: false, dropped: 0 };
    this.pace.set(key, p);
    if (p.writing) {
      p.again = true;
      return;
    }
    if (p.timer) return;
    const wait = p.lastWrite + (BIG_LISTS[route] ? this.bigListEveryMs : this.writeEveryMs) - this.now();
    if (wait <= 0) this.track(this.write(key));
    else {
      p.timer = setTimeout(() => {
        p.timer = undefined;
        this.track(this.write(key));
      }, wait);
      p.timer.unref?.();
    }
  }

  /** The kept answer of `key` is no longer the page's (the engine's own answer came): its file goes too. */
  drop(key: string): void {
    const f = this.files.get(key);
    const p = this.pace.get(key);
    if (p?.timer) clearTimeout(p.timer);
    if (p) {
      p.timer = undefined;
      // A write of this key on its way does not stay (rule 3: it is checked when the write ends).
      p.dropped++;
    }
    if (!f) return;
    this.files.delete(key);
    this.track(fs.promises.rm(path.join(this.dir, f.name), { force: true }).catch(() => {}));
  }

  /** The owner changed something: nothing written before it may come back after a restart. */
  forget(): void {
    this.generation++;
    for (const p of this.pace.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.timer = undefined;
    }
    for (const key of [...this.files.keys()]) this.drop(key);
  }

  /** On disk now: how many answers and how many bytes. */
  size(): { files: number; bytes: number } {
    let bytes = 0;
    for (const f of this.files.values()) bytes += f.bytes;
    return { files: this.files.size, bytes };
  }

  /** Ends when every write and removal begun so far has ended (for tests). */
  async settled(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running]);
  }

  private track(p: Promise<void>) {
    this.running.add(p);
    void p.finally(() => this.running.delete(p)).catch(() => {});
  }

  private async write(key: string): Promise<void> {
    const p = this.pace.get(key);
    if (!p) return;
    const got = this.read(key);
    if (!got) return;
    const generation = this.generation;
    const dropped = p.dropped;
    const name = this.nameOf(key);
    const savedAt = this.now();
    p.lastWrite = savedAt;
    const valueText = JSON.stringify(got.value);
    const hash = hashOf(valueText);
    const onDisk = this.files.get(key);
    // The same answer as on disk: not written again (only once an hour, so its time moves on, MAX_AGE_MS).
    if (onDisk?.hash === hash && onDisk.at !== undefined && savedAt - onDisk.at < UNCHANGED_EVERY_MS) return;
    p.writing = true;
    try {
      const head = JSON.stringify({ v: FORMAT, shape: this.shapes[routeOf(key)], key, route: routeOf(key), at: got.at, savedAt });
      const text = `${head.slice(0, -1)},"value":${valueText}}`;
      const bytes = Buffer.byteLength(text);
      if (bytes > this.maxBytes) {
        if (!this.told.has(key)) this.log(`Kept page answers: the answer of ${routeOf(key)} is ${Math.round(bytes / 1024)} KB, more than all may take (${Math.round(this.maxBytes / 1024)} KB): not written`);
        this.told.add(key);
        this.drop(key);
        return;
      }
      // Room first: the least recently written go (never this key's own: it is replaced below).
      let total = bytes;
      for (const [k, f] of this.files) if (k !== key) total += f.bytes;
      const others = [...this.files].filter(([k]) => k !== key).sort((a, b) => a[1].savedAt - b[1].savedAt);
      for (const [k, f] of others) {
        if (total <= this.maxBytes) break;
        total -= f.bytes;
        this.drop(k);
      }
      await fs.promises.mkdir(this.dir, { recursive: true });
      const file = path.join(this.dir, name);
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, text, 'utf8');
      await fs.promises.rename(tmp, file);
      this.stats.writes++;
      // Rule 3: a change came while it was written, or this key's file was dropped meanwhile: it does not stay.
      if (generation !== this.generation || dropped !== p.dropped) await fs.promises.rm(file, { force: true });
      else this.files.set(key, { name, bytes, savedAt, hash, at: got.at });
    } catch (err) {
      const why = err instanceof Error && 'code' in err ? String((err as { code?: unknown }).code) : 'error';
      if (!this.told.has(`write:${why}`)) this.log(`Kept page answers: could not write to the data folder (${why}); the pages still work, only not across a restart`);
      this.told.add(`write:${why}`);
    } finally {
      p.writing = false;
      if (p.again) {
        p.again = false;
        this.offer(key, routeOf(key));
      }
    }
  }
}

function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

/** The route of a key `"<METHOD> <path> <key>"` (the key itself may be empty). */
function routeOf(key: string): string {
  const first = key.indexOf(' ');
  const second = key.indexOf(' ', first + 1);
  return second < 0 ? key : key.slice(0, second);
}
