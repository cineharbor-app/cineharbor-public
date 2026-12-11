/**
 * When the owner last moved a title to another disk (docs 6.25, design 3.5.4 step 2; the plan's B4). The engines keep a
 * search's results for 30 minutes with the title's tags as they were then, and a grab through the release list sends it
 * to the client those old tags chose (the old disk's). So Core refuses its own release grab of a title moved in the last
 * 30 minutes, and asks the engine to search it again instead (a fresh search carries the new tag).
 */
import type { StateStore } from '../discovery/candidates.ts';

export const MOVED_KEY = 'placement.movedAt';
/** How long the engines keep a search's results (Sonarr's and Radarr's release cache). */
export const RELEASE_CACHE_MS = 30 * 60_000;
type Kind = 'movie' | 'tv';
const key = (kind: Kind, id: number) => `${kind}:${id}`;

/** Saved before the engine is asked to move (rule 1); older than a day is forgotten. */
export function noteMoved(state: Pick<StateStore, 'get' | 'set'>, kind: Kind, ids: number[], now = Date.now()): void {
  const all = Object.fromEntries(Object.entries(state.get<Record<string, number>>(MOVED_KEY) ?? {}).filter(([, at]) => now - at < 86_400_000));
  for (const id of ids) all[key(kind, id)] = now;
  state.set(MOVED_KEY, all);
}

/** Moved in the last 30 minutes: a release found before that may carry the old disk's tag. */
export function movedLately(state: Pick<StateStore, 'get'>, kind: Kind, id: number | null | undefined, now = Date.now()): boolean {
  if (id == null) return false;
  const at = state.get<Record<string, number>>(MOVED_KEY)?.[key(kind, id)];
  return at != null && now - at < RELEASE_CACHE_MS;
}

/** Any title of this kind moved lately (a cheap look before asking an engine which show an episode is of). */
export function anyMovedLately(state: Pick<StateStore, 'get'>, kind: Kind, now = Date.now()): boolean {
  return Object.entries(state.get<Record<string, number>>(MOVED_KEY) ?? {}).some(([k, at]) => k.startsWith(`${kind}:`) && now - at < RELEASE_CACHE_MS);
}
