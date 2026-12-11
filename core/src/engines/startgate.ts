/**
 * The start gate's memory (docs 6.25): what the gate held lately, for State now. Every start and recheck of a torrent
 * asks the gate (`QbitClient.startTorrents`/`recheck`); a hash held is kept here with why, until a later start of it
 * goes through (or a week passes). The owners of the starts keep their own intents: this is only what State now reads.
 */
import type { StateStore } from '../discovery/candidates.ts';
import type { StartResult } from './qbittorrent.ts';

export const GATE_KEY = 'downloads.startHeld';
const KEEP_MS = 7 * 24 * 3_600_000;
const MOST = 200;

export type GateHeld = Record<string, { why: 'disk-away' | 'unknown-disk' | 'low-space' | 'unknown'; at: number; what: 'start' | 'recheck' }>;

/** Writes what one call of the gate did: held hashes in, started ones out. Nothing written when nothing changes. */
export function noteGate(state: Pick<StateStore, 'get' | 'set'>, r: StartResult, what: 'start' | 'recheck', now = Date.now()): void {
  const rec = state.get<GateHeld>(GATE_KEY) ?? {};
  let changed = false;
  for (const h of r.done) {
    if (rec[h.toLowerCase()]) {
      delete rec[h.toLowerCase()];
      changed = true;
    }
  }
  for (const x of r.held) {
    rec[x.hash.toLowerCase()] = { why: x.why, at: now, what };
    changed = true;
  }
  for (const [h, x] of Object.entries(rec)) {
    if (now - x.at > KEEP_MS) {
      delete rec[h];
      changed = true;
    }
  }
  if (!changed) return;
  const kept = Object.entries(rec)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MOST);
  state.set(GATE_KEY, Object.fromEntries(kept));
}

/**
 * State now: what the gate held in the last week (no line when nothing: a quiet system has none). A torrent saved on no
 * library disk that takes downloads is `!!`.
 */
export function startGateLine(get: <T>(key: string) => T | null, now: number): { machine: string; state: string; since?: string; broken: string[] } | null {
  const rec = Object.entries(get<GateHeld>(GATE_KEY) ?? {}).filter(([, x]) => now - x.at <= KEEP_MS);
  if (!rec.length) return null;
  const by = (w: string) => rec.filter(([, x]) => x.why === w);
  const counts = ['disk-away', 'unknown-disk', 'low-space', 'unknown'].map((w) => [w, by(w).length] as const).filter(([, n]) => n > 0);
  const broken = by('unknown-disk').map(([h, x]) => `a torrent (${h.slice(0, 8)}) saved on no library disk that takes downloads was not ${x.what === 'start' ? 'started' : 'rechecked'} (its owner keeps it)`);
  return {
    machine: 'Start gate',
    state: `held lately: ${counts.map(([w, n]) => `${n} ${w}`).join(', ')}`,
    since: new Date(Math.min(...rec.map(([, x]) => x.at))).toISOString(),
    broken,
  };
}
