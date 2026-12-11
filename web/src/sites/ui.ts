import { installedUi } from './installedui.ts';
import type { SiteUi } from './siteui.ts';

/**
 * The installed private sites' parts of the screens: none in the public copy. Each is shown where a site's own was before
 * the split, one after the other in the list's order. Apart from sites/index.ts because these are React components: the
 * words and plain helpers there are also read outside a browser.
 */
export const siteUis: readonly SiteUi[] = installedUi;
