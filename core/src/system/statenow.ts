/**
 * "State now": one line per state machine — its state, since when, and anything about it that should
 * never be true. For whoever has to understand the app from outside: the owner on the phone, and whoever
 * reads a diagnostics report later (a person or a coding agent). It only reads what is stored; it changes
 * nothing and asks no engine.
 *
 * The checks under `broken` are the invariants of docs/STATE-MACHINES.md that tie two machines together:
 * a hold with nobody who owns it, a duty that nothing will finish, a job that outlived its work.
 */

import { STALL_KEY, stallLine, type StallRecord } from './stallwatch.ts';
import { appleTvPairing } from '../tv/appletv/pairing.ts';
import { fakesStateLine } from '../engines/fakes.ts';
import { placedStateLine } from '../engines/placebytitle.ts';
import { seasonPlaceLine } from '../engines/placeseason.ts';
import { seasonWaitLine } from '../engines/seasonwait.ts';
import { bringSearchLine } from '../engines/bringfrom.ts';
import { packsFirstLine } from '../engines/packsfirst.ts';
import { packHoldLine } from '../engines/packhold.ts';
import { roomLine } from '../engines/roomcheck.ts';
import { deviceList } from '../tv/devices.ts';
import { airplayVideo } from '../tv/airplay/manager.ts';
import { castVideo } from '../tv/cast/manager.ts';
import { googleTvRemote } from '../tv/googletv/remote.ts';
import { lgRemote } from '../tv/lgremote.ts';
import { phoneSound } from '../tv/phonesound.ts';
import { selfTest, wayWorked, type Last as SelfTestLast } from '../tv/selftest.ts';
import { hostSilence, type HostSaid } from './hostsilent.ts';
import { MenuBar } from './menubar.ts';
import { renameBusy, renameStateLine, RENAME_KEY, type RenameRecord } from './diskrename.ts';
import { volumeMounted as volumeMountedNow } from './disks.ts';
import { countersLine, diskCounters, type CountersNow } from './diskcounters.ts';
import { diskLog, diskLogLine, type DiskLogNow } from './disklog.ts';
import { goneFoldersLine, KEY as GONE_KEY, type GoneRecord } from '../plex/gonefolders.ts';
import { ACTIVE_LIMIT_MS, CAP as RESTART_CAP, CAP_WINDOW_MS, KEY as RESTART_KEY, type Restart as HostRestartRun } from '../stack/hostrestart.ts';
import { pauseEndsItself, pauseOwner } from '../engines/pause.ts';
import type { LibraryDisk, SettingsStore } from '../settings.ts';
import { soundSettings, viewingSettings } from '../settings.ts';
import { HOLD_CEILING, type ViewingState } from './viewing.ts';
import type { AfterEntry, DoneEntry } from './viewingjobs.ts';
import { backupDue, backupWaitsForViewing } from './backup.ts';
import { speedText, type SlowRecord } from './viewingslow.ts';
import { lowerLimit, MOVE_DOWNLOAD_CAP } from './movecap.ts';
import { NOT_NEEDED_GIVE_UP_MS, NOT_NEEDED_KEY, seedStartHeld, shortHash } from '../engines/seedhold.ts';
import { mendState } from '../engines/mend.ts';
import type { PartialJob } from '../engines/partialpack.ts';
import { CHOOSE_LATE_MS, type SeriesPackJob } from '../engines/seriespacks.ts';
import { presharedKeyStray, whoseKey } from '../vpn/stored.ts';
import { av1Preferred, av1Stored, tvLessons, FLIPS_TOO_MANY, FLIP_WINDOW_MS } from '../tv/av1lesson.ts';
import { av1GrabSummary } from '../engines/av1grabs.ts';
import { siteDataLeft, sites, sitesLabel, SITE_DATA_KEY } from '../sites/index.ts';
import { readStuck, stuckStateLine } from '../engines/stuck.ts';
import { LIMIT_KEY, limitStateLine, readLimit } from '../engines/stucklimit.ts';
import { PLACEMENT_KEY, placementLine, type PlacementRecord } from './placement.ts';
import { noViewingLines } from './nowatch.ts';
import { moveMacLines } from './movelines.ts';
import { guardRecordNow, hostGuardLine } from './hostguard.ts';
import { KEEPER_KEY, plexKeeperLine, type KeeperRecord } from './plexkeeper.ts';
import { PROBE_KEY, type ProbeRecord } from '../offline/probe.ts';
import { STALE_KEY, staleLine, type StaleRecord } from '../plex/stalesubs.ts';
import { OFFLINE_KEY, PHONE_RUNS_KEY, offlineLine, type OfflineRecord, type PhoneRuns } from '../offline/offline.ts';
import { MACNET_KEY, macNetLine, type MacNetRecord } from './macnet.ts';
import { STALLS_KEY, stallsLine, type StallsRecord } from '../stack/netstalls.ts';
import { hostLine, hostSwitch } from '../stack/hostswitch.ts';
import { startGateLine } from '../engines/startgate.ts';
import { placementStageLines, stageBGateLine } from './placementstage.ts';
import { spacePerDiskLine } from './lowspace.ts';
import { AWAKE_KEY, awakeLine, type AwakeRecord } from './keepawake.ts';
import { importLinks, importsLine, type ImportsNow } from '../notify/importlinks.ts';
import { shiftedLine, SHIFTED_KEY, type ShiftedKept } from '../engines/shiftedseasons.ts';
import { numberingLine, NUMBERING_KEY, type NumberingKept } from '../engines/numbering.ts';
import { orderLine } from '../engines/showorder.ts';
import { checkLine } from '../engines/episodecheck.ts';
import { missingPartsLine, MISSING_PARTS_KEY, type MissingRecord } from '../plex/missingparts.ts';
import { diskLabel, playStarts, viewingGuardLine, type PlayStartsNow } from './playstarts.ts';
import { readEngineZone, readRestsFile, restsFromRecord, type SiteWhy } from '../engines/subsites.ts';
import { siteCountToday } from '../engines/sitecount.ts';
import { lineToday } from '../engines/subline.ts';
import { wizdomLine, WIZDOM_KEY, type WizdomRecord } from '../engines/wizdomname.ts';
import { DAILY_MISSED_MS, DISK_LONG_MS, FLIP_COUNTS, LIST_LONG_MS, MARKS_FIRST_KEY, MARKS_MODE_KEY, MARKS_SCANS_KEY, NO_RECORD_MS, PASS_STUCK_MS, WAIT_FRESH_MS, WAIT_LONG_MS, readMarks, shortWords, type MarksCounts } from '../engines/submarks.ts';

export interface StateLine {
  machine: string;
  state: string;
  /** ISO time the state began, when the machine stores it. */
  since?: string;
  detail?: string;
  /** Things that should never be true (empty = fine). */
  broken?: string[];
}

export interface StateNowInput {
  now: number;
  /** The stored state (StateStore.get). */
  get: <T>(key: string) => T | null;
  /** Why the engines are held stopped (StackManager.holds). */
  holds: string[];
  /** `diskUnknownSince`: since when the start refuses a library disk it cannot tell from a mounted copy (StackManager). `downloadsStopped`: docker lists the download program's container as stopped. */
  engines: { phase: string; error?: string | null; diskUnknownSince?: number | null; diskUnknownCopy?: boolean; diskUnnoted?: boolean; diskLookChurn?: { name: string; times: number }[]; downloadsStopped?: boolean; retryAt?: number | null };
  updater?: UpdaterNow;
  organize?: { phase: string };
  /** Viewing mode switched on in Settings (default on). */
  viewingEnabled?: boolean;
  /** The stuck limit switched on (settings `stuckLimit`, default on). */
  stuckLimitOn?: boolean;
  /** The switch "When a file has several sound tracks, choose English" (settings `plexSound`); not given: no line. */
  soundEnabled?: boolean;
  /** Whether a Plex token is stored (never the token): with none, the sound's pass starts nothing and owes nothing. */
  plexConnected?: boolean;
  /** When this run of Core started (ms); not given, nothing is concluded from it (the marks' round: no record long after the start). */
  coreStartedAt?: number;
  /** How long Core has been up, in seconds (process.uptime); not given, it counts as long up. */
  uptimeS?: number;
  /**
   * The disk rename's side (system/diskrename.ts): each library disk's stored root by slug, whether a path is mounted, and
   * how many stored values still name the other name after a rename that ended (null: not counted).
   */
  rename?: { settingsRoot: (which: string) => string | null; mounted: (p: string) => boolean; storedUnderOther?: number | null };
  /** Where the old disk of a finished library move is mounted now (null or absent: it is not). */
  oldDiskMounted?: string | null;
  /** Where new titles go (settings `newItemsDisk`: 'main', 'auto' or a slug) and the library disks' slugs now. Not given: no line. */
  newItemsDisk?: { mode: string; slugs: string[] };
  /** The settings the disk placement stage reads (its kill switch `diskDownloads`, the library disks). Not given: as if none. */
  placement?: { diskDownloads?: boolean; libraryDisks?: LibraryDisk[] };
  /** Disk health's counters (system/diskcounters.ts), from memory and Core's own tables; not given: not running (not a Mac). */
  diskCounters?: CountersNow;
  /**
   * The disk erase: whether this run of Core is working on the active record, when the Mac itself started (seconds;
   * null: not read), and the volume ids on file for the library's disks.
   */
  erase?: { running: boolean; boot?: number | null; libraryIds?: string[] };
  /** The stored VPN choice, whether a private key is stored (never the key), whose it is (`whoseKey`: true of the key stored now, or 'unknown'), and whether a preshared key is stored that was not stored with it (`presharedKeyStray`). */
  vpn?: { provider: string | null; otherProvider?: string; hasKey: boolean; keyFor: string | null; presharedStray?: boolean };
  /**
   * The engines the page-loading routes count as not answering right now, and since when (their own memory). Said
   * only: nothing acts on it. Not given: no line.
   */
  silent?: { engine: string; since: number }[];
  /**
   * The page-loading routes' kept answers (engines/kept.ts), per route in the last hour: answers given from memory and
   * said as old, and refreshes that failed. Said only. Not given: no line.
   */
  kept?: { route: string; stale: number; failed: number }[];
  /** The kept answers on disk, and what the start brought back (engines/keptdisk.ts). Said only. */
  keptDisk?: string | null;
  /** What this start did with the menu bar icon (system/menubar.ts). Said only: the icon never touches Core. Not given: no line. */
  menuBar?: { state: string; since: string } | null;
  /**
   * The subtitle sites resting by the subtitle engine's own record (engines/subsites.ts), each with the end when it is
   * one moment; null: the record's clock is not known. Said only: no site's rest is a "!!". Not given: no line.
   */
  subtitleSites?: { name: string; why: SiteWhy; until: string | null }[] | null;
  /**
   * The subtitle engine's name on Wizdom (engines/wizdomname.ts): the last outcome. Said on the Subtitle sites line,
   * never a "!!" ("line not found" may be a newer engine that fixed it; a failure is tried again at the next start).
   */
  wizdomName?: WizdomRecord | null;
  /**
   * "The engines' host does not answer" (system/hostsilent.ts): since when; null or not given: it is not said.
   * A fact about the Mac, said on the Engines line; alone it is never a "!!".
   */
  hostSilent?: number | null;
  /**
   * Apple TV pairing (tv/appletv/pairing.ts), from its memory: how many boxes the last look found (null: no look
   * yet), the one pairing in progress, and how many boxes have keys in the secrets store (a count, never a key).
   * Not given: only what is stored is said.
   */
  appleTv?: { found: number | null; lookedAt: number | null; pairing: { state: string; since: number; until: number } | null; keys: number; keyIds?: string[]; asks?: { since: number; until: number; what?: string }[]; remotes?: number; reading?: boolean };
  /**
   * Video by AirPlay (tv/airplay/manager.ts), from its memory: the plays it is following, the pairing going on, the
   * boxes with AirPlay keys (their marks inside Core, never a key) and the film addresses open. Not given: only what
   * is stored is said.
   */
  airplay?: { running: number; pairing: { since: number; code: boolean } | null; keyIds: string[]; handles: number; codeMs: number };
  /** Video by Google Cast (tv/cast/manager.ts), from its memory: the plays it is following and the film addresses open. */
  cast?: { running: number; handles: number };
  /** The Google TV Streamer's remote (tv/googletv/remote.ts), from its memory: the pairing going on, the paired count, remotes open. */
  googleTv?: { pairing: { phase: string; since: number; until: number } | null; paired: number; remotes: number };
  /** The LG TVs' remote (tv/lgremote.ts), from its memory: how many are open. */
  lgRemote?: { open: number };
  /** Sound on the phone (tv/phonesound.ts), from its memory: when the phone last asked, its last gap. Not given: not running. */
  phoneSound?: { lookAgoMs: number | null; gapMs: number | null; phonePlayer?: string | null };
  /** The list of devices at home (tv/devices.ts), from its memory. Not given: no line. */
  devices?: { searchedAt: number | null; seen: number; notSeen: number; searching: boolean; failed: boolean };
  /** The self-test of the ways to watch (tv/selftest.ts): whether this run of Core follows a run, or says a cut one. */
  selftest?: { running: boolean; puttingBack: boolean; starting: boolean };
  diskLog?: DiskLogNow;
  /** Play starts per disk and Main's baseline (system/playstarts.ts); not given: not running, no line. */
  playStarts?: PlayStartsNow;
  /** Imports of 7 days read as linked or copied (notify/importlinks.ts); not given: not running, no line. */
  imports?: ImportsNow;
  /** Imports since stage (b) turned on, for the gate toward the next hard disk (stage (c)); not given: the 7 days above. */
  stageImports?: ImportsNow['rows'];
}

type UpdaterNow = {
  state: string;
  packages?: 'private' | 'public';
  readFrom?: 'own root' | 'top' | 'public' | null;
  error?: string | null;
  latest?: string | null;
  available?: boolean;
  channel?: string;
  rolledBack?: string | null;
  waitingFor?: string | null;
  waitingSince?: number | null;
};

const iso = (t?: number | string | null) => (t ? new Date(t).toISOString() : undefined);
/** "HH:MM" of today (UTC); with the date in front when it was another day, so that yesterday's hour is not read as today's. */
const sinceUtc = (t: number, now: number) => ((iso) => (iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? iso.slice(11, 16) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`))(new Date(t).toISOString());
const minutes = (now: number, t?: number | string | null) => (t ? Math.round((now - new Date(t).getTime()) / 60_000) : 0);
const HOUR = 60;

type Quiet = {
  phase?: string;
  at?: number;
  phaseAt?: number;
  pausing?: boolean;
  guardFirst?: boolean;
  pausedAt?: string;
  plexWasRunning?: boolean;
  plexStarted?: boolean;
  error?: string;
  cancelled?: boolean;
  notEjected?: string[];
  short?: { shownBy?: number; at?: number; by?: number | null; name?: string; fromWait?: boolean };
  reminded?: string[];
  remindDueSince?: number;
  turnedBack?: { code?: string; at?: number };
  settlingSince?: number;
  settlingName?: string;
  settlingMending?: boolean;
  emptySince?: number;
};
type Migrate = { phase?: string; step?: string; pass?: number; pid?: number; disksAway?: boolean; error?: string; warning?: string; startedAt?: string; copiedAt?: string; finishedAt?: string; engineHold?: boolean; plexStopped?: boolean; pausedDownloads?: boolean; oldNotRenamed?: boolean };
type Disconnected = { slug: string; name: string; at: number; stage?: string };
type Move = { id: string; kind: string; ids: number[]; to: string; startedAt: number; finishedAt?: number; error?: string; problem?: string; unconfirmed?: boolean };

export function stateNow(d: StateNowInput): StateLine[] {
  const lines: StateLine[] = [];
  const quiet = d.get<Quiet>('quiet.all') ?? {};
  const mig = d.get<Migrate>('migrate') ?? {};
  const disc = d.get<Disconnected>('disks.disconnected');
  const paused = d.get<{ at?: string; hashes?: string[] }>('downloads.paused');
  const quietPhase = quiet.phase ?? 'idle';
  const migPhase = mig.phase ?? 'idle';
  const held = (prefix: string) => d.holds.filter((h) => h === prefix || h.startsWith(`${prefix}:`));

  // Engines
  {
    const broken: string[] = [];
    if (d.holds.length && d.engines.phase === 'ready') broken.push('the engines answer as ready although they are held');
    // Stopped although nobody stopped the engines: the revive round starts it within a minute.
    if (d.engines.downloadsStopped && d.engines.phase === 'ready' && !d.holds.length) broken.push('the engines are ready although the download program is stopped');
    if (held('stop_everything').length && !['stopping', 'stopped', 'starting', 'waiting'].includes(quietPhase)) broken.push('held for "Stop everything", which is idle');
    if (held('library_switch').length && migPhase !== 'switching' && !mig.engineHold) broken.push('held for a library switch that is neither running nor coming back');
    if (held('disk_disconnected').length && !disc) broken.push('held for a disconnected disk that has no record');
    lines.push({
      machine: 'Engines',
      state:
        (d.holds.length ? `held (${d.holds.join(', ')})` : d.engines.phase + (d.engines.downloadsStopped && d.engines.phase === 'ready' ? ', the download program stopped' : '')) +
        (d.hostSilent ? `; the engines' host does not answer since ${sinceUtc(d.hostSilent, d.now)} UTC` : ''),
      // A failed start that the manager tries again by itself (two minutes after the failure): said with its time.
      detail: d.engines.error ? `error: ${String(d.engines.error).slice(0, 200)}${d.engines.phase === 'error' && d.engines.retryAt ? `; ${d.engines.retryAt > d.now ? 'will try again by itself at' : 'tried again by itself at'} ${new Date(d.engines.retryAt).toISOString().slice(11, 19)} UTC` : ''}` : undefined,
      broken,
    });
  }

  // The move to a new Mac (system/movemac.ts, movechecks.ts): the preparation on the old Mac, the checks on the new one.
  lines.push(...moveMacLines({ get: d.get, now: d.now, holds: d.holds, enginesUp: d.engines.phase === 'ready' }));

  // The address check (system/hostguard.ts): requests refused, by kind; `!!` when it refused the owner's own page, or
  // when the outside address came without Cloudflare Access's mark lately. No line before anything was refused.
  {
    const g = hostGuardLine(guardRecordNow(d.get), d.now);
    if (g) lines.push(g);
  }

  // Core standing still (system/stallwatch.ts): the stretches in which Core's own thread did not move. No line before the first.
  {
    const l = stallLine(d.get<StallRecord>(STALL_KEY), d.now);
    if (l) lines.push(l);
  }

  // Plex kept running (system/plexkeeper.ts): whether it runs, the starts made here. No line before its first look.
  {
    const k = plexKeeperLine(d.get<KeeperRecord>(KEEPER_KEY), d.now);
    if (k) lines.push(k);
  }

  // The engines' host's network freezes, with the speed before each (stack/netstalls.ts). No line before its first look.
  {
    const st = stallsLine(d.get<StallsRecord>(STALLS_KEY), d.now);
    if (st) lines.push(st);
  }

  // The Mac's own internet (system/macnet.ts), outside the engines' host. No line before its first look.
  {
    const n = macNetLine(d.get<MacNetRecord>(MACNET_KEY), d.now);
    if (n) lines.push(n);
  }

  // Offline copies for a flight (offline/offline.ts): how many wait, are ready, are on phones, the room on the fast disk;
  // the measure of step 0 (offline/probe.ts) in its detail. `!!` for a copy preparing for over six hours (it gives up at
  // six), copies listed on a fast disk that is not connected, a measure running over twice its clock limit, and a copy
  // ready for over 30 minutes that a phone on Wi-Fi has not taken while its last copy try failed (the phone's own runs).
  {
    const r = d.get<ProbeRecord>(PROBE_KEY);
    const l = offlineLine(d.get<OfflineRecord>(OFFLINE_KEY), r, d.now, (root) => volumeMountedNow(root), d.get<PhoneRuns>(PHONE_RUNS_KEY));
    if (l) {
      if (r && r.end === undefined && d.now - r.startedAt > 12 * 60_000) l.broken.push('the measure has run for over 12 minutes (it ends itself in five)');
      lines.push(l);
    }
  }

  // Plex's subtitle choices pointing at a file that is gone (plex/stalesubs.ts, docs 8.20): found and fixed; `!!` only
  // for one found and not fixable for over a day. No line before anything was found or looked at.
  {
    const l = staleLine(d.get<StaleRecord>(STALE_KEY), d.now);
    if (l) lines.push(l);
  }

  // The engines' host (stack/hosts.ts, stack/hostswitch.ts): which is chosen, a switch on its way, the other as last seen,
  // and, while a Mac still runs its engines on OrbStack, where its move to Docker Desktop stands. `!!` for CineHarbor's
  // containers on the host that is not chosen, a switch past its phase's limit, a hold of the switch that nothing owns.
  {
    let leave = null;
    try {
      leave = hostSwitch.instance?.leaving() ?? null;
    } catch {
      /* not said: the rest of the line is */
    }
    lines.push(hostLine(d.get, d.now, d.holds, leave));
  }

  // The engines' host restarted by Core when it stopped answering (stack/hostrestart.ts): its last restart, and one left
  // on its way past the time all its steps can take (a run that died: nothing carries it on).
  {
    const runs = ((x) => (Array.isArray(x) ? x : []))(d.get<HostRestartRun[]>(RESTART_KEY));
    const last = runs.at(-1);
    const recent = runs.filter((r) => d.now - r.at < CAP_WINDOW_MS).length;
    const broken: string[] = [];
    let state = 'none by Core';
    if (last && last.phase !== 'done') {
      state = `restarting the host since ${sinceUtc(last.at, d.now)} UTC (step "${last.phase}")`;
      if (d.now - last.at > ACTIVE_LIMIT_MS) broken.push(`a restart of the engines' host has been on its way for over ${ACTIVE_LIMIT_MS / 60_000} minutes`);
    } else if (last)
      state = `last at ${sinceUtc(last.at, d.now)} UTC: ${last.outcome}${last.why ? ` (${last.why})` : ''} after ${Math.round(((last.endedAt ?? last.at) - last.at) / 1000)} s; ${recent} in the last 6 hours (at most ${RESTART_CAP})`;
    lines.push({ machine: "Engines' host restarts", state, ...(last ? { since: iso(last.at) } : {}), broken });
  }

  // Which engines the pages are not waiting on (a memory of the page-loading routes: it is fed only while a screen asks).
  if (d.silent) {
    const names: Record<string, string> = { downloads: 'the download program', shows: "the shows' engine", films: "the films' engine", search: 'the search engine', subtitles: 'subtitles', host: "the engines' host (Docker)", vpn: "the VPN's container" };
    lines.push({
      machine: 'Silent engines',
      state: d.silent.length ? `not answering the pages: ${d.silent.map((x) => `${names[x.engine] ?? x.engine} (since ${new Date(x.since).toISOString().slice(11, 16)} UTC)`).join(', ')}` : 'none (of those the pages asked)',
    });
  }

  // How often the pages were shown an old answer because the engines were slow, and how often asking again failed.
  if (d.kept) {
    lines.push({
      machine: 'Kept page answers',
      state: `${d.kept.length ? `last hour: ${d.kept.map((k) => `${k.route} ${k.stale} shown as old, ${k.failed} refreshes failed`).join('; ')}` : 'none shown as old in the last hour'}${d.keptDisk ? `; ${d.keptDisk}` : ''}`,
    });
  }

  // The icon in the Mac's menu bar: put in place at every start, from the running version's package.
  if (d.menuBar) lines.push({ machine: 'Menu bar icon', state: d.menuBar.state, since: d.menuBar.since });

  // Downloads
  {
    const mode = d.get<{ mode?: string; held?: string[] }>('downloads.newOnly');
    // Who else holds the pause (Home then offers no Resume), by the rule the routes use.
    const owner = paused?.at ? pauseOwner({ get: d.get }) : null;
    const held = owner ? `held by ${owner === 'switch' ? 'the library switch' : owner === 'move' ? 'the move to a new Mac' : 'Stop everything'}${pauseEndsItself({ get: d.get }) ? '' : ' (paused by the owner before it: stays paused afterwards)'}` : '';
    // Downloads a resume could not start yet (qBittorrent was still getting them ready): the pause guard
    // starts them when they are, gives up after 30 minutes on what is not being worked on, and after six
    // hours on anything.
    const resuming = d.get<{ hashes?: string[]; since?: string }>('downloads.resuming');
    const late = resuming?.since ? minutes(d.now, resuming.since) : 0;
    lines.push({
      machine: 'Downloads',
      state: paused?.at ? 'paused' : 'running',
      since: paused?.at ? iso(paused.at) : undefined,
      detail:
        [
          paused?.at ? `${paused.hashes?.length ?? 0} stopped by the pause` : '',
          held,
          resuming?.hashes?.length ? `${resuming.hashes.length} still to be started after the resume` : '',
          mode?.mode ? `mode "${mode.mode}" (${mode.held?.length ?? 0} kept waiting)` : '',
        ]
          .filter(Boolean)
          .join('; ') || undefined,
      broken: late > 6 * 60 + 10 ? [`a resume has been finishing for ${late} minutes (the guard that ends it does not run)`] : [],
    });
  }

  // Downloads with no source (engines/stuck.ts): how many wait for one, and the searches for another version. A search
  // older than its three days (plus a margin) is a job that outlived its work: "!!"; so is a release blocklisted for no
  // source still waiting after its 30 days (the round that takes it off or drops it does not run).
  {
    const s = readStuck({ get: d.get });
    if (Object.keys(s.watch).length || s.jobs.length || s.lastPass || s.blocked?.length) lines.push({ machine: 'Downloads with no source', ...stuckStateLine(s, d.now) });
  }

  // The stuck limit (engines/stucklimit.ts): how many of the downloads with no source try, how many wait their turn, the
  // last turn. "!!": one it stopped is left stopped although it no longer waits for a source (or a stop or start of it
  // is not done) for over 30 minutes, or it is turned off with downloads it stopped still stopped and no round since.
  // While downloads are paused or the engines held, its starts wait for the resume: not a fault then.
  if (d.get(LIMIT_KEY)) {
    const quiet = !!paused?.at || d.holds.length > 0;
    lines.push({ machine: 'Stuck limit', ...limitStateLine(readLimit({ get: d.get }), { now: d.now, on: d.stuckLimitOn !== false, quiet }) });
  }

  // The stalled cleaner's name fix (engines/stalled.ts): a torrent it stopped to rename its files is saved until its
  // start was asked. Every run starts what is saved (every half hour while the engines are ready): one older than 35
  // minutes then was not started by the run that should have, and a whole the private site torrent left stopped is a hit and run.
  {
    const stops = d.get<{ hash: string; name?: string; at: number }[]>('stalled.namesStopped') ?? [];
    const oldest = stops.length ? Math.min(...stops.map((s) => s.at)) : null;
    lines.push({
      machine: 'Download cleaner',
      state: stops.length ? `${stops.length} torrent(s) stopped by the name fix, to be started again` : 'nothing stopped by the name fix',
      since: iso(oldest),
      detail: stops.length ? stops.map((s) => s.name ?? s.hash).join(', ') : undefined,
      // While the engines are not ready no run reaches qBittorrent (held for a library copy, Stop everything): it waits.
      broken: oldest && d.engines.phase === 'ready' && minutes(d.now, oldest) > 35 ? ['a torrent the name fix stopped has not been started again for over 35 minutes'] : [],
    });
  }

  // Stop everything
  {
    const broken: string[] = [];
    // Every age from when the phase began (`at` is the press: a stop that waited days for the private site is not "stopping for days").
    const begun = quiet.phaseAt ?? quiet.at;
    const age = minutes(d.now, begun);
    if (quietPhase === 'stopped' && !held('stop_everything').length) broken.push('stopped, but the engines are not held for it');
    if (quietPhase === 'waiting' && quiet.pausing && age > 10) broken.push('its own pause has not been made for over 10 minutes');
    if (quietPhase === 'stopping' && age > 30) broken.push(`stopping for ${age} minutes${quiet.error ? `: ${quiet.error.slice(0, 120)}` : ''}`);
    if (quietPhase === 'starting' && age > 60) broken.push(`starting everything again for ${age} minutes`);
    // A short break: stopped without waiting for the private site, with a time by which everything must run again.
    const short = quiet.short;
    const by = short?.by;
    const stoppedPhase = ['stopping', 'stopped', 'starting'].includes(quietPhase);
    if (short && typeof by === 'number' && stoppedPhase && d.now > by) broken.push(`past the time by which everything had to be started again (${iso(by)}): nothing is seeding on ${sitesLabel()}`);
    if (short && quietPhase === 'idle') broken.push('a short break left on an idle stop');
    if (short && (quietPhase === 'stopping' || quietPhase === 'stopped') && by !== null && typeof by !== 'number') broken.push('a short break stopped with no time saved to start everything again');
    if (short && quietPhase === 'waiting') {
      // Its decision comes at the next tick; only a move, a copy or Organize that began meanwhile holds it (it turns back before its time).
      const busyNow =
        ['copying', 'copied', 'switching'].includes(migPhase) || !!mig.engineHold || !!mig.plexStopped || (d.get<Move[]>('disks.moves') ?? []).some((m) => !m.finishedAt) || ['scanning', 'identifying', 'applying'].includes(d.organize?.phase ?? '');
      const waited = minutes(d.now, short.at ?? begun);
      if (!busyNow && waited > 15) broken.push(`a short break has waited ${waited} minutes with nothing busy`);
    }
    // An ordinary wait held by a private site's torrent qBittorrent is checking: it does not give up by itself (that would be the
    // stop, the unsafe side), so a check that does not end is said here.
    const settlingFor = quietPhase === 'waiting' && !short && quiet.settlingSince ? minutes(d.now, quiet.settlingSince) : 0;
    // A mend has no limit either (stopping a torrent that owes seeding is the owner's choice, never a timer's): this is its alarm.
    if (settlingFor > 6 * HOUR) broken.push(quiet.settlingMending ? `waits for ${quiet.settlingName ?? '?'} to complete a missing part, for more than six hours` : `waits for a file check that does not end: ${quiet.settlingName ?? '?'}`);
    if (quiet.remindDueSince && minutes(d.now, quiet.remindDueSince) > 30) broken.push(`a reminder due for ${minutes(d.now, quiet.remindDueSince)} minutes could not be sent`);
    // A turned-back break's reason is kept 30 minutes on idle (the card says it).
    const turnedBack = quiet.turnedBack && d.now - (quiet.turnedBack.at ?? 0) <= 30 * 60_000 ? quiet.turnedBack : undefined;
    lines.push({
      machine: 'Stop everything',
      state: quietPhase + (short ? ' (short break)' : '') + (quiet.cancelled ? ' (after a cancel)' : ''),
      since: quietPhase === 'idle' ? undefined : iso(begun),
      detail:
        [
          short && typeof by === 'number' ? `start again by ${iso(by)}` : '',
          short && by === null ? 'nothing was owed: no time to keep' : '',
          short?.name ? `set by ${short.name}` : '',
          quiet.reminded?.length ? `reminded: ${quiet.reminded.join(', ')}` : '',
          quietPhase === 'waiting' && quiet.settlingSince
            ? quiet.settlingMending
              ? `waits for ${quiet.settlingName ?? '?'} to complete a missing part (since ${iso(quiet.settlingSince)})`
              : `waits for a file check of ${quiet.settlingName ?? '?'} (since ${iso(quiet.settlingSince)})`
            : '',
          quietPhase === 'waiting' && quiet.emptySince ? `waits: the torrent list tells nothing since ${iso(quiet.emptySince)!.slice(11, 16)}` : '',
          turnedBack ? `turned back: ${turnedBack.code}` : '',
          quiet.notEjected?.length ? `not ejected: ${quiet.notEjected.join(', ')}` : '',
          quiet.plexWasRunning && !quiet.plexStarted && quietPhase !== 'idle' ? 'Plex to be started again' : '',
          quietPhase === 'waiting' && quiet.guardFirst ? `waits for the seeding guard's first round since CineHarbor started (it marks the ${sitesLabel()} torrents a too-short limit stopped)` : '',
        ]
          .filter(Boolean)
          .join('; ') || undefined,
      broken,
    });
  }

  // Each installed private site's seeding guard: what it follows, from its own stored records (here where the guard's
  // line was before the split).
  for (const site of sites()) {
    const line = site.duty?.stateLine?.({ now: d.now, get: d.get, engines: d.engines, holds: d.holds, uptimeS: d.uptimeS, startHeld: () => !!seedStartHeld({ get: d.get }), minutes, HOUR, notNeeded: { key: NOT_NEEDED_KEY, giveUpMs: NOT_NEEDED_GIVE_UP_MS, shortHash } });
    if (line) lines.push(line);
  }

  // A site or pack torrent left in error, or whole but not seeding (engines/mend.ts): only while one is followed.
  {
    const m = mendState(d.get, d.now, d.engines.phase === 'ready' && !d.holds.length && (d.uptimeS ?? Infinity) > 180);
    if (m.state !== 'none') lines.push({ machine: 'Torrents being mended', state: m.state, detail: m.detail, broken: m.broken });
  }

  // Season packs, one episode out of a pack (engines/partialpack.ts): only while there are jobs.
  {
    const jobs = d.get<PartialJob[]>('packs.partial') ?? [];
    if (jobs.length) {
      const DAY = 24 * HOUR * 60_000;
      const count = (n: number, what: string) => (n ? `${n} ${what}` : '');
      const letGo = new Set(jobs.filter((j) => j.releasing).map((j) => j.hash ?? `title:${j.title}`));
      // The round runs every 15 s while the engines answer. The week rule and its one more day (counted from the first
      // failed release, which a long hold can push later) end every job; two days after that it should be gone.
      const up = d.engines.phase === 'ready' && !d.holds.length;
      // Counted from the youngest job of the same pack: the jobs of a pack end together, once the youngest is past its limit.
      const youngest = (j: PartialJob) => Math.max(...jobs.filter((x) => x === j || (j.hash && x.hash === j.hash)).map((x) => x.at));
      const late = jobs.filter((j) => d.now - Math.max(youngest(j) + 7 * DAY, j.releaseFailedAt ?? 0) > 2 * DAY);
      // Its torrent found once and its files never chosen, for over two days: most often the torrent is no longer
      // there (4.2 days on the owner's Mac). Said here; the week rule is what ends the job.
      const noFiles = jobs.filter((j) => j.hash && !j.selected && !j.releasing && !j.releaseFailedAt && !late.includes(j) && d.now - j.at > 2 * DAY);
      lines.push({
        machine: 'Season packs',
        state: `${jobs.length} one-episode job(s)`,
        detail:
          [
            count(jobs.filter((j) => !j.hash && !j.releasing).length, 'waiting for the torrent'),
            count(jobs.filter((j) => j.hash && !j.selected && !j.releasing).length, 'for the files'),
            count(jobs.filter((j) => j.selected && !j.imported && !j.releasing).length, 'for the import'),
            count(letGo.size, 'pack(s) being let go'),
          ]
            .filter(Boolean)
            .join('; ') || undefined,
        broken: up
          ? [
              ...(late.length ? [`${late.length} job(s) older than their week and two days (the week rule should have ended them)`] : []),
              ...(noFiles.length ? [`${noFiles.length} job(s) have waited over two days for their pack's files (oldest ${((d.now - Math.min(...noFiles.map((j) => j.at))) / DAY).toFixed(1)} days: its torrent may not be in the download program any more; the week rule ends it)`] : []),
            ]
          : [],
      });
    }
  }

  // Whole-show packs (engines/seriespacks.ts): only while there are jobs. Until its files are chosen a pack downloads
  // whole; a private site's one with nothing to take must have every file switched off. Either still not done an hour after it was
  // taken is a whole download nothing is ending (no file list, Sonarr or qBittorrent not answering): marked.
  {
    const jobs = d.get<SeriesPackJob[]>('packs.series') ?? [];
    if (jobs.length) {
      const count = (n: number, what: string) => (n ? `${n} ${what}` : '');
      const up = d.engines.phase === 'ready' && !d.holds.length;
      const open = jobs.filter((j) => j.hash && !j.selected && !j.kept);
      const late = open.filter((j) => d.now - j.at > CHOOSE_LATE_MS);
      const off = open.filter((j) => j.takeNone !== undefined);
      const brings = d.get<{ seriesId: number; pack?: string; phase: string }[]>('bring.searches') ?? [];
      const unbrought = jobs.filter((j) => j.kept && j.hash && j.told?.lack.length && d.now - j.told.at > 3_600_000 && !brings.some((b) => b.pack === j.hash!.toLowerCase() || (b.seriesId === j.seriesId && b.phase !== 'done')));
      lines.push({
        machine: 'Whole-show packs',
        state: `${jobs.length} followed`,
        detail:
          [
            count(open.length - off.length, 'files not chosen yet'),
            count(off.length, 'nothing to take, files being switched off'),
            count(jobs.filter((j) => j.chooseFailedAt !== undefined).length, 'refused by the download engine'),
            count(jobs.filter((j) => j.commandId).length, 'being imported'),
            count(jobs.filter((j) => j.kept).length, 'kept'),
            count(jobs.filter((j) => j.kept && j.told?.lack.length).length, `kept with episodes still out of the library (${jobs.reduce((n, j) => n + (j.kept ? (j.told?.lack.length ?? 0) : 0), 0)} episodes)`),
          ]
            .filter(Boolean)
            .join('; ') || undefined,
        broken: [
          ...(up && late.length ? [`${late.length} pack(s) taken over an hour ago whose files are still not chosen or switched off: each downloads whole meanwhile`] : []),
          // A kept pack's left-out episodes are brought from it by itself within minutes (engines/bringfrom.ts
          // `startPackBrings`), unless another bring or search of the show is open. An hour on with neither: nothing is.
          ...(up && unbrought.length ? [`${unbrought.length} kept pack(s) with episodes still out an hour ago, and nothing brings them from the download`] : []),
        ],
      });
    }
  }

  // Each installed private site's own lines (whatever the site keeps of its own), here where the site's were
  // before the split.
  for (const site of sites()) if (site.stateNow) lines.push(...site.stateNow({ now: d.now, get: d.get, engines: d.engines, holds: d.holds, uptimeS: d.uptimeS }));

  // A private site's torrents with no site in this build (sites/index.ts): only the seeding guard of a site writes its
  // records, so records here mean the install had a site, and a build made from the wrong tree (the public copy's) runs on
  // it: nothing keeps those torrents seeding. A line only then; a build with its site never has it.
  if (!sites().length) {
    const recs = Object.keys(d.get<Record<string, unknown>>(SITE_DATA_KEY) ?? {}).length;
    if (recs) lines.push({ machine: 'Private site', state: 'not in this build', broken: [`a private site's data is here (${recs} torrent record(s)) but its part is missing from this build: its torrents are not protected`] });
    // Its other traces (the mark of a build that had a site, its downloads counted in part). Core does not start on such
    // an install (index.ts, `siteDataLeft`); the line is for whatever still reads State now there.
    else if (siteDataLeft(d.get)) lines.push({ machine: 'Private site', state: 'not in this build', broken: ["a private site's data is here but its part is missing from this build: its torrents are not protected"] });
  }

  // Library move
  {
    const broken: string[] = [];
    const duties = [mig.engineHold && 'engines', mig.plexStopped && 'Plex', mig.pausedDownloads && 'downloads'].filter(Boolean) as string[];
    if (migPhase === 'switching' && mig.engineHold && !held('library_switch').length) broken.push('the switch says the engines are held, and they are not');
    if (migPhase !== 'switching' && (mig.engineHold || mig.plexStopped)) broken.push(`a switch still has to bring back: ${duties.join(', ')} (finished at the next start, or by its own come-back if one runs)`);
    if (mig.pausedDownloads && !paused?.at && migPhase !== 'switching') broken.push('downloads noted as paused by the switch, and nothing is paused');
    lines.push({
      machine: 'Library move',
      state: migPhase + (mig.step ? `/${mig.step}` : '') + (mig.disksAway ? ' (waiting for a disk)' : ''),
      since: iso(migPhase === 'done' ? mig.finishedAt : migPhase === 'copied' ? mig.copiedAt : mig.startedAt),
      detail: [mig.pass ? `run ${mig.pass}` : '', mig.pid ? `rsync ${mig.pid}` : '', mig.error ? `error: ${mig.error.slice(0, 160)}` : '', mig.warning ? 'with a warning' : '', mig.oldNotRenamed ? 'old disk not renamed' : '', migPhase === 'done' && d.oldDiskMounted ? `old disk mounted at ${d.oldDiskMounted} (it still holds a full copy; not in the library)` : ''].filter(Boolean).join('; ') || undefined,
      broken,
    });
  }

  // A library disk's rename from the app (system/diskrename.ts): one line, and its checks. The names are never said.
  {
    const r = renameStateLine(d.get<RenameRecord>(RENAME_KEY), {
      now: d.now,
      holds: d.holds,
      settingsRoot: (which) => d.rename?.settingsRoot(which) ?? null,
      mounted: (p) => d.rename?.mounted(p) ?? true,
      storedUnderOther: d.rename?.storedUnderOther ?? null,
    });
    lines.push({ machine: 'Disk rename', state: r.state, since: iso(r.since), detail: r.detail, broken: r.broken });
  }

  // The disk erase (system/diskerase.ts): one record, and the notes of erases whose end the Mac never told.
  {
    type Erase = { phase: string; target: { uuid?: string; name: string | null; size: number }; newName: string; startedAt: number; actAt?: number; lookAt?: number; endedAt?: number; toolEnd?: { seen: boolean }; code?: string; missing?: string[]; result?: { uuid?: string } };
    const rec = d.get<Erase>('disks.erase');
    const notes = d.get<{ uuid: string; name: string | null; size: number; at: number }[]>('disks.erasePending') ?? [];
    const disk = (t: { name: string | null; size: number }) => (t.name ? `"${t.name}"` : `the disk with no name (${Math.round(t.size / 1e9)} GB)`);
    const broken: string[] = [];
    const phase = rec?.phase ?? 'idle';
    const active = ['checking', 'erasing', 'looking'].includes(phase);
    const mins = (t?: number) => (t ? (d.now - t) / 60_000 : 0);
    const same = (a?: string, b?: string) => !!a && !!b && a.toUpperCase() === b.toUpperCase();
    const ids = d.erase?.libraryIds ?? [];
    if (rec) {
      // Each phase has its limit (4, 10 and 30 minutes): past it, with a little room, the run is stuck.
      if (phase === 'checking' && mins(rec.startedAt) > 6) broken.push('an erase has been checking for more than 6 minutes');
      if (phase === 'erasing' && mins(rec.actAt) > 12) broken.push('an erase has been waiting for the Mac for more than 12 minutes');
      if (phase === 'looking' && mins(rec.lookAt) > 35) broken.push('an erase has been looking for more than 35 minutes');
      if (phase === 'unknown') broken.push('an erase ended and it is not known whether the disk was erased');
      if ((phase === 'looking' || phase === 'unknown') && rec.missing?.length) broken.push("after an erase another disk is missing from the Mac's list: another disk may have been erased");
      if (active && d.erase && !d.erase.running && (d.uptimeS ?? Infinity) > 120) broken.push('an erase is active and nothing in this run of Core is finishing it');
      if (active) {
        // Stop everything's own hold while everything is stopped, and the start that met an erase, are as they should be.
        if (['copying', 'switching'].includes(migPhase)) broken.push('a disk is being erased while a library move runs');
        if (disc) broken.push('a disk is being erased while a disk is recorded as disconnected');
        if (d.holds.length && !(d.holds.length === 1 && d.holds[0] === 'stop_everything')) broken.push(`a disk is being erased while the engines are held (${d.holds.join(', ')})`);
        if (quietPhase === 'waiting' || quietPhase === 'stopping') broken.push('a disk is being erased while everything is being stopped');
      }
      // The record is closed when the owner adds the disk; one that still stands for a library disk was not added that way.
      if (ids.some((x) => same(x, rec.target.uuid) || same(x, rec.result?.uuid))) broken.push("the erased disk's id is a library disk's id on file, and it was not added from the erase's card");
    }
    if (notes.some((n) => ids.some((x) => same(x, n.uuid)))) broken.push('a library disk bears the mark of a disk with an erase pending');
    if (notes.some((n) => typeof d.erase?.boot === 'number' && d.erase.boot * 1000 > n.at)) broken.push('the note of a pending erase still stands although the Mac has restarted since');
    const state = !rec
      ? 'idle'
      : phase === 'checking' ? `checking ${disk(rec.target)}`
      : phase === 'erasing' ? `erasing ${disk(rec.target)} as "${rec.newName}"`
      : phase === 'looking' ? `looking (the tool's end ${rec.toolEnd?.seen ? 'seen' : 'not seen'})`
      : phase === 'done' ? `done: "${rec.newName}" ready`
      : phase === 'failed' ? 'not erased'
      : phase === 'unknown' ? 'not known'
      : `refused: ${rec.code ?? 'no reason noted'}`;
    // The erase sheet's "Remove it from Plex" (its saved phase, `disks.erase.plexRemove`): fixed words only, never a
    // folder, a library or a disk name. It has four minutes; one still working after six has nothing finishing it.
    const plex = d.get<{ phase: string; startedAt: number; end?: string; why?: string; afterRestart?: boolean }>('disks.erase.plexRemove');
    if (plex?.phase === 'working' && mins(plex.startedAt) > 6) broken.push('taking a Plex folder out (the erase sheet) has been working for more than 6 minutes (nothing finishes it)');
    const plexSaid = !plex
      ? []
      : plex.phase === 'working' ? [`a Plex folder is being taken out (the erase sheet) since ${iso(plex.startedAt)}`]
      : [`the last Plex folder removal (the erase sheet): ${plex.end ?? 'not known'}${plex.end === 'left' && plex.why ? ` (${plex.why})` : ''}${plex.afterRestart ? ' (looked at after a restart)' : ''}`];
    lines.push({
      machine: 'Disk erase',
      state,
      since: rec ? iso(phase === 'checking' ? rec.startedAt : phase === 'erasing' ? rec.actAt : phase === 'looking' ? rec.lookAt : (rec.endedAt ?? rec.startedAt)) : undefined,
      detail: [...notes.map((n) => `erase pending for ${disk(n)} since ${iso(n.at)}`), ...plexSaid].join('; ') || undefined,
      broken,
    });
  }

  // The copy's own protections: the upload cap and the subtitles engine stopped while the copy runs, Plex's
  // background work and its nightly tasks off until the whole move is over. Each is put back by its own round; one that is still
  // on long after its time means that round could not finish (a Bazarr start that keeps failing, ...).
  {
    const down = d.get<{ prev?: number }>('migrate.downloadCap');
    const on = [d.get('migrate.uploadCap') && 'uploads capped', down && 'downloads capped', d.get('migrate.bazarrStopped') && 'subtitles stopped', d.get('plex.quiet') && 'Plex background work off', d.get('plex.quietNight') && "Plex's nightly tasks off"].filter(Boolean) as string[];
    // What should be off in this phase: everything once the move is over; the cap and the subtitles stop already when the copy is.
    const moving = ['copying', 'copied', 'switching'].includes(migPhase);
    // A disk rename keeps Plex's two switched off through the same records for as long as it is on its way (server.ts,
    // round `syncPlexQuiet`): not late then. Once it ended, they are counted from its end or the move's, whichever is later.
    const ren = d.get<RenameRecord>(RENAME_KEY);
    const renaming = renameBusy(d);
    const plexOn = [d.get('plex.quiet') && 'Plex background work off', d.get('plex.quietNight') && "Plex's nightly tasks off"].filter(Boolean) as string[];
    const copyLate = [
      migPhase !== 'copying' && d.get('migrate.uploadCap') && 'uploads capped',
      migPhase !== 'copying' && down && 'downloads capped',
      migPhase !== 'copying' && d.get('migrate.bazarrStopped') && 'subtitles stopped',
    ].filter(Boolean) as string[];
    // (Also when Plex took the switch back on but keeps answering that the tasks are off.)
    const plexLate = moving || renaming ? [] : plexOn;
    const ended = migPhase === 'copied' ? mig.copiedAt : mig.finishedAt;
    const what = migPhase === 'copied' ? 'copy' : 'move';
    const renameEnd = ren && ['done', 'undone'].includes(ren.phase) ? ren.endedAt : undefined;
    const plexByRename = !!renameEnd && renameEnd > (ended ? new Date(ended).getTime() : 0);
    const broken: string[] = [];
    // Half an hour: the rounds run every two minutes, and the engines may still be coming back after a switch.
    const judge = (late: string[], end: number | string | undefined, of: string) => {
      if (!late.length) return;
      if (!end && migPhase === 'idle') broken.push(`on with no library move: ${late.join(', ')}`);
      else if (minutes(d.now, end) > 30) broken.push(`still on ${minutes(d.now, end)} minutes after the ${of} ended: ${late.join(', ')}`);
    };
    if (plexByRename) {
      judge(copyLate, ended, what);
      judge(plexLate, renameEnd, 'disk rename');
    } else judge([...copyLate, ...plexLate], ended, what);
    // The download cap says what it holds downloads to, and the owner's limit it gives back after the copy.
    const mb = (n: number) => (n === 0 ? 'no limit' : `${Math.round(n / 1048576)} MB/s`);
    const detail = down ? `downloads held to ${mb(lowerLimit(typeof down.prev === 'number' ? down.prev : 0, MOVE_DOWNLOAD_CAP))} (${typeof down.prev === 'number' ? `${mb(down.prev)} before the copy` : 'the limit before the copy not known'})` : undefined;
    const forRename = renaming && !moving && plexOn.length ? ' (for the disk rename)' : '';
    lines.push({ machine: 'Copy protections', state: on.length ? `${on.join(', ')}${forRename}` : 'off', ...(detail ? { detail } : {}), broken });
  }

  // Viewing mode: who is watching, and qBittorrent's slow mode until it is seen off (system/viewing.ts).
  {
    const v = d.get<ViewingState>('viewing.state');
    const slow = d.get<SlowRecord>('viewing.slow');
    const enabled = d.viewingEnabled !== false;
    const broken: string[] = [];
    // The slow step runs every 30 s, but only with the engines up and not held.
    const enginesUp = d.engines.phase === 'ready' && !d.holds.length;
    const after = minutes(d.now, v?.endedAt ?? slow?.at);
    if (slow && !v?.on && enabled && enginesUp && after > 10) broken.push(`downloads still slowed ${after} minutes after the last viewing`);
    // Switching off ends the mode in the round it pokes, and the speeds come back in that round.
    if (slow && !enabled && enginesUp && after > 10) broken.push(`slowed although viewing mode is switched off (${after} minutes)`);
    if (v?.on && minutes(d.now, v.since) > 12 * HOUR) broken.push('on for over 12 hours (a play Plex never closed?)');
    // Ten minutes without an answer end it.
    if (v?.on && v.read?.seen === 'unknown' && minutes(d.now, v.seenAt) > 15) broken.push(`on although Plex has not answered for ${minutes(d.now, v.seenAt)} minutes`);
    // The round reads every 30 s and saves what it read, also when Plex fails. A record that has not moved for
    // five minutes is a round that stopped (a store that cannot be written, say): nothing ends the mode then.
    // Not in Core's first two minutes: the first round waits 45 s, and the record is as old as the time Core was down.
    const readAgo = minutes(d.now, v?.read?.at ?? v?.seenAt ?? v?.since);
    if (v?.on && (d.uptimeS ?? Infinity) > 120 && readAgo > 5) broken.push(`the viewing round has not run for ${readAgo} minutes`);
    // The jobs waiting for the viewing to end (system/viewingjobs.ts). The runner starts one every two
    // minutes once nothing is in the way; it waits, by design, for the same things checked here.
    const waiting = d.get<AfterEntry[]>('viewing.after') ?? [];
    // A cleanup waits, by design, while titles are moving between disks (the move can take hours): only the
    // entries that can start are counted. The twelve-hour line below still covers a cleanup held too long.
    const moving = (d.get<Move[]>('disks.moves') ?? []).some((m) => !m.finishedAt);
    // Likewise a move waits while a cleanup from the list still works through its titles (its "starting"
    // line). One "starting" for over an hour is a cleanup a restart cut off or one that is stuck: no excuse.
    const cleaning = (d.get<DoneEntry[]>('viewing.afterDone') ?? []).some((x) => x.job === 'cleanup' && x.outcome === 'starting' && d.now - x.at < 60 * 60_000);
    const canStart = waiting.filter((e) => !(moving && e.job === 'cleanup') && !(cleaning && e.job === 'move'));
    if (canStart.length && !v?.on) {
      const q = d.get<{ phase?: string }>('quiet.all')?.phase;
      const m = d.get<{ phase?: string; engineHold?: boolean; plexStopped?: boolean }>('migrate');
      const clear = enginesUp && (!q || q === 'idle') && m?.phase !== 'switching' && !m?.engineHold && !m?.plexStopped && !d.get('disks.disconnected');
      const late = minutes(d.now, Math.max(v?.endedAt ?? 0, canStart[0].at));
      // The runner starts one every two minutes (two and a half with the engines' answer): a long list takes its time.
      if (clear && late > 15 + 2.5 * canStart.length) broken.push(`${canStart.length} job(s) still waiting ${late} minutes after the viewing`);
    }
    // Twelve hours is the list's own limit.
    if (waiting.some((e) => d.now - e.at > 13 * HOUR * 60_000)) broken.push('a job has been waiting for over 12 hours');
    const held = enabled && !!v?.on && d.now - (v.since ?? d.now) < HOLD_CEILING;
    const slowed = slow?.wroteUp !== undefined ? `slowed (seeding ${speedText(slow.wroteUp)}, downloads ${speedText(slow.wroteDl ?? 0)})` : slow ? 'slowed' : '';
    const last = v?.endedAt ? `last viewing ${iso(v.endedAt)}` : '';
    const detail = [
      v?.on ? slowed : slow ? `still slowed${last ? ` (${last})` : ''}` : last,
      waiting.length ? `${waiting.length} job(s) waiting` : '',
      backupDue(d, d.now) && backupWaitsForViewing(d, held, d.now) ? 'weekly backup waits for the viewing' : '',
    ].filter(Boolean);
    lines.push({
      machine: 'Viewing mode',
      state: v?.on ? (v.read?.seen === 'unknown' ? 'on, Plex not answering' : `watching, ${v.read?.players ?? 0} player(s)`) : !enabled ? 'off (switched off in Settings)' : 'nobody watching',
      since: v?.on ? iso(v.read?.seen === 'unknown' ? (v.unknownSince ?? v.since) : v.since) : undefined,
      detail: detail.join('; ') || undefined,
      broken,
    });
  }

  // Library disks
  {
    const broken: string[] = [];
    if (disc && !held('disk_disconnected').length) broken.push('a disk is recorded as disconnected, and the engines are not held for it');
    if (disc?.stage === 'stopping' && minutes(d.now, disc.at) > 20) broken.push(`disconnecting "${disc.name}" for ${minutes(d.now, disc.at)} minutes`);
    const moves = d.get<Move[]>('disks.moves') ?? [];
    const running = moves.filter((m) => !m.finishedAt);
    const old = running.filter((m) => minutes(d.now, m.startedAt) > 24 * HOUR);
    if (old.length) broken.push(`${old.length} item move(s) running for over a day (they hold back a disk switch, Stop everything and a disconnect)`);
    // The engines' start found another disk where a library disk belongs, and refuses it (StackManager.checkLibraryDisks).
    const other = /^library_disk_changed: (.*)$/.exec(d.engines.phase === 'error' ? (d.engines.error ?? '') : '');
    if (other) broken.push(`another disk at the library's path ("${other[1]}")`);
    // The Mac did not say which disk is at the library's path, and a copy of the library is mounted too, or the volume
    // there is not the one of the last good look: the start waits for the Mac's answer (every minute). Usual for a
    // minute after a start; marked after half an hour. The copy is named only when there is one.
    const unknown = d.engines.phase === 'error' && /^library_disk_unknown/.test(d.engines.error ?? '');
    // With no id on file and a copy of a library mounted too, the start notes nothing and waits: only the owner's
    // answer ends it (StackManager `diskUnnoted`), not the Mac's.
    const unnoted = unknown && !!d.engines.diskUnnoted;
    const unknownSay = unnoted
      ? "no id is on file for the library disk, and a copy of a library is mounted too: waiting for the owner to say which disk is the library's (Settings, the Download engines card)"
      : `the library disk's id could not be read${d.engines.diskUnknownCopy ? ' (a copy of the library is mounted too)' : ''}`;
    const unknownFor = unknown ? minutes(d.now, d.engines.diskUnknownSince ?? d.now) : 0;
    if (unknown && unknownFor >= 30) broken.push(`${unknownSay}${unnoted ? ',' : ''} for ${unknownFor} minutes`);
    // The library folder's number or birth time (part of StackManager.devOf) changed again and again under the same
    // mount's device number while the Mac said the same id: it does not hold still on that disk, and a start while the
    // Mac is silent would stop the engines on the right disk. A remount (the cable) does not count.
    for (const c of d.engines.diskLookChurn ?? []) broken.push(`the library disk's identity keeps changing though it is the same disk ("${c.name}": its library folder changed ${c.times} times in an hour under the same mount)`);
    const last = moves.filter((m) => m.finishedAt).at(-1);
    // Moves of titles that played when they were tapped: they wait for that viewing (counted, never named).
    const waits = d.get<{ ids: number[]; at: number; starting?: number }[]>('disks.moveWaits') ?? [];
    const titlesWaiting = waits.reduce((n, w) => n + w.ids.length, 0);
    const stale = waits.filter((w) => minutes(d.now, w.at) > 25 * HOUR);
    if (stale.length) broken.push(`${stale.length} move(s) waiting for a viewing for over 25 hours (the minute\u2019s check ends them after a day)`);
    for (const w of waits) if (w.starting && minutes(d.now, w.starting) > 30) broken.push(`a move that waited for a viewing has been starting for ${minutes(d.now, w.starting)} minutes`);
    lines.push({
      machine: 'Library disks',
      state: disc
        ? `"${disc.name}" ${disc.stage === 'stopping' ? 'disconnecting' : 'disconnected'}`
        : running.length
          ? `${running.length} move(s) running`
          : waits.length
            ? `${waits.length} move(s) waiting for a viewing to end`
            : 'connected',
      since: disc ? iso(disc.at) : running.length ? iso(Math.min(...running.map((m) => m.startedAt))) : waits.length ? iso(Math.min(...waits.map((w) => w.at))) : undefined,
      detail:
        [
          unknown ? unknownSay : '',
          last?.problem || last?.error ? `last move: ${last.problem ?? 'error'}` : '',
          titlesWaiting ? `${titlesWaiting} title(s) wait until their viewing ends (started by themselves 2 minutes after)` : '',
        ]
          .filter(Boolean)
          .join('; ') || undefined,
      broken,
    });
  }

  // Where new titles go (system/placement.ts): the setting and, in "Automatic", the last choice.
  if (d.newItemsDisk) lines.push(placementLine(d.newItemsDisk.mode, d.newItemsDisk.slugs, d.get<PlacementRecord>(PLACEMENT_KEY), d.now));

  // Disk health, step 1: the counters and the attach history (system/diskcounters.ts). By role only, never a name.
  lines.push(countersLine(d.diskCounters));

  // Core's own move-all and its cancel (system/moveall.ts): one title at a time. Invariant: at most one title per engine
  // has a path whose files are not complete — in Core's queue that is a title past `queued` and before `old-deleted`;
  // the engines' own bulk move of an older version (one job with several titles) breaks it by itself.
  {
    type T = { kind: string; phase: string };
    const r = d.get<{ mode: string; stage: string; startedAt: number; paused?: boolean; titles: T[]; blocked?: string | null; engines?: Record<string, { state: string; since: number } | undefined>; endedAt?: number; end?: { titlesOnNew: number; mediaOnNew: number; missingWithFile: number } }>('disks.moveAll');
    const broken: string[] = [];
    const word = (k: string) => (k === 'movie' ? 'film(s)' : 'show(s)');
    const legacy = (d.get<Move[]>('disks.moves') ?? []).filter((m) => !m.finishedAt && m.ids.length > 1);
    for (const m of legacy) broken.push(`an engine moves ${m.ids.length} ${word(m.kind)} in one job (each points at the new disk before its files are there)`);
    if (r) {
      const half = (k: string) => r.titles.filter((t) => t.kind === k && !['queued', 'old-deleted', 'failed'].includes(t.phase));
      for (const k of ['movie', 'tv']) if (half(k).length > 1) broken.push(`${half(k).length} ${word(k)} at once are half-way between the disks (at most one title per engine may have a path whose files are not complete)`);
      const watching = Object.values(r.engines ?? {}).find((e) => e?.state === 'watching');
      if (r.stage === 'stopping' && watching && minutes(d.now, watching.since) > 12 * HOUR) broken.push(`waiting for an engine\u2019s own move to end a title for ${minutes(d.now, watching.since)} minutes`);
    }
    const show = r && (r.stage !== 'done' || (r.endedAt && d.now - r.endedAt < 3 * 86_400_000));
    if (show || broken.length) {
      const done = r ? r.titles.filter((t) => t.phase === 'old-deleted').length : 0;
      const failed = r ? r.titles.filter((t) => t.phase === 'failed').length : 0;
      const cur = r?.titles.find((t) => !['queued', 'old-deleted', 'failed'].includes(t.phase));
      const what = r?.mode === 'back' ? 'bringing everything back' : 'moving titles one at a time';
      const state = !r
        ? 'no move-all of Core\u2019s own'
        : r.stage === 'done'
          ? `${r.mode === 'back' ? 'bringing back' : 'move-all'} ended: ${done} of ${r.titles.length} done${failed ? `, ${failed} left as they were` : ''}`
          : r.stage === 'stopping'
            ? `${what}: stopping the engines\u2019 own move`
            : r.stage === 'repoint'
              ? `${what}: pointing titles back to their files`
              : r.stage === 'checking'
                ? `${what}: the end check`
                : `${what}: ${done} of ${r.titles.length} done`;
      lines.push({
        machine: 'Library move-all',
        state: r?.paused && r.stage !== 'done' ? `${state} (paused by the owner)` : state,
        since: iso(r?.startedAt ?? legacy[0]?.startedAt),
        detail:
          [
            cur ? `now: a ${cur.kind === 'movie' ? 'film' : 'show'}, ${cur.phase}` : '',
            r?.blocked ? `waiting: ${r.blocked}` : '',
            r?.end ? `end check: ${r.end.titlesOnNew} title(s) still on the other disk, ${r.end.mediaOnNew} media file(s) left there, ${r.end.missingWithFile} called missing with their file on disk` : '',
          ]
            .filter(Boolean)
            .join('; ') || undefined,
        broken,
      });
    }
  }

  // Updates
  if (d.updater) {
    const u = d.updater;
    const beta = u.channel === 'beta';
    // The version on offer is the one the launcher rolled back: it is never installed again, so it is not "waiting".
    const failed = !!u.rolledBack && u.latest === u.rolledBack;
    const offer = failed ? ` (version ${u.rolledBack} failed to start and was rolled back)` : u.available ? ` (version ${u.latest ?? '?'} waiting)` : '';
    const detail = [u.readFrom ? `read from ${u.readFrom === 'own root' ? 'its own root' : u.readFrom === 'top' ? 'the channels at the top' : 'the public channels'}` : '', u.error ? `not installed: ${u.error}` : '', u.rolledBack && !failed ? `version ${u.rolledBack} failed to start and was rolled back` : ''].filter(Boolean).join('; ');
    const waits = u.waitingFor ? `${u.state === 'restarting' ? 'the restart' : 'the install'} waits for ${u.waitingFor === 'viewing' ? 'a viewing' : u.waitingFor}` : null;
    lines.push({
      machine: 'Updates',
      // The channel is said only when not the default, so a report shows a Mac that takes test versions.
      // The packages are said only when public: a report shows a Mac that moved off the owner's (updater.ts, `packages`).
      state: u.state + (beta ? ', test versions' : '') + (u.packages === 'public' ? ', the public packages' : '') + offer + (waits ? `; ${waits}` : ''),
      since: waits ? iso(u.waitingSince) : undefined,
      detail: detail || undefined,
      broken: [
        // A test version that did not start on this Mac is exactly what must not reach everybody.
        ...(beta && failed ? [`test version ${u.rolledBack} failed to start and was rolled back: it must not be sent to everybody`] : []),
        // The automatic install waits for viewings 12 hours at most, and looks again every minute.
        ...(u.waitingFor === 'viewing' && u.waitingSince && minutes(d.now, u.waitingSince) > 12 * HOUR + 10 ? ['the update has waited for viewings for over 12 hours'] : []),
      ],
    });
  }

  // Organize
  if (d.organize) {
    const touched = d.get<unknown[] | Record<string, unknown>>('organize.touched');
    const n = Array.isArray(touched) ? touched.length : touched ? Object.keys(touched).length : 0;
    lines.push({ machine: 'Organize', state: d.organize.phase, detail: n ? `${n} title(s) still to be finished after an Apply` : undefined, broken: [] });
  }

  // Fake releases (engines/fakes.ts): removed by the cleaner, or left for the owner when from a private site.
  lines.push(fakesStateLine(d.get, d.now));
  // Packs put in their own episodes by title (engines/placebytitle.ts): what came in, and a check that never ended.
  lines.push(placedStateLine(d.get, d.now));
  // Seasons put in their own episodes from the library's files (engines/placeseason.ts): a step stuck, files left held.
  lines.push(seasonPlaceLine(d.get, d.now));
  // The owner's OKs of a season waiting for the shows engine (engines/seasonwait.ts): one past its limit nothing ended.
  lines.push(seasonWaitLine(d.get, d.now));
  // "Download all missing": bring first from downloads already here, then search (engines/bringfrom.ts).
  lines.push(bringSearchLine(d.get, d.now));
  // Packs first (engines/packsfirst.ts): the last whole-show / season pack decision, and a pack search stuck.
  lines.push(packsFirstLine(d.get, d.now));
  // A season pack numbered otherwise than the library, let go before the engine imports it (engines/packhold.ts).
  lines.push(packHoldLine(d.get, d.now));
  // Room before a private take (engines/roomcheck.ts): the refusals of the day, the last with why.
  lines.push(roomLine(d.get, d.now));
  // A show's episode ordering changed by CineHarbor (engines/showorder.ts): `!!` for a run left open, marks not taken back.
  lines.push(orderLine(d.get, d.now));

  // Plex scans owed
  {
    const owed = d.get<{ folder: string; at: string }[]>('plex.pendingScans') ?? [];
    const oldest = owed.map((p) => p.at).sort()[0];
    lines.push({
      machine: 'Plex scans',
      state: owed.length ? `${owed.length} folder(s) owed` : 'none owed',
      since: oldest,
      broken: owed.length && minutes(d.now, oldest) > 12 * HOUR ? ['a new arrival has been waiting for its Plex scan for over 12 hours'] : [],
    });
  }

  // A Plex library folder on a disk that is gone (plex/gonefolders.ts): counts only, never a folder or a disk name.
  {
    const rec = d.get<GoneRecord>(GONE_KEY);
    if (rec) {
      const g = goneFoldersLine(rec, d.now);
      lines.push({ machine: 'Plex folders on a gone disk', state: g.state, since: iso(g.since), detail: g.detail, broken: g.broken });
    }
  }

  // Cleanup: removals the owner said yes to that are not finished yet
  {
    const notes = d.get<{ at: number }[]>('cleanup.pending') ?? [];
    const oldest = notes.length ? Math.min(...notes.map((n) => n.at)) : null;
    lines.push({
      machine: 'Cleanup',
      state: notes.length ? `${notes.length} removal(s) to finish` : 'nothing to finish',
      since: iso(oldest),
      // The round that finishes them drops a note after a day: an older one means the round does not run.
      broken: oldest && minutes(d.now, oldest) > 25 * HOUR ? ['a removal has been waiting to be finished for over a day'] : [],
    });
  }

  // Stop and remove (routes/library.ts, docs 2.19): the intent is saved before the viewing is stopped and cleared
  // at the answer, which comes within about a minute (15 s of looking, then the removal) — with slow engines within
  // about three (the stops, the wait, the queue 60 s, the title 30 s, the look 10 s, the delete and its confirmation).
  // So it is called out only after five minutes, and until then the line says the run may still be going. An older
  // one is a run that never answered; one found at Core's start is cleared there.
  {
    const sr = d.get<{ phase?: string; kind?: string; episodeId?: number; title?: string; players?: string[]; at?: number; phaseAt?: number }>('library.stopRemove');
    const what = sr ? `${sr.title ?? '?'}${sr.episodeId ? ' (one episode)' : ''}` : '';
    const age = sr ? minutes(d.now, sr.at) : 0;
    const late = !!sr && d.now - (sr.at ?? d.now) > 5 * 60_000;
    lines.push({
      machine: 'Stop and remove',
      state: !sr ? 'idle' : sr.phase === 'removing' ? `removing ${what}` : `stopping the viewing of ${what}`,
      since: sr ? iso(sr.phaseAt ?? sr.at) : undefined,
      detail: sr ? `${sr.players?.length ? `on ${sr.players.join(', ')}; ` : ''}${late ? 'no run takes this long' : 'it may still be running (a run with slow engines takes up to five minutes)'}` : undefined,
      broken: late ? [`stop and remove of ${what} has been under way for ${age} minutes (a run answers within five minutes)`] : [],
    });
  }

  // VPN: the stored choice and whose key is stored (src/vpn/stored.ts). The engines start with both at every
  // start: a provider that takes a key and starts with none, or with another provider's, does not connect.
  if (d.vpn) {
    const v = d.vpn;
    const keyFor = v.keyFor;
    const owner = v.provider === 'nordvpn' ? 'nordvpn' : v.provider === 'other' ? `other:${v.otherProvider ?? ''}` : null;
    const broken: string[] = [];
    if (owner && !v.hasKey) broken.push(`${owner} takes a key, and none is stored`);
    else if (owner && keyFor && keyFor !== 'unknown' && keyFor !== owner) broken.push(`the stored key is for ${keyFor}, not for ${owner}`);
    // Core's start clears such a key before the engines can start (src/vpn/stored.ts): marked for the day something
    // makes it so while Core runs.
    if (v.presharedStray) broken.push('a preshared key is stored that was not stored with the private key stored now');
    lines.push({
      machine: 'VPN',
      state: owner ?? (v.provider === 'none' ? 'no VPN' : 'not chosen'),
      detail: v.hasKey ? (keyFor === 'unknown' ? 'a key is stored, whose is not known' : `key stored for ${keyFor ?? '(not written)'}`) : 'no key stored',
      broken,
    });
  }

  // Translations into Hebrew asked from here: CineHarbor's own line of them (the record routes/subtitles.ts keeps; the
  // engine's job list is not read here). The line gives the engine one translation at a time, so two with the engine at
  // once should never be; a request waits at most twelve hours (time while subtitles are stopped on purpose not counted),
  // and taking a track out of the video ends within five minutes: one past that has nothing ending it. A request ends
  // within ten minutes (and is sent again a minute later), a translation takes minutes, and a line with none of ours at
  // the engine for an hour is held by something else (a translation begun elsewhere, or an engine that does not list its
  // jobs).
  {
    type T = { phase?: string; seen?: string; askedAt?: number; phaseAt?: number; waitFrom?: number; endedAt?: number; retime?: { state?: string; owedAt?: number }; failedUnder?: number; enSearch?: { state?: string; at?: number } };
    const rec = d.get<Record<string, T>>('subtitles.translations') ?? {};
    const all = Object.entries(rec).filter(([, e]) => e && typeof e === 'object');
    const inDay = (e: T) => d.now - (e.endedAt ?? e.phaseAt ?? 0) <= 24 * HOUR * 60_000;
    const count = (f: (e: T) => boolean) => all.filter(([, e]) => f(e)).length;
    const by = (phase: string) => count((e) => e.phase === phase);
    const failed = count((e) => e.phase === 'failed' && inDay(e));
    const done = count((e) => e.phase === 'done' && inDay(e));
    const parts = [['queued', by('queued')], ['extracting', by('extracting')], ['reading', by('reading')], ['sending', by('sending')], ['started', by('started')]]
      .filter(([, n]) => n)
      .map(([what, n]) => `${n} ${what}`);
    if (failed) parts.push(`${failed} failed in the last day`);
    // The re-times to the sound (routes/subtiming.ts): owed after a translation made from a file, and out with the engine
    // (one at a time for the install; it ends within 30 minutes, time it could not run not counted, and a duty that could
    // not be asked within a day is dropped on the stored record by the line).
    const owed = all.filter(([, e]) => e.retime?.state === 'owed');
    const timing = Object.values(d.get<Record<string, { act?: { kind?: string; at?: number; waitFrom?: number } }>>('subtitles.timing') ?? {}).filter((e) => e?.act?.kind === 'retime');
    if (owed.length) parts.push(`${owed.length} re-time owed`);
    if (timing.length) parts.push(`${timing.length} re-time out`);
    const owedSince = owed.map(([, e]) => e.retime?.owedAt ?? d.now).sort((a, b) => a - b)[0];
    const outSince = timing.map((e) => e.act?.at ?? d.now).sort((a, b) => a - b)[0];
    const queued = all.filter(([, e]) => e.phase === 'queued');
    const oldest = queued.map(([, e]) => e.askedAt ?? e.phaseAt ?? d.now).sort((a, b) => a - b)[0];
    const out = all.filter(([, e]) => e.phase === 'sending' || e.phase === 'started' || e.phase === 'extracting');
    const broken: string[] = [];
    if (out.length > 1) broken.push(`${out.length} translations are with the subtitle engine at once (${out.map(([k]) => k).join(', ')}): the line gives it one at a time`);
    for (const [k, e] of queued) {
      const waited = minutes(d.now, e.waitFrom ?? e.phaseAt);
      if (waited > 12 * 60 + 15) broken.push(`the translation of ${k} has waited in the line for ${waited} minutes (the line ends it after twelve hours)`);
    }
    for (const [k, e] of all.filter(([, x]) => x.phase === 'extracting' && minutes(d.now, x.phaseAt) > 15)) broken.push(`the translation of ${k} has said "extracting" for ${minutes(d.now, e.phaseAt)} minutes (taking the track out of the video ends within five)`);
    // A request out, or a translation running, when subtitles were stopped on purpose (a copy of days, Stop everything)
    // waits on purpose and goes on afterwards: not called out while the stop lasts, nor while the engines are not ready
    // (right after such a stop they are starting, and the line has not judged the record yet).
    const stopped = !!d.get('migrate.bazarrStopped') || d.holds.length > 0 || d.engines.phase !== 'ready';
    for (const e of timing) {
      const m = minutes(d.now, e.act?.waitFrom ?? e.act?.at);
      if (!stopped && m > 30) broken.push(`a re-time to the sound has been out for ${m} minutes (it ends within 30)`);
    }
    // The line drops a duty owed for a day at its next turn (every 15 s, also while subtitles are stopped): one still owed
    // a few minutes past the day was not dropped. Not called out while subtitles are stopped or the engines are not ready.
    for (const [k, e] of owed) {
      const m = minutes(d.now, e.retime?.owedAt);
      if (!stopped && m > 24 * 60 + 5) broken.push(`a re-time owed after the translation of ${k} for ${m} minutes (one owed for a day is dropped at the line’s next turn, and this one was not)`);
    }
    for (const [k, e] of all.filter(([, x]) => !stopped && x.phase === 'sending' && minutes(d.now, x.phaseAt) > 15)) broken.push(`the translation of ${k} has said "sending" for ${minutes(d.now, e.phaseAt)} minutes (a request ends within ten, and is sent again a minute later)`);
    for (const [k, e] of all.filter(([, x]) => !stopped && x.phase === 'started' && minutes(d.now, x.phaseAt) > 6 * 60)) broken.push(`the translation of ${k} has been with the subtitle engine for ${minutes(d.now, e.phaseAt)} minutes (a translation takes minutes)`);
    // A job that ENDED failed is the request's end or its next source, never a loss (29 November 2026: each picture
    // track's job failed in a second, and the line sent it again twice as "stopped or restarted"). Put back twice while
    // a failed job stood under its number: the line retries what the engine already answered.
    for (const [k, e] of all.filter(([, x]) => (x.failedUnder ?? 0) >= 2))
      broken.push(`the translation of ${k} was put back in the line ${e.failedUnder} times while its jobs ended failed (a failed job is the end or the next source, never a loss)`);
    // The search of the sites for English (all English tracks pictures) ends within five minutes (80 s, then a download of 180 s).
    for (const [k, e] of all.filter(([, x]) => !stopped && x.phase === 'queued' && x.enSearch?.state === 'out' && minutes(d.now, x.enSearch.at) > 10))
      broken.push(`the translation of ${k} has searched the subtitle sites for English for ${minutes(d.now, e.enSearch?.at)} minutes (a search and its download end within five)`);
    const longest = Math.max(0, ...queued.map(([, e]) => minutes(d.now, e.waitFrom ?? e.phaseAt)));
    if (queued.length && !out.length && longest > 60) broken.push(`${queued.length} translations wait in the line with none of CineHarbor’s at the subtitle engine, the oldest for ${longest} minutes (a translation begun elsewhere holds the engine, or the engine does not list its jobs)`);
    lines.push({
      machine: 'Translations',
      state: parts.length ? parts.join(', ') : 'none',
      detail:
        [oldest != null ? `the oldest waiting in the line since ${iso(oldest)}` : null, done ? `${done} done in the last day` : null, owedSince != null ? `re-time owed since ${iso(owedSince)}` : null, outSince != null ? `re-time out since ${iso(outSince)}` : null]
          .filter(Boolean)
          .join('; ') || undefined,
      broken,
    });
  }

  // Reading a film's built-in English picture subtitles as text on the Mac (routes/subocr.ts, docs 9.27): one reading at
  // a time; taking the track out ends within 40 minutes, one run of the reader within 10, a reading waits 12 hours at
  // most; and a translation that waits for a reading has one (the line ends it otherwise, at its next turn).
  {
    type O = { phase?: string; askedAt?: number; phaseAt?: number; held?: string; images?: number; read?: number; cuts?: number; endedAt?: number; reason?: string; durationMs?: number; outMs?: number };
    const rec = d.get<Record<string, O>>('subtitles.ocr') ?? {};
    const all = Object.entries(rec).filter(([, e]) => e && typeof e === 'object');
    const open = all.filter(([, e]) => e.phase !== 'handed' && e.phase !== 'failed').sort(([, a], [, b]) => (a.askedAt ?? 0) - (b.askedAt ?? 0));
    const inDay = (e: O) => d.now - (e.endedAt ?? 0) <= 24 * HOUR * 60_000;
    const handed = all.filter(([, e]) => e.phase === 'handed' && inDay(e)).length;
    const failed = all.filter(([, e]) => e.phase === 'failed' && inDay(e));
    const broken: string[] = [];
    const working = open.filter(([, e]) => e.phase === 'extract' || e.phase === 'ocr' || e.phase === 'clean');
    if (working.length > 1) broken.push(`${working.length} readings are at work at once (${working.map(([k]) => k).join(', ')}): one at a time`);
    const tr = d.get<Record<string, { phase?: string; ocrAt?: number }>>('subtitles.translations') ?? {};
    for (const [k, t] of Object.entries(tr))
      if (t?.phase === 'reading' && !open.some(([ok, o]) => ok === k && o.askedAt === t.ocrAt) && !all.some(([ok, o]) => ok === k && o.askedAt === t.ocrAt && o.phase === 'handed'))
        broken.push(`the translation of ${k} waits for a reading of its pictures that is not going on (the line ends it at its next turn)`);
    const stopped = !!d.get('migrate.bazarrStopped') || d.holds.length > 0;
    for (const [k, e] of open) {
      const m = minutes(d.now, e.phaseAt);
      if (!e.held && !stopped && e.phase === 'extract' && m > 45) broken.push(`the reading of ${k} has been taking its track out of the film for ${m} minutes (it ends within 40)`);
      if (!e.held && !stopped && e.phase === 'clean' && m > 15) broken.push(`the reading of ${k} has said "clean" for ${m} minutes (it takes seconds)`);
      if (e.phase === 'ready' && !stopped && m > 15) broken.push(`the reading of ${k} has been ready for ${m} minutes and its translation is not asked`);
      if ((e.phase === 'waiting' || e.held) && m > 12 * 60 + 15) broken.push(`the reading of ${k} has waited for ${m} minutes (it ends after twelve hours)`);
    }
    const now = open.map(([k, e]) => `${k} ${e.phase}${e.phase === 'ocr' && e.images ? ` ${e.read ?? 0}/${e.images}` : ''}${e.phase === 'extract' && e.durationMs && e.outMs != null ? ` ${Math.floor((100 * e.outMs) / e.durationMs)}% of the film` : ''}${e.held ? ` (waits: ${e.held})` : ''}`);
    lines.push({
      machine: 'Reading picture subtitles',
      state: now.length ? now.join(', ') : 'none',
      since: open.length ? iso(open[0][1].phaseAt ?? d.now) : undefined,
      detail: [handed ? `${handed} read and handed to the translation in the last day` : null, failed.length ? `${failed.length} failed in the last day (${[...new Set(failed.map(([, e]) => e.reason ?? '?'))].join(', ')})` : null].filter(Boolean).join('; ') || undefined,
      broken,
    });
  }

  // The subtitle sites that rest (the engine's own record, read from its file: no engine is asked). A site resting is
  // the site's day or its trouble, never CineHarbor's: said, never "!!". The window says the same to the owner.
  if (d.subtitleSites !== undefined) {
    const why: Record<SiteWhy, string> = { limit: 'the daily limit', busy: 'too many requests', signin: 'the sign-in was refused', site_error: 'the site answers with an error', other: 'not available' };
    const s = d.subtitleSites;
    lines.push({
      machine: 'Subtitle sites',
      state: s == null ? "not known (the subtitle engine's clock cannot be read)" : s.length ? `resting: ${s.map((x) => `${x.name} (${why[x.why]}, ${x.until ? `until ${x.until.slice(11, 16)} UTC` : 'until not known exactly'})`).join(', ')}` : 'none resting',
      // Today's downloads per site and the walk's size (engines/sitecount.ts): counted only, never a "!!". Wizdom's name (engines/wizdomname.ts).
      detail: ["by the subtitle engine's own record; the other sites are asked", siteCountToday(d, d.now), wizdomLine(d.wizdomName)].filter(Boolean).join('; '),
    });
  }

  // The shadow line of subtitles (engines/subline.ts): what CineHarbor's own line would ask, in a trial that asks
  // nothing. Said only, never a "!!": nothing in it changes what anything does. No title here (the report has them).
  if (d.subtitleSites !== undefined) lines.push({ machine: 'Subtitle line (trial)', state: lineToday(d, d.now) });

  // The direction marks of Hebrew subtitle files (routes/submarks.ts): the owner's mode, the whole pass that makes every
  // file what it says, and what the last whole pass counted. A pass rests between folders and waits for a viewing, for
  // subtitles stopped on purpose and for the engines; the round renews its waiting note every two minutes. What should
  // never be: a pass that finished no folder for a day with nothing holding it; a list of the subtitle engine that
  // cannot be read for two hours; a wait for a viewing, for Plex's answer or for the engines that lasts three days
  // (stopped on purpose and locked are the owner's own doing: quiet); no record a quarter of an hour after Core
  // started with the engines ready; nothing running and the last whole pass three days old (the daily pass did not
  // come); a whole pass that listed fewer than half the files listed before (a list that shrank is a list misread);
  // a path the engine names outside the library; and, with the marks on, a file the last whole pass could not write.
  // Counts only: no path, no title.
  {
    const mode = d.get<string>(MARKS_MODE_KEY) === 'off' ? 'off' : 'wrap';
    const r = readMarks(d);
    const first = d.get<{ at?: number; mode?: string; total?: number }>(MARKS_FIRST_KEY);
    const said = (c: MarksCounts) =>
      `${c.changed} written, ${c.alreadyRight} already right, ${c.noHebrew} with no Hebrew line, ${c.skippedOdd} unusual, ${c.skippedNotUtf8} in an encoding that could not be told, ${c.diskAway} on a disk that was away, ${c.failed} failed, ${c.later} left for later, ${c.gone} gone meanwhile, ${c.missing} not on the disk, ${c.outside} outside the library`;
    // Files made for players that lay lines out left to right keep a sentence's end punctuation at the line's start
    // (engines/unflip.ts): with the marks on it is moved to the end, with them off put back as the file had it.
    const flipWords = (m: string, c: MarksCounts) =>
      m === 'wrap' ? `found ${c.flipped} files with the end punctuation at the start of the lines, and moved it to the end in ${c.moved} lines` : `put the end punctuation back at the start of ${c.moved} lines in ${c.flipped} files, as they had it`;
    const whyWords: Record<string, string> = { viewing: 'somebody is watching', unknown: 'whether somebody is watching cannot be told', stopped: 'subtitles are stopped on purpose', locked: 'the library is locked', engines: 'the engines are not ready', list: 'the subtitle engine’s list of files cannot be read', disk: 'a library disk does not answer in time' };
    const triggerWords = { pass: 'a whole pass', writer: 'after a download, a translation or a timing act', sweep: 'the sweep of the engine’s own work', window: 'a subtitles window opened', organize: 'after Organize' };
    const running = !!r && r.phase === 'running';
    const held = !!r?.waiting && d.now - r.waiting.seenAt < WAIT_FRESH_MS;
    const stopped = !!d.get('migrate.bazarrStopped') || d.holds.length > 0 || d.engines.phase !== 'ready';
    const last = r?.lastWhole;
    const hours = (ms: number) => Math.floor(ms / 3_600_000);
    const broken: string[] = [];
    if (r && running && !held && !stopped && d.now - r.movedAt > PASS_STUCK_MS) broken.push(`a whole pass has not finished a folder for ${hours(d.now - r.movedAt)} hours with nothing holding it (${r.done} of ${r.total ?? '?'} files done)`);
    // On purpose: the owner's own stop (a hold, the library copy). Engines that are simply not ready are not "on purpose".
    const onPurpose = !!d.get('migrate.bazarrStopped') || d.holds.length > 0;
    if (r && running && held && !onPurpose) {
      const w = r.waiting!;
      const waited = d.now - w.since;
      if (w.why === 'disk' && waited > DISK_LONG_MS) broken.push(`a library disk has not answered in time for ${hours(waited)} hours (it is there, and each look at it runs out of time): its subtitle files are not being marked`);
      else if (w.why === 'list' && waited > LIST_LONG_MS)
        broken.push(
          w.short?.length
            ? `the subtitle engine’s lists have been out of step with the library for ${hours(waited)} hours (${shortWords(w.short)}): no whole pass can end, and the files it does not list are not being marked`
            : `the subtitle engine’s list of files has not been read for ${hours(waited)} hours (no answer, or an answer that is not a list): no file is being marked`,
        );
      else if (['viewing', 'unknown', 'engines'].includes(w.why) && waited > WAIT_LONG_MS) broken.push(`a whole pass has waited ${Math.floor(waited / (24 * 3_600_000))} days because ${whyWords[w.why]}: no file is being marked meanwhile`);
    }
    if (!r && !stopped && d.coreStartedAt != null && d.now - d.coreStartedAt > NO_RECORD_MS) broken.push(`no pass has been set up ${Math.floor((d.now - d.coreStartedAt) / 60_000)} minutes after CineHarbor started with the engines ready (the round does it two minutes after the start: it is not running)`);
    if (r && !running && last && !stopped && !held && d.now - last.at > DAILY_MISSED_MS) broken.push(`nothing is running and the last whole pass ended ${Math.floor((d.now - last.at) / (24 * 3_600_000))} days ago (one starts every day: the round is not running)`);
    // Against the whole pass before it only: the first note is a fact of the past (a disk taken out for good halves the
    // library once, not for ever).
    const listedBefore = last?.before ?? 0;
    if (last && listedBefore > 0 && last.total * 2 < listedBefore) broken.push(`the last whole pass listed ${last.total} files, fewer than half of the ${listedBefore} the whole pass before it listed (the subtitle engine’s list shrank, or was misread)`);
    // Every listed file ends in exactly one count: a whole pass whose counts do not add up to its list skipped files
    // without a word. And a whole pass that left more than a tenth of its files for later did not do its work.
    const counted = last ? Object.entries(last.counts).reduce((a, [k, n]) => a + ((FLIP_COUNTS as readonly string[]).includes(k) ? 0 : n), 0) : 0;
    if (last && counted !== last.total) broken.push(`the last whole pass listed ${last.total} files and its counts add up to ${counted}: ${Math.abs(last.total - counted)} files were ${counted < last.total ? 'never looked at' : 'counted twice'}`);
    if (last && last.total > 0 && last.counts.later * 10 > last.total) broken.push(`the last whole pass left ${last.counts.later} of its ${last.total} files for later (more than a tenth: a disk that answers slowly, or files that keep changing)`);
    if (last?.byName) broken.push(`the subtitle engine lists ${last.byName} Hebrew-named subtitle files under another language code and none as Hebrew: they were taken by their names`);
    if (r && !running && mode === 'wrap' && last?.mode === 'wrap' && last.counts.failed > 0) broken.push(`${last.counts.failed} files could not be written in the last whole pass, so they are without their marks (the next pass tries them again)`);
    if (last && last.counts.outside > 0) broken.push(`the subtitle engine lists ${last.counts.outside} subtitle files that are not in the library (under the downloads folder, or outside every library disk): they were not read and not changed`);
    if (r?.outsideSeen && d.now - r.outsideSeen.at < 2 * 24 * 3_600_000) broken.push(`the subtitle engine’s history named a subtitle file that is not in the library ${r.outsideSeen.n} times, last ${iso(r.outsideSeen.at)}: nothing there was read or changed`);
    const oldestOwed = r?.owed.length ? Math.min(...r.owed.map((o) => o.at)) : null;
    // The folders a pass wrote in that Plex has not been asked to scan yet (the machine's own line), and since when.
    const line = d.get<{ at?: number }[]>(MARKS_SCANS_KEY);
    const waitingForPlex = Array.isArray(line) ? line.filter((x) => x && typeof x === 'object') : [];
    const oldestScan = waitingForPlex.length ? Math.min(...waitingForPlex.map((x) => (typeof x.at === 'number' ? x.at : d.now))) : null;
    // An owed folder is tried at every round: one still owed after three days, with nothing holding the round, is never done.
    if (oldestOwed != null && !stopped && !held && d.now - oldestOwed > WAIT_LONG_MS) broken.push(`${r!.owed.length} folder${r!.owed.length === 1 ? ' has' : 's have'} been owed a tidy, the oldest for ${Math.floor((d.now - oldestOwed) / (24 * 3_600_000))} days (each is tried every two minutes: a file there is never ready)`);
    const detail = [
      r && running ? `so far: ${said(r.counts)}` : null,
      r && running && held ? `waiting (${r.waiting!.short?.length ? `the subtitle engine’s lists are out of step with the library: ${shortWords(r.waiting!.short)}` : (whyWords[r.waiting!.why] ?? r.waiting!.why)}) since ${iso(r.waiting!.since)}` : null,
      last ? `the last whole pass (${last.mode}, ${last.total} files listed${last.titles != null ? ` in ${last.titles} titles${last.films != null && last.shows != null ? `: ${last.films} films, ${last.shows} shows` : ''}` : ''})${running ? ` ended ${iso(last.at)}` : ''}: ${said(last.counts)}` : null,
      r && running && r.counts.flipped ? `so far ${flipWords(r.mode, r.counts)}` : null,
      last?.counts.flipped ? `the last whole pass ${flipWords(last.mode, last.counts)}` : null,
      last?.counts.converted ? `the last whole pass converted ${last.counts.converted} files from an older encoding to UTF-8 (each original kept beside its file)` : null,
      r?.converted ? `files converted from an older encoding since the record began: ${r.converted}` : null,
      r?.moves && (r.moves.files || r.moves.backFiles) ? `end punctuation moved since the record began: to the end of the line in ${r.moves.files} files (${r.moves.lines} lines), put back at the start in ${r.moves.backFiles} files (${r.moves.backLines} lines)` : null,
      r?.owed.length ? `${r.owed.length} folder${r.owed.length === 1 ? '' : 's'} owed a tidy, the oldest since ${iso(oldestOwed)}` : null,
      waitingForPlex.length ? `${waitingForPlex.length} folder${waitingForPlex.length === 1 ? '' : 's'} still to be told to Plex, the oldest since ${iso(oldestScan)}` : null,
      r?.scansDropped ? `${r.scansDropped.n} folder${r.scansDropped.n === 1 ? '' : 's'} told to nobody (no Plex connected, or no Plex library covers them), last ${iso(r.scansDropped.at)}` : null,
      r?.marked && Object.keys(r.marked).length ? `files marked by each trigger since the record began: ${(['pass', 'writer', 'sweep', 'window', 'organize'] as const).filter((k) => r.marked![k]).map((k) => `${triggerWords[k]} ${r.marked![k]}`).join(', ')}` : null,
      r && r.mode !== mode ? `the pass is for "${r.mode}": the next round begins one for "${mode}"` : null,
      first && typeof first.at === 'number' ? `the first whole pass began ${iso(first.at)} (${first.mode}, ${first.total} files)` : null,
    ]
      .filter(Boolean)
      .join('; ');
    // A real 0 is said with what was read, so that the first report tells a library with none from a list misread.
    const inTitles = last?.films != null && last.shows != null ? ` in ${last.films} films and ${last.shows} shows` : last?.titles != null ? ` in ${last.titles} titles` : '';
    const listed = last ? (last.total === 0 ? `no Hebrew subtitle files listed${inTitles}` : `${last.total} files listed`) : null;
    lines.push({
      machine: 'Hebrew punctuation marks',
      state: !r ? `${mode}, no pass yet` : running ? `${mode}, a whole pass is running (${r.why}): ${r.done} of ${r.total ?? '?'} files` : `${mode}, no pass running${listed ? `, ${listed}` : ''}`,
      since: !r ? undefined : running ? iso(r.started) : last ? iso(last.at) : undefined,
      detail: detail || undefined,
      broken,
    });
  }

  // The punctuation trial (routes/rtltrial.ts): extra Hebrew subtitle files beside one title's video, written until the
  // owner has looked at them on the TV and removed them. Files left for 14 days are a duty nobody is finishing; a
  // writing that a restart cut is cleaned at that start, so one still there an hour later has nothing cleaning it
  // (its disk was away then). The title by its kind and number only: no path, no name.
  {
    type R = { kind?: string; id?: number; at?: number; state?: string; files?: unknown[] };
    const r = d.get<R>('subtitles.rtlTrial');
    const on = r && typeof r === 'object' && Array.isArray(r.files) ? r : null;
    const broken: string[] = [];
    const title = on ? `${on.kind}:${on.id}` : '';
    const age = on ? minutes(d.now, on.at) : 0;
    if (on && on.state === 'writing' && age > 60) broken.push(`the writing of the trial files of ${title} was cut ${age} minutes ago and nothing has cleaned up after it ("Remove the trial files" in the title's subtitles window does, once the disk is connected)`);
    else if (on && age > 14 * 24 * 60) broken.push(`the trial files of ${title} have been beside the video for ${Math.floor(age / (24 * 60))} days (nobody removed them: "Remove the trial files" in the title's subtitles window)`);
    lines.push({
      machine: 'Subtitle trial',
      state: !on ? 'none' : on.state === 'writing' ? `on ${title}, cut in the middle of its writing` : `on ${title}, ${on.files!.length} files`,
      since: on ? iso(on.at) : undefined,
      broken,
    });
  }

  // English sound by default (plex/sound.ts): the switch, what was set to English, the pass. A pass ends after 20
  // minutes, so one running for 30 is cut off from its end; and with the switch on and the engines ready a whole
  // pass ends at least once a day, so none in three days means it never gets through.
  if (d.soundEnabled !== undefined) {
    type P = { running?: { since: number; kind: string } | null; wholeEndedAt?: number; firstAt?: number; last?: { ended?: string } };
    const p = d.get<P>('plex.soundPass') ?? {};
    const c = d.get<{ count?: number; recent?: { at: number }[] }>('plex.soundChanges') ?? {};
    const broken: string[] = [];
    const ran = p.running ? minutes(d.now, p.running.since) : 0;
    if (p.running && ran > 30) broken.push(`a pass has been running for ${ran} minutes (a pass ends after 20)`);
    const from = p.wholeEndedAt ?? p.firstAt;
    const noPlex = d.plexConnected === false;
    if (d.soundEnabled && !noPlex && !p.running && d.engines.phase === 'ready' && !d.holds.length && from && minutes(d.now, from) > 3 * 24 * HOUR)
      broken.push(`on, with the engines ready, and no look at the whole library ended in ${Math.round(minutes(d.now, from) / HOUR)} hours`);
    lines.push({
      machine: 'English sound',
      state: !d.soundEnabled ? 'off' : p.running ? `looking at ${p.running.kind === 'whole' ? 'the whole library' : 'new files'}` : noPlex ? 'on, Plex not connected (nothing is looked at)' : 'on, idle',
      since: p.running ? iso(p.running.since) : undefined,
      detail: [
        `${c.count ?? 0} file(s) set to English${c.recent?.[0] ? `, the last at ${iso(c.recent[0].at)}` : ''}`,
        `the last whole look ended ${p.wholeEndedAt ? iso(p.wholeEndedAt) : 'never'}`,
        p.last?.ended && p.last.ended !== 'done' ? `the last look ended: ${p.last.ended}` : null,
      ]
        .filter(Boolean)
        .join('; '),
      broken,
    });
  }

  // AV1 on the TVs (tv/av1lesson.ts): what each TV of the list is known to play, and the preference that follows
  // from it. The preference is worked out from the lessons; the stored `av1.prefer` only says since when, and is
  // brought in step within a watcher round, or within five minutes when a lesson stops counting by time alone:
  // one that differs from the lessons as they are now and as they were 15 minutes ago is not being kept.
  {
    const { lessons, prefer } = av1Stored(d);
    const all = tvLessons(d, d.now);
    // Every TV of the list counts: one no Plex player is linked to is not known either.
    const total = (d.get<unknown[]>('tvs') ?? []).length;
    const no = all.filter((x) => x.plays === 'no').length;
    const yes = all.filter((x) => x.plays === 'yes').length;
    const on = av1Preferred(d, d.now);
    const broken: string[] = [];
    const odd = Object.values(lessons).filter((l) => l?.plays !== 'no' && l?.plays !== 'yes').length;
    if (odd) broken.push(`${odd} stored lesson(s) say neither "plays AV1" nor "does not"`);
    const changing = Object.values(lessons).filter((l) => Array.isArray(l?.flipsAt) && l.flipsAt.filter((t) => d.now - t < FLIP_WINDOW_MS).length >= FLIPS_TOO_MANY).length;
    if (changing) broken.push(`what was learned about ${changing} TV(s) changed ${FLIPS_TOO_MANY} times or more in 30 days: it counts as not known (the proof does not fit this TV)`);
    if (prefer && typeof prefer.on === 'boolean' && prefer.on !== on && prefer.on !== av1Preferred(d, d.now - 15 * 60_000))
      broken.push(`the stored preference says ${prefer.on ? 'on' : 'off'} although the lessons say ${on ? 'on' : 'off'}`);
    if (total || Object.keys(lessons).length || prefer)
      lines.push({
        machine: 'AV1 on the TVs',
        state: `${no} does not play it · ${yes} plays it · ${total - no - yes} not known · ${on ? 'new downloads prefer other formats' : 'no preference'}`,
        since: on && prefer?.on ? iso(prefer.since) : undefined,
        broken,
      });
  }

  // Apple TVs (tv/appletv/pairing.ts): the boxes found, the paired ones, and the one pairing that may be going on.
  // A pairing lives in memory and every state of it has an end time: one still "in progress" a minute past it is
  // a try nothing is ending. The record of a paired box and its keys are two stores: they must name the same boxes.
  {
    type Rec = { id?: string; check?: { result?: string; at?: number } };
    const stored = d.get<Rec[]>('appletvs');
    const records = Array.isArray(stored) ? stored.filter((r) => r && typeof r.id === 'string') : [];
    const last = d.get<{ end?: string; at?: number }>('appletv.lastTry');
    const a = d.appleTv;
    const broken: string[] = [];
    const words = { asking: 'asking the box for a code', code: 'waiting for the code to be typed', verifying: 'checking the code' } as Record<string, string>;
    if (a?.pairing && d.now > a.pairing.until + 60_000) broken.push(`a pairing has been "${words[a.pairing.state] ?? a.pairing.state}" for ${minutes(d.now, a.pairing.since)} minutes, past its limit: nothing is ending it`);
    // Compared by which boxes, not by how many: keys for one box and a record for another are two faults, not none.
    if (a) {
      const keyed = new Set(a.keyIds ?? []);
      const noKeys = a.keyIds ? records.filter((r) => !keyed.has(r.id!)).length : Math.max(0, records.length - a.keys);
      const noRecord = a.keyIds ? a.keyIds.filter((id) => !records.some((r) => r.id === id)).length : Math.max(0, a.keys - records.length);
      if (noKeys) broken.push(`${noKeys} paired box(es) on record without keys in the secrets store: the record cannot be used (Forget, or pair again)`);
      if (noRecord) broken.push(`keys for ${noRecord} box(es) with no record beside them: they are never used`);
    }
    // A check is made only on the owner's tap (and right after a pairing): how long ago it was is said, never called a fault.
    const ago = (t?: number) => {
      const min = minutes(d.now, t);
      return min < 120 ? `${min} min ago` : min < 48 * 60 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
    };
    const word = { good: 'good', refused: 'refused by the box', not_this_box: 'another box answered', no_answer: 'not reachable then', unclear: 'not clear' } as Record<string, string>;
    const checks = records.slice(0, 5).map((r) => (r.check?.at ? `${word[r.check.result ?? ''] ?? 'not known'} ${ago(r.check.at)}` : 'never checked'));
    const refused = records.filter((r) => r.check?.result === 'refused' || r.check?.result === 'not_this_box').length;
    const parts = [
      a ? (a.found === null ? 'not looked for since Core started' : `found ${a.found}${a.lookedAt ? ` (last look ${minutes(d.now, a.lookedAt)} min ago)` : ''}`) : null,
      `paired ${records.length}`,
      a?.pairing ? `a pairing in progress: ${words[a.pairing.state] ?? a.pairing.state}` : a ? 'no pairing in progress' : null,
      // A try that was going on when Core stopped is over: its connection went with Core, and so did the code on the TV.
      !a?.pairing && last?.end === 'in progress' ? 'the last pairing was cut off by a restart of Core' : null,
      refused ? `${refused} paired box(es) no longer accept the pairing (the owner pairs again)` : null,
      checks.length ? `last check (made only on the owner's tap): ${checks.join('; ')}` : null,
    ];
    if (records.length || a?.lookedAt || a?.pairing || last)
      lines.push({ machine: 'Apple TVs', state: parts.filter(Boolean).join(' · '), since: a?.pairing ? iso(a.pairing.since) : undefined, broken });
    // The paired link in use (pairing.ts `startAsk`): only on the owner's tap, twenty seconds at most, one per box.
    // A job is saved before the box is reached and removed when it ends; one found at a start of Core is closed
    // there. So a saved job that this Core is not working on, or one long past its end, is a job nothing is ending.
    {
      type Job = { since?: number; until?: number };
      const stored = Object.values(d.get<Record<string, Job>>('appletv.job') ?? {}).filter((j) => j && typeof j.until === 'number');
      const lastAsk = d.get<{ at?: number; end?: string }>('appletv.lastAsk');
      const running = a?.asks ?? [];
      const linkBroken: string[] = [];
      const late = running.filter((j) => d.now > j.until + 60_000).length;
      if (late) linkBroken.push(`${late} asking(s) of a box still going a minute past its limit: nothing is ending it`);
      if (a && stored.length > running.length) linkBroken.push(`${stored.length - running.length} saved asking(s) that this run of Core is not working on: a job outlived its work`);
      if (!a && stored.some((j) => d.now > j.until! + 60_000)) linkBroken.push('a saved asking long past its limit: a job outlived its work');
      const end = typeof lastAsk?.end === 'string' && /^[a-z_ ]{1,40}$/.test(lastAsk.end) ? lastAsk.end : null;
      // The last order (slice 2: wake, sleep, open Plex) and how it ended, in the same fixed words.
      const lastAct = d.get<{ at?: number; what?: string; end?: string }>('appletv.lastAct');
      const orderNames: Record<string, string> = { wake: 'wake', sleep: 'put to sleep', plex: 'open Plex', play: 'play a title' };
      const actEnd = typeof lastAct?.end === 'string' && /^[a-z_ ]{1,40}$/.test(lastAct.end) ? lastAct.end : null;
      const actLine = actEnd && lastAct?.what && orderNames[lastAct.what] ? ` · the last order (${orderNames[lastAct.what]}) ended: ${actEnd}${lastAct.at ? `, ${ago(lastAct.at)}` : ''}` : '';
      const doing = (w?: string) => (w && orderNames[w] ? `giving an order (${orderNames[w]})` : 'asking what is on it');
      // The remote (P7-7): its connections are in memory only. One saved as open that this run is not holding was
      // cut by a crash and is closed at the start: one still saved so is a remote nothing is closing.
      const remotes = a?.remotes ?? 0;
      const savedOpen = Object.values(d.get<Record<string, { closedAt?: number | null }>>('appletv.remote') ?? {}).filter((r) => r && r.closedAt == null).length;
      if (a && savedOpen > remotes) linkBroken.push(`${savedOpen - remotes} remote(s) saved as open that this run of Core is not holding: nothing is closing them`);
      const remoteWords = remotes ? ` · the remote is open on ${remotes} box(es)` : '';
      if (running.length || stored.length || lastAsk || lastAct || remotes || linkBroken.length)
        lines.push({
          machine: 'Apple TV link',
          state: running.length ? `busy with ${running.length} box(es): ${[...new Set(running.map((j) => doing(j.what)))].join(', ')}${remoteWords}` : `idle${end ? ` · the last asking ended: ${end}${lastAsk?.at ? `, ${ago(lastAsk.at)}` : ''}` : ''}${actLine}${remoteWords} (used only on the owner's tap)`,
          since: running.length ? iso(Math.min(...running.map((j) => j.since))) : undefined,
          broken: linkBroken,
        });
    }
  }

  // The power of each paired Apple TV (pairing.ts `setPower`, P1): what Core last learnt, since when and from what.
  // The card offers Wake or Put to sleep by it while it is under five minutes old.
  {
    const recs = (d.get<{ id?: string }[]>('appletvs') ?? []).filter((r) => r && typeof r.id === 'string');
    const powers = d.get<Record<string, { state?: string; at?: number; source?: string }>>('appletv.power') ?? {};
    const from: Record<string, string> = { asking: 'an asking', order: 'an order', plex: 'a Plex session', read: "the page's read" };
    if (recs.length) {
      const parts = recs.map((r, n) => {
        const p = powers[r.id!];
        if (!p || typeof p.at !== 'number' || !['awake', 'asleep', 'unknown'].includes(p.state ?? '')) return `box ${n + 1}: not known`;
        return `box ${n + 1}: ${p.state} for ${Math.max(0, Math.round((d.now - p.at) / 60_000))} min (${from[p.source ?? ''] ?? 'not known'})`;
      });
      lines.push({ machine: 'Apple TV power', state: `${parts.join(' · ')}${d.appleTv?.reading ? ' · a power read for the page is going on' : ''}`, broken: [] });
    }
  }

  // Video by AirPlay (tv/airplay/manager.ts, step A): only on the owner's tap. A play's job is saved before the box
  // is reached and removed at its end; one found at a start of Core is said as "not known" there and removed. So a
  // saved job this run is not following is a job that outlived its work; a film address with no play is one nothing
  // is closing; and the record of a box paired with a code and its keys must name the same boxes.
  {
    type Job = { phase?: string; since?: number };
    const jobs = Object.values(d.get<Record<string, Job>>('airplay.job') ?? {}).filter((j) => j && typeof j.since === 'number');
    const recs = d.get<Record<string, { how?: string }>>('airplay.boxes') ?? {};
    const last = Object.values(d.get<Record<string, { at?: number; end?: string; how?: string }>>('airplay.last') ?? {}).filter((l) => l && typeof l.at === 'number').sort((x, y) => y.at! - x.at!)[0];
    const counts = d.get<Record<string, number>>('airplay.counts') ?? {};
    const a = d.airplay;
    const broken: string[] = [];
    // A test of AirPlay (`probing`) is followed as a play is: one saved with nothing running it outlived its work.
    const plays = jobs.filter((j) => j.phase === 'sending' || j.phase === 'playing' || j.phase === 'probing');
    if (a && plays.length > a.running) broken.push(`${plays.length - a.running} saved play(s) that this run of Core is not following: a job outlived its work`);
    if (a && !a.pairing && jobs.some((j) => j.phase === 'pairing')) broken.push('a saved pairing for AirPlay that this run of Core is not making: a job outlived its work');
    if (a?.pairing && d.now > a.pairing.since + a.codeMs + 60_000) broken.push(`a pairing for AirPlay has gone on ${minutes(d.now, a.pairing.since)} minutes, past its limit: nothing is ending it`);
    if (a && a.handles > a.running) broken.push(`${a.handles - a.running} film address(es) open with no play: nothing is closing them`);
    // A title chosen while another played (item 1) starts at the end of that play: one saved for a box with no play
    // going on is one nothing will start.
    const airNext = d.get<Record<string, unknown>>('airplay.next') ?? {};
    const airJobs = d.get<Record<string, unknown>>('airplay.job') ?? {};
    const airWaiting = Object.keys(airNext).length;
    const airStranded = Object.keys(airNext).filter((k) => !airJobs[k]).length;
    if (a && airStranded) broken.push(`${airStranded} title(s) chosen next with no play going on before them: nothing will start them`);
    if (a) {
      const withCode = Object.entries(recs).filter(([, r]) => r?.how === 'pin').map(([k]) => k);
      const noKeys = withCode.filter((k) => !a.keyIds.includes(k)).length;
      const noRecord = a.keyIds.filter((k) => !withCode.includes(k)).length;
      if (noKeys) broken.push(`${noKeys} box(es) on record as paired for AirPlay with a code, without keys in the secrets store (pair again)`);
      if (noRecord) broken.push(`AirPlay keys for ${noRecord} box(es) with no record beside them: they are never used`);
    }
    const failed = Object.entries(counts).filter(([k]) => !['plays', 'ended', 'stopped', 'not_known', 'paused_too_long'].includes(k)).reduce((n, [, v]) => n + (Number(v) || 0), 0);
    const endWord = typeof last?.end === 'string' && /^[a-z_]{1,30}$/.test(last.end) ? last.end.replace(/_/g, ' ') : null;
    const parts = [
      a ? (a.running ? `following ${a.running} play(s)${jobs.some((j) => j.phase === 'probing') ? ' (a test of AirPlay among them)' : ''}${airWaiting ? `, ${airWaiting} stopped for another title chosen` : ''}` : a.pairing ? `pairing a box${a.pairing.code ? ' (waiting for the code on the TV)' : ''}` : 'idle (used only on the owner\'s tap)') : null,
      `paired ${Object.keys(recs).length} (${Object.values(recs).filter((r) => r?.how === 'transient').length} with no code)`,
      counts.plays ? `plays ${counts.plays}: ended ${counts.ended ?? 0}, stopped ${counts.stopped ?? 0}, not known ${counts.not_known ?? 0}, failed ${failed}` : null,
      endWord ? `the last ended: ${endWord}${last?.how ? ` (${last.how === 'hls' ? "Plex's HLS" : 'the file as it is'})` : ''}, ${minutes(d.now, last!.at)} min ago` : null,
    ];
    if (Object.keys(recs).length || jobs.length || last || a?.pairing || a?.running || broken.length)
      lines.push({ machine: 'AirPlay video', state: parts.filter(Boolean).join(' · '), since: plays.length ? iso(Math.min(...plays.map((j) => j.since!))) : undefined, broken });
  }

  // Video by Google Cast (tv/cast/manager.ts, step A): only on the owner's tap. A play's job is saved before the device
  // is reached and removed at its end; one found at a start of Core is said as "not known" there and removed. So a saved
  // job this run is not following outlived its work, and a film address with no play is one nothing is closing.
  {
    type Job = { phase?: string; since?: number };
    const jobs = Object.values(d.get<Record<string, Job>>('cast.job') ?? {}).filter((j) => j && typeof j.since === 'number');
    const last = Object.values(d.get<Record<string, { at?: number; end?: string; how?: string }>>('cast.last') ?? {}).filter((l) => l && typeof l.at === 'number').sort((x, y) => y.at! - x.at!)[0];
    const counts = d.get<Record<string, number>>('cast.counts') ?? {};
    const c = d.cast;
    const broken: string[] = [];
    if (c && jobs.length > c.running) broken.push(`${jobs.length - c.running} saved play(s) that this run of Core is not following: a job outlived its work`);
    if (c && c.handles > c.running) broken.push(`${c.handles - c.running} film address(es) open with no play: nothing is closing them`);
    // A title chosen while another played (item 1) starts at the end of that play: one saved for a device with no play
    // going on is one nothing will start.
    const castNext = d.get<Record<string, unknown>>('cast.next') ?? {};
    const castJobs = d.get<Record<string, unknown>>('cast.job') ?? {};
    const castWaiting = Object.keys(castNext).length;
    const castStranded = Object.keys(castNext).filter((k) => !castJobs[k]).length;
    if (c && castStranded) broken.push(`${castStranded} title(s) chosen next with no play going on before them: nothing will start them`);
    const failed = Object.entries(counts).filter(([k]) => !['plays', 'ended', 'stopped', 'not_known', 'paused_too_long'].includes(k)).reduce((n, [, v]) => n + (Number(v) || 0), 0);
    const endWord = typeof last?.end === 'string' && /^[a-z_]{1,30}$/.test(last.end) ? last.end.replace(/_/g, ' ') : null;
    const parts = [
      c ? (c.running ? `following ${c.running} play(s)${castWaiting ? `, ${castWaiting} stopped for another title chosen` : ''}` : "idle (used only on the owner's tap)") : null,
      counts.plays ? `plays ${counts.plays}: ended ${counts.ended ?? 0}, stopped ${counts.stopped ?? 0}, not known ${counts.not_known ?? 0}, failed ${failed}` : null,
      endWord ? `the last ended: ${endWord}${last?.how ? ` (${last.how === 'hls' ? "Plex's HLS" : 'the file as it is'})` : ''}, ${minutes(d.now, last!.at)} min ago` : null,
    ];
    if (jobs.length || last || c?.running || broken.length) lines.push({ machine: 'Google Cast video', state: parts.filter(Boolean).join(' · '), since: jobs.length ? iso(Math.min(...jobs.map((j) => j.since!))) : undefined, broken });
  }

  // The remotes of Settings (tv/googletv/remote.ts, tv/lgremote.ts): only on the owner's taps. A pairing try is saved as
  // "in progress" before the TV is reached and ended at a start of Core, so one saved so that this run is not holding
  // is a duty nothing is finishing; the same for a remote saved as open.
  {
    const g = d.googleTv;
    const recs = (d.get<{ id?: string }[]>('googletvs') ?? []).filter((r) => r && typeof r.id === 'string');
    const last = d.get<{ end?: string; endedAt?: number; phase?: string }>('googletv.lastTry');
    const savedOpen = Object.values(d.get<Record<string, { closedAt?: number | null }>>('googletv.remote') ?? {}).filter((r) => r && r.closedAt == null).length;
    const broken: string[] = [];
    if (g && last?.end === 'in progress' && !g.pairing) broken.push('a pairing saved as going on that this run of Core is not holding: nothing is finishing it');
    if (g && savedOpen > g.remotes) broken.push(`${savedOpen - g.remotes} remote(s) saved as open that this run of Core is not holding: nothing is closing them`);
    const endWord = typeof last?.end === 'string' && /^[a-z_ ]{1,30}$/.test(last.end) ? last.end.replace(/_/g, ' ') : null;
    const parts = [
      `paired ${recs.length}`,
      g?.pairing ? `pairing: ${g.pairing.phase}, until ${iso(g.pairing.until)}` : null,
      g?.remotes ? `the remote is open on ${g.remotes}` : null,
      !g?.pairing && endWord && last?.endedAt ? `the last pairing ended: ${endWord}, ${minutes(d.now, last.endedAt)} min ago` : null,
    ];
    if (recs.length || g?.pairing || g?.remotes || last || broken.length) lines.push({ machine: 'Google TV remote', state: `${parts.filter(Boolean).join(' · ')} (used only on the owner's tap)`, since: g?.pairing ? iso(g.pairing.since) : undefined, broken });
  }
  {
    const l = d.lgRemote;
    const saved = Object.values(d.get<Record<string, { closedAt?: number | null }>>('lgremote') ?? {}).filter((r) => r && typeof r === 'object');
    const savedOpen = saved.filter((r) => r.closedAt == null).length;
    const broken: string[] = [];
    if (l && savedOpen > l.open) broken.push(`${savedOpen - l.open} remote(s) saved as open that this run of Core is not holding: nothing is closing them`);
    if (saved.length || l?.open || broken.length) lines.push({ machine: 'LG remote', state: l?.open ? `open on ${l.open} TV(s)` : "idle (used only on the owner's tap)", broken });
  }

  // Sound on the phone (tv/phonesound.ts): only on the owner's tap. The record is saved before the TV is muted and ends
  // with the play, with the phone's last look a minute old, or on the owner's "off"; the TV's sound is put back only when
  // Core muted it. A record the phone stopped asking about long ago is one nothing is ending; a TV left muted is said.
  {
    type Rec = { via?: string; phase?: string; since?: number; mute?: { before?: boolean | null; asked?: boolean; ok?: boolean }; end?: string; unmuteFailedSince?: number; trouble?: string; cured?: boolean };
    const r = d.get<Rec>('phoneSound.play');
    const last = d.get<{ at?: number; end?: string; via?: string; minutes?: number; tv?: string; seeks?: number; driftingSec?: number }>('phoneSound.last');
    const counts = d.get<Record<string, number>>('phoneSound.counts') ?? {};
    const live = d.phoneSound;
    const WAY: Record<string, string> = { cast: 'Google Cast', airplay: 'AirPlay', lg: 'Plex for LG' };
    const w = (x: unknown) => (typeof x === 'string' && /^[a-z_]{1,30}$/.test(x) ? x.replace(/_/g, ' ') : 'not known');
    const broken: string[] = [];
    const parts: string[] = [];
    if (r && typeof r.since === 'number') {
      const m = r.mute ?? {};
      const tv = m.asked ? (m.ok ? 'the TV muted by Core' : 'the TV asked to mute, no answer yet') : m.before === true ? 'the TV was muted already (not touched)' : m.before === false ? 'the TV not muted' : "the TV's mute not known (not touched)";
      parts.push(`on, by ${WAY[r.via ?? ''] ?? 'a way not known'}`, w(r.phase), tv);
      if (r.phase === 'stopping') parts.push(`ending (${w(r.end)})`);
      if (live?.lookAgoMs != null) parts.push(`the phone asked ${Math.round(live.lookAgoMs / 1000)} s ago`);
      if (live?.gapMs != null) parts.push(`the sound ${Math.abs(live.gapMs)} ms ${live.gapMs >= 0 ? 'ahead of' : 'behind'} the picture`);
      if (typeof live?.phonePlayer === 'string' && /^[a-z0-9_:]{1,50}$/.test(live.phonePlayer)) parts.push(`the phone's player: ${live.phonePlayer.replace(':', ' ').replace(/_/g, ' ')}`);
      if (r.trouble === 'plex_refused') parts.push(r.cured ? 'Plex refused to make the sound; the next try worked' : 'Plex refused to make the sound');
      if (!live) broken.push('a record of sound on the phone that this run of Core is not following: nothing ends it or puts the TV\'s sound back');
      else if (r.phase !== 'stopping' && (live.lookAgoMs ?? 0) > 3 * 60_000) broken.push(`the phone has not asked for ${Math.round((live.lookAgoMs ?? 0) / 60_000)} min and the record is still on: nothing is ending it`);
      if (r.phase === 'stopping' && minutes(d.now, r.since) >= 15) broken.push(`ending for ${minutes(d.now, r.since)} min: the TV's sound is not back`);
    } else parts.push("off (used only on the owner's tap)");
    if (last && typeof last.at === 'number') {
      const tvWord = last.tv === 'put_back' ? "the TV's sound put back" : last.tv === 'left_muted' ? "the TV's sound could not be put back" : 'the TV not touched';
      parts.push(`the last ended: ${w(last.end)}, ${minutes(d.now, last.at)} min ago, after ${last.minutes ?? 0} min, ${tvWord}${typeof last.seeks === 'number' ? `, ${last.seeks} jump(s)` : ''}${last.driftingSec ? `, out of step ${last.driftingSec} s` : ''}`);
      if (last.tv === 'left_muted' && d.now - last.at < 24 * 3_600_000) broken.push('the TV was muted by Core and its sound could not be put back: unmute it on the TV');
    }
    if (counts.starts) parts.push(`turned on ${counts.starts} time(s)${counts.drifts ? `, out of step ${counts.drifts} time(s)` : ''}`);
    if (r || last || counts.starts) lines.push({ machine: 'Sound on the phone', state: parts.join(' · '), since: r?.since ? iso(r.since) : undefined, broken });
  }

  // The self-test of the ways to watch (tv/selftest.ts): only on the owner's tap. A saved run this Core is not following
  // (playing its ways, or putting back what it changed; nor about to look at it, in Core's first moments) is a job that
  // outlived its work.
  {
    const job = d.get<{ since?: number; at?: number; targets?: unknown[]; phase?: string; backSince?: number }>('selftest.job');
    const last = d.get<SelfTestLast>('selftest.last');
    const t = d.selftest;
    const broken: string[] = [];
    const saved = !!job && typeof job.since === 'number';
    const back = saved && job!.phase === 'putting_back';
    if (t && saved && !t.starting && !(back ? t.puttingBack || t.running : t.running)) broken.push('a saved run that this run of Core is not following: a job outlived its work');
    if (t && !saved && t.running) broken.push("a run going on with nothing saved: a restart would leave the film's place and the TVs as the test left them");
    const lastOk = last && typeof last.at === 'number' && Array.isArray(last.results);
    const left = lastOk ? [...new Set((last!.leftOver ?? []).map((x) => x?.item).filter((x): x is NonNullable<typeof x> => typeof x === 'string' && /^[a-z]+$/.test(x)))] : [];
    const woke = lastOk ? (last!.woke ?? []).filter((w) => !w.done).length : 0;
    const parts = [
      back
        ? `putting back what the test left (Plex's place of the test film, the sound, a TV's input), for 3 minutes at most, since ${minutes(d.now, job!.backSince ?? job!.since!)} min`
        : saved
          ? `running: way ${Math.min((job!.at ?? 0) + 1, job!.targets?.length ?? 0)} of ${job!.targets?.length ?? 0}`
          : "idle (only on the owner's tap)",
      lastOk ? `the last run: ${String(last!.end).replace(/[^a-z_]/g, '').replace(/_/g, ' ')}, ${last!.results.filter(wayWorked).length} of ${last!.results.length} way(s) work, ${minutes(d.now, last!.at)} min ago${left.length ? `; not put back, said on the card to do by hand: ${left.join(', ')}` : ''}${woke ? `; ${woke} TV(s) the test turned on, offered to turn off` : ''}` : null,
    ];
    if (saved || lastOk || broken.length) lines.push({ machine: 'Self-test of the ways to watch', state: parts.filter(Boolean).join(' · '), since: saved ? iso(job!.since!) : undefined, broken });
  }

  // The list of devices at home (tv/devices.ts): searched only while Settings shows it; memory only, a day at most.
  {
    const dv = d.devices;
    if (dv && dv.searchedAt !== null) {
      const mins = Math.max(0, Math.round((d.now - dv.searchedAt) / 60_000));
      lines.push({
        machine: 'Devices at home',
        state: `${dv.searching ? 'searching now · ' : ''}the last search ${mins} min ago${dv.failed ? ' (it could not be made, or told nothing in its time)' : ''}: ${dv.seen} seen, ${dv.notSeen} not seen now (searched only while the list is shown)`,
        broken: [],
      });
    }
  }

  // AV1 downloads (engines/av1grabs.ts): a count only, nothing acts on it. It reads the engines' history every five
  // minutes while they are ready: no whole read in an hour then means the count is not running.
  {
    const g = av1GrabSummary(d, d.now);
    const broken: string[] = [];
    const up = d.uptimeS === undefined || d.uptimeS > 20 * 60;
    // Counted from the later of the last whole read and the last round that found the engines not ready: right after
    // a hold of hours nothing is owed before the count's next round.
    const ran = Math.max(g.readAt ?? 0, g.notReadyAt ?? 0);
    if (g.readAt && up && d.engines.phase === 'ready' && !d.holds.length && minutes(d.now, ran) > HOUR)
      broken.push(`the engines are ready and their history was last read ${minutes(d.now, g.readAt)} minutes ago (it is read every 5)`);
    if (g.readAt)
      lines.push({
        machine: 'AV1 downloads',
        state: `counted only: ${g.all} in 30 days`,
        detail: `taken by itself: ${g.auto} (from ${sitesLabel()} ${g.private}; public films ${g.publicFilms}, of them under 10 % when first seen ${g.publicFilmsEarly}; public shows ${g.publicShows}); picked by hand: ${g.byHand}; last read ${iso(g.readAt)}`,
        broken,
      });
  }

  // Disk health, the log watch and the two certain signs (system/disklog.ts): read whole until when, held by a viewing,
  // or not read whole since when, and what should never be true of it.
  lines.push(diskLogLine(d.diskLog, d.now));

  // Disk placement, measuring first (docs 6.22): the saved waits for no viewing, one line each (none: no line).
  lines.push(...noViewingLines(d.get, d.now));
  // Downloads per disk (docs 6.25): what the start gate held lately; a torrent saved on no library disk is marked.
  {
    const gate = startGateLine(d.get, d.now);
    if (gate) lines.push(gate);
  }
  // The disk placement stage and its steps (docs 6.25). No line while no stage was ever turned on.
  lines.push(...placementStageLines(d.get, d.placement ?? {}, d.now));
  // Stage (b): each disk's room and what was stopped for low space (system/lowspace.ts). No line before its first look.
  {
    const disks = d.placement?.libraryDisks ?? [];
    const l = spacePerDiskLine(d.get, (disk) => diskLabel(disk, { extra: disks.map((x) => ({ slug: x.slug, root: x.root })) }));
    if (l) lines.push(l);
  }
  // Stage (b): the titles homed per disk and the gate toward stage (c) (docs 6.25). No line before stage (b) is on.
  {
    const g = stageBGateLine(d.get, d.placement?.libraryDisks ?? [], d.playStarts, d.stageImports ? { rows: d.stageImports } : d.imports, d.now);
    if (g) lines.push(g);
  }
  // The keep-awake read of each hard disk that holds a title (system/keepawake.ts); no line while none was read.
  {
    const disks = d.placement?.libraryDisks ?? [];
    const a = awakeLine(d.get<AwakeRecord>(AWAKE_KEY), (slug) => diskLabel(slug, { extra: disks.map((x) => ({ slug: x.slug, root: x.root })) }), d.now);
    if (a) lines.push(a);
  }
  // Play starts per disk and Main's baseline (system/playstarts.ts). Not running (tests, no Core): no line.
  {
    const g = viewingGuardLine(d.playStarts, d.now, d.plexConnected);
    if (g) lines.push(g);
  }
  // Imports read as linked or copied (notify/importlinks.ts). Not running: no line.
  {
    const i = importsLine(d.imports);
    if (i) lines.push(i);
  }
  // Plex files not on the disk, as the last look found them (plex/missingparts.ts): only when there are some; `!!` for
  // items with no copy on a connected disk (Plex's "Playback Error"), from a look of the last day.
  {
    const disks = d.placement?.libraryDisks ?? [];
    const m = missingPartsLine(d.get<MissingRecord>(MISSING_PARTS_KEY), { extra: disks.map((x) => ({ slug: x.slug, root: x.root })) }, d.now);
    if (m) lines.push(m);
  }
  // Seasons whose files may be shifted, as the last report counted them (engines/shiftedseasons.ts): a count, never `!!`.
  {
    const s = shiftedLine(d.get<ShiftedKept>(SHIFTED_KEY));
    if (s) lines.push(s);
  }
  // Shows whose Plex numbering differs, as the last report counted them (engines/numbering.ts): a count, never `!!`.
  {
    const n = numberingLine(d.get<NumberingKept>(NUMBERING_KEY));
    if (n) lines.push(n);
  }
  // What "Check every episode" found, show by show (engines/episodecheck.ts): a count, never `!!`.
  {
    const c = checkLine(d.get, d.now);
    if (c) lines.push(c);
  }

  // Undo of a play (tv/undo.ts): its saved records of the last half hour. No line when there is none.
  {
    type U = { phase?: string; at?: number; until?: number };
    const all = Object.values(d.get<Record<string, U>>('tv.undo') ?? {});
    const undoing = all.filter((r) => r.phase === 'undoing');
    const offered = all.filter((r) => r.phase === 'open' && typeof r.until === 'number' && d.now <= r.until);
    const plays = (n: number) => `${n} play${n === 1 ? '' : 's'}`;
    if (all.length) {
      const broken: string[] = [];
      // Each way's stop is given 200 s at most, and the put-back of Plex's place 30 s: past 5 minutes it is stuck.
      if (undoing.some((r) => typeof r.at === 'number' && d.now - r.at > 5 * 60_000)) broken.push('an Undo has been running for over 5 minutes');
      const ended = all.filter((r) => r.phase === 'done').length;
      lines.push({ machine: 'Undo of a play', state: undoing.length ? `undoing ${plays(undoing.length)}` : offered.length ? `Undo offered for ${plays(offered.length)}` : 'quiet', detail: `${all.length} kept (half an hour), ${ended} undone`, broken });
    }
  }

  // Alerts
  {
    const alerted = d.get<string[]>('health.alerted') ?? [];
    const since = d.get<Record<string, number>>('health.badSince') ?? {};
    const first = Object.values(since).sort((a, b) => a - b)[0];
    // The record is the last round's (every 5 minutes): "watching" a few minutes after the thing was fine again is that
    // round's, not a stuck alert (Nov 26). Said with the time of the round.
    const roundAt = d.get<number>('health.roundAt');
    const hm = (t: number) => new Date(t).toISOString().slice(11, 16);
    // A library disk away (system/diskaway.ts): its own record, its own minute. Never the disk's name here.
    const away = d.get<{ since: number; disks: string[]; toldAt?: number }>('alerts.diskAway');
    const detail = [
      roundAt ? `last round ${hm(roundAt)} UTC (every 5 minutes)` : '',
      away ? `a library disk away since ${hm(away.since)} UTC, ${away.toldAt ? `told at ${hm(away.toldAt)} UTC` : 'not told yet (told after 3 minutes)'}` : '',
    ].filter(Boolean);
    const broken: string[] = [];
    // The alert runs every minute: an outage this long that is still untold means it does not run.
    if (away && !away.toldAt && minutes(d.now, away.since) >= 10) broken.push(`a library disk has been away for ${minutes(d.now, away.since)} minutes and its message was not sent (it goes after 3)`);
    lines.push({ machine: 'Alerts', state: alerted.length ? `told about: ${alerted.join(', ')}` : Object.keys(since).length ? `watching: ${Object.keys(since).join(', ')}` : 'quiet', since: iso(first), ...(detail.length ? { detail: detail.join('; ') } : {}), broken });
  }

  return lines;
}

/** Docker lists the download program's container, and not as running or coming up. An empty list says nothing. */
export const downloadsStopped = (containers?: { service: string; state: string }[]) =>
  (containers ?? []).some((c) => c.service === 'qbittorrent' && (c.state === 'exited' || c.state === 'created'));

/** The lines for the app as it is now (the one place that knows where each input comes from). */
export async function readStateNow(d: {
  state: { get: <T>(key: string) => T | null };
  stack: { holds: () => string[]; status: () => Promise<{ phase: string; error?: string | null; diskUnknownSince?: number | null; diskUnknownCopy?: boolean; diskUnnoted?: boolean; diskLookChurn?: { name: string; times: number }[]; containers?: { service: string; state: string }[]; retryAt?: number | null }> };
  updater: { status: () => Omit<UpdaterNow, 'waitingSince'>; waitingSince?: () => number | null };
  organizer: { status: () => { phase: string } };
  /** The disk erase: whether this run works on its record, and the Mac's own start time (see `DiskErase`). */
  erase?: { running: () => boolean; bootNow: () => Promise<number | null> };
  settings?: SettingsStore;
  /** Only whether a VPN key is stored, whether its preshared key was stored with it, and whether a Plex token is stored, are read. */
  secrets?: { get: () => { wireguardPrivateKey?: string; wireguardPresharedKey?: string; plexToken?: string } };
  /** Which engines the page-loading routes count as not answering, and since when (their own memory; only said here). */
  silent?: () => { engine: string; since: number }[];
  /** The kept answers' counts of the last hour (engines/kept.ts; only said here). */
  kept?: () => { route: string; stale: number; failed: number }[];
  /** The kept answers on disk (engines/keptdisk.ts; only said here). */
  keptDisk?: () => string | null;
  /** "The engines' host does not answer" (system/hostsilent.ts); not given: the one Core runs. */
  host?: { said: () => HostSaid };
  /** Apple TV pairing's memory (see `StateNowInput.appleTv`); not given: the one Core runs. */
  appleTv?: () => StateNowInput['appleTv'];
  /** After a disk rename that ended: how many stored values still begin with the other name's mount (renamepaths.ts). */
  storedUnderOther?: () => number | null;
}): Promise<StateLine[]> {
  // Docker's answer gets five seconds (on Nov 15 it took none for minutes, and State now failed after 45 s in the
  // very report that was to say what was wrong): without it the engines' line says "not known".
  const asked = d.stack.status();
  asked.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const engines = await Promise.race([asked, new Promise<null>((r) => (timer = setTimeout(() => r(null), 5_000)))]).finally(() => clearTimeout(timer)) ?? { phase: 'not known (no answer in 5 s)' } as Awaited<typeof asked>;
  const u = d.updater.status();
  // The old disk of a finished move goes by "<name> old" (or its short form); a look at the mount, no program started.
  const mig = d.state.get<{ phase?: string; sourceName?: string }>('migrate');
  let oldDiskMounted: string | null = null;
  if (mig?.phase === 'done' && mig.sourceName) {
    const { oldDiskNames } = await import('./migrate.ts');
    const { volumeMounted } = await import('./disks.ts');
    oldDiskMounted = oldDiskNames(mig.sourceName).map((n) => `/Volumes/${n}`).find((m) => volumeMounted(m)) ?? null;
  }
  return stateNow({
    now: Date.now(),
    get: (k) => d.state.get(k),
    holds: d.stack.holds(),
    engines: { phase: engines.phase, error: engines.error, diskUnknownSince: engines.diskUnknownSince, diskUnknownCopy: engines.diskUnknownCopy, diskUnnoted: engines.diskUnnoted, diskLookChurn: engines.diskLookChurn, downloadsStopped: downloadsStopped(engines.containers), retryAt: engines.retryAt },
    updater: {
      state: u.state,
      error: u.error,
      latest: u.latest,
      available: u.available,
      channel: u.channel,
      // Which packages this Mac takes, and where its last check read (updater.ts): said in the line, not only in the
      // report's Updates section (0.9.421 printed them only there).
      packages: u.packages,
      readFrom: u.readFrom,
      rolledBack: u.rolledBack,
      waitingFor: u.waitingFor,
      waitingSince: d.updater.waitingSince?.() ?? null,
    },
    organize: { phase: d.organizer.status().phase },
    coreStartedAt: Date.now() - process.uptime() * 1000,
    // The Mac's start time is asked only while a note stands (its one use here).
    erase: d.erase
      ? {
          running: d.erase.running(),
          boot: (d.state.get<unknown[]>('disks.erasePending') ?? []).length ? await d.erase.bootNow().catch(() => null) : null,
          libraryIds: (d.stack as { rememberedDisks?: () => { uuid: string }[] }).rememberedDisks?.().map((x) => x.uuid) ?? [],
        }
      : undefined,
    oldDiskMounted,
    newItemsDisk: d.settings ? { mode: d.settings.get().newItemsDisk ?? 'main', slugs: (d.settings.get().libraryDisks ?? []).map((x) => x.slug) } : undefined,
    placement: d.settings ? { diskDownloads: d.settings.get().diskDownloads, libraryDisks: d.settings.get().libraryDisks } : undefined,
    rename: d.settings
      ? {
          settingsRoot: (which) => (which === 'main' ? d.settings!.get().libraryRoot : d.settings!.get().libraryDisks?.find((x) => x.slug === which)?.root) ?? null,
          mounted: (p) => volumeMountedNow(p),
          storedUnderOther: d.storedUnderOther?.() ?? null,
        }
      : undefined,
    diskCounters: diskCounters.instance?.now(),
    viewingEnabled: d.settings ? viewingSettings(d.settings).enabled : undefined,
    stuckLimitOn: d.settings ? d.settings.get().stuckLimit !== false : undefined,
    soundEnabled: d.settings ? soundSettings(d.settings).english : undefined,
    plexConnected: d.secrets ? !!d.secrets.get().plexToken : undefined,
    uptimeS: process.uptime(),
    silent: d.silent?.(),
    // The engine's record of rests, read from its file on the Mac (asks no engine), on the clock Core gave its container.
    subtitleSites: ((zone) => (zone ? restsFromRecord(readRestsFile(), zone, Date.now()) : null))(readEngineZone()),
    wizdomName: d.state.get<WizdomRecord>(WIZDOM_KEY),
    kept: d.kept?.(),
    keptDisk: d.keptDisk?.(),
    menuBar: MenuBar.instance?.said(),
    // Read here, after the wait for docker above: from memory, asks nobody.
    hostSilent: ((s) => (s?.state === 'silent' ? s.since : null))((d.host ?? hostSilence.instance)?.said()),
    appleTv: (d.appleTv ?? (() => appleTvPairing.instance?.summary()))(),
    devices: deviceList.instance?.summary(),
    airplay: ((v) => (v ? { running: v.summary().running, pairing: v.summary().pairing, keyIds: v.keyIds(), handles: v.summary().handles, codeMs: v.limits.codeMs } : undefined))(airplayVideo.instance),
    cast: ((v) => (v ? { running: v.summary().running, handles: v.summary().handles } : undefined))(castVideo.instance),
    googleTv: googleTvRemote.instance?.summary(),
    lgRemote: ((v) => (v ? { open: v.openCount() } : undefined))(lgRemote.instance),
    phoneSound: ((v) => (v ? ((x) => ({ lookAgoMs: x.lookAgoMs, gapMs: x.gapMs, phonePlayer: x.phonePlayer }))(v.summary()) : undefined))(phoneSound.instance),
    selftest: selfTest.instance?.summary(),
    diskLog: diskLog.instance?.now(),
    playStarts: playStarts.instance?.summary(),
    imports: importLinks.instance?.summary(),
    stageImports: ((sb) => (sb?.phase === 'done' && importLinks.instance ? importLinks.instance.rowsSince(sb.since) : undefined))(d.state.get<{ phase: string; since: number }>('placement.stageB')),
    vpn:
      d.settings && d.secrets
        ? {
            provider: d.settings.get().vpn.provider,
            otherProvider: d.settings.get().vpn.otherProvider,
            hasKey: !!d.secrets.get().wireguardPrivateKey,
            keyFor: whoseKey({ state: d.state, secrets: d.secrets }),
            presharedStray: presharedKeyStray({ state: d.state, secrets: d.secrets }),
          }
        : undefined,
  });
}

/** The lines as text, for the top of a diagnostics report. */
export function formatStateNow(lines: StateLine[]): string {
  const out: string[] = [];
  for (const l of lines) {
    out.push(`${l.machine.padEnd(16)} ${l.state}${l.since ? `  (since ${l.since})` : ''}${l.detail ? `  — ${l.detail}` : ''}`);
    for (const b of l.broken ?? []) out.push(`${''.padEnd(16)} !! ${b}`);
  }
  const n = lines.reduce((a, l) => a + (l.broken?.length ?? 0), 0);
  out.push('', n ? `${n} thing(s) that should never be true (marked "!!").` : 'Nothing that should never be true.');
  return out.join('\n');
}

/**
 * What to write to the log when the things that should never be true changed since the last look (null:
 * nothing changed). A report is read hours later: the log then says WHEN each of them began and ended.
 * `before` is the `now` of the last look. Numbers are left out when comparing ("stopping for 45 minutes"
 * is the same thing five minutes later).
 */
export function brokenChange(before: string[], lines: StateLine[]): { now: string[]; log: string | null } {
  const all = lines.flatMap((l) => (l.broken ?? []).map((b) => `${l.machine}: ${b}`));
  const key = (b: string) => b.replace(/\d+/g, '#');
  const now = all.map(key);
  const began = all.filter((b) => !before.includes(key(b)));
  const ended = before.filter((k) => !now.includes(k));
  const log = [...began.map((b) => `State check: !! ${b}`), ...ended.map((k) => `State check: no longer true: ${k}`)].join('\n');
  return { now, log: log || null };
}
