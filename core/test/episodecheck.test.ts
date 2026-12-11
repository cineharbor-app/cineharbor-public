// "Check every episode" (Nov 29): for every episode with a file, the shows engine's episode and title, Plex's at the same
// number in its current order, and what the file holds by its own names (or its size) put side by side; and the slow
// sweep that checks every show a few at a time while nobody watches. Read-only. Titles are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { checkShow, checkEpisodes, samePlexTitle, sweepTick, checkLine, checkReport, notRightShows, forgetSweep, CHECK_KEY, RECHECK_MS, SWEEP_SHOWS } = await import('../src/engines/episodecheck.ts');

const TITLES = ['Iron Gate (1)', 'Iron Gate (2)', 'Paper Moon Harbor', 'Seven Lanterns', 'Cold River'];
const two = (n: number) => String(n).padStart(2, '0');
/** A season imported one early from E02 on (the pack counted the two-part story as one): E02 holds E03's story, and so on. */
function shifted(seriesId: number) {
  const eps = TITLES.map((t, i) => ({ id: seriesId * 100 + i + 1, seasonNumber: 1, episodeNumber: i + 1, title: t, hasFile: i < 4, episodeFileId: i < 4 ? seriesId * 10 + i + 1 : 0 }));
  const packTitle = ['Iron.Gate.Parts.1.and.2', 'Paper.Moon.Harbor', 'Seven.Lanterns', 'Cold.River'];
  const files = packTitle.map((t, i) => ({ id: seriesId * 10 + i + 1, seasonNumber: 1, relativePath: `Season 01/Show - S01E${two(i + 1)} - ${TITLES[i]}.mkv`, size: 500 + i, sceneName: `Made.Up.Harbor.S01E${two(i + 1)}.${t}.480p.WEB-DL-GRP` }));
  return { eps, files };
}
function rightSeason(seriesId: number) {
  const eps = TITLES.map((t, i) => ({ id: seriesId * 100 + i + 1, seasonNumber: 1, episodeNumber: i + 1, title: t, hasFile: true, episodeFileId: seriesId * 10 + i + 1 }));
  const files = TITLES.map((t, i) => ({ id: seriesId * 10 + i + 1, seasonNumber: 1, relativePath: `x/S01E${two(i + 1)}.mkv`, size: 700 + i, sceneName: `Calm.Show.S01E${two(i + 1)}.${t.replace(/ \((\d)\)/, ' Part $1').replace(/ /g, '.')}.720p.HDTV-GRP` }));
  return { eps, files };
}

function engineOf(shows: Record<number, { eps: unknown[]; files: unknown[]; title: string; count?: number }>) {
  const asked: string[] = [];
  const get = (async (p: string) => {
    asked.push(p);
    if (p === '/series') return Object.entries(shows).map(([id, s]) => ({ id: Number(id), title: s.title, statistics: { episodeFileCount: s.count ?? s.files.length, sizeOnDisk: 1 } }));
    const id = Number(/(?:seriesId=|\/series\/)(\d+)/.exec(p)?.[1]);
    const s = shows[id];
    if (p.startsWith('/series/')) return { title: s.title, year: 1993, tvdbId: id, statistics: { episodeFileCount: s.count ?? s.files.length, sizeOnDisk: 1 } };
    if (p.startsWith('/episode?')) return s.eps;
    if (p.startsWith('/episodefile?')) return s.files;
    if (p.startsWith('/history/series?')) return [];
    throw new Error(p);
  }) as never;
  return { get, asked };
}

test('a shifted season: each file that holds another story is "wrong", with what it holds; Plex in its own order is compared too', async () => {
  const { eps, files } = shifted(1);
  // Plex counts like the pack (the two-part story as one) and reads the engine's names: E02's file under "Paper Moon Harbor".
  const plex = Object.assign([{ season: 1, index: 1, title: 'Iron Gate', sizes: [500] }, { season: 1, index: 2, title: 'Paper Moon Harbor', sizes: [501] }, { season: 1, index: 3, title: 'Seven Lanterns', sizes: [502] }, { season: 1, index: 4, title: 'Cold River', sizes: [503] }], { ordering: 'tmdbAiring' });
  const [s] = checkEpisodes(eps as never, files, new Map(), plex);
  assert.equal(s.right, 1, JSON.stringify(s)); // E01 (the joined story, its first part)
  assert.equal(s.wrong, 3);
  assert.deepEqual(s.items.filter((x) => x.state === 'wrong').map((x) => [x.number, x.holds]), [[2, 'Paper Moon Harbor'], [3, 'Seven Lanterns'], [4, 'Cold River']]);
});

test('after the numbering change and the season put in place, every episode is "right"; Plex showing another title is said', async () => {
  const { eps, files } = rightSeason(2);
  const plex = Object.assign(TITLES.map((t, i) => ({ season: 1, index: i + 1, title: t, sizes: [700 + i] })), { ordering: 'aired' });
  const [s] = checkEpisodes(eps as never, files, new Map(), plex);
  assert.deepEqual([s.right, s.wrong, s.plex, s.unknown], [5, 0, 0, 0]);
  // Plex still in the old order: titles at other numbers.
  const old = Object.assign([{ season: 1, index: 1, title: 'Iron Gate', sizes: [700, 701] }, { season: 1, index: 2, title: 'Paper Moon Harbor', sizes: [702] }, { season: 1, index: 3, title: 'Seven Lanterns', sizes: [703] }, { season: 1, index: 4, title: 'Cold River', sizes: [704] }], { ordering: 'tmdbAiring' });
  const [o] = checkEpisodes(eps as never, files, new Map(), old);
  assert.ok(o.plex >= 3, JSON.stringify(o));
  assert.ok(o.items.some((x) => x.number === 3 && x.state === 'plex' && x.plexTitle === 'Paper Moon Harbor'));
});

// Nov 29, the owner's report: "Plex shows otherwise" for titles that were the same title written another way - a word
// censored ("F-ck", "Sh*t"), an accent left out, quotes around it and another case with "the" for "a" - and even for two
// equal titles ("Part 2" against "Part 2"). The shapes are the owner's; the titles are made up.
test('the same title written another way is not "Plex shows otherwise"; another title still is', () => {
  for (const [a, b] of [
    ['Who the Fuck Took the Boat?', 'Who the F-ck Took the Boat?'],
    ['The Endless Shit', 'The Endless Sh*t'],
    ['Adiós, Tallinn', 'Adios, Tallinn'],
    ['Is My Very Heart That of a Wolf', '"Is my very heart that of the wolf"'],
    ['Part 2', 'Part 2'],
    ['Chapter 3', 'Chapter 3'],
    ["Don't Look Back", 'Dont Look Back'],
    ['Q-Less Night', 'Qless Night'],
    ['Spider-Bridge', 'Spider Bridge'],
  ]) assert.ok(samePlexTitle(a, b), `${a} / ${b}`);
  for (const [a, b] of [
    ['Part 2', 'Part 3'],
    ['Cold River', 'Warm River'],
    ['The Endless Sh*t', 'The Endless Night'],
    ['Who the F-ck Took the Boat?', 'Who Took the Boat?'],
    ['The Wolf', 'A Wolf Again'],
    ['Seven Lanterns', ''],
  ]) assert.ok(!samePlexTitle(a, b), `${a} / ${b}`);
});

test('a season whose Plex titles are the engine\'s written another way has nothing "Plex shows otherwise"', () => {
  // Most titles written alike (the season is comparable by titles), five written another way.
  const alike = ['Cold River', 'Seven Lanterns', 'Paper Moon Harbor', 'Iron Gate', 'Glass Orchard', 'Salt Lantern', 'Tin Harbor', 'Copper Road'];
  const engine = ['Who the Fuck Took the Boat?', 'The Endless Shit', 'Adiós, Tallinn', 'Is My Very Heart That of a Wolf', 'Part 2', ...alike];
  const inPlex = ['Who the F-ck Took the Boat?', 'The Endless Sh*t', 'Adios, Tallinn', '"Is my very heart that of the wolf"', 'Part 2', ...alike];
  const eps = engine.map((t, i) => ({ id: 900 + i, seasonNumber: 1, episodeNumber: i + 1, title: t, hasFile: true, episodeFileId: 90 + i }));
  const files = engine.map((_, i) => ({ id: 90 + i, seasonNumber: 1, relativePath: `x/${i}.mkv`, size: 800 + i, sceneName: null }));
  const plex = Object.assign(inPlex.map((t, i) => ({ season: 1, index: i + 1, title: t, sizes: [800 + i] })), { ordering: 'aired' });
  const [s] = checkEpisodes(eps as never, files, new Map(), plex);
  assert.equal(s.plex, 0, JSON.stringify(s.items));
  // Another title there alone, its neighbour named alike: said as a quiet note (the owner's choice, 1 December 2026).
  plex[12].title = 'Warm Harbor';
  const [t] = checkEpisodes(eps as never, files, new Map(), plex);
  assert.deepEqual(t.items.filter((x) => x.plexTitle).map((x) => [x.number, x.plexTitle, x.state, x.named]), [[13, 'Warm Harbor', 'unknown', true]]);
});

test('a file no name or size tells is "cannot tell", never "right"; Plex not answering leaves Plex out and says so', async () => {
  const { eps, files } = rightSeason(3);
  const blank = files.map((f) => ({ ...f, sceneName: null }));
  const e = engineOf({ 3: { eps, files: blank, title: 'Calm Show' } });
  const c = await checkShow(e.get, () => new Promise(() => {}), 3, { ms: 50 });
  assert.equal(c!.plex, 'notKnown');
  assert.deepEqual([c!.seasons[0].right, c!.seasons[0].unknown], [0, 5]);
  // The engine silent: nothing at all (never "right").
  assert.equal(await checkShow((async () => { throw new Error('timeout'); }) as never, null, 3), null);
  // Read-only: GETs only.
  assert.ok(e.asked.every((p) => /^\/(series\/3|episode\?seriesId=3|episodefile\?seriesId=3|history\/series\?seriesId=3&eventType=3)$/.test(p)), e.asked.join(' '));
});

test('the sweep checks a few shows per round while nobody watches, again after a week or once a show changed, and keeps each result with its time', async () => {
  forgetSweep();
  const shows: Record<number, { eps: unknown[]; files: unknown[]; title: string; count?: number }> = {};
  for (let i = 1; i <= 7; i++) shows[i] = { ...(i === 4 ? shifted(i) : rightSeason(i)), title: `Show ${i}` };
  const e = engineOf(shows);
  const m = new Map<string, unknown>();
  const store = { get: <T,>(k: string) => (m.get(k) as T) ?? null, set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
  let now = 1_700_000_000_000;
  let busy: string | null = 'viewing_now';
  const changed = new Map<number, number>();
  const d = { get: e.get, plex: null, store, busy: () => busy, changedAt: (id: number) => changed.get(id) ?? null, log: () => {}, now: () => now };
  assert.equal(await sweepTick(d), 0); // somebody watching: nothing
  busy = null;
  assert.equal(await sweepTick(d), SWEEP_SHOWS);
  assert.equal(await sweepTick(d), SWEEP_SHOWS);
  assert.equal(await sweepTick(d), 1);
  assert.equal(await sweepTick(d), 0); // all checked, none due
  assert.deepEqual(notRightShows(store), [4]);
  const line = checkLine(store.get, now)!;
  assert.equal(line.state, '7 shows, 6 seasons all right, 1 seasons with something not right, 0 cannot tell');
  assert.deepEqual(line.broken, []);
  assert.match(checkReport(store, now), /Show 4 \(1993\) \(checked 0 h ago; Plex: off\):\n {2}S01: 1 right, 3 wrong, 0 Plex shows otherwise, 0 cannot tell\n {4}S01E02 "Iron Gate \(2\)": wrong, holds "Paper Moon Harbor"/);
  // A change by CineHarbor's own hand, and a change in the engine's count of files: both checked again at the next round.
  changed.set(4, now + 1);
  shows[5].count = 99;
  now += 60_000;
  assert.equal(await sweepTick(d), 2);
  // A week later every show is due again.
  now += RECHECK_MS + 1;
  assert.equal(await sweepTick(d), SWEEP_SHOWS);
  // Each show under its own key, and the list of those checked.
  assert.equal(store.get<number[]>(CHECK_KEY)!.length, 7);
  assert.ok(store.get(`${CHECK_KEY}.4`));
  // A show gone from the library is forgotten.
  delete shows[7];
  now += RECHECK_MS + 1;
  await sweepTick(d);
  assert.deepEqual(store.get<number[]>(CHECK_KEY)!.includes(7), false);
  assert.equal(store.get(`${CHECK_KEY}.7`), null);
});

// 1 December 2026, the owner's screen: "Plex shows Imposter Syndrome" for "Impostor Syndrome", and in the report
// "Empathalogical" for "Empathological", "Homediddly" for "Homediddily", "Episode 2" for a real title.
test('one letter spelled otherwise in a long word, or a Plex title that is only "Episode N", is not "Plex shows otherwise"', () => {
  for (const [a, b] of [
    ['Impostor Syndrome', 'Imposter Syndrome'],
    ['Empathological Fallacies', 'Empathalogical Fallacies'],
    ['Home Sweet Homediddily-Dum-Doodily', 'Home Sweet Homediddly-Dum-Doodily'],
  ]) assert.ok(samePlexTitle(a, b), `${a} / ${b}`);
  // Short words and numbers stay strict: one letter there is another word.
  for (const [a, b] of [
    ['Cold River', 'Bold River'],
    ['Part 12', 'Part 13'],
    ['Season Finale 2019', 'Season Finale 2018'],
  ]) assert.ok(!samePlexTitle(a, b), `${a} / ${b}`);
  // A small linking word swapped ("of" / "for"): the same title (the owner's Rooster, 1 December 2026).
  assert.ok(samePlexTitle('Songs of Raisa', 'Songs for Raisa'));
  assert.ok(!samePlexTitle('Songs of Raisa', 'Songs of Marta'));
  // Plex's own stand-in when it has no title says nothing either way.
  assert.ok(samePlexTitle('Broken Bridge (2)', 'Episode 2'));
  assert.ok(samePlexTitle('Episode 14', 'The Long Night'));
});

// 1 December 2026, the owner: "Plex shows Homecoming" for "You Got This", the only title of the season named otherwise.
test('one episode named otherwise in Plex, its neighbours named alike, is a quiet note, not "shown otherwise"; a shift still is', () => {
  const titles = ['Cold River', 'Seven Lanterns', 'Paper Moon Harbor', 'Iron Gate', 'Glass Orchard'];
  const eps = titles.map((t, i) => ({ id: 900 + i, seasonNumber: 1, episodeNumber: i + 1, title: t, hasFile: true, episodeFileId: 90 + i }));
  const files = titles.map((_, i) => ({ id: 90 + i, seasonNumber: 1, relativePath: `x/file${i}.mkv`, size: 300 + i }));
  const plexTitles = [...titles];
  plexTitles[1] = 'Homecoming';
  const plex = Object.assign(plexTitles.map((t, i) => ({ season: 1, index: i + 1, title: t, sizes: [300 + i] })), { ordering: 'aired' });
  const [s] = checkEpisodes(eps as never, files as never, new Map(), plex);
  assert.equal(s.plex, 0, JSON.stringify(s));
  const e2 = s.items.find((x) => x.number === 2)!;
  assert.deepEqual([e2.state, e2.plexTitle, e2.named], ['unknown', 'Homecoming', true]);
  // Its Plex title is its neighbour's: a shift, said as before.
  const shiftedTitles = [...titles];
  shiftedTitles[1] = 'Paper Moon Harbor';
  const plex2 = Object.assign(shiftedTitles.map((t, i) => ({ season: 1, index: i + 1, title: t, sizes: [300 + i] })), { ordering: 'aired' });
  const [s2] = checkEpisodes(eps as never, files as never, new Map(), plex2);
  assert.equal(s2.plex, 1, JSON.stringify(s2));
});

// 3 December 2026, the owner's screen: a story in parts is written "Name (1): Part title" by the shows engine and
// "Name - Part title (1)" by Plex; every such episode was "Plex shows otherwise" and the show was marked "not right".
test('a story in parts with its part number written elsewhere is not "Plex shows otherwise"', () => {
  for (const [a, b] of [
    ["Broken Oath (1): Could'a, Would'a, Should'a", "Broken-Oath - Could'a, Would'a, Should'a (1)"],
    ['Silver Tide (2): Wait for the Wheel', 'Silver Tide - Wait for the Wheel (2)'],
    ['Far Harbor (2): With Friends Like These...', 'Far Harbor - With Friends Like These... (2)'],
    ['Glass Road (3): La Bomba', 'Glass Road: La Bomba (3)'],
  ]) assert.ok(samePlexTitle(a, b), `${a} / ${b}`);
  // Another part, or another title, stays otherwise.
  for (const [a, b] of [
    ['Silver Tide (1): Wait for the Wheel', 'Silver Tide - Wait for the Wheel (2)'],
    ['Silver Tide (2): Wait for the Wheel', 'Silver Tide - Wait for the Ship (2)'],
    ['Silver Tide (2): Wait for the Wheel', 'Wait for the Wheel - Silver Tide (2)'],
  ]) assert.ok(!samePlexTitle(a, b), `${a} / ${b}`);
});
