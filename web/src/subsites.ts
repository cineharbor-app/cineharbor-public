/**
 * The subtitles window's words about the sites that were not asked (Core's GET /api/subtitles/sites): which sentence
 * is shown when. Plain functions, tested alone (core/test/subsiteswindow.test.ts).
 */

export interface SubtitleSite {
  id: string;
  name: string;
  state: 'ok' | 'resting';
  why?: 'limit' | 'busy' | 'signin' | 'site_error' | 'other';
  /** When the rest ends (ISO), only when Core knows it exactly. */
  until?: string;
}

export interface Part {
  key: string;
  values?: Record<string, string>;
}

/** A site's name inside a sentence, isolated (English inside Hebrew keeps its punctuation in place). */
const isolate = (name: string) => `⁨${name}⁩`;

/**
 * The end of a rest on the owner's clock: its hour and minute, and whether it is tomorrow. Null when it is not today or
 * tomorrow, already past, or not a time at all (then no hour is said). `zone` only for tests: the screen uses its own clock.
 */
export function clockOf(until: string | undefined, now: number, zone?: string): { time: string; tomorrow: boolean } | null {
  const end = until ? Date.parse(until) : NaN;
  if (!Number.isFinite(end) || end <= now) return null;
  const parts = (ms: number) => {
    const p = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(ms));
    const v = (t: string) => p.find((x) => x.type === t)?.value ?? '';
    return { day: `${v('year')}-${v('month')}-${v('day')}`, time: `${v('hour')}:${v('minute')}` };
  };
  const e = parts(end);
  if (e.day === parts(now).day) return { time: e.time, tomorrow: false };
  if (e.day === parts(now + 24 * 3600e3).day) return { time: e.time, tomorrow: true };
  return null;
}

const WHY_KEY = { limit: 'subs.sites.limit', busy: 'subs.sites.busy', site_error: 'subs.sites.siteError', signin: 'subs.sites.signin', other: 'subs.sites.other' } as const;

export const restingSites = (sites: SubtitleSite[] | null) => (sites ?? []).filter((s) => s.state === 'resting');

/** One line per resting site: its sentence, and its hour when Core knows it exactly (only for a limit, too many requests, an error). */
export function restingLines(sites: SubtitleSite[] | null, now: number, zone?: string): Part[][] {
  return restingSites(sites).map((s) => {
    const why = s.why ?? 'other';
    const line: Part[] = [{ key: WHY_KEY[why] ?? WHY_KEY.other, values: { site: isolate(s.name) } }];
    const at = why === 'limit' || why === 'busy' || why === 'site_error' ? clockOf(s.until, now, zone) : null;
    if (at) {
      const back = why === 'site_error' ? (at.tomorrow ? 'subs.sites.nextTryTomorrow' : 'subs.sites.nextTryAt') : at.tomorrow ? 'subs.sites.backTomorrow' : 'subs.sites.backAt';
      line.push({ key: back, values: { time: at.time } });
    }
    return line;
  });
}

/** An empty result: "on the sites that were asked" while a site rests; null keeps the window's own sentence. */
export const emptyResultKey = (sites: SubtitleSite[] | null) => (restingSites(sites).length ? 'subs.sites.noneOnAsked' : null);

/** A search no site was asked for (Core's `all_resting`): with the earliest hour above when any is known. */
export function allRestingKey(sites: SubtitleSite[] | null, now: number, zone?: string): string {
  return restingLines(sites, now, zone).some((l) => l.length > 1) ? 'subs.sites.allResting' : 'subs.sites.allRestingLater';
}
