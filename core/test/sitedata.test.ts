// A build with no private site must not run on an install that holds a site's data (sites/index.ts `siteDataLeft`,
// asked first thing in index.ts): with no site every torrent is public, and the stalled cleaner would delete a site's
// unfinished downloads. Core then ends at once with the reason; started so three times, the version on trial is rolled
// back by the launcher (docs: "Update installing"). Made-up sites only: this test holds in the public copy too.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { noteSites, siteDataLeft, sites, SITES_MARK_KEY, useSitesForTest } from '../src/sites/index.ts';

const store = (init: Record<string, unknown> = {}) => {
  const mem = new Map<string, unknown>(Object.entries(init));
  return { mem, get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
};
const site = (id: string) => ({ id, label: id.toUpperCase(), names: {}, tracker: () => false, indexer: () => false, definition: () => false, fromSite: async () => false, remembered: () => false });

test('a new install with no private site starts: nothing of a site is stored, and empty records are nothing', () => {
  const back = useSitesForTest([]);
  try {
    assert.equal(siteDataLeft(store().get), null);
    assert.equal(siteDataLeft(store({ 'seed.guard': {}, 'seed.partial': {}, 'downloads.paused': { at: 1 } }).get), null);
    assert.equal(siteDataLeft(store({ 'seed.guard': null }).get), null);
  } finally {
    back();
  }
});

test("with no private site, a site's stored data refuses the start, and the reason says what was found and what to do", () => {
  const back = useSitesForTest([]);
  try {
    const guard = siteDataLeft(store({ 'seed.guard': { aa: { seen: 1 }, bb: { seen: 2 } } }).get);
    assert.match(guard ?? '', /2 torrent record\(s\) of a private site's seeding/);
    assert.match(guard ?? '', /no private site in this build/);
    assert.match(guard ?? '', /would not be protected/);
    assert.match(guard ?? '', /Install the version that has the site/);
    assert.match(siteDataLeft(store({ 'seed.partial': { aa: { seen: 1, whole: 5 } } }).get) ?? '', /1 record\(s\) of downloads a private site counts in part/);
    // The mark a build with a site leaves at its start: the site's settings and its account are on this install.
    assert.match(siteDataLeft(store({ [SITES_MARK_KEY]: { ids: ['alpha'], at: 5 } }).get) ?? '', /a build with a private site ran on this install/);
    // What is said never names a site (the mark's ids stay in the store).
    assert.doesNotMatch(siteDataLeft(store({ [SITES_MARK_KEY]: { ids: ['alpha'], at: 5 }, 'seed.guard': { aa: {} } }).get) ?? '', /alpha/);
  } finally {
    back();
  }
});

test('a build with a private site starts whatever is stored, and leaves its mark once', () => {
  const back = useSitesForTest([site('alpha'), site('beta')] as never);
  try {
    const s = store({ 'seed.guard': { aa: { seen: 1 } } });
    assert.equal(siteDataLeft(s.get), null);
    let writes = 0;
    const counted = { get: s.get, set: (k: string, v: unknown) => (writes++, s.set(k, v)) };
    noteSites(counted, 100);
    assert.deepEqual(s.mem.get(SITES_MARK_KEY), { ids: ['alpha', 'beta'], at: 100 });
    noteSites(counted, 200);
    assert.equal(writes, 1, 'the same sites at the next start: nothing is written again');
    assert.deepEqual(s.mem.get(SITES_MARK_KEY), { ids: ['alpha', 'beta'], at: 100 });
  } finally {
    back();
  }
  // With no site, no mark is written.
  const none = useSitesForTest([]);
  try {
    const s = store();
    noteSites(s, 1);
    assert.equal(s.mem.size, 0);
  } finally {
    none();
  }
});

test('Core asks before anything else is started, and ends with a failure so that a version on trial is rolled back', () => {
  const index = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'index.ts'), 'utf8');
  const ask = index.indexOf('siteDataLeft(');
  assert.ok(ask > 0, 'index.ts asks');
  for (const later of ['renameAtStart(', 'startMode(', 'buildHandedOver(', 'await buildServer(db)']) assert.ok(index.indexOf(later) > ask, `${later} comes after the ask`);
  const block = index.slice(ask, index.indexOf('renameAtStart('));
  assert.match(block, /console\.error\(/, 'the reason is written to the log');
  assert.match(block, /process\.exit\(1\)/, 'a start that fails: the launcher counts it');
  assert.ok(block.indexOf('process.exit(1)') < block.indexOf('noteSites('), 'the mark is left only by a start that goes on');
});

test("Core itself, with no private site, ends at once on an install with a site's records, with the reason in its log", { skip: sites().length > 0 && 'this build has a private site: it starts on such an install' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitedata-'));
  try {
    process.env.CINEHARBOR_DATA_DIR ??= dir;
    const { openDb } = await import('../src/db.ts');
    const { StateStore } = await import('../src/discovery/candidates.ts');
    const db = openDb(path.join(dir, 'cineharbor.db'));
    new StateStore(db).set('seed.guard', { aa: { seen: 1 } });
    db.close();
    const core = path.join(import.meta.dirname, '..');
    const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(core, 'src', 'index.ts')], {
      cwd: core,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, CINEHARBOR_DATA_DIR: dir, CINEHARBOR_PORT: '0', DOCKER_HOST: 'unix:///nonexistent.sock' },
    });
    assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /does not start: .*no private site in this build/);
    assert.doesNotMatch(`${r.stdout}${r.stderr}`, /Server listening/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
