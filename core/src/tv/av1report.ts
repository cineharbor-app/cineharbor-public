/**
 * The report's section "AV1": what each TV is known to play, the preference that follows, and the count of AV1
 * downloads. From what is stored only. No title and no TV's name or address: a TV is told by the first letters of
 * its Plex player's id, as the report's TV list prints it.
 */
import { sitesLabel } from '../sites/index.ts';
import { av1Preferred, av1Stored, lessonOf, FLIP_WINDOW_MS } from './av1lesson.ts';
import { av1GrabSummary } from '../engines/av1grabs.ts';
import { stateNow, formatStateNow } from '../system/statenow.ts';

export function av1Report(get: <T>(key: string) => T | null, now = Date.now()): string {
  const state = { get };
  const iso = (t?: number | null) => (t ? new Date(t).toISOString() : 'not known');
  // The two State now lines, with their "!!" (the other machines are in State now itself).
  const lines = stateNow({ now, get, holds: [], engines: { phase: 'not asked here' } }).filter((l) => l.machine === 'AV1 on the TVs' || l.machine === 'AV1 downloads');
  const out = lines.length ? formatStateNow(lines).split('\n').slice(0, -2) : ['(no TV in the list, nothing learned, nothing counted yet)'];
  const { lessons, prefer } = av1Stored(state);
  const tvs = (get<{ playerId?: string }[]>('tvs') ?? []).map((t) => t.playerId);
  out.push('', `TVs of the list: ${tvs.length} (by the first letters of the Plex player's id, as in "TVs (Watch on TV)")`);
  for (const id of tvs) {
    const l = id ? lessons[id] : undefined;
    const counts = lessonOf(state, id, now);
    if (!id) out.push('  (no player linked)  plays AV1: not known');
    else if (!l) out.push(`  ${id.slice(0, 8)}  plays AV1: not known`);
    else {
      const changed = (Array.isArray(l.flipsAt) ? l.flipsAt : []).filter((t) => now - t < FLIP_WINDOW_MS).length;
      out.push(`  ${id.slice(0, 8)}  plays AV1: ${l.plays === 'no' || l.plays === 'yes' ? l.plays : 'not readable'}${counts ? '' : ' (does not count: not known)'} · since ${iso(l.at)} · changed ${changed} time(s) in 30 days · last seen playing ${iso(l.lastSeenAt)}`);
    }
  }
  const unlinked = Object.keys(lessons).filter((id) => !tvs.includes(id)).length;
  if (unlinked) out.push(`  and ${unlinked} lesson(s) of players no TV of the list is linked to now (they decide nothing)`);
  const on = av1Preferred(state, now);
  out.push('', `Preference for versions that are not AV1: ${on ? 'on' : 'off'}${prefer?.since && prefer.on === on ? ` since ${iso(prefer.since)}` : ''} (only the order in Core's own choice of a season pack; the engines' rules are not touched)`);
  const g = av1GrabSummary(state, now);
  out.push(
    '',
    `AV1 downloads the engines took, seen in the last 30 days: ${g.all}${g.readAt ? '' : ' (the engines\' history was not read yet)'}`,
    `  taken by itself: ${g.auto} — public films ${g.publicFilms}, of them under 10 % when first seen ${g.publicFilmsEarly}; public shows ${g.publicShows}; from ${sitesLabel()} ${g.private}; progress not known ${g.notKnown}`,
    `  picked by hand: ${g.byHand}`,
    ...(Object.keys(g.how).length ? [`  how they came about, in the engines' own words: ${Object.entries(g.how).map(([k, n]) => `${k} ${n}`).join(', ')}`] : []),
    `  last whole read of the engines' history: ${iso(g.readAt)}`,
    '  They are only counted: nothing was replaced, removed or searched for on their account.',
  );
  return out.join('\n');
}
