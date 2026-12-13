import { seasonPlaceOpen as seasonPlaceOpenNow } from './engines/seasonopen.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { DATA_DIR, PUBLIC_DIR } from './config.ts';
import { COMPOSE_FILE, STACK_DIR } from './stack/layout.ts';
import { BACKUP_DIR } from './system/backup.ts';
import { duty, fromSite, siteInUse, sites } from './sites/index.ts';
import { eraseActive, eraseHolds } from './system/diskeraserules.ts';
import { moveMacBusy } from './system/movemac.ts';
import { importsNow, renameBusy as renameBusyOf } from './system/diskrename.ts';
import { storedPathCounts } from './system/renamepaths.ts';
import type { Db } from './db.ts';
import type { MacNetRecord } from './system/macnet.ts';
import { SettingsStore } from './settings.ts';
import { apiRoutes, libraryLocked } from './routes/api.ts';
import { stackRoutes } from './routes/stack.ts';
import { libraryRoutes } from './routes/library.ts';
import { SecretsStore } from './secrets.ts';
import { StackManager } from './stack/manager.ts';
import { Discovery } from './discovery/discovery.ts';
import { discoveryRoutes } from './routes/discovery.ts';
import { subtitleRoutes } from './routes/subtitles.ts';
import { updateRoutes } from './routes/updates.ts';
import { plexRoutes } from './routes/plex.ts';
import { plexRefreshListener, retryPendingScans, scanAfterRemoval } from './plex/refresher.ts';
import { setRemovalHooks } from './plex/history.ts';
import { ImportWatcher, folderInLibrary, folderThereOnMac, toHostPath } from './notify/imports.ts';
import { Notifier } from './notify/notifier.ts';
import { notifyRoutes } from './routes/notify.ts';
import { Organizer } from './organize/organizer.ts';
import { ManualPriority } from './engines/priority.ts';
import { setQbitLog } from './engines/qbittorrent.ts';
import { RemoteAccess } from './remote/remote.ts';
import { remoteRoutes } from './routes/remote.ts';
import { cleanupRoutes, organizeRoutes } from './routes/organize.ts';
import { Updater } from './updater/updater.ts';
import { StateStore } from './discovery/candidates.ts';
import { selfTestTitle as selfTestTitleOf, selfTestBusy } from './tv/selftest.ts';
import { settleKeyFor, settlePresharedKey } from './vpn/stored.ts';
import { LibraryMigration } from './system/migrate.ts';
import { migrateRoutes } from './routes/migrate.ts';
import { LibraryShrink } from './system/shrink.ts';
import { NewOnly, newOnlyOn } from './engines/newonly.ts';
import { EngineSilent, SilentEngines } from './engines/quick.ts';
import { KeptAnswers } from './engines/kept.ts';
import { KeptDisk } from './engines/keptdisk.ts';
import { hostGuard } from './system/hostguard.ts';

/** A request slower than this is written to the log (see the hook in buildServer). */
const SLOW_REQUEST_MS = 2_000;

/**
 * An engine that did not answer, in any of the shapes that reaches a route: the connection refused, reset, closed
 * in the middle or never made, or a call that ran into its time limit. All of them are "the engines are not
 * answering" to a screen; on Nov 12 two of these shapes reached the page as a raw server error.
 */
export function engineHungUp(e: { name?: string; cause?: { code?: string; name?: string } }): boolean {
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return true;
  return ['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN'].includes(e.cause?.code ?? '');
}

/**
 * Requests that change nothing a kept page shows (Home's list, the Movies and TV lists, a title's page, Recently
 * watched): the player's presses (many at a time), and requests about the app itself. The Android app's log comes at
 * every page load and every ten minutes, and "Install now" comes right before the restart the kept answers are kept
 * for: counted as changes, they wiped the answers on disk (engines/keptdisk.ts).
 */
const NO_PAGE_CHANGE = /^\/api\/(tvs|airplay|cast|appletvs?|app\/log|update|diagnostics|telegram|remote|screen|backup\/run|library-size\/analyze)(\/|$|\?)/;

/** Whether a request may have changed what a page reads (see `KeptAnswers.changed`). */
export function keptChangedBy(method: string, url: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  return url.startsWith('/api/') && !NO_PAGE_CHANGE.test(url);
}

export async function buildServer(db: Db, { logger = true } = {}) {
  const app = Fastify({ logger });
  // The address check, before anything else answers: Core has no password, so a page of another site must not reach
  // it through a name made to point at the Mac, nor send it a change (system/hostguard.ts).
  {
    const guardState = new StateStore(db);
    const guardSecrets = new SecretsStore(db);
    const guard = hostGuard({ get: (k) => guardState.get(k), set: (k, v) => guardState.set(k, v), log: (m) => app.log.warn(m), tunnelSet: () => !!guardSecrets.get().tunnelToken });
    app.addHook('onRequest', guard.hook);
    app.addHook('onClose', async () => void guard.stop());
  }
  // The engines' manager, for the error handler below (made further down; no request comes before it is).
  let stackOf: StackManager | null = null;
  // Engines may be unreachable (stopped on purpose, Docker not up, still starting): said plainly to the
  // screen. Set before any route is added: a route keeps the error handler that was there when it was
  // made, so this used to reach almost none of them (they answered "500 fetch failed").
  app.setErrorHandler((err, req, reply) => {
    const e = err as Error & { statusCode?: number; cause?: { code?: string } };
    // For the one log line of this request (below): the error's NAME only. Its text can hold an engine's own
    // address with an id, and the start of the engine's answer (a title, a path).
    (req as { failedWith?: string }).failedWith = /^[A-Za-z]{1,40}$/.test(e.name ?? '') ? e.name : 'Error';
    // The engines not answering because they are stopped while a library disk is not connected: the same answer, with
    // the cause and the disk's name, so a page says that one line instead of "the engines are not running" (Nov 26).
    // Read from the manager's memory; asks nothing.
    if ((!e.statusCode && engineHungUp(e)) || e instanceof EngineSilent) {
      const away = stackOf?.missingDisks() ?? [];
      if (away.length) {
        (req as { failedWith?: string }).failedWith = 'LibraryDiskAway';
        return reply.code(503).send({ error: 'engines_unavailable', disk: 'library_disk_missing', name: away.join(', ') });
      }
    }
    // An error a route threw on purpose keeps its own status (and "this engine is not answering" is one of them).
    if (!e.statusCode && engineHungUp(e)) return reply.code(503).send({ error: 'engines_unavailable' });
    if (!(e instanceof EngineSilent)) app.log.error(err);
    return reply.code(e.statusCode ?? 500).send({ error: e.message });
  });
  // One line for every request that ended 5xx or took more than five seconds: its method, its route as a pattern
  // (never the address: that has ids, a query, a title) and how long it took. On Nov 15 every screen waited and the
  // log could not say on which request.
  // The last good answer of each page-loading route, given at once while the next is asked for (engines/kept.ts).
  // Any request that may change something (not a read) means an answer kept from before is no longer the page's
  // answer: a download just removed must not come back on Home. The player's presses change nothing a page reads,
  // and come many at a time: they do not count.
  // Written to the data folder too (engines/keptdisk.ts): after a restart the pages are drawn at once from what was
  // known before it, said as such, while the engines are asked again.
  const kept = new KeptAnswers(Date.now, {}, false, new KeptDisk({ dir: path.join(DATA_DIR, 'kept'), log: (m) => app.log.info(m) }));
  // (onSend: before the reply leaves, so a look sent the moment it came never gets the answer from before.)
  app.addHook('onSend', async (req, _reply, payload) => {
    if (keptChangedBy(req.method, req.url)) kept.changed();
    return payload;
  });
  app.addHook('onResponse', async (req, reply) => {
    const ms = Math.round(reply.elapsedTime);
    if (reply.statusCode < 500 && ms <= SLOW_REQUEST_MS) return;
    const why = (req as { failedWith?: string }).failedWith;
    app.log.warn(`Request: ${req.method} ${req.routeOptions?.url ?? '(no such route)'} answered ${reply.statusCode} after ${ms} ms${why ? ` (${why})` : ''}`);
  });
  const settings = new SettingsStore(db);
  const secrets = new SecretsStore(db);
  // Whose VPN key is stored, on an install from before that never wrote it: once, here, before any route is added
  // and long before Core listens, so the first request of the VPN form already finds it (src/vpn/stored.ts).
  try {
    settleKeyFor({ settings, secrets, state: new StateStore(db) });
  } catch (err) {
    // Not written: the form may then not keep the stored key, and asks for it again. Core starts all the same.
    app.log.error(`Whose VPN key is stored could not be written: ${err instanceof Error ? err.message : String(err)}`);
  }
  // A preshared key is true only of the private key it was stored with. A version from before (an update rolled back)
  // changes the private key and leaves the preshared key; the engines would start the new key with it and the tunnel
  // would not come up. Here, before the StackManager exists, so nothing can start the engines before it.
  try {
    if (settlePresharedKey({ db, secrets, state: new StateStore(db) }))
      app.log.warn('VPN: the stored preshared key was not stored with the private key stored now (a version from before changed the key), so it was cleared; the engines start without it. If this provider needs one, enter its keys again in the VPN form.');
  } catch (err) {
    // Not cleared: State now marks it, and the next start tries again. Core starts all the same.
    app.log.error(`The VPN's preshared key could not be checked: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Which engines' host is chosen (stack/hosts.ts): read at every docker call, before anything can make one.
  {
    const { hostChoice, settleHostChoice } = await import('./stack/hosts.ts');
    hostChoice.store = new StateStore(db);
    // A new install (not set up yet, nothing saved) is put on Docker Desktop; an older one keeps what it has.
    const s = settings.get();
    const saved = settleHostChoice(hostChoice.store, { set: !!s.libraryRoot || !!s.setupComplete });
    if (saved) app.log.info(`Engines' host of this new install: ${saved}`);
  }
  const stack = new StackManager(settings, secrets);
  stackOf = stack;
  // The engines' start refuses a docker that says it is not the chosen host (stack/hostswitch.ts).
  stack.hostCheck = async () => (await import('./stack/hostswitch.ts')).chosenHostCheck();
  // The library move's record, read by the engines' start at once (before anything else can start them):
  // its handover is the one time another disk takes the library disk's place on purpose.
  stack.moveRecord = () => new StateStore(db).get<{ phase?: string; source?: string; targetUuid?: string }>('migrate');
  // The last good look at each library disk, kept across restarts (a Mac that does not answer at a start).
  stack.state = new StateStore(db);
  // One fresh look at the Mac's own internet (system/macnet.ts), set once its watch is made (below; not in tests).
  let macNetLook: (() => Promise<void>) | null = null;
  // The disk placement stage's long-form binds (docs 6.25): read at every start of the engines, from its saved record.
  {
    const { longBindsWanted } = await import('./system/placementstage.ts');
    const st = new StateStore(db);
    stack.longBinds = () => longBindsWanted((k) => st.get(k));
    const { bindsStartFailed } = await import('./system/placementstage.ts');
    const { offlineNear, MACNET_KEY } = await import('./system/macnet.ts');
    // A start that wrote the long form and failed on a mount: the next start writes the short form (docs 6.25).
    // The VPN not connecting is asked against the Mac's own internet first (a fresh look, 5 s at most, then its record).
    stack.longBindsFailed = async (why) => {
      const now = Date.now();
      let offline = false;
      if (/^vpn_connect_failed\b/.test(why)) {
        await macNetLook?.().catch(() => {});
        offline = offlineNear(st.get<MacNetRecord>(MACNET_KEY), Date.now());
      }
      return bindsStartFailed(st, why, now, offline);
    };
    const { stageOn, PREFS_KEY } = await import('./system/placementstage.ts');
    stack.placementOn = () => stageOn((k) => st.get(k), settings.get()) !== null;
    stack.placementNoted = (o) => st.set(PREFS_KEY, o);
    const { DISKS_KEY, MOUNTS_KEY } = await import('./system/placementstage.ts');
    stack.diskDownloadsNoted = (o, mounted) => {
      st.set(DISKS_KEY, o);
      st.set(MOUNTS_KEY, mounted);
    };
  }
  setQbitLog((m) => app.log.info(m));
  // The start gate (docs 6.25): every start and recheck of a torrent asks whether its disk is there and takes downloads.
  {
    const { setStartGate } = await import('./engines/qbittorrent.ts');
    const { startHoldOf } = await import('./notify/imports.ts');
    const { noteGate } = await import('./engines/startgate.ts');
    const gateState = new StateStore(db);
    const { SEEN_KEY, seenSinceStart } = await import('./stack/diskseen.ts');
    const { lowSpaceHeld } = await import('./system/lowspace.ts');
    setStartGate({
      // A disk's torrents wait until that disk was seen from inside qBittorrent since it last started (A7).
      // Stopped for low space on its disk (system/lowspace.ts, stage (b)): only that machine starts it again.
      hold: (row) => (lowSpaceHeld((k) => gateState.get(k)).has(String(row.hash).toLowerCase()) ? 'low-space' : startHoldOf(row.save_path, settings.get().libraryRoot, undefined, (disk) => seenSinceStart(gateState.get(SEEN_KEY), disk))),
      noted: (r, what) => noteGate(gateState, r, what),
    });
  }
  const discovery = new Discovery(db, settings, secrets, stack, (m) => app.log.info(m));
  const priority = new ManualPriority(stack, new StateStore(db));
  // Which packages this Mac takes: the public ones, or the owner's while a private site is set up here (updater.ts, `packages`).
  const updateStore = new StateStore(db);
  const updater = new Updater(updateStore, undefined, undefined, {
    hasSites: sites().length > 0,
    siteInUse: () => siteInUse({ secrets: secrets.get(), get: (k) => updateStore.get(k) }),
    mark: path.join(DATA_DIR, 'private-packages'),
    // The owner's root on the update server, which the launcher reads from the package (build-release.sh).
    privateRoot: process.env.CINEHARBOR_PACKAGES_ROOT,
  });
  const imports = new ImportWatcher(stack, settings, new StateStore(db));
  // One listener for every scan asked of Plex (new arrivals, a subtitle file added later, titles moved
  // between disks): each folder is written down before Plex is asked and kept until Plex takes it.
  const plexScan = plexRefreshListener(secrets, (m) => app.log.info(m), () => settings.get().libraryRoot, new StateStore(db));
  imports.on(plexScan);
  // A title removed through CineHarbor with its files: Plex is asked to scan its folder (the same owed list),
  // and a removal's note that could not be written is said in the log.
  setRemovalHooks({ scan: scanAfterRemoval(secrets, plexScan), log: (m) => app.log.warn(m) });
  // Scans Plex did not take (not answering, or Core restarted while one waited) are asked for again.
  // English sound by default (plex/sound.ts): the pass looks at new files three minutes after Plex was asked to
  // scan their folders, and at the whole library once a day. It only reads the engines and writes Plex's choice.
  let soundLook = () => {};
  // Given back by buildServer too, so a test can see what the pass is given (the TVs CineHarbor follows).
  let soundPass: import('./plex/sound.ts').SoundPass;
  {
    const { SoundPass, soundOn, setSoundSwitch } = await import('./plex/sound.ts');
    const { soundSettings } = await import('./settings.ts');
    setSoundSwitch(() => soundSettings(settings).english);
    const { onFolderScanned } = await import('./plex/refresher.ts');
    const { PlexClient } = await import('./plex/plex.ts');
    const { toHostPath } = await import('./notify/imports.ts');
    const { viewingHold } = await import('./system/viewing.ts');
    const { nowPlayingOnTvs } = await import('./tv/tvs.ts');
    const sound = (soundPass = new SoundPass({
      state: new StateStore(db),
      enabled: soundOn,
      plex: () => {
        const s = secrets.get();
        return s.plexToken ? new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor') : null;
      },
      engines: () => stack.engines(),
      ready: async () => (await stack.status()).phase === 'ready' && !stack.holds().length,
      watching: () => viewingHold(new StateStore(db), settings),
      libraryRoot: () => settings.get().libraryRoot,
      tvsPlaying: () => nowPlayingOnTvs().keys(),
      hostPath: toHostPath,
      log: (m) => app.log.info(m),
    }));
    onFolderScanned((f) => sound.scanned([f]));
    sound.start();
    soundLook = () => sound.look();
  }
  // Plex's subtitle choices pointing at a file that is gone (plex/stalesubs.ts, docs 8.20): one machine for the flight
  // copies' put back, the plays CineHarbor starts, the folders whose subtitle files changed, and the recent titles.
  {
    const { StaleSubs, stalePlexOf } = await import('./plex/stalesubs.ts');
    const { PlexClient } = await import('./plex/plex.ts');
    const st = new StateStore(db);
    StaleSubs.instance = new StaleSubs({
      get: (k) => st.get(k),
      set: (k, v) => st.set(k, v),
      plex: () => {
        const s = secrets.get();
        return s.plexToken ? stalePlexOf(new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor')) : null;
      },
      held: () => libraryLocked(new StateStore(db)),
      log: (m) => app.log.info(m),
    });
    // Every folder Plex was asked to scan (an import, an upgrade, every writer of a subtitle file through the Hebrew
    // marks' pass, a removal): looked at three minutes later, its titles' files beside the video asked for (8.20).
    const { onFolderScanned } = await import('./plex/refresher.ts');
    const stale = StaleSubs.instance;
    onFolderScanned((f) => stale.wrote(f));
    if (!process.env.NODE_TEST_CONTEXT) {
      const stop = stale.start();
      app.addHook('onClose', async () => stop());
    }
  }
  const rescan = () => void retryPendingScans(secrets, new StateStore(db), (m) => app.log.info(m), () => settings.get().libraryRoot).catch(() => {});
  setTimeout(rescan, 60_000).unref();
  setInterval(rescan, 2 * 60_000).unref();
  const notifier = new Notifier(db, secrets, settings, new StateStore(db), stack, (m) => app.log.info(m), priority);
  // Not awaited: a new arrival waits up to 5 minutes for Plex (for the "Watch in Plex" button).
  imports.on((events) => void notifier.onImports(events).catch(() => {}));
  // Each import read as linked or copied by stat (notify/importlinks.ts): measuring only, before any download is born on
  // another disk. Not awaited: a stat on a sleeping disk waits for it (with a limit).
  {
    const { ImportLinks, importLinks } = await import('./notify/importlinks.ts');
    const { diskTakesDownloadsNow, diskTookDownloadsAt, stageOn } = await import('./system/placementstage.ts');
    const linkState = new StateStore(db);
    const links = new ImportLinks({
      db,
      state: new StateStore(db),
      roots: () => ({ main: settings.get().libraryRoot ?? null, extra: (settings.get().libraryDisks ?? []).map((x) => ({ slug: x.slug, root: x.root })) }),
      log: (m) => app.log.info(m),
      // Stage (b) on: a disk whose downloads are on with both clients open should link its imports (docs 6.24, P3).
      takesDownloads: (slug) => {
        const stage = stageOn((k) => linkState.get(k), settings.get());
        return diskTakesDownloadsNow(settings.get().libraryDisks?.find((x) => x.slug === slug), stage === 'b' || stage === 'c');
      },
      // A download grabbed before its disk took downloads was saved on Main: its copy has a cause (docs 6.24).
      tookDownloadsAt: (slug) => diskTookDownloadsAt(slug, (k) => linkState.get(k)),
      grabbedAt: async (kind, id) => {
        const c = kind === 'tv' ? stack.engines().sonarr : stack.engines().radarr;
        const h = await c.get<{ records?: { eventType?: string; date?: string }[] }>(`/history?downloadId=${encodeURIComponent(id.toUpperCase())}&pageSize=50`, 20_000);
        const at = (h.records ?? []).filter((r) => r.eventType === 'grabbed' && r.date).map((r) => Date.parse(r.date!)).filter((t) => Number.isFinite(t));
        // The first grab of this download: a later grab of the same hash (a re-grab) does not move where it was saved.
        return at.length ? Math.min(...at) : null;
      },
    });
    if (!process.env.NODE_TEST_CONTEXT) importLinks.instance = links;
    imports.on((events) => void links.record(events).catch((err) => app.log.info(`Imports: linked or copied could not be read (${err instanceof Error ? err.message : String(err)})`)));
  }

  // (diskErase is made a little further down; it is only called once requests come.)
  await app.register(apiRoutes, { settings, state: new StateStore(db), erasePending: (m) => diskErase.pendingAt(m) });
  // Which engines are silent right now, for the GET routes a screen reads to draw itself, and for them only.
  const silent = new SilentEngines();
  await app.register(stackRoutes, { stack, secrets, settings, state: new StateStore(db), db, silent, kept, erasePending: (m) => diskErase.pendingAt(m) });
  // The library's reader of the subtitle engine's wanted lists hands each answer to the shadow line (set further down).
  let wantedRead: (kind: 'movie' | 'tv', rows: unknown[]) => void = () => {};
  // "Download all missing" / "Download season" first bring what a download already in the download program has, then
  // search the rest (engines/bringfrom.ts): saved and answered at once, carried on in the background and by the tick.
  const bringSearch = (seriesId: number, season: number | null, o?: { fresh?: boolean }) => {
    void import('./engines/bringfrom.ts')
      .then(({ startBringSearch }) => startBringSearch(bringDeps() as never, seriesId, season, o).done)
      .catch((err: unknown) => app.log.warn(`Bring from a download, then search: failed (${err instanceof Error ? err.message : String(err)})`));
  };
  await app.register(libraryRoutes, { stack, discovery, db, priority, settings, secrets, state: new StateStore(db), wantedRead: (kind, rows) => wantedRead(kind, rows), bringSearch, silent, kept });
  await app.register((await import('./routes/share.ts')).shareRoutes, { stack });
  // "Put each file in its own episode" from the show's page (engines/placeseason.ts): what may refuse a move of library
  // files is set further down, once those machines exist; until then nothing moves.
  let seasonBusy: () => string | null = () => 'engines_not_ready';
  // What may refuse "Count them the same way" (engines/showorder.ts `orderBusyOf`): only a real running job; set further
  // down with the machines it reads (the server answers no request before then).
  let orderBusy: () => string | null = () => null;
  const seasonDeps = (): import('./engines/placeseason.ts').SeasonDeps => ({
    engine: stack.engines().sonarr,
    store: new StateStore(db),
    hostPath: (p) => {
      const root = settings.get().libraryRoot;
      return root ? toHostPathOf(p, root) : null;
    },
    plex: async (show) => {
      const s = secrets.get();
      if (!s.plexToken) return null;
      const { PlexClient, plexShowEpisodes } = await import('./plex/plex.ts');
      return plexShowEpisodes(new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor'), show);
    },
    busy: () => seasonBusy(),
    // A library file with no name that carries a title is told by its size, among the show's torrents' files.
    torrents: async (show) => {
      const { torrentFilesOf } = await import('./engines/placebytitle.ts');
      return torrentFilesOf(stack.engines().qbit as never, show);
    },
    // Written down first (an owed scan), so a restart in between still sends it.
    scan: (folder) => plexScan([{ kind: 'tv', folder, title: '', year: null, episode: null, quality: null, imdbId: null, tmdbId: null, tvdbId: null, poster: null, libraryId: null }], 'placed by title'),
    log: (m) => app.log.info(m),
  });
  // "Download all missing" also looks for a whole-show pack first (engines/packsfirst.ts): the public sites' search (strict:
  // silent sites are not "no pack") and the take of seriespacks.ts, its own category, only the missing episodes' files.
  const bringDeps = () => ({
    ...seasonDeps(),
    showPacks: {
      search: async (show: string, o: { year?: number | null; seriesId: number; season: number }) => (await import('./engines/seriespacks.ts')).searchSeriesPacks(stack, show, { ...o, strict: true, engineMs: 180_000 }),
      take: async (r: import('./engines/seriespacks.ts').PackResult, seriesId: number, show: string, mode: import('./engines/seriespacks.ts').Mode) => (await import('./engines/seriespacks.ts')).takeSeriesPack(stack, new StateStore(db), r, seriesId, show, mode),
    },
    // Before them, a private site's freeleech packs (the owner, 7 Dec 2026): its own search as the show page asks it
    // (namesakes left out), taken as his hand pick of a pack for "only the missing episodes" (the site's own limits, the pause,
    // room on the show's disk, the site's seeding rules). Not connected, set up or paused for the site: not asked. One
    // site per job: a job keeps one note of this step (`bring.searches`), so a second site that offers its packs waits
    // until the job keeps one note per site.
    ...(() => {
      const ask = sites()
        .map((s) => s.freePacks?.({ stack, state: new StateStore(db), secrets, settings, log: (m) => app.log.info(m) }))
        .find((a) => a !== undefined);
      return ask ? { site: ask } : {};
    })(),
  });
  const { toHostPath: toHostPathOf } = await import('./notify/imports.ts');
  await app.register((await import('./routes/manualimport.ts')).manualImportRoutes, {
    stack,
    state: new StateStore(db),
    season: seasonDeps,
    // "Put each file in its own episode" asks Plex's numbering of the show first (no Plex set up: not known).
    plex: async (show) => {
      const s = secrets.get();
      if (!s.plexToken) return null;
      const { PlexClient, plexShowEpisodes } = await import('./plex/plex.ts');
      return plexShowEpisodes(new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor'), show);
    },
  });
  // How Plex numbers a show against the shows engine, the change of a show's episode ordering, and "Check every episode"
  // (engines/numbering.ts, engines/showorder.ts, engines/episodecheck.ts).
  const plexShowAsk = (): import('./engines/numbering.ts').PlexShowAsk | null => {
    const s = secrets.get();
    if (!s.plexToken) return null;
    return async (show) => {
      const { PlexClient, plexShowEpisodes } = await import('./plex/plex.ts');
      return plexShowEpisodes(new PlexClient(s.plexToken!, s.plexClientId ?? 'cineharbor'), show);
    };
  };
  const orderDeps = (): import('./engines/showorder.ts').OrderDeps => ({
    engine: stack.engines().sonarr,
    store: new StateStore(db),
    plex: () => {
      const s = secrets.get();
      if (!s.plexToken) return null;
      const token = s.plexToken;
      const client = async () => {
        const { PlexClient } = await import('./plex/plex.ts');
        return new PlexClient(token, s.plexClientId ?? 'cineharbor');
      };
      return {
        showKey: async (q) => (await import('./plex/plex.ts')).plexShowKey(await client(), q),
        ordering: async (k) => (await client()).showOrdering(k),
        setOrdering: async (k, v) => (await client()).setShowOrdering(k, v),
        refresh: async (k) => (await client()).refreshItem(k),
        leaves: async (k) => (await client()).showLeaves(k),
        setWatched: async (k, w) => (await client()).setWatched(k, w),
        setProgress: async (k, ms) => (await client()).setProgress(k, ms),
      };
    },
    // Nothing changed in Plex while somebody watches or a library job really runs (not the engines starting: Nov 29).
    busy: () => orderBusy(),
    // The marks are given back only while nobody watches (and Plex answers): nothing else holds them.
    watching: () => viewingHoldNow(),
    log: (m) => app.log.info(m),
  });
  await app.register((await import('./routes/numbering.ts')).numberingRoutes, {
    get: () => <T,>(p: string, ms?: number) => stack.engines().sonarr.get<T>(p, ms),
    plex: plexShowAsk,
    order: orderDeps,
    state: new StateStore(db),
    torrents: async (show) => {
      const { torrentFilesOf } = await import('./engines/placebytitle.ts');
      return torrentFilesOf(stack.engines().qbit as never, show);
    },
  });
  await app.register(discoveryRoutes, { discovery, secrets, settings, priority });
  // A subtitle file added later (e.g. translated into Hebrew) shows in Plex only after its folder is scanned.
  // The direction marks of Hebrew subtitle files (routes/submarks.ts, docs 9.22): the machine owns Core's two scans
  // of a title's folder — its Hebrew files made what the stored mode says and then Plex asked, or Plex asked alone
  // (the punctuation trial's own files) — and the whole pass, the round and the sweep behind them.
  const { marksMachine } = await import('./routes/submarks.ts');
  const { countTitles } = await import('./engines/submarks.ts');
  const { oweScan, scanFolderNow } = await import('./plex/refresher.ts');
  const { viewingHold: viewingHoldOf } = await import('./system/viewing.ts');
  const viewingHoldNow = () => viewingHoldOf(new StateStore(db), settings);
  // The count of subtitle downloads per site and day (engines/sitecount.ts, docs 9.23): read only. It takes the pages
  // of the engine's history the sweep below reads, and asks itself only what the sweep did not read lately.
  const { siteCounter } = await import('./engines/sitecount.ts');
  const siteCount = siteCounter({
    store: new StateStore(db),
    bazarr: () => stack.bazarr(),
    enginesReady: async () => stack.statusOver({ dockerRunning: true, containers: [] }).phase === 'ready',
    stopped: () => !!new StateStore(db).get<boolean>('migrate.bazarrStopped') || stack.holds().length > 0,
    log: (m) => app.log.warn(m),
  });
  // The shadow line of subtitles (engines/subline.ts, docs 9.25): a trial that asks the sites nothing and changes
  // nothing. It takes the wanted lists the library's reader gets, and the imports as the import watcher hands them over.
  const { shadowLine } = await import('./engines/subline.ts');
  const subLine = shadowLine({
    store: new StateStore(db),
    bazarr: () => stack.bazarr(),
    enginesReady: async () => stack.statusOver({ dockerRunning: true, containers: [] }).phase === 'ready',
    stopped: () => !!new StateStore(db).get<boolean>('migrate.bazarrStopped') || stack.holds().length > 0,
    log: (m) => app.log.warn(m),
  });
  imports.on((events) => subLine.arrive(events));
  wantedRead = (kind, rows) => subLine.take(kind, rows, Date.now());
  let stopSiteCount = () => {};
  let stopSubLine = () => {};
  app.addHook('onReady', async () => {
    stopSiteCount = siteCount.start();
    stopSubLine = subLine.start();
  });
  app.addHook('onClose', async () => {
    stopSiteCount();
    stopSubLine();
  });
  const marks = marksMachine({
    app,
    store: new StateStore(db),
    bazarr: () => stack.bazarr(),
    historyRead: (kind, rows) => siteCount.take(kind, rows, Date.now()),
    // Subtitles stopped on purpose (the library copy's own stop, or any hold of the engines), or the library locked
    // (a move, a disk switch, Stop everything, a disk taken away or being erased, titles moving between disks).
    stopped: () => {
      const st = new StateStore(db);
      if (st.get<boolean>('migrate.bazarrStopped') || stack.holds().length) return 'stopped';
      return libraryLocked(st) || libraryDisks.movesRunning() ? 'locked' : null;
    },
    // Core's own phase, laid over nothing: asked before every folder of a sweep, it must not ask Docker each time.
    enginesReady: async () => stack.statusOver({ dockerRunning: true, containers: [] }).phase === 'ready',
    // Viewing mode's hold; and, whatever Viewing mode is set to, anything a player plays through Plex right now: a
    // file is not rewritten under a viewing. No Plex connected: nothing plays through it. No answer: it cannot be told.
    watching: async () => {
      if (viewingHoldNow()) return true;
      const s = secrets.get();
      if (!s.plexToken) return false;
      const { PlexClient } = await import('./plex/plex.ts');
      const { playingTitles } = await import('./tv/remote.ts');
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), 10_000)));
      const playing = await Promise.race([playingTitles(new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor'), new StateStore(db), null).catch(() => null), late]).finally(() => clearTimeout(timer));
      return playing ? playing.length > 0 : null;
    },
    // What plays now, as video files on the Mac: only the folder of what plays waits for the viewing to end.
    playing: async () => {
      const s = secrets.get();
      if (!s.plexToken) return [];
      const { PlexClient } = await import('./plex/plex.ts');
      const { playingTitles } = await import('./tv/remote.ts');
      const { playingFiles } = await import('./plex/playingfiles.ts');
      const plex = new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor');
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), 15_000)));
      const read = (async () => {
        const playing = await playingTitles(plex, new StateStore(db), null);
        return playingFiles((p) => plex.raw(p), playing.map((x) => x.ratingKey));
      })().catch(() => null);
      return Promise.race([read, late]).finally(() => clearTimeout(timer));
    },
    there: (containerFolder) => folderThereOnMac(containerFolder, settings.get().libraryRoot),
    hostPath: (containerPath) => {
      const root = settings.get().libraryRoot;
      return root ? toHostPath(containerPath, root) : null;
    },
    // The library's folders as the settings name them: only under their Movies and TV folders is a subtitle file touched.
    roots: () => [settings.get().libraryRoot, ...(settings.get().libraryDisks ?? []).map((d) => d.root)].filter((r): r is string => !!r),
    // How many films the films' engine holds with a file, and how many shows the shows' engine holds with at least one
    // (the subtitle engine lists only those): for a subtitle engine whose list of a kind is empty or far shorter. Each
    // asked by itself, null for the one that did not answer.
    titles: async () => {
      const e = stack.engines();
      return countTitles(e.radarr.get<unknown[]>('/movie', 30_000), e.sonarr.get<unknown[]>('/series', 30_000));
    },
    // The timing machine's answers, given back by the subtitle routes once they are registered (just below).
    timing: () => subtitleParts.timing,
    oweScan: (folder) => oweScan(new StateStore(db), folder),
    askPlex: (kind, folder) => plexScan([{ kind, folder, title: '', year: null, episode: null, quality: null, imdbId: null, tmdbId: null, tvdbId: null, poster: null, libraryId: null }]),
    scanNow: (kind, folder) => scanFolderNow(secrets, kind, folder),
    log: (m) => app.log.info(m),
  });
  // The offline copies' own answer to a changed subtitle file (given below, once they are made; nothing before that).
  let offlineSubsChanged: { subsChangedIn: (hostFolder: string) => number } | null = null;
  const subtitleParts: import('./routes/subtitles.ts').TranslateParts = {
    // Whether the disk of a title's folder (as the engines see it) is there on the Mac; no library folder set:
    // it cannot be told, and nothing is written there.
    folderThere: (containerFolder) => folderThereOnMac(containerFolder, settings.get().libraryRoot),
    // Whether that folder is on a disk of the library's list at all (the trial lets go of a record on a disk that left it).
    inLibrary: (containerFolder) => folderInLibrary(containerFolder, settings.get().libraryRoot),
    // The same place as the Mac names it (the punctuation trial writes its files there itself).
    hostPath: (containerPath) => {
      const root = settings.get().libraryRoot;
      return root ? toHostPath(containerPath, root) : null;
    },
    // Viewing mode's own answer, as the other heavy jobs ask it (a re-time to the sound reads the whole video).
    watching: () => viewingHoldNow(),
    // The Hebrew and English .srt files beside a video, read from its folder on the Mac: the timing of a file the
    // subtitle engine does not list. A video under no library folder, or a disk that is away: not known.
    beside: async (video) => {
      const root = settings.get().libraryRoot;
      if (!root || !folderInLibrary(video, root)) return null;
      return (await import('./engines/subbeside.ts')).readBeside(toHostPath(video, root));
    },
    // Reading picture subtitles as text (routes/subocr.ts): its work folder is inside the subtitle engine's own folder,
    // so the engine's ffmpeg writes the picture track there and the reader's container reads it, all on the Mac's disk.
    ocr: {
      root: path.join((await import('./stack/layout.ts')).configDir('bazarr'), 'cineharbor-ocr'),
      containerRoot: '/config/cineharbor-ocr',
      docker: async (args, limitMs) => (await import('./stack/docker.ts')).docker(args, undefined, limitMs),
    },
  };
  await app.register(subtitleRoutes, {
    stack,
    secrets,
    state: new StateStore(db),
    // Every change of a subtitle file through CineHarbor ends here: the folder is tidied and scanned, and the offline
    // copies of that folder look at their subtitle files now (offline/subschanged.ts).
    scanFolder: (await import('./offline/subschanged.ts')).scanAndTellCopies({
      scan: (kind, folder, writerDone) => marks.fixAndScan(kind, folder, false, false, writerDone),
      libraryRoot: () => settings.get().libraryRoot,
      toHost: toHostPath,
      copies: () => offlineSubsChanged,
      log: (m) => app.log.info(m),
    }),
    lookFolder: (kind, folder) => marks.look(kind, folder),
    askPlexScan: (kind, folder) => marks.scanOnly(kind, folder),
    refreshFolder: async (kind, folder) => {
      const s = secrets.get();
      const root = settings.get().libraryRoot;
      if (!s.plexToken || !root) return;
      const { PlexClient } = await import('./plex/plex.ts');
      const { toHostPath } = await import('./notify/imports.ts');
      const { refreshItemsInFolder } = await import('./plex/refreshfolder.ts');
      const host = toHostPath(folder, root);
      const n = await refreshItemsInFolder(new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor'), kind, host);
      app.log.info(`Subtitles: Plex asked to read again ${n} title(s) of the folder after a delete`);
    },
    parts: subtitleParts,
  });
  // Library disks: the main one and any others (their paths in the engines map back to the Mac).
  const { registerLibraryDisks } = await import('./notify/imports.ts');
  registerLibraryDisks(() => settings.get().libraryDisks ?? []);
  const { LibraryDisks } = await import('./system/librarydisks.ts');
  const libraryDisks = new LibraryDisks(settings, stack, new StateStore(db), (m) => app.log.info(m), {
    ensure: async () => {
      await app.inject({ method: 'POST', url: '/api/plex/libraries' });
    },
    scan: async (kind, hostFolders) => {
      await plexScan(hostFolders.map((folder) => ({ kind, folder, title: '', year: null, episode: null, quality: null, imdbId: null, tmdbId: null, tvdbId: null, poster: null, libraryId: null })));
    },
  });
  (await import('./engines/library.ts')).setNewItemsRoot((kind, origin) => libraryDisks.newItemsHome(kind, origin));
  // "Automatic" passes over a disk that a disk-health warning stands for (the signs shown on Home; none off a Mac).
  const { diskLog } = await import('./system/disklog.ts');
  libraryDisks.warnedDisks = () => (diskLog.instance?.signItems() ?? []).flatMap((i) => [i.params?.disk, i.params?.other]).filter((n): n is string => typeof n === 'string');
  setInterval(() => void libraryDisks.checkMoves().catch(() => {}), 60_000).unref();
  // Stage (b): room on its disk before any private take (engines/roomcheck.ts). Before stage (b): every take goes ahead.
  {
    const { setRoomCheck, judgeRoom, reservedOn, noteRoomRefusal } = await import('./engines/roomcheck.ts');
    type RoomRow = import('./engines/roomcheck.ts').RoomRow;
    const { volumeMounted, withLimit } = await import('./system/disks.ts');
    const { diskOfContainerPath } = await import('./notify/imports.ts');
    const { listTellsNothing } = await import('./system/quietall.ts');
    const memoryOf = (state: StateStore) => duty().memory(state);
    const fsp = (await import('node:fs')).promises;
    setRoomCheck(async (disk, bytes) => {
      if (!libraryDisks.placementOpen()) return { ok: true };
      const st = settings.get();
      const extra = st.libraryDisks?.find((x) => x.slug === disk);
      const root = disk === 'main' ? st.libraryRoot : extra?.root;
      const name = disk === 'main' ? (/^\/Volumes\/([^/]+)/.exec(st.libraryRoot ?? '')?.[1] ?? 'Main') : (extra?.name ?? disk);
      const mounted = !!root && volumeMounted(root);
      const space = mounted
        ? await withLimit(fsp.statfs(root!), 30_000)
            .then((x) => ({ size: x.blocks * x.bsize, free: x.bavail * x.bsize }))
            .catch(() => null)
        : null;
      const list = (await stack.engines().qbit.torrents(30_000).catch(() => null)) as (import('./system/quietall.ts').QuietRow & RoomRow)[] | null;
      const reserved = reservedOn(list, disk, { diskOf: diskOfContainerPath, tellsNothing: (l) => listTellsNothing(l, memoryOf(new StateStore(db)), Date.now()) });
      const answer = judgeRoom(name, bytes, { mounted, space, reserved });
      // Every refusal is written down with why (State now, the report): 7 Dec 2026, one could not be explained.
      if (!answer.ok) noteRoomRefusal(new StateStore(db), answer, bytes);
      return answer;
    }, () => libraryDisks.placementOpen());
  }
  // Stage (b): low space per disk (system/lowspace.ts), and Discovery's pause by the room placement finds (system/space.ts).
  {
    (await import('./system/space.ts')).setStageBRoom(() => libraryDisks.roomForNew());
    const { DiskLowSpace, spaceOf } = await import('./system/lowspace.ts');
    const { volumeMounted } = await import('./system/disks.ts');
    const { diskOfContainerPath } = await import('./notify/imports.ts');
    const memoryOf = (state: StateStore) => duty().memory(state);
    const low = new DiskLowSpace({
      state: new StateStore(db),
      open: () => libraryDisks.placementOpen(),
      disks: () => {
        const st = settings.get();
        return [...(st.libraryRoot ? [{ disk: 'main', root: st.libraryRoot }] : []), ...(st.libraryDisks ?? []).filter((x) => (x.downloads ?? 'off') !== 'off').map((x) => ({ disk: x.slug, root: x.root }))];
      },
      mounted: volumeMounted,
      space: (root) => spaceOf(root),
      diskOf: diskOfContainerPath,
      qbit: () => stack.engines().qbit as never,
      seedMemory: () => memoryOf(new StateStore(db)),
      // What it stopped waits while downloads are paused, the engines are held or Stop everything runs.
      quiet: () => {
        const st = new StateStore(db);
        const all = st.get<{ phase?: string }>('quiet.all')?.phase;
        return st.get<{ at?: string }>('downloads.paused')?.at ? 'downloads are paused' : stack.holds().length ? 'the engines are held' : all && all !== 'idle' ? 'Stop everything runs' : null;
      },
      log: (m) => app.log.info(m),
    });
    if (!process.env.NODE_TEST_CONTEXT) low.start();
  }
  // Stage (b): a hand pick of a title on a disk whose clients are open lands on that disk (the site's hand pick).
  {
    const { diskTakesTitlesNow, STAGE_B_KEY } = await import('./system/placementstage.ts');
    const st = new StateStore(db);
    (await import('./engines/disklist.ts')).setDiskTakesTitles((slug) => diskTakesTitlesNow(settings.get().libraryDisks?.find((x) => x.slug === slug), st.get(STAGE_B_KEY), libraryDisks.placementOpen()));
  }
  // Stage (b) of the disk placement: a title's disk tag follows its folder, every hour and after each move (docs 6.25).
  {
    const { TagRepair } = await import('./system/tagrepair.ts');
    const { diskOfContainerPath } = await import('./notify/imports.ts');
    const repair = new TagRepair({
      radarr: () => stack.engines().radarr as never,
      sonarr: () => stack.engines().sonarr as never,
      state: new StateStore(db),
      open: () => libraryDisks.placementOpen(),
      moving: () => libraryDisks.movesRunning(),
      diskOf: diskOfContainerPath,
      tagged: (slug) => (settings.get().libraryDisks?.find((x) => x.slug === slug)?.downloads ?? 'off') !== 'off',
      log: (m) => app.log.info(m),
    });
    libraryDisks.onMoveEnded = () => void repair.run().catch((err) => app.log.info(`Placement: the tag repair failed (${err instanceof Error ? err.message : String(err)})`));
    if (!process.env.NODE_TEST_CONTEXT) repair.start();
  }
  // What plays now, for a move of a title that plays: it waits until that viewing ends. No Plex connected: nothing
  // plays through it (as for the file-name fix above). Plex that did not answer: it cannot be told (null), and the
  // move waits. A title's page needs the engines (which film, which show).
  libraryDisks.playingNow = async () => {
    const s = secrets.get();
    if (!s.plexToken) return [];
    const { PlexClient } = await import('./plex/plex.ts');
    const { playingTitles } = await import('./tv/remote.ts');
    return playingTitles(new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor'), new StateStore(db), stack.engines()).catch(() => null);
  };
  // Every minute: a move that waited for its title's viewing starts two minutes after the viewing ended.
  setInterval(() => void libraryDisks.checkWaits().catch((err) => app.log.info(`Library disks: the moves that wait for a viewing could not be looked at (${err instanceof Error ? err.message : err})`)), 60_000).unref();
  // A disk disconnect that a restart cut off is carried on (what goes wrong is kept for the screen).
  void libraryDisks.resume().catch(() => {});
  // Core's own move-all (and its cancel), one title at a time: a round every half minute carries on from the saved
  // queue (also right after a restart), and the move's grab hold looks at the engines' queues as often.
  {
    const say = (what: string) => (err: unknown) => app.log.info(`Library disks: ${what} (${err instanceof Error ? err.message : err})`);
    setTimeout(() => void libraryDisks.queue.tick().catch(say("the move's round failed")), 15_000).unref();
    setInterval(() => void libraryDisks.queue.tick().catch(say("the move's round failed")), 30_000).unref();
    setInterval(() => void libraryDisks.queue.guard().catch(say("the move's look at new downloads failed")), 30_000).unref();
  }
  setInterval(() => void stack.checkDisks().catch(() => {}), 60_000).unref();
  // A disk not seen from inside the download program is looked at again every 30 minutes (docs 6.25, stack/diskseen.ts).
  setInterval(() => void stack.lookAgainNotSeen().catch(() => {}), 60_000).unref();
  // A marker that keeps macOS from indexing the external disks (no password needed); new disks too.
  {
    const mark = async () => {
      const added = await (await import('./system/spotlight.ts')).markNoIndex().catch(() => [] as string[]);
      if (added.length) app.log.info(`Asked macOS not to index: ${added.join(', ')}`);
    };
    setTimeout(() => void mark(), 20_000).unref();
    setInterval(() => void mark(), 10 * 60_000).unref();
  }
  const { diskRoutes } = await import('./routes/disks.ts');
  // (afterViewing, the waiting list, is made a little further down; it is only called once requests come.)
  // The disk erase (system/diskerase.ts): everything it asks of the rest of the app is handed in here. The engines,
  // Plex, Organize, Stop everything and the updater are made further down; they are only reached once requests come.
  const { DiskErase } = await import('./system/diskerase.ts');
  const diskErase = new DiskErase(
    new StateStore(db),
    {
      settings: () => settings.get(),
      filed: () => stack.rememberedDisks(),
      holds: () => stack.holds(),
      // Read with no wait (the stored phase of this run), not through the status that asks docker.
      engines: () => ({ phase: (stack as unknown as { phase: string }).phase, busy: stack.applying() }),
      quietWorking: () => (quiet as unknown as { working: 'stopping' | 'starting' | null }).working,
      disksBusy: () => libraryDisks.busyNow(),
      movesRunning: () => libraryDisks.movesRunning(),
      updateBusy: () => (updater as unknown as { running: boolean }).running,
      organize: { phase: () => organizer.status().phase, onDisk: (m) => organizer.onDisk(m), forget: (m) => organizer.forget(m) },
      torrents: async () => {
        const root = settings.get().libraryRoot ?? '';
        const all = (await stack.engines().qbit.torrents()) as unknown as { hash: string; name?: string; tracker?: string; save_path?: string; content_path?: string; download_path?: string }[];
        if (!Array.isArray(all)) throw new Error('not a list');
        return all.map((t) => ({ hash: t.hash, name: t.name ?? t.hash, tracker: t.tracker, paths: [t.save_path, t.content_path, t.download_path].filter((p): p is string => !!p).map((p) => toHostPath(p, root)) }));
      },
      // A private site's download, by its own trackers (every installed site asked; none: no torrent is a site's).
      isSite: (t) => fromSite(stack.engines().qbit, t),
      rootFolders: async () => {
        const root = settings.get().libraryRoot ?? '';
        const e = stack.engines();
        const lists = await Promise.all([e.radarr.get<{ path: string }[]>('/rootfolder', 30_000), e.sonarr.get<{ path: string }[]>('/rootfolder', 30_000)]);
        if (!lists.every(Array.isArray)) throw new Error('not a list');
        return lists.flat().map((r) => toHostPath(r.path.replace(/\/$/, ''), root));
      },
      plexFolders: async () => {
        const st = secrets.get();
        if (!st.plexToken) return null;
        const { PlexClient } = await import('./plex/plex.ts');
        return (await new PlexClient(st.plexToken, st.plexClientId ?? 'cineharbor').sections()).flatMap((x) => x.locations);
      },
      plexDrop: async (pick, opts) => {
        const st = secrets.get();
        if (!st.plexToken) return null;
        const { PlexClient } = await import('./plex/plex.ts');
        const { dropFolders } = await import('./plex/dropfolders.ts');
        return dropFolders(new PlexClient(st.plexToken, st.plexClientId ?? 'cineharbor'), pick, opts);
      },
      compose: () => {
        try {
          const file = JSON.parse(fs.readFileSync(COMPOSE_FILE, 'utf8')) as { services?: Record<string, { container_name?: string; volumes?: string[] }> };
          const services = Object.entries(file.services ?? {});
          if (!services.length) return null;
          return { containers: services.map(([name, x]) => x.container_name ?? `cineharbor-${name}`), binds: services.flatMap(([, x]) => (x.volumes ?? []).map((v) => String(v).split(':')[0])).filter((v) => v.startsWith('/')) };
        } catch {
          return null;
        }
      },
      // Whatever something that runs is kept in: the app's data and backups, the engines' folders, the folder Core runs
      // from and the updater's, Plex's data, and the container program's own.
      appFolders: () => {
        const home = os.homedir();
        return [
          DATA_DIR,
          STACK_DIR,
          path.join(STACK_DIR, 'config'),
          BACKUP_DIR,
          import.meta.dirname,
          PUBLIC_DIR,
          process.env.CINEHARBOR_APP_DIR ?? path.join(home, 'Library', 'Application Support', 'CineHarbor', 'app'),
          path.join(home, 'Library', 'Application Support', 'Plex Media Server'),
          path.join(home, '.orbstack'),
          path.join(home, 'OrbStack'),
          path.join(home, 'Library', 'Group Containers', 'HUAQ24HBR6.dev.orbstack'),
          path.join(home, 'Library', 'Containers', 'com.docker.docker'),
          path.join(home, '.docker'),
          '/Applications',
        ];
      },
      locked: () => libraryLocked(new StateStore(db)),
    },
    (m) => app.log.info(m),
  );
  libraryDisks.eraseNotes = () => diskErase.freshNotes();
  libraryDisks.erasePending = (mount) => diskErase.pendingAt(mount);
  // A Plex library folder on a disk that no longer exists: found, offered on the card, removed on the owner's tap.
  const { GoneFolders } = await import('./plex/gonefolders.ts');
  const { PlexClient: PlexClientForGone } = await import('./plex/plex.ts');
  const { volumeMounted } = await import('./system/disks.ts');
  const goneFolders = new GoneFolders({
    plex: () => {
      const s = secrets.get();
      return s.plexToken ? new PlexClientForGone(s.plexToken, s.plexClientId ?? 'cineharbor') : null;
    },
    libraryRoots: () => {
      const st = settings.get();
      return [...(st.libraryRoot ? [st.libraryRoot] : []), ...(st.libraryDisks ?? []).map((d) => d.root)];
    },
    remembered: () => stack.rememberedDisks(),
    volumes: async () => (await import('./system/disks.ts')).readDiskList(),
    mounted: (p) => volumeMounted(p),
    state: new StateStore(db),
    log: (m) => app.log.info(m),
    renaming: () => renameBusyOf(new StateStore(db)),
  });
  goneFolders.resume();
  // Removing a library disk takes its folders out of Plex too (plex/dropfolders.ts).
  libraryDisks.plexFolders = () => {
    const s = secrets.get();
    return s.plexToken ? new PlexClientForGone(s.plexToken, s.plexClientId ?? 'cineharbor') : null;
  };
  (await import('./plex/gonefolders.ts')).goneFolders.instance = goneFolders;
  // A library disk's rename from the app (system/diskrename.ts): everything it asks of the rest of Core is handed in
  // here. Organize, the updater and the library move are made further down; they are only reached once requests come.
  const { DiskRename, renameBusy, diskutilRename, volumeFacts } = await import('./system/diskrename.ts');
  const renaming = () => renameBusy(new StateStore(db));
  (await import('./plex/dropfolders.ts')).dropGate.renaming = renaming;
  const renamePlex = () => {
    const s = secrets.get();
    return s.plexToken ? new PlexClientForGone(s.plexToken, s.plexClientId ?? 'cineharbor') : null;
  };
  const rename = new DiskRename({
    state: new StateStore(db),
    settings,
    db,
    dataDir: DATA_DIR,
    stackDir: (await import('./stack/layout.ts')).STACK_DIR,
    remembered: () => stack.rememberedDisks(),
    facts: (id) => volumeFacts(id),
    renameVolume: (uuid, name) => diskutilRename(uuid, name),
    diskList: async () => (await import('./system/disks.ts')).readDiskList(),
    namesTaken: async (listed) => {
      const d = await import('./system/disks.ts');
      return d.namesTaken(listed, await d.listDisks().catch(() => []));
    },
    mounted: (p) => volumeMounted(p),
    isFolder: (p) => fs.existsSync(p),
    fileExists: (p) => fs.existsSync(p),
    hold: (r) => stack.hold(r),
    release: (r) => stack.release(r),
    holds: () => stack.holds(),
    engines: async () => {
      const st = await stack.status();
      return { phase: st.phase, error: st.error };
    },
    // Docker's own list, read now (never a view from before the stop): no answer is null, not "stopped" (rule 6).
    containers: async () => {
      const { composePs } = await import('./stack/docker.ts');
      const { COMPOSE_FILE } = await import('./stack/layout.ts');
      return composePs(COMPOSE_FILE, 20_000).catch(() => null);
    },
    torrents: async () => (await stack.engines().qbit.torrents(60_000).catch(() => null)) as never,
    recheck: async (h) => await stack.engines().qbit.recheck(h),
    startTorrents: async (h) => void (await stack.engines().qbit.startTorrents(h)),
    // Sonarr or Radarr importing, or about to: a file moves into the library under the old path.
    importing: async () => {
      const e = stack.engines();
      let any = false;
      for (const c of [e.sonarr, e.radarr]) {
        const q = await c.get<{ records?: { trackedDownloadState?: string }[] }>('/queue?pageSize=1000', 60_000).catch(() => null);
        if (!q) return null;
        const recs = q.records ?? [];
        if (importsNow(recs)) {
          any = true;
          app.log.info(`Disk rename: ${recs.filter((r) => r.trackedDownloadState === 'importing').length} download(s) being put into the library now`);
        }
      }
      return any || !!new StateStore(db).get<{ running?: boolean }>('imports.manual')?.running;
    },
    viewing: () => viewingHoldNow(),
    organizeBusy: () => ['scanning', 'identifying', 'applying'].includes(organizer.status().phase),
    movesBusy: () => libraryDisks.movesRunning() || !!libraryDisks.queue.active() || libraryDisks.moveWaits().waiting.length > 0,
    eraseBusy: () => (eraseActive(new StateStore(db)) ? 'erase_running' : (new StateStore(db).get<unknown[]>('disks.erasePending') ?? []).length ? 'erase_pending' : null),
    updating: () => ['downloading', 'installing', 'restarting'].includes(updater.status().state),
    onTrial: () => updater.onTrial(),
    plex: renamePlex,
    plexLink: async () => {
      const n = await stack.engines().radarr.get<{ name?: string; fields?: { name: string; value?: unknown }[] }[]>('/notification', 20_000).catch(() => null);
      const v = n?.find((x) => x.name === 'CineHarbor Plex')?.fields?.find((f) => f.name === 'mapTo')?.value;
      return typeof v === 'string' ? v : null;
    },
    plexRelink: async () => {
      const token = secrets.get().plexToken;
      const root = settings.get().libraryRoot;
      if (!token || !root) return;
      const { provisionPlexConnection } = await import('./engines/provision.ts');
      const e = stack.engines();
      await provisionPlexConnection(e.radarr, 'movies', { token, libraryRoot: root });
      await provisionPlexConnection(e.sonarr, 'tv', { token, libraryRoot: root });
    },
    dropFolders: async (pick) => {
      const p = renamePlex();
      if (!p) return { outcome: 'none', removed: [], left: [] };
      const { dropFolders } = await import('./plex/dropfolders.ts');
      return dropFolders(p, pick, { owner: 'rename' });
    },
    // The same exit an update uses (index.ts ends Core on SIGTERM through system/shutdown.ts); launchd starts it again.
    exit: () => void process.kill(process.pid, 'SIGTERM'),
    notify: (t) => void notifier.send(settings.get().language === 'en' ? t.en : t.he).catch(() => {}),
    log: (m) => app.log.info(m),
  });
  await app.register(diskRoutes, { disks: libraryDisks, state: new StateStore(db), holdForViewing: (e) => afterViewing.hold(e), erase: diskErase, kept, gone: goneFolders, rename });
  // Google retires translation models; the one chosen when the key was saved is checked again once a day.
  // A newer one is stored and marked as owed to Bazarr (Self-heal sends it when the engines are ready).
  const renewModel = () =>
    void import('./engines/gemini.ts')
      .then((m) => m.renewGeminiModelDaily(secrets, new StateStore(db)))
      .then((model) => {
        if (!model) return;
        stack.subtitlesPending = true;
        app.log.info(`Translation: the model was renewed to ${model}`);
      })
      .catch(() => {});
  setTimeout(renewModel, 5 * 60_000).unref();
  setInterval(renewModel, 3_600_000).unref();
  await app.register(updateRoutes, { updater });
  // Plex kept running (system/plexkeeper.ts): started at Core's start and every minute when it is not running and
  // nothing quit it on purpose; a link that finds Plex down asks it at once.
  const { PlexKeeper } = await import('./system/plexkeeper.ts');
  const { plexRunning: plexProcessRuns, startPlex: openPlex } = await import('./system/plexapp.ts');
  const plexKeeper = new PlexKeeper({ state: new StateStore(db), running: plexProcessRuns, start: openPlex, linked: () => !!secrets.get().plexToken, log: (m) => app.log.info(m) });
  if (!process.env.NODE_TEST_CONTEXT) {
    plexKeeper.start();
    app.addHook('onClose', async () => plexKeeper.stop());
  }
  // The Mac's own internet (system/macnet.ts), asked from Core outside the engines' host every minute: a drop of the
  // access from outside home or of the VPN can then be told as the house's internet or only the host's network.
  if (!process.env.NODE_TEST_CONTEXT) {
    const { MacNet, MACNET_EVERY_MS } = await import('./system/macnet.ts');
    const netState = new StateStore(db);
    const macNet = new MacNet({
      get: (k) => netState.get(k),
      set: (k, v) => netState.set(k, v),
      answers: async (url, limitMs) => {
        try {
          // Any answer counts; only no answer is a failure. Nothing is sent but the request itself.
          await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(limitMs) });
          return true;
        } catch {
          return false;
        }
      },
    });
    macNetLook = () => macNet.look();
    const netTimer = setInterval(() => void macNet.look().catch(() => {}), MACNET_EVERY_MS);
    netTimer.unref();
    app.addHook('onClose', async () => clearInterval(netTimer));
  }
  // The engines' host's network freezes (stack/netstalls.ts), each with the download speed just before it.
  if (!process.env.NODE_TEST_CONTEXT) {
    const { NetStalls, STALLS_EVERY_MS } = await import('./stack/netstalls.ts');
    const stallState = new StateStore(db);
    const { HOSTS, chosenHostId } = await import('./stack/hosts.ts');
    const stalls = new NetStalls({
      get: (k) => stallState.get(k),
      set: (k, v) => stallState.set(k, v),
      host: chosenHostId,
      readLog: async (offset, host) => {
        // The chosen host's own log. At most 512 KB from where it was read up to: what is older is skipped, never read whole.
        const hostLog = HOSTS[host].logFile;
        const st = await fs.promises.stat(hostLog).catch(() => null);
        if (!st) return null;
        const from = Math.max(Math.min(offset, st.size), st.size - 512 * 1024);
        const fh = await fs.promises.open(hostLog, 'r');
        try {
          const buf = Buffer.alloc(st.size - from);
          await fh.read(buf, 0, buf.length, from);
          return { text: buf.toString('utf8'), size: st.size };
        } finally {
          await fh.close();
        }
      },
      speed: async () => {
        const t = (await stack.engines().qbit.transferInfo(3_000).catch(() => null)) as { dl_info_speed?: number; up_info_speed?: number } | null;
        return t && typeof t.dl_info_speed === 'number' ? { dl: t.dl_info_speed, up: t.up_info_speed ?? 0 } : null;
      },
    });
    const stallTimer = setInterval(() => void stalls.look().catch(() => {}), STALLS_EVERY_MS);
    stallTimer.unref();
    app.addHook('onClose', async () => clearInterval(stallTimer));
  }
  // Offline copies for a flight, step 0 (offline/probe.ts): one measure of Plex's conversion to a smaller copy, made
  // once while nobody watches and nothing holds the Mac's heavy work; looked at every ten minutes until it is made.
  if (!process.env.NODE_TEST_CONTEXT) {
    const { OfflineProbe } = await import('./offline/probe.ts');
    const { nobodyWatching } = await import('./system/viewing.ts');
    const { PLEX_LOCAL, PlexClient } = await import('./plex/plex.ts');
    const { VERSION: probeVersion } = await import('./config.ts');
    const probeState = new StateStore(db);
    const plexHeaders = (client: string) => ({ 'X-Plex-Token': secrets.get().plexToken ?? '', 'X-Plex-Client-Identifier': client, 'X-Plex-Product': 'CineHarbor', Accept: '*/*' });
    const plexGet = async (path: string, client: string, limitMs: number) => {
      const res = await fetch(`${PLEX_LOCAL}${path}`, { headers: plexHeaders(client), signal: AbortSignal.timeout(limitMs) });
      if (!res.ok) throw new Error(`Plex answered ${res.status}`);
      return res;
    };
    const plexApi = () => {
      const t = secrets.get();
      return t.plexToken ? new PlexClient(t.plexToken, t.plexClientId ?? 'cineharbor') : null;
    };
    type Meta = { ratingKey?: unknown; duration?: unknown; Media?: { videoResolution?: unknown; videoCodec?: unknown }[] };
    const probe = new OfflineProbe(
      {
        get: (k) => probeState.get(k),
        set: (k, v) => probeState.set(k, v),
        free: () => {
          const quiet = probeState.get<{ phase?: string }>('quiet.all')?.phase;
          const mig = probeState.get<{ phase?: string; engineHold?: boolean }>('migrate');
          return !!secrets.get().plexToken && nobodyWatching(probeState) && (!quiet || quiet === 'idle') && !mig?.engineHold && !['copying', 'switching'].includes(mig?.phase ?? '');
        },
        film: async () => {
          const plex = plexApi();
          if (!plex) return null;
          const movies = (await plex.sections()).filter((x) => x.type === 'movie');
          const all: Meta[] = [];
          for (const sec of movies) {
            const r = await plex.raw<{ MediaContainer?: { Metadata?: Meta[] } }>(`/library/sections/${sec.key}/all?type=1&sort=addedAt:desc&X-Plex-Container-Start=0&X-Plex-Container-Size=40`);
            all.push(...(r.MediaContainer?.Metadata ?? []));
          }
          // The hardest case first: a 4K film (the owner's library is mostly 4K), else the newest.
          const m = all.find((x) => String(x.Media?.[0]?.videoResolution ?? '').toLowerCase() === '4k') ?? all[0];
          if (!m || m.ratingKey == null) return null;
          return { ratingKey: String(m.ratingKey), resolution: String(m.Media?.[0]?.videoResolution ?? '?'), codec: String(m.Media?.[0]?.videoCodec ?? '?'), durationSec: Math.round(Number(m.duration ?? 0) / 1000) };
        },
        text: async (path, client, limitMs) => (await plexGet(path, client, limitMs)).text(),
        bytes: async (path, client, limitMs) => {
          const res = await plexGet(path, client, limitMs);
          let n = 0;
          if (res.body) for await (const chunk of res.body as AsyncIterable<Uint8Array>) n += chunk.length;
          return n;
        },
        cpu: async () => {
          const { execFile } = await import('node:child_process');
          const out = await new Promise<string>((resolve) => execFile('/bin/ps', ['-A', '-o', '%cpu=,comm='], { timeout: 5000 }, (_e, so) => resolve(String(so ?? ''))));
          const lines = out.split('\n').filter((l) => /Plex Transcoder/.test(l));
          return lines.length ? lines.reduce((a, l) => a + (Number(l.trim().split(/\s+/)[0]) || 0), 0) : null;
        },
        hwFull: async (session) => {
          const r = await plexApi()?.raw<{ MediaContainer?: { TranscodeSession?: { key?: unknown; transcodeHwFullPipeline?: unknown }[] } }>('/transcode/sessions');
          const t = (r?.MediaContainer?.TranscodeSession ?? []).find((x) => String(x.key ?? '').includes(session));
          const v = t?.transcodeHwFullPipeline;
          return v === undefined || v === null ? null : v === true || v === 1 || v === '1' || v === 'true';
        },
        stop: async (session) => {
          await plexGet(`/video/:/transcode/universal/stop?session=${encodeURIComponent(session)}`, session, 5000).catch(() => null);
        },
        log: (m) => app.log.info(m),
      },
      probeVersion,
    );
    const look = () => void probe.maybeRun().catch((err) => app.log.info(`Offline copies: the measure failed (${err instanceof Error ? err.message : err})`));
    const first = setTimeout(look, 10 * 60_000);
    first.unref();
    const every = setInterval(look, 10 * 60_000);
    every.unref();
    app.addHook('onClose', async () => {
      clearTimeout(first);
      clearInterval(every);
    });
  }
  // Offline copies for a flight (offline/offline.ts): the phone's list, the smaller copies made on the fast disk one at a
  // time while nobody watches, the file in pieces, watched marks to Plex. The routes always; the minute round only in
  // Core itself (two minutes after it starts, so the viewing round has read Plex first).
  {
    const { offlineCopies } = await import('./offline/wiring.ts');
    const { ROUND_EVERY_MS } = await import('./offline/offline.ts');
    const { VERSION: offlineVersion } = await import('./config.ts');
    const off = offlineCopies({
      state: new StateStore(db),
      settings,
      secrets,
      stack,
      version: offlineVersion,
      log: (m) => app.log.info(m),
      // A copy whose film has only picture subtitles inside asks the reading of them (docs 11.28 F16).
      reading: () => subtitleParts.reading ?? null,
    });
    await app.register((await import('./routes/offline.ts')).offlineRoutes, { ...off, log: (m: string) => app.log.info(m) });
    offlineSubsChanged = off.copies;
    if (!process.env.NODE_TEST_CONTEXT) {
      const look = () => void off.copies.round().catch((err) => app.log.info(`Offline copies: the round failed (${err instanceof Error ? err.message : err})`));
      const first = setTimeout(look, 2 * 60_000);
      first.unref();
      const every = setInterval(look, ROUND_EVERY_MS);
      every.unref();
      app.addHook('onClose', async () => {
        clearTimeout(first);
        clearInterval(every);
      });
    }
  }
  await app.register(plexRoutes, { secrets, settings, stack, state: new StateStore(db), soundLook: () => soundLook(), kept, plex: { running: plexProcessRuns, look: () => plexKeeper.look('link') } });
  await app.register((await import('./routes/tv.ts')).tvRoutes, { secrets, state: new StateStore(db), engines: () => stack.engines() });
  // Apple TVs (tv/appletv/pairing.ts): pairing with the code a TV shows. Only the owner's "Pair" makes a TV show
  // anything, and nothing here connects to a box by itself: there is no timer (a connection may wake a sleeping
  // box, and a waking box may switch its TV on).
  {
    const { AppleTvPairing, appleTvPairing } = await import('./tv/appletv/pairing.ts');
    // The path to the screen (tv/screenpath.ts, screen-path-1): each player's LG TV, input and switcher, walked before
    // a play. The LG's part reaches the TV as Watch on TV does (its record in Settings → TVs).
    const { ScreenPaths, screenPaths } = await import('./tv/screenpath.ts');
    const { deviceList: castScreens } = await import('./tv/devices.ts');
    const { lgReadInputs, lgShowsInput, lgSwitchInput, lgTurnOn } = await import('./tv/lgpath.ts');
    const { tvRecords: tvList, displayName } = await import('./tv/records.ts');
    const pathState = new StateStore(db);
    // An LG TV not reached at its saved address is looked for once at a new one (tv/lgaddress.ts): for the path, the
    // mini player's volume and power, and Watch on TV alike.
    const { lgAddress, lgAddressLines } = await import('./tv/lgaddress.ts');
    lgAddress.state = pathState;
    lgAddress.log = (m) => app.log.info(m);
    app.addHook('onClose', async () => {
      if (lgAddress.state === pathState) lgAddress.state = null;
    });
    const tvOf = (id: string) => tvList(pathState).find((t) => t.id === id);
    const paths = new ScreenPaths({
      state: pathState,
      tvs: () => tvList(pathState).map((t) => ({ id: t.id, name: displayName(t) })),
      lg: {
        turnOn: async (tv, ms) => ((r) => (r ? lgTurnOn(r, ms) : 'not_paired' as const))(tvOf(tv)),
        inputs: async (tv, ms) => ((r) => (r ? lgReadInputs(r, ms) : { ok: false as const, why: 'not_paired' as const }))(tvOf(tv)),
        switchInput: async (tv, input, ms) => ((r) => (r ? lgSwitchInput(r, input, ms) : false))(tvOf(tv)),
        shows: async (tv, input, ms) => ((r) => (r ? lgShowsInput(r, input, ms) : null))(tvOf(tv)),
      },
      addressLines: () => lgAddressLines(pathState),
      // A Google Cast tablet or hub is its own screen (backlog item 8): no path, a saved one ignored.
      ownScreen: (key) => key.startsWith('cast-') && !!castScreens.instance?.ownScreen(key.slice(5)),
    });
    screenPaths.instance = paths;
    // The mini player's volume of a play by Google Cast or AirPlay: the LG TV's of the device's path (cast-lgvol; a
    // Google TV Streamer's own volume is fixed), only while that LG shows the path's input.
    const { PathVolume } = await import('./tv/pathvolume.ts');
    const { lgVolumeMute, lgVolumeRead, lgVolumeSet } = await import('./tv/remote.ts');
    const pathVolume = new PathVolume({
      // The path as saved (its TV, input, switcher and the count of saves): what was learned of it holds until then.
      pathOf: (key) => {
        const path = paths.paths()[key];
        return path && tvOf(path.tv)?.clientKey ? { tv: path.tv, sig: JSON.stringify([path.tv, path.input, path.switcher ?? null, paths.saves]) } : null;
      },
      shows: (key) => paths.shows(key),
      set: async (tv, level, signal) => ((r) => (r ? lgVolumeSet(r, level, signal) : null))(tvOf(tv)),
      mute: async (tv, muted, signal) => ((r) => (r ? lgVolumeMute(r, muted, signal) : null))(tvOf(tv)),
      read: async (tv) => ((r) => (r ? lgVolumeRead(r) : null))(tvOf(tv)),
    });
    const lgVolumeBy = (prefix: string) => ({
      has: (d: string) => pathVolume.has(`${prefix}-${d}`),
      level: (d: string) => pathVolume.level(`${prefix}-${d}`),
      refresh: (d: string) => pathVolume.refresh(`${prefix}-${d}`),
      act: (d: string, act: Parameters<typeof pathVolume.act>[1]) => pathVolume.act(`${prefix}-${d}`, act),
    });
    const { screenPathRoutes, screenPathLogSerializers } = await import('./routes/screenpath.ts');
    const { deviceList: devicesNow } = await import('./tv/devices.ts');
    const players = () => [
      ...(appleTvPairing.instance?.list().boxes ?? []).map((b) => ({ key: `atv-${b.id}`, name: b.name })),
      // A device that is its own screen (a tablet, a hub) is plugged into no switcher.
      ...(devicesNow.instance?.castTvs() ?? []).filter((d) => /^[0-9a-f]{12}$/.test(d.key) && (d.form === 'player' || d.form === 'tv')).map((d) => ({ key: `cast-${d.key}`, name: d.name })),
    ];
    await app.register(screenPathRoutes, { paths, players, logSerializers: screenPathLogSerializers });
    const { appleTvLook } = await import('./tv/appletv/mdns.ts');
    const { PlexClient, plexLink } = await import('./plex/plex.ts');
    const plexNow = () => {
      const s = secrets.get();
      return s.plexToken ? new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor') : null;
    };
    // Plex's sessions for Play's watch (A3): the item and the player's product and address; null when Plex did not answer.
    const sessions = async () => {
      const r = await plexNow()
        ?.raw<{ MediaContainer: { Metadata?: { ratingKey?: string | number; Player?: { product?: string; address?: string; state?: string } }[] } }>('/status/sessions')
        .catch(() => null);
      if (!r) return null;
      return (r.MediaContainer.Metadata ?? []).filter((m) => m.ratingKey != null).map((m) => ({ ratingKey: String(m.ratingKey), product: m.Player?.product, address: m.Player?.address, state: m.Player?.state }));
    };
    // Play by Plex's Search: the title as Plex knows it (a film's own, an episode's show's) and whether Plex keeps a
    // position (two minutes or more, not in the credits: as the watch button's rule). Never logged.
    const title = async (ratingKey: string) => {
      type M = { title?: unknown; grandparentTitle?: unknown; viewOffset?: unknown; duration?: unknown };
      const m = (await plexNow()?.raw<{ MediaContainer: { Metadata?: M[] } }>(`/library/metadata/${ratingKey}`).catch(() => null))?.MediaContainer.Metadata?.[0];
      if (!m || typeof m.title !== 'string' || !m.title.trim()) return null;
      const off = typeof m.viewOffset === 'number' ? m.viewOffset : 0;
      const dur = typeof m.duration === 'number' ? m.duration : 0;
      return { title: m.title.trim(), show: typeof m.grandparentTitle === 'string' && m.grandparentTitle.trim() ? m.grandparentTitle.trim() : null, resume: off >= 120_000 && (!dur || off < dur * 0.95) };
    };
    const { airplayVideo: airplayHolder } = await import('./tv/airplay/manager.ts');
    const airplayVideoRef = () => airplayHolder.instance;
    const pairing = new AppleTvPairing({
      state: new StateStore(db),
      secrets,
      look: appleTvLook,
      log: (m) => app.log.info(m),
      sessions,
      title,
      path: (box) => paths.walk(`atv-${box}`),
      hasPath: (box) => !!paths.paths()[`atv-${box}`],
      // Item 13: the box's remote is for a film sent straight to it while that film goes on.
      airplayOn: (box) => !!airplayVideoRef()?.playsOn(box),
      // Item 1: a film sent straight to the box by AirPlay is stopped before Plex plays another title there.
      endOther: async (box) => (await airplayVideoRef()?.endFor(box)) ?? null,
      // Plex for Apple TV plays with the owner's subtitle choice: one pointing at a gone file is mended first (docs 8.20).
      beforePlay: async (rk) => {
        const { mendBeforePlay } = await import('./plex/stalesubs.ts');
        const how = await mendBeforePlay(rk, { log: (m) => app.log.info(`Apple TV: ${m}`) });
        return how === 'fixed' ? "the title's subtitle choice pointed at a gone file: the same language chosen" : how === 'cleared' ? "the title's subtitle choice pointed at a gone file: none of that language left" : how === 'played_without' ? 'Plex had not fixed the subtitles in time: played with none' : how === 'late' ? "the title's subtitle choice points at a gone file: played anyway" : null;
      },
    });
    appleTvPairing.instance = pairing;
    // The mini player's controls for a title in Plex on a paired Apple TV (atv-mini): the box's own remote keys, bound to
    // the Plex player that plays; volume and "Turn off the TV" by the box's path to an LG TV when it has one. Only on
    // the owner's tap (routes/tv.ts); the Apple TV's sleep is never sent from here (the page uses its order route).
    {
      const { AppleTvMini, appleTvMini } = await import('./tv/appletv/mini.ts');
      type P = { machineIdentifier?: string; product?: string; address?: string; state?: string };
      appleTvMini.instance = new AppleTvMini({
        sessions: async () => {
          const p = plexNow();
          if (!p) return null;
          const r = await p.raw<{ MediaContainer: { Metadata?: { ratingKey?: string | number; Player?: P }[] } }>('/status/sessions').catch(() => null);
          if (!r) return null;
          return (r.MediaContainer.Metadata ?? []).flatMap((m) => {
            const pl = m.Player;
            const box = pl?.machineIdentifier && pl.address && m.ratingKey != null ? pairing.boxForPlayer({ product: pl.product, address: pl.address }) : null;
            if (!box) return [];
            const state = pl!.state === 'paused' ? 'paused' : pl!.state === 'buffering' ? 'buffering' : 'playing';
            return [{ box: box.id, ratingKey: String(m.ratingKey), state, player: { id: pl!.machineIdentifier!, product: pl!.product ?? '', address: pl!.address! } }] as const;
          });
        },
        key: (box, key, player) => pairing.remoteKey(box, key, player),
        lgVolume: lgVolumeBy('atv'),
        canTurnOff: (box) => !!paths.paths()[`atv-${box}`],
        pathShown: (box) => paths.shows(`atv-${box}`),
        turnOff: async (box) => {
          const path = paths.paths()[`atv-${box}`];
          return path ? (await import('./tv/remote.ts')).turnOffLgTv(new StateStore(db), path.tv, (m) => app.log.info(m)) : false;
        },
      });
      app.addHook('onClose', async () => {
        appleTvMini.instance = null;
      });
    }
    const { appleTvRoutes, appleTvLogSerializers } = await import('./routes/appletv.ts');
    // The mini player's remote is bound to the Plex player that plays: Plex is asked for it afresh each time. Plex for
    // Apple TV is not among the players Plex can control, so its sessions are looked at too.
    const player = async (playerId: string) => {
      const p = plexNow();
      if (!p) return null;
      const found = (await p.players()).find((x) => x.id === playerId);
      if (found?.address) return { id: found.id, product: found.product, address: found.address };
      const r = await p.raw<{ MediaContainer: { Metadata?: { Player?: { machineIdentifier?: string; product?: string; address?: string } }[] } }>('/status/sessions').catch(() => null);
      const s = (r?.MediaContainer.Metadata ?? []).map((m) => m.Player).find((x) => x?.machineIdentifier === playerId);
      return s?.address ? { id: playerId, product: s.product ?? '', address: s.address } : null;
    };
    // The item a title's page sends for Play (A2), as the TV buttons' play resolves it, checked against this server.
    const { resolvePlayItem } = await import('./tv/appletv/playitem.ts');
    const item = async (body: unknown) => {
      const p = plexNow();
      if (!p) return { error: 'plex_not_connected' };
      const got = await resolvePlayItem(p, body, (q) => plexLink(p, q as never));
      return got;
    };
    await app.register(appleTvRoutes, { pairing, player, item, logSerializers: appleTvLogSerializers });
    // Video by AirPlay (tv/airplay/manager.ts, step A): the owner's pairing and play only; nothing runs by a timer
    // but the following of a film the owner sent. A play cut by a restart is said as not known (recover).
    {
      const { AirPlayVideo, airplayVideo } = await import('./tv/airplay/manager.ts');
      const { StreamHandles } = await import('./tv/airplay/stream.ts');
      const { airplayRoutes, airplayLogSerializers } = await import('./routes/airplay.ts');
      const { PORT } = await import('./config.ts');
      const { PLEX_LOCAL } = await import('./plex/plex.ts');
      type Meta = import('./tv/airplay/stream.ts').PlexMeta;
      const handles = new StreamHandles();
      const { ProbeFilm } = await import('./tv/airplay/stream.ts');
      const probeFilm = new ProbeFilm();
      const os = await import('node:os');
      const video = new AirPlayVideo({
        path: (box) => paths.walk(`atv-${box}`),
        // Item 1: a title in Plex for Apple TV on the box is stopped first (its own Back, as the mini player's Stop).
        endOther: async (box) => {
          const { appleTvMini } = await import('./tv/appletv/mini.ts');
          const m = appleTvMini.instance;
          if (!m) return null;
          const r = await m.act(box, 'stop', undefined, undefined);
          if (r.ok) return 'a title in Plex for Apple TV on this box was stopped first';
          return r.error === 'not_playing' ? null : `a title in Plex for Apple TV on this box could not be stopped first (${r.error.replace(/_/g, ' ')}): going on`;
        },
        state: new StateStore(db),
        secrets,
        target: (box) => pairing.airplayTarget(box),
        wake: (box) => pairing.wakeForAirPlay(box),
        // The title read after its subtitle choice was mended (docs 8.20): a choice pointing at a gone file fails the play.
        meta: async (ratingKey, subtitles) => (await import('./plex/stalesubs.ts')).readForPlay(ratingKey, async (rk) => (await plexNow()?.raw<{ MediaContainer: { Metadata?: Meta[] } }>(`/library/metadata/${rk}`).catch(() => null))?.MediaContainer.Metadata?.[0] ?? null, { log: (m) => app.log.info(`AirPlay: ${m}`), ...(await import('./plex/stalesubs.ts')).subtitleSteps(subtitles) }),
        timeline: async (ratingKey, state, timeMs, durationMs, session) => {
          await plexNow()?.reportTimeline(ratingKey, state, timeMs, durationMs, session, 'CineHarbor (Apple TV)');
        },
        // Plex's decision on the HLS question, as the play's own client (its session), 10 s at most.
        decide: async (path, client) => {
          const s = secrets.get();
          if (!s.plexToken) return null;
          const { askDecision } = await import('./tv/airplay/stream.ts');
          return askDecision({ base: PLEX_LOCAL, token: s.plexToken }, path, client, 10_000);
        },
        stopConversion: async (session) => {
          await plexNow()?.raw(`/video/:/transcode/universal/stop?session=${encodeURIComponent(session)}`);
        },
        handles,
        port: PORT,
        firewall: async () => (await import('./system/firewall.ts')).firewall.read(),
          isTest: (key) => selfTestTitleOf((k) => new StateStore(db).get(k)) === key,
        // "Turn off the TV": only by the box's path to the screen (that LG TV off). Never by an order to the box itself:
        // an Apple TV's orders start from its card's route alone (the owner's rule, kept by appletvpair.test.ts).
        // The subtitle or sound chosen for a play by AirPlay, kept in Plex for the title's file (its conversion reads it).
        setStreams: async (part, streams) => {
          const p = plexNow();
          if (!p) throw new Error('plex not connected');
          await p.setPartStreams(part, streams);
        },
        canTurnOff: (box) => !!paths.paths()[`atv-${box}`],
        turnOff: async (box) => {
          const path = paths.paths()[`atv-${box}`];
          return path ? (await import('./tv/remote.ts')).turnOffLgTv(new StateStore(db), path.tv, (m) => app.log.info(m)) : false;
        },
        pathShown: (box) => paths.shows(`atv-${box}`),
        lgVolume: lgVolumeBy('atv'),
        probeFilm,
        // The test by name only (never printed or kept): this Mac's own name, as Bonjour gives it at home.
        hostname: () => os.hostname(),
        log: (m) => app.log.info(m),
      });
      video.recover();
      airplayVideo.instance = video;
      const plexFor = () => {
        const s = secrets.get();
        return s.plexToken ? { base: PLEX_LOCAL, token: s.plexToken, clientId: s.plexClientId ?? 'cineharbor' } : null;
      };
      await app.register(airplayRoutes, { video, handles, boxes: () => pairing.list().boxes.map((b) => ({ id: b.id, name: b.name })), item, plex: plexFor, probeFilm, power: (box) => pairing.list().boxes.find((b) => b.id === box)?.power ?? null, logSerializers: airplayLogSerializers });
      app.addHook('onClose', async () => {
        video.stop();
        if (airplayVideo.instance === video) airplayVideo.instance = null;
      });
    }
    // Devices at home (tv/devices.ts): the pairing's look (Bonjour, now with Google Cast) and the LG TVs' own search,
    // joined by address inside Core; searched only while Settings shows the list, never by a timer.
    {
      const { DeviceList, deviceList } = await import('./tv/devices.ts');
      const { airplayVideo: airplayOfDevices } = await import('./tv/airplay/manager.ts');
      const { discoverLgTvs } = await import('./tv/lg.ts');
      const { tvRecords, keepFound } = await import('./tv/records.ts');
      const { appleTvLook } = await import('./tv/appletv/mdns.ts');
      const tvState = new StateStore(db);
      const devices = new DeviceList({
        look: () => pairing.lookForDevices(),
        // What the LG TVs answered also brings their records' addresses up to date (by their own id only: a TV that
        // moved is reached at its new address from then on).
        lgSearch: () => {
          const since = Date.now();
          return discoverLgTvs(2500).then((found) => {
            try {
              keepFound(tvState, found, { add: false, at: Date.now(), since, by: 'Devices at home' });
            } catch {
              /* the list is shown all the same */
            }
            return found;
          });
        },
        // A stored TV's name is the one given in CineHarbor, else the one it announces, else its model: never its address.
        // A stale address is another TV's now (tv/lgaddress.ts): it names no record.
        lgRecords: () => tvRecords(tvState).map((t) => ({ id: t.id, ip: t.ipStale ? '' : t.ip, name: t.name || t.friendlyName?.replace(/^\[LG\]\s*/i, '') || t.model || '', paired: !!t.clientKey })),
        appleTvPaired: (addresses) => pairing.pairedAppleTvAt(addresses),
        // Its AirPlay part (devices-2): the card's row at the address, and whether that row is set up for AirPlay now.
        appleTvRowAt: (addresses) => pairing.rowIdAt(addresses),
        airplaySetUp: (row) => !!airplayOfDevices.instance?.view(row).paired,
        mark: (kind, value) => appleTvLook.mark?.(kind, value) ?? '',
      });
      deviceList.instance = devices;
      const { deviceRoutes } = await import('./routes/devices.ts');
      await app.register(deviceRoutes, { devices });
      app.addHook('onClose', async () => {
        if (deviceList.instance === devices) deviceList.instance = null;
      });
      // Video by Google Cast (tv/cast/manager.ts, step A): the owner's play only; nothing runs by a timer but the
      // following of a film the owner sent. The TVs are Devices at home's `cast_tv`; a play cut by a restart is said as
      // not known (recover). Its own film addresses, on the AirPlay relay.
      {
        const { CastVideo, castVideo } = await import('./tv/cast/manager.ts');
        const { StreamHandles } = await import('./tv/airplay/stream.ts');
        const { castRoutes, castLogSerializers } = await import('./routes/cast.ts');
        const { PORT } = await import('./config.ts');
        const { PLEX_LOCAL } = await import('./plex/plex.ts');
        type Meta = import('./tv/airplay/stream.ts').PlexMeta;
        const handles = new StreamHandles();
        const plexFor = () => {
          const s = secrets.get();
          return s.plexToken ? { base: PLEX_LOCAL, token: s.plexToken, clientId: s.plexClientId ?? 'cineharbor' } : null;
        };
        const video = new CastVideo({
          path: (device) => paths.walk(`cast-${device}`),
          state: new StateStore(db),
          target: (key) => devices.castTarget(key),
          // The title read after its subtitle choice was mended (docs 8.20): a choice pointing at a gone file fails the play.
          meta: async (ratingKey, subtitles) => (await import('./plex/stalesubs.ts')).readForPlay(ratingKey, async (rk) => (await plexNow()?.raw<{ MediaContainer: { Metadata?: Meta[] } }>(`/library/metadata/${rk}`).catch(() => null))?.MediaContainer.Metadata?.[0] ?? null, { log: (m) => app.log.info(`Cast: ${m}`), ...(await import('./plex/stalesubs.ts')).subtitleSteps(subtitles) }),
          // The Hebrew subtitles file, read from Plex on this Mac with the token in a header; 2 MB and 10 s at most.
          subtitles: async (path) => {
            const p = plexFor();
            if (!p) return null;
            const r = await fetch(new URL(path, p.base), { headers: { 'X-Plex-Token': p.token, 'X-Plex-Client-Identifier': p.clientId }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
            if (!r?.ok) return null;
            const text = await r.text().catch(() => null);
            return text && text.length <= 2_000_000 ? text : null;
          },
          timeline: async (ratingKey, state, timeMs, durationMs, session) => {
            await plexNow()?.reportTimeline(ratingKey, state, timeMs, durationMs, session, 'CineHarbor (Google Cast)');
          },
          // Plex's decision on the HLS question, as the play's own client (its session), 10 s at most.
          decide: async (path, client) => {
            const s = secrets.get();
            if (!s.plexToken) return null;
            const { askDecision } = await import('./tv/airplay/stream.ts');
            return askDecision({ base: PLEX_LOCAL, token: s.plexToken }, path, client, 10_000);
          },
          stopConversion: async (session) => {
            await plexNow()?.raw(`/video/:/transcode/universal/stop?session=${encodeURIComponent(session)}`);
          },
          handles,
          port: PORT,
          firewall: async () => (await import('./system/firewall.ts')).firewall.read(),
          isTest: (key) => selfTestTitleOf((k) => new StateStore(db).get(k)) === key,
          // The chosen subtitles or sound kept in Plex for the title's file, as the LG way does.
          setStreams: async (part, streams) => {
            const p = plexNow();
            if (!p) throw new Error('plex_not_connected');
            await p.setPartStreams(part, streams);
          },
          // "Turn off the TV": only through the device's path to the screen (that LG TV); with none, not offered.
          canTurnOff: (device) => !!paths.paths()[`cast-${device}`],
          turnOff: async (device) => {
            const path = paths.paths()[`cast-${device}`];
            return path ? (await import('./tv/remote.ts')).turnOffLgTv(new StateStore(db), path.tv, (m) => app.log.info(m)) : false;
          },
          pathShown: (device) => paths.shows(`cast-${device}`),
          lgVolume: lgVolumeBy('cast'),
          log: (m) => app.log.info(m),
        });
        video.recover();
        castVideo.instance = video;
        await app.register(castRoutes, { video: () => video, handles, devices: () => devices.castTvs(), item, plex: plexFor, logSerializers: castLogSerializers });
        app.addHook('onClose', async () => {
          video.stop();
          if (castVideo.instance === video) castVideo.instance = null;
        });
      }
      // The remotes of Settings (tv/googletv/remote.ts, tv/lgremote.ts): the Google TV Streamer's, paired once with the
      // code its TV shows, and the LG TVs', on their kept webOS connection. Only on the owner's taps; nothing by a timer.
      {
        const { GoogleTvRemote, googleTvRemote } = await import('./tv/googletv/remote.ts');
        const { LgRemote, lgRemote } = await import('./tv/lgremote.ts');
        const { lgShared, lgDrop } = await import('./tv/remote.ts');
        const { lgTurnOn } = await import('./tv/lgpath.ts');
        const { tvRecords } = await import('./tv/records.ts');
        const { remoteRoutes, remoteLogSerializers } = await import('./routes/remotes.ts');
        const remoteState = new StateStore(db);
        const castVolume = lgVolumeBy('cast');
        const gtv = new GoogleTvRemote({
          state: remoteState,
          secrets,
          target: async (key) => ((t) => (t ? { host: t.host } : null))(await devices.castTarget(key)),
          volume: { has: castVolume.has, level: castVolume.level, act: castVolume.act },
          log: (m) => app.log.info(m),
        });
        gtv.recover();
        googleTvRemote.instance = gtv;
        const lgr = new LgRemote({
          tv: (id) => tvRecords(remoteState).find((t) => t.id === id) ?? null,
          conn: (tv) => lgShared(tv),
          drop: (id) => lgDrop(id),
          turnOn: (tv, ms) => lgTurnOn(tv, ms),
          state: remoteState,
          log: (m) => app.log.info(m),
        });
        lgr.recover();
        lgRemote.instance = lgr;
        await app.register(remoteRoutes, { googleTv: gtv, lg: lgr, lgIds: () => tvRecords(remoteState).map((t) => t.id), logSerializers: remoteLogSerializers });
        app.addHook('onClose', async () => {
          gtv.stop();
          lgr.stop();
          if (googleTvRemote.instance === gtv) googleTvRemote.instance = null;
          if (lgRemote.instance === lgr) lgRemote.instance = null;
        });
      }
    }
    // Sound on the phone (tv/phonesound.ts): the picture on the TV, the sound on the phone (headphones or its speaker). Only on the
    // owner's tap; its rounds run only while a record is kept (one read back after a restart too).
    {
      const { PhoneSound, phoneSound, findFfmpeg, soundWays } = await import('./tv/phonesound.ts');
      const { phoneSoundRoutes, phoneSoundLogSerializers } = await import('./routes/phonesound.ts');
      const { castVideo } = await import('./tv/cast/manager.ts');
      const { airplayVideo } = await import('./tv/airplay/manager.ts');
      const { tvRecords } = await import('./tv/records.ts');
      const { lgMuted, lgSetMute } = await import('./tv/lgpath.ts');
      const soundState = new StateStore(db);
      const { StreamHandles } = await import('./tv/airplay/stream.ts');
      const { PLEX_LOCAL } = await import('./plex/plex.ts');
      type Meta = import('./tv/airplay/stream.ts').PlexMeta;
      // The LG TV on a device's path to the screen (Settings → TVs), whose own sound is what the room hears.
      const pathTv = (key: string) => {
        const p = paths.paths()[key];
        return p ? (tvRecords(soundState).find((t) => t.id === p.tv && !!t.clientKey) ?? null) : null;
      };
      const ways = () => soundWays({ cast: castVideo.instance, airplay: airplayVideo.instance, pathTv, lgMuted: (tv, ms) => lgMuted(tv as never, ms), lgSetMute: (tv, m, ms) => lgSetMute(tv as never, m, ms) });
      const sound = new PhoneSound({ state: new StateStore(db), ways, log: (m) => app.log.info(m) });
      phoneSound.instance = sound;
      if (sound.record() || new StateStore(db).get('phoneSound.stopping')) sound.arm();
      if (castVideo.instance) castVideo.instance.quickFor = (d) => sound.wants('cast', d);
      if (airplayVideo.instance) airplayVideo.instance.quickFor = (d) => sound.wants('airplay', d);
      // ffmpeg on this Mac, looked for at most once a minute (installed later, it is found without a restart).
      let ff: { path: string | null; at: number } | null = null;
      const ffmpeg = () => {
        if (!ff || Date.now() - ff.at > 60_000) ff = { path: findFfmpeg(), at: Date.now() };
        return ff.path;
      };
      const handles = new StreamHandles();
      await app.register(phoneSoundRoutes, {
        sound: () => phoneSound.instance,
        // Plex's details (the route gives them 10 s at most).
        meta: async (ratingKey) => (await plexNow()?.raw<{ MediaContainer: { Metadata?: Meta[] } }>(`/library/metadata/${ratingKey}`).catch(() => null))?.MediaContainer.Metadata?.[0] ?? null,
        ffmpeg,
        handles,
        plex: () => {
          const s = secrets.get();
          return s.plexToken ? { base: PLEX_LOCAL, token: s.plexToken, clientId: s.plexClientId ?? 'cineharbor' } : null;
        },
        stopConversion: async (session) => {
          await plexNow()?.raw(`/video/:/transcode/universal/stop?session=${encodeURIComponent(session)}`);
        },
        // Plex's decision when it refuses the start of the phone's conversion (its reason, in the log), 10 s at most.
        decide: async (path, client) => {
          const s = secrets.get();
          if (!s.plexToken) return null;
          const { askDecision } = await import('./tv/airplay/stream.ts');
          return askDecision({ base: PLEX_LOCAL, token: s.plexToken }, path, client, 10_000);
        },
        log: (m) => app.log.info(m),
        logSerializers: phoneSoundLogSerializers,
      });
      app.addHook('onClose', async () => {
        sound.stopRounds();
        if (phoneSound.instance === sound) phoneSound.instance = null;
      });
    }
    // The self-test of the ways to watch (tv/selftest.ts): on the owner's tap only, every way on the screen he chose,
    // each through its own machine; never by a timer. A run cut by a restart is said as not known (recover), with
    // Plex's watched state of the test title put back.
    {
      const { SelfTest, selfTest } = await import('./tv/selftest.ts');
      const { selfTestDriver, selfTestScreens, selfTestScreenNow, selfTestTurnOff, sessionLines } = await import('./tv/selftestways.ts');
      const { castVideo } = await import('./tv/cast/manager.ts');
      const { airplayVideo } = await import('./tv/airplay/manager.ts');
      const { deviceList } = await import('./tv/devices.ts');
      const { lgLook, lgMuted, lgSetMute, lgPutBack } = await import('./tv/lgpath.ts');
      const { playOnTv } = await import('./tv/play.ts');
      const { control } = await import('./tv/remote.ts');
      const { viewingHold } = await import('./system/viewing.ts');
      const { hideWatched } = await import('./plex/history.ts');
      const testState = new StateStore(db);
      const lib = 'identifier=com.plexapp.plugins.library';
      const plexOr = () => {
        const p = plexNow();
        if (!p) throw new Error('plex_not_connected');
        return p;
      };
      const ways = {
        tvs: () => tvList(testState),
        paths: () => paths.paths(),
        walkOf: (player: string) => paths.walks()[player] ?? null,
        castTvs: () => deviceList.instance?.castTvs() ?? [],
        cast: () => castVideo.instance,
        airplay: () => airplayVideo.instance,
        pairing: () => appleTvPairing.instance as never,
        sessions: async () => ((r) => (r ? sessionLines(r) : null))(await plexNow()?.raw('/status/sessions').catch(() => null)),
        serverId: async () => (await plexNow()?.machineId().catch(() => null)) ?? null,
        lg: {
          look: lgLook,
          muted: lgMuted,
          setMute: lgSetMute,
          putBack: lgPutBack,
          play: async (tvId: string, key: string, signal: AbortSignal) => {
            const p = plexOr();
            return playOnTv(testState, p, `lg:${tvId}`, key, await p.machineId(), (m) => app.log.info(m), { signal });
          },
          control: (playerId: string, action: 'play' | 'pause' | 'seek' | 'stop', value?: unknown) => control(plexOr(), testState, playerId, action, value, (m) => app.log.info(m), { limitMs: 8000 }),
          timeline: async (playerId: string) => plexOr().playerTimeline(playerId),
        },
      };
      type M = { viewOffset?: unknown; viewCount?: unknown; duration?: unknown };
      // The films to choose from: never watched (a watched one could not be put back exactly), ten minutes or more;
      // those with no kept place first (the run leaves them as they were), shortest first.
      const films = async () => {
        const p = plexNow();
        if (!p) return null;
        const out: { key: string; title: string; minutes: number; fresh: boolean }[] = [];
        for (const sec of (await p.sections()).filter((x) => x.type === 'movie')) {
          type F = { ratingKey?: unknown; title?: unknown; duration?: unknown; viewCount?: unknown; viewOffset?: unknown };
          const r = await p.raw<{ MediaContainer: { Metadata?: F[] } }>(`/library/sections/${sec.key}/all?type=1`);
          for (const f of r.MediaContainer.Metadata ?? [])
            if (typeof f.duration === 'number' && f.duration >= 600_000 && typeof f.title === 'string' && f.ratingKey != null && !(typeof f.viewCount === 'number' && f.viewCount > 0))
              out.push({ key: String(f.ratingKey), title: f.title, minutes: Math.round(f.duration / 60_000), fresh: !(typeof f.viewOffset === 'number' && f.viewOffset > 0) });
        }
        return out.sort((a, b) => Number(b.fresh) - Number(a.fresh) || a.minutes - b.minutes).slice(0, 8);
      };
      const test = new SelfTest({
        state: testState,
        screens: () => selfTestScreens(ways),
        driver: (t) => selfTestDriver(ways, t),
        plex: {
          mark: async (key) => {
            const m = (await plexNow()?.raw<{ MediaContainer: { Metadata?: M[] } }>(`/library/metadata/${key}`).catch(() => null))?.MediaContainer.Metadata?.[0];
            if (!m) return null;
            return { viewOffsetMs: typeof m.viewOffset === 'number' ? m.viewOffset : 0, viewCount: typeof m.viewCount === 'number' ? m.viewCount : 0, durationMs: typeof m.duration === 'number' ? m.duration : 0 };
          },
          sessions: ways.sessions,
          setOffset: async (key, ms) => !!plexNow() && (await plexNow()!.raw(`/:/progress?key=${key}&${lib}&time=${Math.floor(ms)}&state=stopped`).then(() => true, () => false)),
          unwatched: async (key) => !!plexNow() && (await plexNow()!.raw(`/:/unscrobble?key=${key}&${lib}`).then(() => true, () => false)),
          films,
        },
        watching: () => viewingHold(testState, settings),
        screenNow: (screen) => selfTestScreenNow(ways, screen),
        turnOff: (tv, apps) => selfTestTurnOff(ways, tv, apps),
        hide: (key) => hideWatched(testState, key),
        log: (m) => app.log.info(m),
      });
      selfTest.instance = test;
      test.recover().catch(() => {});
      const { selfTestRoutes } = await import('./routes/selftest.ts');
      await app.register(selfTestRoutes, { test, screens: () => selfTestScreens(ways), films });
      app.addHook('onClose', async () => {
        test.stop();
        if (selfTest.instance === test) selfTest.instance = null;
      });
    }
    app.addHook('onClose', async () => {
      pairing.stop();
      if (appleTvPairing.instance === pairing) appleTvPairing.instance = null;
    });
  }
  await app.register((await import('./routes/app.ts')).appRoutes, { secrets, state: new StateStore(db) });
  // The past outcomes the owner hid on the cards (system/outcomes.ts): kept here, so every device hides the same lines.
  await app.register((await import('./routes/outcomes.ts')).outcomeRoutes, { outcomes: new (await import('./system/outcomes.ts')).Outcomes(new StateStore(db)) });
  await app.register(notifyRoutes, { notifier, secrets });
  const organizer = new Organizer(db, settings, stack);
  // What holds an update (an Organize apply, a disk being erased, the self-test): the self-updater and every restart of
  // the disk placement stage wait for it alike.
  // (The move to a new Mac does not hold an update: every step of its preparation is done again after a restart.)
  const updateBusy = () => (organizer.status().phase === 'applying' ? 'organize_running' : eraseHolds(new StateStore(db)) ? 'disk_erase_running' : selfTestBusy());
  // Viewing mode's waiting list (system/viewingjobs.ts): heavy jobs tapped while someone watches are written
  // down and started by themselves after the viewing, each through its own entry point with "anyway".
  const { viewingHold } = await import('./system/viewing.ts');
  const { viewingJobs, jobStarters } = await import('./system/viewingjobs.ts');
  const afterViewing = viewingJobs({
    state: new StateStore(db),
    settings,
    engines: () => stack.status(),
    uptimeS: () => process.uptime(),
    now: () => Date.now(),
    log: (m) => app.log.info(m),
    movesRunning: () => libraryDisks.movesRunning(),
    starters: jobStarters({
      organizer,
      disks: libraryDisks,
      cleanup: async (items) => (await import('./organize/cleanup.ts')).applyCleanup(stack, settings, items, () => libraryDisks.movesRunning(), new StateStore(db)),
    }),
  });
  organizer.viewingHold = () => viewingHold(new StateStore(db), settings);
  organizer.log = (m) => app.log.info(m);
  // After the file-name fix: the folders are written down for the marks' round, which tidies them one after the
  // other like every folder owed (an Apply of a hundred titles does not start a hundred tidies at once).
  organizer.afterNames = (kind, folder) => void marks.owe(kind, folder, 'organize');
  libraryDisks.viewingHold = () => viewingHold(new StateStore(db), settings);
  await app.register(organizeRoutes, {
    organizer,
    holdForViewing: (e) => afterViewing.hold(e),
    // An Apply the owner starts himself, after the film, is the one that still waits on the list.
    startedDirectly: (job) => afterViewing.startedDirectly(job),
    refuse: () => (renaming() ? 'rename_running' : null),
    suspicious: async () => (await import('./organize/suspicious.ts')).findSuspicious(db, stack, new StateStore(db)),
    wrong: async (id, action) => {
      const root = settings.get().libraryRoot;
      if (!root) throw new Error('no_library');
      // Never taken from under a TV that plays its title (the plain removal's own look at what plays).
      const { whatPlays } = await import('./routes/library.ts');
      const playing = whatPlays.from(secrets, new StateStore(db), stack, (m) => app.log.info(m));
      const r = await (await import('./organize/suspicious.ts')).wrongMatch(db, stack, root, id, action, new StateStore(db), playing);
      app.log.info(`Organize: wrong match ${id} (${action}) → ${r.moved ?? '(file not found)'}`);
      return r;
    },
    markOk: async (id) => (await import('./organize/suspicious.ts')).markOk(db, new StateStore(db), id),
  });
  await app.register(cleanupRoutes, {
    stack,
    secrets,
    settings,
    movesRunning: () => libraryDisks.movesRunning(),
    state: new StateStore(db),
    viewingHold: () => viewingHold(new StateStore(db), settings),
    holdForViewing: (e) => afterViewing.hold(e),
  });
  // A removal cut short after the engine let go of the title (a restart, an answer that never came) is
  // finished here: its folder goes to the Trash. Cheap when nothing is waiting (one stored value read).
  const finishRemovals = () =>
    void import('./organize/cleanup.ts')
      .then((m) => m.finishCleanup(stack, settings, new StateStore(db), () => libraryDisks.movesRunning()))
      .then((n) => n && app.log.info(`cleanup: finished ${n} removal(s) that had been cut short`))
      .catch(() => {});
  setTimeout(finishRemovals, 2 * 60_000).unref();
  setInterval(finishRemovals, 10 * 60_000).unref();
  const migration = new LibraryMigration(
    new StateStore(db),
    settings,
    stack,
    // (A disk rename on its way: the move's start and switch are refused; nothing changes for a move already under way,
    // which a rename's own refusals rule out.)
    () => (['scanning', 'identifying', 'applying'].includes(organizer.status().phase) ? 'organize_running' : null) ?? (libraryDisks.movesRunning() ? 'move_running' : null) ?? (renaming() ? 'rename_running' : null) ?? (seasonPlaceOpenNow((k) => new StateStore(db).get(k)) ? 'season_place_running' : null) ?? moveMacBusy((k) => new StateStore(db).get(k)),
    (m) => app.log.info(m),
  );
  migration.notify = (event, params) => void notifier.onOperation(event, params).catch(() => {});
  // A library copy's target looks like the library disk under another name ("<name> 2", same folders):
  // the engines must never rename it into the library's place when the old disk drops off.
  {
    const { copyTargetMount } = await import('./system/migrate.ts');
    stack.notTheLibrary = () => [copyTargetMount(migration.get())].filter((x): x is string => !!x);
  }
  // An installation from before 0.9.228 is registered with macOS as a "Background" job, which holds back
  // everything CineHarbor starts (see system/servicefile.ts). Only the file is changed: nothing is reloaded.
  // (Not while the tests run: on a developer's Mac that would edit the real service file.)
  if (process.platform === 'darwin' && !process.env.NODE_TEST_CONTEXT) {
    try {
      const did = (await import('./system/servicefile.ts')).makeServiceInteractive();
      if (did === 'changed') app.log.info('The service file now says Interactive (it said Background): macOS stops holding CineHarbor back from the next time it loads the service, at a login or a restart of the Mac');
      else if (did === 'refused') app.log.warn('The service file says Background and could not be changed safely: it was left as it is');
    } catch (err) {
      app.log.warn(`The service file could not be checked: ${err}`);
    }
  }
  // Plex's background media work and its nightly tasks are paused while the library is copied (see plex/quiet.ts).
  {
    let round = false; // one round at a time: a slow Plex must not pile them up
    const tick = async () => {
      const s = secrets.get();
      if (!s.plexToken || round) return;
      round = true;
      try {
        const { PlexClient } = await import('./plex/plex.ts');
        const quiet = await import('./plex/quiet.ts');
        const plex = new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor');
        // Also for the length of a disk rename: Plex's nightly full scans and its analyses stay off through their own
        // owner record (one owner per setting; the rename owns only its four settings).
        const busy = ['copying', 'copied', 'switching'].includes(migration.get().phase) || renaming();
        const say = (m: string) => app.log.info(m);
        // Each on its own: a failure of the first must not skip the second.
        await quiet.syncPlexQuiet(plex, new StateStore(db), busy, say).catch(() => {});
        // Not in a version's first minutes: one that is rolled back (it is judged healthy after 90 seconds)
        // would leave Plex's nightly switches off with nothing to put them back.
        if (process.uptime() > 100) await quiet.syncPlexNight(plex, new StateStore(db), busy, say).catch(() => {});
      } finally {
        round = false;
      }
    };
    setTimeout(() => void tick().catch(() => {}), 30_000).unref();
    setInterval(() => void tick().catch(() => {}), 2 * 60_000).unref();
    // Uploads and downloads capped while the copy runs (system/movecap.ts); only while the copy itself runs.
    let capRound = false;
    const cap = async () => {
      // One round at a time: a qBittorrent that answers slowly must not have two rounds saving and putting back at once.
      if (capRound) return;
      capRound = true;
      try {
        // Only protects (a cap, a stop of Bazarr): follows the engines, also after a start that failed.
        const st = await stack.status();
        if (st.phase !== 'ready' && !st.enginesUp) return;
        const busy = migration.get().phase === 'copying';
        const mc = await import('./system/movecap.ts');
        const say = (m: string) => app.log.info(m);
        // Each on its own: a failure of one must not skip the others (each is tried again in two minutes; State now
        // calls out a cap left on after the copy).
        await mc.syncUploadCap(stack.engines().qbit, new StateStore(db), busy, say).catch(() => {});
        await mc.syncDownloadCap(stack.engines().qbit, new StateStore(db), busy, say).catch(() => {});
        const { docker } = await import('./stack/docker.ts');
        // Never while a disk rename runs: a subtitle engine started with its old definition would make docker create the
        // old name as a folder on the Mac's own disk.
        if (!renaming()) await mc.syncBazarrPause((a) => docker(a), new StateStore(db), busy, say);
      } finally {
        capRound = false;
      }
    };
    setTimeout(() => void cap().catch(() => {}), 40_000).unref();
    setInterval(() => void cap().catch(() => {}), 2 * 60_000).unref();
  }
  // Viewing mode (system/viewing.ts): while somebody watches through Plex, downloads and seeding are slowed and
  // Plex's own background work is stopped; everything is back about two minutes after the viewing. Its own
  // timer and its own flights: it never runs inside the copy's rounds above, and writes none of their values.
  const { startViewing } = await import('./system/viewing.ts');
  const { PlexClient: PlexClientForViewing } = await import('./plex/plex.ts');
  const { relaysNow } = await import('./tv/tvs.ts');
  const viewing = startViewing({
    state: new StateStore(db),
    settings,
    plex: () => {
      const s = secrets.get();
      return s.plexToken ? new PlexClientForViewing(s.plexToken, s.plexClientId ?? 'cineharbor') : null;
    },
    relays: relaysNow,
    // A title removed with its files while it played, and a TV turned off from the controls: nobody watching.
    leaveOut: async (entries) => {
      const s = secrets.get();
      const { isTurnedOff } = await import('./tv/relay.ts');
      if (!s.plexToken) return (player) => isTurnedOff(player);
      const { removedNow } = await import('./tv/remote.ts');
      const out = await removedNow(new PlexClientForViewing(s.plexToken, s.plexClientId ?? 'cineharbor'), new StateStore(db), entries, (m) => app.log.info(m));
      return (player, ratingKey) => isTurnedOff(player) || out.has(`${player}|${ratingKey}`);
    },
    qbit: () => stack.engines().qbit,
    engines: () => stack.status(),
    log: (m) => app.log.info(m),
    jobs: afterViewing,
    // Not while the tests build the server: no round of its own may reach a real Plex or qBittorrent from there.
    timers: !process.env.NODE_TEST_CONTEXT,
  });
  // Play starts per disk and Main's baseline (system/playstarts.ts): measuring only, a light look at Plex's session
  // list (local, it reads no disk). Not while the tests build the server.
  {
    const { PlayStarts, playStarts } = await import('./system/playstarts.ts');
    const p = new PlayStarts({
      db,
      state: new StateStore(db),
      plex: () => {
        const s = secrets.get();
        return s.plexToken ? new PlexClientForViewing(s.plexToken, s.plexClientId ?? 'cineharbor') : null;
      },
      roots: () => ({ main: settings.get().libraryRoot ?? null, extra: (settings.get().libraryDisks ?? []).map((x) => ({ slug: x.slug, root: x.root })) }),
      // Spans that would make a start slow for another reason than its disk: left out of any baseline.
      excluded: () => {
        const m = migration.get();
        if (['copying', 'paused', 'copied', 'switching'].includes(m.phase) || m.engineHold || m.plexStopped) return 'library-copy';
        if (organizer.status().phase === 'applying') return 'organize';
        if (libraryDisks.movesRunning()) return 'move';
        return null;
      },
      log: (m) => app.log.info(m),
    });
    if (!process.env.NODE_TEST_CONTEXT) {
      playStarts.instance = p;
      p.start();
    }
  }
  // Plex files not on the disk (plex/missingparts.ts): a look every 4 hours and on every report, read only. The timer's
  // look waits for nobody watching and for disks not busy, and leaves alone a hard disk the keep-awake read has not read
  // in the last 10 minutes (it may be asleep). Not while the tests build the server.
  {
    const { PlexGoneWatch, PlexMissingParts, plexGone } = await import('./plex/missingparts.ts');
    const { nobodyWatching } = await import('./system/viewing.ts');
    const { AWAKE_KEY } = await import('./system/keepawake.ts');
    const { SMALL_BELOW } = await import('./system/placement.ts');
    const fsMod = await import('node:fs');
    const goneState = new StateStore(db);
    const roots = () => ({ main: settings.get().libraryRoot ?? null, extra: (settings.get().libraryDisks ?? []).map((x) => ({ slug: x.slug, root: x.root })) });
    const watch = new PlexGoneWatch({
      look: () => {
        const s = secrets.get();
        return s.plexToken ? new PlexMissingParts(new PlexClientForViewing(s.plexToken, s.plexClientId ?? 'cineharbor'), roots) : null;
      },
      state: goneState,
      roots,
      nobody: () => nobodyWatching(goneState),
      busy: () => {
        const m = migration.get();
        if (['copying', 'paused', 'copied', 'switching'].includes(m.phase) || m.engineHold || m.plexStopped) return 'library copy';
        if (libraryDisks.movesRunning()) return 'items moving between disks';
        const q = goneState.get<{ phase?: string }>('quiet.all')?.phase;
        if (q && q !== 'idle') return 'stop everything';
        return null;
      },
      mayBeAsleep: (disk) => {
        // Main plays all day; another disk is left alone unless the keep-awake read read it in the last 10 minutes, or
        // it is small (the fast SSD does not sleep).
        if (disk === 'main') return false;
        const read = goneState.get<Record<string, { at: number; outcome: string }>>(AWAKE_KEY)?.[disk];
        if (read?.outcome === 'read' && Date.now() - read.at < 10 * 60_000) return false;
        const root = settings.get().libraryDisks?.find((x) => x.slug === disk)?.root;
        if (!root) return true;
        try {
          const s = fsMod.statfsSync(root);
          return s.blocks * s.bsize >= SMALL_BELOW;
        } catch {
          return true;
        }
      },
      log: (m) => app.log.info(m),
    });
    if (!process.env.NODE_TEST_CONTEXT) {
      plexGone.instance = watch;
      watch.start();
    }
  }
  // The saved waits for "nobody watches" (system/nowatch.ts): the steps of the disk placement work that would disturb a
  // viewing register with it and run once nobody has watched for 30 minutes. Not while the tests build the server.
  {
    const { NoViewingWaits, noViewingWaits } = await import('./system/nowatch.ts');
    const { nobodyWatching } = await import('./system/viewing.ts');
    const waits = new NoViewingWaits({ state: new StateStore(db), nobody: (now) => nobodyWatching(new StateStore(db), now), log: (m) => app.log.info(m) });
    noViewingWaits.instance = waits;
    if (!process.env.NODE_TEST_CONTEXT) waits.start();
    // The disk placement stage (system/placementstage.ts): its steps that restart the engines run through these waits.
    const { PlacementStage, placementStage, stageLocked } = await import('./system/placementstage.ts');
    const { docker } = await import('./stack/docker.ts');
    const { DiskImageProbe, LinkProbe } = await import('./system/placementproof.ts');
    const { makeDirOnDisk } = await import('./system/disks.ts');
    // The link probe as the engines' own user, the same PUID:PGID compose gives them (stack/manager.ts).
    const links = new LinkProbe({
      state: new StateStore(db),
      docker: (args, limitMs) => docker(args, undefined, limitMs),
      user: () => `${process.getuid?.() ?? 501}:${process.getgid?.() ?? 20}`,
      rootOf: (disk) => (disk === 'main' ? settings.get().libraryRoot : settings.get().libraryDisks?.find((x) => x.slug === disk)?.root) ?? null,
      makeDir: makeDirOnDisk,
      log: (m) => app.log.info(m),
    });
    const { execFile } = await import('node:child_process');
    const { DATA_DIR } = await import('./config.ts');
    const probe = new DiskImageProbe({
      state: new StateStore(db),
      dataDir: DATA_DIR,
      run: (cmd, args, limitMs) =>
        cmd === 'docker'
          ? docker(args, undefined, limitMs)
          : new Promise<string>((res, rej) => execFile('/usr/bin/hdiutil', args, { timeout: limitMs }, (err, out) => (err ? rej(err) : res(String(out))))),
      log: (m) => app.log.info(m),
    });
    const { SMALL_BELOW } = await import('./system/placement.ts');
    const { volumeMounted } = await import('./system/disks.ts');
    const seedMemory = (state: StateStore) => duty().memory(state);
    const fsMod = await import('node:fs');
    // The routing canary (system/canary.ts): one wanted film sent to the disk whose link proof passed.
    const { Canary } = await import('./system/canary.ts');
    const { stageOn: canaryStageOn } = await import('./system/placementstage.ts');
    const { toHostPath } = await import('./notify/imports.ts');
    const { onFolderScanned } = await import('./plex/refresher.ts');
    const canary = new Canary({
      state: new StateStore(db),
      radarr: () => stack.engines().radarr,
      torrents: () => stack.engines().qbit.torrents(60_000).then((x) => x as never, () => null),
      toHost: (p) => toHostPath(p, settings.get().libraryRoot ?? ''),
      close: (slug) => stage.close(slug),
      // No canary while downloads are paused or only new titles download (it would not be grabbed).
      quiet: () => {
        const st = new StateStore(db);
        return st.get<{ at?: string }>('downloads.paused')?.at ? 'downloads are paused' : st.get<{ at?: string }>('downloads.newOnly')?.at ? 'only new titles download' : null;
      },
      // A film added while the canary waits is homed on its disk only while that disk still is the canary's (re-read now).
      ready: (slug) => {
        const d = (settings.get().libraryDisks ?? []).find((x) => x.slug === slug);
        return d?.downloads === 'on' && d.parked?.why === 'films-only' && canaryStageOn((k) => new StateStore(db).get(k), settings.get()) !== null;
      },
      log: (m) => app.log.info(m),
    });
    onFolderScanned((folder) => canary.scanned(folder));
    // Core's own adds (the owner's, Discovery's, Telegram's) ask the canary first (engines/library.ts).
    (await import('./engines/library.ts')).setCanaryClaim((tmdbId, back) => canary.claim(tmdbId, back));
    const { importLinks: importLinksNow } = await import('./notify/importlinks.ts');
    const stage = new PlacementStage({
      probe,
      links,
      canary,
      disks: {
        list: () => settings.get().libraryDisks ?? [],
        // One entry changed, read and written in one synchronous step (another change in between is kept).
        save: (slug, patch) => settings.update({ libraryDisks: (settings.get().libraryDisks ?? []).map((x) => (x.slug === slug ? { ...x, ...patch } : x)) }),
      },
      // Stage (a)'s disk: the first hard disk by the library disks' order (the small one, under 7.5 TB, is the fast
      // disk, left out as placement leaves it out), there now, its downloads off.
      pickDisk: (allowed) => {
        for (const d of settings.get().libraryDisks ?? []) {
          if ((d.downloads ?? 'off') !== 'off' || !allowed(d.slug) || !volumeMounted(d.root)) continue;
          let size = 0;
          try {
            const s = fsMod.statfsSync(d.root);
            size = s.blocks * s.bsize;
          } catch {
            continue;
          }
          if (size >= SMALL_BELOW) return { slug: d.slug, why: `the first hard disk in the list, ${Math.round(size / 1e12)} TB` };
        }
        return null;
      },
      // A library disk's file system as the Mac mounts it now (`mount`: hfs, apfs, …); not mounted or not read: not known.
      fsOf: async (slug) => {
        const root = settings.get().libraryDisks?.find((x) => x.slug === slug)?.root;
        if (!root || !volumeMounted(root)) return null;
        const { listDisks } = await import('./system/disks.ts');
        // 30 s at most (rule 7): no answer is not known.
        const mounts = await Promise.race([listDisks().catch(() => []), new Promise<never[]>((res) => setTimeout(() => res([]), 30_000).unref())]);
        const m = mounts.filter((x) => x.mountPoint !== '/' && (root === x.mountPoint || root.startsWith(`${x.mountPoint}/`))).sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0];
        return m?.fsType ?? null;
      },
      torrents: () => stack.engines().qbit.torrents(60_000).then((x) => x as never, () => null),
      seedMemory: () => seedMemory(new StateStore(db)),
      state: new StateStore(db),
      settings: () => settings.get(),
      waits,
      stack,
      locked: () => stageLocked({ library: libraryLocked(new StateStore(db)), moves: libraryDisks.movesRunning(), updateBusy: updateBusy() }),
      docker: (args) => docker(args, undefined, 20_000),
      log: (m) => app.log.info(m),
      migrateAuto: () => libraryDisks.migrateToAuto(),
      // Stage (b): wanted titles with no file get a home by the most room, a few at a time (system/repoint.ts).
      repoint: new (await import('./system/repoint.ts')).Repoint({
        state: new StateStore(db),
        radarr: () => stack.engines().radarr as never,
        sonarr: () => stack.engines().sonarr as never,
        // A list that tells nothing (qBittorrent still loading) is no list: a download on its way could not be seen.
        torrents: async () => {
          const l = (await stack.engines().qbit.torrents(60_000).catch(() => null)) as never as import('./system/quietall.ts').QuietRow[] | null;
          const { listTellsNothing } = await import('./system/quietall.ts');
          const memoryOf = (state: StateStore) => duty().memory(state);
          return l && !listTellsNothing(l, memoryOf(new StateStore(db)), Date.now()) ? (l as never) : null;
        },
        place: (kind) => libraryDisks.newItemsHome(kind, 're-point'),
        open: () => libraryDisks.placementOpen() && (settings.get().libraryDisks ?? []).some((x) => x.downloads === 'on' && !x.parked),
        diskOf: (await import('./notify/imports.ts')).diskOfContainerPath,
        log: (m) => app.log.info(m),
      }),
      // Stage (c)'s gate: the imports onto each disk since it turned on, read as linked or copied (notify/importlinks.ts).
      importRows: (since) => {
        if (!importLinksNow.instance) throw new Error('imports not read');
        return importLinksNow.instance.rowsSince(since);
      },
    });
    if (!process.env.NODE_TEST_CONTEXT) {
      placementStage.instance = stage;
      stage.start();
    }
    // Stopping one disk's downloads (no button yet): it drains; its torrents keep sharing until they are done.
    await app.register((await import('./routes/diskdownloads.ts')).diskDownloadsRoutes, { disks: () => settings.get().libraryDisks ?? [], drain: (slug) => stage.drain(slug, 'draining'), log: (m) => app.log.info(m) });
    // The keep-awake read (system/keepawake.ts): each hard library disk that holds a title, never Main nor the fast SSD.
    const { KeepAwake, keptAwake } = await import('./system/keepawake.ts');
    const { stageOn } = await import('./system/placementstage.ts');
    const { toHostPath: hostOf } = await import('./notify/imports.ts');
    // The engines' lists of files, read at most every half hour (a read every 4 minutes needs no fresher list).
    let filesKept: { at: number; files: { path: string; size: number }[] } | null = null;
    const libraryFiles = async () => {
      if (filesKept && Date.now() - filesKept.at < 30 * 60_000) return filesKept.files;
      const movies = await stack.engines().radarr.get<{ movieFile?: { path?: string; size?: number } }[]>('/movie', 120_000);
      const root = settings.get().libraryRoot ?? '';
      const files = movies.flatMap((m) => (m.movieFile?.path && (m.movieFile.size ?? 0) > 1e9 ? [{ path: hostOf(m.movieFile.path, root), size: m.movieFile.size! }] : []));
      filesKept = { at: Date.now(), files };
      return files;
    };
    const awake = new KeepAwake({
      state: new StateStore(db),
      disks: () =>
        keptAwake(settings.get().libraryDisks ?? [], stageOn((k) => new StateStore(db).get(k), settings.get()) !== null, (root) => {
          try {
            const s = fsMod.statfsSync(root);
            return s.blocks * s.bsize >= SMALL_BELOW;
          } catch {
            return false;
          }
        }),
      files: async (slug) => {
        const root = settings.get().libraryDisks?.find((d) => d.slug === slug)?.root;
        return root ? (await libraryFiles()).filter((f) => f.path.startsWith(`${root}/`)) : [];
      },
      log: (m) => app.log.info(m),
    });
    if (!process.env.NODE_TEST_CONTEXT) awake.start();
  }
  await app.register((await import('./routes/viewing.ts')).viewingRoutes, {
    state: new StateStore(db),
    settings,
    poke: viewing.poke,
    lists: () => afterViewing.lists(),
    startNow: (id) => afterViewing.startNow(id),
    cancel: (id) => afterViewing.cancel(id),
  });
  // Disk health: "I saw it" on a line of the two certain signs (system/disksigns.ts).
  await app.register((await import('./routes/diskhealth.ts')).diskHealthRoutes);
  // "Stop everything" (to unplug the disks): see system/quietall.ts. (Returned too: a test checks its wiring.)
  const { QuietAll } = await import('./system/quietall.ts');
  let quiet!: InstanceType<typeof QuietAll>;
  {
    // Not while something runs that unplugging the disks would break: a library copy or switch, items moving
    // between disks (the engines do that — stopping them would cut it short), or organizing.
    // (Also while the last switch is still bringing the engines and Plex back: its Plex start would land
    // after the disks were ejected.)
    const busy = () =>
      (['copying', 'copied', 'switching'].includes(migration.get().phase) || migration.get().engineHold || migration.get().plexStopped || libraryDisks.movesRunning() ? 'move_running' : null) ??
      (['scanning', 'identifying', 'applying'].includes(organizer.status().phase) ? 'organize_running' : null) ??
      // A disk being erased: a stop would eject the disks under the Mac's tool. (An erase begins only while everything
      // runs or is fully stopped, so this is only ever true at the start of a stop; "Start everything again" never asks.)
      // (A record left active for longer than an erase can take no longer holds a stop: `eraseHolds`.)
      // A disk rename (its Plex part included): a stop would end the very scan it waits for and give back a Plex
      // setting the rename owns.
      (renaming() ? 'rename_running' : null) ??
      // The move to a new Mac stops the engines and Plex itself, and resumes only what it paused.
      moveMacBusy((k) => new StateStore(db).get(k)) ??
      // A switch of the engines' host holds and starts the engines itself (stack/hostswitch.ts).
      (((p) => !!p && p !== 'done')(new StateStore(db).get<{ phase?: string }>('host.switch')?.phase) ? 'host_switch_running' : null) ??
      (eraseHolds(new StateStore(db)) ? 'disk_erase_running' : null);
    quiet = new QuietAll(stack, settings, new StateStore(db), (m) => app.log.info(m), busy);
    quiet.noteKept = (what) => kept.note('GET /api/quiet-all', what);
    quiet.notify = (event, params) => void notifier.onOperation(event, params).catch(() => {});
    // A short break's reminders: awaited by Stop everything (outside its turn), which marks one only once it went out.
    quiet.remind = (key, params) => notifier.onQuietReminder(key, params);
    quiet.canRemind = () => notifier.canRemind();
    // A short break that did not start is said once on Telegram (marked by Stop everything only once it went out).
    quiet.tellNotStarted = (p) => notifier.onShortNotStarted(p);
    // The installed sites' seeding guards have each made a round (none installed, or none with a guard: nothing to wait for).
    quiet.seedGuardRan = () => duty().guardRan?.() ?? true;
    // A stop or a start cut off by a restart of CineHarbor is carried on right away, then every minute.
    setTimeout(() => void quiet.tick().catch(() => {}), 5_000).unref();
    setInterval(() => void quiet.tick().catch(() => {}), 60_000).unref();
    const { answerSoon } = await import('./routes/soon.ts');
    // A refusal answers at once (409). Work that waits its turn behind a background round (the stop's own
    // pause behind the pause guard, with a slow qBittorrent) answers "on its way" after 20 seconds: away from
    // home a request is cut after 100, and the card follows the saved phase anyway.
    const wrap = async (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, fn: () => Promise<unknown>) => {
      try {
        return (await answerSoon(fn())).done ? { ok: true } : { ok: true, queued: true };
      } catch (err) {
        return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
      }
    };
    app.get('/api/quiet-all', async () => quiet.status());
    // `short: true` (only that) asks for a short break, with the time the question showed (`shownBy`, ms).
    app.post('/api/quiet-all/start', async (req, reply) => {
      const body = (req.body ?? {}) as { short?: unknown; shownBy?: unknown };
      return wrap(reply, () => quiet.start({ short: body.short === true, shownBy: body.shownBy }));
    });
    app.post('/api/quiet-all/resume', async (_req, reply) => wrap(reply, () => quiet.resume()));
  }
  // The engines' host (stack/hostswitch.ts): a Mac still on OrbStack is moved to Docker Desktop by Core itself, and its
  // card says where that stands. Started (carried on, its watch of the host that is not chosen, the move's look every
  // minute) by index.ts on a Mac. No tap switches the host any more (10 December 2026).
  {
    const { HostSwitch, hostSwitch, HostInstall } = await import('./stack/hostswitch.ts');
    const { hostRestart } = await import('./stack/hostrestart.ts');
    const { HOSTS, chosenHostId, hostInstalled, openHostInstaller, waitForHostInstall } = await import('./stack/hosts.ts');
    const { nobodyWatching } = await import('./system/viewing.ts');
    const st = new StateStore(db);
    const sw = new HostSwitch({
      state: st,
      stack,
      updating: () => ['installing', 'restarting'].includes(updater.status().state),
      hostRestarting: () => !!hostRestart.instance && (!!hostRestart.instance.active() || hostRestart.instance.working()),
      setupComplete: () => !!settings.get().setupComplete,
      // What Stop everything refuses too (above): stopping the engines would cut them in the middle.
      itemMoves: () => libraryDisks.movesRunning(),
      organizing: () => ['scanning', 'identifying', 'applying'].includes(organizer.status().phase),
      otherBusy: () => (renaming() ? 'rename_running' : null) ?? moveMacBusy((k) => st.get(k)),
      nobodyWatching: () => nobodyWatching(st),
      log: (m) => app.log.info(m),
      notify: (t) => {
        if (notifier.prefs().problems) void notifier.send(settings.get().language === 'en' ? t.en : t.he).catch(() => {});
      },
    });
    hostSwitch.instance = sw;
    const install = new HostInstall((m) => app.log.info(m), process.platform === 'darwin' ? { open: openHostInstaller, wait: () => waitForHostInstall(), installed: hostInstalled } : null);
    app.get('/api/stack/host', async () => {
      const running = await sw.running();
      const chosen = chosenHostId();
      // OrbStack is named only while the engines still run there (or a switch from it is the last thing said).
      const ids = chosen === 'orbstack' ? (['orbstack', 'docker-desktop'] as const) : (['docker-desktop'] as const);
      return {
        chosen,
        hosts: ids.map((id) => ({ id, name: HOSTS[id].name, installed: sw.installed(id), running: running[id] })),
        switch: sw.record(),
        working: sw.working(),
        leaving: sw.leaving(),
        other: sw.otherLook(),
        install: install.now,
      };
    });
    // The owner's one tap on Home (or Settings) for the move off OrbStack: an approval when OrbStack runs other things
    // too, or one more try after two that went back, only while Docker Desktop answers (asked here, 10 s at most).
    app.post('/api/stack/host/move', async (_req, reply) => {
      const r = await sw.moveNow();
      return r.ok ? { ...r, leaving: sw.leaving() } : reply.code(409).send({ error: r.error });
    });
    app.post('/api/stack/host/install', async (_req, reply) => {
      const r = install.start();
      return r.ok ? { ok: true, ...(r.joined ? { joined: true } : {}), install: install.now } : reply.code(409).send({ error: r.error });
    });
  }
  // "Move to a new Mac" (system/movemac.ts) and the checks after it (system/movechecks.ts). (Returned too: tests read it.)
  const { MovePrepare, WAIT_STEP } = await import('./system/movemac.ts');
  const { MoveChecks, afterView } = await import('./system/movechecks.ts');
  const { prepareWorld, checksWorld } = await import('./system/moveworld.ts');
  const { VERSION: coreVersion } = await import('./config.ts');
  const moveWorld = { db, stack, settings, secrets, state: new StateStore(db), channel: () => updater.channel, version: coreVersion, log: (m: string) => app.log.info(m) };
  // Everything the preparation must not cut: a library move or switch, items moving between disks, a disk rename or
  // erase, Organize, an update, the self-test, Stop everything, a disk disconnected on purpose.
  const moveBusy = () => {
    const st = new StateStore(db);
    const mig = migration.get();
    if (['copying', 'copied', 'switching'].includes(mig.phase) || mig.engineHold || mig.plexStopped) return 'library_move_running';
    if (libraryDisks.movesRunning() || st.get<{ stage?: string }>('disks.moveAll')?.stage && st.get<{ stage?: string }>('disks.moveAll')?.stage !== 'done') return 'move_running';
    if (renaming()) return 'rename_running';
    if (eraseActive(st)) return 'disk_erase_running';
    if (['scanning', 'identifying', 'applying'].includes(organizer.status().phase)) return 'organize_running';
    if (['downloading', 'installing', 'restarting'].includes(updater.status().state)) return 'update_running';
    if (selfTestBusy()) return 'selftest_running';
    if (quiet.get().phase !== 'idle') return 'stop_everything';
    if (st.get('disks.disconnected')) return 'disk_disconnected';
    // A season's files in a holding folder (engines/placeseason.ts): one such run at a time, and nothing above meanwhile.
    if (seasonPlaceOpenNow((k) => st.get(k))) return 'season_place_running';
    return null;
  };
  // A season's files moved on their disk (engines/placeseason.ts) only while nothing else moves the library or needs it
  // still: the engines up with no hold, and nobody watching (a file being played is not moved from under the TV).
  {
    const { viewingHold: watchingNow } = await import('./system/viewing.ts');
    seasonBusy = () =>
      (stack.phaseNow() !== 'ready' ? 'engines_not_ready' : null) ??
      (stack.holds().length ? 'engines_held' : null) ??
      moveBusy() ??
      (watchingNow(new StateStore(db), settings) ? 'viewing_now' : null);
    const { orderBusyOf } = await import('./engines/showorder.ts');
    orderBusy = () => {
      const st = new StateStore(db);
      const mig = migration.get();
      const moveAll = st.get<{ stage?: string }>('disks.moveAll');
      return orderBusyOf({
        watching: watchingNow(st, settings),
        libraryMove: ['copying', 'copied', 'switching'].includes(mig.phase) || !!mig.plexStopped,
        itemsMoving: libraryDisks.movesRunning() || (!!moveAll?.stage && moveAll.stage !== 'done'),
        diskRename: renaming(),
        diskErase: eraseActive(st),
        organize: ['scanning', 'identifying', 'applying'].includes(organizer.status().phase),
        stopEverything: quiet.get().phase !== 'idle',
        diskDisconnected: !!st.get('disks.disconnected'),
        moveMac: !!moveMacBusy((k) => st.get(k)),
        seasonPlace: seasonPlaceOpenNow((k) => st.get(k)),
      });
    };
    // Runs a restart cut, and imports still on their way, are carried on: soon after the start, then every 2 minutes.
    const { seasonTick } = await import('./engines/placeseason.ts');
    const tick = () => {
      if (stack.phaseNow() !== 'ready') return;
      // Then the "Download all missing" jobs (engines/bringfrom.ts): after a restart, and once a bring's run ended.
      void seasonTick(seasonDeps())
        .catch((err: unknown) => app.log.warn(`Put each file in its own episode, from the library: the round failed (${err instanceof Error ? err.message : String(err)})`))
        .then(() => import('./engines/bringfrom.ts'))
        .then(({ bringSearchTick }) => bringSearchTick(bringDeps() as never))
        // Deletes and undos of files set aside a restart cut, and the trash emptied after 7 days (engines/asidetrash.ts).
        .then(() => import('./engines/asidetrash.ts'))
        .then(({ asideTrashTick }) => asideTrashTick(seasonDeps()))
        .catch((err: unknown) => app.log.warn(`Bring from a download, then search: the round failed (${err instanceof Error ? err.message : String(err)})`));
    };
    setTimeout(tick, 90_000).unref();
    setInterval(tick, 2 * 60_000).unref();
    // A change of a show's episode ordering in Plex (engines/showorder.ts) carried on every minute, also after a restart.
    const { orderTick } = await import('./engines/showorder.ts');
    setInterval(() => void orderTick(orderDeps()).catch((err: unknown) => app.log.warn(`Plex numbering: the round failed (${err instanceof Error ? err.message : String(err)})`)), 60_000).unref();
    // "Check every episode" over every show (engines/episodecheck.ts): a few shows every 5 minutes, read-only, only while
    // the engines are ready and nobody watches.
    const { sweepTick, SWEEP_EVERY_MS } = await import('./engines/episodecheck.ts');
    const { ORDER_KEY } = await import('./engines/showorder.ts');
    const sweep = () =>
      void sweepTick({
        get: <T,>(p: string, ms?: number) => stack.engines().sonarr.get<T>(p, ms),
        plex: plexShowAsk(),
        store: new StateStore(db),
        torrents: async (show) => {
          const { torrentFilesOf } = await import('./engines/placebytitle.ts');
          return torrentFilesOf(stack.engines().qbit as never, show, 8_000);
        },
        // The same as a season's move: the engines ready and not held, no library job (a move, Stop everything, a disk
        // away…), nobody watching.
        busy: () => seasonBusy(),
        // A show CineHarbor itself changed (its numbering, a season put in place) is checked again at the next round.
        changedAt: (id) => {
          const st = new StateStore(db);
          const at = [...(st.get<{ seriesId: number; endedAt?: number }[]>(ORDER_KEY) ?? []), ...(st.get<{ seriesId: number; endedAt?: number }[]>('library.seasonPlace') ?? [])].filter((r) => r.seriesId === id && r.endedAt).map((r) => r.endedAt!);
          return at.length ? Math.max(...at) : null;
        },
        log: (m) => app.log.info(m),
      }).catch((err: unknown) => app.log.warn(`Check every episode: the round failed (${err instanceof Error ? err.message : String(err)})`));
    setInterval(sweep, SWEEP_EVERY_MS).unref();
  }
  const { nobodyWatching: nobodyNow } = await import('./system/viewing.ts');
  const { noViewingWaits: movingWaits } = await import('./system/nowatch.ts');
  const movePrep = new MovePrepare(
    prepareWorld(moveWorld, {
      busy: moveBusy,
      waits: movingWaits.instance,
      nobody: () => nobodyNow(new StateStore(db)),
      onTrial: () => updater.onTrial(),
      // The same exit an update uses; launchd starts Core again, into the handed-over page (index.ts).
      restart: () => void process.kill(process.pid, 'SIGTERM'),
    }),
  );
  movingWaits.instance?.register(WAIT_STEP, () => movePrep.afterViewing());
  const moveChecks = new MoveChecks(checksWorld(moveWorld, { updatesAnswered: () => new StateStore(db).get<string>('update.lastCheck') }));
  if (!process.env.NODE_TEST_CONTEXT) {
    setTimeout(() => void movePrep.tick().catch(() => {}), 5_000).unref();
    setInterval(() => void movePrep.tick().catch(() => {}), 60_000).unref();
    setTimeout(() => void moveChecks.round().catch(() => {}), 30_000).unref();
    setInterval(() => void moveChecks.round().catch(() => {}), 60_000).unref();
  }
  {
    const { answerSoon } = await import('./routes/soon.ts');
    const wrap = async (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, fn: () => Promise<unknown>) => {
      try {
        return (await answerSoon(fn())).done ? { ok: true } : { ok: true, queued: true };
      } catch (err) {
        return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
      }
    };
    app.get('/api/move-mac', async () => {
      const p = movePrep.get();
      return { prepare: { ...p, working: movePrep.working }, blocked: p.phase === 'idle' ? moveBusy() : null, after: afterView(moveChecks.get(), moveChecks.manifest()), handedOver: null };
    });
    app.post('/api/move-mac/start', async (_req, reply) => wrap(reply, () => movePrep.start()));
    app.post('/api/move-mac/cancel', async (_req, reply) => wrap(reply, () => movePrep.cancel()));
    app.post('/api/move-mac/retry', async (_req, reply) => wrap(reply, () => movePrep.retry()));
    app.post('/api/move-mac/checks/again', async (_req, reply) => wrap(reply, () => moveChecks.round(true)));
    app.post('/api/move-mac/checks/hide', async (_req, reply) => {
      try {
        moveChecks.hide();
        return { ok: true };
      } catch (err) {
        return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
      }
    });
  }
  const shrink = new LibraryShrink(new StateStore(db), settings, secrets, stack, (m) => app.log.info(m));
  // What plays now, so that the analysis does not suggest moving a title being watched. No Plex connected: nothing
  // plays through it; Plex that did not answer: null (the analysis then says it could not tell).
  shrink.playingNow = async () => {
    const s = secrets.get();
    if (!s.plexToken) return [];
    const { PlexClient } = await import('./plex/plex.ts');
    const { playingTitles } = await import('./tv/remote.ts');
    return playingTitles(new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor'), new StateStore(db), stack.engines()).catch(() => null);
  };
  await app.register(migrateRoutes, { migration, shrink, state: new StateStore(db), erasePending: (m) => diskErase.pendingAt(m) });
  app.get('/api/backup', async () => {
    const { BACKUP_DIR } = await import('./system/backup.ts');
    return { dir: BACKUP_DIR, last: new StateStore(db).get('backup.last') };
  });
  app.post('/api/backup/run', async () => {
    const { runBackup } = await import('./system/backup.ts');
    return runBackup(db, stack, new StateStore(db), (m) => app.log.info(m));
  });
  const newOnly = new NewOnly(stack, new StateStore(db), (m) => app.log.info(m));
  app.get('/api/downloads/new-only', async () => {
    const st = new StateStore(db).get<{ mode?: string }>('downloads.newOnly');
    return { on: newOnlyOn(new StateStore(db)), mode: st ? (st.mode ?? 'new') : 'all', held: newOnly.held() };
  });
  app.post<{ Body: { on?: boolean; mode?: 'all' | 'new' | 'finish' } }>('/api/downloads/new-only', async (req, reply) => {
    const mode = req.body?.mode ?? (req.body?.on ? 'new' : 'all');
    // Picking a mode resumes a pause: not one that Stop everything or the library switch holds.
    const { downloadsPaused, pauseOwner, pauseEndsItself } = await import('./engines/pause.ts');
    const owner = downloadsPaused(new StateStore(db)) ? pauseOwner(new StateStore(db)) : null;
    if (owner) return reply.code(409).send({ error: `paused_by_${owner}`, endsItself: pauseEndsItself(new StateStore(db)) });
    // The mode change takes its turn behind a round that may be waiting on a slow qBittorrent: after 20
    // seconds the request answers "on its way" (away from home it would be cut at 100 and look failed).
    const { answerSoon } = await import('./routes/soon.ts');
    const r = await answerSoon(mode === 'all' ? newOnly.disable() : newOnly.enable(mode));
    return r.done ? { ok: true, mode, count: r.value } : { ok: true, mode, queued: true };
  });
  app.post<{ Body: { hash?: string } }>('/api/downloads/new-only/allow', async (req, reply) => {
    if (!req.body?.hash) return reply.code(400).send({ error: 'hash' });
    const { answerSoon } = await import('./routes/soon.ts');
    return (await answerSoon(newOnly.allow(req.body.hash))).done ? { ok: true } : { ok: true, queued: true };
  });
  // Downloads with no source (engines/stuck.ts): Home's group and its button. Both answer from the stored record at once;
  // the searches run in the machine's own round (started in index.ts).
  const { StuckDownloads } = await import('./engines/stuck.ts');
  const stuck = new StuckDownloads(stack, new StateStore(db), settings, (m) => app.log.info(m), (kind, ids) => priority.request(kind, ids), (hash) =>
    // Let through "finish started only" (newonly's own "Download now"); with no mode on there is nothing to let through.
    newOnlyOn(new StateStore(db)) ? newOnly.allow(hash) : Promise.resolve(),
  );
  app.get('/api/downloads/stuck', async () => stuck.view());
  // With `hashes`: the owner's tap on one row of Home's list (that download alone, by the same rule and the same work).
  app.post<{ Body: { hashes?: unknown } | null }>('/api/downloads/stuck/search', async (req, reply) => {
    const hashes = req.body?.hashes;
    if (hashes !== undefined && !(Array.isArray(hashes) && hashes.length > 0 && hashes.length <= 100 && hashes.every((h) => typeof h === 'string' && /^[0-9a-f]{40}$/i.test(h))))
      return reply.code(400).send({ error: 'hashes' });
    // While paused nothing is searched or taken: said at once, nothing saved.
    const { downloadsPaused } = await import('./engines/pause.ts');
    if (downloadsPaused(new StateStore(db))) return reply.code(409).send({ error: 'downloads_paused' });
    const r = stuck.searchAll(hashes as string[] | undefined);
    if (r.refused) return reply.code(409).send({ error: r.refused, ...(r.left ? { left: r.left } : {}) });
    return { ok: true, ...r };
  });
  void migration.resume().catch((err) => app.log.error(`Library move: could not pick up after the restart — ${err instanceof Error ? err.message : err}`));
  // An update waits for work its restart would cut off (organizing moves files and renames at the end).
  // ... and for a disk being erased (44 minutes at the most): the record survives a restart, but the process that saw
  // the Mac's tool end is the only one that may say "the Mac did not erase it".
  // A self-test playing its ways (tv/selftest.ts; bounded, about two and a half minutes a way): an automatic update
  // waits for it, as for Organize, and installs at its next round.
  updater.setBusyCheck(updateBusy);
  organizer.scanRefused = () => (eraseActive(new StateStore(db)) ? 'disk_erase_running' : null);
  // After a restart the erase only looks at what the Mac shows (nothing is erased again).
  void diskErase.resume().catch((err) => app.log.error(`Disk erase: could not pick up after the restart — ${err instanceof Error ? err.message : err}`));
  // ... and the automatic install, or a restart it made due, waits for a viewing (12 hours at most for the
  // install, inside the restart's six). The owner's own tap is not held.
  updater.viewingHold = () => viewingHold(new StateStore(db), settings);
  updater.log = (m) => app.log.info(m);
  // After a disk rename that ended: how many stored values still begin with the name it no longer bears (0 expected).
  const renameLeft = () => {
    const r = new StateStore(db).get<{ phase?: string; fromMount?: string; toMount?: string }>('disks.rename');
    const other = r?.phase === 'done' ? r.fromMount : r?.phase === 'undone' ? r.toMount : null;
    if (!other) return null;
    return storedPathCounts(db, other).reduce((n, x) => n + x.starts, 0);
  };
  // "State now": one line per state machine and what should never be true (also the top of every report).
  app.get('/api/state', async () => {
    const { readStateNow, formatStateNow } = await import('./system/statenow.ts');
    const lines = await readStateNow({ state: new StateStore(db), stack, updater, organizer, settings, secrets, storedUnderOther: renameLeft, erase: diskErase, silent: () => silent.said(), kept: () => kept.counts(), keptDisk: () => kept.diskSaid() });
    return { lines, broken: lines.reduce((n, l) => n + (l.broken?.length ?? 0), 0), text: formatStateNow(lines) };
  });
  // The same checks every five minutes, written to the log only when they change: a report taken hours
  // later then shows when something that should never be true began, and when it ended.
  {
    let before: string[] = [];
    const look = async () => {
      const { readStateNow, brokenChange } = await import('./system/statenow.ts');
      const change = brokenChange(before, await readStateNow({ state: new StateStore(db), stack, updater, organizer, settings, secrets, storedUnderOther: renameLeft, erase: diskErase, silent: () => silent.said(), kept: () => kept.counts(), keptDisk: () => kept.diskSaid() }));
      before = change.now;
      if (change.log) app.log.warn(change.log);
    };
    setInterval(() => void look().catch(() => {}), 5 * 60_000).unref();
  }
  app.get('/api/diagnostics', async (_req, reply) => {
    const { buildDiagnostics } = await import('./system/diagnostics.ts');
    // Asked by the owner (the download): the report may ask Plex about the playing title's subtitle.
    const text = await buildDiagnostics({ settings, secrets, stack, updater, organizer, db, state: new StateStore(db), asked: true, erase: diskErase, silent: () => silent.said(), kept: () => kept.counts(), keptDisk: () => kept.diskSaid() });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    return reply
      .header('content-type', 'text/plain; charset=utf-8')
      .header('content-disposition', `attachment; filename="cineharbor-diagnostics-${stamp}.txt"`)
      .send(text);
  });
  app.get('/api/diagnostics/remote', async () => ({ configured: !!secrets.get().diagnosticsToken, repo: secrets.get().diagnosticsRepo ?? null }));
  app.post<{ Body: { token?: string } }>('/api/diagnostics/remote', async (req, reply) => {
    const token = (req.body?.token ?? '').trim();
    if (!token) {
      secrets.set({ diagnosticsToken: undefined, diagnosticsRepo: undefined });
      return { ok: true };
    }
    const { detectDiagnosticsRepo } = await import('./system/diagnostics.ts');
    try {
      const repo = await detectDiagnosticsRepo(token);
      if (!repo) return reply.code(400).send({ error: 'repo_not_found' });
      secrets.set({ diagnosticsToken: token, diagnosticsRepo: repo });
      return { ok: true, repo };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });
  /**
   * Builds the system log and sends it to the user's private repo. `asked`: the owner tapped Send (the automatic
   * reports, every 12 hours and after an update, and their retries, ask Plex nothing about subtitles).
   */
  const sendLog = async (asked = false): Promise<string> => {
    const { buildDiagnostics, detectDiagnosticsRepo, redact, sendDiagnostics } = await import('./system/diagnostics.ts');
    const token = secrets.get().diagnosticsToken;
    if (!token) throw new Error('not_configured');
    // Installs set up before the repo was stored: detect it once from the token.
    let repo = secrets.get().diagnosticsRepo;
    if (!repo) {
      repo = (await detectDiagnosticsRepo(token)) ?? undefined;
      if (!repo) throw new Error('repo_not_found');
      secrets.set({ diagnosticsRepo: repo });
    }
    const files: Record<string, string> = { 'diagnostics.txt': await buildDiagnostics({ settings, secrets, stack, updater, organizer, db, state: new StateStore(db), asked, erase: diskErase, silent: () => silent.said(), kept: () => kept.counts(), keptDisk: () => kept.diskSaid() }) };
    if (organizer.items().length) files['organize-report.txt'] = redact(organizer.report(), []);
    return sendDiagnostics(token, repo, files);
  };
  /**
   * Sending runs in the background (one at a time) and the page asks how it went: a phone that leaves the
   * app, or a slow report, must not leave the button stuck with no way to send again.
   */
  let sending: { state: 'sending' | 'sent' | 'failed'; startedAt: number; finishedAt?: number; folder?: string; error?: string } | null = null;
  const startSend = () => {
    if (sending?.state === 'sending') return;
    const t0 = Date.now();
    sending = { state: 'sending', startedAt: t0 };
    let timer: NodeJS.Timeout | undefined;
    void Promise.race([sendLog(true), new Promise<string>((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), 6 * 60_000)))])
      .then((folder) => {
        sending = { state: 'sent', startedAt: t0, finishedAt: Date.now(), folder };
        new StateStore(db).set('diagnostics.lastSent', new Date().toISOString());
        app.log.info(`System log sent (${folder}, ${Math.round((Date.now() - t0) / 1000)}s)`);
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        sending = { state: 'failed', startedAt: t0, finishedAt: Date.now(), error: msg };
        // Kept in the app's own log, so the next report that does arrive says why this one did not.
        app.log.info(`Sending the system log failed after ${Math.round((Date.now() - t0) / 1000)}s: ${msg}`);
      })
      .finally(() => clearTimeout(timer));
  };
  app.post('/api/diagnostics/send', async () => {
    startSend();
    return { ok: true, ...sending };
  });
  app.get('/api/diagnostics/send', async () => sending ?? { state: 'idle' });
  // Every 12 hours (when sending is set up and not turned off): a regular record to look back at.
  const autoLog = setInterval(async () => {
    const st = new StateStore(db);
    if (settings.get().autoDiagnostics === false || !secrets.get().diagnosticsToken) return;
    const last = st.get<string>('diagnostics.lastAuto');
    if (last && Date.now() - Date.parse(last) < 12 * 3_600_000) return;
    // Marked sent only once it was: a failed send is tried again on the next check (15 min), not in 12 h.
    await sendLog()
      .then((f) => {
        st.set('diagnostics.lastAuto', new Date().toISOString());
        st.set('diagnostics.lastSent', new Date().toISOString());
        app.log.info(`System log sent automatically (${f})`);
      })
      .catch((err) => app.log.info(`Automatic system log failed: ${err instanceof Error ? err.message : err}`));
  }, 15 * 60_000);
  autoLog.unref();
  // After every update: a log 4 minutes later (the engines have restarted by then), to see the new
  // version working — even when the engines did not come up.
  {
    const { VERSION } = await import('./config.ts');
    const st = new StateStore(db);
    if (st.get<string>('diagnostics.lastVersion') !== VERSION) {
      setTimeout(async () => {
        // (Also "automatic": not sent when automatic sending is turned off.)
        if (settings.get().autoDiagnostics === false || !secrets.get().diagnosticsToken) return;
        await sendLog()
          .then((f) => {
            st.set('diagnostics.lastVersion', VERSION);
            st.set('diagnostics.lastSent', new Date().toISOString());
            app.log.info(`System log sent after updating to ${VERSION} (${f})`);
          })
          .catch((err) => app.log.info(`System log after the update failed: ${err instanceof Error ? err.message : err}`));
      }, 4 * 60_000).unref();
    }
  }
  app.get('/api/diagnostics/auto', async () => {
    const st = new StateStore(db);
    return { enabled: settings.get().autoDiagnostics !== false, last: st.get<string>('diagnostics.lastSent') ?? st.get<string>('diagnostics.lastAuto') };
  });
  // The icon in the Mac's menu bar asks this every minute (system/menubar.ts): Home's own health, counted. It shares
  // Home's build (one a minute at most) and waits 8 s for it at most: a slow check is not "Core does not answer".
  app.get('/api/menubar', async () => {
    const { buildHealth } = await import('./system/health.ts');
    const { menuBarAnswer } = await import('./system/menubar.ts');
    let timer: NodeJS.Timeout | undefined;
    const built = buildHealth({ stack, settings, secrets, state: new StateStore(db), page: silent }).catch(() => null);
    const items = await Promise.race([built, new Promise<null>((r) => (timer = setTimeout(() => r(null), 8_000)))]).finally(() => clearTimeout(timer));
    // Read after the wait (rule 3).
    const s = settings.get();
    return menuBarAnswer({ items, lang: s.language, setupComplete: !!s.setupComplete, report: { configured: !!secrets.get().diagnosticsToken, sending }, now: Date.now() });
  });
  // At every start the running version's icon is put in place (an update brings a new one; a rollback the old one),
  // in the background: nothing about the icon may hold up or stop Core. Not under tests (it would touch the
  // developer's own menu bar), and only for a real install, which runs from versions/<v>.
  if (process.platform === 'darwin' && !process.env.NODE_TEST_CONTEXT && updater.installed) {
    const { MenuBar, macMenuBar } = await import('./system/menubar.ts');
    const { PORT } = await import('./config.ts');
    const appDir = process.env.CINEHARBOR_APP_DIR ?? path.join(os.homedir(), 'Library', 'Application Support', 'CineHarbor', 'app');
    const icon = (MenuBar.instance = new MenuBar(macMenuBar(appDir, updater.version, PORT)));
    void icon
      .sync()
      .then((o) => (o.startsWith('failed') ? app.log.warn(`Menu bar icon: ${icon.said()?.state}`) : o !== 'same' && app.log.info(`Menu bar icon: ${icon.said()?.state}`)))
      .catch(() => {});
  }
  await app.register(remoteRoutes, { remote: new RemoteAccess(secrets, new StateStore(db), stack, (m) => app.log.warn(m)) });


  // "Watch in Plex" from Telegram: opens the Plex app (see plex/openpage.ts).
  app.get<{ Querystring: Record<string, unknown> }>('/open/plex', async (req, reply) => {
    const { plexOpenPage } = await import('./plex/openpage.ts');
    const html = plexOpenPage(req.query);
    if (!html) return reply.code(400).type('text/plain').send('bad_link');
    return reply.header('Cache-Control', 'no-store').header('X-Robots-Tag', 'noindex').type('text/html; charset=utf-8').send(html);
  });

  if (fs.existsSync(PUBLIC_DIR)) {
    // index.html must never be cached (it points at the current build's hashed assets).
    await app.register(fastifyStatic, {
      root: PUBLIC_DIR,
      setHeaders: (res, filePath) => {
        // Only the build's hashed files (assets/) never change; icons and the manifest keep their names.
        res.header('Cache-Control', filePath.endsWith('.html') ? 'no-cache' : /[\\/]assets[\\/]/.test(filePath) ? 'public, max-age=31536000, immutable' : 'public, max-age=86400');
      },
    });
    // SPA fallback: any non-API GET serves index.html.
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.header('Cache-Control', 'no-cache').sendFile('index.html');
      return reply.code(404).send({ error: 'not_found' });
    });
  }

  // Not returned bare: Fastify instances are thenables, so `await buildServer()` would unwrap them.
  // A rename left on its way by the Core before this one is carried on, then every minute.
  rename.resume();
  rename.start();
  return { app, stack, settings, secrets, discovery, updater, imports, notifier, organizer, priority, newOnly, stuck, quiet, movePrep, moveChecks, soundPass, marks, state: new StateStore(db) };
}
