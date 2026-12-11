/**
 * Low space per disk (docs 6.25, design 3.7.2; the plan's B8). From stage (b) on, each disk that takes downloads (Main
 * included) has its own stop line (K5: `min(200 GB, size/10)` of free bytes). Under it, every unfinished torrent saved
 * there that is **not from the private site** is stopped, its hash saved first (`disks.lowSpace`, rule 1); back over
 * twice the line (K8), only those are started again, through the start gate. A private-site torrent is never stopped for
 * space (stopping one early is a hit and run): its room was asked before it was taken (engines/roomcheck.ts), and its
 * bytes still to come count as reserved. A torrent whose tracker is not said counts as the private site's (rule 5).
 *
 * While a hash is in the record (stopping or stopped), the start gate holds it (`lowSpaceHeld`), whoever asks: a resume,
 * the cleaner, the stuck limit, "new only". Only this machine starts it, after taking it out of the held set (phase
 * `starting`, saved first). An unread list, or a disk not mounted or not read, changes nothing (rule 6).
 */
import fs from 'node:fs';
import type { StateStore } from '../discovery/candidates.ts';
import { stopLineOf } from '../engines/roomcheck.ts';
import { listTellsNothing, type QuietRow } from './quietall.ts';
import { countedAsSite } from '../sites/index.ts';
import type { SeedMemory } from '../sites/site.ts';

export const LOW_KEY = 'disks.lowSpace';
export const PER_DISK_SPACE_KEY = 'disks.spacePerDisk';
export const LOW_EVERY_MS = 5 * 60_000;
export type LowRecord = Record<string, { phase: 'stopping' | 'stopped' | 'starting'; since: number; hashes: string[] }>;
export type SpacePerDisk = { at: number; disks: Record<string, { size: number; free: number; stop: number; stopped: number; privateLeft: number }> };

type Row = QuietRow & { hash: string; save_path?: string; amount_left?: number; progress?: number; state?: string };

/** The hashes the start gate holds for low space (stopping or stopped; not those being started by this machine). */
export function lowSpaceHeld(get: <T>(k: string) => T | null): Set<string> {
  const r = get<LowRecord>(LOW_KEY) ?? {};
  return new Set(Object.values(r).flatMap((x) => (x.phase === 'starting' ? [] : x.hashes.map((h) => h.toLowerCase()))));
}

export interface LowSpaceDeps {
  state: Pick<StateStore, 'get' | 'set'>;
  /** Stage (b) on: before it, nothing (Main keeps today's Discovery stop only). */
  open: () => boolean;
  /** The disks that take downloads now: 'main' and the slugs on, closed or draining, with their roots. */
  disks: () => { disk: string; root: string }[];
  mounted: (root: string) => boolean;
  space: (root: string) => Promise<{ size: number; free: number } | null>;
  diskOf: (savePath: string) => string | null;
  qbit: () => { torrents: (ms?: number) => Promise<unknown[]>; stopTorrents: (h: string[]) => Promise<unknown>; startTorrents: (h: string[]) => Promise<{ done: string[]; held: { hash: string }[] } | void> };
  seedMemory: () => SeedMemory | null;
  /** Why nothing may be started now (downloads paused, the engines held, Stop everything), null: it may. Not given: never. */
  quiet?: () => string | null;
  log: (m: string) => void;
  now?: () => number;
}

export class DiskLowSpace {
  private running = false;
  constructor(private d: LowSpaceDeps) {}
  private now() {
    return (this.d.now ?? Date.now)();
  }
  private get rec(): LowRecord {
    return this.d.state.get<LowRecord>(LOW_KEY) ?? {};
  }
  private save(disk: string, v: LowRecord[string] | null) {
    const all = { ...this.rec };
    if (v) all[disk] = v;
    else delete all[disk];
    this.d.state.set(LOW_KEY, all);
  }

  async look(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.once();
    } finally {
      this.running = false;
    }
  }

  private async once(): Promise<void> {
    // A record left from before (stage (b) closed by the kill switch) still starts what it stopped.
    if (!this.d.open() && !Object.keys(this.rec).length) return;
    const q = this.d.qbit();
    const list = (await q.torrents(60_000).catch(() => null)) as Row[] | null;
    if (!list || listTellsNothing(list, this.d.seedMemory(), this.now())) return;
    const per: SpacePerDisk = { at: this.now(), disks: {} };
    const known = new Set(this.d.disks().map((x) => x.disk));
    for (const { disk, root } of this.d.disks()) {
      if (!this.d.mounted(root)) continue;
      const sp = await this.d.space(root).catch(() => null);
      if (!sp || sp.size <= 0) continue;
      const stop = stopLineOf(sp.size);
      const rows = list.filter((t) => this.d.diskOf(t.save_path ?? '') === disk && (t.progress ?? 0) < 1);
      // (With no site installed no row is a site's: one whose tracker is not named yet is stopped like any other.)
      const isPrivate = (t: Row) => countedAsSite(t as never);
      const privateLeft = rows.filter(isPrivate).reduce((n, t) => n + Math.max(0, t.amount_left ?? 0), 0);
      const r = this.rec[disk];
      per.disks[disk] = { size: sp.size, free: sp.free, stop, stopped: r && r.phase !== 'starting' ? r.hashes.length : 0, privateLeft };
      if (this.d.open() && sp.free < stop) {
        // Already stopped there: a public download added since is stopped too.
        const stopNow = rows.filter((t) => !isPrivate(t) && !/^(stopped|paused)/i.test(t.state ?? '') && !(r?.phase === 'stopped' && r.hashes.includes(t.hash.toLowerCase()))).map((t) => t.hash.toLowerCase());
        if (r?.phase === 'stopped' && !stopNow.length) continue;
        const hashes = [...new Set([...(r?.hashes ?? []), ...stopNow])];
        if (!hashes.length) continue;
        // The intent first (rule 1): a restart in between still holds them and starts them later.
        this.save(disk, { phase: 'stopping', since: r?.since ?? this.now(), hashes });
        this.d.log(`Space per disk: ${disk} is under its stop line (${Math.round(sp.free / 1e9)} GB free) — ${stopNow.length} public download(s) there stopped; the private site's keep going`);
        if (stopNow.length) await q.stopTorrents(stopNow).catch(() => {});
        this.save(disk, { phase: 'stopped', since: r?.since ?? this.now(), hashes });
        per.disks[disk].stopped = hashes.length;
        continue;
      }
      if (r && (sp.free > 2 * stop || !this.d.open())) await this.startAgain(disk, r, list);
    }
    // A disk no longer taking downloads (or gone from the list): what it stopped is started again (the gate decides).
    for (const [disk, r] of Object.entries(this.rec)) if (!known.has(disk)) await this.startAgain(disk, r, list);
    this.d.state.set(PER_DISK_SPACE_KEY, per);
  }

  /** Back over twice its line: only what it stopped, still listed and still stopped, is started; the rest is forgotten. */
  private async startAgain(disk: string, r: LowRecord[string], list: Row[]): Promise<void> {
    // Not while downloads are paused, the engines are held or Stop everything runs: those own the stops then; the next
    // look starts them (review, Nov 27).
    const quiet = this.d.quiet?.() ?? null;
    if (quiet) return;
    const byHash = new Map(list.map((t) => [t.hash.toLowerCase(), t]));
    const still = r.hashes.filter((h) => byHash.has(h) && /^(stopped|paused)/i.test(byHash.get(h)!.state ?? ''));
    this.save(disk, { ...r, phase: 'starting', hashes: still });
    const out = still.length ? await this.d.qbit().startTorrents(still).catch(() => null) : { done: [], held: [] };
    // Not answered: the record stays `starting`, asked again next look. Held by the gate (its disk away): kept.
    if (!out) return;
    const held = (out as { held?: { hash: string }[] }).held?.map((x) => x.hash.toLowerCase()) ?? [];
    this.save(disk, held.length ? { ...r, phase: 'starting', hashes: held } : null);
    if (still.length) this.d.log(`Space per disk: ${disk} has room again — ${still.length - held.length} download(s) it stopped started${held.length ? `, ${held.length} held by the start gate` : ''}`);
  }

  start(): () => void {
    const go = () => void this.look().catch((err) => this.d.log(`Space per disk: a look failed (${err instanceof Error ? err.message : String(err)})`));
    const id = setInterval(go, LOW_EVERY_MS);
    id.unref();
    return () => clearInterval(id);
  }
}

/** State now's "Space per disk" (no line before any look): per disk used %, free, stop line, stopped for space. */
export function spacePerDiskLine(
  get: <T>(k: string) => T | null,
  label: (disk: string) => string,
): { machine: string; state: string; since?: string; detail?: string; broken: string[] } | null {
  const per = get<SpacePerDisk>(PER_DISK_SPACE_KEY);
  if (!per) return null;
  const rec = get<LowRecord>(LOW_KEY) ?? {};
  const broken: string[] = [];
  const gb = (n: number) => `${Math.round(n / 1e9)} GB`;
  const parts = Object.entries(per.disks).map(([disk, x]) => {
    // The private site's downloads there need more than what is left above a quarter of the stop line: they may not finish.
    if (x.privateLeft > x.free - x.stop / 4) broken.push(`${label(disk)}: the private site's downloads still need ${gb(x.privateLeft)}, more than its free room above a quarter of its stop line`);
    return `${label(disk)} ${Math.round((1 - x.free / x.size) * 100)}% used, ${gb(x.free)} free, stop line ${gb(x.stop)}${x.stopped ? `, ${x.stopped} stopped for space` : ''}`;
  });
  const stopped = Object.values(rec).filter((r) => r.phase !== 'starting').length;
  return { machine: 'Space per disk', state: stopped ? `${stopped} disk(s) under the stop line` : 'every disk above its stop line', since: new Date(per.at).toISOString(), detail: parts.join('; '), broken };
}

/** The Mac's free room of a folder, asynchronous with a limit (a sleeping disk must not hold Core). */
export async function spaceOf(root: string, ms = 30_000): Promise<{ size: number; free: number } | null> {
  const t = new Promise<null>((res) => setTimeout(() => res(null), ms).unref());
  const s = fs.promises.statfs(root).then((x) => ({ size: x.blocks * x.bsize, free: x.bavail * x.bsize }), () => null);
  return Promise.race([s, t]);
}
