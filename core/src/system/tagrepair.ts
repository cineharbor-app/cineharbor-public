/**
 * The tag repair (docs 6.25, design 3.5.2; the plan's B3). From stage (b) on, a title's disk tag decides which client
 * its grabs go to: `disk-<slug>` sends them to that disk's client, no `disk-*` tag to Main's. The path is the truth and
 * the tag follows it: every hour, and after each move job ends, each title whose `disk-*` / `park-*` tags are not
 * exactly the tag of its path's disk (`disk-<slug>` for a disk whose downloads are not off; none for Main or a disk that
 * takes no downloads) gets that tag in one PUT (`moveFiles=false`; his other tags untouched). A path is never changed to
 * match a tag. A title whose path is on no library disk is left and counted. An engine that did not answer repairs
 * nothing (rule 6). One run at a time (rule 4).
 */
import { tagId } from '../engines/diskdownloads.ts';
import type { StateStore } from '../discovery/candidates.ts';

export const TAG_REPAIR_KEY = 'placement.tagRepair';
export const TAG_REPAIR_EVERY_MS = 3_600_000;
/** A title whose tag could not be set for longer than this is marked in State now. */
export const TAG_WRONG_MARK_MS = 3_600_000;

type Arr = { get: <T>(p: string, ms?: number) => Promise<T>; post: <T>(p: string, b: unknown) => Promise<T>; put: <T>(p: string, b: unknown) => Promise<T> };
type Title = { id: number; path?: string; tags?: number[]; [k: string]: unknown };
export type TagRepairRecord = {
  at: number;
  /** Titles given the tag of their path at the last run, per engine. */
  fixed: number;
  /** Titles whose PUT failed, with when it was first seen wrong (kept across runs). */
  wrong: { engine: 'radarr' | 'sonarr'; id: number; since: number }[];
  /** Titles whose path is on no library disk. */
  noDisk: number;
  /** An engine that did not answer at the last run. */
  silent?: string[];
};

export interface TagRepairDeps {
  radarr: () => Arr;
  sonarr: () => Arr;
  state: Pick<StateStore, 'get' | 'set'>;
  /** Stage (b) on (`LibraryDisks.placementOpen`): before it, nothing is repaired. Asked again before each PUT. */
  open: () => boolean;
  /** A move between disks runs (its titles' paths change under it): no PUT now, the run after the move does it. */
  moving?: () => boolean;
  /** The disk of an engine path (`diskOfContainerPath`): 'main', a slug, or null (no library disk). */
  diskOf: (p: string) => string | null;
  /** Whether a disk's titles carry its tag: its downloads are not off (its tags exist in the engines). */
  tagged: (slug: string) => boolean;
  log: (m: string) => void;
  now?: () => number;
}

export class TagRepair {
  private running: Promise<void> | null = null;
  constructor(private d: TagRepairDeps) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }

  /** One run (a second call while one runs joins it). */
  run(): Promise<void> {
    if (!this.d.open()) return Promise.resolve();
    this.running ??= this.once().finally(() => (this.running = null));
    return this.running;
  }

  private async once(): Promise<void> {
    const before = this.d.state.get<TagRepairRecord>(TAG_REPAIR_KEY);
    const out: TagRepairRecord = { at: this.now(), fixed: 0, wrong: [], noDisk: 0 };
    for (const [engine, list] of [
      ['radarr', '/movie'],
      ['sonarr', '/series'],
    ] as const) {
      const c = engine === 'radarr' ? this.d.radarr() : this.d.sonarr();
      const [tags, titles] = await Promise.all([c.get<{ id: number; label: string }[]>('/tag', 30_000).catch(() => null), c.get<Title[]>(list, 120_000).catch(() => null)]);
      if (!tags || !titles) {
        (out.silent ??= []).push(engine);
        // What was wrong before stays wrong (not known to be fixed).
        out.wrong.push(...(before?.wrong ?? []).filter((w) => w.engine === engine));
        continue;
      }
      const label = new Map(tags.map((t) => [t.id, t.label.toLowerCase()]));
      const ours = (id: number) => /^(disk|park)-/.test(label.get(id) ?? '');
      for (const t of titles) {
        const disk = this.d.diskOf(t.path ?? '');
        if (!disk) {
          out.noDisk++;
          continue;
        }
        const want = disk !== 'main' && this.d.tagged(disk) ? `disk-${disk}` : null;
        const have = (t.tags ?? []).filter(ours).map((id) => label.get(id)!);
        if (have.length === (want ? 1 : 0) && (!want || have[0] === want)) continue;
        // Asked again before each title (rule 3): stage (b) closed, or a move began, meanwhile: this run ends here.
        if (!this.d.open() || this.d.moving?.()) {
          this.d.log('Placement: the tag repair stops here (stage (b) closed or a move runs); the next run goes on');
          this.d.state.set(TAG_REPAIR_KEY, { ...out, wrong: [...out.wrong, ...(before?.wrong ?? []).filter((w) => !out.wrong.some((x) => x.engine === w.engine && x.id === w.id))] });
          return;
        }
        try {
          const wantId = want ? await tagId(c, want) : null;
          // Read the title again right before the PUT (rule 3): his edits meanwhile are kept; a path that moved is
          // judged again at the next run.
          const fresh = await c.get<Title>(`${list}/${t.id}`, 30_000);
          if (fresh.path !== t.path) continue;
          const others = (fresh.tags ?? []).filter((id) => !ours(id));
          await c.put(`${list}/${t.id}?moveFiles=false`, { ...fresh, tags: wantId == null ? others : [...others, wantId] });
          out.fixed++;
        } catch (err) {
          const since = before?.wrong.find((w) => w.engine === engine && w.id === t.id)?.since ?? this.now();
          out.wrong.push({ engine, id: t.id, since });
          this.d.log(`Placement: a ${engine === 'radarr' ? 'film' : 'show'}'s disk tag could not be set (${err instanceof Error ? err.message : String(err)}); tried again next hour`);
        }
      }
    }
    if (out.fixed) this.d.log(`Placement: ${out.fixed} title(s) given the disk tag of their folder`);
    this.d.state.set(TAG_REPAIR_KEY, out);
  }

  /** Every hour (the first run a minute after Core's start). */
  start(): () => void {
    const go = () => void this.run().catch((err) => this.d.log(`Placement: the tag repair failed (${err instanceof Error ? err.message : String(err)})`));
    const first = setTimeout(go, 60_000);
    first.unref();
    const id = setInterval(go, TAG_REPAIR_EVERY_MS);
    id.unref();
    return () => (clearTimeout(first), clearInterval(id));
  }
}

/** State now's marks of the tag repair: a tag not as its path's for over an hour, a title on no library disk. */
export function tagRepairBroken(r: TagRepairRecord | null, now: number): string[] {
  if (!r) return [];
  const out: string[] = [];
  const old = r.wrong.filter((w) => now - w.since > TAG_WRONG_MARK_MS).length;
  if (old) out.push(`${old} title(s) whose disk tag differs from their folder's for over an hour`);
  if (r.noDisk) out.push(`${r.noDisk} title(s) whose folder is on no library disk`);
  return out;
}

/** The report's line. */
export function tagRepairWords(r: TagRepairRecord | null): string {
  if (!r) return 'Tag repair: not run (stage (b) is not on)';
  return `Tag repair: last ${new Date(r.at).toISOString().slice(0, 16)}Z, ${r.fixed} fixed, ${r.wrong.length} not set, ${r.noDisk} on no library disk${r.silent?.length ? `, not answered: ${r.silent.join(', ')}` : ''}`;
}
