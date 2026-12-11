import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { SecretsStore } from '../secrets.ts';
import { changeSoundSettings, soundSettings, type SettingsStore } from '../settings.ts';
import type { StackManager } from '../stack/manager.ts';
import { ancestorsOnly, checkPin, covers, createPin, ignoreInParent, kindOfFolder, newClientId, PLEX_LOCAL, PlexClient, plexLink, type PlexSection } from '../plex/plex.ts';
import { provisionPlexConnection } from '../engines/provision.ts';
import { lookSoon } from '../plex/history.ts';
import { KeptAnswers, marked } from '../engines/kept.ts';
import { LIBRARY } from '../stack/layout.ts';
import type { WatchedItem } from '../plex/history.ts';
import { BUSY as FOLDERS_BUSY } from '../plex/folderwriter.ts';

/**
 * What Recently watched keeps (engines/kept.ts) and writes to disk across a restart (engines/keptdisk.ts): the list,
 * and whether Plex answered any of its reads. A change here changes its shape (engines/keptshape.ts).
 */
export type HistoryKept = { list: WatchedItem[]; heard: boolean };

export async function plexRoutes(
  app: FastifyInstance,
  opts: {
    secrets: SecretsStore;
    settings: SettingsStore;
    stack: StackManager;
    state?: import('../discovery/candidates.ts').StateStore;
    /** The sound's pass looks whether a whole pass is due (the switch was just turned on). */
    soundLook?: () => void;
    /** The page-loading answers kept in memory (engines/kept.ts); not given: none kept. */
    kept?: KeptAnswers;
    /**
     * The Plex app on the Mac: whether its process runs, and the keeper's look (system/plexkeeper.ts), which starts it
     * unless it was quit on purpose. Not given (tests): a Plex that does not answer is only "not answering".
     */
    plex?: { running: () => Promise<boolean>; look: () => Promise<import('../system/plexkeeper.ts').KeeperLook> };
  },
) {
  const { secrets, settings, stack } = opts;
  const kept = opts.kept ?? KeptAnswers.none();

  const clientId = () => {
    const s = secrets.get();
    if (s.plexClientId) return s.plexClientId;
    const id = newClientId();
    secrets.set({ plexClientId: id });
    return id;
  };
  const client = () => {
    const t = secrets.get().plexToken;
    return t ? new PlexClient(t, clientId()) : null;
  };
  /** Movies/TV folders of every library disk (main first). */
  const allFolders = () => {
    const st = settings.get();
    if (!st.libraryRoot) return [];
    return [st.libraryRoot, ...(st.libraryDisks ?? []).map((d) => d.root)].map((root) => ({ movie: path.join(root, LIBRARY.movies), show: path.join(root, LIBRARY.tv) }));
  };

  /**
   * Makes sure Plex shows our folders. Preferred: add them to the user's existing Movies / TV
   * library so everything is in one place. Only when there is none, create a library.
   * A separate "· CineHarbor" library made by an earlier version is merged and removed.
   */
  const errors: string[] = [];
  const ensureLibraries = async (p: PlexClient) => {
    const changes: string[] = [];
    // While a library disk's name changes, its folders in Plex are the rename's (it adds the new one beside the old and
    // takes the old out only after every title is found again): this fixer would add a folder to the wrong library.
    const { renameBusy } = await import('../system/diskrename.ts');
    if (opts.state && renameBusy(opts.state)) {
      app.log.info("Plex libraries: not checked while a disk's name is being changed");
      return changes;
    }
    errors.length = 0;
    const every = allFolders();
    for (const f of every) await ensureFolders(p, f, changes, every);
    return changes;
  };
  const ensureFolders = async (p: PlexClient, f: { movie: string; show: string }, changes: string[], every: { movie: string; show: string }[]) => {
    for (const kind of ['movie', 'show'] as const) {
      const sections = (await p.sections()).filter((s) => s.type === kind);
      const ours = (s: PlexSection) => s.title.endsWith('· CineHarbor') && s.locations.every((l) => covers(l, f[kind]) || covers(f[kind], l));
      // Movies are found anywhere below a library folder; TV needs our TV folder itself as a library folder.
      const holds = (s: PlexSection, folder: string) => (kind === 'movie' ? s.locations.some((l) => covers(l, folder)) : s.locations.includes(folder));
      const ok = (s: PlexSection) => holds(s, f[kind]);
      // A library of the owner's that already has the folder is the one: adding it to the first one Plex
      // lists as well (a kids or home-videos library) would show everything twice, after every restart.
      // A folder no library has yet (a library disk just added) joins the owner's library that already
      // shows the other disks' CineHarbor folders of that kind, not a kids library Plex happens to list first.
      const holdsOtherDisk = (s: PlexSection) => !s.title.endsWith('· CineHarbor') && every.some((g) => holds(s, g[kind]));
      const main = sections.find((s) => !ours(s) && ok(s)) ?? sections.find((s) => !ours(s) && holdsOtherDisk(s)) ?? sections.find((s) => !ours(s));
      if (main) {
        if (!ok(main)) {
          try {
            await p.addFolder(main, f[kind]);
            changes.push(`+ ${main.title}`);
          } catch (err) {
            const msg = `${main.title}: ${err instanceof Error ? err.message : String(err)}`;
            app.log.warn(`Plex: could not add folder — ${msg}`);
            errors.push(msg);
            // Another change of Plex's folders took the turn for too long: nothing was refused, so no library of
            // our own is made for it; the next run adds the folder.
            if (err instanceof Error && err.message === FOLDERS_BUSY) continue;
            if (kind === 'show' && !sections.some((s) => ours(s) && s.locations.includes(f.show))) {
              // Plex refused a folder inside one it already has: give TV its own library instead.
              await p.createSection('show', 'TV Shows · CineHarbor', f.show);
              changes.push('+ TV Shows · CineHarbor');
            }
            continue; // keep the separate library so nothing disappears from Plex
          }
        }
        for (const old of sections.filter(ours)) {
          await p.deleteSection(old.key);
          changes.push(`− ${old.title}`);
        }
      } else if (!sections.some(ok)) {
        const name = kind === 'movie' ? 'Movies · CineHarbor' : 'TV Shows · CineHarbor';
        await p.createSection(kind, name, f[kind]);
        changes.push(`+ ${name}`);
      }
    }
    // Libraries on a parent folder (e.g. the whole drive) must skip our TV folder: the TV library
    // has it as its own folder, and a movie library would take episodes for movies.
    const all = await p.sections();
    for (const l of new Set(all.flatMap((s) => ancestorsOnly(s.locations, f.show)))) {
      try {
        if (ignoreInParent(l, f.show)) changes.push(`.plexignore ${l}`);
      } catch (err) {
        errors.push(`.plexignore ${l}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Scan the TV folder now that a library has it as its own folder.
    for (const s of all.filter((x) => x.type === 'show' && x.locations.includes(f.show))) await p.refreshSection(s.key, f.show).catch(() => {});
  };

  /** Point Sonarr/Radarr at Plex so imports trigger an immediate library refresh. */
  const connectEngines = async (token: string) => {
    const root = settings.get().libraryRoot;
    if (!root) return;
    const e = stack.engines();
    await provisionPlexConnection(e.radarr, 'movies', { token, libraryRoot: root });
    await provisionPlexConnection(e.sonarr, 'tv', { token, libraryRoot: root });
  };

  // After an update (or if Plex was off before), bring the libraries in line once Plex is up.
  setTimeout(() => {
    const p = client();
    if (p) void ensureLibraries(p).catch(() => {});
  }, 60_000).unref();

  /** Asks Plex to scan the folder of a movie / show (the library folder as Radarr/Sonarr have it). */
  const scanItemFolder = async (c: PlexClient, q: { kind: string; imdb?: string; tmdb?: string; tvdb?: string; season?: string }): Promise<boolean> => {
    const root = settings.get().libraryRoot;
    if (!root) return false;
    const e = stack.engines();
    let folder: string | null = null;
    if (q.kind === 'movie' && q.tmdb) folder = (await e.radarr.get<{ path?: string }[]>(`/movie?tmdbId=${q.tmdb}`))[0]?.path ?? null;
    if (q.kind === 'episode' && q.tvdb) {
      const show = (await e.sonarr.get<{ tvdbId?: number; path?: string }[]>(`/series?tvdbId=${q.tvdb}`)).find((x) => String(x.tvdbId) === String(q.tvdb));
      if (show?.path) folder = q.season ? `${show.path}/Season ${String(q.season).padStart(2, '0')}` : show.path;
    }
    if (!folder) return false;
    const { toHostPath } = await import('../notify/imports.ts');
    const host = toHostPath(folder, root);
    const kind = kindOfFolder(host, root);
    const sections = (await c.sections()).filter((s) => (!kind || s.type === kind) && s.locations.some((l) => covers(l, host)));
    const { recentScans, requestScan } = await import('../plex/refresher.ts');
    if (!sections.length) {
      recentScans.unshift(`${new Date().toISOString()} (watch button) no Plex library covers ${host}`);
      recentScans.length = Math.min(recentScans.length, 15);
    }
    for (const s of sections) await requestScan(c, s, host, 'watch button');
    return sections.length > 0;
  };

  /**
   * Subtitles (Hebrew, else English) and, with the switch in Settings on, English sound when the file would start
   * in another language: chosen in Plex before the link opens the Plex app. Neither can fail the link.
   */
  const pickFor = async (c: PlexClient, state: import('../discovery/candidates.ts').StateStore, key: string) => {
    const { subtitleMemory } = await import('../tv/tvs.ts');
    const { pickTracks } = await import('../plex/sound.ts');
    // The link opens Plex's own app at once: a short wait for a subtitle choice pointing at a gone file (docs 8.20),
    // then none for this play rather than a failure in that app; the owner's language comes back after.
    const { sound } = await pickTracks(c, state, key, subtitleMemory(state), { log: (m) => app.log.info(`Watch in Plex: ${m}`), limitMs: 8_000 });
    if (sound) app.log.info(`Watch in Plex: English sound selected (the file would have started in ${sound})`);
  };

  /** "Watch in Plex": link to the movie/episode in the Plex apps and Plex Web. */
  /**
   * Where Plex says a film, or each episode of a show, was stopped (`plexPositions`): the watch button's "Continue from
   * 41:15". `build=1` only from the sheet's open (a tap, as the link): a page open never costs a read of every library.
   * Plex not connected, not answering, or the title not in it: `{ known: false }`.
   */
  app.get<{ Querystring: { kind?: string; imdb?: string; tmdb?: string; tvdb?: string; title?: string; year?: string; build?: string } }>('/api/plex/positions', async (req) => {
    const c = client();
    if (!c) return { known: false };
    const q = req.query ?? {};
    const { plexPositions } = await import('../plex/plex.ts');
    return plexPositions(c, { kind: q.kind === 'show' ? 'show' : 'movie', imdb: q.imdb || undefined, tmdb: q.tmdb || undefined, tvdb: q.tvdb || undefined, title: q.title || undefined, year: q.year ? Number(q.year) : undefined }, q.build === '1').catch(() => ({ known: false }));
  });

  /**
   * Plex did not answer: says whether it is not running at all (and whether the keeper is starting it), so the page can
   * say what happened and what to do, not only "Plex unavailable" (30 November: Plex was not running after the move).
   */
  const plexDown = async (reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    const running = opts.plex ? await opts.plex.running().catch(() => null) : null;
    if (running === false && opts.plex) {
      const look = await opts.plex.look().catch(() => null);
      return reply.code(503).send({ error: 'plex_not_running', starting: look === 'started' || look === 'waiting', held: look === 'held' });
    }
    return reply.code(502).send({ error: 'plex_unreachable' });
  };

  app.get<{ Querystring: { kind: 'movie' | 'episode'; key?: string; imdb?: string; tmdb?: string; tvdb?: string; season?: string; episode?: string; title?: string; year?: string } }>('/api/plex/link', async (req, reply) => {
    const c = client();
    if (!c) return reply.code(400).send({ error: 'plex_not_connected' });
    const q = req.query;
    // A Plex item key ("Recently watched"): link to it directly.
    if (q.key && /^\d+$/.test(q.key)) {
      const { linksForKey } = await import('../plex/plex.ts');
      const mid = await c.machineId().catch(() => null);
      if (!mid) return plexDown(reply);
      if (opts.state) await pickFor(c, opts.state, q.key);
      // A viewing is about to begin: "Recently watched" looks at Plex at once, not in up to a minute.
      lookSoon();
      return linksForKey(mid, q.key, q.kind === 'movie' ? 'movie' : 'episode');
    }
    const link = await plexLink(c, { kind: q.kind, imdb: q.imdb, tmdb: q.tmdb, tvdb: q.tvdb, season: q.season ? Number(q.season) : undefined, episode: q.episode ? Number(q.episode) : undefined, title: q.title, year: q.year ? Number(q.year) : undefined }).catch(() => null);
    if (link) {
      // Same subtitle choice for the Plex app on the phone/computer: Hebrew, else English.
      if (opts.state) await pickFor(c, opts.state, link.key);
      lookSoon();
      return link;
    }
    // Plex does not answer at all: not "not in Plex yet" (rule 6), and no scan asked of a Plex that is not there.
    if (!(await c.machineId().then(() => true, () => false))) return plexDown(reply);
    // Downloaded but Plex does not have it (yet, or it missed the scan): scan its folder now.
    const scanning = await scanItemFolder(c, q).catch(() => false);
    // Plex busy scanning a library? Then the item is probably on its way: say so, with progress.
    const busy = (await c.scanning().catch(() => []))[0] ?? null;
    return reply.code(404).send({ error: 'not_in_plex', scanning, busy });
  });

  /**
   * The switch "When a file has several sound tracks, choose English", and how many files were set to English so
   * far. From Settings and the store only: it never waits on Plex.
   */
  const soundStatus = () => ({ enabled: soundSettings(settings).english, chosen: opts.state?.get<{ count?: number }>('plex.soundChanges')?.count ?? 0 });
  app.get('/api/plex/sound', async () => soundStatus());
  app.post('/api/plex/sound', async (req, reply) => {
    const r = changeSoundSettings(settings, req.body);
    if ('error' in r) return reply.code(400).send({ error: r.error });
    // Turned on: the whole library is looked at now if no look ended in the last day (in the background).
    if (r.ok.english) opts.soundLook?.();
    return soundStatus();
  });

  /** Plex players that can be told to play something now (Plex open on a TV). */
  app.get('/api/plex/players', async () => {
    const c = client();
    if (!c) return [];
    return (await c.players().catch(() => [])).map(({ id, name, product }) => ({ id, name, product }));
  });

  /** "Watch on TV": plays the movie/episode on a Plex player (e.g. Plex on an LG TV). */
  app.post<{ Body: { player: string; kind: 'movie' | 'episode'; imdb?: string; tmdb?: string; tvdb?: string; season?: number; episode?: number; title?: string; year?: number } }>(
    '/api/plex/play-on',
    async (req, reply) => {
      const c = client();
      if (!c) return reply.code(400).send({ error: 'plex_not_connected' });
      const b = req.body;
      const players = await c.players().catch(() => []);
      const player = players.find((p) => p.id === b.player);
      if (!player) return reply.code(404).send({ error: 'player_gone' });
      const link = await plexLink(c, { kind: b.kind, imdb: b.imdb, tmdb: b.tmdb, tvdb: b.tvdb, season: b.season, episode: b.episode, title: b.title, year: b.year }).catch(() => null);
      if (!link) return reply.code(404).send({ error: 'not_in_plex' });
      // The player reaches the server where it already does (the address Plex lists it at), else this Mac's LAN address.
      const address = player.address && !/^127\./.test(player.address) ? player.address : lanAddress();
      if (!address) return reply.code(500).send({ error: 'no_lan_address' });
      try {
        await c.playOn(player.id, link.key, { id: link.server, address, port: 32400 });
      } catch (err) {
        return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
      }
      return { ok: true, player: player.name };
    },
  );

  /** Recently watched in Plex, newest first (Home page). */
  app.get('/api/plex/history', async (_req, reply) => {
    const c = client();
    // Still an empty list (the answer keeps its shape); the header lets the page say "connect Plex" instead of "nothing yet".
    if (!c) return reply.header('x-plex-connected', 'no').send([]);
    const { recentlyWatched } = await import('../plex/history.ts');
    try {
      // Kept (engines/kept.ts): the list shows at once while one read of Plex is out. A read in which Plex answered
      // nothing is not a whole list: the last whole one stays (never an empty "nothing watched" from a silent Plex).
      const s = await kept.serve<HistoryKept>(
        'GET /api/plex/history',
        '',
        async () => {
          const heard = { plex: false };
          const list = await recentlyWatched(c, stack.engines(), opts.state, 60, heard);
          return { list, heard: heard.plex };
        },
        (v) => (v.heard ? 'whole' : 'silent'),
      );
      return marked(reply, { value: s.value.list, stale: s.stale });
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /** Remove one title from "Recently watched" (until it is opened again), or clear the list. */
  app.post<{ Body: { key?: string; all?: boolean } }>('/api/plex/history/hide', async (req) => {
    if (!opts.state) return { ok: false };
    const { hideWatched } = await import('../plex/history.ts');
    hideWatched(opts.state, req.body?.all ? null : String(req.body?.key ?? ''));
    return { ok: true };
  });

  /** A Plex poster, small, without handing the Plex token to the browser. */
  app.get<{ Querystring: { path?: string } }>('/api/plex/thumb', async (req, reply) => {
    const t = secrets.get().plexToken;
    const p = req.query.path ?? '';
    if (!t || !/^\/library\/metadata\/\d+\/(thumb|art)\/\d+$/.test(p)) return reply.code(400).send({ error: 'bad_path' });
    const url = `${PLEX_LOCAL}/photo/:/transcode?width=160&height=240&minSize=1&upscale=1&url=${encodeURIComponent(p)}`;
    const res = await fetch(url, { headers: { 'X-Plex-Token': t }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (!res?.ok) return reply.code(404).send({ error: 'not_found' });
    return reply
      .header('Content-Type', res.headers.get('content-type') ?? 'image/jpeg')
      .header('Cache-Control', 'public, max-age=86400')
      .send(Buffer.from(await res.arrayBuffer()));
  });

  app.get('/api/plex/status', async () => {
    const p = client();
    if (!p) return { connected: false };
    try {
      const [id, sections] = await Promise.all([p.identity(), p.sections()]);
      const fs_ = allFolders();
      return {
        connected: true,
        server: id.name,
        version: id.version,
        errors: [...errors],
        libraries: sections.map((s) => ({
          title: s.title,
          type: s.type,
          locations: s.locations,
          ours: fs_.some((f) => s.locations.some((l) => covers(l, s.type === 'movie' ? f.movie : f.show))),
        })),
      };
    } catch (err) {
      return { connected: true, reachable: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  app.post('/api/plex/pin', async () => createPin(clientId()));

  /** Polled by the UI while the user approves the sign-in on plex.tv. */
  app.get<{ Params: { id: string } }>('/api/plex/pin/:id', async (req) => {
    const token = await checkPin(clientId(), Number(req.params.id));
    if (!token) return { done: false };
    secrets.set({ plexToken: token });
    const p = client()!;
    const created = await ensureLibraries(p).catch((err) => (errors.push(String(err)), []));
    await connectEngines(token).catch((err) => app.log.warn(`Plex engine connection failed: ${err}`));
    return { done: true, created };
  });

  app.post('/api/plex/libraries', async (_req, reply) => {
    const p = client();
    if (!p) return reply.code(400).send({ error: 'plex_not_connected' });
    const created = await ensureLibraries(p);
    return { created, errors: [...errors] };
  });

  app.post('/api/plex/disconnect', async () => {
    secrets.set({ plexToken: undefined });
    return { ok: true };
  });
}

/** This Mac's address on the home network (where Plex players reach the server). */
function lanAddress(): string | null {
  // Wi-Fi/Ethernet (en0, en1…) first: Docker/OrbStack bridges also use private addresses.
  const nets = Object.entries(os.networkInterfaces())
    .sort(([a], [b]) => Number(!a.startsWith('en')) - Number(!b.startsWith('en')))
    .flatMap(([, list]) => list ?? [])
    .filter((n) => n.family === 'IPv4' && !n.internal);
  const priv = nets.find((n) => /^(192\.168|10)\./.test(n.address) || /^172\.(1[6-9]|2\d|3[01])\./.test(n.address));
  return priv?.address ?? null;
}
