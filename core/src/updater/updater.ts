import { renameHoldsInstall } from '../system/diskrename.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { VERSION } from '../config.ts';
import { http } from '../engines/http.ts';
import { UPDATE_PUBLIC_KEY } from './key.ts';
import type { StateStore } from '../discovery/candidates.ts';

const run = promisify(execFile);

export const UPDATES_URL = process.env.CINEHARBOR_UPDATES_URL ?? 'https://updates.cineharbor.app';

export interface Manifest {
  version: string;
  notes?: string;
  /** What's new in this version (from changelog.json at release time). */
  changes?: { he: string[]; en: string[] };
  date?: string;
  'darwin-arm64': { url: string; sha256: string; signature: string };
}

export type Channel = 'stable' | 'beta';

/**
 * Which packages this Mac takes: `private`, a build with a private site, from the channels at the top (/beta, /stable); `public`, with no private site, from /public/beta and /public/stable.
 */
export type Packages = 'private' | 'public';
/** Where a check found its channel: the owner's own root, the channels at the top, or the public ones. */
export type ReadFrom = 'own root' | 'top' | 'public';
const READ_FROM_KEY = 'update.readFrom';
/** Stored once the site is seen set up on this Mac: from then on it takes the owner's packages for good. */
export const SITE_MAC_KEY = 'update.siteMac';
export type PackageChoice = {
  /** This build has a private site (the owner's package); false in the public one. */
  hasSites: boolean;
  /** Whether a site is set up on this Mac (its login, its records); null: could not tell. */
  siteInUse: () => boolean | null;
  /**
   * A file left in the data folder once the Mac is known to take the owner's packages: the public installer refuses to
   * install over such a Mac (scripts/install.sh), since the public package has none of the site's guards.
   */
  mark?: string;
  /**
   * Where the owner's packages are on the update server, under a name nobody can guess (`p-` and 32 hex digits, then
   * "/"), as its package was built with (build-release.sh, from the release's signing secret). None, or one of another
   * shape: the channels at the top, as before 0.9.420.
   */
  privateRoot?: string;
};
const PRIVATE_ROOT = /^p-[0-9a-f]{32}\/$/;
/** The words of the mark (no site is named: the public installer reads only whether it is there). */
const MARK_TEXT = 'This Mac takes the private package of CineHarbor: install it with its own installer, never the public one.\n';

export interface UpdateStatus {
  enabled: boolean;
  current: string;
  latest: string | null;
  available: boolean;
  notes: string | null;
  changes: { he: string[]; en: string[] } | null;
  state: 'idle' | 'checking' | 'downloading' | 'installing' | 'restarting' | 'error';
  error: string | null;
  lastCheck: string | null;
  autoUpdate: boolean;
  channel: Channel;
  /** Which packages this Mac takes. */
  packages: Packages;
  /** Where the last check that answered found its channel (stored, so a report after a restart says it); null: none yet. */
  readFrom: ReadFrom | null;
  /** A version that failed to start and was rolled back; never auto-installed again. */
  rolledBack: string | null;
  /** What the automatic install, or the restart that is due, waits for right now; null when nothing waits. */
  waitingFor: UpdateWait | null;
}

export type UpdateWait = 'viewing' | 'organize_running' | 'library_switch_running' | 'disk_erase_running' | 'selftest_running' | 'host_switch_running';

/** The automatic install waits for viewings this long in all, from the first time it held back. */
export const VIEWING_WAIT_MAX = 12 * 3_600_000;
/** A restart that is due waits for work (and for a viewing) this long at most. */
export const RESTART_WAIT_MAX = 6 * 3_600_000;
/**
 * `update.viewingWait`: when the automatic install first held back for a viewing. Stored, so that a restart in
 * the middle (a crash, a reboot) neither forgets the twelve hours nor says the wait again. Cleared when the wait
 * is over: the viewing ended, the owner tapped, viewing mode or automatic updates went off, nothing newer is
 * offered. One exception: when the round went on because the twelve hours were over, the record stays
 * (`goneOn`) until the new version is in place, so that an install that fails, or that a restart cuts off, is
 * followed by an install at once and State now sees the whole wait. A wait that ended for any other reason
 * leaves nothing behind: a viewing days later begins a new wait of its own.
 */
const VIEWING_WAIT = 'update.viewingWait';
type ViewingWait = { since: number; goneOn?: boolean };

/** "1.2.10" > "1.2.9". Pre-release suffixes ("-dev") sort before the release. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [main, pre] = v.replace(/^v/, '').split('-');
    return { nums: main.split('.').map((n) => Number(n) || 0), pre: pre ?? null };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d) return Math.sign(d);
  }
  if (x.pre === y.pre) return 0;
  return x.pre === null ? 1 : y.pre === null ? -1 : x.pre.localeCompare(y.pre);
}

/**
 * Downloads with the system curl: retries, and aborts a stalled transfer (< 1 KB/s for 60 s) instead
 * of hanging forever. Falls back to fetch where curl is unavailable.
 */
async function download(url: string, file: string): Promise<void> {
  try {
    await run('curl', ['-fsSL', '--retry', '3', '--retry-delay', '3', '--connect-timeout', '20', '--speed-limit', '1024', '--speed-time', '60', '--max-time', '1800', '-o', file, url], { timeout: 31 * 60_000 });
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`download failed: ${(err as Error).message.split('\n')[0]}`);
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(15 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`download failed: ${res.status}`);
  await pipeline(Readable.fromWeb(res.body as never), fs.createWriteStream(file));
}

/** The signed message: version and package hash, so neither can be swapped. */
export const signedMessage = (version: string, sha256: string) => `cineharbor:${version}:${sha256}`;

export function verifySignature(m: Manifest, publicKey = UPDATE_PUBLIC_KEY): boolean {
  if (!publicKey) return false;
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    const p = m['darwin-arm64'];
    return crypto.verify(null, Buffer.from(signedMessage(m.version, p.sha256)), key, Buffer.from(p.signature, 'base64'));
  } catch {
    return false;
  }
}

/**
 * Layout (see scripts/install.sh):
 *   ~/Library/Application Support/CineHarbor/app/versions/<v>/   one folder per version
 *   ~/Library/Application Support/CineHarbor/app/current -> versions/<v>
 *   ~/Library/Application Support/CineHarbor/app/pending         set while a new version proves itself
 * launchd runs current/bin/cineharbor and restarts it when it exits.
 */
export class Updater {
  private state: UpdateStatus['state'] = 'idle';
  private error: string | null = null;
  private latest: Manifest | null = null;

  constructor(
    private store: StateStore,
    private appDir = process.env.CINEHARBOR_APP_DIR ?? path.join(os.homedir(), 'Library', 'Application Support', 'CineHarbor', 'app'),
    private publicKey = UPDATE_PUBLIC_KEY,
    private choice: PackageChoice = { hasSites: true, siteInUse: () => null },
  ) {}

  /**
   * Which packages this Mac takes. A public build: the public ones, always. A build with the site: the owner's, unless
   * the site was never set up on this Mac (the owner's word, 11 Dec 2026: "a Mac where the site is set up stays on the
   * private package; every other Mac moves to the public one"). Once seen set up it is stored, so that a login that
   * expires or is cleared never moves the Mac off the package whose guards keep its torrents seeding as the site
   * requires. "Could not tell" is the owner's package (rule 5: nothing is taken away on a guess).
   */
  get packages(): Packages {
    if (!this.choice.hasSites) return 'public';
    try {
      if (this.store.get<unknown>(SITE_MAC_KEY) === true) return this.marked();
    } catch {
      return 'private';
    }
    let used: boolean | null;
    try {
      used = this.choice.siteInUse();
    } catch {
      used = null;
    }
    if (used === true) {
      try {
        this.store.set(SITE_MAC_KEY, true);
      } catch {
        /* asked again at the next check */
      }
      return this.marked();
    }
    return used === false ? 'public' : 'private';
  }

  /** The owner's packages, with the mark left in the data folder (again, if somebody removed it). */
  private marked(): 'private' {
    const f = this.choice.mark;
    if (f) {
      try {
        if (!fs.existsSync(f)) fs.writeFileSync(f, MARK_TEXT);
      } catch {
        /* the next check writes it */
      }
    }
    return 'private';
  }

  /**
   * The channel's manifest for this Mac's packages. The owner's build on a Mac moving to the public packages asks its
   * own channel when the public one gives nothing (not up yet, not reached): it stays where it is until it can move,
   * rather than be left with no updates at all.
   */
  private async fetchManifest(channel: Channel): Promise<Manifest> {
    const roots = this.roots();
    for (let i = 0; ; i++) {
      try {
        const m = await http<Manifest>(`${UPDATES_URL}/${roots[i]}${channel}/manifest.json`, { timeoutMs: 20_000 });
        const from: ReadFrom = roots[i] === 'public/' ? 'public' : roots[i] ? 'own root' : 'top';
        try {
          this.store.set(READ_FROM_KEY, from);
        } catch {
          /* said again at the next check */
        }
        return m;
      } catch (err) {
        if (i === roots.length - 1) throw err;
      }
    }
  }

  private readFrom(): ReadFrom | null {
    try {
      const v = this.store.get<unknown>(READ_FROM_KEY);
      return v === 'own root' || v === 'top' || v === 'public' ? v : null;
    } catch {
      return null;
    }
  }

  /**
   * The owner's own install command, for a new Mac or a fresh install: his installer under his root. Only on a build with
   * its root; given by its own route alone (routes/updates.ts), never in `status()`, which State now and the report print.
   */
  ownInstaller(): string | null {
    return this.choice.hasSites && this.ownRoot ? `curl -fsSL ${UPDATES_URL}/${this.ownRoot}install.sh | bash` : null;
  }

  /** The owner's root, when its package named one of its own shape; else '' (the channels at the top). */
  private get ownRoot(): string {
    const r = this.choice.privateRoot ?? '';
    return PRIVATE_ROOT.test(r) ? r : '';
  }

  /**
   * Where this Mac's channels are, in the order asked: the first that answers is read. A public build: public/ only.
   * The owner's build: its own root, then the top while its root gives nothing (the first release under it). A Mac
   * moving to the public packages: public/, then its own, so that it is never left with no updates at all.
   */
  private roots(): string[] {
    if (!this.choice.hasSites) return ['public/'];
    const own = [...new Set([this.ownRoot, ''])];
    return this.packages === 'public' ? ['public/', ...own] : own;
  }

  /** The address of a channel's manifest for this Mac's packages (the first asked). */
  manifestUrl(channel: Channel): string {
    return `${UPDATES_URL}/${this.roots()[0]}${channel}/manifest.json`;
  }

  get autoUpdate(): boolean {
    return this.store.get<boolean>('update.auto') ?? true;
  }
  set autoUpdate(v: boolean) {
    this.store.set('update.auto', v);
  }
  get channel(): Channel {
    // Only the two names this app ever stores: anything else (a hand-edited database) would ask the
    // update site for a manifest that is not there, or one nobody meant this Mac to have. A value that is not
    // even JSON (the bare word typed into sqlite3) makes the read throw: that is not a choice either, and a
    // throw here would stop every status and check.
    try {
      return this.store.get<unknown>('update.channel') === 'beta' ? 'beta' : 'stable';
    } catch {
      return 'stable';
    }
  }
  /**
   * The owner's choice in the Updates card: test versions ('beta') or only versions sent to everybody.
   * Refused while a version downloads or installs: that version came from the channel being left, and a check
   * now would hide the busy state on the screen. Takes effect at the next check.
   */
  setChannel(channel: string): void {
    if (channel !== 'stable' && channel !== 'beta') throw new Error('bad_channel');
    if (this.installing) throw new Error('install_running');
    this.store.set('update.channel', channel);
    // What the other channel offered is not on offer any more, and its error is not this channel's.
    this.latest = null;
    this.error = null;
  }

  /**
   * The version that runs is still on trial (`app/pending` exists): the launcher counts every start, so a restart of
   * Core's own (a disk rename's) could roll it back to a version that does not know what was under way.
   */
  onTrial(): boolean {
    return fs.existsSync(path.join(this.appDir, 'pending'));
  }

  rolledBack(): string | null {
    const f = path.join(this.appDir, 'rolled-back');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() || null : null;
  }

  /** Only real installs (launched from versions/<v>) can update themselves. */
  get installed(): boolean {
    return fs.existsSync(path.join(this.appDir, 'current'));
  }

  status(): UpdateStatus {
    return {
      enabled: !!this.publicKey && this.installed,
      current: VERSION,
      latest: this.latest?.version ?? null,
      available: !!this.latest && compareVersions(this.latest.version, VERSION) > 0,
      notes: this.latest?.notes ?? null,
      changes: this.latest?.changes ?? null,
      state: this.state,
      // An install refused for a switch, Organize or a disk being erased is reported only while that work still runs: the next
      // check (which clears it) may be 6 hours away, and the banner would keep saying something no longer true.
      error: this.error === 'library_switch_running' || this.error === 'organize_running' || this.error === 'disk_erase_running' || this.error === 'selftest_running' || this.error === 'host_switch_running' ? this.busyReason() : this.error,
      lastCheck: this.store.get('update.lastCheck'),
      autoUpdate: this.autoUpdate,
      channel: this.channel,
      packages: this.packages,
      readFrom: this.readFrom(),
      rolledBack: this.rolledBack(),
      waitingFor: this.waitingFor(),
    };
  }

  /** What the automatic install, or the restart that is due, waits for right now. */
  private waitingFor(): UpdateWait | null {
    if (this.restartDue) return this.restartWaitsFor();
    return this.viewingWaiting() && this.autoUpdate && !this.installing ? 'viewing' : null;
  }

  /**
   * Since when it waits (State now): the restart's wait, or the automatic install's first hold for a viewing. A
   * restart that waits for a viewing after the install itself waited for one counts from that first hold, so
   * that State now sees the whole wait.
   */
  waitingSince(): number | null {
    const why = this.waitingFor();
    if (!why) return null;
    if (!this.restartDue) return this.store.get<{ since: number }>(VIEWING_WAIT)?.since ?? null;
    return why === 'viewing' && this.restartDue.viewingSince !== null ? this.restartDue.viewingSince : this.restartDue.since;
  }

  /** A download, an install or a restart that waits: a check must not say "idle" over it (O10). */
  private get running(): boolean {
    return !!this.installing || !!this.restartDue;
  }

  /** The last check could not reach the update site: it said nothing about what there is to install. */
  private checkFailed = false;

  /**
   * Asks the update site what the chosen channel offers: a newer version, or null. `said.dropped` is set when the
   * channel changed while the answer was on its way: the answer was the other channel's and was dropped, so this
   * check told nothing about what there is to install (the round must not read its null as "nothing").
   */
  async check(said?: { dropped?: boolean }): Promise<Manifest | null> {
    const quiet = this.running;
    if (!quiet) {
      this.state = 'checking';
      this.error = null;
    }
    const channel = this.channel;
    try {
      const m = await this.fetchManifest(channel);
      // The owner changed the channel while this answer was on its way: it is the other channel's version,
      // and the check that the change started tells what this channel offers.
      if (this.channel !== channel) return this.dropped(said);
      this.latest = m;
      this.checkFailed = false;
      this.store.set('update.lastCheck', new Date().toISOString());
      // Read again: an install may have begun while the manifest was on its way.
      if (!quiet && !this.running) this.state = 'idle';
      return compareVersions(m.version, VERSION) > 0 ? m : null;
    } catch (err) {
      if (this.channel !== channel) return this.dropped(said);
      this.checkFailed = true;
      if (!quiet && !this.running) {
        this.state = 'error';
        this.error = err instanceof Error ? err.message : String(err);
      }
      return null;
    }
  }

  private dropped(said?: { dropped?: boolean }): null {
    if (said) said.dropped = true;
    return null;
  }

  /** The version this process runs (a member so that tests can name it). */
  version = VERSION;

  private installing: Promise<string> | null = null;
  /** Work that a restart would cut off (set by the server): its reason, or null. */
  private busyCheck: () => string | null = () => null;
  setBusyCheck(fn: () => string | null) {
    this.busyCheck = fn;
  }
  /** Viewing mode's hold (set by the server: `viewingHold` in system/viewing.ts); false when the mode is off. */
  viewingHold: () => boolean = () => false;
  log: (m: string) => void = () => {};
  /** The clock and the restart's poll, members so that tests can move and shorten them. */
  now: () => number = () => Date.now();
  restartPollMs = 10_000;
  /**
   * The new version is in place and the restart waits (for work, or for a viewing). `viewingSince`: when the
   * automatic install first held back for a viewing, if it did. Memory: a restart ends it.
   */
  private restartDue: { manifest: Manifest; since: number; viewingSince: number | null } | null = null;
  /** The owner tapped Install for this install: its restart does not wait for a viewing. */
  private ownerTapped = false;
  /** Ends the restart's current poll early (the owner's tap). */
  private wake: (() => void) | null = null;

  /** The manifest of a restart that is due and waiting, or null: the install route needs no check then. */
  restartWaiting(): Manifest | null {
    return this.restartDue?.manifest ?? null;
  }

  private restartWaitsFor(): UpdateWait | null {
    const why = this.busyReason();
    if (why) return why as UpdateWait;
    if (this.ownerTapped || !this.viewingHold()) return null;
    // Viewings are waited for 12 hours in all from the first hold: an install that waited that long (or nearly)
    // restarts whatever is being watched, as the owner's tap does.
    const first = this.restartDue?.viewingSince ?? null;
    return first !== null && this.now() - first >= VIEWING_WAIT_MAX ? null : 'viewing';
  }

  private busyReason(): string | null {
    // The library switch, until it has brought the engines and Plex back: its phase is written before
    // that (`comeBack` takes minutes), and a restart in between left Plex quit.
    const move = this.store.get<{ phase?: string; engineHold?: boolean; plexStopped?: boolean }>('migrate');
    if (move?.phase === 'switching' || move?.engineHold || move?.plexStopped) return 'library_switch_running';
    // A library disk's rename in its short steps (system/diskrename.ts): an install switches `current` and writes
    // `pending`, and the rename's own exit would then start a version on trial in the middle of it.
    if (renameHoldsInstall(this.store)) return 'disk_rename_running';
    // A switch of the engines' host (stack/hostswitch.ts): the next Core would carry it on, but a restart in its middle
    // cuts a quit or an open short and adds minutes with the engines away.
    const sw = this.store.get<{ phase?: string }>('host.switch');
    if (sw?.phase && sw.phase !== 'done') return 'host_switch_running';
    return this.busyCheck();
  }

  /**
   * Downloads, verifies and activates a new version, then exits so launchd restarts into it.
   * Only one install runs at a time (the banner, Settings and the scheduler may all ask).
   */
  install(m: Manifest, opts: { exit?: boolean; owner?: boolean; viewingSince?: number | null } = {}): Promise<string> {
    if (this.restartDue) return this.endRestartWait(opts.owner);
    // The owner's own tap is the override, as "Start now anyway" is on the waiting list. It ends the wait for
    // viewings only when the install really goes on: one already on its way, or one no work refuses (the same
    // `busyReason` that `doInstall` asks right below, in the same step). A refused tap leaves the wait, its
    // minute look and the page as they were.
    if (opts.owner && (this.installing || !this.busyReason())) {
      this.ownerTapped = true;
      this.endViewingWait('goes on (Install now was tapped)');
    }
    if (!this.installing) {
      if (!opts.owner) this.ownerTapped = false;
      this.installingManifest = m;
      this.installing = this.doInstall(m, opts).finally(() => {
        this.installing = null;
        this.installingManifest = null;
      });
    }
    return this.installing;
  }
  /**
   * The manifest of an install now running (a second ask joins it, whatever it named), or null: the install
   * route joins it with the owner's tap, and answers with its version.
   */
  private installingManifest: Manifest | null = null;
  installingWhat(): Manifest | null {
    return this.installingManifest;
  }
  /** The version an install now running puts in place, or null. */
  get installingNow(): string | null {
    return this.installingManifest?.version ?? null;
  }

  /**
   * A tap while the new version is in place and the restart waits: no second download. Refused for a library
   * switch and for Organize exactly as an install is; otherwise the restart no longer waits for the viewing.
   */
  private endRestartWait(owner?: boolean): Promise<string> {
    const due = this.restartDue!;
    const why = this.busyReason();
    if (why) {
      this.error = why;
      return Promise.reject(new Error(why));
    }
    if (owner) {
      this.ownerTapped = true;
      this.wake?.();
    }
    return Promise.resolve(due.manifest.version);
  }

  private async doInstall(m: Manifest, { exit = true, viewingSince = null }: { exit?: boolean; viewingSince?: number | null } = {}): Promise<string> {
    if (!this.publicKey) throw new Error('updates_not_configured');
    // Never in the middle of work a restart would cut off (a library disk switch, organizing files).
    const why = this.busyReason();
    if (why) {
      // The install button does not wait for the answer: the reason is shown from the status.
      this.error = why;
      throw new Error(why);
    }
    if (!verifySignature(m, this.publicKey)) throw new Error('bad_signature');
    const pkg = m['darwin-arm64'];
    // The owner's Mac never takes a public package (it has none of the site's guards), also one it was offered before
    // the site was set up: asked again here, by the package's address, and below by what the package is.
    const owner = this.packages === 'private' && this.choice.hasSites;
    if (owner && /\/public\//.test(new URL(pkg.url, UPDATES_URL).pathname)) throw new Error('public_package_refused');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cineharbor-update-'));
    try {
      this.state = 'downloading';
      const file = path.join(tmp, 'pkg.tar.gz');
      await download(pkg.url, file);
      const sha = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      if (sha !== pkg.sha256) throw new Error('checksum_mismatch');

      this.state = 'installing';
      await run('tar', ['-xzf', file, '-C', tmp]);
      const extracted = fs.readdirSync(tmp).find((d) => d.startsWith('cineharbor-') && fs.statSync(path.join(tmp, d)).isDirectory());
      if (!extracted) throw new Error('invalid_package');
      const src = path.join(tmp, extracted);
      const version = fs.readFileSync(path.join(src, 'VERSION'), 'utf8').trim();
      if (version !== m.version) throw new Error('version_mismatch');
      // A public package's installer takes the public packages (build-release.sh writes that line in it).
      if (owner && /^PACKAGES_ROOT="public\/"$/m.test(fs.existsSync(path.join(src, 'install.sh')) ? fs.readFileSync(path.join(src, 'install.sh'), 'utf8') : '')) throw new Error('public_package_refused');

      const versions = path.join(this.appDir, 'versions');
      const dest = path.join(versions, version);
      fs.rmSync(dest, { recursive: true, force: true });
      fs.renameSync(src, dest);
      await run('xattr', ['-dr', 'com.apple.quarantine', dest]).catch(() => {});

      // Remember where we came from; the launcher rolls back if the new version keeps failing.
      const previous = path.basename(fs.realpathSync(path.join(this.appDir, 'current')));
      fs.writeFileSync(path.join(this.appDir, 'pending'), `${version}\n${previous}\n0\n`);
      fs.rmSync(path.join(this.appDir, 'rolled-back'), { force: true });
      const link = path.join(this.appDir, 'current.new');
      fs.rmSync(link, { force: true });
      fs.symlinkSync(path.join('versions', version), link);
      fs.renameSync(link, path.join(this.appDir, 'current')); // atomic switch
      // The new version is in place: a hold kept after the twelve hours is over for good.
      this.store.set(VIEWING_WAIT, null);

      this.state = 'restarting';
      if (exit) {
        // Such work, or a viewing, may have begun while this version downloaded (minutes): the new version is
        // in place, the restart waits until it is over, six hours at most (wall clock: the Mac may sleep).
        const due = (this.restartDue = { manifest: m, since: this.now(), viewingSince });
        void (async () => {
          const said = this.restartWaitsFor();
          if (said) this.log(`Update: ${version} is in place; the restart waits (${said})`);
          while (this.now() - due.since < RESTART_WAIT_MAX && this.restartWaitsFor()) {
            await new Promise<void>((r) => {
              const t = setTimeout(r, this.restartPollMs);
              this.wake = () => (clearTimeout(t), r());
            });
          }
          this.wake = null;
          if (said) this.log(`Update: the restart goes on${this.ownerTapped ? ' (tapped)' : ''}`);
          setTimeout(() => process.exit(0), 500);
        })().catch(() => setTimeout(() => process.exit(0), 500));
      }
      return version;
    } catch (err) {
      this.state = 'error';
      this.error = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  /**
   * Called once the app has been running fine for a while: the new version is confirmed
   * (no more rollback) and old versions beyond the previous one are removed.
   */
  confirmHealthy(): void {
    if (!this.installed) return;
    const versions = path.join(this.appDir, 'versions');
    const current = path.basename(fs.realpathSync(path.join(this.appDir, 'current')));
    // `pending` puts the version it names on trial. A newer version put in place within this process's first
    // 90 s, whose restart waits (a viewing, Organize), is already `current` and has its own `pending`: this
    // process says nothing about it, and the launcher must still be able to roll it back once it starts.
    const file = path.join(this.appDir, 'pending');
    let pending: string[] | null = null;
    try {
      pending = fs.readFileSync(file, 'utf8').split('\n');
    } catch (err) {
      // Could not read it: leave it as it is ("could not find out" means "do not").
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return;
    }
    const otherOnTrial = !!pending && !!pending[0] && pending[0] !== this.version && pending[0] === current;
    if (pending && !otherOnTrial) fs.rmSync(file, { force: true });
    // Kept: the version that will start, the one running now, the way back of a version on trial, and the
    // highest other. While an install runs, its folder may not be `current` yet: nothing is removed then.
    if (this.installing) return;
    const keep = new Set([current, this.version, ...(otherOnTrial ? [pending![1]] : [])]);
    const all = fs.readdirSync(versions).filter((v) => v !== current).sort(compareVersions).reverse();
    for (const old of all.slice(1)) if (!keep.has(old)) fs.rmSync(path.join(versions, old), { recursive: true, force: true });
  }

  /** The automatic install holds back now: a viewing holds and it has not yet waited twelve hours in all. */
  private holdsForViewing(): boolean {
    if (!this.viewingHold()) return false;
    const w = this.store.get<ViewingWait>(VIEWING_WAIT);
    return !w || this.now() - w.since < VIEWING_WAIT_MAX;
  }
  /** The last check reached the update site and offers nothing newer than the running version. */
  private nothingOnOffer(): boolean {
    return !this.checkFailed && !(this.latest && compareVersions(this.latest.version, VERSION) > 0);
  }
  /** The automatic install holds back for a viewing right now (not only "held once and has not installed yet"). */
  private viewingWaiting(): boolean {
    const w = this.store.get<ViewingWait>(VIEWING_WAIT);
    return !!w && !w.goneOn;
  }
  private beginViewingWait(version: string) {
    if (this.store.get(VIEWING_WAIT)) return;
    this.store.set(VIEWING_WAIT, { since: this.now() });
    this.log(`Update: ${version} waits — somebody is watching; it installs by itself when the viewing is over (12 hours at most)`);
  }
  /** The twelve hours are over: the first hold stays until the version is in place. Said once. */
  private goOn(why: string) {
    const w = this.store.get<ViewingWait>(VIEWING_WAIT);
    if (!w || w.goneOn) return;
    this.store.set(VIEWING_WAIT, { since: w.since, goneOn: true });
    this.log(`Update: no longer waits for the viewing, goes on (${why})`);
  }
  /** The wait for viewings is over (said only when it was waiting; a hold kept after the twelve hours was said). */
  private endViewingWait(said: string) {
    const w = this.store.get<ViewingWait>(VIEWING_WAIT);
    if (!w) return;
    this.store.set(VIEWING_WAIT, null);
    if (!w.goneOn) this.log(`Update: no longer waits for the viewing, ${said}`);
  }

  private round: Promise<void> | null = null;
  private look: NodeJS.Timeout | null = null;

  /** Every 6 hours: check, and install automatically if enabled. */
  start({ firstDelayMs = 30_000, intervalMs = 6 * 3_600_000, healthyAfterMs = 90_000, viewingLookMs = 60_000 } = {}) {
    const healthy = setTimeout(() => this.confirmHealthy(), healthyAfterMs);
    const once = async () => {
      // A restart that is due has its own wait; a second download would be for nothing.
      if (!this.status().enabled || this.restartDue) return;
      const said: { dropped?: boolean } = {};
      const m = await this.check(said);
      // Read again after the check: the owner may have tapped (an install on its way, or a restart due)
      // meanwhile; the tap has ended the wait for viewings.
      if (this.installing || this.restartDue) return;
      // The box "before everyone else" was changed while the answer was on its way: it was the other channel's
      // and was dropped, so it told nothing (rule 6) — never "nothing to install". A wait for a viewing goes on
      // with one more look, which asks the channel now chosen once the viewing is over (or at once, when the
      // change's own check found nothing newer there). Without a wait, the change's own check has said what is
      // on offer, and the next round installs it.
      if (said.dropped) {
        if (this.viewingWaiting()) lookAgain();
        return;
      }
      // A check that could not reach the update site has told nothing (rule 6). While somebody watches, a wait
      // goes on with its twelve hours (and once they are over, the first hold stays for the next round). Once the
      // viewing is over, nothing is waited for: the next round installs, or meets a new viewing.
      if (!m && this.checkFailed && this.autoUpdate) {
        if (!this.viewingHold()) return this.endViewingWait('the viewing is over; the update site did not answer; the next round tries again');
        if (this.holdsForViewing()) return lookAgain();
        return this.goOn('it has waited 12 hours for viewings; the update site did not answer; the next round tries again');
      }
      if (!m || !this.autoUpdate || m.version === this.rolledBack()) return this.endViewingWait('goes on (nothing to install now)');
      if (this.holdsForViewing()) {
        this.beginViewingWait(m.version);
        return lookAgain();
      }
      // The first hold goes with the install: its restart waits for viewings only what is left of the 12 hours.
      // Only an install that goes on because the twelve hours are over keeps it stored (see VIEWING_WAIT).
      const viewingSince = this.store.get<ViewingWait>(VIEWING_WAIT)?.since ?? null;
      if (this.viewingHold()) this.goOn('it has waited 12 hours for viewings');
      else this.endViewingWait('goes on (the viewing is over)');
      await this.install(m, { viewingSince }).catch(() => {});
    };
    // One round at a time: the 6-hourly tick and the look after a viewing never overlap.
    const tick = () => {
      if (!this.round) this.round = once().finally(() => (this.round = null));
      return this.round;
    };
    // While the install waits: one look a minute at the stored hold (no request), then the normal round.
    const lookAgain = () => {
      if (this.look) return;
      this.look = setTimeout(() => {
        this.look = null;
        if (!this.viewingWaiting()) return; // the owner installed, or nothing waits any more
        // A check since the wait began reached the update site and found nothing newer (the box "before everyone
        // else" was unticked): the round runs now, and ends the wait, instead of after the viewing.
        if (this.autoUpdate && this.holdsForViewing() && !this.nothingOnOffer()) return lookAgain();
        void tick().catch(() => {});
      }, viewingLookMs);
      this.look.unref();
    };
    // A timer's promise has nobody to answer to: anything thrown in a tick would be an unhandled rejection,
    // which stops Core (and it would again at every start, 30 s in).
    const safeTick = () =>
      void tick().catch((err) => console.error(`update tick failed: ${err instanceof Error ? err.message : String(err)}`));
    const first = setTimeout(safeTick, firstDelayMs);
    const every = setInterval(safeTick, intervalMs);
    return () => {
      clearTimeout(healthy);
      clearTimeout(first);
      clearInterval(every);
      if (this.look) clearTimeout(this.look);
      this.look = null;
    };
  }
}
