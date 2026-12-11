/**
 * Whether an episode row (or a film's page) shows its Watch button: when the engine has the file, and ALSO whenever
 * Plex has an item it can play, whatever the engine says about it (missing, downloading, waiting for import, being
 * moved to another disk). The download line may show beside the button, never instead of it: on 21 November, during a
 * move, the show's page listed a watched episode as "Downloading 100%" with no way to play it, while "Recently watched"
 * played Plex's item. The owner is never sent to the Plex app as the way around. Plain, so a test can hold it.
 */
export function watchable(status: 'downloaded' | 'downloading' | 'upcoming' | 'wanted' | 'skipped', plexHas: boolean): boolean {
  return status === 'downloaded' || plexHas;
}
