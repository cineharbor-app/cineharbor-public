import type { Discovery } from './discovery.ts';
import type { SettingsStore } from '../settings.ts';

const HOUR = 3_600_000;

/** Runs discovery shortly after start and then every 6 hours, once setup is complete. */
export function startScheduler(discovery: Discovery, settings: SettingsStore, { firstDelayMs = 2 * 60_000, intervalMs = 6 * HOUR } = {}) {
  const tick = () => {
    if (settings.get().setupComplete && discovery.tmdb()) discovery.run();
  };
  const first = setTimeout(tick, firstDelayMs);
  const every = setInterval(tick, intervalMs);
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
