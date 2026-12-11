import { seasonPlaceOpen } from '../engines/seasonopen.ts';
/**
 * "Move all" from one library disk to another, and "Cancel the move and bring everything back".
 *
 * Why this exists (21 November 2026): "Move all" used to hand the whole library to Sonarr and Radarr at once (their
 * editors with every id, `moveFiles: true`). They set the NEW path of every title at once and copied the files one
 * title at a time, through the engines' host. For hours every title not copied yet pointed where its files were not:
 * the engines' periodic refresh dropped their files ("missing"), RSS grabbed copies the owner already had (from a private site
 * too: they cannot be deleted early), the show's page lost its Watch buttons, and the file traffic through OrbStack's
 * virtual machine stalled the engines' host.
 *
 * Now Core keeps its own saved queue, and moves ONE title at a time, itself, on the Mac (rsync, one file at a time,
 * each with a time limit): copy, compare sizes, tell the engine the new path WITHOUT moving files and rescan that one
 * title, ask Plex to scan, and only then delete the old copy (never a file a torrent seeds from). The engine's path of
 * a title changes only once its files are all at the new place, so at any moment at most one title per engine (in
 * fact one in all) has a path whose files are not complete. Each title's phase is saved before each step: a restart of
 * Core, of the engines' host or of the Mac carries on from the saved queue, and a title found half-way is looked at
 * (where are its files really?) before the next one.
 *
 * The cancel ("back") runs the same machine the other way, after stopping whatever the engines' old bulk move still
 * does, and pointing every title whose files never left the original disk back to them first (no bytes copied).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SettingsStore } from '../settings.ts';
import type { StackManager } from '../stack/manager.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { diskMount, LIBRARY } from '../stack/layout.ts';
import { diskInfo, listDisks, makeDirOnDisk, volumeMounted } from './disks.ts';
import { toHostPath } from '../notify/imports.ts';
import { fromSite, names, siteIndexer, sitesLabel } from '../sites/index.ts';
import { CLEAR_FOR, playsNow, type PlayLook } from './movewait.ts';

const run = promisify(execFile);
export const MOVE_ALL = 'disks.moveAll';
/**
 * The start of the last cancel, kept apart from the run: the card's OK removes the run, and with it the run's start
 * (the owner, Nov 23: closing "Everything is back" brought the cancel offer back for the same old bulk moves). The old
 * bulk moves that began before it are handled for good.
 */
export const BACK_HANDLED = 'disks.moveAll.handledUpTo';
/** Room left free on the disk a title is copied to (the same margin as every move: a disk must never fill up). */
const MARGIN = 30e9;
/** A title not done after this many tries is left where it is, said, and the queue goes on (rule 7). */
const MAX_TRIES = 20;
/** A finished run is shown on the card for this long. */
const SHOWN_FOR = 3 * 86_400_000;
const VIDEO = /\.(mkv|mp4|m4v|avi|mov|ts|m2ts|wmv|mpg|mpeg|webm)$/i;

type Kind = 'movie' | 'tv';
/** queued → copying → copied → engine-told → scanned → old-deleted. `failed`: left as it is, and said. */
export type TitlePhase = 'queued' | 'copying' | 'copied' | 'engine-told' | 'scanned' | 'old-deleted' | 'failed';
/** In a cancel: what a title needs to be whole on the original disk again. */
export type BackKind = 'repoint' | 'bring' | 'split';

export interface RunTitle {
  kind: Kind;
  id: number;
  title: string;
  bytes: number;
  /** The engine path the files are copied from (a move: the old folder; a cancel: the folder on the new disk). */
  from: string;
  /** The engine path the title ends at. */
  to: string;
  phase: TitlePhase;
  back?: BackKind;
  /** When it was last seen playing: its turn waits until two minutes after that. */
  playedAt?: number;
  tries?: number;
  nextTryAt?: number;
  error?: string;
  /** Files left on the old side because a torrent seeds from them (rule 5). */
  kept?: string[];
  /** A cancel: files on the new disk that are a second copy of an episode (or film) the original disk has: never copied over it. */
  dups?: string[];
}

export interface EngineStop {
  /** look: not looked at yet; watching: its bulk move runs, Core waits for the end of a title; restarting: saved before the restart. */
  state: 'look' | 'watching' | 'restarting' | 'restarted' | 'none' | 'ended';
  since: number;
  /** The newest "moved successfully" line when the watch began: a newer one is the end of a title. */
  baseline?: number | null;
  restartedAt?: number;
  /** After the restart, its command list was seen without its move. */
  verified?: boolean;
  gaveUp?: boolean;
}

export interface Duplicate {
  kind: Kind;
  id: number;
  release: string;
  // A private site's download (kept seeding, only taken out of the engine's queue) is marked under the name the
  // installed site gives that flag (`names().moveDup`), read with `dupOfSite`; a site may declare it here by name.
  at: number;
}

/** A caught grab was a private site's download, as stored (`names().moveDup`). */
export const dupOfSite = (d: Duplicate): boolean => (d as unknown as Record<string, unknown>)[names().moveDup] === true;

export interface MoveRun {
  id: string;
  /** move: from → to. back: everything from the new disk (`from`) back to the original one (`to`). */
  mode: 'move' | 'back';
  from: string;
  to: string;
  startedAt: number;
  /** Grabs added since then are the move's duplicates (a cancel: since the move it cancels began). */
  since: number;
  stage: 'stopping' | 'repoint' | 'moving' | 'checking' | 'done';
  paused?: boolean;
  titles: RunTitle[];
  /** A cancel, before its titles are known: the ids the old bulk move had (no new download for them meanwhile). */
  hold?: { movie: number[]; tv: number[] };
  /** Each disk's volume id at the start: a title is copied or deleted only while each disk is still that volume. */
  uuids: Record<string, string | null>;
  engines?: Partial<Record<Kind, EngineStop>>;
  /** For the time left: the bytes Core copied and how long the copies took. */
  copiedBytes: number;
  copyMs: number;
  /** Why nothing moves right now (for the card and State now); cleared when a title goes on. */
  blocked?: string | null;
  duplicates?: Duplicate[];
  endedAt?: number;
  end?: { titlesOnNew: number; mediaOnNew: number; missingWithFile: number };
}

interface Item {
  id: number;
  title: string;
  path?: string;
  sizeOnDisk?: number;
  hasFile?: boolean;
  statistics?: { sizeOnDisk?: number; episodeFileCount?: number };
}

interface LegacyJob {
  kind: Kind;
  ids: number[];
  to: string;
  fromPaths?: string[];
  startedAt: number;
}

type FileEntry = { rel: string; size: number };

const prefixOf = (slug: string) => (slug === 'main' ? '/data' : diskMount(slug));
const sub = (k: Kind) => (k === 'movie' ? LIBRARY.movies : LIBRARY.tv);

export class MoveAll {
  constructor(
    private o: {
      settings: SettingsStore;
      stack: StackManager;
      state: StateStore;
      log: (m: string) => void;
      plex: { scan: (kind: Kind, hostFolders: string[]) => Promise<void> };
      slugs: () => string[];
      hostRoot: (slug: string) => string | null;
      diskName: (slug: string) => string;
    },
  ) {}

  /** Whether viewing mode holds heavy jobs now: the copy pauses between files meanwhile (set by LibraryDisks). */
  viewingHold: () => boolean = () => false;
  /** What plays now (null: it cannot be told). */
  playingNow: () => Promise<PlayLook[] | null> = async () => [];

  // ---- The Mac's side (replaced in tests) ----
  /** One file copied by the Mac's own rsync (never through the engines' host), within its time limit. */
  // Node refuses a time limit that is not a whole number of milliseconds (it failed every copy on the Mac): rounded up.
  private copyFile = async (src: string, dst: string, limitMs: number): Promise<void> =>
    void (await run('rsync', ['-a', '--', src, dst], { timeout: Math.ceil(limitMs), maxBuffer: 1 << 20 }));
  /** The volume id of the disk a folder is on (null: the Mac did not say). */
  private volumeId = async (root: string): Promise<string | null> => {
    const m = /^\/Volumes\/[^/]+/.exec(root)?.[0] ?? root;
    return (await diskInfo(m)).uuid;
  };
  private freeBytes = async (root: string): Promise<number | null> => {
    const disks = await listDisks();
    return disks.filter((d) => root === d.mountPoint || root.startsWith(`${d.mountPoint}/`)).sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0]?.availableBytes ?? null;
  };
  private mounted = volumeMounted;
  private wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  /** How often the engine is looked at while a cancel waits for the end of its current title, and for how long per round. */
  private pollMs = 2_000;
  private catchWindowMs = 50_000;
  /** Past this, the engine's bulk move is stopped even mid-title (a cut title is finished as a split one). */
  private stopLimitMs = 12 * 3_600_000;
  /** How long a restarted engine is given to come back before its commands are looked at again. */
  private settleMs = 2 * 60_000;
  /** How long a title waits before its next try after a failure. */
  private retryMs = 2 * 60_000;
  /** A tap starts the first round in the background at once. */
  private kick = true;
  private titleMinMs = 30 * 60_000;

  private get(): MoveRun | null {
    return this.o.state.get<MoveRun>(MOVE_ALL);
  }
  private save(r: MoveRun) {
    this.o.state.set(MOVE_ALL, r);
  }
  /** Changes one title of the saved run, read again from the store (rule 3), and saves it. */
  private setTitle(t: RunTitle, patch: Partial<RunTitle>): RunTitle {
    const r = this.get();
    if (!r) return { ...t, ...patch };
    const i = r.titles.findIndex((x) => x.kind === t.kind && x.id === t.id);
    if (i < 0) return { ...t, ...patch };
    r.titles[i] = { ...r.titles[i], ...patch };
    this.save(r);
    return r.titles[i];
  }
  private patch(p: Partial<MoveRun>) {
    const r = this.get();
    if (r) this.save({ ...r, ...p });
  }

  private root(): string {
    return this.o.settings.get().libraryRoot ?? '';
  }
  private host(enginePath: string): string {
    return toHostPath(enginePath, this.root());
  }
  private diskOf(p: string | undefined): string | null {
    if (!p) return null;
    if (p === '/data' || p.startsWith('/data/')) return 'main';
    return this.o.slugs().find((s) => p === diskMount(s) || p.startsWith(`${diskMount(s)}/`)) ?? null;
  }
  private client(k: Kind) {
    return k === 'movie' ? this.o.stack.engines().radarr : this.o.stack.engines().sonarr;
  }
  private items(k: Kind): Promise<Item[]> {
    return this.client(k).get<Item[]>(k === 'movie' ? '/movie' : '/series', 120_000);
  }
  private size = (i: Item) => i.sizeOnDisk ?? i.statistics?.sizeOnDisk ?? 0;

  /** A move-all or a cancel that is not over: it holds back what a running move holds back (`movesRunning`). */
  active(): boolean {
    const r = this.get();
    return !!r && r.stage !== 'done';
  }

  /** "Not now" for anything that would cross Stop everything, a library copy or a disk disconnected. */
  private notNow(): string | null {
    const quiet = this.o.state.get<{ phase?: string }>('quiet.all')?.phase;
    if (quiet && quiet !== 'idle' && quiet !== 'starting') return 'stop_everything_on';
    if (['copying', 'copied', 'switching'].includes(this.o.state.get<{ phase?: string }>('migrate')?.phase ?? '')) return 'library_move_running';
    if (this.o.state.get('disks.disconnected')) return 'disk_disconnected';
    // A season's files in a holding folder (engines/placeseason.ts): its show's folder must not move meanwhile.
    if (seasonPlaceOpen((k) => this.o.state.get(k))) return 'season_place_running';
    return null;
  }

  /**
   * "Move all": saved (rule 1) and answered at once (rule 8); the work runs in the background rounds. Refused while
   * another move-all or a cancel runs (rule 4), and while an engine move runs.
   */
  async start(from: string, to: string, kind?: Kind, legacyRunning = false): Promise<NonNullable<ReturnType<MoveAll['status']>>> {
    if (this.active()) throw new Error('move_all_running');
    if (legacyRunning) throw new Error('move_running');
    const why = this.notNow();
    if (why) throw new Error(why);
    const fromRoot = this.o.hostRoot(from);
    const toRoot = this.o.hostRoot(to);
    if (!fromRoot || !toRoot || from === to) throw new Error('disk_not_found');
    if (!this.mounted(fromRoot) || !this.mounted(toRoot)) throw new Error('disk_not_connected');
    const titles: RunTitle[] = [];
    for (const k of kind ? [kind] : (['movie', 'tv'] as const)) {
      // An engine that did not answer told nothing: no move begins on half a list (rule 6).
      const list = await this.items(k);
      for (const it of list.filter((x) => this.diskOf(x.path) === from).sort((a, b) => a.title.localeCompare(b.title))) {
        titles.push({ kind: k, id: it.id, title: it.title, bytes: this.size(it), from: it.path!.replace(/\/$/, ''), to: `${prefixOf(to)}/${sub(k)}/${path.basename(it.path!)}`, phase: 'queued' });
      }
    }
    if (!titles.length) throw new Error('nothing_to_move');
    const bytes = titles.reduce((n, t) => n + t.bytes, 0);
    const free = await this.freeBytes(toRoot).catch(() => null);
    if (free == null) throw new Error('disk_not_connected');
    if (bytes + MARGIN > free) throw new Error('not_enough_space');
    const [a, b] = await Promise.all([this.volumeId(fromRoot).catch(() => null), this.volumeId(toRoot).catch(() => null)]);
    // Read again after the waits (rule 3).
    if (this.active()) throw new Error('move_all_running');
    const again = this.notNow();
    if (again) throw new Error(again);
    const now = Date.now();
    this.save({ id: `m${now}`, mode: 'move', from, to, startedAt: now, since: now, stage: 'moving', titles, uuids: { [from]: a, [to]: b }, copiedBytes: 0, copyMs: 0 });
    this.o.log(`Library disks: move-all of ${titles.length} title(s) (${(bytes / 1e9).toFixed(0)} GB) to "${this.o.diskName(to)}" saved — Core moves them one at a time, copied on the Mac`);
    this.kickOff();
    return this.status()!;
  }

  /**
   * "Cancel the move and bring everything back": the move-all that runs (or was left half-done), or the engines' own
   * bulk move of an older version (its jobs in `disks.moves`). Saved first; the engines' bulk move is stopped between
   * two titles, every title whose files never left is pointed back to them, then the rest is brought back one at a time.
   */
  async cancel(): Promise<NonNullable<ReturnType<MoveAll['status']>>> {
    const cur = this.get();
    if (cur && cur.mode === 'back' && cur.stage !== 'done') return this.status()!;
    const offer = this.backOffer();
    if (!offer) throw new Error('nothing_to_bring_back');
    const fromRoot = this.o.hostRoot(offer.from);
    const toRoot = this.o.hostRoot(offer.to);
    if (!fromRoot || !toRoot) throw new Error('disk_not_found');
    const [a, b] = await Promise.all([this.volumeId(fromRoot).catch(() => null), this.volumeId(toRoot).catch(() => null)]);
    // Read again after the wait (rule 3): a second tap meanwhile saved it already.
    const now2 = this.get();
    if (now2 && now2.mode === 'back' && now2.stage !== 'done') return this.status()!;
    const now = Date.now();
    // The run is saved first (rule 1): a save that fails leaves the offer as it was, never hidden with no cancel.
    this.save({
      id: `b${now}`,
      mode: 'back',
      from: offer.from,
      to: offer.to,
      startedAt: now,
      since: offer.since,
      stage: 'stopping',
      titles: [],
      hold: offer.hold,
      uuids: { [offer.from]: a, [offer.to]: b },
      engines: {},
      copiedBytes: 0,
      copyMs: 0,
      duplicates: now2?.duplicates,
    });
    // Then its mark: whatever this cancel takes on is never offered again, closed or not (a mark lost here is set by
    // the card's OK, as for a cancel of an older version).
    this.handled(now);
    this.o.log(`Library disks: cancel the move — everything on "${this.o.diskName(offer.from)}" goes back to "${this.o.diskName(offer.to)}" (saved; the engines' own move is stopped between two titles first)`);
    this.kickOff();
    return this.status()!;
  }

  /**
   * What a cancel would bring back, and from where (null: nothing to bring back): the move-all of this version (running
   * or left half-done), or the engines' bulk moves of an older version (several titles in one job, in the last week).
   */
  backOffer(): { from: string; to: string; since: number; hold: { movie: number[]; tv: number[] } } | null {
    const r = this.get();
    if (r && r.mode === 'move' && (r.stage !== 'done' || (r.endedAt && Date.now() - r.endedAt < SHOWN_FOR && r.titles.some((t) => t.phase !== 'queued')))) {
      if (r.stage === 'done' && r.titles.every((t) => t.phase === 'old-deleted')) return null;
      const hold = { movie: r.titles.filter((t) => t.kind === 'movie').map((t) => t.id), tv: r.titles.filter((t) => t.kind === 'tv').map((t) => t.id) };
      return { from: r.to, to: r.from, since: r.startedAt, hold };
    }
    if (r && r.mode === 'back' && r.stage !== 'done') return { from: r.from, to: r.to, since: r.since, hold: r.hold ?? { movie: [], tv: [] } };
    // A cancel that ended (still on the card or closed) is not offered again for the same moves.
    const after = Math.max(r?.mode === 'back' ? r.startedAt : 0, this.o.state.get<number>(BACK_HANDLED) ?? 0);
    // A move to a disk that is no longer a library disk cannot be brought back from it (its folders are not ours now).
    const ours = new Set(['main', ...this.o.slugs()]);
    const jobs = (this.o.state.get<LegacyJob[]>('disks.moves') ?? []).filter((j) => j.ids.length > 1 && j.startedAt > after && ours.has(j.to) && Date.now() - j.startedAt < 7 * 86_400_000);
    const last = jobs.at(-1);
    if (!last) return null;
    const same = jobs.filter((j) => j.to === last.to);
    const orig = this.diskOf(last.fromPaths?.[0]) ?? 'main';
    if (orig === last.to) return null;
    return {
      from: last.to,
      to: orig,
      since: Math.min(...same.map((j) => j.startedAt)),
      hold: { movie: same.filter((j) => j.kind === 'movie').flatMap((j) => j.ids), tv: same.filter((j) => j.kind === 'tv').flatMap((j) => j.ids) },
    };
  }

  /** "Pause the move" / "Resume": saved, so a restart keeps it paused. */
  setPaused(paused: boolean): void {
    if (!this.active()) throw new Error('no_move_all');
    this.patch({ paused });
    this.o.log(`Library disks: the move ${paused ? 'paused by the owner (after the file under way)' : 'resumed by the owner'}`);
    if (!paused) this.kickOff();
  }

  /**
   * "Try again" on a run that ended with titles left as they were (20 tries, or files found on neither disk): those
   * titles go back in line, with their tries at nought, in the same saved run, and it goes on (rule 1: saved before the
   * round). Nothing is decided for them here: each is looked at again on its turn (where are its files now?), and one
   * still found nowhere is left again with its reason.
   */
  retryFailed(): void {
    const r = this.get();
    if (!r || r.stage !== 'done' || !r.titles.some((t) => t.phase === 'failed')) throw new Error('nothing_to_retry');
    const why = this.notNow();
    if (why) throw new Error(why);
    let n = 0;
    const titles = r.titles.map((t) => (t.phase === 'failed' ? (n++, { ...t, phase: 'queued' as const, tries: 0, error: undefined, nextTryAt: undefined, playedAt: undefined }) : t));
    this.save({ ...r, titles, stage: 'moving', endedAt: undefined, end: undefined, blocked: null, paused: false });
    this.o.log(`Library disks: ${n} title(s) left as they were are tried again by the owner's tap`);
    this.kickOff();
  }

  /** The card's own "OK" on a run that ended: it is no longer shown. */
  close(): void {
    const r = this.get();
    if (!r || r.stage !== 'done') return;
    // A cancel saved by an older version has no mark of its own yet: kept before the run goes.
    if (r.mode === 'back') this.handled(r.startedAt);
    this.o.state.set(MOVE_ALL, null);
  }

  /** Only ever moves forward. */
  private handled(at: number) {
    if (at > (this.o.state.get<number>(BACK_HANDLED) ?? 0)) this.o.state.set(BACK_HANDLED, at);
  }

  private kickOff() {
    if (!this.kick) return;
    setTimeout(() => void this.tick().catch((err) => this.o.log(`Library disks: the move's round failed (${err instanceof Error ? err.message : err})`)), 0).unref?.();
  }

  /** For a title's page: where it is in the queue (null: not in a run that goes on, or already moved). */
  placement(kind: Kind, id: number): { n: number; of: number; to: string; toName: string; mode: 'move' | 'back'; now: boolean } | null {
    const r = this.get();
    if (!r || r.stage === 'done') return null;
    const i = r.titles.findIndex((t) => t.kind === kind && t.id === id);
    const t = r.titles[i];
    if (!t || t.phase === 'old-deleted' || t.phase === 'failed') return null;
    return { n: i + 1, of: r.titles.length, to: r.to, toName: this.o.diskName(r.to), mode: r.mode, now: t.phase !== 'queued' };
  }

  /** Whether a title is held back from new downloads by the run (in its queue or in flight). */
  holds(kind: Kind, id: number): boolean {
    const r = this.get();
    if (!r || r.stage === 'done') return false;
    if (r.titles.some((t) => t.kind === kind && t.id === id && t.phase !== 'old-deleted' && t.phase !== 'failed')) return true;
    return !r.titles.length && !!r.hold?.[kind].includes(id);
  }

  /** What the card, Home, the report and State now show. */
  status() {
    const r = this.get();
    if (!r) return null;
    if (r.stage === 'done' && r.endedAt && Date.now() - r.endedAt > SHOWN_FOR) return null;
    const done = r.titles.filter((t) => t.phase === 'old-deleted').length;
    const failed = r.titles.filter((t) => t.phase === 'failed');
    const left = r.titles.filter((t) => t.phase !== 'old-deleted' && t.phase !== 'failed');
    const cur = r.titles.find((t) => !['queued', 'old-deleted', 'failed'].includes(t.phase)) ?? null;
    const toCopy = left.filter((t) => t.back !== 'repoint').reduce((n, t) => n + t.bytes, 0);
    const rate = r.copyMs > 60_000 && r.copiedBytes > 0 ? r.copiedBytes / r.copyMs : null;
    const steps = r.mode === 'back' ? (['repoint', 'bring', 'split'] as const).map((k) => ({ kind: k, total: r.titles.filter((t) => t.back === k).length, done: r.titles.filter((t) => t.back === k && t.phase === 'old-deleted').length })) : undefined;
    const end = r.end;
    return {
      id: r.id,
      mode: r.mode,
      from: r.from,
      to: r.to,
      fromName: this.o.diskName(r.from),
      toName: this.o.diskName(r.to),
      stage: r.stage,
      paused: !!r.paused,
      startedAt: r.startedAt,
      endedAt: r.endedAt ?? null,
      total: r.titles.length,
      done,
      failed: failed.length,
      failedTitles: failed.map((t) => t.title).slice(0, 20),
      current: cur ? { kind: cur.kind, id: cur.id, title: cur.title, phase: cur.phase } : null,
      bytesLeft: toCopy,
      etaMs: rate && toCopy ? Math.round(toCopy / rate) : null,
      blocked: r.blocked ?? null,
      waitingForEngine: r.stage === 'stopping' ? (Object.entries(r.engines ?? {}).find(([, e]) => e?.state === 'watching')?.[0] ?? null) : null,
      steps,
      duplicates: (r.duplicates ?? []).length,
      duplicatesPrivate: (r.duplicates ?? []).filter(dupOfSite).length,
      kept: r.titles.reduce((n, t) => n + (t.kept?.length ?? 0), 0),
      end: end ?? null,
      allBack: r.mode === 'back' && r.stage === 'done' && !!end && !end.titlesOnNew && !end.mediaOnNew && !end.missingWithFile && !failed.length,
    };
  }

  // ---- The background rounds ----

  private pumping = false;
  /** One round at a time (rule 4); called every half minute, and right after a tap. */
  async tick(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      await this.round();
    } finally {
      this.pumping = false;
    }
  }

  private async round(): Promise<void> {
    for (let guard = 0; guard < 10_000; guard++) {
      const r = this.get();
      if (!r || r.stage === 'done' || r.paused) return;
      const why = this.notNow();
      if (why) return this.patch({ blocked: why });
      if (r.stage === 'stopping') {
        if (!(await this.stopEngines())) return;
        this.patch({ stage: 'repoint', blocked: null });
        continue;
      }
      if (r.stage === 'repoint') {
        if (!(await this.repoint())) return;
        this.patch({ stage: 'moving', blocked: null });
        continue;
      }
      if (r.stage === 'checking') {
        if (!(await this.endCheck())) return;
        continue;
      }
      // moving: the next title, or the end.
      const next = await this.nextTitle(r);
      if (next === 'wait') return;
      if (next === 'none') {
        if (r.mode === 'back') this.patch({ stage: 'checking', blocked: null });
        else {
          await this.scanRoots(r);
          this.patch({ stage: 'done', endedAt: Date.now(), blocked: null });
          const s = this.status();
          this.o.log(`Library disks: move-all to "${this.o.diskName(r.to)}" ended — ${s?.done ?? 0} moved${s?.failed ? `, ${s.failed} left where they were` : ''}`);
        }
        continue;
      }
      const ok = await this.doTitle(next);
      if (!ok) return;
    }
  }

  /**
   * The next title to work on: one found half-way first (it is finished, or looked at, before any other: rule 6), then
   * the first in line that does not play now and has not played for two minutes. "wait": nothing can go on this round.
   */
  private async nextTitle(r: MoveRun): Promise<RunTitle | 'none' | 'wait'> {
    const now = Date.now();
    const half = r.titles.find((t) => !['queued', 'old-deleted', 'failed'].includes(t.phase));
    if (half) return half.nextTryAt && half.nextTryAt > now ? 'wait' : half;
    const queued = r.titles.filter((t) => t.phase === 'queued');
    if (!queued.length) return 'none';
    const ready = queued.filter((t) => (!t.nextTryAt || t.nextTryAt <= now) && (!t.playedAt || now - t.playedAt >= CLEAR_FOR));
    if (!ready.length) return 'wait';
    const look = await within(Promise.resolve().then(() => this.playingNow()), 15_000).catch(() => null);
    if (!look) {
      // What plays cannot be told: no title starts (it may be the one on the TV).
      this.patch({ blocked: 'cannot_tell_playing' });
      return 'wait';
    }
    for (const t of ready) {
      if (playsNow(look, t.kind, t.id)) this.setTitle(t, { playedAt: Date.now() });
      else return this.get()?.titles.find((x) => x.kind === t.kind && x.id === t.id) ?? t;
    }
    return 'wait';
  }

  /** A title's failure: tried again later, and after MAX_TRIES left where it is (its old side is never deleted then). */
  private failTry(t: RunTitle, error: string): false {
    const tries = (t.tries ?? 0) + 1;
    if (tries >= MAX_TRIES) {
      this.setTitle(t, { phase: 'failed', tries, error });
      this.o.log(`Library disks: "${t.title}" left where it is after ${tries} tries (${error})`);
      return false;
    }
    this.setTitle(t, { tries, error, nextTryAt: Date.now() + this.retryMs });
    this.patch({ blocked: error });
    return false;
  }

  /** Both disks there, each the very volume it was at the start (rule 5). Null: fine. */
  private async disksProblem(r: MoveRun): Promise<string | null> {
    for (const slug of [r.from, r.to]) {
      const root = this.o.hostRoot(slug);
      if (!root || !this.mounted(root)) return 'disk_not_connected';
      const id = await this.volumeId(root).catch(() => null);
      if (!id) return 'disk_unknown';
      if (r.uuids[slug] && r.uuids[slug] !== id) return 'disk_changed';
    }
    return null;
  }

  /** Every file under a folder (not the Mac's hidden ones), sorted; [] when the folder is not there; null: it could not be read. */
  private list(dir: string): FileEntry[] | null {
    const out: FileEntry[] = [];
    const walk = (d: string, rel: string): boolean => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(d, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT' && rel === '') return true;
        return false;
      }
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!walk(path.join(d, e.name), r)) return false;
        } else if (e.isFile()) {
          try {
            out.push({ rel: r, size: fs.statSync(path.join(d, e.name)).size });
          } catch {
            return false;
          }
        }
      }
      return true;
    };
    if (!walk(dir, '')) return null;
    return out.sort((a, b) => a.rel.localeCompare(b.rel));
  }
  private sizeAt(p: string): number | null {
    try {
      return fs.statSync(p).size;
    } catch {
      return null;
    }
  }

  /** The episode a file name is for ("S01E02"), or "film" for a film's video: a second video of the same is a duplicate. */
  private whatFor(kind: Kind, rel: string): string | null {
    if (!VIDEO.test(rel)) return null;
    if (kind === 'movie') return 'film';
    const m = /S(\d{1,3})E(\d{1,4})/i.exec(path.basename(rel));
    return m ? `S${Number(m[1])}E${Number(m[2])}` : null;
  }

  /** The size of the biggest video a folder's files hold for one episode (or the film); null: none. */
  private biggestFor(kind: Kind, what: string, files: FileEntry[]): number | null {
    const sizes = files.filter((f) => this.whatFor(kind, f.rel) === what).map((f) => f.size);
    return sizes.length ? Math.max(...sizes) : null;
  }

  /**
   * What to copy for a title, read from the disks now: every file not on the other side yet (or there in part). In a
   * split title brought back, the original side wins: only files it does not have are copied, and a second video of an
   * episode (or film) it has, no bigger than its own, is a duplicate the engine took during the move — never copied over
   * the owner's file. A bigger one is left where it is (never deleted: it may be the only copy of a film's main video).
   */
  private plan(t: RunTitle): { copy: FileEntry[]; all: FileEntry[]; dups: string[] } | null {
    const src = this.host(t.from);
    const dst = this.host(t.to);
    const all = this.list(src);
    const there = this.list(dst);
    if (!all || !there) return null;
    const dups: string[] = [];
    const copy: FileEntry[] = [];
    for (const f of all) {
      const d = there.find((x) => x.rel === f.rel);
      if (t.back === 'split') {
        if (d) continue;
        const what = this.whatFor(t.kind, f.rel);
        const best = what ? this.biggestFor(t.kind, what, there) : null;
        if (best != null && best >= f.size) {
          dups.push(f.rel);
          continue;
        }
        // A video bigger than the one the original side has for the same episode (or film) is no duplicate it can be
        // sure of: a film's main video whose small extra is still on the original side, or a bigger copy the engine
        // took. It is neither copied over the owner's file nor deleted: it stays where it is, and the end check says so.
        if (best != null) continue;
        copy.push(f);
      } else if (!d || d.size !== f.size) copy.push(f);
    }
    return { copy, all, dups };
  }

  /** Works one title through its phases. False: stop this round (it waits, failed for now, or the run was paused). */
  private async doTitle(t0: RunTitle): Promise<boolean> {
    let t = t0;
    const r = this.get()!;
    this.patch({ blocked: null });
    if (t.phase === 'queued' || t.phase === 'copying') {
      const problem = await this.disksProblem(r);
      if (problem) {
        this.patch({ blocked: problem });
        return false;
      }
      // A cancel looks at the title again right before it acts (rule 3): its files may have moved meanwhile.
      if (r.mode === 'back' && t.phase === 'queued') {
        const k = this.backKind(t);
        if (k === 'unknown') return this.failTry(t, 'files_not_found');
        if (k && k !== t.back) t = this.setTitle(t, { back: k });
        if (t.back === 'repoint') return this.repointOne(t);
      }
      const p = this.plan(t);
      if (!p) return this.failTry(t, 'folder_unreadable');
      const need = p.copy.reduce((n, f) => n + f.size, 0);
      if (need) {
        const free = await this.freeBytes(this.o.hostRoot(r.to)!).catch(() => null);
        if (free == null || need + MARGIN > free) {
          this.patch({ blocked: 'not_enough_space' });
          return this.failTry(t, 'not_enough_space');
        }
      }
      // Saved before the first byte (rule 1).
      t = this.setTitle(t, { phase: 'copying', dups: p.dups.length ? p.dups : undefined });
      const copied = await this.copy(t, p.copy);
      if (copied !== 'done') return copied === 'held' ? false : this.failTry(t, copied);
      // Verified: every file there, same size.
      const check = this.plan(t);
      if (!check || check.copy.length) return this.failTry(t, 'copy_not_complete');
      t = this.setTitle(t, { phase: 'copied', error: undefined, nextTryAt: undefined });
    }
    if (t.phase === 'copied') {
      const told = await this.tellEngine(t);
      if (!told) return this.failTry(t, 'engine_not_answering');
      t = this.setTitle(t, { phase: 'engine-told', error: undefined, nextTryAt: undefined });
    }
    if (t.phase === 'engine-told') {
      // Looked at again after a restart (rule 6): the engine must say the new path before anything is deleted.
      const it = await this.client(t.kind).get<Item>(`/${t.kind === 'movie' ? 'movie' : 'series'}/${t.id}`, 60_000).catch(() => null);
      if (!it) return this.failTry(t, 'engine_not_answering');
      if (it.path?.replace(/\/$/, '') !== t.to) {
        t = this.setTitle(t, { phase: 'copied' });
        return true;
      }
      await this.o.plex.scan(t.kind, [this.host(t.to), path.dirname(this.host(t.from))]).catch(() => {});
      t = this.setTitle(t, { phase: 'scanned' });
    }
    if (t.phase === 'scanned') {
      const problem = await this.disksProblem(r);
      if (problem) {
        this.patch({ blocked: problem });
        return false;
      }
      const gone = await this.deleteOld(t);
      if (gone === null) return this.failTry(t, 'torrents_not_known');
      this.setTitle(t, { phase: 'old-deleted', kept: gone.length ? gone : undefined, error: undefined, nextTryAt: undefined });
      // Plex sees the old copy gone at once, not at its next scan.
      await this.o.plex.scan(t.kind, [path.dirname(this.host(t.from))]).catch(() => {});
      this.o.log(`Library disks: "${t.title}" ${r.mode === 'back' ? 'is back on' : 'moved to'} "${this.o.diskName(r.to)}"${gone.length ? ` (${gone.length} file(s) left on the other disk: a download seeds from them)` : ''}`);
    }
    return true;
  }

  /** Copies the files one at a time; between files it stops for a pause or a viewing (the title stays `copying`). */
  private async copy(t: RunTitle, files: FileEntry[]): Promise<'done' | 'held' | string> {
    const src = this.host(t.from);
    const dst = this.host(t.to);
    const began = Date.now();
    const limit = Math.max(this.titleMinMs, (t.bytes / 5e6) * 1000);
    for (const f of files) {
      const r = this.get();
      if (!r || r.paused || r.stage === 'done') return 'held';
      if (this.viewingHold()) {
        this.patch({ blocked: 'viewing' });
        return 'held';
      }
      if (Date.now() - began > limit) return 'title_time_limit';
      const to = path.join(dst, f.rel);
      try {
        // Never mkdir on a library disk that is gone (its place would be a folder on the Mac's own disk).
        makeDirOnDisk(path.dirname(to));
        const t0 = Date.now();
        await this.copyFile(path.join(src, f.rel), to, Math.max(10 * 60_000, Math.ceil((f.size / 2e6) * 1000)));
        const r2 = this.get();
        if (r2) this.save({ ...r2, copiedBytes: r2.copiedBytes + f.size, copyMs: r2.copyMs + (Date.now() - t0) });
      } catch (err) {
        return `copy_failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`;
      }
    }
    return 'done';
  }

  /** The engine's path set WITHOUT moving files, then that one title rescanned. True: the engine says the new path. */
  private async tellEngine(t: RunTitle): Promise<boolean> {
    const c = this.client(t.kind);
    const one = `/${t.kind === 'movie' ? 'movie' : 'series'}/${t.id}`;
    try {
      const full = await c.get<Item & Record<string, unknown>>(one, 60_000);
      if (full.path?.replace(/\/$/, '') !== t.to) await c.put(`${one}?moveFiles=false`, { ...full, path: t.to }, 60_000);
      await c.post('/command', t.kind === 'movie' ? { name: 'RescanMovie', movieId: t.id } : { name: 'RescanSeries', seriesId: t.id }, 60_000);
      const again = await c.get<Item>(one, 60_000);
      return again.path?.replace(/\/$/, '') === t.to;
    } catch {
      return false;
    }
  }

  /** Torrent paths as the Mac sees them (null: qBittorrent did not say, and nothing is deleted). */
  private async seeded(): Promise<string[] | null> {
    const list = (await this.o.stack.engines().qbit.torrents().catch(() => null)) as unknown as { content_path?: string }[] | null;
    if (!list) return null;
    return list.map((t) => t.content_path).filter((p): p is string => !!p).map((p) => this.host(p).replace(/\/$/, ''));
  }

  /**
   * The old side of a title, file by file: only a file whose copy on the other side is verified (or a duplicate the
   * engine took during the move), never one a torrent seeds from. Answers the files left for that reason; null: what
   * qBittorrent seeds could not be read (rule 5: nothing deleted).
   */
  private async deleteOld(t: RunTitle): Promise<string[] | null> {
    const seeds = await this.seeded();
    if (!seeds) return null;
    const src = this.host(t.from);
    const dst = this.host(t.to);
    const files = this.list(src);
    if (!files) return null;
    const there = t.dups?.length ? this.list(dst) : [];
    const kept: string[] = [];
    for (const f of files) {
      const full = path.join(src, f.rel);
      if (seeds.some((s) => full === s || full.startsWith(`${s}/`))) {
        kept.push(f.rel);
        continue;
      }
      const other = this.sizeAt(path.join(dst, f.rel));
      const verified = other != null && (other === f.size || (t.back === 'split' && other >= f.size));
      // A duplicate goes only while the other side still holds a video at least as big for the same episode (or film).
      const what = t.dups?.includes(f.rel) ? this.whatFor(t.kind, f.rel) : null;
      const dupOk = !!what && (this.biggestFor(t.kind, what, there ?? []) ?? -1) >= f.size;
      if (!verified && !dupOk) {
        kept.push(f.rel);
        continue;
      }
      try {
        fs.unlinkSync(full);
      } catch {
        kept.push(f.rel);
      }
    }
    this.removeEmpty(src);
    return kept;
  }

  /** Empty folders left behind, bottom up (rmdir removes only an empty one). */
  private removeEmpty(dir: string) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) if (e.isDirectory()) this.removeEmpty(path.join(dir, e.name));
    try {
      const left = fs.readdirSync(dir).filter((n) => n !== '.DS_Store');
      if (!left.length) {
        fs.rmSync(path.join(dir, '.DS_Store'), { force: true });
        fs.rmdirSync(dir);
      }
    } catch {
      /* not empty, or gone */
    }
  }

  private async scanRoots(r: MoveRun) {
    for (const k of ['movie', 'tv'] as const) {
      const folders = [r.from, r.to].map((s) => this.o.hostRoot(s)).filter((x): x is string => !!x).map((root) => path.join(root, sub(k)));
      await this.o.plex.scan(k, folders).catch(() => {});
    }
  }

  // ---- The cancel ----

  /**
   * Step 1: the engines' bulk move (an older version's, started with `moveFiles: true`) cannot be cancelled through
   * their API while it runs. Core watches each engine's commands and log, and restarts its container as soon as a
   * title has ended ("moved successfully"): the rest of its list is dropped, and no title is cut on purpose. A round
   * looks for `catchWindowMs` at most; past `stopLimitMs` in all the engine is restarted anyway (a title cut then is
   * finished as a split one). True: no engine moves anything any more.
   */
  private async stopEngines(): Promise<boolean> {
    const deadline = Date.now() + this.catchWindowMs;
    const name = (k: Kind) => (k === 'movie' ? 'radarr' : 'sonarr');
    const isMove = (k: Kind, n: string) => (k === 'movie' ? /^(bulk)?move ?movie/i : /^(bulk)?move ?series/i).test(n);
    const finalState = (s?: EngineStop) => !!s && (['none', 'ended'].includes(s.state) || (s.state === 'restarted' && !!s.verified));
    for (;;) {
      for (const k of ['movie', 'tv'] as const) {
        const r = this.get();
        if (!r || r.stage !== 'stopping') return false;
        let es = r.engines?.[k] ?? { state: 'look', since: Date.now() };
        if (finalState(es)) continue;
        // Restarted: once it has had time to come back, its commands are looked at again. A restart that did not happen
        // (the engines held, or another restart under way) leaves its move running: it is watched again, between titles.
        if (es.state === 'restarted') {
          if (Date.now() - (es.restartedAt ?? 0) < this.settleMs) continue;
        }
        // A restart saved and then cut by a restart of Core: looked at again (between titles only, as always).
        if (es.state === 'restarting') es = { state: 'look', since: es.since };
        const c = this.client(k);
        const cmds = await c.get<{ name: string; status: string }[]>('/command', 30_000).catch(() => null);
        if (!cmds) continue; // the engine did not answer: nothing is known (rule 6)
        const running = cmds.some((x) => isMove(k, x.name) && ['queued', 'started'].includes(x.status));
        const setEs = (e: EngineStop) => {
          const cur = this.get();
          if (cur) this.save({ ...cur, engines: { ...(cur.engines ?? {}), [k]: e } });
        };
        if (!running) {
          setEs(es.state === 'restarted' ? { ...es, verified: true } : { ...es, state: es.state === 'watching' ? 'ended' : 'none' });
          continue;
        }
        if (es.state === 'restarted') {
          es = { state: 'look', since: es.since };
          this.o.log(`Library disks: ${name(k)} still lists its own move after the restart — watching it again`);
        }
        const logs = await c.get<{ records?: { time?: string; message?: string }[] }>('/log?page=1&pageSize=100&sortKey=time&sortDirection=descending', 30_000).catch(() => null);
        if (!logs) continue;
        const newest = Math.max(-Infinity, ...(logs.records ?? []).filter((l) => /moved successfully/i.test(l.message ?? '')).map((l) => Date.parse(l.time ?? '') || -Infinity));
        if (es.state === 'look') {
          es = { state: 'watching', since: Date.now(), baseline: Number.isFinite(newest) ? newest : null };
          setEs(es);
          this.o.log(`Library disks: ${name(k)} is still moving titles by itself — waiting for the end of its current title, then it is restarted to drop the rest`);
          continue;
        }
        const ended = Number.isFinite(newest) && newest > (es.baseline ?? es.since);
        const tooLong = Date.now() - es.since > this.stopLimitMs;
        if (!ended && !tooLong) continue;
        setEs({ ...es, state: 'restarting' });
        await this.o.stack.restartService(name(k), 'to drop the rest of its own move, between two titles').catch(() => {});
        setEs({ ...es, state: 'restarted', restartedAt: Date.now(), ...(tooLong && !ended ? { gaveUp: true } : {}) });
        this.o.log(`Library disks: ${name(k)} restarted ${ended ? 'between two titles' : `after waiting ${Math.round(this.stopLimitMs / 3_600_000)} hours for the end of a title`} — the rest of its own move is dropped`);
      }
      const r = this.get();
      if (!r || r.stage !== 'stopping') return false;
      if (finalState(r.engines?.movie) && finalState(r.engines?.tv)) return true;
      if (Date.now() >= deadline) {
        this.patch({ blocked: 'waiting_for_engine' });
        return false;
      }
      await this.wait(this.pollMs);
    }
  }

  /** The original folder (engine path) of a title on the new disk: the one an older bulk move noted, else the same place. */
  private origPath(kind: Kind, id: number, p: string, r: MoveRun): string {
    for (const j of [...(this.o.state.get<LegacyJob[]>('disks.moves') ?? [])].reverse()) {
      if (j.kind !== kind || j.to !== r.from) continue;
      const i = j.ids.indexOf(id);
      const old = i >= 0 ? j.fromPaths?.[i] : undefined;
      if (old && this.diskOf(old) === r.to) return old.replace(/\/$/, '');
    }
    const t = r.titles.find((x) => x.kind === kind && x.id === id);
    if (t) return t.to;
    return `${prefixOf(r.to)}${p.slice(prefixOf(r.from).length)}`.replace(/\/$/, '');
  }

  private hasMedia(dir: string): boolean | null {
    const l = this.list(dir);
    return l === null ? null : l.some((f) => VIDEO.test(f.rel));
  }

  /** What a cancel's title needs now, from where its files are (null: nothing; 'unknown': do not decide). */
  private backKind(t: { kind: Kind; from: string; to: string; noFiles?: boolean }): BackKind | 'unknown' | null {
    const nm = this.hasMedia(this.host(t.from));
    const om = this.hasMedia(this.host(t.to));
    if (nm === null || om === null) return 'unknown';
    if (nm && om) return 'split';
    if (nm) return 'bring';
    if (om) return 'repoint';
    // Files on neither disk: a title the engine has no files for is only pointed back; one it has files for is not
    // decided about (they may be on a disk that is not what it seems).
    return t.noFiles ? 'repoint' : 'unknown';
  }

  /**
   * Step 2: every title of both disks looked at once (its engine path, and where its files really are); every title
   * whose files are only on the original disk pointed back to them (moveFiles=false, then a rescan) before any copy.
   * True: all pointed back (or left with a reason); the copies come next.
   */
  private async repoint(): Promise<boolean> {
    let r = this.get()!;
    if (!r.titles.length) {
      const problem = await this.disksProblem(r);
      if (problem) {
        this.patch({ blocked: problem });
        return false;
      }
      const titles: RunTitle[] = [];
      const lists: Partial<Record<Kind, Item[]>> = {};
      for (const k of ['movie', 'tv'] as const) {
        const list = await this.items(k).catch(() => null);
        if (!list) {
          this.patch({ blocked: 'engine_not_answering' });
          return false;
        }
        lists[k] = list;
      }
      // Asked again after the engines' slow answers (rule 3): a disk that dropped off meanwhile reads as an empty folder,
      // and every title on it would be taken for one whose files are nowhere (given up). Nothing is decided then.
      const again = await this.disksProblem(r);
      if (again) {
        this.patch({ blocked: again });
        return false;
      }
      for (const k of ['movie', 'tv'] as const) {
        for (const it of lists[k]!) {
          const d = this.diskOf(it.path);
          if (!it.path || (d !== r.from && d !== r.to)) continue;
          const p = it.path.replace(/\/$/, '');
          const orig = d === r.to ? p : this.origPath(k, it.id, p, r);
          const onNew = d === r.from ? p : `${prefixOf(r.from)}${p.slice(prefixOf(r.to).length)}`;
          const noFiles = k === 'movie' ? it.hasFile === false || !this.size(it) : !it.statistics?.episodeFileCount;
          const kind = this.backKind({ kind: k, from: onNew, to: orig, noFiles });
          if (d === r.to && kind !== 'bring' && kind !== 'split') continue; // already whole on the original disk
          const base = { kind: k, id: it.id, title: it.title, bytes: this.size(it), from: onNew, to: orig };
          if (kind === 'unknown' || kind === null) titles.push({ ...base, phase: 'failed', error: 'files_not_found' });
          else titles.push({ ...base, back: kind, phase: 'queued' });
        }
      }
      // Read again after the waits (rule 3): a pause, or the run ended, meanwhile.
      r = this.get()!;
      if (r.stage !== 'repoint') return false;
      // The titles pointed back first, then those copied (whole ones, then split ones), each kind in name order.
      const order = { repoint: 0, bring: 1, split: 2 } as const;
      titles.sort((a, b) => (order[a.back ?? 'split'] ?? 3) - (order[b.back ?? 'split'] ?? 3) || a.title.localeCompare(b.title));
      this.save({ ...r, titles });
      const n = (k: BackKind) => titles.filter((t) => t.back === k).length;
      this.o.log(`Library disks: cancel — ${n('repoint')} title(s) to point back to their files, ${n('bring')} to bring back whole, ${n('split')} split between the disks to finish on the original disk, ${titles.filter((t) => t.phase === 'failed').length} whose files were found on neither disk (left as they are)`);
    }
    for (;;) {
      const cur = this.get();
      if (!cur || cur.stage !== 'repoint' || cur.paused) return false;
      const t = cur.titles.find((x) => x.back === 'repoint' && x.phase !== 'old-deleted' && x.phase !== 'failed' && (!x.nextTryAt || x.nextTryAt <= Date.now()));
      if (!t) return !cur.titles.some((x) => x.back === 'repoint' && x.phase !== 'old-deleted' && x.phase !== 'failed');
      if (!(await this.repointOne(t))) return false;
    }
  }

  /** One title pointed back to the folder its files are in: no file is copied, moved or deleted. */
  private async repointOne(t: RunTitle): Promise<boolean> {
    // Looked at again right before (rule 3): its files must still be only on the original side.
    const k = this.backKind({ kind: t.kind, from: t.from, to: t.to, noFiles: true });
    if (k !== 'repoint') {
      if (k === 'unknown') return this.failTry(t, 'files_not_found');
      this.setTitle(t, { back: k ?? undefined });
      return true;
    }
    t = this.setTitle(t, { phase: 'copied' });
    if (!(await this.tellEngine(t))) return this.failTry(t, 'engine_not_answering');
    // Plex had these files all along (they never moved): its folder is looked at once more, nothing wider.
    await this.o.plex.scan(t.kind, [this.host(t.to)]).catch(() => {});
    this.removeEmpty(this.host(t.from));
    this.setTitle(t, { phase: 'old-deleted', error: undefined, nextTryAt: undefined });
    return true;
  }

  /**
   * Step 6: no title with a path on the new disk, no media file in its CineHarbor/Movies and /TV, nothing "missing"
   * whose file is on disk (those are rescanned), and Plex asked to scan both disks. Then the run is done; the card says
   * whether everything is back (it does not remove the disk by itself). False: the engines did not answer (next round).
   */
  private async endCheck(): Promise<boolean> {
    const r = this.get()!;
    const lists: Partial<Record<Kind, Item[]>> = {};
    for (const k of ['movie', 'tv'] as const) {
      const l = await this.items(k).catch(() => null);
      if (!l) {
        this.patch({ blocked: 'engine_not_answering' });
        return false;
      }
      lists[k] = l;
    }
    const all = [...lists.movie!, ...lists.tv!];
    const titlesOnNew = all.filter((i) => this.diskOf(i.path) === r.from).length;
    const newRoot = this.o.hostRoot(r.from);
    let mediaOnNew = 0;
    for (const k of ['movie', 'tv'] as const) mediaOnNew += newRoot ? (this.list(path.join(newRoot, sub(k))) ?? []).filter((f) => VIDEO.test(f.rel)).length : 0;
    let missingWithFile = 0;
    for (const k of ['movie', 'tv'] as const) {
      for (const it of lists[k]!) {
        if (this.diskOf(it.path) !== r.to) continue;
        const none = k === 'movie' ? it.hasFile === false : it.statistics?.episodeFileCount === 0;
        if (!none || !this.hasMedia(this.host(it.path!))) continue;
        missingWithFile++;
        await this.client(k).post('/command', k === 'movie' ? { name: 'RescanMovie', movieId: it.id } : { name: 'RescanSeries', seriesId: it.id }, 30_000).catch(() => {});
      }
    }
    await this.scanRoots(r);
    const cur = this.get();
    if (!cur || cur.stage !== 'checking') return false;
    this.save({ ...cur, stage: 'done', endedAt: Date.now(), blocked: null, end: { titlesOnNew, mediaOnNew, missingWithFile } });
    this.o.log(`Library disks: cancel ended — titles still on "${this.o.diskName(r.from)}": ${titlesOnNew}; media files left there: ${mediaOnNew}; titles called missing with their file on disk: ${missingWithFile} (rescanned); left as they were: ${cur.titles.filter((t) => t.phase === 'failed').length}`);
    return true;
  }

  // ---- No new downloads for a title being moved (spec b/e) ----

  /**
   * Grabs the engines made for a title in the run (in line or in flight), since the move began, of an episode (or film)
   * that already has a video file on either disk — a second copy of what is being moved: a public one is removed
   * with its data and its release blocklisted for that episode ("already in your library, being moved"); a private site's one
   * is NEVER removed from qBittorrent (hit and run): it is only taken out of the engine's queue, so it keeps seeding
   * and is never imported over the owner's file. A grab whose site cannot be told is left for the next round (rule 5).
   * The owner's monitored setting is never changed (rule 2). Answers how many were handled.
   */
  /**
   * A held title's folder on each disk (engine paths): the run's own title, or, while a cancel has not listed its titles
   * yet, from the engine's item (null: not known now).
   */
  private sidesOf(r: MoveRun, k: Kind, id: number, items: Item[] | null): [string, string] | null {
    const t = r.titles.find((x) => x.kind === k && x.id === id);
    if (t) return [t.from, t.to];
    const it = items?.find((x) => x.id === id);
    if (!it?.path) return null;
    const p = it.path.replace(/\/$/, '');
    const d = this.diskOf(p);
    // (A cancel: from = the new disk, to = the original one; the same two disks either way.)
    const [a, b] = [r.from, r.to];
    if (d === a) return [p, `${prefixOf(b)}${p.slice(prefixOf(a).length)}`];
    if (d === b) return [p, `${prefixOf(a)}${p.slice(prefixOf(b).length)}`];
    return null;
  }

  /** Whether either folder holds a video of that episode ("S1E2") or film: null when a disk is not there or a folder could not be read. */
  private hasVideoFor(k: Kind, folders: [string, string], what: string): boolean | null {
    let found = false;
    for (const f of folders) {
      const slug = this.diskOf(f);
      const root = slug ? this.o.hostRoot(slug) : null;
      if (!root || !this.mounted(root)) return null;
      const list = this.list(this.host(f));
      if (!list) return null;
      if (list.some((x) => this.whatFor(k, x.rel) === what)) found = true;
    }
    return found;
  }

  async guard(): Promise<number> {
    const r = this.get();
    if (!r || r.stage === 'done') return 0;
    let n = 0;
    const qbit = this.o.stack.engines().qbit;
    let torrents: { hash: string; tracker?: string; added_on?: number; name?: string }[] | null | undefined;
    for (const k of ['movie', 'tv'] as const) {
      const c = this.client(k);
      const queue = await c
        .get<{ records?: { id: number; downloadId?: string; movieId?: number; seriesId?: number; episodeId?: number; episode?: { seasonNumber?: number; episodeNumber?: number }; indexer?: string; title?: string; added?: string }[] }>(
          `/queue?pageSize=2000${k === 'tv' ? '&includeEpisode=true' : ''}`,
          60_000,
        )
        .catch(() => null);
      if (!queue?.records) continue;
      let items: Item[] | null | undefined;
      for (const rec of queue.records) {
        const id = k === 'movie' ? rec.movieId : rec.seriesId;
        if (!id || !rec.downloadId || !this.holds(k, id)) continue;
        // Only a second copy of what the owner has is the move's business: an episode (or film) with a video file on
        // either disk. A new episode aired since, or a first download, is left alone; so is one that cannot be told
        // (no episode named, a disk not there, a folder not read, the engine silent: rule 6).
        const what = k === 'movie' ? 'film' : rec.episode?.seasonNumber != null && rec.episode?.episodeNumber != null ? `S${rec.episode.seasonNumber}E${rec.episode.episodeNumber}` : null;
        if (!what) continue;
        let sides = this.sidesOf(r, k, id, null);
        if (!sides) {
          items ??= await this.items(k).catch(() => null);
          sides = this.sidesOf(r, k, id, items ?? null);
        }
        if (!sides || this.hasVideoFor(k, sides, what) !== true) continue;
        torrents ??= (await qbit.torrents().catch(() => null)) as unknown as typeof torrents;
        const t = torrents?.find((x) => x.hash.toLowerCase() === rec.downloadId!.toLowerCase());
        const added = Date.parse(rec.added ?? '') || (t?.added_on ? t.added_on * 1000 : NaN);
        // Begun before the move (or when it began cannot be told): not the move's business.
        if (!(added >= r.since)) continue;
        const site = siteIndexer(rec.indexer ?? '') ? true : t ? await fromSite(qbit, t).catch(() => null) : null;
        if (site === null) continue;
        // Read again after the waits (rule 3): the title may have been moved meanwhile.
        if (!this.holds(k, id)) continue;
        const ok = await c
          .delete(`/queue/${rec.id}?removeFromClient=${site ? 'false' : 'true'}&blocklist=${site ? 'false' : 'true'}&skipRedownload=true`)
          .then(() => true, () => false);
        if (!ok) continue;
        n++;
        const cur = this.get();
        if (cur) this.save({ ...cur, duplicates: [...(cur.duplicates ?? []), { kind: k, id, release: rec.title ?? rec.downloadId, [names().moveDup]: site, at: Date.now() }].slice(-50) });
        this.o.log(
          site
            ? `Library disks: a ${sitesLabel()} download of a title being moved (${rec.title ?? rec.downloadId}) was taken out of the engine's queue — it keeps seeding in qBittorrent and is never imported over the file the owner has`
            : `Library disks: a download of a title being moved (${rec.title ?? rec.downloadId}) was removed with its data and blocklisted — the title is in the library already, being moved to another disk`,
        );
      }
    }
    return n;
  }
}

/** `work`, or a rejection when it takes longer than `ms`. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timed out')), ms);
    t.unref?.();
    work.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

/**
 * The report's section "Library disks — move-all (one title at a time)": the run, each phase's count, each step of a
 * cancel with its titles counted, the title being worked on, what it waits for, the grabs it caught, the files left
 * because a torrent seeds from them, and the end check. The private report may name titles (the current one, the ones
 * left as they were); State now never does.
 */
export function moveAllSection(r: MoveRun | null, now = Date.now()): string {
  if (!r) return 'no move-all of Core’s own';
  const count = (f: (t: RunTitle) => boolean) => r.titles.filter(f).length;
  const phases = (['queued', 'copying', 'copied', 'engine-told', 'scanned', 'old-deleted', 'failed'] as const).map((p) => `${p} ${count((t) => t.phase === p)}`).join(', ');
  const out = [
    `${r.mode === 'back' ? 'cancel: everything back from' : 'move-all from'} ${r.mode === 'back' ? r.from : r.from} to ${r.to}; stage ${r.stage}${r.paused ? ' (paused by the owner)' : ''}; started ${new Date(r.startedAt).toISOString()} (${Math.round((now - r.startedAt) / 60_000)} min ago)${r.endedAt ? `; ended ${new Date(r.endedAt).toISOString()}` : ''}`,
    `titles: ${r.titles.length} (${phases})`,
  ];
  if (r.mode === 'back') {
    for (const k of ['repoint', 'bring', 'split'] as const) {
      const label = { repoint: 'step 2, pointed back to their files (nothing copied)', bring: 'step 3, brought back whole', split: 'step 4, split titles finished on the original disk' }[k];
      out.push(`  ${label}: ${count((t) => t.back === k && t.phase === 'old-deleted')} of ${count((t) => t.back === k)}`);
    }
    for (const [k, e] of Object.entries(r.engines ?? {})) if (e) out.push(`  step 1, ${k === 'movie' ? 'radarr' : 'sonarr'}'s own move: ${e.state}${e.restartedAt ? ` (restarted ${new Date(e.restartedAt).toISOString()}${e.gaveUp ? ', after the time limit' : ', between two titles'})` : ''}`);
    out.push(`  step 5, grabs caught during the move: ${(r.duplicates ?? []).length} (${(r.duplicates ?? []).filter(dupOfSite).length} from ${sitesLabel()}, kept seeding)`);
  }
  const cur = r.titles.find((t) => !['queued', 'old-deleted', 'failed'].includes(t.phase));
  if (cur) out.push(`now: ${cur.kind} "${cur.title}" — ${cur.phase}${cur.tries ? `, try ${cur.tries + 1}` : ''}${cur.error ? ` (last: ${cur.error})` : ''}`);
  if (r.blocked) out.push(`waiting: ${r.blocked}`);
  const rate = r.copyMs > 0 ? r.copiedBytes / r.copyMs / 1000 : 0;
  out.push(`copied by Core: ${(r.copiedBytes / 1e9).toFixed(1)} GB in ${Math.round(r.copyMs / 60_000)} min${rate ? ` (${rate.toFixed(0)} MB/s)` : ''}`);
  if (r.mode === 'move') out.push(`grabs caught for titles in the queue: ${(r.duplicates ?? []).length} (${(r.duplicates ?? []).filter(dupOfSite).length} from ${sitesLabel()}, kept seeding)`);
  const waits = r.titles.filter((t) => t.phase === 'queued' && t.playedAt);
  if (waits.length) out.push(`titles waiting for their viewing: ${waits.length}`);
  const kept = r.titles.filter((t) => t.kept?.length);
  if (kept.length) out.push(`files left on the old side (a torrent seeds from them): ${kept.map((t) => `"${t.title}" ${t.kept!.length}`).join(', ')}`);
  const failed = r.titles.filter((t) => t.phase === 'failed');
  if (failed.length) out.push(`left as they were: ${failed.slice(0, 30).map((t) => `"${t.title}" (${t.error ?? '?'})`).join(', ')}`);
  if (r.end) out.push(`end check: titles still on ${r.from}: ${r.end.titlesOnNew}; media files left there: ${r.end.mediaOnNew}; called missing with their file on disk: ${r.end.missingWithFile}`);
  return out.join('\n');
}
