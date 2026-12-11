/**
 * Where a title was made, its original language and who made it: the line under the year on a title's page.
 * Read from the TMDB answer the page already gets (no request of its own), or, when TMDB did not answer, from
 * what the engine itself knows of the title.
 */
import { engineLanguageCode } from './enginelanguage.ts';

export interface TitleFacts {
  /** ISO 3166 codes, upper case (the page names them in the language of the screen). */
  countries: string[];
  /** TMDB's language code ("fr"); null when not known. */
  originalLanguage: string | null;
  /** Only from the engine (TMDB did not answer), and only for a name the table of the engines' languages does not know: shown as it is. */
  originalLanguageName?: string;
  companies: string[];
  networks: string[];
}

/** Three at most: the line must fit on a phone. */
const MAX = 3;

/** Each once, in TMDB's order, empty ones left out, three at most; anything that is not a list is none. */
function firstThree(list: unknown, pick: (x: unknown) => unknown, upper = false): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const x of list) {
    const v = pick(x);
    if (typeof v !== 'string') continue;
    const s = upper ? v.trim().toUpperCase() : v.trim();
    if (s && !out.includes(s)) out.push(s);
    if (out.length === MAX) break;
  }
  return out;
}

const field = (k: string) => (x: unknown) => (x && typeof x === 'object' ? (x as Record<string, unknown>)[k] : undefined);
const itself = (x: unknown) => x;

/**
 * The names in one of TMDB's lists of networks or companies, read with the same care: each once, three at most;
 * a list that is no list, or an entry that is no object with a name, gives none (it used to fail the page).
 */
export const namesOf = (list: unknown): string[] => firstThree(list, field('name'));

/** TMDB's answer of a film (/movie/<id>) or a show (/tv/<id>). */
export function titleFacts(kind: 'movie' | 'tv', d: Record<string, unknown>): TitleFacts {
  const made = firstThree(d.production_countries, field('iso_3166_1'), true);
  const origin = firstThree(d.origin_country, itself, true);
  // A show is from where its network is (origin_country); a film is from where it was made.
  const countries = kind === 'tv' ? (origin.length ? origin : made) : made.length ? made : origin;
  const lang = typeof d.original_language === 'string' ? d.original_language.trim().toLowerCase() : '';
  return {
    countries,
    // TMDB's "xx" is "no language" (a silent film, a title nobody filled in).
    originalLanguage: lang && lang !== 'xx' && lang !== 'und' ? lang : null,
    companies: firstThree(d.production_companies, field('name')),
    networks: kind === 'tv' ? firstThree(d.networks, field('name')) : [],
  };
}

/**
 * What Radarr or Sonarr knows when TMDB did not answer: Radarr's studio as the one company, Sonarr's network as
 * the one network, the language by the code of the engine's own name for it, and no country (the engines keep none).
 */
export function engineFacts(kind: 'movie' | 'tv', item: Record<string, unknown>): TitleFacts {
  const name = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const lang = item.originalLanguage as { id?: number; name?: string } | undefined;
  // Ids 0 and below are the engines' "Unknown", "Any" and "Original": no language at all.
  const langName = lang && typeof lang.id === 'number' && lang.id > 0 ? name(lang.name) : '';
  // The engine's English name as a code (the table the lists' language filter uses), so the page names it in the
  // language of the screen; a name the table does not know is passed on as the engine wrote it.
  const code = langName ? engineLanguageCode(langName) : null;
  const studio = kind === 'movie' ? name(item.studio) : '';
  const network = kind === 'tv' ? name(item.network) : '';
  return {
    countries: [],
    originalLanguage: code,
    ...(langName && !code ? { originalLanguageName: langName } : {}),
    companies: studio ? [studio] : [],
    networks: network ? [network] : [],
  };
}
