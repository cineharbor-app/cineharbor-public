/**
 * Each library disk's own downloads, set up at every start of the engines (docs 6.25; design 3.3, 3.4). For each disk
 * whose downloads are not off, in this order, idempotent:
 *   1. its folders `<root>/.disk-downloads` and `<root>/.cineharbor`, through `makeDirOnDisk` (asked right before
 *      whether the disk is there: a folder made in a disk's place is what brings it back as "<name> 1");
 *   2. qBittorrent's categories `tv-<slug>` and `movies-<slug>`, path `/disks/<slug>/.disk-downloads`, read back. Core
 *      owns these names: a different path is set back, but only when this start read back the triggers off (a path
 *      change could move a torrent in automatic management otherwise);
 *   3. in Sonarr and Radarr: the tags `disk-<slug>` and `park-<slug>`, then the client `CineHarbor qBittorrent <slug>`
 *      (`tvCategory: tv-<slug>` / `movieCategory: movies-<slug>`), `enable: true` always, its tag `park-<slug>` while
 *      parked, else `disk-<slug>`; read back. **A category is always made before the client that names it**: a client
 *      saved first makes its category with no path, and that disk's downloads would land on Main. A client is never
 *      disabled: a disabled one is no longer polled, and its downloads would never be imported. Parked, it is still
 *      polled and imports what it holds; no title carries `park-<slug>`, so no new grab goes to it.
 * Main's untagged `CineHarbor qBittorrent` (categories `tv`, `movies`) is not touched here and stays Main's; the upsert
 * matches by the exact name, so it is never taken for a disk's.
 * A disk whose downloads are off has no client and no category: one left over (a disk that drained) is removed, only
 * once qBittorrent's list, really read, holds no torrent in its categories or saved on it.
 */
import { downloadsDir, CONTAINER_PORTS, CORE_DISK_DIR, DISK_DOWNLOADS } from '../stack/layout.ts';
import { engineCategory } from './categories.ts';
import type { ArrClient } from './arr.ts';
import { withLimit } from '../system/disks.ts';
import type { QbitClient } from './qbittorrent.ts';

export const diskClientName = (slug: string) => `CineHarbor qBittorrent ${slug}`;
export const diskTag = (slug: string) => `disk-${slug}`;
export const parkTag = (slug: string) => `park-${slug}`;

/** `open`: the engines whose client is open although the disk is parked (stage (a): Radarr's, once its link proof passed). */
export type DownloadDisk = { slug: string; root: string; parked: boolean; open?: ('sonarr' | 'radarr')[] };
export type ClientState = 'open' | 'parked' | 'not saved' | 'not as set' | 'not known';
export type DiskSetUp = {
  /** `not made`: the disk did not answer within `folderLimitMs` (or refused the folder): nothing of it is set up now. */
  folders: 'made' | 'disk away' | 'not made';
  categories: 'set' | 'differs' | 'not known';
  clients: { sonarr: ClientState; radarr: ClientState };
};
export type DiskProvisionOutcome = {
  at: number;
  disks: Record<string, DiskSetUp>;
  /** A client or a category of a disk whose downloads are off that is still there (it could not be removed yet). */
  leftovers: string[];
};

type Provider = { id: number; name: string; enable?: boolean; tags?: number[]; fields?: { name: string; value?: unknown }[] };
type Arr = Pick<ArrClient, 'get' | 'post' | 'delete' | 'upsertProvider'>;
type Qbit = Pick<QbitClient, 'categories' | 'createCategory' | 'editCategory' | 'removeCategories' | 'torrents'>;

const samePath = (a: string | undefined, b: string) => (a ?? '').replace(/\/+$/, '') === b.replace(/\/+$/, '');

/** A tag's id by its label, made when missing (labels are lower case in the engines). */
export async function tagId(c: Pick<ArrClient, 'get' | 'post'>, label: string): Promise<number> {
  const tags = await c.get<{ id: number; label: string }[]>('/tag');
  const found = tags.find((t) => t.label.toLowerCase() === label);
  if (found) return found.id;
  return (await c.post<{ id: number }>('/tag', { label })).id;
}

export async function provisionDiskDownloads(
  e: { qbit: Qbit; sonarr: Arr; radarr: Arr },
  o: {
    disks: DownloadDisk[];
    /** Every other library disk (downloads off): its leftovers are removed. */
    offDisks: string[];
    /** This start read back qBittorrent's triggers off (engines/qbitprefs.ts): a category path may be set back. */
    triggersOff: boolean;
    qbitHost: string;
    /** Asynchronous, the disk asked for right before (`makeDirOnDiskAsync`): never a synchronous call on a library disk. */
    makeDir: (dir: string) => Promise<void>;
    /** How long a disk's folder may take (a sleeping 24 TB disk spins up in up to about 15 s). */
    folderLimitMs?: number;
    log: (m: string) => void;
    now?: number;
  },
): Promise<DiskProvisionOutcome> {
  const out: DiskProvisionOutcome = { at: o.now ?? Date.now(), disks: {}, leftovers: [] };
  const engines = [
    ['sonarr', e.sonarr, 'tv'],
    ['radarr', e.radarr, 'movie'],
  ] as const;
  for (const d of o.disks) {
    const set: DiskSetUp = { folders: 'made', categories: 'not known', clients: { sonarr: 'not saved', radarr: 'not saved' } };
    out.disks[d.slug] = set;
    // 1. Its folders, asked right before whether the disk is there.
    try {
      await withLimit(o.makeDir(`${d.root}/${DISK_DOWNLOADS}`), o.folderLimitMs ?? 30_000);
      await withLimit(o.makeDir(`${d.root}/${CORE_DISK_DIR}`), o.folderLimitMs ?? 30_000);
    } catch (err) {
      const away = err instanceof Error && err.message === 'disk_missing';
      set.folders = away ? 'disk away' : 'not made';
      o.log(`Downloads per disk: ${d.slug} ${away ? 'is not there' : `did not take its folders (${err instanceof Error ? err.message : String(err)})`}; nothing of it is set up now`);
      continue;
    }
    // 2. Its two categories, before any client.
    const path = downloadsDir(d.slug);
    const want = [engineCategory('tv', d.slug), engineCategory('movie', d.slug)];
    let cats = await e.qbit.categories().catch(() => null);
    if (cats) {
      for (const name of want) {
        if (!cats[name]) await e.qbit.createCategory(name, path);
        else if (!samePath(cats[name].savePath, path) && o.triggersOff) {
          o.log(`Downloads per disk: the category ${name} had the path ${cats[name].savePath || '(none)'}; set back to ${path}`);
          await e.qbit.editCategory(name, path).catch(() => null);
        }
      }
      cats = await e.qbit.categories().catch(() => null);
    }
    set.categories = !cats ? 'not known' : want.every((n) => samePath(cats![n]?.savePath, path)) ? 'set' : 'differs';
    if (set.categories !== 'set') {
      o.log(`Downloads per disk: ${d.slug}'s categories ${set.categories}; its clients are not saved now`);
      continue;
    }
    // 3. The tags, then the client, read back.
    for (const [name, c, kind] of engines) {
      try {
        const disk = await tagId(c, diskTag(d.slug));
        const park = await tagId(c, parkTag(d.slug));
        const parked = d.parked && !(d.open ?? []).includes(name);
        const tag = parked ? park : disk;
        await c.upsertProvider('downloadclient', {
          name: diskClientName(d.slug),
          implementation: 'QBittorrent',
          fields: { host: o.qbitHost, port: CONTAINER_PORTS.qbittorrent, useSsl: false, ...(kind === 'tv' ? { tvCategory: want[0] } : { movieCategory: want[1] }) },
          extra: { enable: true, protocol: 'torrent', priority: 1, removeCompletedDownloads: true, removeFailedDownloads: true, tags: [tag] },
        });
        const back = (await c.get<Provider[]>('/downloadclient')).find((p) => p.name === diskClientName(d.slug));
        set.clients[name] = !back ? 'not saved' : back.enable === true && JSON.stringify(back.tags ?? []) === JSON.stringify([tag]) ? (parked ? 'parked' : 'open') : 'not as set';
      } catch (err) {
        set.clients[name] = 'not known';
        o.log(`Downloads per disk: ${name}'s client for ${d.slug} could not be set (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    o.log(`Downloads per disk: ${d.slug}: folders ${set.folders}, categories ${set.categories}, clients ${set.clients.sonarr}/${set.clients.radarr}`);
  }
  // A disk whose downloads are off: its clients and categories go, once nothing is in them.
  if (o.offDisks.length) {
    const list = (await e.qbit.torrents().catch(() => null)) as unknown as { category?: string; save_path?: string; state?: string }[] | null;
    // A list with a row still loading tells nothing (rule 6); none at all is not "empty".
    const read = !!list && !list.some((t) => t.state === 'checkingResumeData');
    const cats = await e.qbit.categories().catch(() => null);
    for (const slug of o.offDisks) {
      const names = [engineCategory('tv', slug), engineCategory('movie', slug)];
      const busy = !read || list!.some((t) => names.includes(t.category ?? '') || (t.save_path ?? '').startsWith(`/disks/${slug}/`));
      for (const [name, c] of engines) {
        const left = (await c.get<Provider[]>('/downloadclient').catch(() => null))?.find((p) => p.name === diskClientName(slug));
        if (!left) continue;
        if (busy || !(await c.delete(`/downloadclient/${left.id}`).then(() => true, () => false))) out.leftovers.push(`${name} client of ${slug}`);
        else o.log(`Downloads per disk: ${name}'s client for ${slug} removed (its downloads are off)`);
      }
      const there = cats ? names.filter((n) => cats[n]) : [];
      if (there.length) {
        if (busy || !(await e.qbit.removeCategories(there).then(() => true, () => false))) out.leftovers.push(...there.map((n) => `category ${n}`));
        else o.log(`Downloads per disk: the categories ${there.join(', ')} removed (its downloads are off)`);
      }
    }
  }
  return out;
}

/** What State now marks of the last set-up: a client not as set (never `enable: false`), a leftover of an off disk. */
export function diskProvisionBroken(o: DiskProvisionOutcome | null, label: (slug: string) => string): string[] {
  if (!o) return [];
  const out: string[] = [];
  for (const [slug, s] of Object.entries(o.disks)) {
    if (s.folders === 'disk away') continue;
    if (s.folders === 'not made') {
      out.push(`${label(slug)}: its folders could not be made in time`);
      continue;
    }
    if (s.categories !== 'set') out.push(`${label(slug)}: its categories ${s.categories}`);
    for (const [name, c] of Object.entries(s.clients)) if (c === 'not as set' || c === 'not known' || (c === 'not saved' && s.categories === 'set')) out.push(`${label(slug)}: ${name}'s client ${c}`);
  }
  for (const l of o.leftovers) out.push(`a disk whose downloads are off still has its ${l}`);
  return out;
}

/** A torrent of qBittorrent's list is on this disk: saved under its mount, or in one of its categories. */
export function torrentOnDisk(t: { category?: string; save_path?: string }, slug: string): boolean {
  const p = t.save_path ?? '';
  return t.category === engineCategory('tv', slug) || t.category === engineCategory('movie', slug) || p === `/disks/${slug}` || p.startsWith(`/disks/${slug}/`);
}

/**
 * What the torrents on a disk still owe (design 10.6's sentence): `n` on it, `k` of them from the private site and still
 * owing, and until when the last one does (`ratio`: one owes until ratio 1:1, or is not whole yet, so no date can be told).
 * A row whose tracker is not said counts as the private site's (rule 5).
 */
export type DiskDuty = { n: number; k: number; until: number | 'ratio' | null };
export function dutyOnDisk<R extends { category?: string; save_path?: string; tracker?: string; progress?: number }>(
  rows: R[],
  owes: (t: R) => { private: boolean; untilRatio: boolean; minutesLeft: number },
  now: number,
): DiskDuty {
  let k = 0;
  let until: number | 'ratio' | null = null;
  for (const t of rows) {
    const o = owes(t);
    if (!o.private) continue;
    if ((t.progress ?? 0) < 1 || o.untilRatio) {
      k++;
      until = 'ratio';
    } else if (o.minutesLeft > 0) {
      k++;
      if (until !== 'ratio') until = Math.max(until ?? 0, now + o.minutesLeft * 60_000);
    }
  }
  return { n: rows.length, k, until };
}

/** The refusal's code with its numbers (read by the web's `refusalWords`): `disk_has_downloads: n=3;k=2;until=<ISO>|ratio|none`. */
export const dutyCode = (d: DiskDuty) => `disk_has_downloads: n=${d.n};k=${d.k};until=${d.until === null ? 'none' : d.until === 'ratio' ? 'ratio' : new Date(d.until).toISOString()}`;
