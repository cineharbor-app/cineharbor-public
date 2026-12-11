// While a library disk's name changes, nothing else changes the roots, starts a container, writes Plex's folder lists
// or deletes a torrent on qBittorrent's first states (the gates G1-G7 of the design).
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import { libraryLocked } from '../src/routes/api.ts';
import { RENAME_KEY, renameBusy } from '../src/system/diskrename.ts';
import { dropFolders, dropGate } from '../src/plex/dropfolders.ts';
import { GoneFolders } from '../src/plex/gonefolders.ts';
import { subtitleRoutes } from '../src/routes/subtitles.ts';
import { diskRoutes } from '../src/routes/disks.ts';

const mem = () => {
  const m = new Map<string, unknown>();
  return { get: <T>(k: string) => (m.get(k) as T) ?? null, set: (k: string, v: unknown) => void m.set(k, v), m };
};

test('a rename on its way, failed included, locks the library: the settings, the disks and the move refuse with rename_running; a rename that ended does not', () => {
  const s = mem();
  for (const phase of ['stopping', 'renaming', 'restarting', 'starting', 'plex_try', 'plex_scan', 'plex_old', 'undoing', 'failed']) {
    s.set(RENAME_KEY, { phase });
    assert.equal(libraryLocked(s as never), 'rename_running', phase);
    assert.equal(renameBusy(s), true);
  }
  for (const phase of ['idle', 'done', 'undone']) {
    s.set(RENAME_KEY, { phase });
    assert.equal(libraryLocked(s as never), null, phase);
  }
});

test('PATCH /api/settings with a new library folder during a rename answers rename_running', async () => {
  const { apiRoutes } = await import('../src/routes/api.ts');
  const s = mem();
  s.set(RENAME_KEY, { phase: 'plex_scan' });
  const settings = { get: () => ({ libraryRoot: '/Volumes/Main/CineHarbor', libraryDisks: [] }), update: () => ({}) };
  const app = Fastify();
  await app.register(apiRoutes, { settings: settings as never, state: s as never });
  const r = await app.inject({ method: 'PATCH', url: '/api/settings', payload: { libraryRoot: '/Volumes/Alder/CineHarbor' } });
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'rename_running');
});

test('the disk routes that change which disks there are, or move titles, refuse while a rename runs', async () => {
  const s = mem();
  s.set(RENAME_KEY, { phase: 'renaming' });
  const called: string[] = [];
  const disks = new Proxy({}, { get: (_t, k) => (...a: unknown[]) => (called.push(String(k)), Promise.resolve({ a })) });
  const app = Fastify();
  await app.register(diskRoutes, { disks: disks as never, state: s as never });
  for (const [url, payload] of [
    ['/api/library-disks/connect', { uuid: 'x' }],
    ['/api/library-disks/rename', { mount: '/Volumes/X', to: 'Y' }],
    ['/api/library-disks/disconnect', { slug: 'second' }],
    ['/api/library-disks/reconnect', {}],
    ['/api/library-disks/move-all', { from: 'main', to: 'second' }],
    ['/api/library-disks/add', { mount: '/Volumes/X' }],
    ['/api/library-disks/remove', { slug: 'second' }],
  ] as const) {
    const r = await app.inject({ method: 'POST', url, payload });
    assert.equal(r.json().error, 'rename_running', url);
  }
  const mv = await app.inject({ method: 'POST', url: '/api/library-disks/move', payload: { kind: 'movie', ids: [1], to: 'second' } });
  assert.equal(mv.statusCode, 409);
  assert.equal(mv.json().error, 'rename_running');
  assert.deepEqual(called.filter((c) => !['movesRunning'].includes(c)), []);
});

test('a held stack plus a tap on "restart the subtitle engine" starts no container (409 engines_held); so does a rename on its way', async () => {
  for (const setup of ['held', 'renaming'] as const) {
    const s = mem();
    let restarts = 0;
    const stack = { holds: () => (setup === 'held' ? ['disk_rename'] : []), bazarr: () => ({}) };
    if (setup === 'renaming') s.set(RENAME_KEY, { phase: 'starting' });
    const app = Fastify();
    await app.register(subtitleRoutes, { stack: stack as never, secrets: { get: () => ({}) } as never, state: s as never, parts: { restartEngine: async () => void restarts++ } } as never);
    const r = await app.inject({ method: 'POST', url: '/api/subtitles/translate/restart' });
    // Held: the subtitle routes' own gate answers first (503 subtitles_paused_held); a rename with the engines not
    // held (its Plex part, or `failed` with the engines given back): the route's own 409.
    assert.deepEqual([r.statusCode, r.json().error], setup === 'held' ? [503, 'subtitles_paused_held'] : [409, 'engines_held']);
    assert.equal(restarts, 0);
  }
});

test('every docker call in core/src with a start verb goes through a hold check (a start added next month fails here)', () => {
  // Each start of a container that binds a library disk must be refused while the engines are held or a rename runs.
  // file → why it is safe. A new start anywhere else fails this test until it is looked at.
  const allowed: Record<string, string> = {
    'stack/manager.ts': 'the engines\' own start (doApply: refuses while held) and restartService/startOne (mayStartOne: no holds)',
    'system/movecap.ts': 'syncBazarrPause: starts only its own stop back, and the server does not call it while a rename runs',
    'routes/subtitles.ts': 'the restart route answers 409 engines_held while held or while a rename runs',
    'system/placementproof.ts': "the disk-image probe's throwaway container binds only Core's own image, and its step waits while the library is locked (a rename included) or the engines are held",
  };
  const root = path.join(import.meta.dirname, '..', 'src');
  const found = new Set<string>();
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      // A private site's own folder (sites/<name>/) is checked by the site's own tests: the shared list names no site.
      if (e.isDirectory() && path.relative(root, dir) === 'sites') continue;
      if (e.isDirectory()) walk(p);
      else if (p.endsWith('.ts')) {
        const text = fs.readFileSync(p, 'utf8');
        // A docker argument list holding a start verb: ['start', …], ['restart', …], ['compose', …, 'up', …], 'run', '-d'.
        if (/(docker|dockerCmd)\(\s*\[[^\]]*'(up|start|restart|run|unpause|create)'/.test(text) || /'run',\s*'-d'/.test(text)) found.add(path.relative(root, p));
      }
    }
  };
  walk(root);
  const unknown = [...found].filter((f) => !(f in allowed));
  assert.deepEqual(unknown, [], `a container start nobody checked against the holds: ${unknown.join(', ')}`);
  for (const f of Object.keys(allowed)) assert.ok(found.has(f), `${f} no longer starts a container: take it out of the list`);
  // The two this rename touched really check.
  assert.match(fs.readFileSync(path.join(root, 'routes/subtitles.ts'), 'utf8'), /stack\.holds\(\)\.length \|\| \(opts\.state && renameBusy\(opts\.state\)\)/);
  // The caps' round imports movecap.ts once as `mc` (one round at a time, each cap on its own).
  const server = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');
  assert.match(server, /const mc = await import\('\.\/system\/movecap\.ts'\);/);
  assert.match(server, /if \(!renaming\(\)\) await mc\.syncBazarrPause/);
  assert.doesNotMatch(server, /^(?!.*if \(!renaming\(\)\)).*\.syncBazarrPause\(/m);
});

test('while a rename runs, the gone-folders look offers nothing (not known) and its removal refuses; Plex folder removals by anyone else are refused', async () => {
  const s = mem();
  let renaming = true;
  const plex = { sections: async () => [{ key: '1', title: 'Films', type: 'movie', locations: ['/Volumes/Main/CineHarbor/Movies', '/Volumes/Gone/Movies'] }], setFolders: async () => {}, refreshSection: async () => {} };
  const g = new GoneFolders({ plex: () => plex, libraryRoots: () => ['/Volumes/Alder/CineHarbor'], remembered: () => [], volumes: async () => [], mounted: () => false, state: s, log: () => {}, renaming: () => renaming });
  assert.deepEqual(await g.look(), { state: 'not_known', why: 'rename_running' });
  await assert.rejects(g.remove('1', '/Volumes/Gone/Movies'), /rename_running/);
  dropGate.renaming = () => renaming;
  try {
    await assert.rejects(dropFolders(plex as never, () => true), /busy/);
    // The rename's own call goes through.
    const r = await dropFolders(plex as never, (f) => f.startsWith('/Volumes/Gone'), { owner: 'rename' });
    assert.notEqual(r.outcome, 'plex_no_answer');
    renaming = false;
    assert.ok(await dropFolders(plex as never, () => false));
  } finally {
    dropGate.renaming = () => false;
  }
});

test('every why, blocker and refusal a rename can produce has its sentence in Hebrew and English', async () => {
  const { RENAME_WHYS, RENAME_BLOCKERS } = await import('../src/system/diskrename.ts');
  type W = { libraryDisks: { rename: Record<string, Record<string, string>> } };
  const he = ((await import('../../web/src/i18n/he.ts')).default as unknown as W).libraryDisks.rename;
  const en = ((await import('../../web/src/i18n/en.ts')).default as unknown as W).libraryDisks.rename;
  // Every code the machine's source can answer or save: the refusals (`no('…')`, `refusal: '…'`, route errors).
  const src = ['system/diskrename.ts'].map((f) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', f), 'utf8')).join('\n');
  const refusals = new Set([...src.matchAll(/no\('([a-z_]+)'\)|refusal: '([a-z_]+)'|refusal: \w+ \? '([a-z_]+)' : '([a-z_]+)'|error: '([a-z_]+)'/g)].flatMap((m) => m.slice(1).filter(Boolean)));
  refusals.add('rename_running');
  for (const lang of [he, en]) {
    for (const w of RENAME_WHYS) assert.ok(lang.why[w], `why ${w}`), assert.ok(w in lang.next, `next ${w}`);
    for (const b of RENAME_BLOCKERS) assert.ok(lang.blocked[b], `blocked ${b}`);
    for (const r of refusals) assert.ok(lang.err[r] || lang.rule[r], `refusal ${r}`);
    for (const r of ['name_chars', 'name_marks', 'name_long', 'name_numbered']) assert.ok(lang.rule[r]);
  }
  // The same keys in both languages, and the why codes the source saves are all in the list.
  assert.deepEqual(Object.keys(he.err).sort(), Object.keys(en.err).sort());
  const saved = new Set([...src.matchAll(/TurnBack\('([a-z_]+)'/g)].map((m) => m[1]));
  for (const w of saved) assert.ok(RENAME_WHYS.includes(w), `why ${w} is not in RENAME_WHYS`);
  const blocked = new Set([...src.matchAll(/Blocked\('([a-z_]+)'\)/g)].map((m) => m[1]));
  for (const b of blocked) assert.ok(RENAME_BLOCKERS.includes(b), `blocker ${b}`);
});

test("an update's install waits in the rename's short steps (not during Plex's scan), and a version on trial is told", async () => {
  const { Updater } = await import('../src/updater/updater.ts');
  const s = mem();
  const dir = fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'ch-upd-'));
  const u = new Updater(s as never, dir) as unknown as { busyReason: () => string | null; onTrial: () => boolean };
  s.set(RENAME_KEY, { phase: 'renaming' });
  assert.equal(u.busyReason(), 'disk_rename_running');
  s.set(RENAME_KEY, { phase: 'plex_scan' });
  assert.equal(u.busyReason(), null);
  assert.equal(u.onTrial(), false);
  fs.writeFileSync(path.join(dir, 'pending'), '0.9.300\n0.9.299\n0\n');
  assert.equal(u.onTrial(), true);
});

test('this version opens the rename: a tap is not refused for being closed', async () => {
  const { RENAME_OPEN } = await import('../src/system/diskrename.ts');
  assert.equal(RENAME_OPEN, true);
});

test('GET /api/library-disks while the rename is not opened: every row says not_open_yet and the Mac is not asked for ids', async () => {
  const { DiskRename } = await import('../src/system/diskrename.ts');
  const s = mem();
  let asked = 0;
  const rename = new DiskRename({ state: s, open: () => false, facts: async () => (asked++, { mountPoint: null, uuid: null, name: null, fsType: null }), remembered: () => [] } as never);
  const disks = { list: async () => ({ disks: [{ slug: 'main', root: '/Volumes/Main/CineHarbor', mounted: true, fsType: 'apfs' }] }), movesRunning: () => false };
  const app = Fastify();
  await app.register(diskRoutes, { disks: disks as never, state: s as never, rename });
  const r = await app.inject({ method: 'GET', url: '/api/library-disks' });
  assert.deepEqual(r.json().renameRows, [{ slug: 'main', uuid: null, canRename: false, why: 'not_open_yet' }]);
  assert.equal(asked, 0);
  const tap = await app.inject({ method: 'POST', url: '/api/library-disks/name', payload: { slug: 'main', to: 'Alder', uuid: 'U' } });
  assert.equal(tap.statusCode, 409);
  assert.equal(tap.json().error, 'not_open_yet');
});

test('a name change refused while a new version is on trial says the trial\'s real length: try again in two minutes', async () => {
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const he = (await import('../../web/src/i18n/he.ts')).default;
  // The trial ends 90 seconds after Core starts (updater.ts `confirmHealthy`, `healthyAfterMs`).
  const src = fs.readFileSync(path.join(import.meta.dirname, '../src/updater/updater.ts'), 'utf8');
  assert.match(src, /healthyAfterMs = 90_000/);
  assert.match(en.libraryDisks.rename.err.version_on_trial, /Try again in two minutes\.$/);
  assert.doesNotMatch(en.libraryDisks.rename.err.version_on_trial, /hour/);
  assert.match(he.libraryDisks.rename.err.version_on_trial, /נסה שוב בעוד שתי דקות\.$/);
});

test('a download waiting for the engine to import it does not refuse the rename; one being imported now does', async () => {
  // The owner (Nov 26, sixth refusal): with hundreds of downloads one is nearly always waiting to be imported.
  const { importsNow } = await import('../src/system/diskrename.ts');
  assert.equal(importsNow([{ trackedDownloadState: 'importPending' }, { trackedDownloadState: 'downloading' }]), false);
  assert.equal(importsNow([{ trackedDownloadState: 'importBlocked' }, { trackedDownloadState: 'importPending' }]), false);
  assert.equal(importsNow([{ trackedDownloadState: 'importPending' }, { trackedDownloadState: 'importing' }]), true);
});

test("GET /api/library-disks: a row whose id was not read just now says nothing and stays tappable; the tap reads the id again, and only a refused tap says why", async () => {
  const { world } = await import('./diskrenameworld.ts');
  const { DiskRename } = await import('../src/system/diskrename.ts');
  const w = world();
  const facts = w.parts.facts;
  let asleep = true;
  w.parts.facts = async (id) => {
    if (asleep && id === '/Volumes/Main') throw new Error('timeout');
    return facts(id);
  };
  const rename = new DiskRename(w.parts);
  const disks = { list: async () => ({ disks: [{ slug: 'main', root: '/Volumes/Main/CineHarbor', mounted: true, fsType: 'apfs' }] }), movesRunning: () => false };
  const app = Fastify();
  await app.register(diskRoutes, { disks: disks as never, state: w.state as never, rename });
  const r = await app.inject({ method: 'GET', url: '/api/library-disks' });
  assert.deepEqual(r.json().renameRows, [{ slug: 'main', uuid: null, canRename: true, why: null }]);
  // Tapped while the disk still does not answer: refused, and the sheet says why.
  const no = await app.inject({ method: 'POST', url: '/api/library-disks/name', payload: { slug: 'main', to: 'Alder', uuid: '' } });
  assert.equal(no.statusCode, 409);
  assert.equal(no.json().error, 'disk_unknown');
  // Awake at the tap: Core reads the id then, and checks it against the one on file (never "another disk").
  asleep = false;
  const tap = await app.inject({ method: 'POST', url: '/api/library-disks/name', payload: { slug: 'main', to: 'Alder', uuid: '' } });
  assert.notEqual(tap.json().error, 'not_that_disk');
  assert.notEqual(tap.json().error, 'disk_unknown');
  // A disk the Mac reads with an id not on file is still said at once (a real "not the library's disk").
  const other = world();
  other.mac.disks[0].uuid = 'U-OTHER';
  const r2 = new DiskRename(other.parts);
  const app2 = Fastify();
  await app2.register(diskRoutes, { disks: disks as never, state: other.state as never, rename: r2 });
  const g2 = await app2.inject({ method: 'GET', url: '/api/library-disks' });
  assert.deepEqual(g2.json().renameRows, [{ slug: 'main', uuid: null, canRename: false, why: 'disk_unknown' }]);
});
