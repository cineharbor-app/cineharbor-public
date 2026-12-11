/**
 * Whether a run of "Put each file in its own episode" from the library's files (engines/placeseason.ts) is open: its
 * files may be in a holding folder, and an import of the shows engine may be on its way. Read by every machine that
 * would move the same files meanwhile (a pack's placement, a library copy, a move of items or of a whole disk), which
 * then refuse with `season_place_running`. Its own small file: those machines must not load the run's code.
 */
export const SEASON_PLACE_KEY = 'library.seasonPlace';
type Run = { seriesId?: number; phase?: string };
const open = (r: Run) => r.phase === 'moving' || r.phase === 'sending' || r.phase === 'sent';
export function seasonPlaceOpen(get: <T>(key: string) => T | null, seriesId?: number): boolean {
  const runs = get<Run[]>(SEASON_PLACE_KEY);
  return Array.isArray(runs) && runs.some((r) => open(r) && (seriesId == null || r.seriesId === seriesId));
}
