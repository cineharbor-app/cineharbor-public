// The disk erase asks the list of private sites: a download saved on the disk is a
// site's when any installed site claims it by its own trackers (`fromSite`, as the server wires it); one no site can tell
// counts as a site's. Either way nothing is erased while a download is on the disk. The refusal's code and its count's
// key are the installed site's stored names. Made-up sites only: this test names no real one, and holds in the public
// copy too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ask, eraseIt, onlyReads, settle, setup, SSD_ID } from './erasemac.ts';
import { fromSite, useSitesForTest } from '../src/sites/index.ts';
import { NEUTRAL_NAMES, NO_DUTY, type Site } from '../src/sites/site.ts';
import { refusalText, SITE_REFUSAL } from '../../web/src/diskerase.ts';
import { useSitesForTest as useWebSitesForTest } from '../../web/src/sites/index.ts';
import type { SiteWeb } from '../../web/src/sites/site.ts';

type Env = ReturnType<typeof setup>;
const SSD = '/Volumes/Spare SSD';
const ACTIVE = ['checking', 'erasing', 'looking'];

/** A made-up site whose torrents carry `word` in a tracker address. */
function fake(id: string, word: string, names: Site['names'] = {}): Site {
  const re = new RegExp(word, 'i');
  return {
    id,
    label: id.toUpperCase(),
    names,
    tracker: (t) => re.test(t),
    indexer: (n) => re.test(n),
    definition: (d) => re.test(d),
    // As a site's own identity does: the row's tracker, else the torrent's tracker list; no answer: could not tell.
    fromSite: async (q, t) => (t.tracker ? re.test(t.tracker) : await q.trackers(t.hash).then((urls) => urls.some((u) => re.test(u)), () => null)),
    remembered: () => undefined,
    duty: NO_DUTY,
  };
}

/** The download program's tracker lists, by hash ('fail': no answer), and what was asked of it. */
function qbit(lists: Record<string, string[] | 'fail'>) {
  const asked: string[] = [];
  return {
    asked,
    trackers: async (hash: string) => {
      asked.push(hash);
      const l = lists[hash];
      if (l === 'fail') throw new Error('timeout');
      return l ?? [];
    },
  };
}

/** The world's question "is it a site's?" wired as the server wires it: every installed site through `fromSite`. */
const wire = (env: Env, q: ReturnType<typeof qbit>) => void (env.world.isSite = (t) => fromSite(q, t));

const DOWNLOADS = [
  { hash: 'h1', name: 'A Show S01', paths: [`${SSD}/downloads/A Show S01`] },
  { hash: 'h2', name: 'A Film', paths: [`${SSD}/downloads`] },
];

/** The refusal at the question and, in a second run, at the check after the owner answered; nothing erased either way. */
async function refused(list: readonly Site[], lists: Record<string, string[] | 'fail'>, torrents = DOWNLOADS) {
  const back = useSitesForTest(list);
  try {
    const out: { code?: string; data?: unknown; asked: string[] }[] = [];
    // At the question.
    {
      const env = setup();
      const q = qbit(lists);
      wire(env, q);
      env.w.torrents = torrents.map((t) => ({ ...t }));
      const view = await ask(env);
      assert.deepEqual(env.mac.erased, []);
      assert.ok(onlyReads(env.mac.asked));
      out.push({ code: view.code, data: view.data, asked: q.asked });
    }
    // At the check: the downloads come after the owner answered.
    {
      const env = setup();
      const q = qbit(lists);
      wire(env, q);
      const view = await ask(env);
      assert.equal(view.state, 'ready', `the question itself was refused: ${view.code}`);
      env.w.torrents = torrents.map((t) => ({ ...t }));
      env.mac.asked.length = 0;
      let code: string | undefined;
      let data: unknown;
      try {
        env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
        await settle(() => !ACTIVE.includes(env.rec()?.phase ?? ''));
        code = env.rec()?.phase === 'refused' ? env.rec()!.code : `ended ${env.rec()?.phase}`;
        data = (env.rec() as { data?: unknown } | null)?.data;
      } catch (err) {
        code = (err as Error).message;
        data = (err as { data?: unknown }).data;
      }
      assert.deepEqual(env.mac.erased, [], 'the tool that erases was called');
      out.push({ code, data, asked: q.asked });
    }
    return out;
  } finally {
    back();
  }
}

test("a download on the disk that a private site claims refuses the erase with the site's refusal, its count under the stored name", async () => {
  for (const r of await refused([fake('alpha', 'alpha')], { h1: ['https://tracker.alpha.example/announce'], h2: ['udp://open.example/announce'] })) {
    assert.equal(r.code, NEUTRAL_NAMES.eraseCode);
    assert.deepEqual(r.data, { n: 2, private: 1, name: 'A Show S01' });
  }
});

test('a download whose site cannot be told counts as a site\'s: never erased, with one site or several', async () => {
  for (const list of [[fake('alpha', 'alpha')], [fake('alpha', 'alpha'), fake('beta', 'beta')]]) {
    for (const r of await refused(list, { h1: 'fail', h2: ['udp://open.example/announce'] })) {
      assert.equal(r.code, 'erase_used_by_private');
      assert.deepEqual(r.data, { n: 2, private: 1, name: 'A Show S01' });
    }
  }
});

test('with two private sites, a download either one claims refuses the erase as a site\'s', async () => {
  for (const list of [[fake('alpha', 'alpha'), fake('beta', 'beta')], [fake('beta', 'beta'), fake('alpha', 'alpha')]]) {
    for (const r of await refused(list, { h1: ['udp://open.example/announce'], h2: ['https://tracker.beta.example/announce'] })) {
      assert.equal(r.code, 'erase_used_by_private');
      assert.deepEqual(r.data, { n: 2, private: 1, name: 'A Film' });
    }
  }
});

test("a site that spells the stored names its own way refuses with its own code and count's key", async () => {
  const own = fake('alpha', 'alpha', { eraseCode: 'erase_used_by_alpha', eraseCount: 'alpha' });
  for (const r of await refused([own], { h1: ['https://tracker.alpha.example/announce'] }, DOWNLOADS.slice(0, 1))) {
    assert.equal(r.code, 'erase_used_by_alpha');
    assert.deepEqual(r.data, { n: 1, alpha: 1, name: 'A Show S01' });
  }
});

test('with no private site, downloads on the disk still refuse the erase, as plain downloads, and no tracker is asked', async () => {
  for (const r of await refused([], { h1: ['https://tracker.alpha.example/announce'] })) {
    assert.equal(r.code, 'erase_used_by_downloads');
    assert.deepEqual(r.data, { n: 2, name: 'A Show S01' });
    assert.deepEqual(r.asked, []);
  }
});

test("the page reads the refusal with the same code and count's key: the neutral ones, and an installed site's own", () => {
  assert.deepEqual(SITE_REFUSAL, { code: NEUTRAL_NAMES.eraseCode, count: NEUTRAL_NAMES.eraseCount });
  const said: unknown[] = [];
  const t = (key: string, vars?: Record<string, unknown>) => (vars && 'defaultValue' in vars ? 'words' : (said.push([key, vars]), 'words'));
  refusalText(t, 'erase_used_by_private', { n: 2, private: 1, name: 'A Film' });
  const web: SiteWeb = { id: 'alpha', label: 'ALPHA', words: { en: {}, he: {} }, indexer: () => false, keys: { partCost: '', noRoom: '', roomUnknown: '', roomWhy: '' }, eraseRefusal: { code: 'erase_used_by_alpha', count: 'alpha' } };
  const back = useWebSitesForTest([web]);
  try {
    refusalText(t, 'erase_used_by_alpha', { n: 3, alpha: 2, name: 'A Show' });
  } finally {
    back();
  }
  assert.deepEqual(said, [
    ['disks.err.erase_used_by_private', { n: 2, private: 1, name: '⁨A Film⁩' }],
    ['disks.err.erase_used_by_alpha', { n: 3, alpha: 2, name: '⁨A Show⁩' }],
  ]);
});

test('a disk with no download on it is not refused for downloads, whatever sites are installed', async () => {
  for (const list of [[], [fake('alpha', 'alpha')]]) {
    const back = useSitesForTest(list);
    try {
      const env = setup();
      wire(env, qbit({}));
      env.w.torrents = [];
      const view = await ask(env);
      assert.equal(view.state, 'ready', String(view.code));
      await eraseIt(env);
      assert.deepEqual(env.mac.erased, [['eraseVolume', 'APFS', 'Library 2', SSD_ID]]);
    } finally {
      back();
    }
  }
});
