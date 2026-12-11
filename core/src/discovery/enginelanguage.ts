/**
 * Radarr and Sonarr name a title's original language in English ("Hindi"), from a fixed list of their own
 * (`Language.cs` in each engine's source: Radarr 6 and Sonarr 4). TMDB, and so the rule by original language,
 * writes a lower-case code ("hi"). This turns the engines' name into that code, for a title discovery never saw.
 *
 * Every name of the two lists that has a two-letter code is here. A name that is no language ("Unknown",
 * "Original", "Any") is not, and gives null like any name the table does not know: "not known" is said as such,
 * never guessed. Where the engine's name is not the code's own English name, the code is the language the
 * owner would call it: Brazilian Portuguese is Portuguese, Latin American Spanish is Spanish, Flemish is Dutch
 * (TMDB has no code of its own for any of them).
 */
export const ENGINE_LANGUAGES: Readonly<Record<string, string>> = {
  English: 'en',
  French: 'fr',
  Spanish: 'es',
  German: 'de',
  Italian: 'it',
  Danish: 'da',
  Dutch: 'nl',
  Japanese: 'ja',
  Icelandic: 'is',
  Chinese: 'zh',
  Russian: 'ru',
  Polish: 'pl',
  Vietnamese: 'vi',
  Swedish: 'sv',
  Norwegian: 'no',
  Finnish: 'fi',
  Turkish: 'tr',
  Portuguese: 'pt',
  Flemish: 'nl',
  Greek: 'el',
  Korean: 'ko',
  Hungarian: 'hu',
  Hebrew: 'he',
  Lithuanian: 'lt',
  Czech: 'cs',
  Hindi: 'hi',
  Romanian: 'ro',
  Thai: 'th',
  Bulgarian: 'bg',
  'Portuguese (Brazil)': 'pt',
  Arabic: 'ar',
  Ukrainian: 'uk',
  Persian: 'fa',
  Bengali: 'bn',
  Slovak: 'sk',
  Latvian: 'lv',
  'Spanish (Latino)': 'es',
  Catalan: 'ca',
  Croatian: 'hr',
  Serbian: 'sr',
  Bosnian: 'bs',
  Estonian: 'et',
  Tamil: 'ta',
  Indonesian: 'id',
  Telugu: 'te',
  Macedonian: 'mk',
  Slovenian: 'sl',
  Malayalam: 'ml',
  Kannada: 'kn',
  Albanian: 'sq',
  Afrikaans: 'af',
  Marathi: 'mr',
  Tagalog: 'tl',
  Urdu: 'ur',
  Romansh: 'rm',
  Mongolian: 'mn',
  Georgian: 'ka',
  Azerbaijani: 'az',
  Uzbek: 'uz',
  Malay: 'ms',
};

const byName = new Map(Object.entries(ENGINE_LANGUAGES).map(([name, code]) => [name.toLowerCase(), code]));

/** "Hindi" → "hi"; " chinese " → "zh"; "Unknown", "Any", a name not in the table, or nothing → null. */
export function engineLanguageCode(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  return byName.get(name.trim().toLowerCase()) ?? null;
}
