/**
 * The icon in the Mac's menu bar ("CineHarbor Menu.app", a small Swift program in `menubar/`). It shows at a glance
 * whether all is well, asks Core every minute (`GET /api/menubar`), opens CineHarbor, and can send a system report.
 *
 * The icon comes inside the update package (`versions/<v>/menubar/`), built and signed on the release's Mac runner.
 * At every start Core puts the running version's icon in place: a copy in `~/Applications` (so the owner finds it
 * again after "Quit the icon"), and its own launchd file that starts it at login. KeepAlive is off: an icon the owner
 * quit stays quit until the next login. The icon leaves a mark when the owner quits it (`menuQuitMark`) and removes it
 * when it starts; an icon that is not running with no mark closed by itself (an update's race, a crash), and Core
 * starts it again at its own start.
 *
 * Nothing here may stop Core: every failure is said (State now) and the start goes on. A version without the icon
 * leaves the one in place as it is. Files written by Core carry no quarantine flag (they were not downloaded by a
 * browser); the flag is removed all the same, in case the package itself was downloaded by one.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

export const MENU_APP = 'CineHarbor Menu.app';
export const MENU_LABEL = 'app.cineharbor.menu';
const EXEC = path.join('Contents', 'MacOS', 'CineHarborMenu');

/** The icon of the version that runs: in its own version folder (`scripts/build-release.sh` puts it there). */
export const bundledMenuApp = (appDir: string, version: string) => path.join(appDir, 'versions', version, 'menubar', MENU_APP);

/**
 * Left by the icon when the owner taps "Quit the icon", removed by the icon when it starts. Without it Core cannot tell
 * the owner's quit from an icon that closed by itself (1 December 2026: after one update's race the icon stayed away
 * through every update after it, each read "not running" as the owner's quit). An icon older than this mark never
 * writes it: one the owner quit with it is started once more by the next Core.
 */
export const menuQuitMark = (home: string) => path.join(home, 'Library', 'Application Support', 'CineHarbor Menu', 'quit');

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The icon's launchd file: started at login (Aqua: only in a desktop session), never again by itself after a quit.
 * launchd runs macOS's own `open`, which hands the icon to the Mac's app launcher, never the icon's program itself: a
 * background item macOS keeps on record is held to the program it first saw, and the icon is a new build at every
 * update (1 December 2026: macOS ended it at every start, "CODESIGNING · Launch Constraint Violation", its signature
 * valid). `open` returns at once, so whether the icon runs is told by its process, not by launchd.
 */
export function menuPlist(app: string, port: number, logDir: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${MENU_LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>/usr/bin/open</string><string>-a</string><string>${xml(app)}</string><string>--args</string><string>${port}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${xml(path.join(logDir, 'menu.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(logDir, 'menu.log'))}</string>
</dict>
</plist>
`;
}

/** The Mac's side, replaced in tests. */
export interface MenuBarMac {
  home: string;
  /** The running version's icon (`bundledMenuApp`). */
  bundled: string;
  port: number;
  uid: number;
  /** Whether the icon's own program runs now (null: could not be found out). */
  iconRuns: () => Promise<boolean | null>;
  /** `launchctl <args>`: its exit code and output; throws when it could not be run or took too long. */
  launchctl: (args: string[]) => Promise<{ code: number; out: string }>;
  unquarantine: (app: string) => Promise<void>;
  wait: (ms: number) => Promise<void>;
  now: () => number;
}

export function macMenuBar(appDir: string, version: string, port: number): MenuBarMac {
  const home = process.env.HOME ?? '';
  return {
    home,
    bundled: bundledMenuApp(appDir, version),
    port,
    uid: process.getuid?.() ?? 0,
    // The icon's own program in the process list (ten seconds, rule 7).
    iconRuns: () =>
      new Promise((resolve) => {
        execFile('/bin/ps', ['-axww', '-o', 'args='], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
          if (err) return resolve(null);
          resolve(String(stdout).split('\n').some((l) => l.includes(`/${MENU_APP}/${EXEC}`)));
        });
      }),
    // Ten seconds each (rule 7): launchctl has hung for minutes on a Mac that was busy.
    launchctl: (args) =>
      new Promise((resolve, reject) => {
        execFile('/bin/launchctl', args, { timeout: 10_000 }, (err, stdout, stderr) => {
          const code = (err as { code?: unknown } | null)?.code;
          if (err && typeof code !== 'number') return reject(new Error(`launchctl ${args[0]}: ${err.message.split('\n')[0]}`));
          resolve({ code: typeof code === 'number' ? code : 0, out: `${stdout}${stderr}` });
        });
      }),
    unquarantine: (app) => new Promise((r) => execFile('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', app], { timeout: 10_000 }, () => r())),
    wait: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
  };
}

export type MenuBarOutcome =
  | 'none'
  | 'same'
  | 'placed'
  | 'reloaded'
  | 'replaced-restarted'
  | 'replaced-not-running'
  | 'replaced-not-started'
  | 'same-restarted'
  | 'same-not-started'
  | 'same-quit'
  | `failed: ${string}`;

const SAID: Record<string, string> = {
  none: 'not in this version\'s package (the icon in place, if any, is left as it is)',
  same: 'in place, the same as this version\'s',
  placed: 'put in place and started',
  reloaded: 'its service file changed: loaded again, which started it',
  'replaced-restarted': 'replaced by this version\'s and started again',
  'replaced-not-running': 'replaced by this version\'s; not running (quit by the owner), it starts at the next login',
  'replaced-not-started': 'replaced by this version\'s, but it did not stay up after two starts; it starts at the next login',
  'same-restarted': 'in place; it had closed by itself (not quit by the owner): started again',
  'same-not-started': 'in place; it had closed by itself, and it did not stay up after two starts; it starts at the next login',
  'same-quit': 'in place; not running (quit by the owner), it starts at the next login',
};

/** Every file of a bundle, by its path inside it and its bytes: "the same icon" is the same files. */
function fingerprint(dir: string): string | null {
  if (!fs.existsSync(path.join(dir, EXEC))) return null;
  const h = crypto.createHash('sha256');
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      h.update(`${path.relative(dir, p)}\0`);
      if (e.isDirectory()) walk(p);
      else if (e.isSymbolicLink()) h.update(fs.readlinkSync(p));
      else h.update(fs.readFileSync(p));
    }
  };
  walk(dir);
  return h.digest('hex');
}

/** Written beside the file, flushed, then moved over it: launchd never reads a half-written file. */
function writeWhole(file: string, text: string) {
  const draft = `${file}.new`;
  fs.rmSync(draft, { force: true });
  const fd = fs.openSync(draft, 'wx', 0o644);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(draft, file);
}

/**
 * How launchd says the icon last ended, from `launchctl print`: its runs, last exit code, and the signal that ended it,
 * in launchd's own words (letters, digits and plain punctuation only). Null when it says none of them.
 */
export function launchdEnd(out: string): string | null {
  const pick = (re: RegExp) => re.exec(out)?.[1]?.trim().replace(/[^\w .:()/-]/g, '').slice(0, 60);
  const parts = [
    ['runs', pick(/^\s*runs = (.+)$/m)],
    ['last exit code', pick(/^\s*last exit code = (.+)$/m)],
    ['last terminating signal', pick(/^\s*last terminating signal = (.+)$/m)],
  ].filter(([, v]) => v);
  return parts.length ? parts.map(([k, v]) => `${k} ${v}`).join(', ') : null;
}

export class MenuBar {
  /** The one Core runs (State now reads it); none in tests and off the Mac. */
  static instance: MenuBar | null = null;
  private last: { outcome: MenuBarOutcome; at: number; launchd?: string } | null = null;
  /** What launchd said of the icon at the last look: how it last ended (for an icon that does not stay up). */
  private launchdSaid: string | null = null;
  private flight: Promise<MenuBarOutcome> | null = null;

  constructor(private mac: MenuBarMac) {}

  /** For State now: what the last start did with the icon, and when. */
  said(): { state: string; since: string } | null {
    if (!this.last) return null;
    const o = this.last.outcome;
    const words = o.startsWith('failed: ') ? `could not be put in place: ${o.slice(8)}` : SAID[o];
    return { state: this.last.launchd ? `${words} (launchd: ${this.last.launchd})` : words, since: new Date(this.last.at).toISOString() };
  }

  /** One run at a time (rule 4): a second ask joins the first. Never throws. */
  sync(): Promise<MenuBarOutcome> {
    if (!this.flight) {
      this.flight = this.run()
        .catch((err): MenuBarOutcome => `failed: ${err instanceof Error ? err.message : String(err)}`)
        .then((outcome) => {
          // Why an icon did not stay up, in launchd's own words (1 December 2026: it died at once, its log empty).
          const launchd = /not-started$/.test(outcome) && this.launchdSaid ? this.launchdSaid : undefined;
          this.last = { outcome, at: this.mac.now(), ...(launchd ? { launchd } : {}) };
          return outcome;
        });
    }
    return this.flight;
  }

  private async run(): Promise<MenuBarOutcome> {
    const m = this.mac;
    const want = fingerprint(m.bundled);
    if (!want) return 'none';
    const apps = path.join(m.home, 'Applications');
    const installed = path.join(apps, MENU_APP);
    const draft = `${installed}.new`;
    const old = `${installed}.old`;
    // Left by a start cut off in the middle of a replace: the icon in place (if any) is whole, these are not.
    fs.rmSync(draft, { recursive: true, force: true });
    fs.rmSync(old, { recursive: true, force: true });

    let replaced = false;
    if (fingerprint(installed) !== want) {
      // ~/Applications is on the Mac's own disk: a plain folder is safe to make there.
      fs.mkdirSync(apps, { recursive: true });
      fs.cpSync(m.bundled, draft, { recursive: true, verbatimSymlinks: true });
      await m.unquarantine(draft);
      if (fingerprint(draft) !== want) throw new Error('the copy of the icon is not whole');
      // Moved, never written into: a running icon keeps its own files, and macOS never sees a signed program change.
      if (fs.existsSync(installed)) fs.renameSync(installed, old);
      fs.renameSync(draft, installed);
      fs.rmSync(old, { recursive: true, force: true });
      replaced = true;
    }

    const agents = path.join(m.home, 'Library', 'LaunchAgents');
    const file = path.join(agents, `${MENU_LABEL}.plist`);
    const text = menuPlist(installed, m.port, path.join(m.home, 'Library', 'Logs', 'CineHarbor'));
    let before: string | null = null;
    try {
      before = fs.readFileSync(file, 'utf8');
    } catch {}
    if (before !== text) {
      fs.mkdirSync(agents, { recursive: true });
      fs.mkdirSync(path.join(m.home, 'Library', 'Logs', 'CineHarbor'), { recursive: true });
      writeWhole(file, text);
    }

    const domain = `gui/${m.uid}`;
    const service = `${domain}/${MENU_LABEL}`;
    const look = async (): Promise<'not loaded' | 'running' | 'stopped'> => {
      const r = await m.launchctl(['print', service]);
      if (r.code === 113) return 'not loaded';
      // Any other refusal says nothing about the icon (rule 6): nothing is started on it.
      if (r.code !== 0) throw new Error(`launchctl print ended with ${r.code}: ${r.out.trim().split('\n').pop() ?? ''}`);
      this.launchdSaid = launchdEnd(r.out);
      // launchd's job is `open`, which ends at once: the icon runs when its own program does. Not known: nothing is
      // started on it (rule 6).
      const runs = await m.iconRuns();
      if (runs === null) throw new Error('could not tell whether the icon runs');
      return runs ? 'running' : 'stopped';
    };
    const bootstrap = async () => {
      // launchd may still be letting go of the service just booted out ("Input/output error"): a few tries.
      for (let i = 1; ; i++) {
        const r = await m.launchctl(['bootstrap', domain, file]);
        if (r.code === 0) return;
        if (i >= 3) throw new Error(`launchctl bootstrap ended with ${r.code}: ${r.out.trim().split('\n').pop() ?? ''}`);
        await m.wait(2_000);
      }
    };

    const now = await look();
    if (now === 'not loaded') {
      await bootstrap();
      return 'placed';
    }
    if (before !== null && before !== text) {
      await m.launchctl(['bootout', service]);
      for (let i = 0; i < 20 && (await look()) !== 'not loaded'; i++) await m.wait(500);
      await bootstrap();
      return 'reloaded';
    }
    if (!replaced && now === 'running') return 'same';
    // The owner's quit is the owner's: an icon that is not running is started again only when it left no quit mark.
    if (now !== 'running' && fs.existsSync(menuQuitMark(m.home))) return replaced ? 'replaced-not-running' : 'same-quit';
    // Right after a login launchd starts the icon itself (RunAtLoad), a moment after Core: looked at again first.
    if (now !== 'running') {
      await m.wait(5_000);
      if ((await look()) === 'running') return replaced ? 'replaced-restarted' : 'same';
    }
    // A new icon may find the old one still closing, take it for a second copy and quit (30 November 2026: the icon
    // was gone after an update). It is looked at again a few seconds later, and started once more if it is not up.
    for (let i = 1; ; i++) {
      // A start that fails or hangs (1 December 2026, right after the Mac started: "launchctl kickstart: Command
      // failed") tells nothing by itself: the look after it says whether the icon is up.
      await m.launchctl(['kickstart', '-k', service]).catch(() => null);
      await m.wait(4_000);
      if ((await look()) === 'running') return replaced ? 'replaced-restarted' : 'same-restarted';
      if (i >= 2) return replaced ? 'replaced-not-started' : 'same-not-started';
    }
  }
}

export type MenuLevel = 'ok' | 'look';
export interface MenuAnswer {
  level: MenuLevel;
  lang: 'he' | 'en';
  /** One status line in plain words. */
  line: string;
  /** `off`: sending reports is not set up (no menu item); `sending`: one is on its way. */
  report: 'off' | 'ready' | 'sending';
  /** How the last report went, for ten minutes after it ended. */
  reportLine: string | null;
}

const WORDS = {
  he: {
    ok: 'הכול עובד',
    one: 'דבר אחד דורש תשומת לב',
    many: (n: number) => `${n} דברים דורשים תשומת לב`,
    setup: 'ההתקנה עוד לא הסתיימה',
    checking: 'פועל (הבדיקה עוד לא הסתיימה)',
    sent: (t: string) => `הדוח נשלח ב-${t}`,
    failed: 'הדוח לא נשלח. נסו שוב בעוד כמה דקות',
    handedOver: 'השרת עבר למחשב אחר. פתחו את האתר לפרטים',
  },
  en: {
    ok: 'Everything works',
    one: 'One thing needs a look',
    many: (n: number) => `${n} things need a look`,
    setup: 'Setup is not finished',
    checking: 'Running (still checking)',
    sent: (t: string) => `Report sent at ${t}`,
    failed: 'The report was not sent. Try again in a few minutes',
    handedOver: 'CineHarbor now runs on another computer. Open it for details',
  },
};

const REPORT_SAID_MS = 10 * 60_000;

/**
 * What the icon shows: Home's own health items (`buildHealth`), counted. `items` null: the check did not answer in
 * time, which is not a problem of its own.
 */
export function menuBarAnswer(d: {
  items: { id: string; level: string }[] | null;
  lang: string;
  setupComplete: boolean;
  report: { configured: boolean; sending: { state: string; finishedAt?: number } | null };
  now: number;
}): MenuAnswer {
  const lang = d.lang === 'en' ? 'en' : 'he';
  const w = WORDS[lang];
  const bad = d.items ? d.items.filter((i) => i.id !== 'notKnown' && (i.level === 'warn' || i.level === 'error')).length : 0;
  const [level, line]: [MenuLevel, string] = !d.setupComplete ? ['look', w.setup] : !d.items ? ['ok', w.checking] : bad === 0 ? ['ok', w.ok] : ['look', bad === 1 ? w.one : w.many(bad)];
  const s = d.report.sending;
  const ended = s && s.finishedAt && d.now - s.finishedAt < REPORT_SAID_MS ? s : null;
  const hhmm = ended ? ((t) => `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`)(new Date(ended.finishedAt!)) : '';
  return {
    level,
    lang,
    line,
    report: !d.report.configured ? 'off' : s?.state === 'sending' ? 'sending' : 'ready',
    reportLine: !ended ? null : ended.state === 'sent' ? w.sent(hhmm) : ended.state === 'failed' ? w.failed : null,
  };
}

/** The handed-over page's answer (system/handedover.ts): this Mac no longer runs CineHarbor. */
export function menuBarHandedOver(lang: string): MenuAnswer {
  const l = lang === 'en' ? 'en' : 'he';
  return { level: 'look', lang: l, line: WORDS[l].handedOver, report: 'off', reportLine: null };
}
