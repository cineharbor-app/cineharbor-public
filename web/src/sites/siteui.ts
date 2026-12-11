import type { ComponentType } from 'react';

/**
 * A private site's parts of the shared screens, each shown where the site's own was before
 * the split. Its words and plain helpers are in `SiteWeb` (site.ts).
 */
export interface SiteUi {
  /** Its folder's name, the same as its `SiteWeb`'s id. */
  id: string;
  /** Settings → torrent sites: the site's own panels, under the public list. */
  IndexersSection: ComponentType;
  /** A title's page: search the site and take a release by hand (a film, or an episode of a show). */
  TitleSearch: ComponentType<TitleSearchProps>;
  /** A show's page, "Download whole seasons": the site's own section, above the public sites'. */
  PacksSection: ComponentType<{ query: string; year?: number; seriesId: number; onGrabbed?: () => void }>;
  /** Home: what the site keeps there (its downloads planned for later). */
  HomeExtras: ComponentType;
}

export interface TitleSearchProps {
  kind: 'tv' | 'movie';
  query: string;
  year?: number;
  season?: number;
  episode?: number;
  onGrabbed?: () => void;
  /** An episode's row: a pack already in the download program may have its file (core/src/engines/bringfrom.ts). */
  bring?: { seriesId: number; episodeId: number; onDone?: () => void };
}
