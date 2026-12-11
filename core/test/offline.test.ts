import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { OFFLINE_CLIENT_PREFIX, PlexClient } from '../src/plex/plex.ts';
import { StaleSubs, type MendOptions, type SubInfo } from '../src/plex/stalesubs.ts';
import {
  OFFLINE_KEY,
  OfflineCopies,
  chooseSsd,
  offlineLine,
  optimizePath,
  rangeOf,
  PIECE_MAX,
  askOptimize,
  offlineSection,
  type Held,
  type OfflineDeps,
  type OfflineRecord,
  type SsdLook,
} from '../src/offline/offline.ts';

const DAY = 86_400_000;
const ROOT = '/Volumes/Fast/CineHarbor';
const DIR = path.join(ROOT, '.cineharbor', 'offline');
const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1920x1080\nsession/abc/base/index.m3u8\n';
const VARIANT = (n: number) => `#EXTM3U\n#EXT-X-TARGETDURATION:4\n${Array.from({ length: n }, (_, i) => `#EXTINF:4.000000,\n${String(i).padStart(5, '0')}.ts`).join('\n')}\n#EXT-X-ENDLIST\n`;

/** A made-up library: a film and three episodes of a made-up show. */
const META: Record<string, { kind: 'movie' | 'episode'; title: string; showTitle?: string; season?: number; episode?: number; durationSec: number; file: string; thumb: string }> = {
  '10': { kind: 'movie', title: 'The Paper Lighthouse', durationSec: 7200, file: '/Volumes/Big/CineHarbor/Movies/The Paper Lighthouse (2020)/The Paper Lighthouse (2020).mkv', thumb: '/library/metadata/10/thumb/1' },
  '21': { kind: 'episode', title: 'Pilot', showTitle: 'Harbor Lights', season: 1, episode: 1, durationSec: 2700, file: '/Volumes/Big/CineHarbor/TV/Harbor Lights/Season 01/Harbor Lights - S01E01.mkv', thumb: '/library/metadata/21/thumb/1' },
  '22': { kind: 'episode', title: 'Second Tide', showTitle: 'Harbor Lights', season: 1, episode: 2, durationSec: 2700, file: '/Volumes/Big/CineHarbor/TV/Harbor Lights/Season 01/Harbor Lights - S01E02.mkv', thumb: '/library/metadata/22/thumb/1' },
};

function world(o: { subs?: () => { lang: 'he' | 'en'; name: string }[]; inside?: OfflineDeps['inside']; pieces?: number; ssd?: () => SsdLook; held?: () => Held | null; pieceFails?: (n: number) => boolean; quick?: (kept: { uuid: string; root: string }) => { connected: boolean; freeBytes: number | null }; library?: OfflineDeps['library']; reading?: OfflineDeps['reading']; plexSubs?: boolean } = {}) {
  const mem = new Map<string, unknown>();
  const w = {
    now: 1_000_000_000,
    files: new Map<string, string>(),
    removed: [] as string[],
    made: [] as string[],
    asked: [] as string[],
    stopped: [] as string[],
    plex: [] as string[],
    plexDown: false,
    /** Plex refuses to start a conversion (4 Dec 2026: "session lacking decision", 400). */
    refuse: false,
    logs: [] as string[],
    pieceCount: 0,
    beforePiece: null as null | (() => void),
    onRemove: null as null | ((f: string) => void),
    stopFails: false,
    writeFails: false,
    /** The show's ids as Plex gives them with an episode (undefined: the show's details not read). */
    show: { tvdbId: 7001 } as { tvdbId?: number; tmdbId?: number } | undefined,
    /** A film's TMDB id as Plex gives it (undefined: Plex's answer had no ids). */
    movieTmdb: 555 as number | undefined,
    /**
     * Plex's subtitles of the film's part, as the owner's account sees them (`plexSubs`): the one it would use
     * (selected, null: none), every one listed, those that are files beside the film, and those whose file is gone.
     * Plex converts with the selected one burned in, and fails the conversion when its file is gone (5 Dec 2026).
     */
    sel: { part: 900, selected: null as number | null, streams: [60, 61, 67], sidecars: [67], gone: new Set<number>(), watching: false as boolean | null, down: false, putFails: false },
    /**
     * What Plex's new read of the item (`PUT /library/metadata/<key>/refresh`) lists: the gone files leave the list
     * (and a choice of one with them), and the file a gone one became (renamed) comes in under a new id.
     */
    renamed: new Map<number, number>(),
    puts: [] as string[],
    scans: [] as string[],
    refreshes: [] as string[],
    /** The subtitle Plex used for each conversion it began (null: none). */
    burned: [] as (number | null)[],
    /** What a scan of the folder does in Plex (5 Dec 2026: nothing to a stream whose file is gone). */
    onScan: null as null | (() => void),
    onRefresh: null as null | (() => void),
    /** The machine that mends a choice pointing at a gone file (plex/stalesubs.ts), over this same fake Plex. */
    mender: null as null | StaleSubs,
    /** Plex fails the variant playlist (500) whatever subtitle it uses. */
    failVariant: false,
  };
  const here: SsdLook = { here: true, uuid: 'AAAA-1111', root: ROOT, freeBytes: 900e9 };
  /** Plex's subtitle streams of the film: 60 English inside the file, 61 Hebrew inside, the others Hebrew files beside it. */
  const subInfo = (id: number): SubInfo => ({ id, lang: id === 60 ? 'en' : 'he', code: id === 60 ? 'en' : 'he', forced: false, hi: false, sidecar: w.sel.sidecars.includes(id), plain: true });
  const d: OfflineDeps = {
    get: <T,>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null),
    set: (k, v) => void mem.set(k, structuredClone(v)),
    now: () => w.now,
    version: '0.9.365',
    held: o.held ?? (() => null),
    ssd: async () => (o.ssd ? o.ssd() : here),
    ssdQuick: o.quick ?? (() => ({ connected: true, freeBytes: 900e9 })),
    meta: async (rk) => {
      if (w.plexDown) throw new Error('Plex did not answer');
      const m = META[rk];
      return m ? { ...m, tmdbId: m.kind === 'movie' ? w.movieTmdb : undefined, ...(m.kind === 'episode' && w.show ? { show: w.show } : {}) } : null;
    },
    stat: async (f) => (Object.values(META).some((m) => m.file === f) ? { size: 9e9, mtimeMs: 1 } : null),
    subs: async () => (o.subs ? o.subs() : [{ lang: 'he', name: 'x.he.srt' }]),
    ...(o.inside ? { inside: o.inside } : {}),
    ...(o.library ? { library: o.library } : {}),
    ...(o.reading ? { reading: o.reading } : {}),
    ...(o.plexSubs
      ? {
          plexSubs: {
            read: async (rk: string) => {
              if (w.sel.down) throw new Error('Plex did not answer');
              if (!META[rk]) return null;
              return { part: w.sel.part, selected: w.sel.selected, streams: [...w.sel.streams], sidecars: w.sel.sidecars.filter((x) => w.sel.streams.includes(x)), subs: w.sel.streams.map(subInfo) };
            },
            select: async (part: number, stream: number) => {
              if (w.sel.down || w.sel.putFails) throw new Error('Plex did not answer');
              w.puts.push(`${part}:${stream}`);
              w.sel.selected = stream === 0 ? null : stream;
            },
            served: async (stream: number) => {
              if (w.sel.down) throw new Error('Plex did not answer');
              return !w.sel.gone.has(stream);
            },
            watching: async () => w.sel.watching,
            refresh: async (rk: string) => {
              if (w.sel.down) throw new Error('Plex did not answer');
              w.refreshes.push(rk);
              for (const g of [...w.sel.gone]) {
                if (!w.sel.streams.includes(g)) continue;
                w.sel.streams = w.sel.streams.filter((x) => x !== g);
                if (w.sel.selected === g) w.sel.selected = null;
                const to = w.renamed.get(g);
                if (to !== undefined) {
                  w.sel.streams.push(to);
                  w.sel.sidecars.push(to);
                }
              }
              w.onRefresh?.();
            },
            mend: (rk: string, seed: NonNullable<MendOptions['seed']>) => w.mender!.mend(rk, { by: 'flight', limitMs: 10_000, pollMs: 1, seed }),
          },
          scan: async (kind: 'movie' | 'tv', folder: string) => {
            w.scans.push(`${kind} ${folder}`);
            w.onScan?.();
          },
        }
      : {}),
    text: async (p) => {
      w.asked.push(p);
      if (w.refuse && p.includes('start.m3u8')) throw new Error('Plex answered 400');
      if (p.includes('start.m3u8')) w.burned.push(o.plexSubs ? w.sel.selected : null);
      // The variant: Plex fails it when the subtitle it would burn in has no file any more (5 Dec 2026), or when a
      // test says Plex fails it for a file it lists that is gone.
      if (!p.includes('start.m3u8') && o.plexSubs) {
        const used = w.burned[w.burned.length - 1];
        if ((used !== null && w.sel.gone.has(used)) || w.failVariant) throw new Error('Plex answered 500');
      }
      return p.includes('start.m3u8') ? MASTER : VARIANT(o.pieces ?? 5);
    },
    piece: async (p, _client, _limit, file) => {
      w.beforePiece?.();
      w.pieceCount++;
      if (o.pieceFails?.(w.pieceCount)) throw new Error('Plex answered 500');
      w.asked.push(p);
      w.now += 300;
      const chunk = `[${path.basename(p)}]`;
      w.files.set(file, (w.files.get(file) ?? '') + chunk);
      return chunk.length;
    },
    stop: async (s) => {
      w.stopped.push(s);
      if (w.stopFails) throw new Error('Plex did not answer');
    },
    files: {
      mkdir: async (dir) => void w.made.push(dir),
      remove: async (f) => {
        w.onRemove?.(f);
        w.removed.push(f);
        w.files.delete(f);
      },
      rename: async (a, b) => {
        w.files.set(b, w.files.get(a) ?? '');
        w.files.delete(a);
      },
      size: async (f) => (w.files.has(f) ? w.files.get(f)!.length : null),
      write: async (f, text) => {
        if (w.writeFails) throw new Error('EIO');
        w.files.set(f, text);
      },
    },
    watched: async (rk) => {
      if (w.plexDown) throw new Error('Plex did not answer');
      w.plex.push(`watched ${rk}`);
    },
    position: async (rk, ms) => {
      if (w.plexDown) throw new Error('Plex did not answer');
      w.plex.push(`position ${rk} ${ms}`);
    },
    log: (m) => w.logs.push(m),
  };
  w.mender = new StaleSubs({
    get: d.get,
    set: d.set,
    now: () => w.now,
    sleep: async (ms) => void (w.now += ms),
    log: (m) => w.logs.push(m),
    plex: () => ({
      read: async (rk) => {
        if (w.sel.down) throw new Error('Plex did not answer');
        if (!META[rk]) return null;
        return { part: w.sel.part, selected: w.sel.selected, subs: w.sel.streams.map(subInfo) };
      },
      served: async (s) => !w.sel.gone.has(s),
      refresh: async (rk) => d.plexSubs!.refresh!(rk),
      select: async (part, s) => d.plexSubs!.select(part, s),
      watching: async () => w.sel.watching,
      recent: async () => [],
      inFolders: async () => new Map(),
    }),
  });
  const copies = new OfflineCopies(d);
  return { d, w, mem, copies, rec: () => mem.get(OFFLINE_KEY) as OfflineRecord };
}

const PHONE = 'phone-aaaaaaaa';
const TABLET = 'tablet-bbbbbbbb';

test('a copy asked from the phone is saved before anything is done, made on the fast disk from Plex\'s conversion as one .ts file, and the list says each phase', async () => {
  const { w, copies, rec } = world();
  const asked = await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  assert.equal(asked.items.length, 1);
  const it = asked.items[0];
  assert.equal(it.phase, 'asked');
  assert.equal(it.title, 'The Paper Lighthouse');
  assert.equal(it.deviceId, PHONE);
  assert.equal(it.posterUrl, `/api/offline/${it.id}/poster.jpg`);
  assert.equal(rec().copies.length, 1, 'saved before any work');
  await copies.round();
  await copies.idle();
  const after = copies.list(PHONE).items[0];
  assert.equal(after.phase, 'prepared');
  assert.equal(after.progress, 1);
  const file = path.join(DIR, `${rec().copies[0].id}.ts`);
  assert.equal(w.files.get(file), '[00000.ts][00001.ts][00002.ts][00003.ts][00004.ts]', 'the pieces one after the other, in one file');
  assert.equal(after.sizeBytes, w.files.get(file)!.length);
  assert.deepEqual(w.made, [DIR], 'the folder on the fast disk, through the disk-aware maker');
  assert.equal(w.stopped.length, 1, "Plex's conversion is ended");
  const q = new URLSearchParams(w.asked[0].split('?')[1]);
  assert.equal(q.get('videoResolution'), '1920x1080');
  assert.equal(q.get('maxVideoBitrate'), '4000');
  assert.equal(q.get('subtitles'), 'none');
  assert.deepEqual(after.subtitles.map(({ lang, url }) => ({ lang, url })), [{ lang: 'he', url: `/api/offline/${it.id}/sub/he.srt` }]);
  assert.match(after.subtitles[0].version ?? '', /^f[0-9a-f]{12}$/, 'a version, so a phone takes a newer file');
  // The phone took it, then watched it.
  copies.report(PHONE, it.id, { onDevice: true });
  assert.equal(copies.list(PHONE).items[0].phase, 'on_device');
  copies.report(PHONE, it.id, { watched: true });
  assert.equal(copies.list(PHONE).items[0].phase, 'watched');
});

test('one copy at a time: a second ask while one is being prepared waits its turn, and two rounds at once are one', async () => {
  const { w, copies } = world();
  await copies.ask(PHONE, [{ kind: 'episode', ratingKey: '21' }, { kind: 'episode', ratingKey: '22' }]);
  let busy = 0;
  let most = 0;
  w.beforePiece = () => {
    busy++;
    most = Math.max(most, busy);
    busy--;
  };
  await Promise.all([copies.round(), copies.round()]);
  await copies.idle();
  const phases = copies.list(PHONE).items.map((x) => x.phase);
  assert.deepEqual(phases.sort(), ['asked', 'prepared'], 'one at a time');
  assert.equal(w.stopped.length, 1, 'one conversion');
  await copies.round();
  await copies.idle();
  assert.deepEqual(copies.list(PHONE).items.map((x) => x.phase), ['prepared', 'prepared']);
});

test('a viewing that begins stops the preparation, keeps nothing half made, and the copy starts again once nobody watches; the page is told why it waits', async () => {
  let held: Held | null = null;
  const { w, copies, rec } = world({ pieces: 10, held: () => held });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  w.beforePiece = () => {
    if (w.pieceCount === 3) held = 'viewing';
  };
  await copies.round();
  await copies.idle();
  const c = rec().copies[0];
  assert.equal(c.phase, 'waiting');
  assert.equal(c.tries, 0, 'a hold is not a try');
  assert.ok(w.removed.includes(path.join(DIR, `${c.id}.ts.part`)), 'the half made file is removed');
  assert.equal(w.stopped.length, 1, "Plex's conversion is ended at once");
  const item = copies.list(PHONE).items[0];
  assert.equal(item.phase, 'asked');
  assert.equal(item.held, 'viewing');
  // Still watching: nothing starts.
  w.beforePiece = null;
  await copies.round();
  await copies.idle();
  assert.equal(rec().copies[0].phase, 'waiting');
  held = null;
  await copies.round();
  await copies.idle();
  assert.equal(copies.list(PHONE).items[0].phase, 'prepared');
  assert.equal(copies.list(PHONE).items[0].held, undefined);
});

test('the fast disk not connected: preparing waits and says so, and nothing is made on any other disk', async () => {
  const { w, copies, rec } = world({ ssd: () => ({ here: false, uuid: 'AAAA-1111', root: ROOT }) });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await copies.round();
  await copies.idle();
  assert.equal(rec().copies[0].phase, 'waiting');
  assert.equal(copies.list(PHONE).items[0].held, 'ssd_missing');
  assert.deepEqual(w.made, []);
  assert.equal(w.asked.length, 0, 'Plex is not even asked');
});

test('the fast disk below its stop line of 200 GB free: nothing is prepared, and the page is told', async () => {
  const { w, copies } = world({ ssd: () => ({ here: true, uuid: 'AAAA-1111', root: ROOT, freeBytes: 201e9 }) });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await copies.round();
  await copies.idle();
  assert.equal(copies.list(PHONE).items[0].held, 'ssd_full', 'the film (about 1.6 GB) would take it under 200 GB');
  assert.deepEqual(w.made, []);
});

test('a preparation cut by a restart begins again; Plex failing three times is said as failed, and asking again starts anew', async () => {
  const { w, d, copies, rec, mem } = world({ pieceFails: () => true });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  // Core stopped in the middle: the record says preparing, nothing runs.
  const r = rec();
  r.copies[0].phase = 'preparing';
  r.copies[0].startedAt = w.now;
  mem.set(OFFLINE_KEY, r);
  const again = new OfflineCopies(d);
  for (let i = 0; i < 4; i++) {
    await again.round();
    await again.idle();
    w.now += 20 * 60_000;
  }
  const item = again.list(PHONE).items[0];
  assert.equal(item.phase, 'failed');
  assert.equal(item.why, 'plex_failed');
  assert.ok(w.logs.some((l) => /cut by a restart/.test(l)));
  // Asked again: begun anew.
  await again.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  assert.equal(again.list(PHONE).items.length, 1, 'the same item, not a second one');
  assert.equal(again.list(PHONE).items[0].phase, 'asked');
  assert.equal(rec().copies[0].tries, 0);
});

test('Plex not answering when a copy is asked: the ask is saved all the same and its details are read at a later round', async () => {
  const { w, copies } = world();
  w.plexDown = true;
  const a = await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  assert.equal(a.items.length, 1);
  assert.equal(a.items[0].title, '');
  await copies.round();
  await copies.idle();
  assert.equal(copies.list(PHONE).items[0].phase, 'asked', 'nothing is prepared without its details');
  w.plexDown = false;
  await copies.round();
  await copies.idle();
  assert.equal(copies.list(PHONE).items[0].title, 'The Paper Lighthouse');
  assert.equal(copies.list(PHONE).items[0].phase, 'prepared');
});

test("the Mac's copy is deleted three days after the phone deleted it, only inside the offline folder and by its id, and never while the fast disk is away", async () => {
  let away = false;
  const { w, copies, rec } = world({ ssd: () => (away ? { here: false, uuid: 'AAAA-1111', root: ROOT } : { here: true, uuid: 'AAAA-1111', root: ROOT, freeBytes: 900e9 }) });
  const it = (await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }])).items[0];
  await copies.round();
  await copies.idle();
  const id = rec().copies[0].id;
  copies.report(PHONE, it.id, { onDevice: true });
  assert.equal(copies.remove(PHONE, it.id), true);
  assert.equal(copies.list(PHONE).items.length, 0);
  w.removed.length = 0;
  w.now += 2 * DAY;
  await copies.round();
  await copies.idle();
  assert.equal(rec().copies.length, 1, 'kept for three days');
  w.now += 2 * DAY;
  away = true;
  await copies.round();
  await copies.idle();
  assert.equal(rec().copies.length, 1, 'the disk away: kept, nothing deleted');
  assert.deepEqual(w.removed, []);
  away = false;
  await copies.round();
  await copies.idle();
  assert.equal(rec().copies.length, 0);
  assert.equal(rec().items.length, 0, 'the deleted item goes with its copy');
  assert.deepEqual(
    w.removed.sort(),
    [`${id}.ts`, `${id}.ts.part`, `${id}.he.srt`, `${id}.he.srt.part`, `${id}.en.srt`, `${id}.en.srt.part`].map((n) => path.join(DIR, n)).sort(),
    'the copy and its own subtitle files, by its id, nothing else',
  );
});

test('a copy asked and deleted before it was made is dropped at once; one that reached the phone is deleted on the Mac 30 days later', async () => {
  const { w, copies, rec } = world();
  const a = (await copies.ask(PHONE, [{ kind: 'episode', ratingKey: '21' }])).items[0];
  copies.remove(PHONE, a.id);
  await copies.round();
  await copies.idle();
  assert.equal(rec().copies.length, 0);
  assert.equal(w.asked.length, 0, 'never prepared');
  const b = (await copies.ask(PHONE, [{ kind: 'episode', ratingKey: '22' }])).items[0];
  await copies.round();
  await copies.idle();
  copies.report(PHONE, b.id, { onDevice: true });
  w.now += 31 * DAY;
  await copies.round();
  await copies.idle();
  const c = rec().copies[0];
  assert.ok(c.deletedAt, "the Mac's copy is gone");
  assert.equal(copies.list(PHONE).items[0].phase, 'on_device', 'the phone still has it');
  assert.equal(copies.fileOf(b.id), null, 'the file is not offered any more');
});

test('watched and the position go to Plex; when Plex does not answer they are kept and sent at a later round', async () => {
  const { w, copies, rec } = world();
  const it = (await copies.ask(PHONE, [{ kind: 'episode', ratingKey: '21' }])).items[0];
  w.plexDown = true;
  copies.report(PHONE, it.id, { positionMs: 61_000 });
  await copies.round();
  await copies.idle();
  assert.deepEqual(w.plex, []);
  assert.equal(rec().items[0].owed?.positionMs, 61_000);
  assert.equal(copies.list(PHONE).items[0].positionMs, 61_000);
  w.plexDown = false;
  await copies.round();
  await copies.idle();
  assert.deepEqual(w.plex, ['position 21 61000']);
  assert.equal(rec().items[0].owed, undefined);
  copies.report(PHONE, it.id, { watched: true, positionMs: 2_600_000 });
  await copies.round();
  await copies.idle();
  assert.deepEqual(w.plex, ['position 21 61000', 'watched 21'], 'watched, not a position near the end');
});

test("each device has its own list: another device's items are not listed, a repeat ask joins, and asking again for a deleted one (Undo) brings it back with its copy", async () => {
  const { copies, rec } = world();
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await copies.ask(TABLET, [{ kind: 'movie', ratingKey: '10' }]);
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  assert.equal(copies.list(PHONE).items.length, 1);
  assert.equal(copies.list(TABLET).items.length, 1);
  assert.notEqual(copies.list(PHONE).items[0].id, copies.list(TABLET).items[0].id);
  assert.equal(rec().copies.length, 1, 'one copy on the Mac for both');
  await copies.round();
  await copies.idle();
  const id = copies.list(PHONE).items[0].id;
  copies.report(PHONE, id, { onDevice: true, watched: true });
  assert.equal(copies.remove(TABLET, id), false, "a device cannot delete another's item");
  assert.equal(copies.removeWatched(PHONE), 1);
  assert.equal(copies.list(PHONE).items.length, 0);
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  const back = copies.list(PHONE).items[0];
  assert.equal(back.id, id, 'the same item');
  // The phone deleted its file with it: taken again, it is copied again (as "watched" it never would be).
  assert.equal(back.phase, 'prepared', 'ready to be copied to the phone again');
  assert.equal(back.watchedAt, undefined);
  assert.equal(rec().copies.length, 1);
});

test('the file is served in pieces of 32 MB at most, so each request ends well inside the 100 s cut away from home', () => {
  const size = 100 * 1024 * 1024;
  assert.deepEqual(rangeOf(undefined, size), { start: 0, end: PIECE_MAX - 1 });
  assert.deepEqual(rangeOf('bytes=0-', size), { start: 0, end: PIECE_MAX - 1 });
  assert.deepEqual(rangeOf(`bytes=${size - 10}-`, size), { start: size - 10, end: size - 1 });
  assert.deepEqual(rangeOf('bytes=5-9', size), { start: 5, end: 9 });
  assert.equal(rangeOf(`bytes=${size}-`, size), null, 'past the end');
  assert.equal(rangeOf('bytes=-500', size), null, 'a suffix range is not served');
  assert.deepEqual(rangeOf(undefined, 10), { start: 0, end: 9 });
});

test('the fast disk is the apfs library disk that takes no new titles and no downloads, known by its volume id and never by its name', () => {
  const big = { uuid: 'BIG-1', root: '/Volumes/Big/CineHarbor', extra: true, downloads: 'on' as const, fsType: 'apfs', sizeBytes: 16e12, mountedId: 'BIG-1', freeBytes: 4e12 };
  const ssd = { uuid: 'SSD-1', root: '/Volumes/Fast/CineHarbor', extra: true, downloads: undefined, fsType: 'apfs', sizeBytes: 4e12, mountedId: 'ssd-1', freeBytes: 3.9e12 };
  const exfat = { ...ssd, uuid: 'EX-1', root: '/Volumes/Small/CineHarbor', fsType: 'exfat', mountedId: 'EX-1' };
  assert.deepEqual(chooseSsd([big, exfat, ssd], null), { here: true, uuid: 'SSD-1', root: '/Volumes/Fast/CineHarbor', freeBytes: 3.9e12 });
  // Not mounted, or another volume under its name: away, never another disk.
  assert.deepEqual(chooseSsd([big, { ...ssd, mountedId: null }], { uuid: 'SSD-1', root: ssd.root }), { here: false, uuid: 'SSD-1', root: ssd.root });
  assert.deepEqual(chooseSsd([big, { ...ssd, mountedId: 'OTHER' }], { uuid: 'SSD-1', root: ssd.root }), { here: false, uuid: 'SSD-1', root: ssd.root });
  // Back under another name ("Fast 1"): still the same disk, by its id.
  assert.deepEqual(chooseSsd([big, { ...ssd, root: '/Volumes/Fast 1/CineHarbor' }], { uuid: 'SSD-1', root: ssd.root }), { here: true, uuid: 'SSD-1', root: '/Volumes/Fast 1/CineHarbor', freeBytes: 3.9e12 });
  // The main disk, a big disk, or a disk with downloads is never chosen.
  assert.deepEqual(chooseSsd([big, { ...ssd, extra: false }], null), { here: false, uuid: null, root: null });
  assert.deepEqual(chooseSsd([{ ...ssd, downloads: 'on' }], null), { here: false, uuid: null, root: null });
});

test("Plex's own Downloads: the request for an Optimized for Mobile version is the one Plex's own apps send", () => {
  const p = optimizePath({ playlist: '7', targetTag: '3', sectionUuid: 'sec-uuid', ratingKey: '10', title: 'The Paper Lighthouse' });
  assert.ok(p.startsWith('/playlists/7/items?'));
  const q = new URLSearchParams(p.split('?')[1]);
  assert.equal(q.get('Item[type]'), '42');
  assert.equal(q.get('Item[targetTagID]'), '3');
  assert.equal(q.get('Item[locationID]'), '-1');
  assert.equal(q.get('Item[Location][uri]'), 'library://sec-uuid/item/%2Flibrary%2Fmetadata%2F10');
  assert.equal(q.get('Item[Policy][scope]'), 'all');
});

test('State now counts the copies, and marks one preparing for over six hours and copies on a fast disk that is gone', () => {
  const now = 10 * DAY;
  const rec: OfflineRecord = {
    ssd: { uuid: 'SSD-1', root: ROOT },
    copies: [
      { id: 'c1', ratingKey: '10', kind: 'movie', askedAt: 0, phase: 'prepared', progress: 1, tries: 1, sizeBytes: 2e9, preparedAt: now - DAY, ssd: 'SSD-1' },
      { id: 'c2', ratingKey: '21', kind: 'episode', askedAt: 0, phase: 'preparing', progress: 0.4, tries: 1, startedAt: now - 7 * 3_600_000, ssd: 'SSD-1' },
    ],
    items: [{ id: 'i1', deviceId: PHONE, copyId: 'c1', askedAt: 0, onDeviceAt: now - 1000 }],
  };
  const l = offlineLine(rec, null, now, () => true)!;
  assert.match(l.state, /1 preparing/);
  assert.match(l.state, /1 on phones/);
  assert.match(l.state, /2\.0 GB on the fast disk/);
  assert.equal(l.broken.length, 1);
  assert.match(l.broken[0], /over 6 hours/);
  const gone = offlineLine({ ...rec, copies: [rec.copies[0]] }, null, now, () => false)!;
  assert.match(gone.broken.join(' '), /fast disk is not connected/);
  assert.equal(offlineLine(null, null, now, () => true), null, 'no line before anything was asked or measured');
});

test("Plex's own Downloads: without Plex Pass nothing is asked of Plex, and with it the mobile version is asked once", async () => {
  const puts: string[] = [];
  const answers = (pass: boolean): Record<string, unknown> => ({
    '/': { MediaContainer: { myPlexSubscription: pass } },
    '/library/metadata/10': { MediaContainer: { librarySectionUUID: 'sec-uuid', Metadata: [{ title: 'The Paper Lighthouse' }] } },
    '/playlists?type=42': { MediaContainer: { Metadata: [{ ratingKey: 7 }] } },
    '/library/tags?type=42': { MediaContainer: { Directory: [{ id: 2, tag: 'Optimized for TV' }, { id: 3, tag: 'Optimized for Mobile' }] } },
  });
  const plex = (pass: boolean) => ({
    get: async <T,>(p: string) => answers(pass)[p] as T,
    put: async (p: string) => void puts.push(p),
  });
  assert.deepEqual(await askOptimize(plex(false), '10'), { ok: false, pass: false, why: 'no_pass' });
  assert.deepEqual(puts, []);
  assert.deepEqual(await askOptimize(plex(true), '10'), { ok: true, pass: true });
  assert.equal(puts.length, 1);
  assert.match(puts[0], /^\/playlists\/7\/items\?.*Item%5BtargetTagID%5D=3/);
  assert.deepEqual(await askOptimize(null, '10'), { ok: false, pass: false, why: 'plex_not_connected' });
  assert.deepEqual(await askOptimize({ get: async () => Promise.reject(new Error('silent')), put: async () => {} }, '10'), { ok: false, pass: false, why: 'plex_silent' });
});

test('nothing is prepared while somebody watches, during Stop everything, a library move, or with Plex not linked', async () => {
  const { heldNow, subLang } = await import('../src/offline/wiring.ts');
  const now = Date.now();
  const store = (o: Record<string, unknown>) => ({ get: <T,>(k: string) => (o[k] ?? null) as T | null });
  const quiet = { 'viewing.state': { read: { seen: 'nobody', at: now }, endedAt: now - 3_600_000 } };
  assert.equal(heldNow(store(quiet), true), null);
  assert.equal(heldNow(store(quiet), false), 'plex');
  assert.equal(heldNow(store({ ...quiet, 'quiet.all': { phase: 'stopped' } }), true), 'stop_everything');
  assert.equal(heldNow(store({ ...quiet, migrate: { phase: 'copying' } }), true), 'library_move');
  assert.equal(heldNow(store({ ...quiet, 'move.prepare': { phase: 'ready' } }), true), 'plex', 'Plex quit for the move to a new Mac');
  assert.equal(heldNow(store({ ...quiet, 'disks.disconnected': { slug: 'x', stage: 'stopped' } }), true), 'plex');
  assert.equal(heldNow(store({ 'viewing.state': { read: { seen: 'nobody', at: now }, endedAt: now - 60_000 } }), true), 'viewing', 'a viewing ended a minute ago: the next often follows');
  assert.equal(heldNow(store({}), true), 'viewing', 'not known: as somebody watching');
  assert.equal(subLang('Harbor Lights - S01E01.he.srt'), 'he');
  assert.equal(subLang('Harbor Lights - S01E01.heb.srt'), 'he');
  assert.equal(subLang('Harbor Lights - S01E01.en.sdh.srt'), 'en');
  assert.equal(subLang('Harbor Lights - S01E01.he.forced.srt'), null);
  assert.equal(subLang('Harbor Lights - S01E01.fr.srt'), null);
});

test('the report lists every copy and item with its phase and times, and never a title', async () => {
  const { offlineSection } = await import('../src/offline/offline.ts');
  const { copies, rec } = world();
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await copies.round();
  await copies.idle();
  const s = offlineSection(rec());
  assert.match(s, /movie prepared/);
  assert.ok(!/Paper Lighthouse|Volumes/.test(s));
  assert.equal(offlineSection(null), '(nothing asked)');
});

test('the report says of each subtitle of a copy where it came from, when its file was written against the film’s, and which one each phone holds', () => {
  // The owner (9 December 2026): the Hebrew subtitles of one film ran a few seconds late on the phone. The report could
  // not tell a file written for another video from one changed after the phone took it.
  const T = Date.UTC(2026, 11, 7, 6, 0, 0);
  const copy = (id: string, more: object) => ({ id, kind: 'movie', ratingKey: '10', phase: 'prepared', progress: 1, tries: 1, askedAt: T, startedAt: T, preparedAt: T, ...more });
  const record = {
    copies: [
      copy('c1', {
        source: { size: 5, mtimeMs: T },
        subs: [
          { lang: 'he', name: 'The Paper Lighthouse (2020).he.srt', v: 'faaaaaaaaaaaa', at: T + 60 * 60_000, m: T + 42 * 60_000 },
          { lang: 'en', name: 'c1.en.srt', inside: true, v: 'ibbbbbbbbbbbb', at: T + 90 * 60_000 },
        ],
      }),
      // A file older than the film's own: it was written for another video.
      copy('c2', { source: { size: 5, mtimeMs: T }, subs: [{ lang: 'he', name: 'x.he.srt', v: 'fcccccccccccc', at: T, m: T - 3 * DAY }] }),
      // Listed by an older version: when its file was written was not kept.
      copy('c3', { subs: [{ lang: 'he', name: 'x.he.srt', v: 'fdddddddddddd', at: T }] }),
      copy('c4', {}),
    ],
    items: [
      { id: 'i1', deviceId: PHONE, copyId: 'c1', askedAt: T, onDeviceAt: T, subsGot: { he: 'f000000000000', en: 'ibbbbbbbbbbbb' } },
      { id: 'i2', deviceId: PHONE, copyId: 'c2', askedAt: T, onDeviceAt: T },
      { id: 'i4', deviceId: PHONE, copyId: 'c4', askedAt: T, onDeviceAt: T },
    ],
  } as never as OfflineRecord;
  const s = offlineSection(record).split('\n');
  const after = (start: string) => s[s.findIndex((l) => l.startsWith(start)) + 1];
  assert.equal(
    after('  c1 '),
    '    its subtitles: he a file beside the film, written 2026-12-07T06:42:00.000Z (42 min after the film’s file), version faaaaaaaaaaaa, listed 2026-12-07T07:00:00.000Z · en taken out of the film, version ibbbbbbbbbbbb, listed 2026-12-07T07:30:00.000Z',
  );
  assert.match(after('  c2 '), /he a file beside the film, written 2026-12-04T06:00:00\.000Z \(4320 min before the film’s file\), version fcccccccccccc/);
  assert.match(after('  c3 '), /he a file beside the film, written not kept, version fdddddddddddd/);
  assert.ok(!s.some((l) => l.includes('its subtitles') && l.includes('c4')), 'a copy with no subtitles has no such line');
  assert.match(s.find((l) => l.startsWith('  i1 '))!, / · subtitles this phone took: he an older version \(f000000000000\), en the listed version$/);
  assert.match(s.find((l) => l.startsWith('  i2 '))!, / · subtitles this phone took: he not known$/);
  assert.ok(!/subtitles this phone took/.test(s.find((l) => l.startsWith('  i4 '))!));
  assert.ok(!/Paper Lighthouse|\.srt/.test(s.join('\n')), 'never a title or a file name');
});

test('a subtitle file beside the film is listed with the time it was written, and a file written again is a new version for the phones', async () => {
  let files = [{ lang: 'he' as const, name: 'The Paper Lighthouse (2020).he.srt', size: 900, mtimeMs: 5_000 }];
  const { copies, rec, w } = world({ subs: () => files });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await copies.round();
  await copies.idle();
  const first = rec().copies[0].subs!.find((x) => x.lang === 'he')!;
  assert.equal(first.m, 5_000);
  // The same size, written again (a re-time moves every line and keeps the length): a new version.
  files = [{ ...files[0], mtimeMs: 9_000 }];
  w.now += 31 * 60_000;
  await copies.round();
  await copies.idle();
  const second = rec().copies[0].subs!.find((x) => x.lang === 'he')!;
  assert.equal(second.m, 9_000);
  assert.notEqual(second.v, first.v);
});

test("the Mac's own preparation of a copy is never somebody watching: Plex's sessions are read without it, so it cannot hold itself up", async () => {
  const { w, copies } = world();
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await copies.round();
  await copies.idle();
  const session = w.stopped[0];
  assert.ok(session.startsWith(OFFLINE_CLIENT_PREFIX), 'Plex is asked as a client of the offline copies');
  // Plex lists a conversion it runs for a client as a playing session; viewing mode and the TV watcher read this list.
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if ((req.url ?? '').startsWith('/status/sessions'))
      return void res.end(JSON.stringify({ MediaContainer: { size: 2, Metadata: [{ type: 'movie', ratingKey: '10', viewOffset: 0, Player: { machineIdentifier: session, state: 'playing' } }, { type: 'episode', ratingKey: '21', Player: { machineIdentifier: 'den-tv', state: 'playing' } }] } }));
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const plex = new PlexClient('made-up-token', 'core-own-id', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const s = await plex.raw<{ MediaContainer: { size: number; Metadata: { Player: { machineIdentifier: string } }[] } }>('/status/sessions');
    assert.deepEqual(s.MediaContainer.Metadata.map((m) => m.Player.machineIdentifier), ['den-tv']);
    assert.equal(s.MediaContainer.size, 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('what a phone said is still sent to Plex after it deleted the item, even when the Mac had deleted its own file and Plex was silent at first', async () => {
  const { w, copies, rec } = world();
  const it = (await copies.ask(PHONE, [{ kind: 'episode', ratingKey: '21' }])).items[0];
  await copies.round();
  await copies.idle();
  copies.report(PHONE, it.id, { onDevice: true });
  w.now += 31 * DAY;
  await copies.round();
  await copies.idle();
  assert.ok(rec().copies[0].deletedAt, "the Mac's file went after 30 days");
  // Watched on the plane, then "Delete what was watched"; back home Plex does not answer for a while.
  w.plexDown = true;
  copies.report(PHONE, it.id, { watched: true });
  assert.equal(copies.remove(PHONE, it.id), true);
  await copies.round();
  await copies.idle();
  assert.equal(rec().items[0]?.owed?.watched, true, 'the item is kept while Plex is owed its watched mark');
  w.plexDown = false;
  await copies.round();
  await copies.idle();
  assert.deepEqual(w.plex, ['watched 21']);
  await copies.round();
  await copies.idle();
  assert.equal(rec().copies.length, 0, 'then it goes');
});

test('the fast disk back under another name ("Fast 1", the same volume id) still serves every ready copy: its place is read again by its id at each round', async () => {
  let at = ROOT;
  let id = 'AAAA-1111';
  const { copies, rec } = world({
    ssd: () => ({ here: true, uuid: id, root: at, freeBytes: 900e9 }),
    quick: (kept) => ({ connected: kept.root === at, freeBytes: 900e9 }),
  });
  const it = (await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }])).items[0];
  await copies.round();
  await copies.idle();
  const c = rec().copies[0];
  assert.equal(copies.fileOf(it.id)?.file, path.join(DIR, `${c.id}.ts`));
  // Off the USB bus and back as "Fast 1".
  at = '/Volumes/Fast 1/CineHarbor';
  assert.equal(copies.fileOf(it.id), null, 'not at its old place');
  await copies.round();
  await copies.idle();
  assert.equal(rec().ssd?.root, at);
  assert.equal(copies.fileOf(it.id)?.file, path.join(at, '.cineharbor', 'offline', `${c.id}.ts`));
  // Another volume at a place: never taken for it (the look answers by the kept id only).
  id = 'BBBB-2222';
  at = '/Volumes/Fast 2/CineHarbor';
  await copies.round();
  await copies.idle();
  assert.equal(rec().ssd?.root, '/Volumes/Fast 1/CineHarbor', 'a look that names another volume changes nothing');
});

test('a piece that fails because the fast disk dropped off is not a try of Plex: the copy waits for the disk, and is never said as Plex stopped answering', async () => {
  let away = false;
  const { w, copies, rec } = world({
    pieces: 5,
    ssd: () => (away ? { here: false, uuid: 'AAAA-1111', root: ROOT } : { here: true, uuid: 'AAAA-1111', root: ROOT, freeBytes: 900e9 }),
    quick: () => ({ connected: !away, freeBytes: away ? null : 900e9 }),
    // The write into the half made file fails: the disk went in the middle of a piece.
    pieceFails: (n) => n % 2 === 0 && (away = true),
  });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  for (let i = 0; i < 5; i++) {
    away = false;
    await copies.round();
    await copies.idle();
    assert.equal(rec().held?.why, 'ssd_missing', `round ${i + 1}: waits for the fast disk`);
  }
  const c = rec().copies[0];
  assert.equal(c.phase, 'waiting');
  assert.equal(c.tries, 0, 'no try of Plex spent');
  assert.notEqual(copies.list(PHONE).items[0].phase, 'failed');
  assert.ok(w.pieceCount >= 5);
});

test("a preparation cut by a restart: Plex's conversion that was left running is stopped once Core is back (best effort, its failure caught)", async () => {
  const { w, d, copies, rec, mem } = world();
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  const r = rec();
  const startedAt = w.now - 60_000;
  Object.assign(r.copies[0], { phase: 'preparing', startedAt, tries: 1, ssd: 'AAAA-1111' });
  mem.set(OFFLINE_KEY, r);
  w.stopFails = true;
  const again = new OfflineCopies(d);
  await again.round();
  await again.idle();
  const left = `${OFFLINE_CLIENT_PREFIX}${r.copies[0].id}-${startedAt.toString(36)}`;
  assert.equal(w.stopped[0], left, 'the conversion left by the restart is stopped first');
  // Begun again once Plex let go of the cut conversion (a few minutes later).
  w.now += 6 * 60_000;
  await again.round();
  await again.idle();
  assert.equal(again.list(PHONE).items[0].phase, 'prepared', 'and the copy is made anew all the same');
  void copies;
});

test("asked again while the Mac's copy is being deleted: the copy is begun anew, not left pointing to a file that is gone", async () => {
  const { w, copies, rec } = world();
  const it = (await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }])).items[0];
  await copies.round();
  await copies.idle();
  const id = rec().copies[0].id;
  const done = path.join(DIR, `${id}.ts`);
  copies.report(PHONE, it.id, { onDevice: true });
  copies.remove(PHONE, it.id);
  w.now += 4 * DAY;
  // The owner takes it again in the very moment the Mac deletes its file.
  w.onRemove = (f) => {
    if (f === done) void copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  };
  await copies.round();
  await copies.idle();
  w.onRemove = null;
  const c = rec().copies.find((x) => x.id === id);
  assert.ok(c, 'the record stays: it is wanted');
  assert.ok(c.phase !== 'prepared' || w.files.has(done), 'never "ready" with no file');
  await copies.round();
  await copies.idle();
  assert.equal(copies.list(PHONE).items[0].phase, 'prepared');
  assert.ok(w.files.has(done), 'made again');
  assert.equal(copies.fileOf(it.id)?.file, done);
});

test("an item deleted on the page is named to its phone as deleted, so the phone deletes only what was deleted (an empty list deletes nothing)", async () => {
  const { copies } = world();
  const [a, b] = (await copies.ask(PHONE, [{ kind: 'episode', ratingKey: '21' }, { kind: 'episode', ratingKey: '22' }])).items;
  await copies.ask(TABLET, [{ kind: 'episode', ratingKey: '21' }]);
  assert.deepEqual(copies.list(PHONE).deleted, []);
  copies.remove(PHONE, a.id);
  assert.deepEqual(copies.list(PHONE).deleted, [a.id]);
  assert.deepEqual(copies.list(TABLET).deleted, [], "another phone's deletes are not named");
  assert.deepEqual(copies.list(PHONE).items.map((x) => x.id), [b.id]);
  // Taken again (Undo): not deleted any more.
  await copies.ask(PHONE, [{ kind: 'episode', ratingKey: '21' }]);
  assert.deepEqual(copies.list(PHONE).deleted, []);
  assert.equal(copies.list(null).deleted, undefined, 'the page without a phone is told no deletes');
});

test('the fast disk back as "<name> 1" is looked for only at such places, under the same library folder', async () => {
  const { numberedPlaces } = await import('../src/offline/wiring.ts');
  const mounts = ['/', '/Volumes/Fast', '/Volumes/Fast 1', '/Volumes/Fast 12', '/Volumes/Faster', '/Volumes/Fast backup', '/Volumes/Big'];
  assert.deepEqual(numberedPlaces('/Volumes/Fast/CineHarbor', mounts), ['/Volumes/Fast 1/CineHarbor', '/Volumes/Fast 12/CineHarbor']);
  assert.deepEqual(numberedPlaces('/Volumes/Fast', mounts), ['/Volumes/Fast 1', '/Volumes/Fast 12']);
  assert.deepEqual(numberedPlaces('/Users/me/Movies', mounts), []);
});

// ---------- subtitles inside the video (the owner's test of 2 December 2026: 43 tracks inside, none beside) ----------

const SRT = (word: string) => Array.from({ length: 40 }, (_, i) => `${i + 1}\n00:00:${String(i).padStart(2, '0')},000 --> 00:00:${String(i).padStart(2, '0')},900\n${word} ${i} and some more words of the line\n`).join('\n');
type InsideCall = { file: string; langs: string[]; id: string };
const insideOk = (calls: InsideCall[]): OfflineDeps['inside'] => async (file, langs, id) => {
  calls.push({ file, langs: [...langs], id });
  return Object.fromEntries(langs.map((l) => [l, { ok: true, text: SRT(l === 'he' ? 'שלום' : 'hello'), track: l === 'he' ? 5 : 3, codec: 'subrip', kind: 'normal' }]));
};

test('a film with no subtitle file beside it gets its Hebrew and English tracks taken out of the video, beside the copy on the fast disk, and the phone is told of them', async () => {
  const calls: InsideCall[] = [];
  const { w, copies, rec } = world({ subs: () => [], inside: insideOk(calls) });
  const it = (await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }])).items[0];
  await copies.round();
  await copies.idle();
  const id = rec().copies[0].id;
  assert.deepEqual(calls, [{ file: META['10'].file, langs: ['he', 'en'], id }], 'one pass for both languages, from the library file');
  assert.equal(w.files.get(path.join(DIR, `${id}.he.srt`)), SRT('שלום'));
  assert.equal(w.files.get(path.join(DIR, `${id}.en.srt`)), SRT('hello'));
  assert.ok(![...w.files.keys()].some((f) => f.endsWith('.part')), 'written as a part, then named');
  const item = copies.list(PHONE).items[0];
  assert.equal(item.phase, 'prepared');
  assert.deepEqual(item.subtitles.map(({ lang, url }) => ({ lang, url })), [
    { lang: 'he', url: `/api/offline/${it.id}/sub/he.srt` },
    { lang: 'en', url: `/api/offline/${it.id}/sub/en.srt` },
  ]);
  assert.equal(copies.subOf(it.id, 'he'), path.join(DIR, `${id}.he.srt`), 'served from the fast disk');
  await copies.round();
  await copies.idle();
  assert.equal(calls.length, 1, 'done once');
  const { offlineSection } = await import('../src/offline/offline.ts');
  assert.match(offlineSection(rec()), /subtitles he,en \(from inside the film: he taken \(track 0:5, subrip\); en taken \(track 0:3, subrip\)\)/);
});

test('a Hebrew file beside the film is kept: only the English track is taken out of the video', async () => {
  const calls: InsideCall[] = [];
  const { copies } = world({ subs: () => [{ lang: 'he', name: 'x.he.srt' }], inside: insideOk(calls) });
  const it = (await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }])).items[0];
  await copies.round();
  await copies.idle();
  assert.deepEqual(calls.map((c) => c.langs), [['en']]);
  assert.equal(copies.subOf(it.id, 'he'), '/Volumes/Big/CineHarbor/Movies/The Paper Lighthouse (2020)/x.he.srt', 'the library\'s own file');
  assert.equal(copies.list(PHONE).items[0].subtitles.length, 2);
});

test('a copy prepared before this version with no subtitles gets them at the next round, once; the phone then sees them in its list', async () => {
  const calls: InsideCall[] = [];
  let inside: OfflineDeps['inside'] | undefined;
  const { copies, rec, mem } = world({ subs: () => [], inside: (f, l, i) => inside!(f, l, i) });
  inside = async () => ({});
  const it = (await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }])).items[0];
  // As the version before left it: prepared, no subtitles, no pass ever made.
  const r = rec();
  Object.assign(r.copies[0], { phase: 'prepared', progress: 1, preparedAt: 1, sizeBytes: 100, ssd: 'AAAA-1111', subs: [] });
  r.ssd = { uuid: 'AAAA-1111', root: ROOT };
  mem.set(OFFLINE_KEY, r);
  copies.report(PHONE, it.id, { onDevice: true });
  assert.deepEqual(copies.list(PHONE).items[0].subtitles, []);
  inside = insideOk(calls);
  await copies.round();
  await copies.idle();
  assert.equal(calls.length, 1);
  assert.equal(copies.list(PHONE).items[0].phase, 'on_device');
  assert.equal(copies.list(PHONE).items[0].subtitles.length, 2, 'the phone fetches the new files');
  await copies.round();
  await copies.idle();
  assert.equal(calls.length, 1, 'once');
});

test('while its subtitles are still to be taken out, a new copy is listed as preparing, so the phone takes the film and its subtitles together', async () => {
  let viewing = false;
  const calls: InsideCall[] = [];
  const { w, copies } = world({ subs: () => [], inside: insideOk(calls), held: () => (viewing ? 'viewing' : null) });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await copies.round();
  await copies.idle();
  assert.equal(calls.length, 1);
  // A second film: the viewing begins right after its conversion.
  calls.length = 0;
  await copies.ask(PHONE, [{ kind: 'episode', ratingKey: '21' }]);
  let n = 0;
  w.beforePiece = () => {
    if (++n === 5) viewing = true;
  };
  // The fifth piece is the last; the hold is read before each piece, so the conversion ends and the pass waits.
  await copies.round();
  await copies.idle();
  const ep = () => copies.list(PHONE).items.find((x) => x.kind === 'episode')!;
  assert.equal(calls.length, 0, 'nothing read from the library disk while somebody watches');
  assert.equal(ep().phase, 'preparing');
  assert.ok(ep().progress >= 0.99);
  viewing = false;
  await copies.round();
  await copies.idle();
  assert.equal(calls.length, 1);
  assert.equal(ep().phase, 'prepared');
  assert.equal(ep().subtitles.length, 2);
});

test('subtitles that cannot be taken out leave the copy usable without them, listed as ready after half an hour at most, and the report says why', async () => {
  let viewing = false;
  const { w, copies, rec } = world({ subs: () => [], inside: async () => ({}), held: () => (viewing ? 'viewing' : null) });
  let n = 0;
  w.beforePiece = () => {
    if (++n === 5) viewing = true;
  };
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await copies.round();
  await copies.idle();
  assert.equal(copies.list(PHONE).items[0].phase, 'preparing');
  w.now += 31 * 60_000;
  assert.equal(copies.list(PHONE).items[0].phase, 'prepared', 'a viewing that goes on never keeps the film from the phone');
  assert.ok(copies.fileOf(copies.list(PHONE).items[0].id), 'the film itself is served all along');
  // No text track: the pass ends, said in the report.
  const { offlineSection } = await import('../src/offline/offline.ts');
  assert.match(offlineSection(rec()), /subtitles none/);
  const c = world({
    subs: () => [],
    inside: async (_f, langs) => Object.fromEntries(langs.map((l) => [l, l === 'he' ? { ok: false, why: 'pictures_only' } : { ok: false, why: 'no_track' }])),
  });
  await c.copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await c.copies.round();
  await c.copies.idle();
  assert.equal(c.copies.list(PHONE).items[0].phase, 'prepared');
  assert.deepEqual(c.copies.list(PHONE).items[0].subtitles, []);
  assert.match(offlineSection(c.rec()), /subtitles none \(from inside the film: he pictures only; en no track\)/);
  await c.copies.round();
  await c.copies.idle();
  assert.equal(c.rec().copies[0].inside?.done, true, 'not tried again: the film has none');
});

test('a step the subtitle engine did not run is tried again later, a few times at most; a pass that never ends is given up at its limit', async () => {
  let tries = 0;
  const { w, copies, rec } = world({
    subs: () => [],
    inside: async (_f, langs) => (tries++, Object.fromEntries(langs.map((l) => [l, { ok: false, why: 'look_failed', detail: 'the look (ffprobe): the container did not run it', again: true }]))),
  });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await copies.round();
  await copies.idle();
  assert.equal(tries, 1);
  await copies.round();
  await copies.idle();
  assert.equal(tries, 1, 'not at once: half an hour later');
  for (let i = 0; i < 6; i++) {
    w.now += 31 * 60_000;
    await copies.round();
    await copies.idle();
  }
  assert.equal(tries, 4, 'four tries in all');
  assert.equal(rec().copies[0].inside?.done, true);
  assert.equal(copies.list(PHONE).items[0].phase, 'prepared');
});

test('the subtitles are written only on the fast disk known by its volume id: away, nothing is written and it is tried later; a write that fails is said', async () => {
  let away = false;
  const calls: InsideCall[] = [];
  const { w, copies, rec } = world({
    subs: () => [],
    inside: insideOk(calls),
    ssd: () => (away ? { here: false, uuid: 'AAAA-1111', root: ROOT } : { here: true, uuid: 'AAAA-1111', root: ROOT, freeBytes: 900e9 }),
  });
  let n = 0;
  w.beforePiece = () => {
    if (++n === 5) away = true;
  };
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await copies.round();
  await copies.idle();
  assert.equal(calls.length, 0, 'the disk away: not even taken out');
  assert.ok(!rec().copies[0].inside?.done);
  away = false;
  w.writeFails = true;
  await copies.round();
  await copies.idle();
  assert.equal(calls.length, 1);
  assert.deepEqual(copies.list(PHONE).items[0].subtitles, []);
  const { offlineSection } = await import('../src/offline/offline.ts');
  assert.match(offlineSection(rec()), /the fast disk could not be written/);
  w.writeFails = false;
  w.now += 31 * 60_000;
  await copies.round();
  await copies.idle();
  assert.equal(calls.length, 2, 'tried again');
  assert.equal(copies.list(PHONE).items[0].subtitles.length, 2);
});

test('a Hebrew file that appears beside the film after its copy reached the phone is listed with a new version (the film is not copied again); one that goes is not taken off the list', async () => {
  let side: { lang: 'he' | 'en'; name: string; size?: number; mtimeMs?: number }[] = [{ lang: 'en', name: 'x.en.srt', size: 5000, mtimeMs: 1 }];
  const { w, copies, rec } = world({ subs: () => side });
  const it = (await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }])).items[0];
  await copies.round();
  await copies.idle();
  copies.report(PHONE, it.id, { onDevice: true });
  const asked = w.asked.length;
  const v0 = copies.list(PHONE).items[0].subtitles;
  assert.deepEqual(v0.map((s) => s.lang), ['en']);
  // A translation writes the Hebrew file; the English one is downloaded again (another size).
  side = [{ lang: 'he', name: 'x.he.srt', size: 9000, mtimeMs: 2 }, { lang: 'en', name: 'x.en.srt', size: 5100, mtimeMs: 3 }];
  await copies.round();
  await copies.idle();
  assert.equal(copies.list(PHONE).items[0].subtitles.length, 1, 'looked at again only every half hour');
  w.now += 31 * 60_000;
  await copies.round();
  await copies.idle();
  const v1 = copies.list(PHONE).items[0].subtitles;
  assert.deepEqual(v1.map((s) => s.lang).sort(), ['en', 'he']);
  assert.notEqual(v1.find((s) => s.lang === 'en')!.version, v0[0].version, 'the English file changed: a new version');
  assert.equal(v1.find((s) => s.lang === 'he')!.at, w.now, 'since when, for the page');
  assert.equal(w.asked.length, asked, 'nothing asked of Plex: the film is not made again');
  assert.equal(copies.list(PHONE).items[0].phase, 'on_device');
  // The Hebrew file goes from the library: the phone keeps what it has (it stays listed, as it was).
  side = [];
  w.now += 31 * 60_000;
  await copies.round();
  await copies.idle();
  assert.deepEqual(copies.list(PHONE).items[0].subtitles, v1);
  assert.ok(rec().copies[0].subsLookedAt);
});

test('a file beside the film is preferred to the track taken out of the video once it appears', async () => {
  let side: { lang: 'he' | 'en'; name: string; size?: number }[] = [];
  const calls: InsideCall[] = [];
  const { w, copies } = world({ subs: () => side, inside: insideOk(calls) });
  const it = (await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }])).items[0];
  await copies.round();
  await copies.idle();
  assert.equal(copies.subOf(it.id, 'he')?.startsWith(DIR), true);
  side = [{ lang: 'he', name: 'x.he.srt', size: 7000 }];
  w.now += 31 * 60_000;
  await copies.round();
  await copies.idle();
  assert.equal(copies.subOf(it.id, 'he'), '/Volumes/Big/CineHarbor/Movies/The Paper Lighthouse (2020)/x.he.srt');
  assert.equal(calls.length, 1);
});

/** The engines' libraries: the film 555 is Radarr's 12, the show 7001 (TVDB) is Sonarr's 7. */
const LIB = { movies: [{ id: 12, tmdbId: 555 }, { id: 13, tmdbId: 556 }], shows: [{ id: 7, tvdbId: 7001, tmdbId: 9001 }, { id: 8, tvdbId: 7002 }] };

test("each item on the list leads to its own page: a film to the film's, an episode to its show at that season and episode", async () => {
  let reads = 0;
  const { copies } = world({ library: async () => (reads++, LIB) });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }, { kind: 'episode', ratingKey: '22' }]);
  await copies.round();
  await copies.idle();
  const byKey = Object.fromEntries(copies.list(PHONE).items.map((x) => [x.ratingKey, x.page]));
  assert.deepEqual(byKey, { '10': '/movies/12', '22': '/tv/7?season=1&episode=2' });
  await copies.round();
  await copies.idle();
  assert.equal(reads, 1, 'every page known: the libraries are not read again at the next round');
});

test('an engine that did not answer tells nothing: no page for its titles, the other engine\'s pages are given, and it is asked again at the next round', async () => {
  let shows: typeof LIB.shows | undefined;
  const { copies } = world({ library: async () => ({ movies: LIB.movies, ...(shows ? { shows } : {}) }) });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }, { kind: 'episode', ratingKey: '21' }]);
  await copies.round();
  await copies.idle();
  const pages = () => Object.fromEntries(copies.list(PHONE).items.map((x) => [x.ratingKey, x.page]));
  assert.deepEqual(pages(), { '10': '/movies/12', '21': undefined });
  shows = LIB.shows;
  await copies.round();
  await copies.idle();
  assert.deepEqual(pages(), { '10': '/movies/12', '21': '/tv/7?season=1&episode=1' });
});

test("a copy made before the show's ids were read gets them at a later round, and its page with them; a show is found by its TMDB id too", async () => {
  const { w, copies, rec } = world({ library: async () => LIB });
  w.show = undefined;
  await copies.ask(PHONE, [{ kind: 'episode', ratingKey: '21' }]);
  await copies.round();
  await copies.idle();
  assert.equal(copies.list(PHONE).items[0].page, undefined, "the show's ids not read: no page");
  assert.equal(copies.list(PHONE).items[0].phase, 'prepared', 'the copy is made all the same');
  w.show = { tmdbId: 9001 };
  await copies.round();
  await copies.idle();
  assert.deepEqual(rec().copies[0].meta?.show, { tmdbId: 9001 });
  assert.equal(copies.list(PHONE).items[0].page, '/tv/7?season=1&episode=1');
});

test('the libraries not readable at all: the copies are made all the same and nothing is said as missing', async () => {
  const { copies } = world({
    library: async () => {
      throw new Error('the engines did not answer');
    },
  });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await copies.round();
  await copies.idle();
  const it = copies.list(PHONE).items[0];
  assert.equal(it.phase, 'prepared');
  assert.equal(it.page, undefined);
});

test("Plex's ids of a title are read from its Guid list only when they are numbers (the show's TVDB and TMDB ids for an episode's page)", async () => {
  const { guidOf } = await import('../src/offline/wiring.ts');
  const g = [{ id: 'imdb://tt0133093' }, { id: 'tmdb://603' }, { id: 'tvdb://81189' }];
  assert.equal(guidOf(g, 'tmdb'), 603);
  assert.equal(guidOf(g, 'tvdb'), 81189);
  assert.equal(guidOf([{ id: 'tvdb://abc' }], 'tvdb'), undefined);
  assert.equal(guidOf(undefined, 'tmdb'), undefined);
});

test("a title whose details came with no ids (2 December: Plex's answer had none, so no page) is asked again, at most once an hour, and gets its page", async () => {
  const { w, copies, rec } = world({ library: async () => LIB });
  w.movieTmdb = undefined;
  w.show = {};
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }, { kind: 'episode', ratingKey: '21' }]);
  for (let i = 0; i < 3; i++) {
    await copies.round();
    await copies.idle();
  }
  assert.ok(copies.list(PHONE).items.every((x) => x.page === undefined), 'no ids: no page');
  w.movieTmdb = 555;
  w.show = { tvdbId: 7001 };
  w.now += 60_000;
  await copies.round();
  assert.ok(copies.list(PHONE).items.every((x) => x.page === undefined), 'asked again only after an hour');
  w.now += 3_600_000;
  await copies.round();
  await copies.idle();
  const pages = copies.list(PHONE).items.map((x) => x.page).sort();
  assert.deepEqual(pages, ['/movies/12', '/tv/7?season=1&episode=1']);
  assert.equal(rec().copies.find((c) => c.kind === 'movie')?.meta?.tmdbId, 555);
});

/** The real case of 2 December 2026: a film whose subtitles inside are pictures only, Hebrew and English alike. */
const picturesOnly: OfflineDeps['inside'] = async (_f, langs) => Object.fromEntries(langs.map((l) => [l, { ok: false, why: 'pictures_only' }]));
type ReadingAskCall = { page: string; file: string; title: string; since: number; lang?: 'he' | 'en' };
/** The reading of picture subtitles, faked: what it answers to an ask, and how the reading stands. */
function fakeReading(answer: () => import('../src/engines/subocr.ts').FlightAsk = () => ({ ok: true, askedAt: 777 })) {
  const f = {
    calls: [] as ReadingAskCall[],
    state: { phase: 'waiting', held: 'turn' } as import('../src/engines/subocr.ts').FlightReading | null,
    dep: null as unknown as NonNullable<OfflineDeps['reading']>,
  };
  f.dep = {
    ask: async (t) => {
      f.calls.push({ ...t });
      return { answer: answer(), of: { kind: 'movie', id: 12 } };
    },
    now: (of, askedAt) => (of.kind === 'movie' && of.id === 12 && askedAt === 777 ? structuredClone(f.state) : null),
  };
  return f;
}
const rounds = async (copies: OfflineCopies, n = 2) => {
  for (let i = 0; i < n; i++) {
    await copies.round();
    await copies.idle();
  }
};

test('a copy whose film has only picture subtitles inside asks the reading of its English pictures once; the page says what is being read, and the files it makes reach the phone by themselves', async () => {
  const rd = fakeReading();
  let side: { lang: 'he' | 'en'; name: string; size?: number; mtimeMs?: number }[] = [];
  const { w, copies, rec } = world({ subs: () => side, inside: picturesOnly, library: async () => LIB, reading: rd.dep });
  const it = (await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }])).items[0];
  await rounds(copies);
  copies.report(PHONE, it.id, { onDevice: true });
  assert.deepEqual(rd.calls.map(({ page, file }) => ({ page, file })), [{ page: '/movies/12', file: META['10'].file }], 'asked for the film the copy was made of');
  assert.equal(rd.calls[0].since, rec().copies[0].reading?.at, 'the intent saved before the ask (rule 1)');
  const item = () => copies.list(PHONE).items[0];
  assert.deepEqual(item().subsComing, [{ lang: 'he', state: 'reading' }, { lang: 'en', state: 'reading' }]);
  const { offlineSection } = await import('../src/offline/offline.ts');
  assert.match(offlineSection(rec()), /subtitles none \(from inside the film: he pictures only; en pictures only; en: being read from pictures \(waits: turn\); he: to be translated from the English read\)/);
  w.now += 31 * 60_000;
  await rounds(copies, 3);
  assert.equal(rd.calls.length, 1, 'never asked twice');
  // Read: the English file is beside the film, the Hebrew is being translated from it. Looked at once the reading ended.
  rd.state = { phase: 'read', handed: 'asked', translation: 'running' };
  side = [{ lang: 'en', name: 'x.en.srt', size: 30_000, mtimeMs: 5 }];
  w.now += 60_000;
  await rounds(copies, 1);
  assert.deepEqual(item().subtitles.map((s) => s.lang), ['en'], 'the English file reaches the phone (its list), without waiting half an hour');
  assert.deepEqual(item().subsComing, [{ lang: 'he', state: 'translating' }]);
  assert.match(offlineSection(rec()), /en: read from pictures; he: being translated from it/);
  rd.state = { phase: 'read', handed: 'asked', translation: 'done' };
  side = [...side, { lang: 'he', name: 'x.he.srt', size: 31_000, mtimeMs: 6 }];
  w.now += 60_000;
  await rounds(copies, 1);
  assert.deepEqual(item().subtitles.map((s) => s.lang).sort(), ['en', 'he']);
  assert.deepEqual(item().subsComing ?? [], []);
  assert.match(offlineSection(rec()), /he: translated from it/);
  assert.equal(item().phase, 'on_device', 'the film is not copied again');
  assert.equal(rd.calls.length, 1);
});

test('a copy made before this version whose report said "pictures only" asks the reading at its next round; one with an English text, only Hebrew pictures, no page or no phone asks nothing', async () => {
  const rd = fakeReading();
  const { copies, rec, mem } = world({ subs: () => [], inside: async () => ({}), library: async () => LIB, reading: rd.dep });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await rounds(copies);
  rd.calls.length = 0;
  // As the version before left it: the pass done, its words only.
  const r = rec();
  Object.assign(r.copies[0], { subs: [], inside: { tries: 1, at: 1, done: true, said: 'he pictures only; en pictures only' }, reading: undefined });
  mem.set(OFFLINE_KEY, r);
  await rounds(copies, 1);
  assert.equal(rd.calls.length, 1);
  const none = async (said: string, subs: { lang: 'he' | 'en'; name: string }[] = [], page: string | null = '/movies/12', phone = true) => {
    const f = fakeReading();
    const y = world({ subs: () => subs, inside: async () => ({}), reading: f.dep });
    const i = (await y.copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }])).items[0];
    await rounds(y.copies);
    const rr = y.rec();
    Object.assign(rr.copies[0], { inside: { tries: 1, at: 1, done: true, said }, page: page ?? undefined });
    y.mem.set(OFFLINE_KEY, rr);
    if (!phone) y.copies.remove(PHONE, i.id);
    await rounds(y.copies, 1);
    return f.calls.length;
  };
  assert.equal(await none('he pictures only; en taken (track 0:3, subrip)', [{ lang: 'en', name: 'x.en.srt' }, { lang: 'he', name: 'x.he.srt' }]), 0, 'English and Hebrew both there: nothing to read');
  assert.equal(await none('he pictures only; en pictures only', [], null), 0, 'the title not found in the engines yet: it waits');
  assert.equal(await none('he pictures only; en pictures only', [], '/movies/12', false), 0, 'no phone holds it');
});

test('a copy whose film has Hebrew subtitles only as pictures, and no English picture track, asks the reading of its Hebrew pictures; the page says the Hebrew is being read, and nothing is translated', async () => {
  const rd = fakeReading();
  // Hebrew pictures only; no English track at all.
  const hePictures: OfflineDeps['inside'] = async (_f, langs) => Object.fromEntries(langs.map((l) => [l, l === 'he' ? { ok: false, why: 'pictures_only' } : { ok: false, why: 'no_track' }]));
  let side: { lang: 'he' | 'en'; name: string; size?: number; mtimeMs?: number }[] = [];
  const { w, copies, rec } = world({ subs: () => side, inside: hePictures, library: async () => LIB, reading: rd.dep });
  const it = (await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }])).items[0];
  await rounds(copies);
  copies.report(PHONE, it.id, { onDevice: true });
  assert.deepEqual(rd.calls.map(({ page, lang }) => ({ page, lang })), [{ page: '/movies/12', lang: 'he' }], 'the Hebrew pictures are asked to be read');
  const item = () => copies.list(PHONE).items[0];
  assert.deepEqual(item().subsComing, [{ lang: 'he', state: 'reading', from: 'pictures' }], 'only the Hebrew is coming, read from the pictures');
  const { offlineSection } = await import('../src/offline/offline.ts');
  assert.match(offlineSection(rec()), /he: being read from pictures \(waits: turn\)/);
  assert.doesNotMatch(offlineSection(rec()), /translated/);
  // Read: the Hebrew file is beside the film (no translation), looked at at once.
  rd.state = { phase: 'read', handed: 'hebrew_read' };
  side = [{ lang: 'he', name: 'x.he.srt', size: 30_000, mtimeMs: 5 }];
  w.now += 60_000;
  await rounds(copies, 1);
  assert.deepEqual(item().subtitles.map((s) => s.lang), ['he'], 'the Hebrew file reaches the phone without waiting half an hour');
  assert.deepEqual(item().subsComing ?? [], []);
  assert.match(offlineSection(rec()), /he: read from pictures/);
  assert.equal(rec().copies[0].reading?.over, true, 'nothing more to follow');
  // Failed: said as the reading's failure, for Hebrew only.
  const f = fakeReading();
  const x = world({ subs: () => [], inside: hePictures, library: async () => LIB, reading: f.dep });
  await x.copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await rounds(x.copies);
  f.state = { phase: 'failed', reason: 'reader_broken' };
  x.w.now += 60_000;
  await rounds(x.copies, 1);
  assert.deepEqual(x.copies.list(PHONE).items[0].subsComing, [{ lang: 'he', state: 'failed', why: 'reader_broken', from: 'pictures' }]);
  assert.match(offlineSection(x.rec()), /he: reading failed \(reader_broken\)/);
  // A film with English pictures too keeps the English read-then-translate path (it gives better Hebrew).
  const both = fakeReading();
  const y = world({ subs: () => [], inside: picturesOnly, library: async () => LIB, reading: both.dep });
  await y.copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await rounds(y.copies);
  assert.deepEqual(both.calls.map((c) => c.lang), ['en']);
  // A copy of before whose words said only Hebrew was pictures, with an English text taken out: the Hebrew is read.
  const old = fakeReading();
  const z = world({ subs: () => [], inside: async () => ({}), library: async () => LIB, reading: old.dep });
  await z.copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await rounds(z.copies);
  old.calls.length = 0;
  const r = z.rec();
  Object.assign(r.copies[0], { subs: [{ lang: 'en', name: '1.en.srt', inside: true }], inside: { tries: 1, at: 1, done: true, said: 'he pictures only; en taken (track 0:3, subrip)' }, reading: undefined });
  z.mem.set(OFFLINE_KEY, r);
  await rounds(z.copies, 1);
  assert.deepEqual(old.calls.map((c) => c.lang), ['he']);
});

test('a reading that cannot be asked is said and never asked twice; a silent subtitle engine is asked again half an hour later, a few times at most', async () => {
  let answer: import('../src/engines/subocr.ts').FlightAsk = { ok: false, why: 'engine_silent', again: true };
  const rd = fakeReading(() => answer);
  const { w, copies, rec } = world({ subs: () => [], inside: picturesOnly, library: async () => LIB, reading: rd.dep });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await rounds(copies);
  assert.equal(rd.calls.length, 1);
  await rounds(copies);
  assert.equal(rd.calls.length, 1, 'not at once');
  const since = rd.calls[0].since;
  answer = { ok: false, why: 'other_file' };
  w.now += 31 * 60_000;
  await rounds(copies);
  assert.equal(rd.calls.length, 2);
  assert.equal(rd.calls[1].since, since, 'the same intent');
  for (let i = 0; i < 4; i++) {
    w.now += 31 * 60_000;
    await rounds(copies);
  }
  assert.equal(rd.calls.length, 2, 'a refusal is final');
  assert.deepEqual(copies.list(PHONE).items[0].subsComing, [{ lang: 'he', state: 'failed', why: 'other_file' }, { lang: 'en', state: 'failed', why: 'other_file' }]);
  const { offlineSection } = await import('../src/offline/offline.ts');
  assert.match(offlineSection(rec()), /en: not read \(other file\)/);
  // The engine silent every time: four asks at most.
  const silent = fakeReading(() => ({ ok: false, why: 'engine_silent', again: true }));
  const s = world({ subs: () => [], inside: picturesOnly, library: async () => LIB, reading: silent.dep });
  await s.copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  for (let i = 0; i < 8; i++) {
    s.w.now += 31 * 60_000;
    await rounds(s.copies);
  }
  assert.equal(silent.calls.length, 4);
});

test('a reading that failed, or a Hebrew translation that could not be made, is said on the page and in the report', async () => {
  const rd = fakeReading();
  const { w, copies, rec } = world({ subs: () => [], inside: picturesOnly, library: async () => LIB, reading: rd.dep });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await rounds(copies);
  rd.state = { phase: 'failed', reason: 'no_pictures' };
  w.now += 60_000;
  await rounds(copies, 1);
  assert.deepEqual(copies.list(PHONE).items[0].subsComing, [{ lang: 'he', state: 'failed', why: 'no_pictures' }, { lang: 'en', state: 'failed', why: 'no_pictures' }]);
  const { offlineSection } = await import('../src/offline/offline.ts');
  assert.match(offlineSection(rec()), /en: reading failed \(no_pictures\)/);
  const b = fakeReading();
  const x = world({ subs: () => [], inside: picturesOnly, library: async () => LIB, reading: b.dep });
  await x.copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await rounds(x.copies);
  b.state = { phase: 'read', handed: 'no_key' };
  x.w.now += 60_000;
  await rounds(x.copies, 1);
  assert.deepEqual(x.copies.list(PHONE).items[0].subsComing, [{ lang: 'he', state: 'failed', why: 'no_key' }]);
  assert.match(offlineSection(x.rec()), /he: not translated \(no translation key\)/);
});

test('a restart between the ask of a reading and its answer being saved asks again with the same intent, so the reading side gives the same reading', async () => {
  const rd = fakeReading();
  const { copies, rec, mem } = world({ subs: () => [], inside: picturesOnly, library: async () => LIB, reading: rd.dep });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await rounds(copies);
  // As a restart left it: the intent saved, no answer.
  const r = rec();
  r.copies[0].reading = { at: 4242, tries: 1 };
  mem.set(OFFLINE_KEY, r);
  rd.calls.length = 0;
  await rounds(copies, 1);
  assert.deepEqual(rd.calls.map((c) => c.since), [4242]);
  assert.equal(rec().copies[0].reading?.askedAt, 777);
});

test("the reading is asked of the title a copy's page names: a film by its own id, an episode by its show, season and episode; any other page names none", async () => {
  const { titleOfPage } = await import('../src/offline/wiring.ts');
  assert.deepEqual(titleOfPage('/movies/12'), { kind: 'movie', id: 12 });
  assert.deepEqual(titleOfPage('/tv/7?season=1&episode=2'), { kind: 'episode', show: 7, season: 1, episode: 2 });
  assert.equal(titleOfPage('/tv/7'), null);
  assert.equal(titleOfPage('/movies/12/x'), null);
});

test('State now counts the copies whose subtitles are being read from pictures, and marks one that has followed its reading for over two days', () => {
  const now = 10 * DAY;
  const copy = (id: string, at: number) => ({ id, ratingKey: id, kind: 'movie' as const, askedAt: 0, phase: 'prepared' as const, progress: 1, tries: 1, preparedAt: 1, ssd: 'SSD-1', reading: { at, tries: 1, of: { kind: 'movie' as const, id: 12 }, askedAt: at, now: { phase: 'working' as const } } });
  const rec: OfflineRecord = { ssd: { uuid: 'SSD-1', root: ROOT }, copies: [copy('c1', now - 3_600_000), copy('c2', now - 3 * DAY)], items: [] };
  const l = offlineLine(rec, null, now, () => true)!;
  assert.match(l.state, /2 reading picture subtitles/);
  assert.equal(l.broken.length, 1);
  assert.match(l.broken[0], /c2/);
});

test("a subtitle a phone took is listed as taken by that phone, at the version it took, so the page stops saying it is coming (2 December 2026)", async () => {
  let side: { lang: 'he' | 'en'; name: string; size?: number; mtimeMs?: number }[] = [{ lang: 'en', name: 'x.en.srt', size: 5000, mtimeMs: 1 }];
  const { w, copies } = world({ subs: () => side });
  const it = (await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }])).items[0];
  await copies.round();
  await copies.idle();
  copies.report(PHONE, it.id, { onDevice: true });
  side = [{ lang: 'he', name: 'x.he.srt', size: 9000, mtimeMs: 2 }, { lang: 'en', name: 'x.en.srt', size: 5000, mtimeMs: 1 }];
  w.now += 31 * 60_000;
  await copies.round();
  await copies.idle();
  const he = copies.list(PHONE).items[0].subtitles.find((s) => s.lang === 'he')!;
  assert.equal(copies.list(PHONE).items[0].subsGot?.he, undefined, 'not taken yet');
  copies.subTaken(PHONE, it.id, 'he');
  assert.equal(copies.list(PHONE).items[0].subsGot?.he, he.version);
  copies.subTaken('other-phone-0000', it.id, 'en');
  assert.equal(copies.list(PHONE).items[0].subsGot?.en, undefined, "another device's request is not this phone's");
});

test("subtitles a phone fetched before Core kept what it took are read from its own copy log, so the page stops saying they are coming (2 December 2026)", async () => {
  let side: { lang: 'he' | 'en'; name: string; size?: number; mtimeMs?: number }[] = [];
  const { w, copies } = world({ subs: () => side });
  const it = (await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }])).items[0];
  await copies.round();
  await copies.idle();
  copies.report(PHONE, it.id, { onDevice: true });
  side = [{ lang: 'he', name: 'x.he.srt', size: 9000, mtimeMs: 2 }, { lang: 'en', name: 'x.en.srt', size: 5000, mtimeMs: 2 }];
  w.now += 31 * 60_000;
  await copies.round();
  await copies.idle();
  const listed = copies.list(PHONE).items[0];
  assert.equal(listed.subsGot, undefined, 'nothing taken yet');
  const step = { step: 'subtitles', ok: true, status: 200, item: it.id };
  // A run before the subtitles were listed tells nothing; one after them took them.
  copies.phoneLog(PHONE, [{ at: w.now - 60 * 60_000, ms: 50, trigger: 'small_files', net: 'wifi', via: 'home', end: 'copied', copied: 0, steps: [step] }]);
  assert.equal(copies.list(PHONE).items[0].subsGot, undefined);
  copies.phoneLog(PHONE, [{ at: w.now + 60_000, ms: 50, trigger: 'small_files', net: 'wifi', via: 'home', end: 'copied', copied: 0, steps: [step, { ...step, step: 'subtitles_mobile' }] }]);
  const got = copies.list(PHONE).items[0].subsGot;
  assert.deepEqual(Object.keys(got ?? {}).sort(), ['en', 'he']);
  assert.equal(got?.he, listed.subtitles.find((s) => s.lang === 'he')!.version);
  // Another item's step, or a failed one, is not this item's.
  copies.phoneLog(PHONE, [{ at: w.now + 60_000, ms: 50, trigger: 'small_files', net: 'wifi', via: 'home', end: 'copied', copied: 0, steps: [{ ...step, item: 'not-this-one-000' }, { ...step, ok: false }] }]);
  assert.equal(copies.list(PHONE).items[0].subsGot, undefined);
});


// 4 December 2026, the owner's Mac: an update restarted Core a few seconds after the copy began. The copy began again a
// minute later while Plex still kept the cut conversion (for about three minutes), Plex refused the new one ("session
// lacking decision"), and the next round asked again: three tries in two minutes, the restart counted as one of them,
// and the copy was said as failed.
test('a preparation cut by a restart uses no try, and Plex refusing is asked again minutes later, not at each round', async () => {
  const { w, d, copies, rec, mem } = world({});
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  const r = rec();
  r.copies[0].phase = 'preparing';
  r.copies[0].startedAt = w.now;
  r.copies[0].tries = 1;
  mem.set(OFFLINE_KEY, r);
  w.refuse = true;
  const again = new OfflineCopies(d);
  const starts = () => w.asked.filter((p) => p.includes('start.m3u8')).length;
  await again.round();
  await again.idle();
  assert.equal(starts(), 0, 'not asked at once after the restart: the cut conversion is still in Plex');
  // A round each minute for three minutes: at most one ask of Plex.
  for (let i = 0; i < 3; i++) {
    w.now += 60_000;
    await again.round();
    await again.idle();
  }
  w.now += 3 * 60_000;
  await again.round();
  await again.idle();
  assert.equal(starts(), 1, 'asked once the cut conversion is gone from Plex');
  assert.equal(rec().copies[0].tries, 1, 'the restart used no try');
  assert.equal(again.list(PHONE).items[0].phase !== 'failed', true);
  // Refused again: the next ask waits minutes, not one round.
  w.now += 60_000;
  await again.round();
  await again.idle();
  assert.equal(starts(), 1);
  // Plex takes it again later: the copy is made.
  w.refuse = false;
  w.now += 15 * 60_000;
  await again.round();
  await again.idle();
  assert.equal(rec().copies[0].phase, 'prepared');
});

// 11.28 F19: Plex's own choice of subtitle for a title (5 Dec 2026: a film's flight copy failed twice; Plex burned the
// subtitle the owner had chosen while watching into the conversion despite `subtitles=none`, and that subtitle's file
// was gone, so the conversion failed).
const FOLDER_10 = path.dirname(META['10'].file);
const prepareOnce = async (copies: OfflineCopies) => {
  await copies.round();
  await copies.idle();
};

test("a flight copy never carries the subtitle the owner chose in Plex: it is set to none for the conversion, and his choice is put back after it", async () => {
  const { w, copies, rec } = world({ plexSubs: true });
  w.sel.selected = 61;
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await prepareOnce(copies);
  assert.equal(rec().copies[0].phase, 'prepared');
  assert.deepEqual(w.burned, [null], 'Plex converted with no subtitle');
  assert.deepEqual(w.puts, ['900:0', '900:61'], 'none for the conversion, then the owner\'s choice back');
  assert.equal(w.sel.selected, 61);
  assert.deepEqual(rec().subSel ?? [], [], 'nothing left to put back');
  assert.match(offlineSection(rec()), /Plex's selected subtitle was left out of the copy/);
  assert.ok(w.logs.some((l) => /left out of the copy/.test(l)));
  // A title with no subtitle chosen: Plex's choice is not touched at all.
  const two = world({ plexSubs: true });
  await two.copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await prepareOnce(two.copies);
  assert.equal(two.rec().copies[0].phase, 'prepared');
  assert.deepEqual(two.w.puts, []);
  assert.doesNotMatch(offlineSection(two.rec()), /left out/);
});

test("Plex's choice of subtitle is saved before it is changed: a restart before it was put back puts it back, never over a choice made since, never while that title is watched", async () => {
  const { w, d, copies, rec, mem } = world({ plexSubs: true });
  w.sel.selected = 61;
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  // Core stopped in the middle of the conversion: the store says preparing, Plex's choice is none, and the intent
  // saved before it was changed is all that says what it was.
  const r = rec();
  r.copies[0].phase = 'preparing';
  r.copies[0].startedAt = w.now;
  r.copies[0].tries = 1;
  r.subSel = [{ ratingKey: '10', part: 900, was: 61, at: w.now, copyId: r.copies[0].id }];
  mem.set(OFFLINE_KEY, r);
  // As after a restart: a new machine on the same store, with the copy still waiting. Somebody watches that title: not touched.
  w.sel.selected = null;
  w.sel.watching = true;
  const again = new OfflineCopies(d);
  w.now += 6 * 60_000;
  await again.round();
  await again.idle();
  assert.equal(w.sel.selected, null, 'never changed while that title is watched');
  assert.equal((rec().subSel ?? []).length, 1);
  // Plex silent about who watches: not known, not touched (rule 6).
  w.sel.watching = null;
  await again.round();
  assert.equal((rec().subSel ?? []).length, 1);
  // Nobody watches: put back.
  w.sel.watching = false;
  w.now += 60_000;
  await again.round();
  await again.idle();
  assert.equal(w.sel.selected, 61);
  assert.equal((rec().subSel ?? []).length, 0);
  assert.equal(w.puts.filter((x) => x === '900:61').length, 1);
  // A choice the owner made since is his: kept as it is.
  const two = world({ plexSubs: true });
  two.mem.set(OFFLINE_KEY, { copies: [], items: [], subSel: [{ ratingKey: '10', part: 900, was: 61, at: two.w.now, copyId: 'aaaaaaaaaaaaaaaa' }] });
  two.w.sel.selected = 60;
  await two.copies.round();
  assert.equal(two.w.sel.selected, 60);
  assert.deepEqual(two.w.puts, []);
  assert.equal((two.rec().subSel ?? []).length, 0);
  assert.ok(two.w.logs.some((l) => /chose another/.test(l)));
  // Plex not taking the put back: kept and asked again at the next round.
  const three = world({ plexSubs: true });
  three.mem.set(OFFLINE_KEY, { copies: [], items: [], subSel: [{ ratingKey: '10', part: 900, was: 61, at: three.w.now, copyId: 'aaaaaaaaaaaaaaaa' }] });
  three.w.sel.putFails = true;
  await three.copies.round();
  assert.equal((three.rec().subSel ?? []).length, 1);
  three.w.sel.putFails = false;
  await three.copies.round();
  assert.equal(three.w.sel.selected, 61);
  assert.equal((three.rec().subSel ?? []).length, 0);
});

test("a copy is not begun while Plex cannot say which subtitle it would use, or cannot set it to none: it would be burned in", async () => {
  const { w, copies, rec } = world({ plexSubs: true });
  w.sel.selected = 61;
  w.sel.down = true;
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await prepareOnce(copies);
  assert.equal(w.asked.filter((p) => p.includes('start.m3u8')).length, 0);
  assert.equal(rec().copies[0].phase, 'waiting');
  w.sel.down = false;
  w.sel.putFails = true;
  w.now += 6 * 60_000;
  await prepareOnce(copies);
  assert.equal(w.asked.filter((p) => p.includes('start.m3u8')).length, 0);
  w.sel.putFails = false;
  w.now += 11 * 60_000;
  await prepareOnce(copies);
  assert.equal(rec().copies[0].phase, 'prepared');
  assert.deepEqual(w.burned, [null]);
  assert.equal(w.sel.selected, 61);
});

test("Plex knew a subtitle file that is gone: the title is read again (a folder scan keeps the dead stream), the copy is made without it, and the same language is chosen after, never the dead stream", async () => {
  const { w, copies, rec } = world({ plexSubs: true });
  // 5 and 6 Dec 2026: the chosen Hebrew file was renamed since Plex's last read of the title. A scan of its folder
  // left the dead stream listed; Plex reading the item again drops it and lists the renamed file (68).
  w.sel.selected = 67;
  w.sel.gone.add(67);
  w.renamed.set(67, 68);
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await prepareOnce(copies);
  assert.equal(rec().copies[0].phase, 'prepared', 'not spent on a subtitle file that is gone');
  assert.deepEqual(w.burned, [null]);
  assert.deepEqual(w.refreshes, ['10'], 'Plex asked to read the title again, once');
  assert.ok(!w.puts.includes('900:67'), 'the dead stream is never put back as the owner\'s choice');
  assert.equal(w.sel.selected, 68, 'the Hebrew file it became is chosen instead');
  assert.deepEqual(rec().subSel ?? [], []);
  assert.match(offlineSection(rec()), /Plex knew a subtitle file that is gone: Plex was asked to read the title again/);
  // Nothing of that language left after Plex's new read: nothing is chosen (never the dead one).
  const two = world({ plexSubs: true });
  two.w.sel.selected = 67;
  two.w.sel.gone.add(67);
  two.w.sel.streams = [60, 67];
  await two.copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await prepareOnce(two.copies);
  assert.equal(two.rec().copies[0].phase, 'prepared');
  assert.equal(two.w.sel.selected, null);
  assert.ok(!two.w.puts.includes('900:67'));
  assert.deepEqual(two.rec().subSel ?? [], []);
});

test("a choice to put back whose file is gone since is never put back: the title is read again and the same language chosen, or kept for later while Plex still lists it", async () => {
  const { w, copies, rec, mem } = world({ plexSubs: true });
  // Saved by a copy earlier (its file was there then); renamed by the subtitle engine since.
  mem.set(OFFLINE_KEY, { copies: [], items: [], subSel: [{ ratingKey: '10', part: 900, was: 67, at: w.now, copyId: 'aaaaaaaaaaaaaaaa', lang: 'he', code: 'he', forced: false, hi: false }] });
  w.sel.gone.add(67);
  w.renamed.set(67, 68);
  await copies.round();
  assert.ok(!w.puts.includes('900:67'));
  assert.equal(w.sel.selected, 68);
  assert.deepEqual(rec().subSel ?? [], []);
});

test("Plex refusing a conversion while it lists a subtitle file that is gone: the title is read again once and the copy tried again after the wait, the try given back", async () => {
  const { w, copies, rec } = world({ plexSubs: true });
  w.sel.gone.add(67);
  w.failVariant = true;
  w.onRefresh = () => (w.failVariant = w.sel.streams.includes(67));
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await prepareOnce(copies);
  const c = rec().copies[0];
  assert.equal(c.phase, 'waiting');
  assert.equal(c.tries, 0, 'the try is given back');
  assert.deepEqual(w.refreshes, ['10']);
  assert.deepEqual(w.scans, [], 'no folder scan: it does not drop the dead stream');
  assert.ok((c.notBefore ?? 0) > w.now, 'tried again after the wait (F18), not at once');
  await prepareOnce(copies);
  assert.equal(w.asked.filter((p) => p.includes('start.m3u8')).length, 1);
  w.now += 6 * 60_000;
  await prepareOnce(copies);
  assert.equal(rec().copies[0].phase, 'prepared');
  // Read again once: a second refusal with a gone file spends its tries as before.
  const two = world({ plexSubs: true });
  two.w.sel.gone.add(67);
  two.w.failVariant = true;
  two.w.onRefresh = () => {
    // A Plex that keeps the dead stream whatever it is asked.
    two.w.sel.streams = [60, 61, 67];
    two.w.failVariant = true;
  };
  await two.copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  for (let i = 0; i < 4; i++) {
    await prepareOnce(two.copies);
    two.w.now += 11 * 60_000;
  }
  assert.equal(two.w.refreshes.length, 1);
  assert.equal(two.rec().copies[0].phase, 'failed');
  assert.equal(two.rec().copies[0].why, 'plex_refused');
});

test("State now says a choice of Plex's subtitle still to be put back, and marks one owed for over a day", () => {
  const now = 2_000_000_000;
  const rec = { copies: [], items: [{ id: 'i', deviceId: PHONE, copyId: 'aaaaaaaaaaaaaaaa', askedAt: now }], subSel: [{ ratingKey: '10', part: 900, was: 61, at: now - 2 * DAY, copyId: 'aaaaaaaaaaaaaaaa' }] } as unknown as OfflineRecord;
  const line = offlineLine(rec, null, now, () => true)!;
  assert.match(line.state, /1 subtitle choice of Plex to put back/);
  assert.equal(line.broken.length, 1);
  assert.match(line.broken[0], /not put back/);
});

test("Plex's subtitle choice of a part is read as Plex's apps read it: the one selected, and which are files beside the video", async () => {
  const { partSubs } = await import('../src/offline/wiring.ts');
  const got = partSubs({
    id: 15639,
    Stream: [
      { id: 60272, streamType: 1 },
      { id: 60273, streamType: 2, selected: true },
      { id: 60275, streamType: 3 },
      { id: 67641, streamType: 3, selected: true, key: '/library/streams/67641', languageCode: 'heb' },
      { id: 67642, streamType: 3, key: '/library/streams/67642', languageCode: 'eng', hearingImpaired: true },
    ],
  });
  const { subs, ...rest } = got!;
  assert.deepEqual(rest, { part: 15639, selected: 67641, streams: [60275, 67641, 67642], sidecars: [67641, 67642] });
  // What each one is, kept with a choice set aside, so the same language can be chosen once its file is gone (F20).
  assert.deepEqual(subs!.map((x) => [x.id, x.lang, x.hi, x.sidecar]), [[60275, 'unknown', false, false], [67641, 'he', false, true], [67642, 'en', true, true]]);
  assert.equal(partSubs({ id: 1, Stream: [{ id: 2, streamType: 3 }] })!.selected, null);
  assert.equal(partSubs(undefined), null);
});

// 6 December 2026: two episodes' readings ended "self_check" because the time check itself was wrong (fixed in the
// reading). A copy whose reading ended that way is asked once more by itself; a second such end is final.
test('a reading that ended on the time self-check is asked again once by itself, never twice', async () => {
  const rd = fakeReading();
  const { w, copies } = world({ subs: () => [], inside: picturesOnly, library: async () => LIB, reading: rd.dep });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await rounds(copies);
  assert.equal(rd.calls.length, 1);
  rd.state = { phase: 'failed', reason: 'self_check' };
  w.now += 60_000;
  await rounds(copies, 2);
  w.now += 60_000;
  await rounds(copies, 2);
  assert.equal(rd.calls.length, 2, 'asked once more');
  rd.state = { phase: 'failed', reason: 'self_check' };
  w.now += 60_000;
  await rounds(copies, 3);
  w.now += 60 * 60_000;
  await rounds(copies, 3);
  assert.equal(rd.calls.length, 2, 'not a third time');
  // Another reason is final as before.
  const b = fakeReading();
  const x = world({ subs: () => [], inside: picturesOnly, library: async () => LIB, reading: b.dep });
  await x.copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await rounds(x.copies);
  b.state = { phase: 'failed', reason: 'no_pictures' };
  x.w.now += 60_000;
  await rounds(x.copies, 3);
  x.w.now += 60 * 60_000;
  await rounds(x.copies, 3);
  assert.equal(b.calls.length, 1);
});

test('a reading that had already ended on the time self-check before this version is asked again once too', async () => {
  const rd = fakeReading();
  const { w, copies, mem } = world({ subs: () => [], inside: picturesOnly, library: async () => LIB, reading: rd.dep });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  await rounds(copies);
  const r = mem.get(OFFLINE_KEY) as OfflineRecord;
  r.copies[0].reading = { ...r.copies[0].reading!, over: true, now: { phase: 'failed', reason: 'self_check' } };
  mem.set(OFFLINE_KEY, r);
  rd.state = { phase: 'failed', reason: 'self_check' };
  w.now += 60_000;
  await rounds(copies, 2);
  w.now += 60_000;
  await rounds(copies, 2);
  assert.equal(rd.calls.length, 2);
});

test('a subtitle file re-timed through CineHarbor is a new version for the phones at the next round, not at the half-hour look; only the copies of that folder are looked at', async () => {
  const FILM = path.dirname(META['10'].file);
  let files = [{ lang: 'he' as const, name: 'The Paper Lighthouse (2020).he.srt', size: 900, mtimeMs: 5_000 }];
  let looks = 0;
  const { copies, rec, w } = world({ subs: () => (looks++, files) });
  const [film] = (await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }, { kind: 'episode', ratingKey: '21' }])).items;
  for (let i = 0; i < 3; i++) (await copies.round(), await copies.idle());
  assert.deepEqual(rec().copies.map((c) => c.phase), ['prepared', 'prepared']);
  copies.report(PHONE, film.id, { onDevice: true });
  const v0 = copies.list(PHONE).items.find((x) => x.id === film.id)!.subtitles[0].version;
  // The re-time: every line moved, the size the same, written a minute later.
  files = [{ ...files[0], mtimeMs: 65_000 }];
  w.now += 60_000;
  await copies.round();
  assert.equal(copies.list(PHONE).items.find((x) => x.id === film.id)!.subtitles[0].version, v0, 'not looked at by itself within the half hour');
  const before = looks;
  assert.equal(copies.subsChangedIn(path.join('/Volumes/Big/CineHarbor/Movies', 'Another Film (2001)')), 0, 'a folder no copy is of');
  assert.equal(copies.subsChangedIn(FILM), 1);
  await copies.round();
  await copies.idle();
  await copies.round();
  assert.equal(looks, before + 1, 'one look, of the film’s folder only (the episode’s is not read)');
  const now = copies.list(PHONE).items.find((x) => x.id === film.id)!;
  assert.notEqual(now.subtitles[0].version, v0, 'the phone is told of the new file');
  assert.equal(now.phase, 'on_device', 'the film itself is not copied again');
  assert.equal(rec().copies.find((c) => c.ratingKey === '10')!.subsLookAsked, undefined, 'the ask is done');
});

test('a subtitle change told while a look of that folder is reading is not lost: the folder is read once more', async () => {
  const FILM = path.dirname(META['10'].file);
  let files = [{ lang: 'he' as const, name: 'The Paper Lighthouse (2020).he.srt', size: 900, mtimeMs: 5_000 }];
  let during: null | (() => void) = null;
  const { copies, rec, w } = world({
    subs: () => {
      const was = files;
      during?.();
      return was;
    },
  });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  for (let i = 0; i < 2; i++) (await copies.round(), await copies.idle());
  const v0 = rec().copies[0].subs![0].v;
  w.now += 31 * 60_000;
  // The half-hour look reads the folder (the old file), and the re-time ends right then.
  during = () => {
    during = null;
    files = [{ ...files[0], mtimeMs: 99_000 }];
    w.now += 1;
    copies.subsChangedIn(FILM);
  };
  await copies.round();
  await copies.idle();
  assert.equal(rec().copies[0].subs![0].v, v0, 'that look saw the old file');
  assert.ok(rec().copies[0].subsLookAsked, 'the ask stays');
  await copies.round();
  await copies.idle();
  assert.notEqual(rec().copies[0].subs![0].v, v0);
});

test('a subtitle change told before a restart of CineHarbor is still looked at after it', async () => {
  const FILM = path.dirname(META['10'].file);
  let files = [{ lang: 'he' as const, name: 'The Paper Lighthouse (2020).he.srt', size: 900, mtimeMs: 5_000 }];
  const { copies, rec, d } = world({ subs: () => files });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  for (let i = 0; i < 2; i++) (await copies.round(), await copies.idle());
  const v0 = rec().copies[0].subs![0].v;
  files = [{ ...files[0], mtimeMs: 99_000 }];
  copies.subsChangedIn(FILM);
  await copies.idle();
  const next = new OfflineCopies(d);
  await next.round();
  await next.idle();
  await next.round();
  await next.idle();
  assert.notEqual(rec().copies[0].subs![0].v, v0);
});

test('a look owed after a subtitle change ends with one look, also when the folder cannot be read (the half-hour look is the next try), and is not owed for a copy no phone holds', async () => {
  const FILM = path.dirname(META['10'].file);
  let down = false;
  let looks = 0;
  const { copies, rec, w } = world({
    subs: () => {
      looks++;
      if (down) throw new Error('the library disk is not connected');
      return [{ lang: 'he' as const, name: 'x.he.srt', size: 900, mtimeMs: 5_000 }];
    },
  });
  const it = (await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }])).items[0];
  for (let i = 0; i < 2; i++) (await copies.round(), await copies.idle());
  down = true;
  assert.equal(copies.subsChangedIn(FILM), 1);
  await copies.idle();
  for (let i = 0; i < 3; i++) (await copies.round(), await copies.idle());
  const after = looks;
  assert.equal(rec().copies[0].subsLookAsked, undefined);
  w.now += 60_000;
  await copies.round();
  assert.equal(looks, after, 'not read again every minute');
  // The phone deleted it: nothing is owed for a copy no phone holds.
  copies.remove(PHONE, it.id);
  assert.equal(copies.subsChangedIn(FILM), 0);
});

test('a subtitle change in a folder as the engines name it reaches the copy whose film is in that folder on the Mac: told before the folder’s scan and after it, also when the scan fails, and never without a library folder', async () => {
  const { scanAndTellCopies } = await import('../src/offline/subschanged.ts');
  const { toHostPath } = await import('../src/notify/imports.ts');
  let files = [{ lang: 'he' as const, name: 'The Paper Lighthouse (2020).he.srt', size: 900, mtimeMs: 5_000 }];
  const { copies, rec, w } = world({ subs: () => files });
  await copies.ask(PHONE, [{ kind: 'movie', ratingKey: '10' }]);
  for (let i = 0; i < 2; i++) (await copies.round(), await copies.idle());
  const v0 = rec().copies[0].subs![0].v;
  const told: string[] = [];
  let root: string | null = '/Volumes/Big/CineHarbor';
  let made: typeof copies | null = null;
  let scanFails = false;
  const scanFolder = scanAndTellCopies({
    scan: async (kind, folder, writerDone) => {
      told.push(`scan ${kind} ${folder} ${writerDone}`);
      // The tidy writes the Hebrew file again while it scans.
      files = [{ ...files[0], mtimeMs: files[0].mtimeMs + 1_000 }];
      if (scanFails) throw new Error('Plex did not answer');
    },
    libraryRoot: () => root,
    toHost: toHostPath,
    copies: () => made && { subsChangedIn: (folder) => (told.push(`copies ${folder}`), made!.subsChangedIn(folder)) },
    log: (m) => w.logs.push(m),
  });
  const ENGINE = '/data/Movies/The Paper Lighthouse (2020)';
  const MAC = '/Volumes/Big/CineHarbor/Movies/The Paper Lighthouse (2020)';
  // Before the copies are made, and with no library folder: the scan alone.
  await scanFolder('movie', ENGINE);
  made = copies;
  root = null;
  await scanFolder('movie', ENGINE);
  assert.deepEqual(told, [`scan movie ${ENGINE} false`, `scan movie ${ENGINE} false`]);
  assert.equal(rec().copies[0].subsLookAsked, undefined);
  root = '/Volumes/Big/CineHarbor';
  told.length = 0;
  await scanFolder('movie', ENGINE, true);
  assert.deepEqual(told, [`copies ${MAC}`, `scan movie ${ENGINE} true`, `copies ${MAC}`]);
  await copies.idle();
  await copies.round();
  await copies.idle();
  const v1 = rec().copies[0].subs![0].v;
  assert.notEqual(v1, v0, 'the copy lists the file as it is after the tidy');
  assert.equal(rec().copies[0].subs![0].m, files[0].mtimeMs);
  // A scan that fails still tells the copies after it (the file was changed all the same).
  scanFails = true;
  told.length = 0;
  await assert.rejects(scanFolder('movie', ENGINE));
  assert.deepEqual(told.filter((x) => x.startsWith('copies')).length, 2);
});
