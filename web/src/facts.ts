/**
 * The line under the year on a title's page: where it was made, its original language, who made it ("France,
 * Belgium · Original language: French · Produced by: …"). Core sends `facts` (core/src/discovery/facts.ts); a
 * Core from before sends none, and then there is no line. Pure, so it is tested without a browser.
 */
import { originalLanguageName } from './languages.ts';

export interface TitleFacts {
  countries?: string[];
  originalLanguage?: string | null;
  /** The engine's own name of the language, when TMDB did not answer: shown as it is. */
  originalLanguageName?: string;
  companies?: string[];
  networks?: string[];
}

type Words = (key: 'detail.originalLanguage' | 'detail.producedBy' | 'detail.network', vars: Record<string, string>) => string;

/** Three at most, each once, empty ones left out: an odd answer never breaks the line. */
const three = (list: unknown): string[] =>
  Array.isArray(list) ? [...new Set(list.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean))].slice(0, 3) : [];

/**
 * English inside a Hebrew line keeps its own direction only when isolated: "Canal+" shows as "+Canal" otherwise,
 * and a list of names changes its order.
 */
const isolate = (s: string, uiLang: string) => (uiLang === 'he' ? `⁨${s}⁩` : s);

/** "FR" → "France" / "צרפת"; a code the browser cannot name is shown as the code. */
function countryName(code: string, uiLang: string): string {
  const c = code.toUpperCase();
  let name: string | undefined;
  try {
    name = new Intl.DisplayNames([uiLang], { type: 'region', fallback: 'none' }).of(c);
  } catch {
    name = undefined;
  }
  return name && name !== c ? name : isolate(c, uiLang);
}

/** A show by its networks (where Netflix and the like are), else, like a film, by the companies that made it. */
function whoMadeIt(facts: TitleFacts, kind: 'movie' | 'tv'): { network: boolean; names: string[] } | null {
  const networks = kind === 'tv' ? three(facts.networks) : [];
  if (networks.length) return { network: true, names: networks };
  const companies = three(facts.companies);
  return companies.length ? { network: false, names: companies } : null;
}

/**
 * What the line names as who made it: the networks, the companies, or nobody. A page that said these names in the
 * line above leaves them out there, so nothing is said twice.
 */
export function madeBy(facts: TitleFacts | null | undefined, kind: 'movie' | 'tv'): 'network' | 'companies' | null {
  const who = facts && typeof facts === 'object' ? whoMadeIt(facts, kind) : null;
  return who ? (who.network ? 'network' : 'companies') : null;
}

/**
 * A show's page: the engine's network for the first line, or null when the line under it names the show's
 * networks (it is said once). With only companies named under it, the network is said nowhere else and stays.
 */
export const networkInFirstLine = (facts: TitleFacts | null | undefined, network: string | null | undefined): string | null =>
  madeBy(facts, 'tv') === 'network' ? null : (network ?? null);

/**
 * The preview: its own names (a show's networks, a film's companies) for the first line, or none when the line
 * under it names who made the title. An answer from a Core from before has no facts and keeps them.
 */
export const namesInFirstLine = (facts: TitleFacts | null | undefined, kind: 'movie' | 'tv', names: string[]): string[] =>
  madeBy(facts, kind) ? [] : names;

/** The parts of the line, in order; none known, none returned (and no line is shown). */
export function factParts(facts: TitleFacts | null | undefined, kind: 'movie' | 'tv', uiLang: string, t: Words): string[] {
  if (!facts || typeof facts !== 'object') return [];
  const out: string[] = [];
  const countries = three(facts.countries);
  if (countries.length) out.push(countries.map((c) => countryName(c, uiLang)).join(', '));
  const code = typeof facts.originalLanguage === 'string' ? facts.originalLanguage.trim() : '';
  const engineName = typeof facts.originalLanguageName === 'string' ? facts.originalLanguageName.trim() : '';
  if (code) out.push(t('detail.originalLanguage', { language: originalLanguageName(code, uiLang) }));
  else if (engineName) out.push(t('detail.originalLanguage', { language: isolate(engineName, uiLang) }));
  const who = whoMadeIt(facts, kind);
  if (who) out.push(t(who.network ? 'detail.network' : 'detail.producedBy', { names: who.names.map((n) => isolate(n, uiLang)).join(', ') }));
  return out;
}
