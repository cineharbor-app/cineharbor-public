/**
 * A Plex library folder on a disk that no longer exists (the owner, Nov 21: both Plex libraries still listed a folder
 * under /Volumes on an old disk's name, beside the two library disks). Plex keeps looking there for ever, and its
 * items from there show as unavailable.
 *
 * Found, never removed by itself: the library disks card offers it, and only the owner's tap takes it out of Plex.
 *
 * What is offered — every one of these must hold ("could not find out" means "do not", rule 5):
 *  - The folder is under /Volumes/<name>, and nothing is mounted there.
 *  - Every library disk CineHarbor knows has its volume id on file, and each of them is in the Mac's disk list by that
 *    id, mounted. While one is away (unplugged, dropped off the USB bus, disconnected on purpose), nothing is offered at
 *    all: the folder could be that disk's own, under a name it had before.
 *  - <name> is none of the library disks' names: not the name in their folder's path, and not the name they are
 *    mounted under now (a disk back as "<name> 1" keeps its old folders), nor one of those with " <number>" added or
 *    taken away (a folder Plex was given while the disk was back as "<name> 1", now mounted as "<name>" again).
 *  - No disk the Mac lists, mounted or not, has that name or that mount point (a disk plugged in and not mounted yet).
 *  - The library keeps at least one other folder (Plex refuses a library with none).
 *
 * The removal: one at a time (a second tap is refused). The look is made again and the library re-read right before the
 * change; the change sends Plex every other folder of that library unchanged; then the library is read once more: a
 * folder Plex lost on the way is put back at once, a folder it kept is said so. Plex not answering changes nothing (a
 * change whose answer was lost is read back before anything is said). Then Plex is asked to scan that library.
 *
 * Saved (`plex.goneFolders`): the last look's counts and the last removal's phase and outcome, never a folder or a disk
 * name. The phase is saved before the change (rule 1); a removal cut by a restart is said as cut at the next start,
 * and the next look shows whether Plex took it.
 */
import type { PlexSection } from './plex.ts';
import { sameVolumeId } from '../system/disks.ts';
import { oneFolderWriter, BUSY } from './folderwriter.ts';

export const KEY = 'plex.goneFolders';

export interface GoneFolder {
  /** Plex's library key. */
  section: string;
  sectionTitle: string;
  kind: string;
  /** The folder, as Plex lists it. */
  folder: string;
  /** The disk's name in the folder's path. */
  disk: string;
}

export type GoneWhy = 'no_plex' | 'plex_no_answer' | 'disks_not_read' | 'library_disk_away' | 'library_disk_unknown' | 'rename_running';
export type GoneLook = { state: 'none' } | { state: 'found'; folders: GoneFolder[] } | { state: 'not_known'; why: GoneWhy };
export type GoneOutcome = 'done' | 'plex_no_answer' | 'plex_kept' | 'plex_dropped' | 'cut';

export interface GoneRecord {
  lookedAt?: number;
  /** Counts only. */
  look?: { state: 'none' } | { state: 'found'; folders: number; sections: number } | { state: 'not_known'; why: GoneWhy };
  last?: { phase: 'removing'; at: number } | { phase: 'ended'; at: number; endedAt: number; outcome: GoneOutcome; scanAsked?: boolean };
}

interface PlexSide {
  sections(): Promise<PlexSection[]>;
  setFolders(section: PlexSection, locations: string[]): Promise<void>;
  refreshSection(key: string): Promise<void>;
}

export interface GoneParts {
  /** Plex, when connected (null: no token). */
  plex: () => PlexSide | null;
  /** The library's folders on the Mac: the main one and every library disk's (settings). */
  libraryRoots: () => string[];
  /** The volume ids on file for the library disks (StackManager.rememberedDisks). */
  remembered: () => { root: string; uuid: string }[];
  /** The Mac's disk list, mounted or not (null: it could not be read). */
  volumes: () => Promise<{ name: string | null; uuid: string | null; mountPoint: string | null }[] | null>;
  /** Whether a disk is mounted at a /Volumes/<name> path (disks.ts `volumeMounted`). */
  mounted: (volumePath: string) => boolean;
  state: { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
  log: (m: string) => void;
  now?: () => number;
  /** A library disk's rename is on its way (system/diskrename.ts): its old folder is exactly what this would offer. */
  renaming?: () => boolean;
}

/** Every wait on Plex or the Mac has its limit (rule 7). */
const LIMIT_MS = 20_000;
const within = <T>(p: Promise<T>, ms = LIMIT_MS): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<T>((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), ms)))]).finally(() => clearTimeout(timer));
};
const volumeOf = (p: string): string | null => /^\/Volumes\/([^/]+)/.exec(p)?.[1] ?? null;

export class GoneFolders {
  private now: () => number;
  private busy = false;
  constructor(private d: GoneParts) {
    this.now = d.now ?? Date.now;
  }

  private kept: { at: number; look: GoneLook } | null = null;
  private looking: Promise<GoneLook> | null = null;

  /**
   * For the card, which asks every 15 seconds: the last look while it is younger than `maxAgeMs`, else one look shared
   * by every caller at that moment (one flight). A removal's own look is always fresh.
   */
  async recent(maxAgeMs = 2 * 60_000): Promise<GoneLook> {
    if (this.kept && this.now() - this.kept.at < maxAgeMs) return this.kept.look;
    if (this.looking) return this.looking;
    const p = this.look().finally(() => {
      if (this.looking === p) this.looking = null;
    });
    this.looking = p;
    return p;
  }

  /** What the card offers now. Asks Plex and the Mac's disk list; changes nothing but the saved counts. */
  async look(): Promise<GoneLook> {
    const r = await this.lookNow();
    this.kept = { at: this.now(), look: r };
    this.save({ lookedAt: this.now(), look: r.state === 'found' ? { state: 'found', folders: r.folders.length, sections: new Set(r.folders.map((f) => f.section)).size } : r });
    return r;
  }

  private async lookNow(): Promise<GoneLook> {
    if (this.d.renaming?.()) return { state: 'not_known', why: 'rename_running' };
    const plex = this.d.plex();
    if (!plex) return { state: 'not_known', why: 'no_plex' };
    let sections: PlexSection[];
    try {
      sections = await within(plex.sections());
    } catch {
      return { state: 'not_known', why: 'plex_no_answer' };
    }
    const remembered = this.d.remembered();
    const roots = this.d.libraryRoots();
    // A library disk with no volume id on file cannot be told from another disk: nothing is offered.
    if (roots.some((r) => volumeOf(r) && !remembered.some((x) => x.root === r))) return { state: 'not_known', why: 'library_disk_unknown' };
    const vols = await within(this.d.volumes()).catch(() => null);
    if (!vols) return { state: 'not_known', why: 'disks_not_read' };
    const ours = new Set<string>();
    for (const r of roots) {
      const n = volumeOf(r);
      if (n) ours.add(n);
    }
    for (const r of remembered) {
      const v = vols.find((x) => sameVolumeId(x.uuid, r.uuid) && x.mountPoint);
      if (!v) return { state: 'not_known', why: 'library_disk_away' };
      const n = volumeOf(v.mountPoint!);
      if (n) ours.add(n);
      if (v.name) ours.add(v.name);
    }
    const folders: GoneFolder[] = [];
    for (const s of sections) {
      for (const l of s.locations) {
        const n = volumeOf(l);
        // A library disk back as "<name> 1" (or "<name> 2"…) at some time: Plex may have been given its folder under that
        // name. It is that disk's own, never a gone disk's.
        if (!n || ours.has(n) || ours.has(n.replace(/ \d+$/, '')) || [...ours].some((o) => o.replace(/ \d+$/, '') === n)) continue;
        if (this.d.mounted(`/Volumes/${n}`)) continue;
        if (vols.some((v) => v.name === n || v.mountPoint === `/Volumes/${n}`)) continue;
        if (s.locations.filter((x) => x !== l).length === 0) continue;
        folders.push({ section: s.key, sectionTitle: s.title, kind: s.type, folder: l, disk: n });
      }
    }
    return folders.length ? { state: 'found', folders } : { state: 'none' };
  }

  /** The owner's tap: takes one folder out of one Plex library. Throws `busy` or `not_offered`; otherwise says how it ended. */
  async remove(section: string, folder: string): Promise<{ outcome: GoneOutcome; scanAsked?: boolean }> {
    if (this.busy) throw new Error('busy');
    if (this.d.renaming?.()) throw new Error('rename_running');
    this.busy = true;
    try {
      // One writer of Plex's folder lists at a time (`folderwriter.ts`); the look and the re-read are made inside the turn.
      // Another writer's turn that outlasted the wait is said as the card's own "busy" (try again).
      return await oneFolderWriter(() => this.removeNow(section, folder)).catch((err: unknown) => {
        throw err instanceof Error && err.message === BUSY ? new Error('busy') : err;
      });
    } finally {
      this.busy = false;
    }
  }

  private async removeNow(section: string, folder: string): Promise<{ outcome: GoneOutcome; scanAsked?: boolean }> {
    const look = await this.look();
    if (look.state !== 'found' || !look.folders.some((f) => f.section === section && f.folder === folder)) throw new Error('not_offered');
    const plex = this.d.plex();
    if (!plex) throw new Error('not_offered');
    // Saved before the change (rule 1).
    const at = this.now();
    this.save({ last: { phase: 'removing', at } });
    const end = (outcome: GoneOutcome, scanAsked?: boolean) => {
      this.kept = null;
      this.save({ last: { phase: 'ended', at, endedAt: this.now(), outcome, ...(scanAsked !== undefined ? { scanAsked } : {}) } });
      this.d.log(`Plex: a library folder on a disk that is gone — ${outcome === 'done' ? `taken out of a ${kindWord(look, section)} library on the owner's tap${scanAsked ? ', and the library is being scanned' : ' (the scan could not be asked)'}` : `not taken out (${outcome})`}`);
      return { outcome, ...(scanAsked !== undefined ? { scanAsked } : {}) };
    };
    // Re-read right before the change (rule 3): the list sent is Plex's own list now, less that one folder.
    const before = await within(plex.sections()).then((l) => l.find((s) => s.key === section) ?? null, () => null);
    if (!before) return end('plex_no_answer');
    if (!before.locations.includes(folder)) return end('done', await this.scan(plex, section));
    const rest = before.locations.filter((l) => l !== folder);
    if (!rest.length) return end('plex_kept');
    const sent = await within(plex.setFolders(before, rest), 35_000).then(() => true, () => false);
    // Read back whether or not the answer came: a change whose answer was lost may have happened (rule 6).
    const after = await within(plex.sections()).then((l) => l.find((s) => s.key === section) ?? null, () => null);
    if (!after) return end('plex_no_answer');
    const lost = rest.filter((l) => !after.locations.includes(l));
    if (lost.length) {
      await within(plex.setFolders(before, before.locations), 35_000).catch(() => {});
      return end('plex_dropped');
    }
    if (after.locations.includes(folder)) return end(sent ? 'plex_kept' : 'plex_no_answer');
    return end('done', await this.scan(plex, section));
  }

  private scan(plex: PlexSide, section: string): Promise<boolean> {
    return within(plex.refreshSection(section)).then(
      () => true,
      () => false,
    );
  }

  /** At Core's start: a removal a restart cut is said as cut (the next look shows whether Plex took it). */
  resume(): void {
    const rec = this.d.state.get<GoneRecord>(KEY);
    if (rec?.last?.phase === 'removing') this.save({ last: { phase: 'ended', at: rec.last.at, endedAt: this.now(), outcome: 'cut' } });
  }

  private save(part: Partial<GoneRecord>): void {
    try {
      this.d.state.set(KEY, { ...(this.d.state.get<GoneRecord>(KEY) ?? {}), ...part });
    } catch {
      /* the store failed: the next look writes again */
    }
  }
}

/** The one Core runs (set where Core starts); the report asks it. Not set: the report says so. */
export const goneFolders: { instance: GoneFolders | null } = { instance: null };

/** The report's section: a fresh look, said in counts and fixed words (never a folder or a disk name). */
export async function goneFoldersSection(g: GoneFolders | null, rec: () => GoneRecord | null, now = Date.now()): Promise<string> {
  if (!g) return '(not running)';
  const look = await g.look();
  const by = look.state === 'found' ? [...new Set(look.folders.map((f) => f.kind))].map((k) => `${look.folders.filter((f) => f.kind === k).length} in ${k} libraries`).join(', ') : '';
  const line = goneFoldersLine(rec(), now);
  return [
    look.state === 'found' ? `found now: ${look.folders.length} folder(s) on ${new Set(look.folders.map((f) => f.disk)).size} disk(s) that are gone (${by}); offered on the library disks card, removed only on the owner's tap` : look.state === 'none' ? 'found now: none' : `found now: not known (${look.why}); nothing is offered`,
    ...(line.detail ? [line.detail] : []),
  ].join('\n');
}

const kindWord = (look: GoneLook, section: string) => {
  const k = look.state === 'found' ? look.folders.find((f) => f.section === section)?.kind : undefined;
  return k === 'movie' ? 'films' : k === 'show' ? 'shows' : 'Plex';
};

/** The State now line: counts and fixed words only. A removal still running minutes after it began is never true. */
export function goneFoldersLine(rec: GoneRecord | null, now: number): { state: string; since?: number; detail?: string; broken: string[] } {
  const l = rec?.look;
  const state = !l
    ? 'not looked at yet (looked at when the library disks card is open)'
    : l.state === 'none' ? 'none'
    : l.state === 'found' ? `${l.folders} folder(s) in ${l.sections} Plex librar${l.sections === 1 ? 'y' : 'ies'} on a disk that is gone, offered on the library disks card`
    : `not known (${l.why})`;
  const last = rec?.last;
  const broken: string[] = [];
  if (last?.phase === 'removing' && now - last.at > 5 * 60_000) broken.push('a removal of a Plex folder has been running for more than 5 minutes (nothing finishes it)');
  const detail = !last ? undefined : last.phase === 'removing' ? 'a removal is going on' : `the last removal: ${last.outcome}${last.outcome === 'done' ? (last.scanAsked ? ', scan asked' : ', scan not asked') : ''}`;
  return { state, since: rec?.lookedAt, ...(detail ? { detail } : {}), broken };
}
