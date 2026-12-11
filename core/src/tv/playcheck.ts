/**
 * Before a play: is this title AV1, on a TV that is known not to play AV1 as it is (tv/av1lesson.ts)? The page
 * asks this beside the Watch on TV buttons and shows one quiet line. It reads only, stores nothing, and is never
 * part of the play itself: a play is not refused, changed or delayed by it.
 *
 * Plex is asked only when some TV of the list is known not to play AV1 (else there is nothing to warn about), and
 * then one thing: the item's own details, kept for ten minutes. Plex did not answer: `unknown`, and the page shows
 * nothing (rule 6: no warning from a failed read, and no "all is well" either).
 */
import { tvLessons } from './av1lesson.ts';

export type PlayCheck = {
  /** Every TV of the list a Plex player is linked to, by its id in the TV list, with what is known about it. */
  tvs: { tv: string; plays: 'no' | 'yes' | 'unknown' }[];
  /** The version Plex would play (the first) is AV1. Absent: not asked (no TV is known not to play it), or not known. */
  av1?: boolean;
  /** The item has another version that is not AV1 (which one a TV would get is then not known here). */
  other?: boolean;
  /** A film whose picture Plex says is 4K (the line then speaks of a 4K film). */
  film4k?: true;
  /** Plex did not answer, or does not list the item. */
  unknown?: true;
};
type Item = { type?: string; Media?: object[] } | null;
type Reader = { get: <T>(key: string) => T | null };

const KEEP_MS = 10 * 60_000;
const kept = new Map<string, { codecs: string[]; film4k: boolean; at: number }>();
export const forgetPlayChecks = () => kept.clear();

export async function playCheck(state: Reader, plex: { readItem: (key: string) => Promise<Item> }, key: string | (() => Promise<string | null>), now = Date.now()): Promise<PlayCheck> {
  const tvs = tvLessons(state, now).map((x) => ({ tv: `lg:${x.tv.id}`, plays: x.plays ?? ('unknown' as const) }));
  if (!tvs.some((t) => t.plays === 'no')) return { tvs };
  try {
    const k = typeof key === 'string' ? key : await key();
    if (!k) return { tvs, unknown: true };
    let c = kept.get(k);
    if (!c || now - c.at >= KEEP_MS) {
      const item = await plex.readItem(k);
      const codecs = (item?.Media ?? []).map((m) => (m as { videoCodec?: unknown }).videoCodec).map((c) => (typeof c === 'string' ? c.trim().toLowerCase() : ''));
      // No version listed, or one whose format Plex does not say: not known.
      if (!codecs.length || codecs.some((x) => !x)) return { tvs, unknown: true };
      const first = item?.Media?.[0] as { videoResolution?: unknown } | undefined;
      c = { codecs, film4k: item?.type === 'movie' && typeof first?.videoResolution === 'string' && /^4k$/i.test(first.videoResolution), at: now };
      kept.set(k, c);
      if (kept.size > 100) kept.delete(kept.keys().next().value!);
    }
    return { tvs, av1: c.codecs[0] === 'av1', other: c.codecs.some((x) => x !== 'av1'), ...(c.film4k ? { film4k: true as const } : {}) };
  } catch {
    return { tvs, unknown: true };
  }
}
