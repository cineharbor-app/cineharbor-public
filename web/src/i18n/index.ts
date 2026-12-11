import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import he from './he.ts';
import en from './en.ts';

/**
 * Hebrew sentences mix in English words, numbers and names ("VPN", "CineHarbor", "Mac", "2160p").
 * Left alone, the browser's bidi algorithm glues neighbouring Latin words (and the punctuation
 * between them) into one left-to-right run, so word order flips and a sentence's final period
 * jumps to the start of the line. Each Latin/number run is wrapped in a directional isolate
 * (LRI … PDI) and trailing punctuation is kept outside it, on the Hebrew side.
 */
const LRI = '\u2066';
const PDI = '\u2069';
const WORD = /[A-Za-z0-9][A-Za-z0-9+.,_:/#&@'’%-]*/y;

/** Wraps runs of Latin words in isolates; a run stops at sentence punctuation (". ", ", ", ": "). */
export function isolateLatin(text: string): string {
  if (!/[\u0590-\u05FF]/.test(text)) return text; // no Hebrew → nothing to fix
  let out = '';
  let i = 0;
  while (i < text.length) {
    WORD.lastIndex = i;
    if (!/[A-Za-z0-9]/.test(text[i]) || (i > 0 && /[A-Za-z0-9]/.test(text[i - 1]))) {
      out += text[i++];
      continue;
    }
    // Collect words separated by single spaces while no word ends with sentence punctuation.
    let end = i;
    let j = i;
    for (;;) {
      WORD.lastIndex = j;
      const m = WORD.exec(text);
      if (!m) break;
      const word = m[0];
      const core = word.replace(/[.,:;!?'’-]+$/, '');
      end = j + core.length;
      if (core.length !== word.length) break; // ends with punctuation → run ends here
      const next = j + word.length;
      if (text[next] === ' ' && /[A-Za-z0-9]/.test(text[next + 1] ?? '')) j = next + 1;
      else break;
    }
    out += `${LRI}${text.slice(i, end)}${PDI}`;
    i = end;
  }
  return out;
}

i18n
  .use(initReactI18next)
  .use({ type: 'postProcessor', name: 'bidi', process: (value: string, _key: string, _opts: unknown, t: { language?: string }) => (t?.language === 'he' ? isolateLatin(value) : value) })
  .init({
    resources: { he: { translation: he }, en: { translation: en } },
    lng: 'he',
    fallbackLng: 'en',
    interpolation: { escapeValue: false },
    postProcess: ['bidi'],
    showSupportNotice: false,
  });

export function applyLanguage(lng: 'he' | 'en') {
  const dirChanged = document.documentElement.dir !== (lng === 'he' ? 'rtl' : 'ltr');
  i18n.changeLanguage(lng);
  document.documentElement.lang = lng;
  document.documentElement.dir = lng === 'he' ? 'rtl' : 'ltr';
  if (dirChanged) {
    // Horizontal scroll offsets from the old direction leave the page shifted sideways. (The menu needs nothing
    // here: on a phone it is the bar at the bottom, which never scrolls; on a wide screen the column brings the
    // marked item back into sight itself, see components/Layout.tsx.)
    requestAnimationFrame(() => {
      window.scrollTo({ left: 0, top: window.scrollY });
      document.querySelectorAll<HTMLElement>('[data-hscroll]').forEach((el) => (el.scrollLeft = 0));
    });
  }
}

export default i18n;
