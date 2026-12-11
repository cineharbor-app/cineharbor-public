// Disk health, step 1, the two certain signs (core/src/system/disksigns.ts): judged, shown on Home and told by Telegram
// once per disk and sign; "I saw it" through the real route (Fastify's inject). A real database; the Mac's log is a
// list of lines the fakes keep (disklogfakes.ts). Made-up names only (Main, Second, Alder Disk 1000).
import './nodocker.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.CINEHARBOR_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'ch-disksigns-'));
const { MIN, HOUR, T0, world, attach, readUntil, events } = await import('./disklogfakes.ts');
const L = await import('../src/system/disklog.ts');
const G = await import('../src/system/disksigns.ts');
const S = await import('../src/system/diskwatchseam.ts');
const { openDb } = await import('../src/db.ts');
const { StateStore } = await import('../src/discovery/candidates.ts');

const DAY = 24 * HOUR;
const MEDIA = (dev = 'disk5s2') => `${dev}: media error.`;
const DAMAGE = (name = 'Second') => `hfs_mark_inconsistent: Runtime corruption detected on ${name}, fsck will be forced on next mount.`;
type W = ReturnType<typeof world>;

/** Main on disk5 and Second on disk6, both library disks; the counters sampled a minute ago. */
function home(o: { now?: number } = {}) {
  const m = world(o);
  attach(m.db, { unit: 1, bsd: 'disk5', volume: 'VOL-MAIN', name: 'Main', first: m.clock.now - 10 * HOUR });
  attach(m.db, { unit: 2, bsd: 'disk6', volume: 'VOL-SECOND', name: 'Second', first: m.clock.now - 10 * HOUR });
  m.roles.set('VOL-MAIN', { watchedAs: 'library', label: 'Main', name: 'Main' });
  m.roles.set('VOL-SECOND', { watchedAs: 'library', label: 'disk 2', name: 'Second' });
  readUntil(m.state, m.clock.now - 7 * MIN);
  countersNow(m);
  return m;
}
const countersNow = (m: W) => m.state.set(S.COUNTERS_KEY, { at: m.clock.now - 30_000 });
/** One more turn, five minutes later, the counters sampled meanwhile. */
async function later(m: W, ms = 5 * MIN) {
  m.clock.now += ms;
  countersNow(m);
  await m.w.tick();
}
const line = (m: W, words: string, ago = 4 * MIN, sender = 'IOStorageFamily') => m.log.push({ at: m.clock.now - ago, sender, words, thread: (m.log.length + 0x500).toString(16) });
const items = (m: W) => m.w.signItems(m.clock.now);
const told = (m: W) => m.db.prepare('SELECT * FROM disk_told ORDER BY volume_id, class').all() as unknown as import('../src/system/disksigns.ts').ToldRow[];

test('a media error line on a library disk shows one Home line and sends one message', async () => {
  const m = home();
  line(m, MEDIA());
  await m.w.tick();
  const it = items(m);
  assert.equal(it.length, 1);
  assert.equal(it[0].id, 'diskSign');
  assert.equal(it[0].level, 'warn');
  assert.deepEqual({ ...it[0].params, first: 'x', last: 'x' }, { key: `${S.key16('VOL-MAIN')}:surface`, sign: 'media', disk: 'Main', n: 1, first: 'x', last: 'x' });
  assert.deepEqual(m.told, [{ sign: 'media', disk: 'Main', at: m.clock.now - 4 * MIN }]);
  assert.equal(told(m)[0].telegram, 'sent');
});

test('a sign is not judged before the log was read two minutes past it, nor before the counters sampled after it (at most 15 minutes)', async () => {
  const m = home();
  m.state.set(S.COUNTERS_KEY, { at: m.clock.now - 10 * MIN });
  line(m, MEDIA(), 150_000);
  await m.w.tick();
  assert.equal(events(m.db)[0].counted, null, 'read only 30 s past it');
  m.clock.now += 5 * MIN;
  await m.w.tick();
  assert.equal(events(m.db)[0].counted, null, 'the counters have not sampled after it');
  m.clock.now += 15 * MIN;
  await m.w.tick();
  assert.equal(events(m.db)[0].counted, 1, 'nothing waits longer than 15 minutes for the counters');
});

test('the damage line within two minutes of that disk leaving belongs to the leaving: nothing is shown; the leaving seen only by the counters counts the same', async () => {
  const m = home();
  line(m, DAMAGE(), 4 * MIN, 'HFS');
  line(m, 'disk6: media is not present.', 4 * MIN - 1500);
  await m.w.tick();
  const e = events(m.db).find((x) => x.kind === 'fs-damage')!;
  assert.equal(e.counted, 0);
  assert.equal(e.why_not, 'with-drop');
  assert.equal(items(m).length, 0);
  assert.equal(m.told.length, 0);
  // Only the counters saw it leave: its attach row ended at the next sample.
  const n = home();
  n.db.prepare('UPDATE disk_attach SET last_at = ?, ended_at = ?, ended_how = ? WHERE unit_id = 2').run(n.clock.now - 5 * MIN, n.clock.now - 4 * MIN + 30_000, 'gone');
  line(n, DAMAGE(), 4 * MIN, 'HFS');
  await n.w.tick();
  assert.equal(events(n.db)[0].why_not, 'with-drop');
});

test('a media error followed by a re-attach is still told (its nearness to the leaving is kept for later)', async () => {
  const m = home();
  line(m, MEDIA(), 4 * MIN);
  line(m, 'disk5: no such device.', 4 * MIN - 2_000);
  await m.w.tick();
  const e = events(m.db).find((x) => x.kind === 'media')!;
  assert.equal(e.counted, 1);
  assert.equal(JSON.parse(e.detail!).nearDrop, true);
  assert.equal(m.told.length, 1);
});

test('a sign on a disk that is not one of Core\'s is stored and never told: only after two judgings five minutes apart', async () => {
  const m = home();
  m.roles.delete('VOL-MAIN');
  line(m, MEDIA());
  await m.w.tick();
  assert.equal(events(m.db)[0].counted, null, 'one read of the roles is never enough');
  // The roles come back at the next read (a file being rewritten): it counts.
  m.roles.set('VOL-MAIN', { watchedAs: 'library', label: 'Main', name: 'Main' });
  await later(m);
  assert.equal(events(m.db)[0].counted, 1);
  const n = home();
  n.roles.delete('VOL-MAIN');
  line(n, MEDIA());
  await n.w.tick();
  await later(n, 2 * MIN);
  assert.equal(events(n.db)[0].counted, null);
  await later(n, 4 * MIN);
  assert.equal(events(n.db)[0].counted, 0);
  assert.equal(events(n.db)[0].why_not, 'not-watched');
  assert.equal(n.told.length, 0);
});

test('a sign on a disk not known yet waits, is told when the disk is known, and after a day is given up; State now marks it meanwhile', async () => {
  const m = home();
  line(m, MEDIA('disk9s1'));
  await m.w.tick();
  assert.equal(events(m.db)[0].counted, null);
  await later(m, 31 * MIN);
  assert.match(L.diskLogLine(m.w.now(), m.clock.now, null, 'darwin').broken.join(), /a certain sign has waited 3\d minutes to be judged/);
  // The counters tie disk9 to Main's volume (it came back under another number before the line).
  m.db.prepare("UPDATE disk_attach SET bsd_under = ' disk5 disk5s1 disk5s2 disk9 disk9s1 ' WHERE unit_id = 1").run();
  await later(m);
  assert.equal(events(m.db)[0].counted, 1);
  assert.equal(JSON.parse(events(m.db)[0].detail!).tie, 'counters');
  const n = home();
  line(n, MEDIA('disk9s1'));
  await n.w.tick();
  await later(n, DAY);
  assert.equal(events(n.db)[0].why_not, 'disk-not-known');
});

test('a sign the counters could not tie is tied by one question to the Mac three minutes later: a media error by its device, also the whole disk of an APFS store', async () => {
  const m = home();
  let asked = 0;
  const answer = (at: number): import('../src/system/diskwatchseam.ts').DiskFacts => ({
    at,
    diskSleepMinutes: 10,
    disks: [
      { volumeId: 'vol-main', device: 'disk8s1', whole: 'disk8', volumeName: 'Main', fsType: 'apfs', stores: ['disk7s2'], bus: 'USB' },
      { volumeId: 'VOL-SECOND', device: 'disk6s2', whole: 'disk6', volumeName: 'Second', fsType: 'hfs', stores: [], bus: 'USB' },
    ],
  });
  m.facts.fn = async () => (asked++, answer(m.clock.now));
  line(m, MEDIA('disk7s2'), 4 * MIN);
  await m.w.tick();
  assert.equal(asked, 0, 'not before the log was read three minutes past it');
  await later(m);
  assert.equal(asked, 1);
  await later(m);
  const e = events(m.db)[0];
  assert.equal(e.volume_id, 'VOL-MAIN');
  assert.equal(JSON.parse(e.detail!).tie, 'facts');
  assert.equal(m.told[0].disk, 'Main');
  assert.equal(asked, 1, 'one question');
  const rep = await m.w.report({ oldSearch: async () => 'old' });
  assert.match(rep.signs, /tied by the Mac's answer/);
  assert.match(rep.signs, /the Mac asked for a sign: 1 times/);
});

test("the damage line is tied by the volume's own name in the Mac's answer; never during a viewing; one question in ten minutes; an answer older than a re-attach is not used for a device", async () => {
  const m = home();
  m.db.prepare('UPDATE disk_attach SET name_key = NULL').run();
  let asked = 0;
  m.facts.fn = async () => {
    asked++;
    return { at: m.clock.now, diskSleepMinutes: null, disks: [{ volumeId: 'VOL-SECOND', device: 'disk6s2', whole: 'disk6', volumeName: 'Second', fsType: 'hfs', stores: [], bus: null }] };
  };
  m.state.set('viewing.state', { on: true, since: m.clock.now - MIN });
  line(m, DAMAGE(), 4 * MIN, 'HFS');
  await m.w.tick();
  await later(m);
  assert.equal(asked, 0, 'nobody asks the Mac while somebody watches');
  m.state.set('viewing.state', { on: false });
  await later(m);
  assert.equal(asked, 1);
  await later(m);
  assert.equal(events(m.db).find((e) => e.kind === 'fs-damage')!.volume_id, 'VOL-SECOND');
  // A device: the answer came after the disk left and came back: device numbers moved, so it is not used.
  const fact = { at: T0 + 20 * MIN, diskSleepMinutes: null, disks: [{ volumeId: 'VOL-SECOND', device: 'disk6s2', whole: 'disk6', volumeName: 'Second', fsType: 'hfs', stores: [], bus: null }] };
  const roles = new Map([['VOL-SECOND', { watchedAs: 'library' as const, label: 'disk 2', name: 'Second' }]]);
  assert.equal(G.tieByFacts({ kind: 'media', at: T0, dev: 'disk6s2' }, fact, roles, true), null);
  assert.equal(G.tieByFacts({ kind: 'media', at: T0, dev: 'disk6s2' }, fact, roles, false)?.volume, 'VOL-SECOND');
  assert.equal(G.tieByFacts({ kind: 'media', at: T0 - HOUR, dev: 'disk6s2' }, fact, roles, false), null, 'more than 30 minutes apart');
  // One question in ten minutes, for all signs.
  const n = home();
  n.db.prepare('DELETE FROM disk_attach').run();
  let k = 0;
  n.facts.fn = async () => (k++, null);
  line(n, MEDIA('disk9s1'));
  line(n, MEDIA('disk7s1'), 3 * MIN);
  await n.w.tick();
  await later(n);
  await later(n);
  assert.equal(k, 1);
  await later(n, 6 * MIN);
  assert.equal(k, 2);
});

test('with no facts reader a sign the counters could not tie waits, and is given up after a day', async () => {
  const m = home();
  m.db.prepare('DELETE FROM disk_attach').run();
  line(m, MEDIA());
  await m.w.tick();
  await later(m, HOUR);
  assert.equal(events(m.db)[0].counted, null);
  await later(m, DAY);
  assert.equal(events(m.db)[0].why_not, 'disk-not-known');
});

test('a sign is told with the counters broken (no attach row at all): the volume is enough', async () => {
  const m = home();
  m.db.prepare('DELETE FROM disk_attach').run();
  m.facts.fn = async () => ({ at: m.clock.now, diskSleepMinutes: null, disks: [{ volumeId: 'VOL-SECOND', device: 'disk6s2', whole: 'disk6', volumeName: 'Second', fsType: 'hfs', stores: [], bus: null }] });
  line(m, MEDIA('disk6s2'));
  await m.w.tick();
  await later(m);
  await later(m);
  assert.equal(m.told.length, 1);
  assert.equal(m.told[0].disk, 'Second');
  assert.equal(told(m)[0].unit_id, null);
});

test('a damage line whose volume name two watched disks share is told once, naming both', async () => {
  const m = home();
  attach(m.db, { unit: 3, bsd: 'disk7', volume: 'VOL-TARGET', name: 'Second', first: m.clock.now - 10 * HOUR });
  m.roles.set('VOL-TARGET', { watchedAs: 'copy-target', label: 'copy target', name: 'Second 1' });
  m.facts.fn = async () => ({
    at: m.clock.now,
    diskSleepMinutes: null,
    disks: [
      { volumeId: 'VOL-SECOND', device: 'disk6s2', whole: 'disk6', volumeName: 'Second', fsType: 'hfs', stores: [], bus: null },
      { volumeId: 'VOL-TARGET', device: 'disk7s2', whole: 'disk7', volumeName: 'Second', fsType: 'hfs', stores: [], bus: null },
    ],
  });
  line(m, DAMAGE(), 4 * MIN, 'HFS');
  await m.w.tick();
  await later(m);
  await later(m);
  assert.deepEqual(m.told.map((t) => ({ ...t, at: 0 })), [{ sign: 'damageEither', disk: 'Second', other: 'Second 1', at: 0 }]);
  const it = items(m);
  assert.equal(it.length, 1);
  assert.equal(it[0].params?.sign, 'damageEither');
  assert.equal(it[0].params?.other, 'Second 1');
});

test('once per disk and sign: ten more lines change the count in the line, not the number of messages, also across a restart of Core', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-ds-')), 'c.db');
  const m = home();
  line(m, MEDIA());
  await m.w.tick();
  assert.equal(m.told.length, 1);
  // A new Core on the same tables: the same rows, a new watch.
  const db = openDb(file);
  for (const t of ['disk_units', 'disk_attach', 'disk_events', 'disk_told', 'state']) {
    const rows = m.db.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[];
    for (const r of rows) db.prepare(`INSERT OR REPLACE INTO ${t} (${Object.keys(r).join(',')}) VALUES (${Object.keys(r).map(() => '?').join(',')})`).run(...(Object.values(r) as never[]));
  }
  const state = new StateStore(db);
  const sent: unknown[] = [];
  const now = { t: m.clock.now };
  const lines: { at: number; words: string }[] = [];
  const w2 = new L.DiskLog({
    db,
    state,
    roles: () => m.roles,
    tell: async (s) => (sent.push(s), 'sent'),
    log: () => {},
    now: () => now.t,
    run: async () => ({ ok: true, stdout: lines.map((l, i) => `${L.localStamp(l.at)}.${String(i).padStart(3, '0')} Df kernel[0:${(i + 0x900).toString(16)}] (IOStorageFamily) ${l.words}`).join('\n'), ms: 1 }),
  });
  now.t += 5 * MIN;
  for (let i = 0; i < 10; i++) lines.push({ at: now.t - 5 * MIN + i * 1000, words: MEDIA() });
  state.set(S.COUNTERS_KEY, { at: now.t });
  await w2.tick();
  assert.equal(sent.length, 0);
  const it = w2.signItems(now.t);
  assert.equal(it[0].params?.n, 11);
  db.close();
});

test('a disk connected again after its damage line changes the line on the next read, also when only the file system\'s "mounted" line says so', async () => {
  const m = home();
  line(m, DAMAGE(), 4 * MIN, 'HFS');
  await m.w.tick();
  assert.equal(items(m)[0].params?.sign, 'damage');
  // The counters see it come back.
  m.db.prepare('UPDATE disk_attach SET ended_at = ?, ended_how = ? WHERE unit_id = 2').run(m.clock.now + 30 * MIN, 'gone');
  attach(m.db, { unit: 2, bsd: 'disk9', volume: 'VOL-SECOND', name: 'Second', first: m.clock.now + 31 * MIN });
  m.clock.now += 40 * MIN;
  const it = items(m)[0];
  assert.equal(it.params?.sign, 'damageBack');
  assert.equal(it.params?.again, new Date(m.clock.now - 9 * MIN).toISOString());
  // No drive known: the file system's own "mounted" line is enough.
  const n = home();
  n.db.prepare('DELETE FROM disk_attach').run();
  n.db.prepare('DELETE FROM disk_units').run();
  n.facts.fn = async () => ({ at: n.clock.now, diskSleepMinutes: null, disks: [{ volumeId: 'VOL-SECOND', device: 'disk6s2', whole: 'disk6', volumeName: 'Second', fsType: 'hfs', stores: [], bus: null }] });
  line(n, DAMAGE(), 4 * MIN, 'HFS');
  await n.w.tick();
  await later(n);
  await later(n);
  assert.equal(items(n)[0].params?.sign, 'damage');
  n.db.prepare("INSERT INTO disk_events (at, last_at, volume_id, kind, source, detail, fold) VALUES (?, ?, 'VOL-SECOND', 'mount-note', 'log', ?, 'x')").run(n.clock.now, n.clock.now, JSON.stringify({ what: 'mounted' }));
  assert.equal(items(n)[0].params?.sign, 'damageBack');
});

test('"I saw it" removes the line for good; a later line shows it again, and a second message goes out only when the first is more than 24 hours old', async () => {
  const m = home();
  line(m, MEDIA());
  await m.w.tick();
  const key = String(items(m)[0].params?.key);
  G.markSeen(m.db, key, m.clock.now);
  assert.equal(items(m).length, 0);
  // A line from before the tap (read late) is counted and changes nothing.
  line(m, MEDIA(), 3 * MIN);
  await later(m, 5 * MIN);
  assert.equal(items(m).length, 0);
  m.clock.now += 5 * MIN;
  line(m, MEDIA(), 2 * MIN);
  await later(m, 10 * MIN);
  assert.equal(items(m).length, 1, 'shown again');
  assert.equal(items(m)[0].params?.n, 1);
  assert.equal(m.told.length, 1, 'no second message within a day');
  G.markSeen(m.db, key, m.clock.now);
  m.clock.now += DAY;
  readUntil(m.state, m.clock.now - 7 * MIN);
  line(m, MEDIA(), 4 * MIN);
  await later(m, 10 * MIN);
  assert.equal(m.told.length, 2);
});

test('"I saw it" through the real route: two taps or two devices are both answered ok and change one row; a key that is not a key is refused; a key of a line already gone is ok', async () => {
  const { default: Fastify } = await import('fastify');
  const { diskHealthRoutes } = await import('../src/routes/diskhealth.ts');
  const m = home();
  line(m, MEDIA());
  await m.w.tick();
  const key = String(items(m)[0].params?.key);
  L.diskLog.instance = m.w;
  const app = Fastify();
  await app.register(diskHealthRoutes, { now: () => m.clock.now });
  try {
    const post = (body: unknown) => app.inject({ method: 'POST', url: '/api/health/disk-sign/seen', payload: body as never });
    for (let i = 0; i < 2; i++) {
      const r = await post({ key });
      assert.equal(r.statusCode, 200);
      assert.deepEqual(r.json(), { ok: true });
    }
    assert.equal(told(m)[0].seen_at, m.clock.now);
    assert.equal(items(m).length, 0);
    for (const bad of [{ key: 'VOL-MAIN:surface' }, { key: `${key}x` }, {}, { key: 7 }]) {
      const r = await post(bad);
      assert.equal(r.statusCode, 400);
      assert.deepEqual(r.json(), { error: 'bad_key' });
    }
    assert.equal((await post({ key: '0123456789abcdef:structure' })).statusCode, 200);
    L.diskLog.instance = null;
    assert.equal((await post({ key })).statusCode, 200, 'no watch at all (not a Mac): ok');
  } finally {
    L.diskLog.instance = null;
    await app.close();
  }
});

test('with "Problems" off, or Telegram not linked, nothing is sent then or later, and the Home line is shown all the same', async () => {
  const m = home();
  m.tg.out = 'off';
  line(m, MEDIA());
  await m.w.tick();
  assert.equal(told(m)[0].telegram, 'off');
  m.tg.out = 'sent';
  await later(m);
  assert.equal(m.told.length, 1, 'asked once, it said off, never again');
  assert.equal(items(m).length, 1);
  // The notifier's own answer.
  const { Notifier } = await import('../src/notify/notifier.ts');
  const mem = new Map<string, unknown>();
  const n = new Notifier({} as never, { get: () => ({}) } as never, { get: () => ({ language: 'en' }) } as never, { get: (k: string) => mem.get(k) ?? null, set: (k: string, v: unknown) => mem.set(k, v) } as never, {} as never);
  assert.equal(await n.onDiskSign({ sign: 'media', disk: 'Main', at: T0 }), 'off', 'not linked');
  const n2 = new Notifier({} as never, { get: () => ({ telegramToken: 'x', telegramChatId: '1' }) } as never, { get: () => ({ language: 'en' }) } as never, { get: (k: string) => mem.get(k) ?? null, set: (k: string, v: unknown) => mem.set(k, v) } as never, {} as never);
  mem.set('notify.prefs', { problems: false });
  assert.equal(await n2.onDiskSign({ sign: 'media', disk: 'Main', at: T0 }), 'off', 'the Problems switch is off');
});

test('a send that failed is tried again; one cut by a restart in the middle, or that ran out of time, is not sent twice; after twelve tries it is given up', async () => {
  const m = home();
  m.tg.out = 'failed';
  line(m, MEDIA());
  await m.w.tick();
  assert.equal(told(m)[0].telegram, 'owed');
  assert.equal(told(m)[0].telegram_tries, 1);
  for (let i = 0; i < 11; i++) await later(m);
  assert.equal(told(m)[0].telegram, 'gave-up');
  assert.equal(m.told.length, 12);
  // Cut by a restart: left 'sending'; two minutes later it counts as sent.
  const n = home();
  line(n, MEDIA());
  n.tg.out = 'sent';
  await n.w.tick();
  n.db.prepare("UPDATE disk_told SET telegram = 'sending', telegram_at = ?").run(n.clock.now);
  await later(n, MIN);
  assert.equal(told(n)[0].telegram, 'sending');
  await later(n, 2 * MIN);
  assert.equal(told(n)[0].telegram, 'sent');
  assert.equal(n.told.length, 1);
  // Ran out of time: Telegram may have it.
  const u = home();
  u.tg.out = 'unsure';
  line(u, MEDIA());
  await u.w.tick();
  assert.equal(told(u)[0].telegram, 'sent');
  await later(u);
  assert.equal(u.told.length, 1);
});

test('the Telegram send that runs out of its time answers "unsure"; one Telegram refused answers "failed"', async () => {
  const { Notifier } = await import('../src/notify/notifier.ts');
  const mem = new Map<string, unknown>();
  const n = new Notifier({} as never, { get: () => ({ telegramToken: 'x', telegramChatId: '1' }) } as never, { get: () => ({ language: 'en' }) } as never, { get: (k: string) => mem.get(k) ?? null, set: (k: string, v: unknown) => mem.set(k, v) } as never, {} as never);
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  (n as unknown as { bot: unknown }).bot = { sendMessage: async () => Promise.reject(timeout) };
  assert.equal(await n.onDiskSign({ sign: 'media', disk: 'Main', at: T0 }), 'unsure');
  (n as unknown as { bot: unknown }).bot = { sendMessage: async () => Promise.reject(new Error('HTTP 400')) };
  assert.equal(await n.onDiskSign({ sign: 'media', disk: 'Main', at: T0 }), 'failed');
});

test('the Telegram sentence escapes a name with < and & and keeps it in one direction inside Hebrew', async () => {
  const { Notifier } = await import('../src/notify/notifier.ts');
  const mem = new Map<string, unknown>();
  const settings = { language: 'he' };
  const n = new Notifier({} as never, { get: () => ({ telegramToken: 'x', telegramChatId: '1' }) } as never, { get: () => settings } as never, { get: (k: string) => mem.get(k) ?? null, set: (k: string, v: unknown) => mem.set(k, v) } as never, {} as never);
  const sent: string[] = [];
  (n as unknown as { bot: unknown }).bot = { sendMessage: async (_c: number, t: string) => void sent.push(t) };
  assert.equal(await n.onDiskSign({ sign: 'damageEither', disk: 'A<B&C', other: 'A<B&C 1', at: T0 }), 'sent');
  assert.ok(sent[0].includes('"⁨A&lt;B&amp;C⁩"'), sent[0]);
  assert.ok(sent[0].includes('"⁨A&lt;B&amp;C 1⁩"'));
  assert.ok(sent[0].startsWith('⚠️ ה-Mac דיווח על נזק'));
  assert.ok(!/failing|dying|healthy|מתקלקל|גוסס|תקין/.test(sent[0]));
  settings.language = 'en';
  await n.onDiskSign({ sign: 'media', disk: 'Main', at: T0 });
  assert.match(sent[1], /^⚠️ The Mac reported that a place on the disk "⁨Main⁩" could not be read or written \(⁨23 November⁩\)\. CineHarbor changed nothing\./);
});

test('the line leaves by itself thirty days after the last report, when the disk is no longer one of Core\'s, and (the damage line) when its volume was erased; a surface sign follows its drive', async () => {
  const m = home();
  line(m, MEDIA());
  line(m, DAMAGE(), 4 * MIN, 'HFS');
  await m.w.tick();
  assert.equal(items(m).length, 2);
  // Both volumes erased: the drives carry new volumes (the counters tied them), and those are library disks.
  m.roles.clear();
  m.roles.set('VOL-MAIN-NEW', { watchedAs: 'library', label: 'Main', name: 'Main' });
  m.roles.set('VOL-SECOND-NEW', { watchedAs: 'library', label: 'disk 2', name: 'Second' });
  attach(m.db, { unit: 1, bsd: 'disk10', volume: 'VOL-MAIN-NEW', first: m.clock.now + MIN });
  attach(m.db, { unit: 2, bsd: 'disk11', volume: 'VOL-SECOND-NEW', first: m.clock.now + MIN });
  const it = items(m);
  assert.deepEqual(it.map((i) => i.params?.sign), ['media'], 'the damage went with the erased volume; the bad place stays with the drive');
  m.roles.clear();
  assert.equal(items(m).length, 0, 'no longer one of Core\'s disks');
  m.roles.set('VOL-MAIN', { watchedAs: 'library', label: 'Main', name: 'Main' });
  m.clock.now += 31 * DAY;
  assert.equal(items(m).length, 0, 'thirty days after the last report');
});

test("a sign on a copy's target names the target's disk", async () => {
  const m = home();
  attach(m.db, { unit: 3, bsd: 'disk7', volume: 'VOL-TARGET', name: 'Big', first: m.clock.now - 10 * HOUR });
  const roles = S.diskRoles({ remembered: [{ root: '/Volumes/Main', uuid: 'VOL-MAIN', extra: false }], extraRoots: [], migrate: { phase: 'copying', source: '/Volumes/Main', target: '/Volumes/Big', sourceUuid: 'VOL-MAIN', targetUuid: 'VOL-TARGET' }, erasePending: [] });
  m.roles.clear();
  for (const [k, v] of roles) m.roles.set(k, v);
  line(m, MEDIA('disk7s2'));
  await m.w.tick();
  assert.equal(m.told[0].disk, 'Big');
  assert.equal(items(m)[0].params?.disk, 'Big');
  assert.match((await m.w.report({ oldSearch: async () => 'old' })).signs, /told: copy target · surface/);
});

test('the item is read fresh with every health answer (never kept with it) and is left out in Core\'s first two minutes; a key is the volume\'s key16 and the class, never the volume id; the morning summary counts it as Home does', async () => {
  const { buildHealth, forgetHealth, telegramProblems } = await import('../src/system/health.ts');
  forgetHealth();
  let shown: import('../src/system/health.ts').HealthItem[] = [];
  const settings = { language: 'en', setupComplete: true, vpn: { provider: 'none' } };
  const mem = new Map<string, unknown>();
  const d = {
    stack: { status: async () => ({ phase: 'ready', containers: [] }), statusSoon: async () => ({ phase: 'ready', containers: [] }), engines: () => ({ qbit: { torrents: async () => [] }, prowlarr: { get: async () => [] } }), holds: () => [] },
    settings: { get: () => settings },
    secrets: { get: () => ({}) },
    state: { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) },
    host: { said: () => ({ state: 'answers' }) },
    network: { look: () => null },
    uptimeS: () => 3600,
    signs: () => shown,
  };
  const m = home();
  line(m, MEDIA());
  await m.w.tick();
  shown = items(m);
  assert.match(String(shown[0].params?.key), /^[0-9a-f]{16}:surface$/);
  assert.ok(!JSON.stringify(shown).includes('VOL-MAIN'));
  const first = await buildHealth(d as never, 60_000);
  assert.equal(first.filter((i) => i.id === 'diskSign').length, 1);
  assert.equal(telegramProblems(first).filter((i) => i.id === 'diskSign').length, 1, 'counted as a problem by the morning summary');
  // Seen: gone at the next answer, although the rest of the answer is kept a minute.
  shown = [];
  assert.equal((await buildHealth(d as never, 60_000)).filter((i) => i.id === 'diskSign').length, 0);
  shown = items(m);
  assert.equal((await buildHealth({ ...d, uptimeS: () => 60 } as never, 60_000)).filter((i) => i.id === 'diskSign').length, 0, 'not in the first two minutes');
  // No watch (not a Mac, a test): no item, and the rest of the answer is whole.
  const none = await buildHealth({ ...d, signs: undefined } as never, 0);
  assert.equal(none.filter((i) => i.id === 'diskSign').length, 0);
  assert.ok(none.some((i) => i.id === 'engines'));
});

test('a database without the told table still gives a health answer and says why in State now', async () => {
  const m = home();
  m.db.exec('DROP TABLE disk_told');
  assert.deepEqual(m.w.signItems(m.clock.now), []);
  assert.match(L.diskLogLine(m.w.now(), m.clock.now, null, 'darwin').broken.join(), /the Home line of disk signs could not be read: no such table: disk_told/);
});

test('pure judging: a seen row and an event before the seeing is counted and the line unchanged; one after it is shown anew', () => {
  const row: import('../src/system/disksigns.ts').ToldRow = { volume_id: 'V', class: 'surface', unit_id: null, other_volume: null, first_at: T0, last_at: T0, n: 1, shown_from: T0, seen_at: T0 + HOUR, telegram: 'sent', telegram_at: T0, telegram_tries: 0 };
  const ev = { readTo: T0 + 10 * HOUR, countersAt: T0 + 10 * HOUR, volume: 'V', other: null, unit: null, watched: 'yes' as const, nearDrop: false };
  assert.deepEqual(G.judgeEvent({ at: T0 + MIN, last_at: T0 + MIN, kind: 'media', n: 2 }, row, ev, T0 + 10 * HOUR), { do: 'count', told: null });
  const r = G.judgeEvent({ at: T0 + 2 * HOUR, last_at: T0 + 2 * HOUR, kind: 'media', n: 2 }, row, ev, T0 + 10 * HOUR);
  assert.equal(r.do, 'count');
  assert.equal(r.do === 'count' && r.told?.seen_at, null);
  assert.equal(r.do === 'count' && r.told?.telegram, 'sent', 'the first message is not a day old');
});
