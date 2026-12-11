// The seeding duty asked over the list of private sites (`duty()` of sites/index.ts): a
// torrent a site claims gets that site's duty; one nobody claims is owing, never free. Made-up sites only: this test
// names no real one, and holds in the public copy too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { duty, useSitesForTest } from '../src/sites/index.ts';
import { NO_DUTY, type DutyRow, type SeedDuty, type Site } from '../src/sites/site.ts';

/**
 * A made-up site whose torrents carry `word` in their tracker or indexer, and whose rule is `hours` of seeding or ratio 1.
 * `inPart`: what it says of "downloaded in part"; `nothing`: of "took nothing"; `mine`: hashes it remembers as its own.
 */
function fake(id: string, word: string, o: { hours?: number; inPart?: boolean; nothing?: boolean; mine?: string[]; followed?: boolean; noDuty?: boolean } = {}): Site {
  const re = new RegExp(word, 'i');
  const minutes = (o.hours ?? 10) * 60;
  const owed = (t: DutyRow) => ({ untilRatio: !!o.inPart && t.ratio < 1, minutesLeft: o.inPart || t.ratio >= 1 ? 0 : Math.max(0, Math.ceil(minutes - t.seeding_time / 60)), seeded: t.seeding_time });
  const own: SeedDuty = {
    memory: (state) => ({ partial: state?.get<Record<string, object>>(`${id}.partial`) ?? null, guard: state?.get<Record<string, object>>(`${id}.guard`) ?? null }),
    followed: (t) => o.followed ?? re.test(t.tracker ?? ''),
    owed,
    duty: (t) => ({ ...owed(t), minutes }),
    limits: () => ({ ratio: 1, minutes }),
    downloadedInPart: () => !!o.inPart,
    sizesShown: (t) => Number(t.size) > 0 && Number(t.total_size) > 0,
    nothingAtAll: () => !!o.nothing,
  };
  return {
    id,
    label: id.toUpperCase(),
    names: {},
    tracker: (t) => re.test(t),
    indexer: (n) => re.test(n),
    definition: (d) => re.test(d),
    fromSite: async (_q, t) => (t.tracker ? re.test(t.tracker) : (o.mine ?? []).includes(t.hash) || null),
    remembered: (h) => ((o.mine ?? []).includes(h) ? true : undefined),
    ...(o.noDuty ? {} : { duty: own }),
  };
}

const row = (extra: Partial<DutyRow> = {}): DutyRow => ({ hash: 'abc', name: 'Some.Show.S01E01.1080p', size: 10, total_size: 10, category: 'tv', ratio: 0.2, seeding_time: 3 * 3600, ...extra });

test('with no private site, nothing is owed and nothing is followed', () => {
  const back = useSitesForTest([]);
  try {
    const d = duty();
    assert.equal(d, NO_DUTY);
    assert.deepEqual(d.owed(row()), { untilRatio: false, minutesLeft: 0, seeded: 0 });
    assert.deepEqual(d.duty(row()), { untilRatio: false, minutes: 0, minutesLeft: 0, seeded: 0 });
    assert.equal(d.followed({ hash: 'abc', tracker: 'https://tracker.alpha.example/announce' }), false);
    assert.equal(d.downloadedInPart({ size: 1, total_size: 2 }), false);
    assert.equal(d.nothingAtAll({ category: 'packs', size: 0, total_size: 5, downloaded: 0, uploaded: 0 }), false);
    assert.deepEqual(d.memory({ get: () => ({ x: 1 }) as never }), {});
  } finally {
    back();
  }
});

test("with one private site, the duty is that site's own, answer for answer", () => {
  const alpha = fake('alpha', 'alpha', { hours: 10 });
  const back = useSitesForTest([alpha]);
  try {
    assert.equal(duty(), alpha.duty);
  } finally {
    back();
  }
  // A site with no seeding duty: its torrents owe nothing.
  const quiet = fake('quiet', 'quiet', { noDuty: true });
  const again = useSitesForTest([quiet]);
  try {
    assert.equal(duty(), NO_DUTY);
  } finally {
    again();
  }
});

test("with two private sites, a torrent one of them claims gets that site's duty, by its tracker, its indexer or what was found out", () => {
  const alpha = fake('alpha', 'alpha', { hours: 10, mine: ['a1'] });
  const beta = fake('beta', 'beta', { hours: 100, inPart: true, mine: ['b1'] });
  for (const list of [[alpha, beta], [beta, alpha]]) {
    const back = useSitesForTest(list);
    try {
      const d = duty();
      // Alpha's by its tracker text: alpha's 10 hours, 7 left (3 seeded), whatever beta would say.
      assert.deepEqual(d.duty(row({ tracker: 'https://tracker.alpha.example/announce' })), { untilRatio: false, minutesLeft: 7 * 60, seeded: 3 * 3600, minutes: 600 });
      assert.deepEqual(d.owed(row({ indexer: 'Alpha (Prowlarr)' })), { untilRatio: false, minutesLeft: 7 * 60, seeded: 3 * 3600 });
      assert.equal(d.downloadedInPart({ hash: 'a1', size: 1, total_size: 2 }), false);
      assert.deepEqual(d.limits({ name: 'x', size: 1, tracker: 'udp://alpha.example' }), { ratio: 1, minutes: 600 });
      // Beta's, remembered by its hash: in part, owed until ratio 1.
      assert.deepEqual(d.owed(row({ hash: 'b1' })), { untilRatio: true, minutesLeft: 0, seeded: 3 * 3600 });
      assert.equal(d.downloadedInPart({ hash: 'b1', size: 1, total_size: 2 }), true);
    } finally {
      back();
    }
  }
});

test('with two private sites, a torrent nobody claims is owing by the most careful of their answers, never free', () => {
  const alpha = fake('alpha', 'alpha', { hours: 10, nothing: true });
  const beta = fake('beta', 'beta', { hours: 90 });
  for (const list of [[alpha, beta], [beta, alpha]]) {
    const back = useSitesForTest(list);
    try {
      const d = duty();
      // Seeded by alpha's 10 hours, not by beta's 90: still owed (70 hours), with beta's whole duty.
      const seeded = row({ hash: 'zz', seeding_time: 20 * 3600 });
      assert.deepEqual(d.owed(seeded), { untilRatio: false, minutesLeft: 70 * 60, seeded: 20 * 3600 });
      assert.deepEqual(d.duty(seeded), { untilRatio: false, minutesLeft: 70 * 60, seeded: 20 * 3600, minutes: 90 * 60 });
      assert.deepEqual(d.limits({ name: 'x', size: 1 }), { ratio: 1, minutes: 90 * 60 });
      // "Took nothing" only when every site says so; "in part" when any does.
      assert.equal(d.nothingAtAll({ hash: 'zz', category: 'packs', size: 0, total_size: 5, downloaded: 0, uploaded: 0 }), false);
      assert.equal(d.nothingAtAll({ hash: 'zz', tracker: 'https://alpha.example/a', category: 'packs', size: 0, total_size: 5, downloaded: 0, uploaded: 0 }), true);
      // Followed when any site's guard follows it.
      assert.equal(d.followed({ hash: 'zz', tracker: 'https://beta.example/a' }), true);
      assert.equal(d.followed({ hash: 'zz', tracker: 'https://open.example/a' }), false);
    } finally {
      back();
    }
  }
  // At ratio 1 every site is satisfied: nothing is owed.
  const back = useSitesForTest([alpha, beta]);
  try {
    assert.deepEqual(duty().owed(row({ hash: 'zz', ratio: 1 })), { untilRatio: false, minutesLeft: 0, seeded: 3 * 3600 });
  } finally {
    back();
  }
});

test("with two private sites, in part is said when any says so, the sizes as seen only when all saw them, and a site with no duty frees only its own", () => {
  const alpha = fake('alpha', 'alpha', { inPart: true });
  const beta = fake('beta', 'beta');
  const quiet = fake('quiet', 'quiet', { noDuty: true });
  const back = useSitesForTest([alpha, beta, quiet]);
  try {
    const d = duty();
    assert.equal(d.downloadedInPart({ hash: 'zz', size: 1, total_size: 2 }), true);
    assert.equal(d.sizesShown({ hash: 'zz', size: 1, total_size: 2 }), true);
    assert.equal(d.sizesShown({ hash: 'zz', size: 0, total_size: 2 }), false);
    // The site with no duty claims it: it owes nothing to anybody.
    assert.deepEqual(d.owed(row({ tracker: 'https://quiet.example/a' })), { untilRatio: false, minutesLeft: 0, seeded: 0 });
    // Nobody claims it: the sites with a duty judge it (alpha: until ratio 1).
    assert.deepEqual(d.owed(row({ hash: 'zz' })), { untilRatio: true, minutesLeft: 0, seeded: 3 * 3600 });
  } finally {
    back();
  }
});

test("with two private sites, the guard's memory is each site's reading of the stored state, laid together", () => {
  const stored: Record<string, unknown> = { 'alpha.guard': { a1: { seen: 1 } }, 'beta.guard': { b1: { seen: 2 } }, 'beta.partial': { b1: { seen: 2 } } };
  const state = { get: <V>(k: string) => (stored[k] as V) ?? null };
  const back = useSitesForTest([fake('alpha', 'alpha'), fake('beta', 'beta')]);
  try {
    assert.deepEqual(duty().memory(state), { partial: { b1: { seen: 2 } }, guard: { a1: { seen: 1 }, b1: { seen: 2 } } });
    assert.deepEqual(duty().memory(null), { partial: null, guard: null });
  } finally {
    back();
  }
});
