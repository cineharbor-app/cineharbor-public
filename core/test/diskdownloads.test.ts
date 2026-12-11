import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diskClientName, diskProvisionBroken, provisionDiskDownloads, type DownloadDisk } from '../src/engines/diskdownloads.ts';
import { buildCompose } from '../src/stack/compose.ts';

type Provider = { id: number; name: string; enable: boolean; tags: number[]; fields: { name: string; value?: unknown }[] };

/** qBittorrent's categories and list, Sonarr's and Radarr's tags and clients; every write noted in order. */
function engines(o: { cats?: Record<string, { savePath?: string }>; catsFail?: boolean; list?: { category?: string; save_path?: string; state?: string }[] | null; clients?: Provider[] } = {}) {
  const w = { cats: { ...(o.cats ?? {}) } as Record<string, { savePath?: string }>, calls: [] as string[], list: o.list === undefined ? [] : o.list };
  const arr = (name: string) => {
    const tags: { id: number; label: string }[] = [];
    const clients: Provider[] = structuredClone(o.clients ?? []);
    return {
      clients,
      get: async <T>(p: string): Promise<T> => {
        if (p === '/tag') return structuredClone(tags) as T;
        if (p === '/downloadclient') return structuredClone(clients) as T;
        throw new Error(`not faked: ${p}`);
      },
      post: async <T>(p: string, body: { label: string }): Promise<T> => {
        w.calls.push(`${name} tag ${body.label}`);
        const t = { id: tags.length + 10, label: body.label };
        tags.push(t);
        return t as T;
      },
      delete: async (p: string) => {
        w.calls.push(`${name} delete ${p}`);
        const id = Number(p.split('/').pop());
        clients.splice(clients.findIndex((c) => c.id === id), 1);
      },
      upsertProvider: async (_r: string, spec: { name: string; fields: Record<string, unknown>; extra: { enable: boolean; tags: number[] } }) => {
        w.calls.push(`${name} client ${spec.name} enable=${spec.extra.enable} tags=${spec.extra.tags.join(',')} ${JSON.stringify(spec.fields.tvCategory ?? spec.fields.movieCategory)}`);
        const had = clients.find((c) => c.name === spec.name);
        const p = { id: had?.id ?? clients.length + 1, name: spec.name, enable: spec.extra.enable, tags: spec.extra.tags, fields: [] };
        if (had) Object.assign(had, p);
        else clients.push(p);
        return p;
      },
      tags,
    };
  };
  const sonarr = arr('sonarr');
  const radarr = arr('radarr');
  const qbit = {
    categories: async () => {
      if (o.catsFail) throw new Error('timeout');
      return structuredClone(w.cats);
    },
    createCategory: async (c: string, p: string) => {
      w.calls.push(`category ${c} ${p}`);
      w.cats[c] = { savePath: p };
    },
    editCategory: async (c: string, p: string) => {
      w.calls.push(`edit ${c} ${p}`);
      w.cats[c] = { savePath: p };
    },
    removeCategories: async (names: string[]) => {
      w.calls.push(`remove categories ${names.join(',')}`);
      for (const n of names) delete w.cats[n];
    },
    torrents: async () => {
      if (w.list === null) throw new Error('timeout');
      return structuredClone(w.list);
    },
  };
  return { w, e: { qbit, sonarr, radarr } as never as Parameters<typeof provisionDiskDownloads>[0], sonarr, radarr };
}

const birch = (parked: boolean): DownloadDisk => ({ slug: 'birch-disk', root: '/Volumes/Birch/CineHarbor', parked });
const run = (x: ReturnType<typeof engines>, disks: DownloadDisk[], o: { offDisks?: string[]; triggersOff?: boolean; away?: boolean; hang?: boolean } = {}) =>
  provisionDiskDownloads(x.e, {
    disks,
    offDisks: o.offDisks ?? [],
    triggersOff: o.triggersOff ?? true,
    qbitHost: '172.29.0.10',
    makeDir: async (dir) => {
      if (o.away) throw new Error('disk_missing');
      // A disk that does not answer (a sleeping disk that never spins up): the folder call never ends.
      if (o.hang) return new Promise<void>(() => {});
      x.w.calls.push(`folder ${dir}`);
    },
    folderLimitMs: 50,
    log: () => {},
    now: 1,
  });

test('a category is always made before the client that names it', async () => {
  const x = engines();
  const out = await run(x, [birch(true)]);
  const first = (re: RegExp) => x.w.calls.findIndex((c) => re.test(c));
  assert.ok(first(/^folder .*\.disk-downloads$/) === 0 && first(/^folder .*\.cineharbor$/) === 1, 'the folders first');
  assert.ok(first(/^category tv-birch-disk \/disks\/birch-disk\/\.disk-downloads$/) < first(/client/));
  assert.ok(first(/^category movies-birch-disk/) < first(/client/));
  assert.deepEqual(out.disks['birch-disk'], { folders: 'made', categories: 'set', clients: { sonarr: 'parked', radarr: 'parked' } });
  // Categories not read: no client is saved (it would make its category with no path, and its downloads land on Main).
  const silent = engines({ catsFail: true });
  const o2 = await run(silent, [birch(true)]);
  assert.ok(!silent.w.calls.some((c) => /client/.test(c)));
  assert.equal(o2.disks['birch-disk'].categories, 'not known');
  // A category of the disk with another path: set back only once the triggers read back off at this start.
  const moved = engines({ cats: { 'tv-birch-disk': { savePath: '/data/.downloads' }, 'movies-birch-disk': { savePath: '/disks/birch-disk/.disk-downloads' } } });
  const o3 = await run(moved, [birch(true)], { triggersOff: false });
  assert.equal(o3.disks['birch-disk'].categories, 'differs');
  assert.ok(!moved.w.calls.some((c) => /client|edit/.test(c)));
  await run(moved, [birch(true)], { triggersOff: true });
  assert.ok(moved.w.calls.includes('edit tv-birch-disk /disks/birch-disk/.disk-downloads'));
  // The disk away: nothing of it is made.
  const away = engines();
  assert.equal((await run(away, [birch(true)], { away: true })).disks['birch-disk'].folders, 'disk away');
  assert.deepEqual(away.w.calls, []);
});

test("a disk's client is parked, never disabled, and a parked client's downloads are still imported", async () => {
  const x = engines();
  await run(x, [birch(true)]);
  const park = x.sonarr.tags.find((t) => t.label === 'park-birch-disk')!.id;
  const disk = x.sonarr.tags.find((t) => t.label === 'disk-birch-disk')!.id;
  // Parked: still enabled (polled, so what it holds is imported and removed), tagged with what no title carries.
  assert.ok(x.w.calls.includes(`sonarr client ${diskClientName('birch-disk')} enable=true tags=${park} "tv-birch-disk"`));
  assert.ok(x.w.calls.some((c) => c.startsWith(`radarr client ${diskClientName('birch-disk')} enable=true tags=`) && c.endsWith('"movies-birch-disk"')));
  // Unparked: the same client, its tag swapped; Main's untagged client is never touched.
  x.w.calls.length = 0;
  const out = await run(x, [birch(false)]);
  assert.ok(x.w.calls.includes(`sonarr client ${diskClientName('birch-disk')} enable=true tags=${disk} "tv-birch-disk"`));
  assert.ok(!x.w.calls.some((c) => / client CineHarbor qBittorrent enable/.test(c)));
  assert.deepEqual(out.disks['birch-disk'].clients, { sonarr: 'open', radarr: 'open' });
  assert.equal(x.sonarr.clients.length, 1, 'one client per disk, found again by its exact name');
  // One read back otherwise (disabled by hand in the engine) is marked in State now.
  const broken = diskProvisionBroken({ at: 1, disks: { 'birch-disk': { folders: 'made', categories: 'set', clients: { sonarr: 'not as set', radarr: 'open' } } }, leftovers: [] }, () => 'disk 2');
  assert.deepEqual(broken, ["disk 2: sonarr's client not as set"]);
});

test('a disk off has no mount, client or category, and a disk on has all three after a restart', async () => {
  // On: mounted in the download program (long form), set up again at every start the same way.
  const c = buildCompose({ libraryRoot: '/Volumes/Main/CineHarbor', uid: 501, gid: 20, timezone: 'UTC', vpn: null, longBinds: true, libraryDisks: [{ slug: 'birch-disk', root: '/Volumes/Birch/CineHarbor' }, { slug: 'elm-disk', root: '/Volumes/Elm/CineHarbor' }], downloadDisks: [{ slug: 'birch-disk', root: '/Volumes/Birch/CineHarbor' }] });
  const q = (c.services.qbittorrent.volumes as unknown[]).filter((v) => typeof v === 'object').map((v) => (v as { target: string }).target);
  assert.deepEqual(q, ['/data', '/disks/birch-disk'], 'the disk that is off is not mounted in the download program');
  const x = engines();
  await run(x, [birch(true)]);
  const before = structuredClone(x.w.cats);
  x.w.calls.length = 0;
  const again = await run(x, [birch(true)]);
  assert.deepEqual(x.w.cats, before);
  assert.ok(!x.w.calls.some((c) => /^category|tag /.test(c)), 'nothing made twice');
  assert.deepEqual(again.disks['birch-disk'].clients, { sonarr: 'parked', radarr: 'parked' });
  // Turned off: its clients and categories go, once the list really read holds nothing of it.
  x.w.list = [{ category: 'movies-birch-disk', save_path: '/disks/birch-disk/.disk-downloads', state: 'stalledUP' }];
  let off = await run(x, [], { offDisks: ['birch-disk'] });
  assert.equal(off.leftovers.length, 4, 'a torrent still there: nothing removed, all marked');
  x.w.list = null;
  off = await run(x, [], { offDisks: ['birch-disk'] });
  assert.equal(off.leftovers.length, 4, 'no list: nothing removed');
  x.w.list = [];
  off = await run(x, [], { offDisks: ['birch-disk'] });
  assert.deepEqual(off.leftovers, []);
  assert.deepEqual(x.w.cats, {});
  assert.equal(x.sonarr.clients.length + x.radarr.clients.length, 0);
});

test("a disk's folders are made without holding Core, and a disk that does not answer in time sets up nothing of it", async () => {
  const x = engines();
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  const out = await run(x, [birch(true)], { hang: true });
  clearInterval(timer);
  assert.equal(out.disks['birch-disk'].folders, 'not made');
  assert.ok(ticks > 2, 'Core went on meanwhile');
  assert.ok(!x.w.calls.some((c) => /category|client/.test(c)), 'nothing of the disk set up');
  assert.match(diskProvisionBroken(out, () => 'disk 2').join(), /disk 2: its folders could not be made in time/);
});
