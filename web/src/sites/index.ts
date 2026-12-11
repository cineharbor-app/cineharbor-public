import { installed } from './installed.ts';
import type { SiteWeb } from './site.ts';

/**
 * The private sites installed in this build: none in the public copy, one in the owner's today, maybe more later. Shared
 * code asks here, never a site's folder, and never assumes there is one site: the helpers answer over the list, and one
 * site in particular is asked for by id.
 */
export let sites: readonly SiteWeb[] = installed;

/**
 * For a test: these made-up sites (none: `[]`) in place of the installed ones until the returned function is called. The
 * words are merged once, when the dictionaries load, and do not follow.
 */
export function useSitesForTest(list: readonly SiteWeb[]): () => void {
  const before = sites;
  sites = list;
  return () => void (sites = before);
}

/** One installed site, by its id (its folder's name); null when this build does not have it. */
export const siteById = (id: string): SiteWeb | null => sites.find((s) => s.id === id) ?? null;

/** The installed site a release's or a download's indexer belongs to; null: a public one. */
export const siteOfIndexer = (name: string): SiteWeb | null => sites.find((s) => s.indexer(name)) ?? null;

/** A release's or a download's indexer is an installed site's. */
export const siteIndexer = (name: string): boolean => !!siteOfIndexer(name);
