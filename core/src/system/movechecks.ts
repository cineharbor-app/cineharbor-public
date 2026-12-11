/**
 * "After the move" — the new Mac's side (docs/STATE-MACHINES.md 11.21). Core started on another Mac than the one
 * the move manifest names (system/movemac.ts, `arrive`): every minute, once the engines can be asked, each check
 * compares what this Mac has with what the old one wrote down, and says passed, not yet, or failed with what to
 * do. Home and Settings show the checks until all pass (or the owner hides them once the two that matter passed).
 *
 * The downloads' pause made by the preparation is resumed here, and only that pause, once the disks and the
 * torrents passed: no download starts on a disk that is not the library's, and nothing is fetched again that
 * qBittorrent lost. Rule 6 throughout: a list that could not be read, or an empty one, decides nothing.
 */
import { AFTER_KEY, MANIFEST_KEY, MOVE_PAUSE_MS, siteList, type MoveManifest } from './movemac.ts';
import { names } from '../sites/index.ts';

export type CheckId = 'disks' | 'engines' | 'torrents' | 'titles' | 'plex' | 'tvs' | 'remote' | 'updates' | 'address' | 'firewall';
export const CHECK_IDS: CheckId[] = ['disks', 'engines', 'torrents', 'titles', 'plex', 'tvs', 'remote', 'updates', 'address', 'firewall'];
/** The checks that must pass before the checks can be hidden, and that State now marks when they hang. */
export const ESSENTIAL: CheckId[] = ['disks', 'engines', 'torrents', 'titles', 'plex'];
/** Essential checks not passed this long after the arrival: State now marks it. */
export const STUCK_MS = MOVE_PAUSE_MS;
/** Once the essential checks passed (or the pause was resumed), a round an hour is enough. */
export const SLOW_EVERY_MS = 60 * 60_000;
/** The checks end this long after the move, with what is still open listed (State now, the report). */
export const END_AFTER_MS = 3 * 86_400_000;

/** The pause can go: every library disk is here and no private site's torrent is missing (fewer ordinary torrents is a finding only). */
export const pauseMayGo = (a: { checks: Partial<Record<CheckId, Check>> }) =>
  a.checks.disks?.status === 'passed' && (a.checks.torrents?.status === 'passed' || a.checks.torrents?.code === 'fewer');
/** The owner may hide the checks: the pause is resumed or may go, or an hour after the move. */
export const mayHide = (a: AfterState, now: number) => !!a.pauseResumed || pauseMayGo(a) || now - a.arrivedAt > STUCK_MS;

export type CheckStatus = 'passed' | 'not_yet' | 'failed';
export interface Check {
  status: CheckStatus;
  /** What the card says (a key of the words), with its figures and names (disk or TV names, never a title). */
  code: string;
  n?: Record<string, number | string>;
  names?: string[];
  /** Names of torrents missing (for the private report only, never on Home). */
  missing?: string[];
  at: number;
}

export interface AfterState {
  phase: 'checking' | 'done' | 'hidden';
  arrivedAt: number;
  manifestAt: number;
  checks: Partial<Record<CheckId, Check>>;
  lastRound?: number;
  /** When the preparation's pause was resumed here (or found not to be its own any more). */
  pauseResumed?: number;
  /** Plex was started here because the old Mac quit it for the move (saved before it is started). */
  plexStarted?: boolean;
  doneAt?: number;
  /** The checks that had not passed when they ended by their three days. */
  openAtEnd?: CheckId[];
  /** The TVs (by name) that answered in some round since the move: checked, whatever they answer later. */
  tvsSeen?: string[];
  /** The last look at the TVs not checked yet (a look every few minutes between the hourly rounds). */
  tvLookAt?: number;
}

/** While a TV is not checked yet, how often it is looked at (only a short connect to each). */
export const TV_LOOK_EVERY_MS = 5 * 60_000;

type Row = { hash: string; name: string; state?: string; category?: string };

/** The Mac's side, replaced in tests. Every reader answers null when it could not find out. */
export interface CheckDeps {
  state: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void };
  engines: () => Promise<{ phase: string; error?: string | null } | null>;
  /** Whether the path is on a mounted disk (`volumeMounted`). */
  mounted: (p: string) => boolean;
  /** The volume id of the disk mounted at this mount point. */
  idAt: (mount: string) => Promise<string | null>;
  /** The mount point of a mounted volume with this id (null: none, or not known). */
  findVolume: (id: string) => Promise<string | null>;
  torrents: () => Promise<Row[] | null>;
  titles: () => Promise<{ sonarr: number | null; radarr: number | null }>;
  /** Plex's identity and counts; null when it does not answer. `connected`: a Plex account is linked here at all. */
  plex: () => Promise<{ id: string; sections: { title: string; count: number }[] } | null>;
  plexConnected: () => boolean;
  plexRunning: () => Promise<boolean>;
  startPlex: () => Promise<unknown>;
  /** A TV or box answers at its address (a short connect). */
  answers: (ip: string, port: number) => Promise<boolean>;
  /** The outside address's link: off (not set up), running, stopped, or null (docker did not say). */
  tunnel: () => Promise<'off' | 'running' | 'stopped' | null>;
  /** The update channel, and whether the update site answered a check. */
  updates: () => Promise<{ channel: string; answered: boolean }>;
  lan: () => Promise<string | null>;
  firewall: () => Promise<{ known: boolean; on: boolean | null; blockAll: boolean | null; core: string | null }>;
  /** Resumes the downloads (the preparation's pause). */
  resume: () => Promise<unknown>;
  log: (m: string) => void;
  now?: () => number;
}

const mountOf = (root: string) => /^\/Volumes\/[^/]+/.exec(root)?.[0] ?? root;
const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toUpperCase() === b.toUpperCase();

export class MoveChecks {
  private running: Promise<void> | null = null;
  constructor(private d: CheckDeps) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }
  get(): AfterState | null {
    return this.d.state.get<AfterState>(AFTER_KEY);
  }
  manifest(): MoveManifest | null {
    return this.d.state.get<MoveManifest>(MANIFEST_KEY);
  }

  /** One round (single flight: a tap and the timer share it). `force`: the owner's "Check again" (also in the slow hours). */
  round(force = false): Promise<void> {
    this.running ??= this.doRound(force).finally(() => (this.running = null));
    return this.running;
  }

  /** The owner hides the checks: only once the disks and the torrents passed. */
  hide(): void {
    const a = this.get();
    if (!a) throw new Error('no_move');
    if (a.phase !== 'checking') return;
    if (!mayHide(a, this.now())) throw new Error('essential_not_passed');
    this.d.state.set(AFTER_KEY, { ...a, phase: 'hidden', doneAt: this.now() });
    this.d.log('After the move: the owner hid the checks');
  }

  private async doRound(force: boolean): Promise<void> {
    const a = this.get();
    const m = this.manifest();
    if (!a || a.phase !== 'checking' || !m || a.manifestAt !== m.at) return;
    const t = this.now();
    // Nothing waits for ever: three days after the move the checks end, with what is still open written down.
    if (t - a.arrivedAt > END_AFTER_MS) {
      const open = CHECK_IDS.filter((id) => a.checks[id]?.status !== 'passed');
      this.d.state.set(AFTER_KEY, { ...a, phase: 'done', doneAt: t, ...(open.length ? { openAtEnd: open } : {}) });
      this.d.log(`After the move: the checks end three days after the move${open.length ? `, still open: ${open.join(', ')}` : ''}`);
      return;
    }
    const essentialDone = ESSENTIAL.every((id) => a.checks[id]?.status === 'passed');
    if (!force && (essentialDone || a.pauseResumed) && a.lastRound !== undefined && t - a.lastRound < SLOW_EVERY_MS) {
      // A Plex that stopped after its check passed (quit, or not back after a restart of the Mac) is seen at the next
      // minute, not an hour later: the card said "passed" on 30 November while Plex was not running. Only a look at
      // the process (no request). While Plex is down or starting, a round a minute, till it answers again.
      const pc = a.checks.plex;
      const plexDown = !!pc && ['not_running', 'starting', 'not_answering'].includes(pc.code);
      const plexGone = pc?.status === 'passed' && this.d.plexConnected() && (await this.d.plexRunning().catch(() => true)) === false;
      if (!plexDown && !plexGone) {
        // The TVs are only on while somebody watches: look at the ones not checked yet every few minutes, alone,
        // so a TV used between the hourly rounds is seen (30 November 2026).
        if (a.checks.tvs?.status !== 'passed' && t - (a.tvLookAt ?? a.lastRound) >= TV_LOOK_EVERY_MS) await this.tvLook(a, m, t);
        return;
      }
    }
    const engines = await this.d.engines().catch(() => null);
    const ready = engines?.phase === 'ready';
    const checks: Partial<Record<CheckId, Check>> = {};
    const put = (id: CheckId, c: Omit<Check, 'at'>) => (checks[id] = { ...c, at: t });
    const safe = async (id: CheckId, fn: () => Promise<Omit<Check, 'at'>>) => {
      try {
        put(id, await fn());
      } catch (err) {
        put(id, { status: 'not_yet', code: 'not_known', n: { error: String(err instanceof Error ? err.message : err).slice(0, 120) } });
      }
    };
    await safe('disks', () => this.disks(m));
    put('engines', !engines ? { status: 'not_yet', code: 'not_known' } : ready ? { status: 'passed', code: 'ready' } : engines.phase === 'error' ? { status: 'failed', code: 'error', n: { error: String(engines.error ?? '').slice(0, 160) } } : { status: 'not_yet', code: 'starting' });
    // What the torrent check proves is that the move brought every torrent: once it passed, it stays passed. A private
    // site's torrent removed hours later, its seeding done, is ordinary life, not a torrent lost in the move (30
    // November 2026: the card turned red five hours after it had passed).
    const torrentsPassed = a.checks.torrents?.status === 'passed' ? a.checks.torrents : null;
    if (torrentsPassed) checks.torrents = torrentsPassed;
    else await safe('torrents', () => (ready ? this.torrents(m) : Promise.resolve({ status: 'not_yet', code: 'engines_not_ready' } as Omit<Check, 'at'>)));
    await safe('titles', () => (ready ? this.titles(m) : Promise.resolve({ status: 'not_yet', code: 'engines_not_ready' } as Omit<Check, 'at'>)));
    await safe('plex', () => this.plex(m, a));
    const seen = new Set(a.tvsSeen ?? []);
    await safe('tvs', () => this.tvs(m, seen));
    await safe('remote', () => this.remote(m, ready));
    await safe('updates', () => this.updates(m));
    await safe('address', () => this.address(m, a));
    await safe('firewall', () => this.firewall());
    // Read again after the waits (rule 3): the owner may have hidden the checks meanwhile.
    const now = this.get();
    if (!now || now.phase !== 'checking' || now.manifestAt !== a.manifestAt) return;
    let next: AfterState = { ...now, checks, lastRound: t, tvLookAt: t, tvsSeen: [...new Set([...(now.tvsSeen ?? []), ...seen])] };
    for (const id of CHECK_IDS) {
      const was = now.checks[id]?.status;
      if (was !== checks[id]?.status) this.d.log(`After the move: ${id} ${checks[id]?.status} (${checks[id]?.code})`);
    }
    this.d.state.set(AFTER_KEY, next);
    next = await this.resumeIfDue(next, m);
    if (CHECK_IDS.every((id) => next.checks[id]?.status === 'passed')) {
      this.d.state.set(AFTER_KEY, { ...next, phase: 'done', doneAt: this.now() });
      this.d.log('After the move: every check passed');
    }
  }

  /** The preparation's pause, once the disks and the torrents passed (and only while it is still that pause). */
  private async resumeIfDue(a: AfterState, m: MoveManifest): Promise<AfterState> {
    if (a.pauseResumed || !pauseMayGo(a)) return a;
    const at = this.d.state.get<{ at?: string }>('downloads.paused')?.at;
    if (m.pausedAt && !m.wasPaused && at === m.pausedAt) {
      try {
        await this.d.resume();
      } catch (err) {
        this.d.log(`After the move: the downloads could not be resumed yet (${err instanceof Error ? err.message : err}) — tried again next round`);
        return a;
      }
      this.d.log('After the move: disks and torrents are all here — new downloads resumed');
    }
    const now = this.get();
    if (!now || now.manifestAt !== a.manifestAt) return a;
    const next = { ...now, pauseResumed: this.now() };
    this.d.state.set(AFTER_KEY, next);
    return next;
  }

  private async disks(m: MoveManifest): Promise<Omit<Check, 'at'>> {
    const other: string[] = [];
    const wrong: string[] = [];
    const away: string[] = [];
    const unread: string[] = [];
    for (const disk of m.disks) {
      const mount = mountOf(disk.root);
      if (this.d.mounted(disk.root)) {
        const id = await this.d.idAt(mount);
        if (!disk.uuid || same(id, disk.uuid)) continue;
        if (!id) unread.push(disk.name);
        else wrong.push(disk.name);
        continue;
      }
      const where = disk.uuid ? await this.d.findVolume(disk.uuid) : null;
      if (where) other.push(`${disk.name} → ${where.replace(/^\/Volumes\//, '')}`);
      else away.push(disk.name);
    }
    if (wrong.length) return { status: 'failed', code: 'other_disk', names: wrong };
    if (other.length) return { status: 'failed', code: 'other_name', names: other };
    if (away.length) return { status: 'not_yet', code: 'not_connected', names: away };
    if (unread.length) return { status: 'not_yet', code: 'not_known', names: unread };
    return { status: 'passed', code: 'all_here', n: { count: m.disks.length } };
  }

  private async torrents(m: MoveManifest): Promise<Omit<Check, 'at'>> {
    const list = await this.d.torrents();
    // Rule 6: no answer, an empty list where there were torrents, or one still loading, tells nothing.
    if (!list || (!list.length && m.torrents.total > 0)) return { status: 'not_yet', code: 'list_not_read' };
    if (list.some((r) => r.state === 'checkingResumeData')) return { status: 'not_yet', code: 'loading' };
    const have = new Set(list.map((r) => r.hash.toLowerCase()));
    // One the seed guard saw seed what the site is owed went as it should (removed at its end, 2 December 2026: one
    // done on the new Mac was called missing). Only one not known to have done so is missing.
    const guard = this.d.state.get<Record<string, { met?: number }>>('seed.guard') ?? {};
    const listed = siteList(m);
    const missing = listed.filter((h) => !have.has(h.hash.toLowerCase()) && !guard[h.hash.toLowerCase()]?.met);
    // qBittorrent's own saved count, once the engines had stopped, is the truer number (a public torrent removed at
    // its ratio between the count and the stop is not missing).
    const expected = typeof m.resumeFiles === 'number' ? Math.min(m.resumeFiles, m.torrents.total) : m.torrents.total;
    // Stored in `move.after` under the installed site's names (its words read them): the count missing, then the list's own.
    const n = { have: list.length, had: m.torrents.total, [names().missingCount]: missing.length, [names().manifestList]: listed.length };
    if (missing.length) return { status: 'failed', code: names().missingCode, n, missing: missing.map((x) => x.name) };
    // A finding, written down for the owner; it holds nothing (the pause goes once the disks are here too).
    if (list.length < expected) return { status: 'failed', code: 'fewer', n };
    return { status: 'passed', code: 'all_here', n };
  }

  private async titles(m: MoveManifest): Promise<Omit<Check, 'at'>> {
    const t = await this.d.titles();
    if (t.sonarr === null || t.radarr === null) return { status: 'not_yet', code: 'not_answering' };
    const n = { shows: t.sonarr, showsHad: m.sonarr ?? 0, movies: t.radarr, moviesHad: m.radarr ?? 0 };
    if ((m.sonarr !== null && t.sonarr < m.sonarr) || (m.radarr !== null && t.radarr < m.radarr)) return { status: 'failed', code: 'fewer', n };
    return { status: 'passed', code: 'same', n };
  }

  private async plex(m: MoveManifest, a: AfterState): Promise<Omit<Check, 'at'>> {
    if (!this.d.plexConnected()) return m.plex ? { status: 'failed', code: 'not_connected' } : { status: 'passed', code: 'not_set_up' };
    const p = await this.d.plex().catch(() => null);
    if (!p) {
      const running = await this.d.plexRunning().catch(() => null);
      // The old Mac quit Plex for the move: started here once (saved before it is started), never again by this machine.
      if (m.plexWasRunning && !a.plexStarted && running === false) {
        this.d.state.set(AFTER_KEY, { ...(this.get() ?? a), plexStarted: true });
        await this.d.startPlex().catch(() => {});
        this.d.log('After the move: Plex was quit for the move — started it');
        return { status: 'not_yet', code: 'starting' };
      }
      // Not running at all (the keeper, system/plexkeeper.ts, starts it within minutes) or running and not answering yet.
      return { status: 'not_yet', code: running === false ? 'not_running' : 'not_answering' };
    }
    if (!m.plex) return { status: 'passed', code: 'no_count_before' };
    if (p.id !== m.plex.id) return { status: 'failed', code: 'new_server' };
    const fewer = m.plex.sections.filter((s) => (p.sections.find((x) => x.title === s.title)?.count ?? 0) < s.count).map((s) => s.title);
    if (fewer.length) return { status: 'failed', code: 'fewer', names: fewer };
    return { status: 'passed', code: 'same', n: { libraries: m.plex.sections.length } };
  }

  /** The TVs not checked yet, alone, between the hourly rounds; saved only while the checks are the same ones (rule 3). */
  private async tvLook(a: AfterState, m: MoveManifest, t: number) {
    const seen = new Set(a.tvsSeen ?? []);
    let c: Omit<Check, 'at'>;
    try {
      c = await this.tvs(m, seen);
    } catch {
      return;
    }
    const now = this.get();
    if (!now || now.phase !== 'checking' || now.manifestAt !== a.manifestAt) return;
    const next: AfterState = { ...now, checks: { ...now.checks, tvs: { ...c, at: t } }, tvLookAt: t, tvsSeen: [...new Set([...(now.tvsSeen ?? []), ...seen])] };
    if (now.checks.tvs?.status !== c.status) this.d.log(`After the move: tvs ${c.status} (${c.code})`);
    const done = CHECK_IDS.every((id) => next.checks[id]?.status === 'passed');
    this.d.state.set(AFTER_KEY, done ? { ...next, phase: 'done', doneAt: this.now() } : next);
    if (done) this.d.log('After the move: every check passed');
  }

  private async tvs(m: MoveManifest, seen: Set<string>): Promise<Omit<Check, 'at'>> {
    const quiet: string[] = [];
    for (const tv of m.tvs) {
      if (!tv.ip || !tv.port || seen.has(tv.name)) continue;
      // A TV that answered once has shown it is reachable from this Mac: it stays checked when it is off later.
      if (await this.d.answers(tv.ip, tv.port).catch(() => false)) seen.add(tv.name);
      else quiet.push(tv.name);
    }
    // A TV that is off does not answer: that is "not checked yet", never a failure.
    if (quiet.length) return { status: 'not_yet', code: 'not_checked', names: quiet };
    return { status: 'passed', code: m.tvs.length ? 'all_answer' : 'none', n: { count: m.tvs.length } };
  }

  private async remote(m: MoveManifest, ready: boolean): Promise<Omit<Check, 'at'>> {
    if (!m.settings.remote) return { status: 'passed', code: 'not_set_up' };
    const t = await this.d.tunnel();
    if (t === 'running') return { status: 'passed', code: 'running' };
    if (t === 'off') return { status: 'failed', code: 'off' };
    if (!ready || t === null) return { status: 'not_yet', code: 'starting' };
    return { status: 'failed', code: 'stopped' };
  }

  private async updates(m: MoveManifest): Promise<Omit<Check, 'at'>> {
    const u = await this.d.updates();
    if (u.channel !== m.settings.channel) return { status: 'failed', code: 'channel_changed', n: { channel: u.channel, had: m.settings.channel } };
    if (!u.answered) return { status: 'not_yet', code: 'not_answering' };
    return { status: 'passed', code: 'same', n: { channel: u.channel } };
  }

  /**
   * The Mac's address at home. What Core keeps of it follows by itself (the TVs' paths are learned again from Plex,
   * the Cast and AirPlay links are made from each connection); what keeps it outside Core is the Android app (it
   * asks the owner to take the new address when it opens a page) and a reserved address on the router.
   */
  private async address(m: MoveManifest, a: AfterState): Promise<Omit<Check, 'at'>> {
    const lan = await this.d.lan();
    if (!lan) return { status: 'not_yet', code: 'not_known' };
    if (!m.lan || lan === m.lan) return { status: 'passed', code: 'same' };
    const apps = this.d.state.get<Record<string, unknown>>('app.logs') ?? {};
    const seen = this.d.state.get<{ host?: string; at?: number }>('app.lanSeen');
    if (!Object.keys(apps).length) return { status: 'passed', code: 'changed_no_app' };
    if (seen?.host === lan && (seen.at ?? 0) >= a.arrivedAt) return { status: 'passed', code: 'changed_app_follows' };
    return { status: 'not_yet', code: 'changed_app' };
  }

  private async firewall(): Promise<Omit<Check, 'at'>> {
    const fw = await this.d.firewall();
    if (!fw.known) return { status: 'not_yet', code: 'not_known' };
    if (fw.on === false) return { status: 'passed', code: 'off' };
    if (fw.blockAll || fw.core === 'blocked') return { status: 'failed', code: 'blocks' };
    if (fw.core === 'not_listed') return { status: 'not_yet', code: 'not_listed' };
    return { status: 'passed', code: 'allows' };
  }
}

/** The card's view: the checks, and whether the old Mac's pause still holds the downloads. No torrent names. */
export function afterView(a: AfterState | null, m: MoveManifest | null) {
  if (!a) return null;
  const checks = CHECK_IDS.map((id) => {
    const c = a.checks[id];
    if (!c) return { id, status: 'not_yet' as CheckStatus, code: 'not_run' };
    const { missing: _private, ...shown } = c;
    return { id, ...shown };
  });
  return { phase: a.phase, arrivedAt: a.arrivedAt, preparedAt: m?.at ?? null, fromVersion: m?.version ?? null, lastRound: a.lastRound ?? null, pauseResumed: a.pauseResumed ?? null, doneAt: a.doneAt ?? null, checks, openAtEnd: a.openAtEnd ?? null, canHide: a.phase === 'checking' && mayHide(a, Date.now()) };
}
