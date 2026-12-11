/**
 * Plex files not on the disk (the owner, Dec 3: Plex's "Playback Error" on an episode that plays later, and no report
 * could show why). A likely cause: Plex's library still points at a file that is no longer there — moved by a rename, a
 * placement, a pack import, a disk that dropped off, an upgrade that replaced the file — until Plex scans that folder.
 *
 * The look (`PlexMissingParts`): every film and episode of Plex's libraries of films and shows, with each version's files
 * (Plex runs on the Mac itself: its paths are the Mac's paths, nothing to translate). Each file is put in one of:
 *  - on the disk; not on the disk (its folder is there and the file is not, or its folder is not there);
 *  - not looked at: its disk is away (`volumeMounted`: a disk that is gone is an empty folder on the Mac's own disk, and
 *    every file would read as missing, rule 5/6), its disk may be asleep (the timer's look only: a hard disk the
 *    keep-awake read has not read lately is left alone, so a look every few hours wakes nothing), on no library disk, a
 *    folder that could not be read (a refusal is not "gone"), or past the limits.
 * A folder is read once (a season of 20 episodes is one read, not 20); a name not in the list is asked once more by
 * itself (the Mac's disks ignore case and Unicode forms, a list does not). A disk that dropped off during the look turns
 * its "not on the disk" into "disk away" (rule 3: asked again after the look).
 * An item with a file not on the disk "has another copy" when another of its files is on the disk (then it is harmless:
 * Plex plays that one); "no other copy" only when every one of its files was looked at on a connected disk and none is
 * there — the case that ends in "Playback Error".
 *
 * The watch (`PlexGoneWatch`): one look at a time (a report during the timer's look joins it, rule 4), every 4 hours by
 * the timer counted from the last try (saved before the look begins, so a restart neither repeats it nor loses it), not
 * while somebody watches or the disks are busy (a copy, a move); and one on every report, in the background: the report
 * waits for it a while and otherwise shows the last look stored. Limits (rule 7): Plex's lists 60 s, the disk 2 minutes,
 * 50,000 files. Plex's lists are kept 15 minutes (two reports in a row read Plex once). Nothing in Plex is changed: a scan
 * of a folder whose file is gone could make Plex drop the item and its watch state while a move is about to bring it back.
 *
 * Stored (`plex.missingParts`): the last look (counts, and up to 30 examples with titles: the store and the report are
 * private), when the last try began, and the last failure. State now reads it back.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { LibraryFile, PlexClient, PlexSection } from './plex.ts';
import { failureKind } from './plex.ts';
import { volumeMounted } from '../system/disks.ts';
import { diskLabel, diskOfFile, type Roots } from '../system/playstarts.ts';

export const MISSING_PARTS_KEY = 'plex.missingParts';
/** How often the timer looks. */
export const EVERY_MS = 4 * 60 * 60_000;
/** How long Plex's lists are kept. */
const CACHE_MS = 15 * 60_000;
/** A look older than this is said in State now, never marked: the disks have moved on since. */
const FRESH_MS = 24 * 60 * 60_000;
const EXAMPLES = 30;

type Status = 'here' | 'missing' | 'away' | 'asleep' | 'outside' | 'notLooked';
type Library = { key: string; title: string; kind: 'films' | 'shows'; parts: number; missing: number; away: number; asleep: number; outside: number; error: string | null };
export type Example = {
  library: string;
  /** "Show S01E02" or "Film (2001)". */
  name: string;
  /** The file's folder; a season's folder with its show's. */
  folder: string;
  disk: string;
  otherCopy: 'yes' | 'no' | 'not known';
  folderGone: boolean;
  folderChangedAt: number | null;
};
export type MissingParts = {
  /** When the look began, and who asked. */
  at: number;
  why: 'timer' | 'report';
  ms: number;
  libraries: Library[];
  /** No other copy first, then not known, then harmless; each in Plex's order. */
  examples: Example[];
  /** Files not on the disk. */
  missing: number;
  /** Items with a file not on the disk, and of them those with no other copy. */
  items: number;
  noCopy: number;
  missingByDisk: Record<string, number>;
  noCopyByDisk: Record<string, number>;
  looked: number;
  total: number;
  stopped: 'cap' | 'time' | null;
  maxParts: number;
  diskLimitMs: number;
};
export type MissingRecord = { last?: MissingParts; triedAt?: number; failed?: { at: number; why: string } };
/** What Plex's lists gave, per library. */
export type PlexRead = { s: PlexSection; items: LibraryFile[]; error: string | null }[];

const pad = (n: number | undefined) => (typeof n === 'number' ? String(n).padStart(2, '0') : '??');
const nameOf = (it: LibraryFile, kind: 'films' | 'shows') =>
  kind === 'shows'
    ? `${it.grandparentTitle ?? 'a show'} S${pad(it.parentIndex)}E${pad(it.index)}`
    : it.title
      ? `${it.title}${it.year ? ` (${it.year})` : ''}`
      : `rating key ${it.ratingKey ?? '?'}`;
const folderOf = (file: string) => {
  const dir = path.dirname(file);
  const last = path.basename(dir);
  return /^(season \d+|specials)$/i.test(last) ? `${path.basename(path.dirname(dir))}/${last}` : last;
};
const nfc = (s: string) => s.normalize('NFC');

/** A promise waited for at most `ms`; a failure is 'late' too (it has told nothing). */
function within<T>(p: Promise<T>, ms: number): Promise<T | 'late'> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), Math.max(0, ms))))])
    .catch(() => 'late' as const)
    .finally(() => clearTimeout(timer));
}

export class PlexMissingParts {
  constructor(
    private plex: Pick<PlexClient, 'sections' | 'libraryFiles'>,
    private roots: () => Roots,
  ) {}
  // The Mac's side and the limits (replaced by the tests).
  mounted = (p: string) => volumeMounted(p);
  /** A folder's names; 'gone' when it is not there, 'error' when it could not be read (that is not "gone"). */
  list = (dir: string): Promise<string[] | 'gone' | 'error'> =>
    fs.promises.readdir(dir).catch((err: NodeJS.ErrnoException) => (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? ('gone' as const) : ('error' as const)));
  exists = (p: string) => fs.promises.stat(p).then(
    () => true,
    () => false,
  );
  changedAt = (dir: string): Promise<number | null> => fs.promises.stat(dir).then(
    (s) => s.mtimeMs,
    () => null,
  );
  readLimitMs = 60_000;
  diskLimitMs = 120_000;
  maxParts = 50_000;
  /** Folders read at once: a sleeping disk answers slowly, and a few in flight keep it from holding the rest. */
  parallel = 8;
  now = () => Date.now();

  /** Plex's lists of films and episodes, the libraries side by side, `readLimitMs` in all. */
  async readPlex(): Promise<PlexRead | string> {
    const from = this.now();
    let all: PlexSection[];
    try {
      all = await this.plex.sections();
    } catch (err) {
      // The kind of failure only: Plex's own text can hold a path.
      return `Plex did not answer (${failureKind(err)})`;
    }
    const sections = all.filter((s) => s.type === 'movie' || s.type === 'show');
    const limit = Math.max(1, this.readLimitMs - (this.now() - from));
    return Promise.all(
      sections.map((s) =>
        this.plex.libraryFiles(s.key, s.type === 'movie' ? 1 : 4, limit).then(
          (items) => ({ s, items, error: null as string | null }),
          (err) => ({ s, items: [] as LibraryFile[], error: failureKind(err) }),
        ),
      ),
    );
  }

  /** Plex read, then the disk looked at. `skip`: disks not to look into now (may be asleep). */
  async read(skip?: (disk: string) => boolean, why: MissingParts['why'] = 'report'): Promise<MissingParts | string> {
    const at = this.now();
    const r = await this.readPlex();
    return typeof r === 'string' ? r : this.lookDisk(r, skip, why, at);
  }

  async lookDisk(read: PlexRead, skip?: (disk: string) => boolean, why: MissingParts['why'] = 'report', at = this.now()): Promise<MissingParts> {
    // Read after the wait for Plex (rule 3): the disks of now.
    const roots = this.roots();
    const libraries: Library[] = [];
    type Part = { lib: Library; item: number; file: string; disk: string; status: Status };
    type Item = { lib: Library; it: LibraryFile; parts: Part[] };
    const parts: Part[] = [];
    const items: Item[] = [];
    for (const r of read) {
      const kind = r.s.type === 'movie' ? 'films' : 'shows';
      const lib: Library = { key: r.s.key, title: r.s.title, kind, parts: 0, missing: 0, away: 0, asleep: 0, outside: 0, error: r.error };
      libraries.push(lib);
      for (const it of r.items) {
        const item: Item = { lib, it, parts: [] };
        for (const m of it.Media ?? [])
          for (const p of m.Part ?? []) {
            if (!p.file) continue;
            const part: Part = { lib, item: items.length, file: p.file, disk: diskOfFile(p.file, roots), status: 'notLooked' };
            lib.parts++;
            parts.push(part);
            item.parts.push(part);
          }
        if (item.parts.length) items.push(item);
      }
    }

    const started = this.now();
    const left = () => this.diskLimitMs - (this.now() - started);
    const rootOf = (disk: string) => (disk === 'main' ? roots.main : roots.extra.find((x) => x.slug === disk)?.root) ?? null;
    // A disk is looked into only while it is mounted and its library folder can be read.
    const there = new Map<string, Promise<boolean | 'late'>>();
    const diskThere = (disk: string) => {
      if (!there.has(disk)) {
        const root = rootOf(disk);
        there.set(disk, root && this.mounted(root) ? within(this.list(root), left()).then((l) => (l === 'late' ? 'late' : Array.isArray(l))) : Promise.resolve(false));
      }
      return there.get(disk)!;
    };
    const lists = new Map<string, Promise<string[] | 'gone' | 'error' | 'late'>>();
    const listOf = (dir: string) => {
      if (!lists.has(dir)) lists.set(dir, within(this.list(dir), left()));
      return lists.get(dir)!;
    };

    let looked = 0;
    let stopped: MissingParts['stopped'] = parts.length > this.maxParts ? 'cap' : null;
    const todo = parts.slice(0, this.maxParts);
    let next = 0;
    const one = async (p: Part): Promise<'late' | void> => {
      if (p.disk === 'other') return void (p.status = 'outside');
      if (skip?.(p.disk)) return void (p.status = 'asleep');
      const t = await diskThere(p.disk);
      if (t === 'late') return 'late';
      if (!t) return void (p.status = 'away');
      if (left() <= 0) return 'late';
      const names = await listOf(path.dirname(p.file));
      if (names === 'late') return 'late';
      if (names === 'error') return; // could not be read: not looked at
      if (Array.isArray(names) && names.some((n) => nfc(n) === nfc(path.basename(p.file)))) {
        looked++;
        return void (p.status = 'here');
      }
      if (Array.isArray(names)) {
        // Not in the list as spelled: asked by itself (another case or Unicode form is the same file on the Mac).
        const here = await within(this.exists(p.file), left());
        if (here === 'late') return 'late';
        if (here) {
          looked++;
          return void (p.status = 'here');
        }
      }
      looked++;
      p.status = 'missing';
    };
    const worker = async () => {
      while (next < todo.length && stopped !== 'time') {
        if ((await one(todo[next++])) === 'late') stopped = 'time';
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, this.parallel) }, worker));

    // Asked again after the look (rule 3): a disk that left meanwhile is an empty folder now, not files gone.
    const leftDisks = new Set<string>();
    for (const d of new Set(parts.filter((p) => p.status === 'missing').map((p) => p.disk))) {
      const root = rootOf(d);
      if (!root || !this.mounted(root)) leftDisks.add(d);
    }
    for (const p of parts) {
      if (p.status === 'missing' && leftDisks.has(p.disk)) {
        p.status = 'away';
        looked--;
      }
      if (p.status === 'missing') p.lib.missing++;
      else if (p.status === 'away') p.lib.away++;
      else if (p.status === 'asleep') p.lib.asleep++;
      else if (p.status === 'outside') p.lib.outside++;
    }

    const missingByDisk: Record<string, number> = {};
    const noCopyByDisk: Record<string, number> = {};
    const hit: { item: Item; first: Part; otherCopy: Example['otherCopy'] }[] = [];
    for (const item of items) {
      const gone = item.parts.filter((p) => p.status === 'missing');
      if (!gone.length) continue;
      for (const p of gone) missingByDisk[p.disk] = (missingByDisk[p.disk] ?? 0) + 1;
      const otherCopy = item.parts.some((p) => p.status === 'here') ? 'yes' : item.parts.every((p) => p.status === 'missing') ? 'no' : 'not known';
      if (otherCopy === 'no') noCopyByDisk[gone[0].disk] = (noCopyByDisk[gone[0].disk] ?? 0) + 1;
      hit.push({ item, first: gone[0], otherCopy });
    }
    const rank = { no: 0, 'not known': 1, yes: 2 } as const;
    const chosen = hit.map((h, i) => ({ ...h, i })).sort((a, b) => rank[a.otherCopy] - rank[b.otherCopy] || a.i - b.i).slice(0, EXAMPLES);
    const examples = await Promise.all(
      chosen.map(async ({ item, first, otherCopy }) => {
        const dir = path.dirname(first.file);
        const names = await (lists.get(dir) ?? Promise.resolve('late' as const));
        const folderGone = names === 'gone';
        // When the folder last changed: cheap (the folder was just read), and each waited for 2 s at most.
        const changed = folderGone ? 'late' : await within(this.changedAt(dir), 2_000);
        return {
          library: item.lib.key,
          name: nameOf(item.it, item.lib.kind),
          folder: folderOf(first.file),
          disk: first.disk,
          otherCopy,
          folderGone,
          folderChangedAt: changed === 'late' ? null : changed,
        } satisfies Example;
      }),
    );
    return {
      at,
      why,
      ms: this.now() - at,
      libraries,
      examples,
      missing: Object.values(missingByDisk).reduce((n, x) => n + x, 0),
      items: hit.length,
      noCopy: hit.filter((h) => h.otherCopy === 'no').length,
      missingByDisk,
      noCopyByDisk,
      looked,
      total: parts.length,
      stopped,
      maxParts: this.maxParts,
      diskLimitMs: this.diskLimitMs,
    };
  }
}

const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const whyWords = (w: MissingParts['why']) => (w === 'report' ? 'on the report' : 'by the 4-hourly look');
const byDisk = (by: Record<string, number>, roots: Pick<Roots, 'extra'>) => {
  const order = (d: string) => (d === 'main' ? -1 : d === 'other' ? 1e6 : roots.extra.findIndex((x) => x.slug === d));
  return Object.entries(by)
    .filter(([, n]) => n > 0)
    .sort((a, b) => order(a[0]) - order(b[0]))
    .map(([d, n]) => `${diskLabel(d, roots)} ${n}`)
    .join(', ');
};

/** The report's section "Plex files not on the disk". Titles are in it: the report is private. */
export function missingPartsSection(r: MissingParts | string, roots: Pick<Roots, 'extra'>): string {
  if (typeof r === 'string') return r;
  if (!r.libraries.length) return 'No Plex library of films or shows.';
  const out = [`Looked at ${utc(r.at)} ${whyWords(r.why)}, in ${Math.round(r.ms / 1000)} s.`];
  for (const l of r.libraries)
    out.push(
      l.error
        ? `Library ${l.key} "${l.title}" (${l.kind}): Plex did not answer (${l.error})`
        : `Library ${l.key} "${l.title}" (${l.kind}): ${l.parts} part(s) in Plex; ${l.missing} not on the disk; not looked at: ${l.away} disk away, ${l.asleep} disk may be asleep, ${l.outside} outside the library disks`,
    );
  const why = r.stopped === 'cap' ? ` (at most ${r.maxParts} parts are looked at)` : r.stopped === 'time' ? ` (the look stops after ${Math.round(r.diskLimitMs / 1000)} s; the counts above are of the parts looked at)` : '';
  out.push(`Looked at ${r.looked} of ${r.total} part(s)${why}.`);
  out.push(
    `Items with a file not on the disk: ${r.items}; with no other copy on the disk: ${r.noCopy}${r.noCopy ? ` (${byDisk(r.noCopyByDisk, roots)}: Plex says "Playback Error" on these until the file is back or Plex scans the folder)` : ''}.`,
  );
  if (r.examples.length) {
    out.push(`Examples (${r.examples.length} of ${r.items}; no other copy first):`);
    for (const e of r.examples) {
      const copy = e.otherCopy === 'yes' ? 'yes (harmless)' : e.otherCopy;
      const folder = e.folderGone ? 'the folder is not there' : e.folderChangedAt !== null ? `the folder last changed ${new Date(e.folderChangedAt).toISOString().slice(0, 16).replace('T', ' ')}Z` : 'when the folder changed: not known';
      out.push(`  ${e.name} — folder "${e.folder}" on ${diskLabel(e.disk, roots)}; another copy: ${copy}; ${folder}`);
    }
  }
  return out.join('\n');
}

/**
 * State now: "Plex files not on the disk: N (M with no other copy)" from the last look; none when it found none. `!!`
 * only for items with no copy on a connected disk, from a look of the last day.
 */
export function missingPartsLine(k: MissingRecord | null | undefined, roots: Pick<Roots, 'extra'>, now: number): { machine: string; state: string; detail: string; broken: string[] } | null {
  const machine = 'Plex files not on the disk';
  const last = k?.last && typeof k.last.missing === 'number' ? k.last : null;
  if (k?.failed && (!last || k.failed.at > last.at))
    return { machine, state: 'not known', detail: `the last look at ${utc(k.failed.at)} failed: ${k.failed.why}${last ? `; the one before (${utc(last.at)}) found ${last.missing} (${last.noCopy} with no other copy)` : ''}`, broken: [] };
  if (!last || !last.missing) return null;
  const fresh = now - last.at < FRESH_MS;
  return {
    machine,
    state: `${last.missing} (${last.noCopy} with no other copy)`,
    detail: `${byDisk(last.missingByDisk, roots)}; looked at ${utc(last.at)} ${whyWords(last.why)}${fresh ? '' : ' (the look is older than a day)'} (the report's section "Plex files not on the disk")`,
    broken:
      fresh && last.noCopy > 0
        ? [`${last.noCopy} item(s) in Plex have no file on a connected disk (${byDisk(last.noCopyByDisk, roots)}): Plex says "Playback Error" on them until the file is back or Plex scans the folder`]
        : [],
  };
}

export interface WatchDeps {
  /** A look with Plex's client; null when Plex is not connected. */
  look: () => PlexMissingParts | null;
  state: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void };
  roots: () => Roots;
  /** Nobody watches now (the timer's look waits for that). */
  nobody: () => boolean;
  /** Why the disks are busy now (a copy, a move), or null. */
  busy: () => string | null;
  /** A disk the timer's look leaves alone: a hard disk that may be asleep. */
  mayBeAsleep: (disk: string) => boolean;
  now?: () => number;
  log: (m: string) => void;
}

export class PlexGoneWatch {
  private flight: Promise<MissingParts | string> | null = null;
  private cached: { at: number; read: PlexRead } | null = null;
  private timer: NodeJS.Timeout | null = null;
  constructor(private d: WatchDeps) {}
  private now() {
    return (this.d.now ?? Date.now)();
  }
  private record() {
    return this.d.state.get<MissingRecord>(MISSING_PARTS_KEY) ?? {};
  }

  /** One look at a time: a second asker gets the look in flight (rule 4). */
  run(why: MissingParts['why']): Promise<MissingParts | string> {
    if (this.flight) return this.flight;
    const f = this.look(why).finally(() => {
      if (this.flight === f) this.flight = null;
    });
    this.flight = f;
    return f;
  }

  private async look(why: MissingParts['why']): Promise<MissingParts | string> {
    const m = this.d.look();
    if (!m) return '(Plex not connected)';
    m.now = () => this.now();
    const at = this.now();
    // Saved before the look begins: a look a restart cuts off still counts as a try (no look at every start).
    this.d.state.set(MISSING_PARTS_KEY, { ...this.record(), triedAt: at });
    let read = this.cached && at - this.cached.at < CACHE_MS ? this.cached.read : null;
    if (!read) {
      const r = await m.readPlex();
      if (typeof r === 'string') {
        this.d.state.set(MISSING_PARTS_KEY, { ...this.record(), failed: { at, why: r } });
        return r;
      }
      read = r;
      // Only a whole answer is kept: a library that did not answer is asked again next time.
      this.cached = r.every((x) => !x.error) ? { at, read: r } : null;
    }
    const res = await m.lookDisk(read, why === 'timer' ? this.d.mayBeAsleep : undefined, why, at);
    // Read again after the wait (rule 3): what another writer saved meanwhile is kept.
    const { failed: _f, ...rest } = this.record();
    this.d.state.set(MISSING_PARTS_KEY, { ...rest, last: res });
    if (res.noCopy) this.d.log(`Plex files not on the disk: ${res.missing} (${res.noCopy} item(s) with no other copy)`);
    return res;
  }

  /** The timer: a look when one is due and the moment is right; says what it did (for the tests). */
  async tick(): Promise<string> {
    if (this.flight) return 'running';
    const rec = this.record();
    if (this.now() - Math.max(rec.triedAt ?? 0, rec.last?.at ?? 0) < EVERY_MS) return 'not due';
    if (!this.d.nobody()) return 'somebody watches';
    const busy = this.d.busy();
    if (busy) return busy;
    if (!this.d.look()) return 'no Plex';
    await this.run('timer');
    return 'looked';
  }

  /** Every 10 minutes, the first 10 minutes after the start (Core's own start is busy enough). */
  start() {
    const go = () => void this.tick().catch((err) => this.d.log(`Plex files not on the disk: the look failed (${err instanceof Error ? err.message : String(err)})`));
    this.timer = setInterval(go, 10 * 60_000);
    this.timer.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The report's section: the look it starts (or joins) if it ends within `waitMs`, else the last one stored. */
  async forReport(waitMs = 35_000): Promise<string> {
    const p = this.run('report').catch((err) => `(failed: ${err instanceof Error ? err.message : String(err)})`);
    const r = await within(p, waitMs);
    if (r !== 'late') return missingPartsSection(r, this.d.roots());
    const last = this.record().last;
    return [
      `A look this report started is still running (it ends by itself within about 3 minutes; State now and the next report show it).`,
      last ? `The last look:\n${missingPartsSection(last, this.d.roots())}` : 'No look has ended yet.',
    ].join('\n');
  }
}

/** The watch while Core runs (null in tests, and before Plex reading is set up). */
export const plexGone: { instance: PlexGoneWatch | null } = { instance: null };
