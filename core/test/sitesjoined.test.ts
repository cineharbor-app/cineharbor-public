// Several private sites in one build (sites/index.ts): what the shared code asks of the whole list must be the most
// careful answer of them all, one object while the list stands, and must not ask the engines twice for one fact.
// Made-up sites only; this test holds in the public copy too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countedAsSite, duty, fromSite, useSitesForTest } from '../src/sites/index.ts';
import type { SeedDuty, Site } from '../src/sites/site.ts';

/** A made-up site by a word in its tracker: its limits, and what its guard's line says. */
function fake(id: string, o: { ratio: number; minutes: number; line?: string; asks?: string[] }): Site {
  const re = new RegExp(id, 'i');
  const own: SeedDuty = {
    memory: () => ({}),
    followed: () => false,
    owed: () => ({ untilRatio: false, minutesLeft: 0, seeded: 0 }),
    duty: () => ({ untilRatio: false, minutes: o.minutes, minutesLeft: 0, seeded: 0 }),
    limits: () => ({ ratio: o.ratio, minutes: o.minutes }),
    downloadedInPart: () => false,
    sizesShown: () => true,
    nothingAtAll: () => false,
    ...(o.line ? { stateLine: () => ({ machine: 'Seeding guard', state: o.line! }) } : {}),
  };
  return {
    id,
    label: id.toUpperCase(),
    names: {},
    tracker: (t) => re.test(t),
    indexer: (n) => re.test(n),
    definition: (d) => re.test(d),
    // Like a real site: the row's tracker text when it has one, else the torrent's own tracker list.
    fromSite: async (q, t) => {
      if (t.tracker) return re.test(t.tracker);
      o.asks?.push(id);
      const list = await q.trackers(t.hash).catch(() => null);
      return list ? list.some((x) => re.test(x)) : null;
    },
    remembered: () => undefined,
    duty: own,
  };
}
const unclaimed = { name: 'Some.Film.2024.1080p', size: 10, category: 'movies' };

test("a torrent no site claims gets the longest seeding time and the highest ratio of all the sites, not one site's pair", () => {
  // Before: the pair of the site with more minutes was taken whole, and its lower ratio with it.
  const back = useSitesForTest([fake('alpha', { minutes: 600, ratio: 1 }), fake('beta', { minutes: 300, ratio: 2 })]);
  try {
    assert.deepEqual(duty().limits(unclaimed), { minutes: 600, ratio: 2 });
    // One a site claims keeps that site's own pair.
    assert.deepEqual(duty().limits({ ...unclaimed, tracker: 'https://tracker.beta.example/announce' }), { minutes: 300, ratio: 2 });
    assert.deepEqual(duty().limits({ ...unclaimed, indexer: 'Alpha' }), { minutes: 600, ratio: 1 });
  } finally {
    back();
  }
});

test('the duty asked over several sites is one object while the list stands, and another for another list', () => {
  // A caller that keeps what `duty()` gave (a guard, a memo) must find the same one at the next ask.
  const list = [fake('alpha', { minutes: 600, ratio: 1 }), fake('beta', { minutes: 300, ratio: 2 })];
  const back = useSitesForTest(list);
  let first: SeedDuty;
  try {
    first = duty();
    assert.equal(duty(), first);
  } finally {
    back();
  }
  const other = useSitesForTest([list[1], list[0]]);
  try {
    assert.notEqual(duty(), first);
    assert.equal(duty(), duty());
  } finally {
    other();
  }
  const again = useSitesForTest(list);
  try {
    assert.equal(duty(), first, 'the same list again: the same object');
  } finally {
    again();
  }
});

test("the seeding guard's line of State now is kept when the duty is asked over several sites", () => {
  const back = useSitesForTest([fake('alpha', { minutes: 600, ratio: 1 }), fake('beta', { minutes: 300, ratio: 2, line: 'following 3' })]);
  try {
    assert.equal(duty().stateLine?.({ now: 0, get: () => null, engines: { phase: 'ready' }, holds: [] } as never).state, 'following 3');
  } finally {
    back();
  }
  // No site has a line: none is made up.
  const none = useSitesForTest([fake('alpha', { minutes: 600, ratio: 1 }), fake('beta', { minutes: 300, ratio: 2 })]);
  try {
    assert.equal(duty().stateLine, undefined);
  } finally {
    none();
  }
});

test("a torrent's tracker list is read once for all the sites, and a list that could not be read is 'cannot tell' for each", async () => {
  const asks: string[] = [];
  const back = useSitesForTest([fake('alpha', { minutes: 1, ratio: 1, asks }), fake('beta', { minutes: 1, ratio: 1, asks }), fake('gamma', { minutes: 1, ratio: 1, asks })]);
  try {
    let read = 0;
    const q = { trackers: async () => (read++, ['https://tracker.gamma.example/announce']) };
    assert.equal(await fromSite(q as never, { hash: 'h1' }), true);
    assert.deepEqual(asks, ['alpha', 'beta', 'gamma'], 'every site was asked');
    assert.equal(read, 1, 'the engine was asked once');
    // Another torrent, another ask: nothing is kept between two torrents here.
    assert.equal(await fromSite(q as never, { hash: 'h2' }), true);
    assert.equal(read, 2);
    // The list cannot be read: one failed ask, and nobody could tell.
    let failed = 0;
    const silent = { trackers: async () => (failed++, Promise.reject(new Error('timeout'))) };
    assert.equal(await fromSite(silent as never, { hash: 'h3' }), null);
    assert.equal(failed, 1);
  } finally {
    back();
  }
});

test("a row that names no tracker is counted as a site's only when a site is installed: with none, no row is", () => {
  // Low space and a disk's removal count such a row as the private site's ("not known" is a site's). With no site
  // installed nothing is a site's: before, a torrent whose tracker was not named yet was still left running on a full
  // disk, and held a disk's removal as a private one.
  const none = useSitesForTest([]);
  try {
    assert.equal(countedAsSite({ hash: 'a', tracker: '' } as never), false);
    assert.equal(countedAsSite({ hash: 'a' } as never), false);
    assert.equal(countedAsSite({ hash: 'a', tracker: 'https://tracker.alpha.example/announce' } as never), false);
  } finally {
    none();
  }
  const withRow = fake('alpha', { minutes: 1, ratio: 1 });
  withRow.duty = { ...withRow.duty!, row: (t) => /alpha/.test(t.tracker ?? '') };
  const one = useSitesForTest([withRow]);
  try {
    assert.equal(countedAsSite({ hash: 'a', tracker: '' } as never), true, 'not known is a site\'s');
    assert.equal(countedAsSite({ hash: 'a', tracker: 'https://tracker.alpha.example/announce' } as never), true);
    assert.equal(countedAsSite({ hash: 'a', tracker: 'udp://open.example:80' } as never), false);
  } finally {
    one();
  }
});
