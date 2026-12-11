import type { PlexClient } from '../plex/plex.ts';

/** The episode after this one (across seasons, specials left out), or null at the end of what is in the library. */
export function nextInOrder(list: { ratingKey: string; parentIndex?: number; index?: number }[], ratingKey: string): string | null {
  const sorted = [...list].filter((e) => (e.parentIndex ?? 0) > 0).sort((a, b) => (a.parentIndex ?? 0) - (b.parentIndex ?? 0) || (a.index ?? 0) - (b.index ?? 0));
  const i = sorted.findIndex((e) => e.ratingKey === ratingKey);
  return i >= 0 && i + 1 < sorted.length ? sorted[i + 1].ratingKey : null;
}

/** The episode before this one (across seasons, specials left out), or null at the start. */
export function prevInOrder(list: { ratingKey: string; parentIndex?: number; index?: number }[], ratingKey: string): string | null {
  const sorted = [...list].filter((e) => (e.parentIndex ?? 0) > 0).sort((a, b) => (a.parentIndex ?? 0) - (b.parentIndex ?? 0) || (a.index ?? 0) - (b.index ?? 0));
  const i = sorted.findIndex((e) => e.ratingKey === ratingKey);
  return i > 0 ? sorted[i - 1].ratingKey : null;
}

/** The next episode of the show this episode belongs to (null for a movie or the last episode). */
export async function nextEpisodeKey(plex: PlexClient, ratingKey: string): Promise<string | null> {
  const r = await plex.raw<{ MediaContainer: { Metadata?: { type?: string; grandparentRatingKey?: string | number }[] } }>(`/library/metadata/${ratingKey}`).catch(() => null);
  const m = r?.MediaContainer.Metadata?.[0];
  if (m?.type !== 'episode' || m.grandparentRatingKey == null) return null;
  const all = await plex.raw<{ MediaContainer: { Metadata?: { ratingKey: string | number; parentIndex?: number; index?: number }[] } }>(`/library/metadata/${m.grandparentRatingKey}/allLeaves`).catch(() => null);
  if (!all) return null;
  return nextInOrder((all.MediaContainer.Metadata ?? []).map((e) => ({ ...e, ratingKey: String(e.ratingKey) })), ratingKey);
}

/**
 * The episode played to its end and the TV stopped by itself: the next one may start by itself. A stop
 * with the TV's own remote in the credits looks the same to us (nothing playing any more), so it is told
 * by the pace: at the last reading it was playing, and going on like that it would have reached the end
 * (within 20 s) by the time the TV first said nothing was playing. When that cannot be told, it counts
 * as a stop: no next episode, rather than one nobody asked for.
 */
export const endedNaturally = (last: { state: string; time: number; duration: number; at: number }, stoppedAt: number) =>
  last.state === 'playing' && last.duration > 0 && last.duration - (last.time + Math.max(0, stoppedAt - last.at)) < 20_000;
