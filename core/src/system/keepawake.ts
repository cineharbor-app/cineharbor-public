/**
 * The keep-awake read (docs 6.25; the plan's A11, design 9.1). A hard disk that holds a title may fall asleep, and a
 * play from it then waits for the disk to spin up. Every `EVERY_MS` each hard library disk that holds at least one title
 * (never Main, which plays all day, and never the fast SSD) gets one small read at a random place of a random large
 * library file on it, a place unlikely to be in any cache. The owner is asked nothing about sleep, and Core never changes
 * a power setting of the Mac: it only reads.
 *
 * One read form: a child process, `/bin/dd if=<file> bs=4096 count=1 skip=<n> of=/dev/null`, with a time limit (a hung
 * read on a stalled disk never holds one of Core's own file threads, which every file call of Core shares), after
 * `volumeMounted` (a disk that is gone is a folder on the Mac's own disk), one at a time per disk (a read still running
 * there means the next is skipped, not queued). Each read's time is kept for State now ("Disks awake").
 */
import { execFile } from 'node:child_process';
import { volumeMounted } from './disks.ts';

export const AWAKE_KEY = 'disks.awake';
/** How often each disk is read (the design's 4 minutes until its ladder measures the disks' own sleep times). */
export const EVERY_MS = 4 * 60_000;
/** A read that takes longer is cut, and marked in State now (the design's K38). */
export const READ_LIMIT_MS = 90_000;
const BLOCK = 4096;

export type AwakeRead = { at: number; ms: number; outcome: 'read' | 'cut' | 'failed' | 'not mounted'; file?: string };
export type AwakeRecord = Record<string, AwakeRead>;

export interface AwakeDeps {
  state: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void };
  /** The hard library disks (never Main, never the fast SSD), by slug and folder on the Mac. */
  disks: () => { slug: string; root: string }[];
  /** Large library files of a disk's titles on the Mac (none: the disk holds no title, and is not read). */
  files: (slug: string) => Promise<{ path: string; size: number }[]>;
  mounted?: (p: string) => boolean;
  /** The read itself (a test may give its own command); answers when it ended, rejects on a failure or the limit. */
  read?: (file: string, skip: number, limitMs: number) => Promise<void>;
  limitMs?: number;
  random?: () => number;
  now?: () => number;
  log: (m: string) => void;
}

/**
 * The disks kept awake: only while the placement stage is on (and its kill switch off), only a hard disk (`hard`: never
 * the fast SSD) whose downloads are not off. Main is never in the list. The three empty disks of day one are not read.
 */
export function keptAwake<D extends { slug: string; root: string; downloads?: string }>(disks: D[], stageOn: boolean, hard: (root: string) => boolean): D[] {
  if (!stageOn) return [];
  return disks.filter((d) => (d.downloads ?? 'off') !== 'off' && hard(d.root));
}

/** The real read: `dd` in a child process, cut at the limit. */
export const ddRead = (file: string, skip: number, limitMs: number, dd = '/bin/dd'): Promise<void> =>
  new Promise((res, rej) => execFile(dd, [`if=${file}`, `bs=${BLOCK}`, 'count=1', `skip=${skip}`, 'of=/dev/null'], { timeout: limitMs, killSignal: 'SIGKILL' }, (err) => (err ? rej(err) : res())));

export class KeepAwake {
  /** The disks whose read runs now (one at a time per disk). */
  private running = new Set<string>();
  constructor(private d: AwakeDeps) {}
  private now() {
    return (this.d.now ?? Date.now)();
  }

  /** One round: a read on each disk whose last one ended; never waits for one (each runs on its own). */
  round(): Promise<void>[] {
    return this.d.disks().map((disk) => (this.running.has(disk.slug) ? Promise.resolve() : this.one(disk)));
  }

  private async one(disk: { slug: string; root: string }): Promise<void> {
    this.running.add(disk.slug);
    try {
      if (!(this.d.mounted ?? volumeMounted)(disk.root)) return this.note(disk.slug, { at: this.now(), ms: 0, outcome: 'not mounted' });
      const files = (await this.d.files(disk.slug).catch(() => [])).filter((f) => f.size > BLOCK);
      if (!files.length) return; // no title on it: nothing to keep awake
      const rnd = this.d.random ?? Math.random;
      const f = files[Math.floor(rnd() * files.length)];
      const skip = Math.floor(rnd() * Math.floor(f.size / BLOCK));
      // Asked again right before the read (rule 3): the disk may have gone while the list was read.
      if (!(this.d.mounted ?? volumeMounted)(disk.root)) return this.note(disk.slug, { at: this.now(), ms: 0, outcome: 'not mounted' });
      const limit = this.d.limitMs ?? READ_LIMIT_MS;
      const t0 = this.now();
      const outcome = await (this.d.read ?? ddRead)(f.path, skip, limit).then(
        () => 'read' as const,
        (err: NodeJS.ErrnoException & { killed?: boolean }) => (err?.killed || this.now() - t0 >= limit ? ('cut' as const) : ('failed' as const)),
      );
      const ms = this.now() - t0;
      this.note(disk.slug, { at: t0, ms, outcome, file: f.path });
      if (outcome !== 'read') this.d.log(`Keep awake: the read on ${disk.slug} ${outcome === 'cut' ? `took over ${Math.round(limit / 1000)} s and was cut` : 'failed'}`);
    } finally {
      this.running.delete(disk.slug);
    }
  }

  private note(slug: string, r: AwakeRead) {
    this.d.state.set(AWAKE_KEY, { ...(this.d.state.get<AwakeRecord>(AWAKE_KEY) ?? {}), [slug]: r });
  }

  start(everyMs = EVERY_MS): () => void {
    const tick = () => {
      for (const p of this.round()) p.catch((err) => this.d.log(`Keep awake: a read failed (${err instanceof Error ? err.message : String(err)})`));
    };
    const id = setInterval(tick, everyMs);
    id.unref();
    return () => clearInterval(id);
  }
}

/** State now: "Disks awake" — per disk, its last read; `!!` a read cut at the limit. No line while no disk was read. */
export function awakeLine(rec: AwakeRecord | null, label: (slug: string) => string, now: number): { machine: string; state: string; broken: string[] } | null {
  const all = Object.entries(rec ?? {});
  if (!all.length) return null;
  const broken = all.filter(([, r]) => r.outcome === 'cut' && now - r.at < 60 * 60_000).map(([s, r]) => `the keep-awake read on ${label(s)} took over ${Math.round(r.ms / 1000)} s`);
  const words = all.map(([s, r]) => `${label(s)}: keep-awake on, last read ${r.outcome === 'read' ? `${r.ms} ms` : r.outcome} at ${new Date(r.at).toISOString().slice(11, 16)} UTC`);
  return { machine: 'Disks awake', state: words.join('; '), broken };
}
