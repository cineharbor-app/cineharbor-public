/**
 * The filter by original language on the Movies and TV lists (`MediaPage`). The owner set a rule that titles made in
 * some languages are not downloaded automatically; titles in those languages that came before the rule are still in
 * his library, and this lets him go through them. Pure: the page only draws what this says.
 *
 * A choice is a string, so it can be kept for the visit as it is: `all`, `rule` (the languages this kind's rule
 * excludes), `unknown` (titles whose language is not known), or `lang:<code>` (one language, TMDB's code).
 */
import type { Kind, Rules } from './api.ts';
import { originalLanguageName } from './languages.ts';

export const ALL = 'all';
export const RULE = 'rule';
export const UNKNOWN = 'unknown';
export const langValue = (code: string) => `lang:${code}`;

/** What a list item needs here: absent on every title from a Core from before, null when not known. */
export interface LangItem {
  originalLanguage?: string | null;
}

export type LangOption =
  | { kind: 'all' | 'rule' | 'unknown'; value: string; n: number }
  | { kind: 'lang'; value: string; code: string; name: string; n: number };

const CODE = /^[a-z]{2,3}$/;
const codeOf = (i: LangItem): string | null => {
  const c = (i.originalLanguage ?? '').trim().toLowerCase();
  return CODE.test(c) && c !== 'xx' ? c : null;
};

/** The codes this kind's rule excludes (lower case); [] for none; null while the settings are not read. */
export function ruleCodes(rules: Rules | null | undefined, kind: Kind): string[] | null {
  if (!rules) return null;
  const list = rules[kind === 'movie' ? 'movies' : 'tv']?.excludedLanguages ?? [];
  return list.map((c) => c.trim().toLowerCase()).filter(Boolean);
}

/**
 * The select's choices: all; the rule's languages (only when the rule excludes some); one per language the list
 * holds, the most titles first and then by name in the language of the screen; not known (only when some titles
 * are). Null when no title has a known language (a Core from before): then there is no select at all.
 */
export function languageOptions(items: readonly LangItem[], excluded: readonly string[] | null, uiLang: string): LangOption[] | null {
  const counts = new Map<string, number>();
  let unknown = 0;
  for (const i of items) {
    const c = codeOf(i);
    if (c) counts.set(c, (counts.get(c) ?? 0) + 1);
    else unknown++;
  }
  if (!counts.size) return null;
  const langs = [...counts].map(([code, n]) => ({ kind: 'lang' as const, value: langValue(code), code, name: originalLanguageName(code, uiLang), n }));
  langs.sort((a, b) => b.n - a.n || a.name.localeCompare(b.name, uiLang));
  const out: LangOption[] = [{ kind: 'all', value: ALL, n: items.length }];
  if (excluded?.length) out.push({ kind: 'rule', value: RULE, n: items.filter((i) => languageMatches(RULE, i, excluded)).length });
  out.push(...langs);
  if (unknown) out.push({ kind: 'unknown', value: UNKNOWN, n: unknown });
  return out;
}

/** Does this title show under this choice? The rule's choice with the rule not read hides nothing. */
export function languageMatches(choice: string, item: LangItem, excluded: readonly string[] | null): boolean {
  const c = codeOf(item);
  if (choice === RULE) return excluded ? !!c && excluded.includes(c) : true;
  if (choice === UNKNOWN) return !c;
  if (choice.startsWith('lang:')) return c === choice.slice(5);
  return true;
}

/**
 * What a kept choice becomes once a list is there. `clear`: it fits nothing any more and is forgotten (a language no
 * title has, "not known" with nothing unknown, the rule's choice when the rule excludes nothing now, a list with no
 * language at all, a value that is no choice). Never judged without a list (`items` null: loading or a failed
 * read), and the rule's choice never without the rule (`excluded` null): it then hides nothing meanwhile.
 */
export function settleChoice(stored: string | null, items: readonly LangItem[] | null, excluded: readonly string[] | null): { choice: string; clear: boolean } {
  const keep = { choice: stored ?? ALL, clear: false };
  const drop = { choice: ALL, clear: true };
  if (!stored || stored === ALL) return { choice: ALL, clear: false };
  if (!items) return keep;
  const valid = stored === RULE || stored === UNKNOWN || (stored.startsWith('lang:') && CODE.test(stored.slice(5)));
  if (!valid || !items.some((i) => codeOf(i))) return drop;
  if (stored === RULE) return !excluded ? { choice: ALL, clear: false } : excluded.length ? keep : drop;
  return items.some((i) => languageMatches(stored, i, excluded)) ? keep : drop;
}
