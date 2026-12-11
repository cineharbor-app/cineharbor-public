// The report's section "Missing episodes by show" (engines/missingeps.ts): every aired episode with no file, by show
// and season as short ranges, the ones not followed marked; specials only counted; a failed read is "not known".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { missingEpisodesSection, type Get } from '../src/engines/missingeps.ts';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const past = '2020-01-01T00:00:00Z';
const future = '2027-01-01T00:00:00Z';
const ep = (s: number, e: number, o: { file?: boolean; air?: string; monitored?: boolean } = {}) => ({
  seasonNumber: s,
  episodeNumber: e,
  airDateUtc: o.air ?? past,
  hasFile: o.file ?? false,
  monitored: o.monitored ?? true,
});

/** A stand-in shows engine: answers by path, or fails for the paths in `fail`; records what was asked. */
function engine(series: unknown, episodes: Record<number, unknown>, fail: string[] = [], onCall?: () => void) {
  const asked: string[] = [];
  const get = (async (p: string) => {
    asked.push(p);
    onCall?.();
    if (fail.includes(p)) throw new Error('timeout');
    if (p === '/series') return series;
    const id = Number(/seriesId=(\d+)/.exec(p)?.[1]);
    return episodes[id];
  }) as Get;
  return { get, asked };
}

test('aired episodes with no file are listed by show and season as ranges, the ones not followed marked, specials only counted', async () => {
  const series = [
    { id: 1, title: 'Star Voyage', year: 2001, monitored: true, seasons: [{ seasonNumber: 1, monitored: true }, { seasonNumber: 3, monitored: true }], statistics: { episodeFileCount: 5, totalEpisodeCount: 12 } },
    { id: 2, title: 'All Here', year: 1999, statistics: { episodeFileCount: 3, totalEpisodeCount: 3 } },
    { id: 3, title: 'Only Future', year: 2026, statistics: { episodeFileCount: 1, totalEpisodeCount: 2 } },
    { id: 4, title: 'Old Quiet Show', year: 1987, monitored: false, statistics: { episodeFileCount: 0, totalEpisodeCount: 2 } },
  ];
  const { get, asked } = engine(series, {
    1: [ep(1, 15, { file: true }), ep(1, 16), ep(3, 4), ep(3, 5), ep(3, 6, { monitored: false }), ep(3, 7, { file: true }), ep(3, 9), ep(3, 10, { air: future }), ep(0, 1), ep(0, 2, { file: true })],
    3: [ep(1, 1, { file: true }), ep(1, 2, { air: future })],
    4: [ep(2, 1), ep(2, 2)],
  });
  const s = await missingEpisodesSection(get, { now: () => NOW });
  const lines = s.split('\n');
  assert.equal(lines[0], 'Total: 7 aired episodes missing in 2 shows (of which not followed: 3); specials missing: 1');
  assert.ok(lines.includes('Star Voyage (2001): S01E16; S03E04–E05, E06 (not followed), E09 · 5 missing (of which not followed: 1) · specials missing: 1'), s);
  assert.ok(lines.includes('Old Quiet Show (1987) (show not followed): S02E01–E02 (not followed) · 2 missing (of which not followed: 2)'), s);
  assert.ok(!s.includes('Only Future') && !s.includes('All Here'), s);
  // Read-only, and a show with as many files as episodes is not even read.
  assert.deepEqual(asked, ['/series', '/episode?seriesId=4', '/episode?seriesId=3', '/episode?seriesId=1']);
});

test('a shows engine that did not answer is "not known", never "none missing"', async () => {
  const s = await missingEpisodesSection(engine(null, {}, ['/series']).get, { now: () => NOW });
  assert.equal(s, 'not known (the shows engine did not answer)');
  const series = [{ id: 1, title: 'Star Voyage', year: 2001, statistics: { episodeFileCount: 0, totalEpisodeCount: 1 } }];
  const one = await missingEpisodesSection(engine(series, {}, ['/episode?seriesId=1']).get, { now: () => NOW });
  assert.match(one, /^Total: at least 0 aired episodes missing in 0 shows; specials missing: 0; 1 shows not known/);
  assert.ok(one.includes('Star Voyage (2001): not known (the shows engine did not answer)'));
  assert.ok(!one.includes('none missing'));
});

test('when the time is up the shows left are named as not read', async () => {
  let t = NOW;
  const series = ['A', 'B', 'C'].map((title, i) => ({ id: i + 1, title, statistics: { episodeFileCount: 0, totalEpisodeCount: 1 } }));
  const { get, asked } = engine(series, { 1: [ep(1, 1)], 2: [ep(1, 1)], 3: [ep(1, 1)] }, [], () => (t += 8_000));
  const s = await missingEpisodesSection(get, { now: () => t, totalMs: 20_000 });
  assert.equal(asked.length, 3);
  assert.match(s, /^Total: at least 2 aired episodes missing in 2 shows/);
  assert.ok(s.endsWith('not finished: 1 shows not read (time was up): C'), s);
});
