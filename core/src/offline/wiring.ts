/**
 * The Mac's side of the offline copies (offline/offline.ts): Plex, the library and fast disks, the store. Kept apart
 * from server.ts so that the machine itself stays plain and tested with fakes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { StateStore } from '../discovery/candidates.ts';
import type { SettingsStore } from '../settings.ts';
import type { SecretsStore } from '../secrets.ts';
import type { StackManager } from '../stack/manager.ts';
import { HttpError } from '../engines/http.ts';
import { PLEX_LOCAL, PlexClient, plexItemKey, plexShowKey } from '../plex/plex.ts';
import { itemSubs } from '../plex/stalesubs.ts';
import { diskInfo, listDisks, makeDirOnDiskAsync, sameVolumeId, volumeMounted, withLimit } from '../system/disks.ts';
import { SMALL_BELOW } from '../system/placement.ts';
import { nobodyWatching } from '../system/viewing.ts';
import { plexHeldBy } from '../system/plexkeeper.ts';
import { askOptimize, chooseSsd, OfflineCopies, PLEX_ASKS_KEY, type Held, type Meta, type PartSubs, type PlexAsk, type SsdLook } from './offline.ts';
import type { Choice } from '../routes/offline.ts';
import type { SideSub } from './offline.ts';
import { INSIDE_WORK, enginePathOf, phoneText, takeInside } from './offsubs.ts';
import { readMarksMode } from '../engines/submarks.ts';
import { phonePick, subLang } from '../engines/subbeside.ts';

/** Why the Mac's heavy work may not run now, from the store only (the measure's own rule, offline/probe.ts). */
export function heldNow(state: Pick<StateStore, 'get'>, plexLinked: boolean): Held | null {
  if (!plexLinked) return 'plex';
  const quiet = state.get<{ phase?: string }>('quiet.all')?.phase;
  if (quiet && quiet !== 'idle') return 'stop_everything';
  const mig = state.get<{ phase?: string; engineHold?: boolean; plexStopped?: boolean }>('migrate');
  if (mig?.engineHold || mig?.plexStopped || ['copying', 'switching'].includes(mig?.phase ?? '')) return 'library_move';
  // Plex quit on purpose by any other mode (a disk taken away, the move to a new Mac, …): the keeper's own list.
  if (plexHeldBy((k) => state.get(k))) return 'plex';
  if (!nobodyWatching(state)) return 'viewing';
  return null;
}

/**
 * Where a library folder `root` would be on its disk mounted as "<name> 1" (or 2, …): the Mac's name for a disk that
 * came back while its place was taken. Only places of that form, from the mounted disks; the volume id says which.
 */
export function numberedPlaces(root: string, mountPoints: string[]): string[] {
  const m = /^(\/Volumes\/[^/]+)(\/.*)?$/.exec(root);
  if (!m) return [];
  const [, home, rest = ''] = m;
  return mountPoints.filter((p) => p.startsWith(`${home} `) && /^ \d{1,2}$/.test(p.slice(home.length))).map((p) => `${p}${rest}`);
}

// Hebrew or English by a subtitle file's name: the one rule, shared with the timing of files the engine does not list.
export { subLang };

/** A Plex stream as `/library/metadata/<key>` lists it with a part (only what F19 reads). */
type PlexStream = { id?: unknown; streamType?: unknown; selected?: unknown; key?: unknown; forced?: unknown; hearingImpaired?: unknown; title?: unknown; languageCode?: unknown; languageTag?: unknown; language?: unknown };

/**
 * The subtitles of a part as Plex shows them to the account that asked (docs 11.28 F19): the one it uses (`selected`,
 * as Plex's apps read it), every subtitle stream, and those that are files beside the video (Plex lists them with a
 * `key` of `/library/streams/<id>`, where its converter fetches them: 5 Dec 2026, 404 for a file that was gone).
 */
export function partSubs(part: { id?: unknown; Stream?: PlexStream[] } | undefined): PartSubs | null {
  if (!part || typeof part.id !== 'number') return null;
  const subs = (Array.isArray(part.Stream) ? part.Stream : []).filter((x) => x && Number(x.streamType) === 3 && typeof x.id === 'number');
  const chosen = subs.find((x) => x.selected === true || x.selected === 1 || x.selected === '1');
  return {
    part: part.id,
    selected: chosen ? (chosen.id as number) : null,
    streams: subs.map((x) => x.id as number),
    sidecars: subs.filter((x) => typeof x.key === 'string' && x.key.startsWith('/library/streams/')).map((x) => x.id as number),
    // Each one's language and flags, read as plex/stalesubs.ts reads them (F20).
    subs: itemSubs(part)?.subs ?? [],
  };
}

/** How long a library list read for the copies' pages is used. */
const LISTS_KEPT_MS = 10 * 60_000;

/** A numeric id of Plex's Guid list (`tmdb://603`, `tvdb://81189`); undefined when it has none. */
export function guidOf(guids: { id: string }[] | undefined, kind: 'tmdb' | 'tvdb'): number | undefined {
  const v = guids?.find((g) => typeof g?.id === 'string' && g.id.startsWith(`${kind}://`))?.id.slice(kind.length + 3);
  return v && /^\d+$/.test(v) ? Number(v) : undefined;
}

/**
 * The title a copy's page names, as the subtitle engine knows it (F16): a film by Radarr's id (`/movies/12`), an
 * episode by its show, season and episode (`/tv/7?season=1&episode=2`, Sonarr's episode id is looked up). Null: none.
 */
export function titleOfPage(page: string): { kind: 'movie'; id: number } | { kind: 'episode'; show: number; season: number; episode: number } | null {
  const m = /^\/movies\/(\d+)$/.exec(page);
  if (m) return { kind: 'movie', id: Number(m[1]) };
  const t = /^\/tv\/(\d+)\?season=(\d+)&episode=(\d+)$/.exec(page);
  return t ? { kind: 'episode', show: Number(t[1]), season: Number(t[2]), episode: Number(t[3]) } : null;
}

export function offlineCopies(o: {
  state: StateStore;
  settings: SettingsStore;
  secrets: SecretsStore;
  stack: StackManager;
  version: string;
  log: (m: string) => void;
  /** The reading of picture subtitles (routes/subtitles.ts gives it once wired; null: not there, nothing is asked). */
  reading?: () => NonNullable<import('../routes/subtitles.ts').TranslateParts['reading']> | null;
}) {
  const { state, settings, secrets, stack } = o;
  const plexApi = () => {
    const t = secrets.get();
    return t.plexToken ? new PlexClient(t.plexToken, t.plexClientId ?? 'cineharbor') : null;
  };
  const plexGet = async (p: string, client: string, limitMs: number) => {
    const res = await fetch(`${PLEX_LOCAL}${p}`, {
      headers: { 'X-Plex-Token': secrets.get().plexToken ?? '', 'X-Plex-Client-Identifier': client, 'X-Plex-Product': 'CineHarbor', Accept: '*/*' },
      signal: AbortSignal.timeout(limitMs),
    });
    if (!res.ok) throw new Error(`Plex answered ${res.status}`);
    return res;
  };
  type PlexMeta = {
    type?: string; title?: string; grandparentTitle?: string; grandparentRatingKey?: string; parentIndex?: number; index?: number; duration?: number; thumb?: string; grandparentThumb?: string;
    Guid?: { id: string }[]; Media?: { Part?: { file?: string }[] }[];
  };

  // The engines' whole lists, kept 10 minutes for the copies' pages (one read for every copy, not a call per title).
  // Only an answer is kept: an engine that did not answer is asked again at the next round, and tells nothing (rule 6).
  const lists: Partial<Record<'movies' | 'shows', { at: number; list: { id: number; tvdbId?: number; tmdbId?: number }[] }>> = {};
  const libraryList = async (k: 'movies' | 'shows', read: () => Promise<{ id: number; tvdbId?: number; tmdbId?: number }[]>) => {
    const kept = lists[k];
    if (kept && Date.now() - kept.at < LISTS_KEPT_MS) return kept.list;
    const got = await read().catch(() => null);
    if (!Array.isArray(got)) return null;
    const list = got.filter((x) => typeof x?.id === 'number').map((x) => ({ id: x.id, ...(x.tvdbId ? { tvdbId: x.tvdbId } : {}), ...(x.tmdbId ? { tmdbId: x.tmdbId } : {}) }));
    lists[k] = { at: Date.now(), list };
    return list;
  };

  const ssd = async (kept: { uuid: string; root: string } | null): Promise<SsdLook> => {
    const away: SsdLook = kept ? { here: false, uuid: kept.uuid, root: kept.root } : { here: false, uuid: null, root: null };
    const mounts = await withLimit(listDisks(), 15_000, 'the disk list').catch(() => null);
    if (!mounts) return away;
    const st = settings.get();
    const out = [];
    for (const d of stack.rememberedDisks()) {
      const ld = (st.libraryDisks ?? []).find((x) => x.root === d.root);
      const mount = /^\/Volumes\/[^/]+/.exec(d.root)?.[0];
      const disk = mount && volumeMounted(d.root) ? mounts.find((m) => m.mountPoint === mount) : undefined;
      // The volume id is read only of a disk that could be the one (each read takes a while).
      const could = !!disk && (kept ? sameVolumeId(d.uuid, kept.uuid) : d.extra && (disk.fsType ?? '').toLowerCase() === 'apfs' && disk.sizeBytes < SMALL_BELOW && (!ld?.downloads || ld.downloads === 'off'));
      const mountedId = could && mount ? (await diskInfo(mount)).uuid : null;
      if (kept && sameVolumeId(d.uuid, kept.uuid) && !disk) {
        // The fast disk not at its place: back as "<name> 1" (the stack renames a library disk back, which can fail or
        // wait). Found only by its own volume id at such a place, so its copies are served from there meanwhile.
        let found = false;
        for (const at of numberedPlaces(d.root, mounts.map((x) => x.mountPoint))) {
          const mp = /^\/Volumes\/[^/]+/.exec(at)![0];
          const other = mounts.find((x) => x.mountPoint === mp)!;
          if (!volumeMounted(at)) continue;
          const id = (await withLimit(diskInfo(mp), 30_000, 'the disk').catch(() => null))?.uuid ?? null;
          if (!sameVolumeId(id, kept.uuid)) continue;
          out.push({ uuid: d.uuid, root: at, extra: d.extra, downloads: ld?.downloads, fsType: other.fsType ?? null, sizeBytes: other.sizeBytes ?? null, mountedId: id, freeBytes: other.availableBytes ?? null });
          found = true;
          break;
        }
        if (found) continue;
      }
      out.push({ uuid: d.uuid, root: d.root, extra: d.extra, downloads: ld?.downloads, fsType: disk?.fsType ?? null, sizeBytes: disk?.sizeBytes ?? null, mountedId, freeBytes: disk?.availableBytes ?? null });
    }
    return chooseSsd(out, kept);
  };

  const copies = new OfflineCopies({
    get: (k) => state.get(k),
    set: (k, v) => state.set(k, v),
    version: o.version,
    held: () => heldNow(state, !!secrets.get().plexToken),
    ssd,
    ssdQuick: (kept) => {
      const connected = volumeMounted(kept.root);
      let freeBytes: number | null = null;
      if (connected) {
        try {
          const s = fs.statfsSync(kept.root);
          freeBytes = s.bavail * s.bsize;
        } catch {
          freeBytes = null;
        }
      }
      return { connected, freeBytes };
    },
    meta: async (rk): Promise<Meta | null> => {
      const plex = plexApi();
      if (!plex) throw new Error('Plex not connected');
      const r = await plex.raw<{ MediaContainer?: { Metadata?: PlexMeta[] } }>(`/library/metadata/${encodeURIComponent(rk)}?includeGuids=1`).catch((err) => {
        // Plex said it has no such item: that is an answer (rule 6); anything else is none.
        if (err instanceof HttpError && err.status === 404) return null;
        throw err;
      });
      const m = r?.MediaContainer?.Metadata?.[0];
      const file = m?.Media?.[0]?.Part?.[0]?.file;
      if (!m || !file) return null;
      // Plex sends a title's ids (its Guid list) only when asked for them (`includeGuids=1`, as plex/history.ts asks).
      const tmdb = guidOf(m.Guid, 'tmdb');
      const episode = m.type === 'episode';
      // The show's own ids (an episode's are its own), for the copy's page: read from the show's details. Plex silent
      // about the show leaves them unread (asked again at a later round), never stops the copy.
      let show: Meta['show'];
      if (episode && m.grandparentRatingKey) {
        // 4 s at most, so the episode's own details still come within their limit.
        const s = await withLimit(plex.raw<{ MediaContainer?: { Metadata?: PlexMeta[] } }>(`/library/metadata/${encodeURIComponent(m.grandparentRatingKey)}?includeGuids=1`), 4_000, 'Plex').then(
          (x) => x?.MediaContainer?.Metadata?.[0] ?? null,
          (err) => (err instanceof HttpError && err.status === 404 ? null : undefined),
        );
        if (s !== undefined) {
          const tvdbId = guidOf(s?.Guid, 'tvdb');
          const tmdbId = guidOf(s?.Guid, 'tmdb');
          show = { ...(tvdbId ? { tvdbId } : {}), ...(tmdbId ? { tmdbId } : {}) };
        }
      }
      return {
        kind: episode ? 'episode' : 'movie',
        title: m.title ?? '',
        ...(episode ? { showTitle: m.grandparentTitle, season: m.parentIndex, episode: m.index } : {}),
        durationSec: Math.round((m.duration ?? 0) / 1000),
        ...(tmdb ? { tmdbId: tmdb } : {}),
        ...(show ? { show } : {}),
        thumb: (episode ? m.grandparentThumb : m.thumb) ?? m.thumb,
        file,
      };
    },
    stat: async (file) => {
      try {
        const s = await fs.promises.stat(file);
        return { size: s.size, mtimeMs: s.mtimeMs };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT' && volumeMounted(file)) return null;
        throw err;
      }
    },
    subs: async (video) => {
      // A folder of a disk that is not there is an empty folder on the Mac's own disk: that is no answer (rule 6).
      if (!volumeMounted(video)) throw new Error('the library disk is not connected');
      const dir = path.dirname(video);
      const out: SideSub[] = [];
      // Which file of each language: the one rule (`phonePick`), which the Subtitles window also names.
      for (const { name, lang } of phonePick(path.basename(video), await fs.promises.readdir(dir))) {
        const st = await fs.promises.stat(path.join(dir, name)).catch(() => null);
        out.push({ lang, name, ...(st ? { size: st.size, mtimeMs: st.mtimeMs } : {}) });
      }
      return out;
    },
    inside: async (video, langs, copyId) => {
      // The engines' place of the library file; a disk not there, or a file under no library folder: nothing is run.
      const st = settings.get();
      const at = enginePathOf(video, st.libraryRoot, st.libraryDisks ?? []);
      if (!at) return Object.fromEntries(langs.map((l) => [l, { ok: false, why: 'look_failed', detail: 'the film is under no library folder' }]));
      if (!volumeMounted(video)) return Object.fromEntries(langs.map((l) => [l, { ok: false, why: 'look_failed', detail: 'the library disk is not connected', again: true }]));
      const { configDir } = await import('../stack/layout.ts');
      const mac = path.join(configDir('bazarr'), INSIDE_WORK);
      await fs.promises.mkdir(mac, { recursive: true });
      const { docker } = await import('../stack/docker.ts');
      const got = await takeInside(
        {
          exec: (args, limitMs) => docker(['exec', 'cineharbor-bazarr', ...args], undefined, limitMs),
          work: { inside: `/config/${INSIDE_WORK}`, mac },
          read: (file) => fs.promises.readFile(file, 'utf8'),
          remove: (file) => fs.promises.rm(file, { force: true }),
        },
        at,
        langs,
        copyId,
        o.log,
      );
      // Hebrew with the owner's direction marks, as every Hebrew file of the library (engines/rtl.ts).
      const he = got.he;
      if (he?.ok) got.he = { ...he, text: phoneText('he', he.text, readMarksMode(state)) };
      return got;
    },
    reading: o.reading
      ? {
          ask: async ({ page, file, title, since, lang }) => {
            const rd = o.reading!();
            if (!rd) return { answer: { ok: false, why: 'unavailable' } };
            const t = titleOfPage(page);
            if (!t) return { answer: { ok: false, why: 'not_in_engine' } };
            let id: number;
            if (t.kind === 'movie') id = t.id;
            else {
              // Sonarr's own episode id, by the show's season and episode; Sonarr silent tells nothing (rule 6).
              const eps = await stack.engines().sonarr.get<{ id: number; seasonNumber?: number; episodeNumber?: number }[]>(`/episode?seriesId=${t.show}`, 20_000).catch(() => null);
              if (!Array.isArray(eps)) return { answer: { ok: false, why: 'engine_silent', again: true } };
              const ep = eps.find((x) => x.seasonNumber === t.season && x.episodeNumber === t.episode);
              if (!ep) return { answer: { ok: false, why: 'not_in_engine' } };
              id = ep.id;
            }
            // The film as the engines see it: the reading reads only the very file the copy was made of.
            const st = settings.get();
            const at = enginePathOf(file, st.libraryRoot, st.libraryDisks ?? []);
            if (!at) return { answer: { ok: false, why: 'other_file' } };
            const of = { kind: t.kind, id };
            return { answer: await rd.ask({ ...of, title, page, file: at, since, lang }), of };
          },
          now: (of, askedAt) => o.reading!()?.now(of.kind, of.id, askedAt) ?? null,
        }
      : undefined,
    // Plex's subtitle choice of a title, as the owner's account: the token the conversion is asked with (F19).
    plexSubs: {
      read: async (rk) => {
        const plex = plexApi();
        if (!plex) throw new Error('Plex not connected');
        const r = await plex.raw<{ MediaContainer?: { Metadata?: { Media?: { Part?: { id?: unknown; Stream?: PlexStream[] }[] }[] }[] } }>(`/library/metadata/${encodeURIComponent(rk)}`).catch((err) => {
          if (err instanceof HttpError && err.status === 404) return null;
          throw err;
        });
        return r === null ? null : partSubs(r.MediaContainer?.Metadata?.[0]?.Media?.[0]?.Part?.[0]);
      },
      select: async (part, stream) => {
        // As Plex's own apps choose a subtitle (python-plexapi `setSelectedSubtitleStream`; 0: none).
        const t = secrets.get();
        const res = await fetch(`${PLEX_LOCAL}/library/parts/${part}?subtitleStreamID=${stream}&allParts=1`, {
          method: 'PUT',
          headers: { 'X-Plex-Token': t.plexToken ?? '', 'X-Plex-Client-Identifier': t.plexClientId ?? 'cineharbor', 'X-Plex-Product': 'CineHarbor', Accept: 'application/json' },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error(`Plex answered ${res.status}`);
      },
      served: async (stream) => {
        const t = secrets.get();
        const res = await fetch(`${PLEX_LOCAL}/library/streams/${stream}`, { headers: { 'X-Plex-Token': t.plexToken ?? '', 'X-Plex-Client-Identifier': t.plexClientId ?? 'cineharbor', 'X-Plex-Product': 'CineHarbor' }, signal: AbortSignal.timeout(10_000) });
        await res.body?.cancel().catch(() => {});
        if (res.status === 404) return false;
        if (!res.ok) throw new Error(`Plex answered ${res.status}`);
        return true;
      },
      watching: async (rk) => {
        const plex = plexApi();
        if (!plex) return null;
        // `raw` leaves out Plex's conversions for the copies (F3): only somebody watching.
        const r = await plex.raw<{ MediaContainer?: { Metadata?: { ratingKey?: unknown }[] } }>('/status/sessions').catch(() => null);
        if (!r) return null;
        return (r.MediaContainer?.Metadata ?? []).some((m) => String(m?.ratingKey) === rk);
      },
      // The title read again: a scan of its folder left a gone file listed (F20).
      refresh: async (rk) => {
        const plex = plexApi();
        if (!plex) throw new Error('Plex not connected');
        await plex.refreshItem(rk);
      },
      // The same language for a choice whose file is gone, by the machine that mends such choices (docs 8.20).
      mend: async (rk, seed) => {
        const { StaleSubs } = await import('../plex/stalesubs.ts');
        const m = StaleSubs.instance;
        if (!m) return 'no_plex';
        return m.mend(rk, { by: 'flight', limitMs: 60_000, seed });
      },
    },
    text: async (p, client, limitMs) => (await plexGet(p, client, limitMs)).text(),
    piece: async (p, client, limitMs, file) => {
      const res = await plexGet(p, client, limitMs);
      if (!res.body) throw new Error('Plex sent no piece');
      let n = 0;
      const counted = Readable.fromWeb(res.body as never).on('data', (c: Buffer) => (n += c.length));
      // Appended to the half made file; the time limit covers the body too (the request's own signal).
      await pipeline(counted, fs.createWriteStream(file, { flags: 'a' }));
      return n;
    },
    stop: async (session) => {
      await plexGet(`/video/:/transcode/universal/stop?session=${encodeURIComponent(session)}`, session, 5000).catch(() => null);
    },
    files: {
      mkdir: (dir) => makeDirOnDiskAsync(dir),
      remove: async (file) => {
        await fs.promises.unlink(file).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err;
        });
      },
      rename: (a, b) => fs.promises.rename(a, b),
      size: async (file) => (await fs.promises.stat(file).catch(() => null))?.size ?? null,
      // `wx`: a new file only (its own part name); the folder is never made here.
      write: async (file, text) => {
        await fs.promises.rm(file, { force: true });
        await fs.promises.writeFile(file, text, { flag: 'wx' });
      },
    },
    library: async () => {
      const e = stack.engines();
      const [movies, shows] = await Promise.all([
        libraryList('movies', () => e.radarr.get<{ id: number; tmdbId?: number }[]>('/movie', 60_000)),
        libraryList('shows', () => e.sonarr.get<{ id: number; tvdbId?: number; tmdbId?: number }[]>('/series', 60_000)),
      ]);
      return { ...(movies ? { movies } : {}), ...(shows ? { shows } : {}) };
    },
    watched: async (rk) => {
      const plex = plexApi();
      if (!plex) throw new Error('Plex not connected');
      await plex.setWatched(rk, true);
    },
    position: async (rk, ms) => {
      const plex = plexApi();
      if (!plex) throw new Error('Plex not connected');
      await plex.setProgress(rk, ms);
    },
    log: o.log,
  });

  const optimize = (rk: string) => {
    const t = secrets.get();
    const plex = t.plexToken ? new PlexClient(t.plexToken, t.plexClientId ?? 'cineharbor') : null;
    return askOptimize(
      plex && {
        get: <T,>(p: string) => plex.raw<T>(p),
        put: async (p: string) => {
          const res = await fetch(`${PLEX_LOCAL}${p}`, { method: 'PUT', headers: { 'X-Plex-Token': t.plexToken ?? '', 'X-Plex-Client-Identifier': t.plexClientId ?? 'cineharbor', 'X-Plex-Product': 'CineHarbor', Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
          // Plex's own words with the status (its error page's text, no markup), for the report.
          if (!res.ok) throw new Error(`Plex answered ${res.status}${((await res.text().catch(() => '')).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || '').replace(/^(.)/, ' $1')}`);
        },
      },
      rk,
    ).then((a) => {
      // Kept for the report (the last 10) and logged: "Plex did not take the request" must say why somewhere.
      const asks = state.get<PlexAsk[]>(PLEX_ASKS_KEY) ?? [];
      state.set(PLEX_ASKS_KEY, [...(Array.isArray(asks) ? asks : []), { at: Date.now(), ratingKey: rk, ok: a.ok, ...(a.why ? { why: a.why } : {}), ...(a.detail ? { detail: a.detail } : {}) }].slice(-10));
      o.log(`Offline copies: Plex's own download for key ${rk}: ${a.ok ? 'taken' : `${a.why}${a.detail ? ` (${a.detail})` : ''}`}`);
      return a;
    });
  };

  const poster = async (thumb: string) => {
    if (!secrets.get().plexToken || !thumb.startsWith('/')) return null;
    const q = new URLSearchParams({ width: '300', height: '450', minSize: '1', upscale: '1', url: thumb });
    const res = await plexGet(`/photo/:/transcode?${q}`, secrets.get().plexClientId ?? 'cineharbor', 15_000);
    return { type: res.headers.get('content-type') ?? 'image/jpeg', body: Buffer.from(await res.arrayBuffer()) };
  };

  /** The sheet's choices: the film, or every episode of the show, with Plex's ratingKey, length and watched mark. */
  const choices = async (q: Record<string, string | undefined>): Promise<{ known: boolean; items?: Choice[] }> => {
    const plex = plexApi();
    if (!plex) return { known: false };
    type Leaf = { ratingKey?: unknown; title?: string; parentIndex?: number; index?: number; duration?: number; viewCount?: number };
    const year = q.year ? Number(q.year) : undefined;
    if (q.kind === 'movie') {
      const found = await plexItemKey(plex, { kind: 'movie', imdb: q.imdb || undefined, tmdb: q.tmdb || undefined, title: q.title || undefined, year });
      if (!found) return { known: false };
      const m = (await plex.raw<{ MediaContainer?: { Metadata?: Leaf[] } }>(`/library/metadata/${found.key}`)).MediaContainer?.Metadata?.[0];
      return { known: true, items: m ? [{ kind: 'movie', ratingKey: found.key, title: m.title ?? '', durationSec: Math.round((m.duration ?? 0) / 1000), watched: (m.viewCount ?? 0) > 0 }] : [] };
    }
    const key = await plexShowKey(plex, { tvdbId: q.tvdb ? Number(q.tvdb) : null, title: q.title || null, year: year ?? null });
    if (!key) return { known: false };
    const leaves = (await plex.raw<{ MediaContainer?: { Metadata?: Leaf[] } }>(`/library/metadata/${encodeURIComponent(key)}/allLeaves`)).MediaContainer?.Metadata ?? [];
    return {
      known: true,
      items: leaves
        .filter((e) => e.ratingKey != null && e.parentIndex != null && e.index != null && e.parentIndex > 0)
        .map((e) => ({ kind: 'episode' as const, ratingKey: String(e.ratingKey), title: e.title ?? '', season: e.parentIndex!, episode: e.index!, durationSec: Math.round((e.duration ?? 0) / 1000), watched: (e.viewCount ?? 0) > 0 }))
        .sort((a, b) => a.season - b.season || a.episode - b.episode),
    };
  };

  return { copies, optimize, poster, choices };
}
