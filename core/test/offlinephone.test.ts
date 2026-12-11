import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { OFFLINE_KEY, PHONE_RUNS_KEY, OfflineCopies, offlineLine, offlineSection, type OfflineDeps, type OfflineRecord, type PhoneRuns } from '../src/offline/offline.ts';
import { offlineRoutes } from '../src/routes/offline.ts';

/**
 * The phone's copy runs (2 December 2026: a film ready on the Mac at 03:41 reached the phone only at 03:49, and nothing
 * showed why): the phone sends its last runs, Core keeps them per phone, the report prints them, State now marks a ready
 * copy a phone on Wi-Fi keeps failing to take, and every request of a phone is logged.
 */
const PHONE = 'aaaaaaaa11112222';
const OTHER = 'cccccccc33334444';
const MIN = 60_000;
const NOW = Date.parse('2026-12-02T04:30:00.000Z');

function setup(now = NOW) {
  const rec: OfflineRecord = {
    copies: [{ id: 'c1', ratingKey: '10', kind: 'movie', askedAt: now - 60 * MIN, phase: 'prepared', progress: 1, tries: 1, preparedAt: now - 45 * MIN, sizeBytes: 1.2e9, ssd: 'SSD-1', meta: { kind: 'movie', title: 'The Paper Lighthouse', durationSec: 7200, file: '/Volumes/Lib/The Paper Lighthouse.mkv', thumb: '/t' } }],
    items: [{ id: 'i1', deviceId: PHONE, copyId: 'c1', askedAt: now - 60 * MIN }],
  };
  const mem = new Map<string, unknown>([[OFFLINE_KEY, rec]]);
  const d = {
    get: <T,>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null),
    set: (k: string, v: unknown) => void mem.set(k, structuredClone(v)),
    now: () => now,
    version: 'test',
    held: () => 'viewing' as const,
    ssdQuick: () => ({ connected: true, freeBytes: 500e9 }),
    log: () => {},
  } as unknown as OfflineDeps;
  return { copies: new OfflineCopies(d), mem };
}

const run = (at: number, end: string, extra: Record<string, unknown> = {}) => ({
  at,
  ms: 1200,
  trigger: 'copy_now',
  net: 'wifi',
  via: 'home',
  end,
  copied: 0,
  steps: [
    { step: 'network', ok: true },
    { step: 'list', ok: end !== 'list_failed', status: end === 'list_failed' ? 302 : 200, ms: 80 },
  ],
  ...extra,
});

test("a phone's copy runs are kept per phone, the last 20, with no title, address or path, and the report prints them", async () => {
  const { copies, mem } = setup();
  const logged: string[] = [];
  const a = Fastify();
  await a.register(offlineRoutes, { copies, optimize: async () => ({}), poster: async () => null, choices: async () => ({ known: false }), log: (m: string) => void logged.push(m) });
  const runs = Array.from({ length: 25 }, (_, i) => run(NOW - (25 - i) * MIN, i === 24 ? 'list_failed' : 'nothing_to_copy'));
  // A message the phone did not clean: an address, a path and a title must not be kept.
  runs[24].steps.push({ step: 'list', ok: false, error: 'java.net.UnknownHostException: Unable to resolve host "cine.example.org" for https://cine.example.org/api/offline /storage/emulated/0/The Paper Lighthouse' } as never);
  const r = await a.inject({ method: 'POST', url: '/api/offline/phone-log', headers: { 'x-cineharbor-device': PHONE }, payload: { app: '1.9.1', runs } });
  assert.equal(r.statusCode, 200);
  assert.equal((await a.inject({ method: 'POST', url: '/api/offline/phone-log', payload: { runs } })).statusCode, 400, 'no phone named');
  assert.equal((await a.inject({ method: 'POST', url: '/api/offline/phone-log', headers: { 'x-cineharbor-device': OTHER }, payload: { runs: 'x' } })).statusCode, 400);
  const kept = (mem.get(PHONE_RUNS_KEY) as PhoneRuns)[PHONE];
  assert.equal(kept.runs.length, 20, 'the last 20');
  assert.equal(kept.runs[19].end, 'list_failed');
  assert.equal(kept.app, '1.9.1');
  const text = JSON.stringify(kept);
  assert.ok(!/example\.org|storage|Paper Lighthouse/.test(text), text);
  assert.match(text, /UnknownHostException/);
  // The list answer names this phone's last run, for the page.
  const list = (await a.inject({ url: '/api/offline', headers: { 'x-cineharbor-device': PHONE } })).json();
  assert.equal(list.phone.lastRun.end, 'list_failed');
  assert.equal((await a.inject({ url: '/api/offline', headers: { 'x-cineharbor-device': OTHER } })).json().phone, undefined);
  // The report: each run in one line, no title.
  const s = offlineSection(copies.record(), mem.get(PHONE_RUNS_KEY) as PhoneRuns);
  assert.match(s, /the phones' copy tries/);
  assert.match(s, /2026-12-02T04:29:00.000Z .*wifi · home · list_failed .*list failed 302/);
  assert.ok(!/Paper Lighthouse|Volumes/.test(s));
  await a.close();
});

test("every request of a phone about its copies is logged with its route, status and time, and never a title", async () => {
  const { copies } = setup();
  const logged: string[] = [];
  const a = Fastify();
  await a.register(offlineRoutes, { copies, optimize: async () => ({}), poster: async () => null, choices: async () => ({ known: false }), log: (m: string) => void logged.push(m) });
  await a.inject({ url: '/api/offline', headers: { 'x-cineharbor-device': PHONE } });
  await a.inject({ url: '/api/offline/i1/file', headers: { 'x-cineharbor-device': PHONE, range: 'bytes=0-9' } });
  await a.inject({ url: '/api/offline' });
  assert.equal(logged.length, 2, logged.join('\n'));
  assert.match(logged[0], /^Offline copies: phone aaaaaa… GET list 200 \d+ ms$/);
  assert.match(logged[1], /^Offline copies: phone aaaaaa… GET file 404 \d+ ms$/);
  assert.ok(!logged.join(' ').includes('Paper'));
  await a.close();
});

test('State now marks a ready copy a phone on Wi-Fi has not taken for over 30 minutes while its last copy try failed', () => {
  const { copies } = setup();
  const rec = copies.record();
  const failed: PhoneRuns = { [PHONE]: { at: NOW, runs: [run(NOW - 2 * MIN, 'list_failed')] } };
  const l = offlineLine(rec, null, NOW, () => true, failed)!;
  assert.equal(l.broken.length, 1, l.broken.join(' '));
  assert.match(l.broken[0], /ready for 45 min.*phone aaaaaa.*on Wi-Fi.*list_failed/);
  // The last try went well (nothing to copy yet, or it copies now), or it was not on Wi-Fi: no mark.
  assert.equal(offlineLine(rec, null, NOW, () => true, { [PHONE]: { at: NOW, runs: [run(NOW - MIN, 'copied')] } })!.broken.length, 0);
  assert.equal(offlineLine(rec, null, NOW, () => true, { [PHONE]: { at: NOW, runs: [run(NOW - MIN, 'no_wifi', { net: 'cellular' })] } })!.broken.length, 0);
  // Ready only 20 minutes ago: not yet.
  const fresh = { ...rec, copies: rec.copies.map((c) => ({ ...c, preparedAt: NOW - 20 * MIN })) };
  assert.equal(offlineLine(fresh, null, NOW, () => true, failed)!.broken.length, 0);
  // On the phone already: nothing waits.
  const done = { ...rec, items: rec.items.map((i) => ({ ...i, onDeviceAt: NOW - MIN })) };
  assert.equal(offlineLine(done, null, NOW, () => true, failed)!.broken.length, 0);
});

test("Plex's own Downloads: with no list of mobile versions yet the request still goes to Plex, and a refusal says which step and Plex's answer", async () => {
  const { askOptimize, offlineSection: section } = await import('../src/offline/offline.ts');
  const puts: string[] = [];
  const answers: Record<string, unknown> = {
    '/': { MediaContainer: { myPlexSubscription: true } },
    '/library/metadata/21': { MediaContainer: { librarySectionUUID: 'sec-uuid', Metadata: [{ title: 'Episode', grandparentTitle: 'A Show' }] } },
    // A Plex that never made a mobile version: no such list and no such target yet.
    '/playlists?type=42': { MediaContainer: { size: 0 } },
    '/library/tags?type=42': { MediaContainer: { size: 0 } },
  };
  const plex = (put: (p: string) => Promise<void>) => ({ get: async <T,>(p: string) => answers[p] as T, put });
  const ok = await askOptimize(plex(async (p) => void puts.push(p)), '21');
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.match(puts[0], /^\/playlists\/1111\/items\?.*Item%5BtargetTagID%5D=1/, "python-plexapi's own placeholder list and the mobile target");
  const refused = await askOptimize(plex(async () => Promise.reject(new Error('Plex answered 400'))), '21');
  assert.deepEqual(refused, { ok: false, pass: true, why: 'refused', detail: 'the request: Plex answered 400' });
  // The report keeps the last asks: when, the Plex key, the answer and why (never a title).
  const s = section(null, null, [{ at: NOW, ratingKey: '21', ok: false, why: 'refused', detail: 'the request: Plex answered 400' }]);
  assert.match(s, /Plex's own downloads asked:\n  2026-12-02T04:30:00.000Z key 21 refused \(the request: Plex answered 400\)/);
});
