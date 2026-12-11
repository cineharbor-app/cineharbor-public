// The private sites' part of the calm install's answers. Each site installed in this build keeps its own in its folder
// (tools/shots/sites/<name>/fixtures.mjs, the same folder as its states): its health items, its indexer in the list, its
// cards' answers, and the words its downloads carry (a release's group, its indexer's name). The public copy has no site
// folder: nothing is added, and the rows that stand for a private site's download carry neutral made-up words.
import fs from 'node:fs';

const dir = new URL('../sites/', import.meta.url);
const names = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && fs.existsSync(new URL(`${d.name}/fixtures.mjs`, dir))).map((d) => d.name).sort() : [];
/** Each installed site's fixtures, in the order of their folders' names. */
export const SITES = await Promise.all(names.map(async (n) => (await import(new URL(`${n}/fixtures.mjs`, dir).href)).default));

/** The first site's words on its downloads (a release group, an indexer), or neutral ones with no site. */
export const SITE_TAG = SITES[0]?.tag ?? 'PrivateGroup';
export const SITE_INDEXER = SITES[0]?.indexer ?? 'Private Site';

/** The health items the sites add to the calm install, after the shared ones. */
export const siteHealth = () => SITES.flatMap((s) => s.health?.() ?? []);
/** The sites' indexers at the top of the search engine's list. */
export const siteIndexers = () => SITES.flatMap((s) => s.indexers?.() ?? []);
/** The sites' answers among Home's ({ lang, now }). */
export const siteHome = (ctx) => Object.assign({}, ...SITES.map((s) => s.home?.(ctx) ?? {}));
/** The sites' answers among Settings' ({ lang, now }). */
export const siteSettings = (ctx) => Object.assign({}, ...SITES.map((s) => s.settings?.(ctx) ?? {}));
/** The move to a new Mac's torrent check: the site's own code for its torrents missing, and its counts (none: neither). */
export const siteMove = SITES[0]?.move ?? { missingCode: null, counts: () => ({}) };
