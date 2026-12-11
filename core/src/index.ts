import { PlexClient } from './plex/plex.ts';
import { endCore } from './system/shutdown.ts';
import { ensureDirs, HOST, PORT, VERSION } from './config.ts';
import { openDb } from './db.ts';
import { buildServer } from './server.ts';
import { startScheduler } from './discovery/scheduler.ts';
import { startDownloadsRevive, startSelfHeal, startVpnWatchdog } from './stack/watchdog.ts';
import { startEngineSearches } from './stack/searches.ts';
import { startSpaceMonitor } from './system/space.ts';
import { startStalledCleaner } from './engines/stalled.ts';
import { sites } from './sites/index.ts';
import type { SiteCtx, SiteHelpers } from './sites/site.ts';
import { startHealthAlerts } from './system/health.ts';
import { startDiskAwayAlerts } from './system/diskaway.ts';
import { runSeenAlert } from './stack/diskseen.ts';
import { startDeadIndexerCleaner } from './engines/deadindexers.ts';

ensureDirs();
const db = openDb();
// A build with no private site on an install that holds a site's data (sites/index.ts): nothing is started. With no
// site every torrent is public, and the stalled cleaner would delete the site's unfinished downloads. Core ends here
// with a failure: a version on trial is counted as failing to start and rolled back by the launcher after its third
// try (the way any failed start is: `pending` in updater/updater.ts); one installed by hand stays down, its log saying why.
{
  const { StateStore } = await import('./discovery/candidates.ts');
  const { siteDataLeft, noteSites } = await import('./sites/index.ts');
  const stored = new StateStore(db);
  const left = siteDataLeft((k) => stored.get(k));
  if (left) {
    console.error(`CineHarbor ${VERSION} does not start: ${left}`);
    db.close();
    process.exit(1);
  }
  // A build with a site leaves its mark, so that a build without one knows this install even before the guard has a record.
  noteSites(stored);
}
// A library disk's rename left the stored paths to be moved (system/diskrename.ts): done here, before any module has
// read one, so nothing can write an old path back. Never throws (a failed sweep turns the rename back).
await (await import('./system/diskrename.ts'))
  .renameAtStart(db, { stackDir: (await import('./stack/layout.ts')).STACK_DIR, dataDir: (await import('./config.ts')).DATA_DIR, log: (m) => console.log(m) })
  .catch((err) => console.error(`Disk rename: the start's step failed (${err})`));
// The move to a new Mac (system/movemac.ts): which Mac is this? The same one that handed over serves only its
// handed-over page (no engines, no timers); another Mac with a move manifest is the arrival (the move's hold let go,
// its checks begin). Decided before anything else starts.
{
  const { StateStore } = await import('./discovery/candidates.ts');
  const mv = await import('./system/movemac.ts');
  const { STACK_DIR } = await import('./stack/layout.ts');
  const st = new StateStore(db);
  const fs = await import('node:fs');
  const holds = (() => {
    try {
      return JSON.parse(fs.readFileSync(`${STACK_DIR}/holds.json`, 'utf8')) as string[];
    } catch {
      return [];
    }
  })();
  const prepare = st.get<import('./system/movemac.ts').PrepareState>(mv.PREPARE_KEY);
  const manifest = st.get<import('./system/movemac.ts').MoveManifest>(mv.MANIFEST_KEY);
  // The Mac's tools are asked only when a move was prepared (an ordinary start runs none of them).
  const uuid = mv.needsHardwareId({ prepare, manifest }) ? await mv.readHardwareUuid().catch(() => null) : null;
  const mode = mv.startMode({ prepare, manifest, after: st.get(mv.AFTER_KEY), uuid, holds });
  if (mode === 'arrive') mv.arrive({ state: st, log: (m) => console.log(m) });
  if (mode === 'handed_over') {
    const { buildHandedOver } = await import('./system/handedover.ts');
    const { docker } = await import('./stack/docker.ts');
    const { app: page, stop } = await buildHandedOver({ db, docker: (a) => docker(a), restart: () => void process.kill(process.pid, 'SIGTERM'), log: (m) => console.log(m) });
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => endCore(async () => (stop(), await page.close(), db.close())));
    await page.listen({ port: PORT, host: HOST });
    page.log.info(`CineHarbor ${VERSION}: this Mac handed over to a new one — only the handed-over page is served`);
    // Nothing else of Core starts on this Mac.
    await new Promise<never>(() => {});
  }
}
const { app, stack, settings, secrets, discovery, updater, imports, notifier, priority, newOnly, stuck, state } = await buildServer(db);
const stopScheduler = startScheduler(discovery, settings);
const stopWatchdog = startVpnWatchdog(stack, settings);
const { recordFix } = await import('./system/autofix.ts');
const fixLog = (m: string) => {
  app.log.info(m);
  // Counting what was fixed by itself is a nicety. Every background round logs through here, some from
  // inside their own catch: a database that cannot be written (the Mac's disk full) must not turn a log
  // line into the end of Core.
  try {
    recordFix(state, m);
  } catch {
    /* not counted */
  }
};
const stopSelfHeal = startSelfHeal(stack, settings, fixLog);
const stopRevive = startDownloadsRevive(stack, fixLog);
const stopBackup = (await import('./system/backup.ts')).startWeeklyBackup(db, stack, settings, state, (m) => app.log.info(m));
const stopUpdater = updater.start();
const stopSearches = startEngineSearches(stack, settings, state);
const stopImports = imports.start();
const stopPriority = priority.start();
const stopNewOnly = newOnly.start();
const stopNotifier = notifier.start();
// Core standing still (system/stallwatch.ts): a second thread tells the owner on Telegram when Core's own thread has
// not moved for three minutes (a write that macOS holds until a window on the Mac's screen is answered).
const stallMod = await import('./system/stallwatch.ts');
const stopStallWatch = stallMod.startStallWatch({
  config: () => {
    const token = secrets.get().telegramToken;
    const chatId = notifier.chatId();
    if (!token || chatId == null || !notifier.prefs().problems) return null;
    const { STALL_TEXT } = stallMod;
    const t = settings.get().language === 'en' ? STALL_TEXT.en : STALL_TEXT.he;
    return { api: process.env.CINEHARBOR_TELEGRAM_API ?? 'https://api.telegram.org', token, chatId, stuck: t.stuck, back: t.back };
  },
  record: (s) => state.set(stallMod.STALL_KEY, stallMod.addStall(state.get(stallMod.STALL_KEY), s)),
  log: (m) => app.log.warn(m),
});
// Each installed private site's timers (sites/index.ts), here where the site's were before the split, in the list's order.
const siteCtx: SiteCtx = { stack, settings, secrets, state, notify: (text) => void notifier.send(text).catch(() => {}), log: (m) => app.log.info(m), fixLog };
const siteTimers: { stop(): void }[] = [];
for (const s of sites()) if (s.boot) siteTimers.push(await s.boot(siteCtx));
const stopPauseGuard = (await import('./engines/pause.ts')).startPauseGuard(stack, state, fixLog);
// Each installed private site's timers that hand their work to the pause's switches (sites/index.ts), right after the
// pause's guard, where the site's were before the split.
const siteAfterPause: { stop(): void }[] = [];
for (const s of sites()) if (s.afterPause) siteAfterPause.push(await s.afterPause(siteCtx));
// The private sites' helper programs in containers of their own, loaded before the switch below
// so that its hooks can tell them; none is made or started yet.
const siteHelpers: SiteHelpers[] = [];
for (const s of sites()) if (s.helpers) siteHelpers.push(await s.helpers(siteCtx));
// The switch of the engines' host (stack/hostswitch.ts), carried on from its saved phase BEFORE the sites' helpers are
// started below: a helper refuses to start while a switch is on its way (a helper made on the old host would come
// back there beside the new one), and starts on the chosen host once the switch has ended, whatever its outcome. Then
// a look at the host that is not chosen at once and every 5 minutes, and the tries after a switch that left the
// engines held. On a Mac only.
let stopHostSwitch = () => {};
if (process.platform === 'darwin') {
  const { hostSwitch } = await import('./stack/hostswitch.ts');
  const sw = hostSwitch.instance;
  if (sw) {
    sw.afterEnd = () => {
      for (const h of siteHelpers) h.hostSwitchEnded();
    };
    sw.helpersSettled = () => Promise.all(siteHelpers.map((h) => h.hostSwitchSettled())).then(() => {});
    stopHostSwitch = sw.start();
  }
}
for (const h of siteHelpers) await h.start();
const stopDeadIndexers = startDeadIndexerCleaner(stack, state, (m) => app.log.info(m));
// The VPN's only messages come from here, under the "Problems" switch of the Telegram card.
const stopHealthAlerts = startHealthAlerts({ stack, settings, secrets, state }, (text) => void notifier.send(text).catch(() => {}), { problems: () => notifier.prefs().problems });
// A library disk away for three minutes, by its name, and back (system/diskaway.ts): under the same switch.
const stopDiskAway = startDiskAwayAlerts({ stack, settings, state }, (text) => void notifier.send(text).catch(() => {}), { problems: () => notifier.prefs().problems, log: (m) => app.log.warn(m) });
// A disk the download program does not see from inside (docs 6.25): told once, and once when it is back.
const stopSeenAlert = (() => {
  const id = setInterval(() => {
    try {
      runSeenAlert({ state, settings }, (text) => void notifier.send(text).catch(() => {}), () => notifier.prefs().problems);
    } catch (e) {
      app.log.warn(`Disk not seen alert: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, 60_000);
  id.unref?.();
  return () => clearInterval(id);
})();
// The home-network watch: a look at the router, the internet and the engines' host every 30 seconds, for the
// report's "network in the last hour". In memory only; on a Mac only (the router is found with the Mac's tools).
// "The engines' host does not answer" rides on the watch's rounds (no timer of its own): it only says so, on Home's
// health card, in the alerts above, in State now and in the report. On a Mac only, as the watch is.
if (process.platform === 'darwin') {
  const { homeNetworkWatch } = await import('./system/netwatch.ts');
  const { HostSilence, hostSilence, silenceSnapshot } = await import('./system/hostsilent.ts');
  // At the start of each silence, what the Mac looks like (OrbStack's own program, the copies, the memory), with whether
  // Core's own disk copy runs: a title of a move-all, or the whole library's move. Fixed words, never a title.
  const copying = () => {
    const q = state.get<{ stage?: string; titles?: { phase?: string }[] }>('disks.moveAll');
    if (q && q.stage !== 'done' && q.titles?.some((t) => t.phase === 'copying')) return 'a title of a move-all';
    return state.get<{ phase?: string }>('migrate')?.phase === 'copying' ? 'the library to another disk' : null;
  };
  const { torrentStatesLine } = await import('./engines/stucklimit.ts');
  const silence = new HostSilence({ watch: homeNetworkWatch, stack, state, snapshot: () => silenceSnapshot(copying, () => torrentStatesLine(state, Date.now())) });
  hostSilence.instance = silence;
  homeNetworkWatch.afterRound = () => silence.step();
}
// The engines' host restarted by Core when it has not answered for five minutes (stack/hostrestart.ts): at most once in
// 30 minutes and three times in six hours, never while something holds the engines on purpose. On a Mac only, as the
// fact it reads. A restart left on its way by the Core before this one is carried on (or ended as cut) at its start.
let stopHostRestart = () => {};
if (process.platform === 'darwin') {
  const { HostRestart, hostRestart } = await import('./stack/hostrestart.ts');
  const { hostSilence } = await import('./system/hostsilent.ts');
  const { castVideo } = await import('./tv/cast/manager.ts');
  const { airplayVideo } = await import('./tv/airplay/manager.ts');
  const restart = new HostRestart({
    said: () => hostSilence.instance?.said() ?? { state: 'unsaid' },
    stack,
    state,
    updating: () => ['installing', 'restarting'].includes(updater.status().state),
    setupComplete: () => !!settings.get().setupComplete,
    log: fixLog,
    // Under the "Problems" switch of the Telegram card, in the owner's language (read when it goes out).
    notify: (t) => {
      if (notifier.prefs().problems) void notifier.send(settings.get().language === 'en' ? t.en : t.he).catch(() => {});
    },
    // Fixed words and counts: whether somebody watches, and how many plays on TVs Core follows.
    playing: () => {
      const v = state.get<{ on?: boolean; read?: { seen?: string; players?: number } | null }>('viewing.state');
      const watch = v?.on ? `viewing mode on (${v.read?.seen ?? 'not known'}, ${v.read?.players ?? 0} player(s))` : 'viewing mode off';
      return `${watch}; plays followed on TVs: ${castVideo.instance?.summary().running ?? 0} by Cast, ${airplayVideo.instance?.summary().running ?? 0} by AirPlay`;
    },
  });
  hostRestart.instance = restart;
  // The engines' start does not open the host while this quits and opens it (rule 4).
  stack.hostRestarting = () => restart.quittingOrOpening();
  stopHostRestart = restart.start();
}
const stopNetWatch = process.platform === 'darwin' ? (await import('./system/netwatch.ts')).homeNetworkWatch.start() : () => {};
// Disk health, step 1: the kernel's counters of every disk once a minute, and when each was attached (system/diskcounters.ts).
// It reads the Mac's registry only, never a disk; the facts reader of "Library disks — what they are" is the one place
// that asks the Mac about a volume, and the log watch asks it through `diskFactsReader`. Never awaited here.
let stopDiskCounters = () => {};
if (process.platform === 'darwin') {
  const { startDiskCounters } = await import('./system/diskcounters.ts');
  const { diskFactsReader, rolesNow } = await import('./system/diskwatchseam.ts');
  const { askDiskFacts } = await import('./system/diskwhat.ts');
  const facts = () => askDiskFacts(rolesNow({ stack, settings, state }));
  diskFactsReader.ask = facts;
  stopDiskCounters = startDiskCounters({ db, state, roles: () => rolesNow({ stack, settings, state }), facts, log: fixLog });
}
// Each installed private site's seeding guard, here where the site's was before the split.
const seedGuards: { stop(): void }[] = [];
for (const s of sites()) if (s.seedGuard) seedGuards.push(await s.seedGuard(siteCtx));
// Also still while a disk rename's torrent check has not passed (system/diskrename.ts, `torrentsChecked`): the cleaner
// judges a disk by Core's view, and qBittorrent's first states after the start are not yet known to be right.
const stopStalled = startStalledCleaner(stack, settings, fixLog, {
  // Plex's numbering, for a file of "Put each file in its own episode" that is sent again after a restart.
  plex: async (show) => {
    const s = secrets.get();
    if (!s.plexToken) return null;
    const { PlexClient, plexShowEpisodes } = await import('./plex/plex.ts');
    return plexShowEpisodes(new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor'), show);
  },
  store: state, paused: () => !!state.get<{ at?: string }>('downloads.paused')?.at || state.get<{ torrentsChecked?: boolean }>('disks.rename')?.torrentsChecked === false, onReleased: (h) => state.set('seed.released', [...new Set([...(state.get<string[]>('seed.released') ?? []), h])].slice(-500)) });
// A site or pack torrent left in error, or whole but not seeding: its files checked again, then started (engines/mend.ts).
const stopMend = (await import('./engines/mend.ts')).startMend(stack, settings, state, fixLog);
// Downloads with no source: their clocks, and another version looked for once one is stuck long enough (engines/stuck.ts).
const stopStuck = stuck.start();
// Old shows: a season pack instead of many stuck single episodes.
const stopPacks = (await import('./engines/seasonpacks.ts')).startSeasonPacks(stack, settings, state, fixLog);
// AV1: a count of the AV1 downloads the engines take (it only counts), and the housekeeping of what the TVs play.
const stopAv1Count = (await import('./engines/av1grabs.ts')).startAv1Count(stack, settings, state, fixLog);
(await import('./tv/av1lesson.ts')).av1LogTo((m) => app.log.info(m));
// One episode taken out of a season pack (chosen by hand): only its files, then the pack leaves the queue.
const stopPartialPacks = (await import('./engines/partialpack.ts')).startPartialPacks(stack, state, fixLog);
// A season pack numbered otherwise than the library is not imported over a season the library already has
// (engines/packhold.ts): asked every minute, while it still downloads. Not before setup, nor while the engines are not up.
const stopPackHold = (await import('./engines/packhold.ts')).startPackHold(async () => (settings.get().setupComplete && (await stack.status()).phase === 'ready' ? { sonarr: stack.engines().sonarr, qbit: stack.engines().qbit, store: state, log: fixLog } : null), 60_000, fixLog);
// Packs of a whole show (several seasons): fetched and imported by CineHarbor, not Sonarr.
const stopSeriesPacks = (await import('./engines/seriespacks.ts')).startSeriesPacks(stack, state, fixLog);
const stopSpace = startSpaceMonitor(settings, state, (free, disk) => void notifier.onDiskLow(free, disk));
// Disk health, the log watch: every five minutes the Mac's kernel lines about storage, read by sender; the two certain
// signs shown on Home and told once (system/disklog.ts, system/disksigns.ts). On a Mac only; never awaited here.
let stopDiskLog = () => {};
if (process.platform === 'darwin') {
  const { startDiskLog } = await import('./system/disklog.ts');
  const { rolesNow } = await import('./system/diskwatchseam.ts');
  stopDiskLog = startDiskLog({ db, state, roles: () => rolesNow({ stack, settings, state }), tell: (s) => notifier.onDiskSign(s), log: (m) => app.log.info(m) });
}
// What is playing in Plex, every minute: the "Recently watched" page shows titles opened but not finished.
const stopPlayLog = (await import('./plex/history.ts')).startPlayLogger(() => {
  const s = secrets.get();
  return s.plexToken ? new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor') : null;
}, state);
// TVs playing something nobody follows (e.g. after a restart): follow their progress again.
const stopTvWatch = (await import('./tv/tvs.ts')).startTvWatcher(() => {
  const s = secrets.get();
  return s.plexToken ? new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor') : null;
}, state, (m) => app.log.info(m));

// One-time repair of bonus material imported as movies/episodes by Organize (v2 also undoes 0.8.8's
// moving of other full versions of a movie into Featurettes).
void (async () => {
  if (state.get('libraryFix.v2') || !settings.get().setupComplete) return;
  for (let i = 0; i < 60 && (await stack.status()).phase !== 'ready'; i++) await new Promise((r) => setTimeout(r, 30_000));
  try {
    const { fixLibraryExtras } = await import('./organize/libraryfix.ts');
    await fixLibraryExtras(db, stack, settings, (m) => app.log.info(m));
    state.set('libraryFix.v2', new Date().toISOString());
  } catch (err) {
    app.log.error(`Library repair failed: ${err}`);
  }
})();

// Bring the engines up on start once setup is done (they are also restarted by Docker itself).
if (settings.get().setupComplete) stack.apply();

// Ends through `process.exit` in any case (system/shutdown.ts): the exit ends the docker commands still running.
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => endCore(async () => {
    stopScheduler();
    stopWatchdog();
    stopSelfHeal();
    stopRevive();
    stopBackup();
    stopUpdater();
    stopSearches();
    stopImports();
    stopPriority();
    stopNewOnly();
    stopNotifier();
    stopStallWatch();
    stopSpace();
    stopDiskLog();
    stopPlayLog();
    stopTvWatch();
    stopStalled();
    stopMend();
    stopStuck();
    stopPacks();
    stopAv1Count();
    stopPartialPacks();
    stopPackHold();
    stopSeriesPacks();
    for (const g of seedGuards) g.stop();
    for (const t of siteTimers) t.stop();
    stopPauseGuard();
    for (const t of siteAfterPause) t.stop();
    stopHealthAlerts();
    stopDiskAway();
    stopSeenAlert();
    stopNetWatch();
    stopDiskCounters();
    stopHostRestart();
    stopHostSwitch();
    stopDeadIndexers();
    // A site's helper keeps running on purpose (its own container): no disconnect on updates.
    await app.close();
    db.close();
  }));
}

await app.listen({ port: PORT, host: HOST });
app.log.info(`CineHarbor ${VERSION} listening on http://localhost:${PORT}`);
