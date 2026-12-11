/** Language names in the viewer's language, from the codes the engines give ("he", "ara", "fre"…). */

/** Old "bibliographic" codes some files carry; the browser knows the newer ones. */
const BIBLIOGRAPHIC: Record<string, string> = {
  fre: 'fra', ger: 'deu', chi: 'zho', dut: 'nld', cze: 'ces', gre: 'ell', per: 'fas', rum: 'ron', slo: 'slk', alb: 'sqi',
  arm: 'hye', baq: 'eus', bur: 'mya', geo: 'kat', ice: 'isl', mac: 'mkd', mao: 'mri', may: 'msa', tib: 'bod', wel: 'cym',
};

/** The subtitle engine's own codes for three languages that have no two-letter code; the browser knows them by these. */
const ENGINE_OWN: Record<string, string> = { ea: 'es-419', pb: 'pt-BR', zt: 'zh-Hant' };

/** "ar" → "ערבית" / "Arabic"; anything that is not a code stays as it is. */
export function languageName(code: string, uiLang: string): string {
  const c = code.trim().toLowerCase();
  if (!/^[a-z]{2,3}$/.test(c) || c === 'und') return code.trim();
  try {
    const name = new Intl.DisplayNames([uiLang], { type: 'language' }).of(ENGINE_OWN[c] ?? BIBLIOGRAPHIC[c] ?? c);
    return name && name.toLowerCase() !== c ? name : code.trim();
  } catch {
    return code.trim();
  }
}

/** "eng/eng/heb/ara/…" → each language once, by name, Hebrew first and then English (what the owner looks for). */
export function languageList(value: string, uiLang: string): string[] {
  const rank = (c: string) => (/^(he|heb|hebrew)$/i.test(c) ? 0 : /^(en|eng|english)$/i.test(c) ? 1 : 2);
  const codes = value.split(/[/,]/).map((c) => c.trim()).filter(Boolean);
  const sorted = codes.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i);
  return [...new Set(sorted.map((x) => languageName(x.c, uiLang)))];
}

/**
 * The chips of "Original languages not downloaded automatically" (Settings, the rules). Each chip is a group
 * of TMDB original-language codes: TMDB writes Mandarin as "zh" and Cantonese as "cn", both "Chinese" here,
 * and India's films come in a dozen languages. No code is in two groups.
 */
export interface LanguageGroup {
  he: string;
  en: string;
  codes: string[];
}

export const LANGUAGE_GROUPS: LanguageGroup[] = [
  { he: 'סינית', en: 'Chinese', codes: ['zh', 'cn'] },
  { he: 'שפות הודו', en: 'Indian languages', codes: ['hi', 'ta', 'te', 'ml', 'kn', 'bn', 'mr', 'pa', 'gu', 'or', 'as'] },
  { he: 'יפנית', en: 'Japanese', codes: ['ja'] },
  { he: 'קוריאנית', en: 'Korean', codes: ['ko'] },
  { he: 'רוסית', en: 'Russian', codes: ['ru'] },
  { he: 'ערבית', en: 'Arabic', codes: ['ar'] },
  { he: 'טורקית', en: 'Turkish', codes: ['tr'] },
  { he: 'ספרדית', en: 'Spanish', codes: ['es'] },
  { he: 'צרפתית', en: 'French', codes: ['fr'] },
  { he: 'גרמנית', en: 'German', codes: ['de'] },
  { he: 'איטלקית', en: 'Italian', codes: ['it'] },
  { he: 'פורטוגזית', en: 'Portuguese', codes: ['pt'] },
  { he: 'תאית', en: 'Thai', codes: ['th'] },
  { he: 'אינדונזית', en: 'Indonesian', codes: ['id'] },
  { he: 'פיליפינית', en: 'Filipino', codes: ['tl'] },
];

/** A chip is on only when every code of its group is excluded (one of two Chinese codes is not "Chinese"). */
export const groupOn = (list: readonly string[], g: LanguageGroup): boolean => g.codes.every((c) => list.includes(c));

/**
 * A tap: takes all the group's codes out when it is on, else puts the missing ones in. Codes of no group stay
 * as they are, in their place: the page never drops what it does not show.
 */
export function toggleGroup(list: readonly string[], g: LanguageGroup): string[] {
  return groupOn(list, g) ? list.filter((c) => !g.codes.includes(c)) : [...list, ...g.codes.filter((c) => !list.includes(c))];
}

/**
 * The language of a "not downloaded" reason, by name in the language of the screen. TMDB's "cn" is Cantonese
 * ("yue" to the browser). A code the browser has no name for is shown in capitals, isolated in a Hebrew line
 * so its letters keep their own direction (as the networks are).
 */
export function originalLanguageName(code: string, uiLang: string): string {
  const c = code.trim().toLowerCase();
  let name: string | undefined;
  try {
    name = new Intl.DisplayNames([uiLang], { type: 'language', fallback: 'none' }).of(c === 'cn' ? 'yue' : c);
  } catch {
    name = undefined;
  }
  if (name && name.toLowerCase() !== c) return name;
  const shown = c.toUpperCase() || '—';
  return uiLang === 'he' ? `⁨${shown}⁩` : shown;
}
