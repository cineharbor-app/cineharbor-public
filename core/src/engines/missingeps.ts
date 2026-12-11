/**
 * For the report: every episode that has aired and has no file, show by show, season by season, as short ranges
 * (the owner asked "which episodes of a whole franchise are still missing?", and the report had only a count).
 * Episodes the shows engine does not follow are listed too, marked "(not followed)": the owner wants what is absent,
 * not only what the engine is looking for. Specials (season 0) are only counted.
 *
 * Read-only: GETs only. The series list (with its counts) says which shows have fewer files than episodes; only those
 * shows' episodes are read, one show at a time, each read with its own limit and all of it within ~20 s. Shows left
 * when the time is up are named as not read. A read that failed is "not known", never "none missing".
 */

type Season = { seasonNumber: number; monitored?: boolean };
type Series = {
  id: number;
  title?: string;
  sortTitle?: string;
  year?: number;
  monitored?: boolean;
  seasons?: Season[];
  statistics?: { episodeFileCount?: number; totalEpisodeCount?: number };
};
type Episode = { seasonNumber: number; episodeNumber: number; airDateUtc?: string; hasFile?: boolean; monitored?: boolean };

export type Get = <T>(path: string, timeoutMs?: number) => Promise<T>;

const NOT_KNOWN = 'not known (the shows engine did not answer)';

export async function missingEpisodesSection(get: Get, { now = () => Date.now(), totalMs = 20_000, callMs = 10_000 } = {}): Promise<string> {
  const from = now();
  const left = () => totalMs - (now() - from);
  let series: Series[];
  try {
    series = await get<Series[]>('/series', Math.min(callMs, left()));
    if (!Array.isArray(series)) return NOT_KNOWN;
  } catch {
    return NOT_KNOWN;
  }
  // Fewer files than episodes: the only shows that can have a missing one (episodes yet to air count here too).
  const candidates = series
    .filter((s) => (s.statistics?.totalEpisodeCount ?? 0) > (s.statistics?.episodeFileCount ?? 0))
    .sort((a, b) => (a.sortTitle ?? a.title ?? '').localeCompare(b.sortTitle ?? b.title ?? ''));

  const lines: string[] = [];
  const notRead: string[] = [];
  let shows = 0;
  let missing = 0;
  let notFollowed = 0;
  let specials = 0;
  let failed = 0;
  for (const s of candidates) {
    const name = `${s.title ?? `show ${s.id}`}${s.year ? ` (${s.year})` : ''}`;
    if (left() <= 0) {
      notRead.push(name);
      continue;
    }
    let eps: Episode[];
    try {
      eps = await get<Episode[]>(`/episode?seriesId=${s.id}`, Math.max(1, Math.min(callMs, left())));
      if (!Array.isArray(eps)) throw new Error('not a list');
    } catch {
      failed++;
      lines.push(`${name}: ${NOT_KNOWN}`);
      continue;
    }
    // Read after the wait: the time that counts as "aired" is now.
    const t = now();
    const seasonOff = new Set((s.seasons ?? []).filter((x) => x.monitored === false).map((x) => x.seasonNumber));
    const gone = eps
      .filter((e) => !e.hasFile && e.airDateUtc && Date.parse(e.airDateUtc) < t)
      .map((e) => ({ ...e, off: s.monitored === false || seasonOff.has(e.seasonNumber) || e.monitored === false }))
      .sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
    const sp = gone.filter((e) => e.seasonNumber === 0).length;
    const regular = gone.filter((e) => e.seasonNumber !== 0);
    if (!regular.length && !sp) continue;
    const off = regular.filter((e) => e.off).length;
    shows++;
    missing += regular.length;
    notFollowed += off;
    specials += sp;
    const tail = [
      `${regular.length} missing${off ? ` (of which not followed: ${off})` : ''}`,
      ...(sp ? [`specials missing: ${sp}`] : []),
    ].join(' · ');
    lines.push(`${name}${s.monitored === false ? ' (show not followed)' : ''}: ${regular.length ? `${ranges(regular)} · ` : ''}${tail}`);
  }

  const total = `Total: ${failed || notRead.length ? 'at least ' : ''}${missing} aired episodes missing in ${shows} shows${notFollowed ? ` (of which not followed: ${notFollowed})` : ''}; specials missing: ${specials}${failed ? `; ${failed} shows not known` : ''}`;
  const out = [total, ...lines];
  if (!lines.length && !notRead.length) out.push('none missing');
  if (notRead.length) out.push(`not finished: ${notRead.length} shows not read (time was up): ${notRead.join(', ')}`);
  return out.join('\n');
}

const two = (n: number) => String(n).padStart(2, '0');

/** "S01E16; S03E04–E06, E09 (not followed)": a run is consecutive episode numbers of one season, followed or not alike. */
function ranges(eps: { seasonNumber: number; episodeNumber: number; off: boolean }[]): string {
  const seasons: string[] = [];
  let i = 0;
  while (i < eps.length) {
    const season = eps[i].seasonNumber;
    const runs: string[] = [];
    while (i < eps.length && eps[i].seasonNumber === season) {
      let j = i;
      while (j + 1 < eps.length && eps[j + 1].seasonNumber === season && eps[j + 1].episodeNumber === eps[j].episodeNumber + 1 && eps[j + 1].off === eps[i].off) j++;
      const a = `E${two(eps[i].episodeNumber)}`;
      runs.push(`${runs.length ? '' : `S${two(season)}`}${a}${j > i ? `–E${two(eps[j].episodeNumber)}` : ''}${eps[i].off ? ' (not followed)' : ''}`);
      i = j + 1;
    }
    seasons.push(runs.join(', '));
  }
  return seasons.join('; ');
}
