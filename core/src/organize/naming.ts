import path from 'node:path';

/**
 * Fallback name parsing for files Sonarr/Radarr's own parser can't read: Plex-style folders
 * ("Show/Season 1/03 - Title.mkv"), Hebrew season/episode words, site prefixes, bracket tags.
 */

const QUALITY_TAIL =
  /\b(2160p|1080p|720p|576p|480p|4k|uhd|hdr10?\+?|dv|dovi|web[ .-]?dl|webrip|web|bluray|blu[ .-]?ray|brrip|bdrip|dvdrip|dvdscr|hdtv|hdrip|remux|x264|x265|h[ .]?264|h[ .]?265|hevc|avc|aac\d?|ac3|dts|ddp?\d?|atmos|proper|repack|extended|unrated|remastered|directors[ .]cut|imax|multi|dubbed|subbed|hebsub|heb|eng)\b.*$/i;

/** "www.site.org - Movie.Name.2010.1080p[rarbg]" → "Movie Name 2010". */
export function cleanName(raw: string): string {
  let s = raw
    .replace(/^\s*(www\.)?[a-z0-9-]+\.(com|org|net|to|tv|me|io|cc|info|xyz|lol|se)\s*[-–_]+\s*/i, '')
    .replace(/\[[^\]]*\]|\{[^}]*\}/g, ' ')
    .replace(/[._]+/g, ' ');
  s = s.replace(QUALITY_TAIL, ' ');
  return s.replace(/[()]/g, ' ').replace(/\s*-\s*$/, '').replace(/\s+/g, ' ').trim();
}

/** Splits "Name 2010" → { title: "Name", year: 2010 } (the last plausible year wins, so "2001 A Space Odyssey 1968" works). */
export function splitYear(s: string): { title: string; year: number | null } {
  const years = [...s.matchAll(/\b(19[2-9]\d|20[0-4]\d)\b/g)];
  const last = years.at(-1);
  if (!last || last.index === 0) return { title: s.trim(), year: null };
  return { title: s.slice(0, last.index).replace(/[\s-]+$/, '').trim(), year: Number(last[1]) };
}

/** Title candidates to try for a movie, best first (file name, then folder name). */
export function movieCandidates(p: string): { title: string; year: number | null }[] {
  const file = path.basename(p, path.extname(p));
  const parent = path.basename(path.dirname(p));
  const out: { title: string; year: number | null }[] = [];
  const seen = new Set<string>();
  for (const raw of [file, parent]) {
    const c = splitYear(cleanName(raw));
    if (c.title.length < 2 || /^(movie|video|film|cd ?\d|disc ?\d|part ?\d|\d+)$/i.test(c.title)) continue;
    const key = `${c.title.toLowerCase()}|${c.year ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

const SEASON_DIR = /^(?:season|series|s|עונה)[ ._-]*(\d{1,2})$/i;
const SPECIALS_DIR = /^(specials?|extras?)$/i;

/** Season/episode/show from the path when the file name itself isn't a standard release name. */
export function tvFromPath(p: string): { show: string; season: number; episode: number } | null {
  const file = path.basename(p, path.extname(p));
  const dirs = path.dirname(p).split(/[\\/]/).filter(Boolean);
  const cleaned = file.replace(/[._]+/g, ' ');

  let season: number | null = null;
  let episode: number | null = null;
  let showFromFile: string | null = null;

  const se = cleaned.match(/^(.*?)\b[Ss](\d{1,2})[ -]?[Ee](\d{1,3})\b/) ?? cleaned.match(/^(.*?)\b(\d{1,2})x(\d{2,3})\b/);
  if (se) {
    season = Number(se[2]);
    episode = Number(se[3]);
    // "102 - TOS - S01E02 - Charlie X": a leading production number is not part of the name.
    showFromFile = stripShowPrefixes(cleanName(se[1])).replace(/[\s-]+$/, '') || null;
  }

  // Season from the folder ("Season 1", "S01", "עונה 1").
  let seasonIdx = -1;
  for (let i = dirs.length - 1; i >= 0 && i >= dirs.length - 2; i--) {
    const m = dirs[i].trim().match(SEASON_DIR);
    if (m) {
      seasonIdx = i;
      season ??= Number(m[1]);
      break;
    }
    if (SPECIALS_DIR.test(dirs[i].trim())) {
      seasonIdx = i;
      season ??= 0;
      break;
    }
  }

  if (episode == null) {
    const m =
      cleaned.match(/(?:^|[^A-Za-z])(?:episode|ep|e|פרק)[ -]*(\d{1,3})(?!\d)/i) ??
      (seasonIdx >= 0 ? cleaned.match(/^\s*(\d{1,3})(?:\s*[-.)]|\s+\D|$)/) : null);
    if (m) episode = Number(m[1]);
  }
  if (season == null || episode == null) return null;

  // Show: folder above the season folder, else the name before SxxEyy, else the parent folder.
  let show = seasonIdx > 0 ? dirs[seasonIdx - 1] : showFromFile ?? dirs.at(-1) ?? '';
  show = expandShowAlias(splitYear(showFromFolder(cleanName(show))).title);
  if (show.length < 2) return null;
  return { show, season, episode };
}

/** "013 - 2002-02-06 - ENT" → "ENT": production numbers and air dates in front of the show name. */
export function stripShowPrefixes(s: string): string {
  let out = s.trim();
  for (let i = 0; i < 3; i++) out = out.replace(/^(?:\d{4}[-.]\d{2}[-.]\d{2}|\d{2,4})\s*[-–.]\s*/, '');
  return out;
}

/** Common abbreviations in file names ("TOS", "Star Trek TNG") → the show's name. */
const SHOW_ALIASES: Record<string, string> = {
  tos: 'Star Trek',
  tas: 'Star Trek: The Animated Series',
  tng: 'Star Trek: The Next Generation',
  ds9: 'Star Trek: Deep Space Nine',
  voy: 'Star Trek: Voyager',
  ent: 'Star Trek: Enterprise',
  dsc: 'Star Trek: Discovery',
  snw: 'Star Trek: Strange New Worlds',
  bsg: 'Battlestar Galactica',
  got: 'Game of Thrones',
  hotd: 'House of the Dragon',
  twd: 'The Walking Dead',
  himym: 'How I Met Your Mother',
  tbbt: 'The Big Bang Theory',
  iasip: "It's Always Sunny in Philadelphia",
  sg1: 'Stargate SG-1',
  sga: 'Stargate Atlantis',
};

export function expandShowAlias(show: string): string {
  const key = show.trim().toLowerCase().replace(/^star trek[\s:-]*/, '').replace(/[\s.-]+/g, '');
  const hit = SHOW_ALIASES[key];
  // Only the abbreviation on its own, or after "Star Trek" for the Star Trek ones.
  if (!hit) return show;
  if (/^star trek/i.test(show.trim()) && !hit.startsWith('Star Trek')) return show;
  return hit;
}

/** Folders that hold bonus material (the names Plex, Radarr and Sonarr treat as extras). */
const EXTRAS_DIR =
  /^(extras?|featurettes?|bonus( features?)?|special features|behind the scenes|deleted scenes|interviews?|scenes|shorts|trailers?|other|histories and lore|.*\bfeaturettes?)$/i;
/** File names of bonus material. */
const EXTRAS_FILE =
  /(^|[ ._\-[(])(promo|featurette|trailer|teaser|behind[ ._-]the[ ._-]scenes|making[ ._-]of|deleted[ ._-]scenes?|gag[ ._-]reel|bloopers?|outtakes|interview|recap|sneak[ ._-]peek|inside[ ._-]the[ ._-]episode)([ ._\-\])]|$)/i;

/** True for bonus material (featurettes, promos, deleted scenes…), which is never imported as a movie/episode. */
export function isExtra(p: string, root = '', size?: number): boolean {
  const rel = root && p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p;
  const dirs = path.dirname(rel).split(/[\\/]/).filter(Boolean);
  if (dirs.some((d) => EXTRAS_DIR.test(d.trim()))) return true;
  // By name only for small files: "The Interview (2014)" or "Trailer Park Boys" are real titles.
  return size != null && size < 700 * 1024 ** 2 && EXTRAS_FILE.test(path.basename(p, path.extname(p)));
}

const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'to', 'part', 'chapter', 'vol', 'volume']);
const words = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/['’]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/**
 * How well a name read from a file matches a title from TMDB/TVDB (0..1): both sides must be mostly
 * covered, so "Dressing A.I." never becomes "Woman in a Dressing Gown", nor "The Music" "The Sound of Music".
 */
export function titleMatch(fromFile: string, title: string): number {
  const a = words(fromFile).filter((w) => !/^\d$/.test(w) || words(title).includes(w)); // "Toy Story 1" ≈ "Toy Story"
  const b = words(title);
  if (!a.length || !b.length) return 0;
  const sa = new Set(a.filter((w) => !STOP.has(w)));
  const sb = new Set(b.filter((w) => !STOP.has(w)));
  if (!sa.size || !sb.size) return a.join(' ') === b.join(' ') ? 1 : 0;
  const common = [...sa].filter((w) => sb.has(w)).length;
  return Math.min(common / sa.size, common / sb.size);
}

/** Strips season/pack words from a folder name used as a show name ("Succession S02 COMPLETE" → "Succession"). */
export function showFromFolder(s: string): string {
  return s.replace(/\b(S\d{1,2}(\s*-\s*S?\d{1,2})?(E\d+)?|Seasons?\s*\d+.*|Series\s*\d+|Complete|Dual Audio|עונה\s*\d+)\b.*$/i, '').trim();
}

/** Bonus-material words in the file name, whatever its size. */
export const namedExtra = (p: string) => EXTRAS_FILE.test(path.basename(p, path.extname(p)));

/** Share of the title's words found in a file name (a version of a movie may add words, e.g. "English HDTS"). */
export function titleCoverage(fromFile: string, title: string): number {
  const f = new Set(words(fromFile));
  const t = words(title).filter((w) => !STOP.has(w));
  return t.length ? t.filter((w) => f.has(w)).length / t.length : 0;
}
