/**
 * Another show of the same name (the owner's screen, Dec 5: a 1993 show was offered only its 2023 revival's season packs,
 * "<Show>.2023.S01…"). A release names its show's year, when it does, between the name and the season part; a year there
 * that is not the show's own (one year either way: first aired against made) is another show. A name with no year there
 * says nothing either way, and stays.
 */

/** The show's own year: given, or the "(1993)" in its title. */
export function showYear(title: string, year?: number | null): number | null {
  if (year && year > 1900) return year;
  const m = /\((\d{4})\)/.exec(title);
  return m ? Number(m[1]) : null;
}

/** The year a release's name puts before its season part ("S01", "Season", "Complete", an episode mark), if any. */
export function nameYear(name: string): number | null {
  const t = name.replace(/[._]/g, ' ');
  const before = t.split(/\b(?:S\d{1,2}(?:E\d{1,3})?|Season|Seasons|Complete|\d{1,2}x\d{1,3})\b/i)[0];
  const years = [...before.matchAll(/(?:^|[\s([-])((?:19|20)\d{2})(?=$|[\s)\]-])/g)].map((m) => Number(m[1]));
  return years.length ? years[years.length - 1] : null;
}

/**
 * True: the name carries another year than the show's, so it is another show. Unknown year of the show: false. A number
 * that is part of the show's own name ("1923") is not its year.
 */
export function otherShowYear(name: string, year: number | null | undefined, show = ''): boolean {
  if (!year) return false;
  const own = new Set((show.replace(/\(\d{4}\)/, '').match(/\d{4}/g) ?? []).map(Number));
  const y = nameYear(name);
  return y != null && !own.has(y) && Math.abs(y - year) > 1;
}
