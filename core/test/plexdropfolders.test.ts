import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropFolders, underRoot } from '../src/plex/dropfolders.ts';
import type { PlexSection } from '../src/plex/plex.ts';
import { standInPlex } from './standinplex.ts';

// Nov 23: "Remove from library and eject" left the disk's folders in Plex, and the erase of that disk then refused.

const libs = (): PlexSection[] => [
  { key: '1', title: 'Films', type: 'movie', agent: 'tv.plex.agents.movie', locations: ['/Volumes/Main/CineHarbor/Movies', '/Volumes/Second/CineHarbor/Movies', '/Volumes/Second 1/CineHarbor/Movies'] },
  { key: '2', title: 'Shows', type: 'show', agent: 'tv.plex.agents.series', locations: ['/Volumes/Main/CineHarbor/TV', '/Volumes/Second/CineHarbor/TV'] },
  { key: '3', title: 'Home videos', type: 'movie', agent: 'tv.plex.agents.none', locations: ['/Volumes/Second/Home'] },
];

test("a disk's folders are taken out of every Plex library through the real requests, the others sent unchanged, and a library is never left with no folder", async () => {
  const plex = standInPlex(libs());
  try {
    const c = await plex.start();
    const r = await dropFolders(c, (f) => underRoot(f, '/Volumes/Second/CineHarbor'));
    assert.equal(r.outcome, 'done');
    assert.deepEqual(r.removed, ['/Volumes/Second/CineHarbor/Movies', '/Volumes/Second/CineHarbor/TV']);
    assert.deepEqual(plex.sections[0].locations, ['/Volumes/Main/CineHarbor/Movies', '/Volumes/Second 1/CineHarbor/Movies'], 'a disk whose name only begins the same is kept');
    assert.deepEqual(plex.sections[1].locations, ['/Volumes/Main/CineHarbor/TV']);
    assert.deepEqual(plex.sections[2].locations, ['/Volumes/Second/Home'], 'not under the root: untouched');
    assert.ok(plex.seen.includes('GET /library/sections/1/refresh') && plex.seen.includes('GET /library/sections/2/refresh'), 'each changed library is scanned');
    // A library whose only folder is on the disk keeps it, and says so.
    const only = await dropFolders(c, (f) => underRoot(f, '/Volumes/Second'));
    assert.equal(only.outcome, 'partial');
    assert.deepEqual(only.left, [{ folder: '/Volumes/Second/Home', why: 'only_folder', library: 'Home videos', give: null }], 'said with the library it is the only folder of');
    assert.deepEqual(plex.sections[2].locations, ['/Volumes/Second/Home']);
  } finally {
    plex.stop();
  }
});

test('a Plex that does not answer changes nothing and says so', async () => {
  const plex = standInPlex(libs(), { silent: true });
  try {
    const c = await plex.start();
    const r = await dropFolders(c, (f) => underRoot(f, '/Volumes/Second/CineHarbor'));
    assert.equal(r.outcome, 'plex_no_answer');
    assert.ok(!plex.seen.some((s) => s.startsWith('PUT')), 'a change was sent');
  } finally {
    plex.stop();
  }
});

test('a folder Plex lost on the way is put back at once, and the disk\'s folder is said as left', async () => {
  const sections = libs();
  const calls: string[] = [];
  const fake = {
    sections: async () => sections.map((s) => ({ ...s, locations: [...s.locations] })),
    setFolders: async (s: PlexSection, l: string[]) => {
      calls.push(`put ${s.key} ${l.join('|')}`);
      const real = sections.find((x) => x.key === s.key)!;
      // The first change loses another folder too.
      real.locations = calls.length === 1 ? l.slice(1) : [...l];
    },
    refreshSection: async () => {},
  };
  const r = await dropFolders(fake, (f) => underRoot(f, '/Volumes/Second/CineHarbor') && f.endsWith('TV'));
  assert.equal(r.outcome, 'partial');
  assert.deepEqual(r.left, [{ folder: '/Volumes/Second/CineHarbor/TV', why: 'plex_dropped' }]);
  assert.deepEqual(sections[1].locations, ['/Volumes/Main/CineHarbor/TV', '/Volumes/Second/CineHarbor/TV'], 'put back as it was');
});

test('two runs at once: the second is refused', async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const fake = { sections: async () => (await gate, libs()), setFolders: async () => {}, refreshSection: async () => {} };
  const first = dropFolders(fake, () => false);
  await assert.rejects(() => dropFolders(fake, () => false), /busy/);
  open();
  assert.equal((await first).outcome, 'none');
});

// A folder that is the ONLY folder of its Plex library (the 0.9.295 review): Plex cannot have a library with no folder, so
// the plain removal leaves it. The way out: the library is given another folder first (the library disk's own folder of
// that kind, chosen by the caller), read back, and only then loses the old one.
const lone = (): PlexSection[] => [
  { key: '1', title: 'Films', type: 'movie', agent: 'tv.plex.agents.movie', locations: ['/Volumes/Main/Other films'] },
  { key: '2', title: 'Shows', type: 'show', agent: 'tv.plex.agents.series', locations: ['/Volumes/Second/CineHarbor/TV'] },
];
const NEW_TV = '/Volumes/Main/CineHarbor/TV';
const onSecond = (f: string) => underRoot(f, '/Volumes/Second');

test("a library's only folder is left, and said with the folder the library could be given in its place; nothing is changed until that is asked for", async () => {
  const plex = standInPlex(lone());
  try {
    const c = await plex.start();
    const r = await dropFolders(c, onSecond, { give: (s) => (s.type === 'show' ? NEW_TV : null) });
    assert.deepEqual(r, { outcome: 'partial', removed: [], left: [{ folder: '/Volumes/Second/CineHarbor/TV', why: 'only_folder', library: 'Shows', give: NEW_TV }] });
    assert.ok(!plex.seen.some((x) => x.startsWith('PUT')), 'a change was sent');
  } finally {
    plex.stop();
  }
});

test('with the yes, the library is given the new folder first and loses the old one only once Plex shows the new one (the real requests)', async () => {
  const plex = standInPlex(lone());
  const lists: string[][] = [];
  try {
    const c = await plex.start();
    const put = c.setFolders.bind(c);
    c.setFolders = async (s, l) => (lists.push([...l]), put(s, l));
    const r = await dropFolders(c, onSecond, { give: (s) => (s.type === 'show' ? NEW_TV : null), swap: true });
    assert.deepEqual(r, { outcome: 'done', removed: ['/Volumes/Second/CineHarbor/TV'], left: [] });
    assert.deepEqual(lists, [['/Volumes/Second/CineHarbor/TV', NEW_TV], [NEW_TV]], 'first both folders, then the new one alone: never none');
    assert.deepEqual(plex.sections[1].locations, [NEW_TV]);
    assert.deepEqual(plex.sections[0].locations, ['/Volumes/Main/Other films'], 'the other library is not touched');
    assert.ok(plex.seen.includes('GET /library/sections/2/refresh'), 'the library is scanned');
  } finally {
    plex.stop();
  }
});

test('a Plex that does not take the new folder, or stops answering after it, keeps the old folder: the library is never left with none', async () => {
  const fakeOver = (sections: PlexSection[], onPut: (n: number, real: PlexSection, l: string[]) => void, silentAfter = Infinity) => {
    let puts = 0;
    let reads = 0;
    return {
      sections: async () => {
        if (++reads > silentAfter) throw new Error('timeout');
        return sections.map((s) => ({ ...s, locations: [...s.locations] }));
      },
      setFolders: async (s: PlexSection, l: string[]) => onPut(++puts, sections.find((x) => x.key === s.key)!, l),
      refreshSection: async () => {},
    };
  };
  const give = { give: () => NEW_TV, swap: true };
  // Plex answers yes and does not add the folder (a path it cannot see).
  const a = lone();
  const refused = await dropFolders(fakeOver(a, () => {}), onSecond, give);
  assert.deepEqual(refused.left, [{ folder: '/Volumes/Second/CineHarbor/TV', why: 'not_given', library: 'Shows', give: NEW_TV }]);
  assert.deepEqual(a[1].locations, ['/Volumes/Second/CineHarbor/TV']);
  // Plex adds it and then stops answering: both folders stay, and it is said as not answered.
  const b = lone();
  const silent = await dropFolders(fakeOver(b, (_n, real, l) => void (real.locations = [...l]), 2), onSecond, give);
  assert.deepEqual(silent.left.map((l) => l.why), ['plex_no_answer']);
  assert.deepEqual(b[1].locations, ['/Volumes/Second/CineHarbor/TV', NEW_TV]);
  // The caller names no folder for that library (another kind, or the folder is shown already): left as before.
  const c = lone();
  const none = await dropFolders(fakeOver(c, () => assert.fail('a change was sent')), onSecond, { give: () => null, swap: true });
  assert.deepEqual(none.left, [{ folder: '/Volumes/Second/CineHarbor/TV', why: 'only_folder', library: 'Shows', give: null }]);
});
