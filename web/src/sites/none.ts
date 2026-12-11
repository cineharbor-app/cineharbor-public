import type { SiteWeb } from './site.ts';

/** No private site: the public copy's registry (this file takes the place of `installed.ts` there). */
export const installed: readonly SiteWeb[] = [];
