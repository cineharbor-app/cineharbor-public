import type { ArrClient } from './arr.ts';

/**
 * "Stop looking for this episode" / "Look for it again" on a missing episode of a show's page (Nov 28). A season can be
 * numbered by the shows engine with one more episode than the release and Plex count (a two-part pilot as E01 and E02):
 * every file is in the library and Plex shows each episode rightly, but the engine's last episode stays "Missing" for
 * ever and is searched for at every round. Not followed, the engine leaves it, and so do CineHarbor's own searches
 * (`followedOnly`).
 *
 * The engine's own flag is the only record: nothing is kept in Core, so a second tap or another device sends the same
 * change again, which is harmless. An engine that did not take the change has told nothing (rule 6): it is said so.
 */
export const FOLLOW_MS = 20_000;

export type FollowAnswer = { ok: true; followed: boolean; episodeIds: number[] } | { ok: false; why: 'engine_silent' };

export async function setFollowed(sonarr: Pick<ArrClient, 'put'>, episodeIds: number[], followed: boolean, log: (m: string) => void = () => {}): Promise<FollowAnswer> {
  const ids = [...new Set(episodeIds)];
  const done = await sonarr.put('/episode/monitor', { episodeIds: ids, monitored: followed }, FOLLOW_MS).then(
    () => true,
    (err: unknown) => {
      log(`Episode ${followed ? 'followed again' : 'no longer followed'}: the shows engine did not take it (${err instanceof Error ? err.message : String(err)})`);
      return false;
    },
  );
  if (!done) return { ok: false, why: 'engine_silent' };
  log(`Episode(s) ${ids.join(', ')} ${followed ? 'followed again' : 'no longer followed'} (the owner's tap)`);
  return { ok: true, followed, episodeIds: ids };
}

/**
 * Of the episodes CineHarbor would search for by itself, those still followed: one the owner stopped looking for (or
 * that the engine does not follow) is left alone. An episode not in the list read is kept: not known is not "stopped".
 */
export function followedOnly(ids: number[], episodes: { id: number; monitored?: boolean }[]): number[] {
  return ids.filter((id) => episodes.find((e) => e.id === id)?.monitored !== false);
}
