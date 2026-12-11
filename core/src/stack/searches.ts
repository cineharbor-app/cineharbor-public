import type { StackManager } from './manager.ts';
import type { SettingsStore } from '../settings.ts';
import type { StateStore } from '../discovery/candidates.ts';

const HOUR = 3_600_000;

/**
 * Sonarr/Radarr search for an item only when it is added; after that they just watch new
 * releases. If nothing was available at that moment (or a site was down), the episode stayed
 * "missing" forever, and 1080p → 2160p upgrades only happened if a 4K release appeared later.
 * So we periodically ask both engines to search again:
 *   - every 3 hours: everything monitored that is still missing
 *   - every 12 hours: everything that could be upgraded (e.g. 1080p → 2160p HDR)
 */
export function startEngineSearches(stack: StackManager, settings: SettingsStore, state?: StateStore, { missingEveryMs = 3 * HOUR, upgradeEveryMs = 12 * HOUR, firstDelayMs = 10 * 60_000 } = {}) {
  const ready = async () => settings.get().setupComplete && (await stack.status()).phase === 'ready';
  // Remembered across restarts: an app update must not start a full search again each time.
  const due = (key: string, every: number) => {
    const last = state?.get<number>(key) ?? 0;
    if (Date.now() - last < every - 5 * 60_000) return false;
    state?.set(key, Date.now());
    return true;
  };
  const missing = async () => {
    if (!(await ready()) || !due('searches.missingAt', missingEveryMs)) return;
    const e = stack.engines();
    await e.sonarr.post('/command', { name: 'MissingEpisodeSearch', monitored: true }).catch(() => {});
    await e.radarr.post('/command', { name: 'MissingMoviesSearch' }).catch(() => {});
  };
  const upgrades = async () => {
    if (!(await ready()) || !due('searches.upgradesAt', upgradeEveryMs)) return;
    const e = stack.engines();
    await e.sonarr.post('/command', { name: 'CutoffUnmetEpisodeSearch', monitored: true }).catch(() => {});
    await e.radarr.post('/command', { name: 'CutoffUnmetMoviesSearch' }).catch(() => {});
  };
  const timers = [
    setTimeout(missing, firstDelayMs),
    setTimeout(upgrades, firstDelayMs + 30 * 60_000),
    setInterval(missing, missingEveryMs),
    setInterval(upgrades, upgradeEveryMs),
  ];
  return () => timers.forEach((t) => clearTimeout(t as NodeJS.Timeout));
}
