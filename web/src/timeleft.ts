/**
 * A time left as Core sends it (the engines' own form, also for qBittorrent's: "hh:mm:ss", or "d.hh:mm:ss" past a day)
 * in words: whole days said plainly ("20 days", "3 days 4 h"), under a day the clock as before. The clock alone dropped
 * the days (Dec 10: a pack weeks away read "00:39:01 left"). Anything else is shown as it came.
 */
type T = (key: string, options?: Record<string, unknown>) => string;

export function timeLeftWords(span: string, t: T): string {
  const m = /^(?:(\d+)\.)?(\d+):(\d\d):(\d\d)/.exec(span);
  if (!m) return span;
  const d = Number(m[1] ?? 0) + Math.floor(Number(m[2]) / 24);
  if (!d) return m[1] ? `${m[2].padStart(2, '0')}:${m[3]}:${m[4]}` : span;
  const h = Number(m[2]) % 24;
  return d === 1 ? (h ? t('home.oneDayHours', { h }) : t('home.oneDay')) : h ? t('home.daysHours', { d, h }) : t('home.days', { d });
}
