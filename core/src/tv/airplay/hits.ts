/**
 * The requests a device made for its film under its one-time handle, in fixed words for the play's trace: each one
 * as it comes (the first few), and a count at the end. They answer the question a play that never started leaves
 * open: did the device ever reach Core at all (if not, something between them keeps it out, like the Mac's
 * firewall), or did it reach Core and get errors?
 */
import type { Hit, HitKind } from './stream.ts';

const LABEL: Record<HitKind, string> = {
  'start playlist': 'the start playlist',
  playlist: 'a playlist',
  piece: 'a piece',
  file: 'the file',
  subtitles: 'the subtitles',
  ping: "Core's self-check",
  refused: 'an address its handle does not reach',
  'from away': 'from away',
  ended: 'an ended address',
  unknown: 'an address Core never made',
};
/** The first requests of a play each get their own line; the rest are counted. */
export const HITS_TRACED = 6;

/** The device's own requests: Core's self-check is not one. */
export const asked = (hits: Hit[]) => hits.filter((h) => h.kind !== 'ping');

/** One request: what, when after `ref` (the /play or the load), Core's answer and Plex's. */
export function hitLine(who: string, h: Hit, ref: number | null, refWord: string): string {
  const when = ref === null || h.at < ref ? `before ${refWord}` : `${Math.round((h.at - ref) / 1000)} s after ${refWord}`;
  return `the ${who} asked Core: ${LABEL[h.kind]}, ${when}, answered ${h.status}${h.plex !== null ? ` (Plex ${h.plex})` : ''}`;
}

/** The first pieces a device got: their size and Plex's type (what the device's player was given to read). */
export const PIECES_TRACED = 2;
/** A media playlist's first piece, by its number: which piece the device was told to ask first. */
export const firstLine = (who: string, n: number) => `the ${who}'s first playlist begins with piece ${n}`;
export function pieceLine(who: string, h: Hit): string {
  return `the ${who} got a piece: ${h.bytes ?? 0} bytes (${h.type ?? 'type not said'})`;
}

/** The count at the end of a play: by kind, by answer, and requests under addresses that are nobody's meanwhile. */
export function hitsSummary(who: string, hits: Hit[], strays: number): string[] {
  const mine = asked(hits);
  const out: string[] = [];
  if (!mine.length) out.push(`the ${who} never asked Core for the film`);
  else {
    const kinds = new Map<string, number>();
    for (const h of mine) kinds.set(LABEL[h.kind], (kinds.get(LABEL[h.kind]) ?? 0) + 1);
    const answers = new Map<number, number>();
    for (const h of mine) answers.set(h.status, (answers.get(h.status) ?? 0) + 1);
    out.push(
      `the ${who} asked Core ${mine.length} time(s) in all: ${[...kinds].map(([k, n]) => `${k} ${n}`).join(', ')}; answers: ${[...answers]
        .sort((a, b) => a[0] - b[0])
        .map(([s, n]) => `${s} x${n}`)
        .join(', ')}${mine.some((h) => typeof h.bytes === 'number') ? `; bytes passed: ${mine.reduce((n, h) => n + (h.bytes ?? 0), 0)}` : ''}`,
    );
  }
  if (strays) out.push(`requests to Core under an address it never made, meanwhile: ${strays}`);
  return out;
}

/** When every request the device made got an error, the status it got most; else null (nothing asked, or some good). */
export function onlyErrors(hits: Hit[]): number | null {
  const mine = asked(hits);
  if (!mine.length || mine.some((h) => h.status < 400)) return null;
  const n = new Map<number, number>();
  for (const h of mine) n.set(h.status, (n.get(h.status) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0][0];
}

/** The pieces of a play by minute of the play (from `ref`): bytes passed, and the slowest piece's two times. */
function minutes(hits: Hit[], ref: number) {
  const by = new Map<number, { bytes: number; first: number; last: number }>();
  for (const h of hits) {
    if (h.kind !== 'piece') continue;
    const m = Math.floor(Math.max(0, h.at - ref) / 60_000) + 1;
    const x = by.get(m) ?? { bytes: 0, first: 0, last: -1 };
    x.bytes += h.bytes ?? 0;
    if ((h.lastMs ?? 0) > x.last) Object.assign(x, { first: h.firstMs ?? 0, last: h.lastMs ?? 0 });
    by.set(m, x);
  }
  return [...by].sort((a, b) => a[0] - b[0]);
}
const minuteWords = (m: number, x: { bytes: number; first: number; last: number }, soFar = false) => `minute ${m}${soFar ? ' so far' : ''}: ${x.bytes} bytes, slowest piece ${x.first} ms to first byte, ${x.last} ms to end`;

/**
 * The relay by minute of the play, for the count at its end (stutters while Core's log shows nothing slow): the bytes
 * of each minute, and its slowest piece from the device's request to Plex's first byte and to the piece's end. The
 * first and the slowest minutes are said one by one, at most 12 lines in all.
 */
export function relayByMinute(hits: Hit[], ref: number): string[] {
  const all = minutes(hits, ref);
  if (!all.length) return [];
  const bytes = all.map(([, x]) => x.bytes);
  const worst = all.reduce((a, b) => (b[1].last > a[1].last ? b : a));
  const shown = new Set([...all.slice(0, 5), ...[...all].sort((a, b) => b[1].last - a[1].last).slice(0, 5)].map(([m]) => m));
  return [
    `the relay by minute of the play: ${all.length} minute(s) with pieces; bytes per minute lowest ${Math.min(...bytes)}, highest ${Math.max(...bytes)}`,
    `the slowest piece: ${worst[1].first} ms to its first byte, ${worst[1].last} ms to its end, in minute ${worst[0]}`,
    ...all.filter(([m]) => shown.has(m)).map(([m, x]) => minuteWords(m, x)),
  ];
}
/** The minute of the play that `at` falls in, as far as it went: said with a stall. */
export function minuteLine(hits: Hit[], ref: number, at: number): string {
  const m = Math.floor(Math.max(0, at - ref) / 60_000) + 1;
  const x = minutes(hits.filter((h) => h.at <= at), ref).find(([n]) => n === m)?.[1];
  return x ? minuteWords(m, x, true) : `minute ${m} so far: no piece`;
}

/**
 * The device's stalls while it plays (BUFFERING after it was seen playing): each start with the film's position and
 * the time into the play, each end with how long it lasted (the first ten each), and the count at the end.
 */
export class Stalls {
  count = 0;
  ms = 0;
  private at: number | null = null;
  private played = false;
  note(state: string, positionSec: number | null, now: number, playStart: number, trace: (l: string) => void, more: () => string): void {
    const s = state.toLowerCase();
    if (s === 'playing') this.played = true;
    if (!this.played) return;
    if (s === 'buffering' && this.at === null) {
      this.at = now;
      if (++this.count <= 10) trace(`buffering began at ${Math.round(positionSec ?? 0)} s of the film, ${Math.round(Math.max(0, now - playStart) / 1000)} s into the play (${more()})`);
    } else if (s !== 'buffering' && this.at !== null) {
      const ms = now - this.at;
      this.ms += ms;
      this.at = null;
      if (this.count <= 10) trace(`buffering ended after ${ms} ms`);
    }
  }
  /** The count at the end of a play (a stall not over yet counts up to `now`). */
  summary(now: number): string | null {
    if (!this.count) return null;
    return `buffering: ${this.count} time(s), ${this.ms + (this.at !== null ? now - this.at : 0)} ms in all`;
  }
}
