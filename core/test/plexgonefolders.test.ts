import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { GoneFolders, goneFoldersLine, type GoneRecord } from '../src/plex/gonefolders.ts';
import { PlexClient, type PlexSection } from '../src/plex/plex.ts';

// Nov 21: in both Plex libraries (films and shows) a third folder under /Volumes, on a disk name that is none of
// today's library disks (left from an earlier disk), beside the two real library disks.

const MAIN = 'AAAA-1111';
const SECOND = 'BBBB-2222';

type Vol = { name: string | null; uuid: string | null; mountPoint: string | null };

function world(o: { sections?: PlexSection[]; vols?: Vol[]; mounted?: string[]; roots?: string[]; remembered?: { root: string; uuid: string }[] } = {}) {
  const sections: PlexSection[] = o.sections ?? [
    { key: '1', title: 'Films', type: 'movie', agent: 'tv.plex.agents.movie', locations: ['/Volumes/Main/CineHarbor/Movies', '/Volumes/Second/CineHarbor/Movies', '/Volumes/Oldname/CineHarbor/Movies'] },
    { key: '2', title: 'Shows', type: 'show', agent: 'tv.plex.agents.series', locations: ['/Volumes/Main/CineHarbor/TV', '/Volumes/Second/CineHarbor/TV', '/Volumes/Oldname/CineHarbor/TV'] },
  ];
  const calls: string[] = [];
  const mem = new Map<string, unknown>();
  const plex = {
    fail: null as null | 'sections' | 'put' | 'drop' | 'keep',
    sections: async () => {
      if (plex.fail === 'sections') throw new Error('timeout');
      return sections.map((s) => ({ ...s, locations: [...s.locations] }));
    },
    setFolders: async (s: PlexSection, locations: string[]) => {
      calls.push(`put ${s.key} ${locations.join('|')}`);
      if (plex.fail === 'put') throw new Error('timeout');
      const real = sections.find((x) => x.key === s.key)!;
      if (plex.fail === 'keep') return;
      // A Plex that loses another folder on the update (it must be put back).
      real.locations = plex.fail === 'drop' && locations.length > 1 ? locations.slice(1) : [...locations];
      if (plex.fail === 'drop') plex.fail = null;
    },
    refreshSection: async (key: string) => void calls.push(`scan ${key}`),
  };
  const vols: Vol[] = o.vols ?? [
    { name: 'Main', uuid: MAIN, mountPoint: '/Volumes/Main' },
    { name: 'Second', uuid: SECOND, mountPoint: '/Volumes/Second' },
  ];
  const mounted = new Set(o.mounted ?? ['/Volumes/Main', '/Volumes/Second']);
  const logs: string[] = [];
  const g = new GoneFolders({
    plex: () => plex as never,
    libraryRoots: () => o.roots ?? ['/Volumes/Main/CineHarbor', '/Volumes/Second/CineHarbor'],
    remembered: () => o.remembered ?? [{ root: '/Volumes/Main/CineHarbor', uuid: MAIN }, { root: '/Volumes/Second/CineHarbor', uuid: SECOND }],
    volumes: async () => vols as never,
    mounted: (p) => mounted.has(p),
    state: { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) },
    log: (m) => logs.push(m),
    now: () => 1_000_000,
  });
  return { g, plex, sections, calls, mem, logs, vols, mounted };
}

test("a Plex folder on a disk that is gone is offered, and on the owner's tap removed with the other folders sent unchanged, then the library is scanned", async () => {
  const w = world();
  const look = await w.g.look();
  assert.equal(look.state, 'found');
  assert.deepEqual(
    look.state === 'found' && look.folders.map((f) => [f.section, f.folder, f.disk]),
    [
      ['1', '/Volumes/Oldname/CineHarbor/Movies', 'Oldname'],
      ['2', '/Volumes/Oldname/CineHarbor/TV', 'Oldname'],
    ],
  );
  // Looking changed nothing.
  assert.deepEqual(w.calls, []);
  const r = await w.g.remove('1', '/Volumes/Oldname/CineHarbor/Movies');
  assert.equal(r.outcome, 'done');
  assert.deepEqual(w.calls, ['put 1 /Volumes/Main/CineHarbor/Movies|/Volumes/Second/CineHarbor/Movies', 'scan 1']);
  assert.deepEqual(w.sections[1].locations.length, 3, 'one change at a time: the other library is left for its own tap');
  // Its record says how it ended, with counts and words only.
  const rec = w.mem.get('plex.goneFolders') as GoneRecord;
  assert.equal(rec.last?.phase === 'ended' && rec.last.outcome, 'done');
  assert.ok(!JSON.stringify(rec).includes('Oldname'), 'no disk names or folders are stored');
  assert.ok(!w.logs.join('\n').includes('Oldname'), 'no disk names or folders in the log');
});

test('a library disk that is only disconnected right now is never offered, and nothing is offered while any library disk is away', async () => {
  // "Second" is disconnected: its folders stay, and the old one is not offered either (it could be its folder under an older name).
  const w = world({ vols: [{ name: 'Main', uuid: MAIN, mountPoint: '/Volumes/Main' }], mounted: ['/Volumes/Main'] });
  const look = await w.g.look();
  assert.deepEqual(look, { state: 'not_known', why: 'library_disk_away' });
  await assert.rejects(w.g.remove('1', '/Volumes/Second/CineHarbor/Movies'), /not_offered/);
  await assert.rejects(w.g.remove('1', '/Volumes/Oldname/CineHarbor/Movies'), /not_offered/);
  assert.deepEqual(w.calls, []);
});

test("a library disk that came back under another name (\"Second 1\") keeps its folders in Plex", async () => {
  const w = world({
    vols: [
      { name: 'Main', uuid: MAIN, mountPoint: '/Volumes/Main' },
      { name: 'Second', uuid: SECOND, mountPoint: '/Volumes/Second 1' },
    ],
    mounted: ['/Volumes/Main', '/Volumes/Second 1'],
  });
  const look = await w.g.look();
  assert.equal(look.state, 'found');
  assert.ok(look.state === 'found' && look.folders.every((f) => !f.folder.startsWith('/Volumes/Second/')));
});

test('a library disk whose volume id is not on file means nothing is offered (could not find out)', async () => {
  const w = world({ remembered: [{ root: '/Volumes/Main/CineHarbor', uuid: MAIN }] });
  assert.deepEqual(await w.g.look(), { state: 'not_known', why: 'library_disk_unknown' });
});

test("a disk that is plugged in but not mounted, or the Mac's disk list that could not be read, is never offered", async () => {
  const w = world({
    vols: [
      { name: 'Main', uuid: MAIN, mountPoint: '/Volumes/Main' },
      { name: 'Second', uuid: SECOND, mountPoint: '/Volumes/Second' },
      { name: 'Oldname', uuid: 'CCCC-3333', mountPoint: null },
    ],
  });
  assert.deepEqual(await w.g.look(), { state: 'none' });
  const x = world();
  (x.g as unknown as { d: { volumes: () => Promise<null> } }).d.volumes = async () => null;
  assert.deepEqual(await x.g.look(), { state: 'not_known', why: 'disks_not_read' });
});

test("a library's only folder is never offered (Plex keeps at least one)", async () => {
  const w = world({ sections: [{ key: '3', title: 'Home videos', type: 'movie', locations: ['/Volumes/Oldname/Home'] }] });
  assert.deepEqual(await w.g.look(), { state: 'none' });
});

test("Plex's failure changes nothing: not answering the look, not answering the change, or keeping the folder", async () => {
  const w = world();
  w.plex.fail = 'sections';
  assert.deepEqual(await w.g.look(), { state: 'not_known', why: 'plex_no_answer' });
  await assert.rejects(w.g.remove('1', '/Volumes/Oldname/CineHarbor/Movies'), /not_offered/);
  assert.deepEqual(w.calls, []);

  w.plex.fail = 'put';
  const r = await w.g.remove('1', '/Volumes/Oldname/CineHarbor/Movies');
  assert.equal(r.outcome, 'plex_no_answer');
  assert.equal(w.sections[0].locations.length, 3);
  assert.ok(!w.calls.some((c: string) => c.startsWith('scan')), 'no scan after a change that did not happen');

  w.plex.fail = 'keep';
  assert.equal((await w.g.remove('1', '/Volumes/Oldname/CineHarbor/Movies')).outcome, 'plex_kept');
});

test('a Plex that drops another folder on the change gets its whole list back', async () => {
  const w = world();
  w.plex.fail = 'drop';
  const r = await w.g.remove('1', '/Volumes/Oldname/CineHarbor/Movies');
  assert.equal(r.outcome, 'plex_dropped');
  assert.deepEqual(w.sections[0].locations, ['/Volumes/Main/CineHarbor/Movies', '/Volumes/Second/CineHarbor/Movies', '/Volumes/Oldname/CineHarbor/Movies']);
});

test('one change at a time: a second tap while one runs is refused', async () => {
  const w = world();
  let release: () => void = () => {};
  const orig = w.plex.setFolders;
  w.plex.setFolders = async (s, l) => {
    await new Promise<void>((r) => (release = r));
    return orig(s, l);
  };
  const first = w.g.remove('1', '/Volumes/Oldname/CineHarbor/Movies');
  await new Promise((r) => setTimeout(r, 10));
  await assert.rejects(w.g.remove('2', '/Volumes/Oldname/CineHarbor/TV'), /busy/);
  release();
  assert.equal((await first).outcome, 'done');
});

test('a removal cut off by a restart is said as cut, and State now says it with counts only', async () => {
  const w = world();
  w.mem.set('plex.goneFolders', { lookedAt: 999_000, look: { state: 'found', folders: 2, sections: 2 }, last: { phase: 'removing', at: 990_000 } } satisfies GoneRecord);
  w.g.resume();
  const rec = w.mem.get('plex.goneFolders') as GoneRecord;
  assert.equal(rec.last?.phase === 'ended' && rec.last.outcome, 'cut');
  const line = goneFoldersLine(rec, 1_000_000);
  assert.match(line.state, /2 folder\(s\) in 2 Plex librar/);
  assert.deepEqual(line.broken, []);
  // A removal still marked as running long after it began: nothing finishes it.
  const stuck = goneFoldersLine({ ...rec, last: { phase: 'removing', at: 1_000_000 - 10 * 60_000 } }, 1_000_000);
  assert.equal(stuck.broken.length, 1);
});

test("Plex's folder list is set with the agent and every folder in one update (the real request, to a stand-in Plex)", async () => {
  const seen: { method?: string; url?: string } = {};
  const srv = http.createServer((req, res) => {
    seen.method = req.method;
    seen.url = req.url;
    res.setHeader('content-type', 'application/json');
    res.end('{}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const c = new PlexClient('tok', 'cid', `http://127.0.0.1:${(srv.address() as { port: number }).port}`);
    await c.setFolders({ key: '7', title: 'Films', type: 'movie', agent: 'tv.plex.agents.movie', locations: [] }, ['/Volumes/Main/CineHarbor/Movies', '/Volumes/Second/CineHarbor/Movies']);
    assert.equal(seen.method, 'PUT');
    const u = new URL(seen.url!, 'http://x');
    assert.equal(u.pathname, '/library/sections/7');
    assert.equal(u.searchParams.get('agent'), 'tv.plex.agents.movie');
    assert.deepEqual(u.searchParams.getAll('location'), ['/Volumes/Main/CineHarbor/Movies', '/Volumes/Second/CineHarbor/Movies']);
  } finally {
    srv.close();
  }
});

test("the report's section says the look in counts and fixed words, never a folder or a disk name", async () => {
  const { goneFoldersSection } = await import('../src/plex/gonefolders.ts');
  const w = world();
  const text = await goneFoldersSection(w.g, () => (w.mem.get('plex.goneFolders') as GoneRecord) ?? null, 1_000_000);
  assert.match(text, /found now: 2 folder\(s\) on 1 disk\(s\) that are gone \(1 in movie libraries, 1 in show libraries\)/);
  assert.ok(!/Oldname|Volumes|Films|Shows/.test(text));
  assert.equal(await goneFoldersSection(null, () => null), '(not running)');
});

test('the card asks through the routes: the look, a removal on the tap, and a folder not offered refused', async () => {
  const Fastify = (await import('fastify')).default;
  const { diskRoutes } = await import('../src/routes/disks.ts');
  const w = world();
  const app = Fastify();
  await app.register(diskRoutes, { disks: {} as never, state: { get: () => null, set: () => {} } as never, gone: w.g });
  try {
    const look = await app.inject({ method: 'GET', url: '/api/library-disks/plex-gone' });
    assert.equal(look.json().state, 'found');
    const no = await app.inject({ method: 'POST', url: '/api/library-disks/plex-gone/remove', payload: { section: '1', folder: '/Volumes/Main/CineHarbor/Movies' } });
    assert.equal(no.statusCode, 400);
    assert.equal(no.json().error, 'not_offered');
    const yes = await app.inject({ method: 'POST', url: '/api/library-disks/plex-gone/remove', payload: { section: '1', folder: '/Volumes/Oldname/CineHarbor/Movies' } });
    assert.equal(yes.statusCode, 200);
    assert.equal(yes.json().outcome, 'done');
    assert.equal(yes.json().look.folders.length, 1, 'the answer brings the fresh look');
  } finally {
    await app.close();
  }
});

test('a library disk\'s folder under the name it came back with once ("<name> 1") is never offered', async () => {
  // The disk "Main" came back as "Main 1" once; Plex was given its folder there. Now it is mounted as "Main" again.
  const w = world({
    sections: [{ key: '1', title: 'Films', type: 'movie', agent: 'tv.plex.agents.movie', locations: ['/Volumes/Main/CineHarbor/Movies', '/Volumes/Main 1/CineHarbor/Movies', '/Volumes/Second/CineHarbor/Movies'] }],
  });
  assert.deepEqual(await w.g.look(), { state: 'none' });
  await assert.rejects(w.g.remove('1', '/Volumes/Main 1/CineHarbor/Movies'), /not_offered/);
  assert.deepEqual(w.calls, []);
});
