/**
 * The library's other disks now, by slug (set by `registerLibraryDisks` in notify/imports.ts, read on every call so a
 * disk added or taken out counts at once). A module of its own, with no imports, so the category test can ask it.
 */
let slugs: () => string[] = () => [];
export const setListedDisks = (get: () => string[]) => void (slugs = get);
export const listedDiskSlugs = (): string[] => slugs();

/**
 * Stage (b) of the disk placement (docs 6.25): a disk whose own clients take a title's downloads now (stage (b) on, the
 * kill switch off, its downloads on or closed, its clients not parked). Set by server.ts; until then none.
 */
let takesTitles: (slug: string) => boolean = () => false;
export const setDiskTakesTitles = (fn: (slug: string) => boolean) => void (takesTitles = fn);
export const diskTakesTitles = (slug: string): boolean => takesTitles(slug);
