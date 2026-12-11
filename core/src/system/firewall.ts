/**
 * The Mac's application firewall, read (never changed) as the normal user Core runs as: whether it is on, whether it
 * blocks all incoming connections, stealth mode, and whether Core's own program (the node binary it runs as) may take
 * incoming connections. An Apple TV or a Cast TV fetches the film from Core: a firewall that keeps Core out is the
 * likeliest reason a box never asks for it.
 *
 * Read with `socketfilterfw`'s four `--get…` questions, each with a time limit; the answer is kept a minute, and two
 * askers at once share one read. A missing tool (Linux), a failed or slow question: that part is "not known" (null),
 * never "off". Core's program is never named by its path in what is said (`describeFirewall`).
 */
import { execFile } from 'node:child_process';

export const SOCKETFILTERFW = '/usr/libexec/ApplicationFirewall/socketfilterfw';

export interface FwState {
  /** At least the on/off state was read. */
  known: boolean;
  on: boolean | null;
  blockAll: boolean | null;
  stealth: boolean | null;
  /** Core's own program: allowed in, blocked, or not in the firewall's list. */
  core: 'allowed' | 'blocked' | 'not_listed' | null;
}
export const FW_NOT_KNOWN: FwState = { known: false, on: null, blockAll: null, stealth: null, core: null };

/** Runs a program and gives its output (stdout); rejects on failure or after `limitMs`. */
export type Runner = (file: string, args: string[], limitMs: number) => Promise<string>;

const realRunner: Runner = (file, args, limitMs) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: limitMs, maxBuffer: 64 * 1024, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });

/** "enabled"/"on" or "disabled"/"off", in any of the ways macOS versions word it; null when neither. */
function onOff(text: string): boolean | null {
  const t = text.toLowerCase();
  if (/\b(disabled|is off|set to off)\b/.test(t) || /state = 0/.test(t)) return false;
  if (/\b(enabled|is on|set to on)\b/.test(t) || /state = [12]/.test(t) || /blocking all/.test(t)) return true;
  return null;
}
function program(text: string): FwState['core'] {
  const t = text.toLowerCase();
  if (/not part of the firewall|not found|no such/.test(t)) return 'not_listed';
  if (/not blocked|permitted|allowed/.test(t)) return 'allowed';
  if (/blocked/.test(t)) return 'blocked';
  return null;
}

export class FirewallReader {
  private kept: { at: number; fw: FwState } | null = null;
  private flight: Promise<FwState> | null = null;
  constructor(
    private run: Runner = realRunner,
    /** Core's own program, as the firewall lists programs. */
    private exe: string = process.execPath,
    private now: () => number = Date.now,
    private limitMs = 3000,
  ) {}

  read(): Promise<FwState> {
    if (this.kept && this.now() - this.kept.at < 60_000) return Promise.resolve(this.kept.fw);
    // One read at a time: a second asker waits for the first.
    this.flight ??= this.readNow()
      .then((fw) => {
        this.kept = { at: this.now(), fw };
        return fw;
      })
      .finally(() => (this.flight = null));
    return this.flight;
  }

  private async readNow(): Promise<FwState> {
    // The runner's own limit, and this one: a question that does not end in time is not known (rule 7).
    const ask = (args: string[]) =>
      Promise.race([this.run(SOCKETFILTERFW, args, this.limitMs).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), this.limitMs).unref?.())]);
    const state = await ask(['--getglobalstate']);
    const on = state === null ? null : onOff(state);
    // Without the state nothing else is worth saying: the tool is missing, or does not answer.
    if (on === null) return { ...FW_NOT_KNOWN };
    const blockAll = await ask(['--getblockall']);
    const stealth = await ask(['--getstealthmode']);
    const app = await ask(['--getappblocked', this.exe]);
    return { known: true, on, blockAll: blockAll === null ? null : onOff(blockAll), stealth: stealth === null ? null : onOff(stealth), core: app === null ? null : program(app) };
  }
}

/** In fixed words for a trace or the report; Core's program by that name only, never its path. */
export function describeFirewall(fw: FwState): string {
  if (!fw.known) return "the Mac's firewall: not known";
  const w = (b: boolean | null) => (b === null ? 'not known' : b ? 'on' : 'off');
  return `the Mac's firewall: ${w(fw.on)}; block-all ${w(fw.blockAll)}; stealth ${w(fw.stealth)}; Core's program: ${fw.core === null ? 'not known' : fw.core.replace('_', ' ')}`;
}

/**
 * Why a device may never have asked Core for its film, as far as the firewall tells: it keeps Core out (on, and
 * block-all, or Core's program blocked or not listed), it lets Core in, it is off, or it could not be read.
 */
export type FirewallWhy = 'firewall_blocks' | 'firewall_allows' | 'firewall_off' | 'firewall_not_known';
export function firewallWhy(fw: FwState): FirewallWhy {
  if (!fw.known || fw.on === null) return 'firewall_not_known';
  if (!fw.on) return 'firewall_off';
  if (fw.blockAll || fw.core === 'blocked' || fw.core === 'not_listed') return 'firewall_blocks';
  if (fw.core === 'allowed') return 'firewall_allows';
  return 'firewall_not_known';
}

/** The one reader of this Core (its answer kept a minute). */
export const firewall = new FirewallReader();
