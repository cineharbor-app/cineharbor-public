/**
 * The categories the engines download in (docs "Downloads per disk"). Main's are `tv` and `movies` (Sonarr's and
 * Radarr's untagged client); a library disk whose downloads are not off gets its own pair, `tv-<slug>` and
 * `movies-<slug>`, for the engines' client of that disk. Every machine that follows the engines' downloads (the stuck
 * machine, the cleaner, the stuck limit, pause, the health card) asks this one test, so a disk's downloads are followed
 * exactly like Main's. Core's own categories all start with `cineharbor-` and never match: a slug never makes one.
 */
import { listedDiskSlugs } from './disklist.ts';

/** A disk's slug in a category name: lower case letters, digits and dashes (`librarydisks.ts` makes them so). */
const SLUG = '[a-z0-9][a-z0-9-]*';
const ENGINE = new RegExp(`^(tv|movies)(-${SLUG})?$`);

/**
 * True for `tv`, `movies`, and `tv-<slug>`, `movies-<slug>` of a disk listed in the library now: a category of that shape
 * that is no disk's (somebody's own `tv-hd`, a disk taken out of the library) is not the engines' and is left alone.
 */
export function isEngineCategory(c: string | null | undefined): boolean {
  const m = c ? ENGINE.exec(c) : null;
  if (!m) return false;
  return !m[2] || listedDiskSlugs().includes(m[2].slice(1));
}

/** The engine's kind a category belongs to (`tv`… → Sonarr, `movies`… → Radarr), null for any other. */
export function engineKindOf(c: string | null | undefined): 'tv' | 'movie' | null {
  if (!isEngineCategory(c)) return null;
  return c!.startsWith('movies') ? 'movie' : 'tv';
}

/** The category of an engine's client: Main's (no slug) or a disk's. */
export function engineCategory(kind: 'tv' | 'movie', slug?: string | null): string {
  const base = kind === 'movie' ? 'movies' : 'tv';
  return slug ? `${base}-${slug}` : base;
}

/** The disk's slug of an engine category (`null` for Main's own `tv`/`movies`, and for any other category). */
export function slugOfCategory(c: string | null | undefined): string | null {
  const m = isEngineCategory(c) ? /^(?:tv|movies)-(.+)$/.exec(c!) : null;
  return m ? m[1] : null;
}
