/**
 * The Mac's own internet, asked from Core itself, outside the engines' host (OrbStack). On 1 December 2026 the access
 * from outside home and the VPN both lost the internet for a few minutes at once, and the report could not tell whether
 * the house lost it or only OrbStack's network did. Every minute Core asks two public addresses, each with five seconds:
 * one by its number (does the Mac reach the internet at all) and one by its name (do names resolve). A failed minute
 * starts a stretch; the first minute both answer ends it. The stretches are saved (the last 20), so a restart keeps them.
 * Any answer at all counts (the status is not read): only "no answer" is a failure.
 */

export const MACNET_KEY = 'mac.net';
export const MACNET_EVERY_MS = 60_000;
export const MACNET_LIMIT_MS = 5_000;
export const MACNET_KEPT = 20;
/** Cloudflare by its number (no name to resolve), and Apple's own check page by its name. */
export const BY_NUMBER = 'https://1.1.1.1/cdn-cgi/trace';
export const BY_NAME = 'https://www.apple.com/library/test/success.html';

export interface NetStretch {
  from: number;
  to?: number;
  /** Which failed during the stretch: the address by number (no internet), the one by name (names only), or both. */
  number: boolean;
  name: boolean;
}
export interface MacNetRecord {
  stretches: NetStretch[];
  lastLook?: number;
}

export interface MacNetDeps {
  get: <T>(k: string) => T | null;
  set: (k: string, v: unknown) => void;
  /** Whether the address answered at all within the limit. */
  answers: (url: string, limitMs: number) => Promise<boolean>;
  now?: () => number;
}

export class MacNet {
  private flight: Promise<void> | null = null;
  constructor(private d: MacNetDeps) {}

  record(): MacNetRecord {
    const r = this.d.get<MacNetRecord>(MACNET_KEY);
    return r && Array.isArray(r.stretches) ? r : { stretches: [] };
  }

  /** One look (one at a time: a slow one is not doubled). */
  look(): Promise<void> {
    this.flight ??= this.run().finally(() => (this.flight = null));
    return this.flight;
  }

  private async run(): Promise<void> {
    const [number, name] = await Promise.all([this.d.answers(BY_NUMBER, MACNET_LIMIT_MS).catch(() => false), this.d.answers(BY_NAME, MACNET_LIMIT_MS).catch(() => false)]);
    const now = (this.d.now ?? Date.now)();
    // Re-read after the wait (rule 3).
    const r = this.record();
    const list = [...r.stretches];
    const open = list.length && list[list.length - 1].to === undefined ? list[list.length - 1] : null;
    if (number && name) {
      if (open) list[list.length - 1] = { ...open, to: now };
    } else if (open) list[list.length - 1] = { ...open, number: open.number || !number, name: open.name || !name };
    else list.push({ from: now, number: !number, name: !name });
    this.d.set(MACNET_KEY, { stretches: list.slice(-MACNET_KEPT), lastLook: now } satisfies MacNetRecord);
  }
}

/**
 * Whether the Mac had no internet now or in the last `windowMs` (a stretch with the address by number failing that is
 * open, or ended within the window). Names alone failing is not "no internet".
 */
export function offlineNear(r: MacNetRecord | null, now: number, windowMs = 15 * 60_000): boolean {
  return (r?.stretches ?? []).some((s) => s.number && s.from <= now && (s.to === undefined || s.to >= now - windowMs));
}

const hm = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');

/** One stretch in plain words (UTC). */
export function stretchLine(s: NetStretch, now: number): string {
  const what = s.number ? 'no internet' : 'names did not resolve (the internet answered by number)';
  const end = s.to === undefined ? `still now (${Math.round((now - s.from) / 60_000)} min)` : `${Math.max(1, Math.round((s.to - s.from) / 60_000))} min`;
  return `${hm(s.from)} UTC, ${end}: ${what}`;
}

/** State now's line: the Mac's internet now, and its last stretches without it in the last day. */
export function macNetLine(r: MacNetRecord | null, now: number): { machine: string; state: string; detail?: string } | null {
  if (!r || r.lastLook === undefined) return null;
  const list = r.stretches ?? [];
  const open = list.length && list[list.length - 1].to === undefined ? list[list.length - 1] : null;
  const day = list.filter((s) => now - (s.to ?? now) < 86_400_000);
  const state = open ? `without internet since ${hm(open.from)} UTC (as Core asks it, outside the engines' host)` : 'online (as Core asks it, outside the engines\' host)';
  return { machine: "The Mac's internet", state, detail: day.length ? `the last day: ${day.slice(-5).map((s) => stretchLine(s, now)).join('; ')}` : 'no stretch without it in the last day' };
}
