// A build may have several private sites: the helpers of sites/index.ts answer over the whole
// list, never for "the" site. Made-up sites only: this test names no real one, and holds in the public copy too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropFrom, fromSite, names, namesClash, rememberedSite, siteById, siteDefinition, siteIndexer, siteOfIndexer, sites, sitesLabel, siteTracker, useSitesForTest } from '../src/sites/index.ts';
import { NEUTRAL_NAMES, type Site } from '../src/sites/site.ts';
import { sites as webSites } from '../../web/src/sites/index.ts';

/** A made-up site: its identity by one word; `answer` is what its tracker lookup says for a torrent with no tracker text. */
function fake(id: string, word: string, answer: (hash: string) => boolean | null, extra: Partial<Site> = {}): Site & { asked: string[] } {
  const asked: string[] = [];
  const re = new RegExp(word, 'i');
  return {
    id,
    label: id.toUpperCase(),
    names: {},
    asked,
    tracker: (t) => re.test(t),
    indexer: (n) => re.test(n),
    definition: (d) => re.test(d),
    fromSite: async (_q, t) => {
      if (t.tracker) return re.test(t.tracker);
      asked.push(t.hash);
      return answer(t.hash);
    },
    remembered: (h) => ({ yes: true, no: false } as Record<string, boolean>)[answer(h) === true ? 'yes' : answer(h) === false ? 'no' : ''],
    ...extra,
  };
}
const q = { trackers: async () => [] as string[] };

test('with no private site, nothing is a site\'s, nothing is asked, and the stored names are the neutral ones', async () => {
  const back = useSitesForTest([]);
  try {
    assert.deepEqual(sites(), []);
    assert.equal(siteById('alpha'), null);
    assert.equal(siteTracker('https://tracker.alpha.example/announce'), false);
    assert.equal(siteIndexer('Alpha'), false);
    assert.equal(siteDefinition('alpha'), false);
    assert.equal(await fromSite({ trackers: async () => assert.fail('nothing is asked') }, { hash: 'aa' }), false);
    assert.equal(rememberedSite('aa'), false);
    assert.deepEqual(names(), NEUTRAL_NAMES);
    assert.deepEqual(namesClash(), []);
  } finally {
    back();
  }
});

test('with two private sites, a torrent or a release is a site\'s when either claims it, and each is found by its id', async () => {
  const a = fake('alpha', 'alpha', (h) => (h === 'a1' ? true : h === 'gone' ? null : false));
  const b = fake('beta', 'beta', (h) => (h === 'b1' ? true : false));
  const back = useSitesForTest([a, b]);
  try {
    assert.deepEqual(sites().map((s) => s.id), ['alpha', 'beta']);
    assert.equal(siteById('beta'), b);
    assert.equal(siteById('gamma'), null);
    assert.deepEqual(['https://alpha.example/a', 'https://beta.example/b', 'https://other.example/c'].map(siteTracker), [true, true, false]);
    assert.deepEqual(['Alpha (API)', 'BETA', 'Public'].map(siteIndexer), [true, true, false]);
    assert.deepEqual(['alpha', 'beta', 'public'].map(siteDefinition), [true, true, false]);
    // By the list's tracker text: no lookup at all.
    assert.equal(await fromSite(q, { hash: 'x', tracker: 'https://beta.example/announce' }), true);
    assert.equal(await fromSite(q, { hash: 'x', tracker: 'https://other.example/announce' }), false);
    // By the lookups: the second site's claim counts as much as the first's.
    assert.equal(await fromSite(q, { hash: 'a1' }), true);
    assert.equal(await fromSite(q, { hash: 'b1' }), true);
    assert.equal(await fromSite(q, { hash: 'p1' }), false);
    assert.equal(rememberedSite('b1'), true);
    assert.equal(rememberedSite('p1'), false);
  } finally {
    back();
  }
});

test("one site that could not find out makes the answer unknown, unless another site claims the torrent (could not find out means do not)", async () => {
  const a = fake('alpha', 'alpha', (h) => (h === 'gone' || h === 'both' ? null : false));
  const b = fake('beta', 'beta', (h) => (h === 'both' ? true : false));
  for (const order of [[a, b], [b, a]]) {
    const back = useSitesForTest(order);
    try {
      assert.equal(await fromSite(q, { hash: 'gone' }), null);
      assert.equal(await fromSite(q, { hash: 'both' }), true);
      assert.equal(await fromSite(q, { hash: 'plain' }), false);
      assert.equal(rememberedSite('gone'), undefined);
      assert.equal(rememberedSite('both'), true);
      assert.equal(rememberedSite('plain'), false);
    } finally {
      back();
    }
  }
});

test('the stored names come from whichever site gives them, and two sites giving the same one are a clash', () => {
  const a = fake('alpha', 'alpha', () => false, { names: { stuckOlds: 'alphaOlds', fakePhase: 'alpha' } });
  const b = fake('beta', 'beta', () => false, { names: { freeStep: 'betaFree' } });
  const back = useSitesForTest([a, b]);
  try {
    assert.deepEqual(names(), { ...NEUTRAL_NAMES, stuckOlds: 'alphaOlds', fakePhase: 'alpha', freeStep: 'betaFree' });
    assert.deepEqual(namesClash(), []);
    assert.deepEqual(namesClash([a, b, fake('gamma', 'gamma', () => false, { names: { stuckOlds: 'gammaOlds' } })]), ['stuckOlds']);
  } finally {
    back();
  }
});

test("the installed sites have distinct ids, give no stored name twice, and their screens' words lay no key twice", () => {
  const ids = sites().map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(namesClash(), []);
  assert.deepEqual(webSites.map((s) => s.id).sort(), [...ids].sort(), 'the screens have the same sites as Core');
  const keys = (o: object, at = ''): string[] => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keys(v, `${at}${k}.`) : [`${at}${k}`]));
  for (const lang of ['en', 'he'] as const) {
    const seen = new Map<string, string>();
    for (const s of webSites) {
      for (const k of keys(s.words[lang])) {
        assert.ok(!seen.has(k), `${lang}: ${k} is given by ${seen.get(k)} and ${s.id}`);
        seen.set(k, s.id);
      }
    }
  }
});

test("the screens ask every installed site: a release's site by its indexer, its own words for a part taken alone or a refusal for room", async () => {
  const web = await import('../../web/src/sites/index.ts');
  const { shareOffered } = await import('../../web/src/share.ts');
  const { noRoomText } = await import('../../web/src/roomwhy.ts');
  const t = ((k: string, o?: object) => (o ? `${k} ${JSON.stringify(o)}` : k)) as never;
  const keysOf = (id: string) => ({ partCost: `${id}.partCost`, noRoom: `${id}.noRoom`, roomUnknown: `${id}.roomUnknown`, roomWhy: `${id}.roomWhy` });
  const site = (id: string) => ({ id, label: id, words: { en: {}, he: {} }, indexer: (n: string) => n.toLowerCase().startsWith(id), keys: keysOf(id) });
  const refusal = { error: 'no_room_private:Disk', code: 'unknown' };
  let back = web.useSitesForTest([]);
  try {
    assert.equal(web.siteOfIndexer('alpha'), null);
    assert.equal(shareOffered({ indexer: 'alpha' }), true);
    assert.equal(noRoomText(t, refusal), null, 'no site: no such refusal is known');
  } finally {
    back();
  }
  back = web.useSitesForTest([site('alpha')]);
  try {
    assert.match(noRoomText(t, refusal)!, /^alpha\.roomUnknown /, 'one site: the refusal is its own');
  } finally {
    back();
  }
  back = web.useSitesForTest([site('alpha'), site('beta')]);
  try {
    assert.equal(web.siteOfIndexer('Beta tracker')?.id, 'beta');
    assert.equal(web.siteById('alpha')?.id, 'alpha');
    assert.deepEqual(['alpha x', 'beta y', 'public'].map((i) => shareOffered({ indexer: i })), [false, false, true]);
    assert.match(noRoomText(t, { ...refusal, site: 'beta' })!, /^beta\.roomUnknown .*"why":"beta\.roomWhy\.unknown /);
    assert.equal(noRoomText(t, refusal), null, 'two sites and none named: no other site\'s words');
  } finally {
    back();
  }
});

test('words that speak of all private sites at once name each installed one, or none', async () => {
  let back = useSitesForTest([]);
  try {
    assert.equal(sitesLabel(), 'a private site');
  } finally {
    back();
  }
  back = useSitesForTest([fake('alpha', 'alpha', () => false), fake('beta', 'beta', () => false)]);
  try {
    assert.equal(sitesLabel(), 'ALPHA or BETA');
  } finally {
    back();
  }
});

test("dropping a download counts against a site's account from that site's own point; unknown site: the lowest point; no site: never", () => {
  let back = useSitesForTest([]);
  try {
    assert.equal(dropFrom('Alpha'), Infinity);
    assert.equal(dropFrom(), Infinity);
    assert.equal(siteOfIndexer('Alpha'), null);
  } finally {
    back();
  }
  const a = fake('alpha', 'alpha', () => false, { dropFrom: 0.3 });
  const b = fake('beta', 'beta', () => false, { dropFrom: 0.05 });
  back = useSitesForTest([a, b]);
  try {
    assert.equal(siteOfIndexer('Alpha (Prowlarr)'), a);
    assert.equal(dropFrom('Alpha (Prowlarr)'), 0.3);
    assert.equal(dropFrom('Beta'), 0.05);
    assert.equal(dropFrom('Public'), 0.05, 'a public indexer name tells nothing: the most careful point');
    assert.equal(dropFrom(), 0.05);
  } finally {
    back();
  }
});

test("a free pack needs the seeders its site asks: fewer is refused as 'seeds'", async () => {
  const { chooseFreePacks } = await import('../src/engines/packsfirst.ts');
  const hit = (seeders: number) => ({ id: seeders, name: `Made.Up.Show.S01.1080p.WEB-DL-${seeders}`, size: 1e9, seeders, free: true });
  const o = { seasons: [1], whole: false, allowed: [1080], sdOk: false, notAv1: false, covers: () => [1], haveAll: () => false, about: () => true };
  assert.deepEqual(chooseFreePacks([hit(4)], { ...o, minSeeds: 5 }).refused, { seeds: 1 });
  assert.equal(chooseFreePacks([hit(4)], { ...o, minSeeds: 2 }).perSeason[0]?.hit.seeders, 4);
});
