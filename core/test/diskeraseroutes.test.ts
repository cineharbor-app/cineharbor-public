// The erase's routes (the question, its token, the answer, the card's close), the row's new field in the list of
// the Library disks card, what else is refused while a disk is being erased, and the Add after it. The Mac is made
// up (erasemac.ts); no test here starts docker or the Mac's tool.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { diskRoutes } from '../src/routes/disks.ts';
import { migrateRoutes } from '../src/routes/migrate.ts';
import { libraryLocked } from '../src/routes/api.ts';
import { LibraryDisks } from '../src/system/librarydisks.ts';
import { parsePlainList, type ListedVolume } from '../src/system/disks.ts';
import { settle, setup, ERASE, ERASE_PENDING, LIBRARY_ID, NEW_ID, SSD_ID } from './erasemac.ts';
import { OWNER_EXTERNAL, OWNER_LIST } from './ownerdisks.ts';

type Env = ReturnType<typeof setup>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-eraseroutes-'));

/** The disk routes over the made-up Mac's erase, with a LibraryDisks that only writes down what it was asked. */
async function routes(env = setup(), disks: unknown = { add: async () => ({}), remove: async () => {} }) {
  const app = Fastify();
  await app.register(diskRoutes, { disks: disks as never, state: env.state as never, erase: env.erase });
  const post = async (url: string, payload: object = {}) => {
    const r = await app.inject({ method: 'POST', url, payload });
    return { status: r.statusCode, body: r.json() as Record<string, never> };
  };
  const get = async (url: string) => (await app.inject({ method: 'GET', url })).json() as { job: Record<string, never> | null; pending: unknown[]; look?: { state: string; token?: string; code?: string; repeated?: boolean; show?: unknown } | null };
  const turn = () => (env.erase as unknown as { turn: Promise<unknown> }).turn;
  /** The question asked and read to its end. */
  const look = async (key = SSD_ID) => {
    const id = (await post('/api/library-disks/erase/look', { key })).body.look as string;
    await turn();
    return { id, view: (await get(`/api/library-disks/erase?look=${id}`)).look! };
  };
  return { app, env, post, get, look, turn };
}
const answer = (token: unknown, more: object = {}) => ({ token, typed: 'Spare SSD', name: 'Library 2', ...more });
const ended = (env: Env) => settle(() => !['checking', 'erasing', 'looking'].includes(env.rec()?.phase ?? ''));

test('the question answers at once with a look\'s id; what the Mac says arrives later, and only to whoever names that look', async () => {
  const r = await routes();
  // A Mac that takes its time: the request does not wait for it.
  const m = r.env.erase as unknown as { ask: (c: string, a: string[], ms: number) => Promise<unknown> };
  const real = m.ask;
  let answerNow = () => {};
  const slow = new Promise<void>((ok) => (answerNow = ok));
  m.ask = async (c, a, ms) => (await slow, real(c, a, ms));
  const first = await r.post('/api/library-disks/erase/look', { key: SSD_ID });
  assert.equal(first.status, 200);
  assert.equal(typeof first.body.look, 'string');
  assert.equal((await r.get(`/api/library-disks/erase?look=${first.body.look}`)).look?.state, 'reading');
  answerNow();
  await r.turn();
  const mine = (await r.get(`/api/library-disks/erase?look=${first.body.look}`)).look!;
  assert.equal(mine.state, 'ready');
  assert.match(mine.token!, /^[0-9a-f]{32}$/);
  // A read of the card without a look's id holds no look and no token; another look's id never gives this one's.
  const plain = await r.get('/api/library-disks/erase');
  assert.ok(!('look' in plain) && !JSON.stringify(plain).includes(mine.token!));
  const other = await r.look();
  assert.notEqual(other.view.token, mine.token);
  assert.ok(!JSON.stringify(await r.get(`/api/library-disks/erase?look=${other.id}`)).includes(mine.token!));
  assert.equal((await r.get('/api/library-disks/erase?look=nobody')).look, null);
  await r.app.close();
});

test('two questions asked together (two devices) read the Mac\'s list once', async () => {
  const r = await routes();
  const a = (await r.post('/api/library-disks/erase/look', { key: SSD_ID })).body.look as string;
  const b = (await r.post('/api/library-disks/erase/look', { key: SSD_ID })).body.look as string;
  await r.turn();
  assert.equal(r.env.mac.asked.filter((q) => q === 'diskutil list -plist').length, 1);
  for (const id of [a, b]) assert.equal((await r.get(`/api/library-disks/erase?look=${id}`)).look?.state, 'ready');
  await r.app.close();
});

test('the token is taken once: an answer with none, an old one, a used one, or one from before a restart of Core erases nothing', async () => {
  const none = await routes();
  for (const body of [{}, answer(undefined), answer('0123456789abcdef0123456789abcdef'), answer(null)]) {
    const a = await none.post('/api/library-disks/erase', body);
    assert.deepEqual([a.status, a.body.error], [400, 'erase_question_old']);
  }
  // A request made by hand with a disk's name, mount or device in it: there is no such field.
  const hand = await none.post('/api/library-disks/erase', { mount: '/Volumes/Spare SSD', device: 'disk7s1', key: SSD_ID, uuid: SSD_ID, typed: 'Spare SSD', name: 'Library 2' });
  assert.equal(hand.body.error, 'erase_question_old');
  assert.equal(none.env.rec(), null);

  const old = await routes();
  const q = await old.look();
  old.env.mac.t += 10 * 60_000 + 1;
  assert.equal((await old.post('/api/library-disks/erase', answer(q.view.token))).body.error, 'erase_question_old');
  assert.equal((await old.get(`/api/library-disks/erase?look=${q.id}`)).look, null);

  const used = await routes();
  const u = await used.look();
  const ok = await used.post('/api/library-disks/erase', answer(u.view.token));
  assert.deepEqual([ok.status, ok.body.ok, typeof ok.body.id], [200, true, 'string']);
  await ended(used.env);
  assert.equal((await used.post('/api/library-disks/erase', answer(u.view.token))).body.error, 'erase_question_old');
  // A used look no longer shows its token.
  assert.equal((await used.get(`/api/library-disks/erase?look=${u.id}`)).look?.token, undefined);
  assert.equal(used.env.mac.erased.length, 1);

  const env = setup();
  const before = await routes(env);
  const t = await before.look();
  env.again();
  const after = await routes(env);
  assert.equal((await after.post('/api/library-disks/erase', answer(t.view.token))).body.error, 'erase_question_old');
  for (const r of [none, old, used, before, after]) await r.app.close();
  assert.deepEqual([...none.env.mac.erased, ...old.env.mac.erased, ...env.mac.erased], []);
});

test('two answers with one token in one tick: one job, one refusal; a second device with its own token is told a disk is being erased', async () => {
  const r = await routes();
  const one = await r.look();
  const two = await r.look();
  // The Mac takes its time over the erase.
  r.env.mac.hang = true;
  r.env.mac.tool = () => new Promise(() => {});
  const [a, b] = await Promise.all([r.post('/api/library-disks/erase', answer(one.view.token)), r.post('/api/library-disks/erase', answer(one.view.token))]);
  assert.deepEqual([a.status, b.status].sort(), [200, 400]);
  assert.equal([a, b].find((x) => x.status === 400)!.body.error, 'erase_question_old');
  assert.equal((await r.post('/api/library-disks/erase', answer(two.view.token))).body.error, 'erase_running');
  await settle(() => r.env.rec()?.phase === 'erasing', 50);
  assert.equal(r.env.mac.erased.length, 1);
  await r.app.close();
});

test('a refusal carries its code and what its sentence names', async () => {
  const r = await routes();
  const q = await r.look();
  const bad = await r.post('/api/library-disks/erase', answer(q.view.token, { name: 'Library Disk' }));
  assert.deepEqual([bad.status, bad.body], [400, { error: 'erase_name_library', data: { name: 'Library Disk' } }]);
  r.env.state.set('quiet.all', { phase: 'waiting' });
  const calm = await r.post('/api/library-disks/erase', answer((await r.look()).view.token));
  assert.equal(calm.body.error, 'erase_question_old', 'a question refused for the mode has no token');
  await r.app.close();
});

test('the third "ask again in a few minutes" in a row for one disk says that waiting will not mend it; a question that passes begins the count again', async () => {
  const r = await routes();
  r.env.mac.dead.push('diskutil info');
  const codes: [string | undefined, boolean | undefined][] = [];
  for (let i = 0; i < 3; i++) {
    (r.env.erase as unknown as { listShare: unknown }).listShare = null;
    const v = (await r.look()).view;
    codes.push([v.code, v.repeated]);
  }
  assert.deepEqual(codes, [['erase_library_not_seen', false], ['erase_library_not_seen', false], ['erase_library_not_seen', false]], 'a refusal that does not say "ask again" is never called repeated');
  r.env.mac.dead = ['sysctl'];
  const silent: (boolean | undefined)[] = [];
  for (let i = 0; i < 3; i++) silent.push((await r.look()).view.repeated);
  assert.deepEqual(silent, [false, false, true]);
  r.env.mac.dead = [];
  (r.env.erase as unknown as { listShare: unknown }).listShare = null;
  assert.equal((await r.look()).view.state, 'ready');
  r.env.mac.dead = ['sysctl'];
  assert.equal((await r.look()).view.repeated, false);
  await r.app.close();
});

test('the card\'s close removes an ended record and leaves a running one; the read of the card shows the job and the pending notes', async () => {
  const r = await routes();
  r.env.mac.tool = async () => ({ code: 0, said: '' });
  const q = await r.look();
  const id = (await r.post('/api/library-disks/erase', answer(q.view.token))).body.id as string;
  await r.post('/api/library-disks/erase/close', { id });
  assert.equal((await r.get('/api/library-disks/erase')).job?.id, id, 'a running record was closed');
  await ended(r.env);
  const card = await r.get('/api/library-disks/erase');
  assert.equal(card.job?.phase, 'unknown');
  assert.deepEqual(card.pending.map((p) => (p as { name: string; newName: string }).name), ['Spare SSD']);
  await r.post('/api/library-disks/erase/close', { id });
  const closed = await r.get('/api/library-disks/erase');
  assert.equal(closed.job, null);
  assert.equal(closed.pending.length, 1, 'the note went with the card');
  await r.app.close();
});

// ── What else is refused while a disk is being erased (B15) ──

const record = (phase: string) => ({ id: 'r1', phase, mode: 'ready', target: { uuid: SSD_ID, name: 'Spare SSD', size: 1e12, mount: '/Volumes/Spare SSD', whole: 'disk6' }, newName: 'Library 2', format: 'APFS', startedAt: 1, notes: [], times: {} });

test('while a disk is being checked, erased or looked at nothing else changes which disks there are; an ended record refuses nothing', async () => {
  for (const phase of ['checking', 'erasing', 'looking', 'done', 'failed', 'unknown', 'refused']) {
    const active = ['checking', 'erasing', 'looking'].includes(phase);
    const env = setup();
    env.state.set(ERASE, record(phase));
    assert.equal(libraryLocked(env.state as never), active ? 'disk_erase_running' : null, phase);
    // Add and remove, through their routes.
    const asked: string[] = [];
    const r = await routes(env, { add: async () => (asked.push('add'), {}), remove: async () => void asked.push('remove') });
    const add = await r.post('/api/library-disks/add', { mount: '/Volumes/Other' });
    const remove = await r.post('/api/library-disks/remove', { slug: 'other' });
    assert.deepEqual([add.body.error, remove.body.error], active ? ['disk_erase_running', 'disk_erase_running'] : [undefined, undefined], phase);
    assert.deepEqual(asked, active ? [] : ['add', 'remove']);
    await r.app.close();
    // Connect, the rename of a look-alike, a disconnect: refused before the Mac is asked anything.
    const mac: string[] = [];
    const disks = new LibraryDisks({ get: () => ({ libraryRoot: '/Volumes/Library Disk/CineHarbor', libraryDisks: [] }) } as never, { rememberedDisks: () => [], holds: () => [] } as never, env.state as never, () => {}, { ensure: async () => {}, scan: async () => {} });
    Object.assign(disks as never, { partitions: async () => (mac.push('partitions'), []), listDisks: async () => (mac.push('disks'), []), erasePending: async () => false });
    const why = async (fn: () => Promise<unknown>) => fn().then(() => null, (e: Error) => e.message);
    const got = [await why(() => disks.connect('X')), await why(() => disks.renameTwin('/Volumes/Other')), await why(() => disks.disconnect('main'))];
    if (active) {
      assert.deepEqual(got, ['disk_erase_running', 'disk_erase_running', 'disk_erase_running'], phase);
      assert.deepEqual(mac, []);
    } else assert.ok(!got.includes('disk_erase_running'), phase);
    // A library move's start, "Try again" and "Switch now".
    const moved: string[] = [];
    const app = Fastify();
    await app.register(migrateRoutes, {
      migration: { start: async () => void moved.push('start'), retry: async () => void moved.push('retry'), switchNow: async () => void moved.push('switch'), status: async () => ({ phase: 'idle' }) } as never,
      shrink: {} as never,
      state: env.state,
      erasePending: (m) => env.erase.pendingAt(m),
    });
    const errors = [];
    for (const url of ['start', 'retry', 'switch']) errors.push(((await app.inject({ method: 'POST', url: `/api/library-move/${url}`, payload: { target: '/Volumes/Third Disk' } })).json() as { error?: string }).error);
    assert.deepEqual(errors, active ? ['disk_erase_running', 'disk_erase_running', 'disk_erase_running'] : [undefined, undefined, undefined], phase);
    assert.deepEqual(moved, active ? [] : ['start', 'retry', 'switch']);
    await app.close();
  }
});

test('the note of an erase whose end is not known refuses only its own disk: not a library move to another disk, and it is no "disk being erased"', async () => {
  const env = setup();
  env.mac.tool = async () => ({ code: 0, said: '' });
  const r = await routes(env);
  const q = await r.look();
  await r.post('/api/library-disks/erase', answer(q.view.token));
  await ended(env);
  assert.equal(env.rec()?.phase, 'unknown');
  assert.equal(libraryLocked(env.state as never), null);
  const moved: string[] = [];
  const app = Fastify();
  await app.register(migrateRoutes, { migration: { start: async (t: string) => void moved.push(t), status: async () => ({ phase: 'done' }) } as never, shrink: {} as never, state: env.state, erasePending: (m) => env.erase.pendingAt(m) });
  const start = async (target: string) => ((await app.inject({ method: 'POST', url: '/api/library-move/start', payload: { target } })).json() as { error?: string }).error;
  // The disk with the erase pending is not made the library's disk by a move; another disk is.
  assert.equal(await start('/Volumes/Spare SSD'), 'erase_pending');
  assert.equal(await start('/Volumes/Library Disk'), undefined);
  assert.deepEqual(moved, ['/Volumes/Library Disk']);
  // The move's card: its old disk may have been erased.
  env.state.set('migrate', { phase: 'done', sourceUuid: SSD_ID });
  assert.equal(((await app.inject({ method: 'GET', url: '/api/library-move' })).json() as { oldDisk: string }).oldDisk, 'maybe');
  assert.deepEqual(env.state.get('migrate'), { phase: 'done', sourceUuid: SSD_ID });
  await app.close();
  await r.app.close();
});

test('the server makes a stop, an update and a scan by Organize wait for or refuse an erase, and every change of the library\'s disks asks whether it is locked', () => {
  const src = (f: string) => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
  const server = src('server.ts');
  assert.match(server, /eraseHolds\(new StateStore\(db\)\) \? 'disk_erase_running' : null\);\n    quiet = new QuietAll\(/);
  // One answer for the update and the disk placement stage's restarts (`updateBusy`).
  assert.match(server, /const updateBusy = \(\) => \(organizer\.status\(\)\.phase === 'applying' \? 'organize_running' : eraseHolds\(new StateStore\(db\)\) \? 'disk_erase_running' : selfTestBusy\(\)\);/);
  assert.match(server, /updater\.setBusyCheck\(updateBusy\);/);
  assert.match(server, /organizer\.scanRefused = \(\) => \(eraseActive\(new StateStore\(db\)\) \? 'disk_erase_running' : null\);/);
  assert.match(server, /void diskErase\.resume\(\)\.catch\(/);
  for (const f of ['routes/api.ts', 'routes/disks.ts', 'routes/stack.ts']) assert.ok(src(f).split('libraryLocked(').length > 1, f);
});

// ── The row's new field (B1), and the Add after an erase (B16) ──

const mnt = (name: string) => path.join(tmp, name);
/** A LibraryDisks over made-up mounted disks and the Mac's list as given. */
function card(disks: { name: string; fsType?: string; readOnly?: boolean; id?: string | null }[], listed: ListedVolume[] | null, o: { filed?: boolean; state?: Env['state']; ids?: Record<string, string | null> } = {}) {
  const env = setup();
  const state = o.state ?? env.state;
  let st = { libraryRoot: '/Volumes/Library Disk/CineHarbor', libraryDisks: [] as unknown[], newItemsDisk: 'main' };
  const calls: string[] = [];
  const stack = {
    holds: () => [],
    applyAndWait: async () => void calls.push('apply'),
    engines: () => ({ radarr: { get: async () => [] }, sonarr: { get: async () => [] } }),
    noteExtraDisk: (_root: string, uuid: string | null) => void calls.push(`note ${uuid}`),
    refusesLibraryDisk: () => false,
    rememberedDisks: () => (o.filed === false ? [] : [{ root: '/Volumes/Library Disk/CineHarbor', uuid: LIBRARY_ID, extra: false }]),
  };
  const d = new LibraryDisks({ get: () => st, update: (p: Partial<typeof st>) => void (st = { ...st, ...p }) } as never, stack as never, state as never, () => {}, { ensure: async () => {}, scan: async () => {} });
  const reads = { n: 0 };
  Object.assign(d as never, {
    listDisks: async () => disks.map((x) => ({ device: '/dev/x', mountPoint: mnt(x.name), name: x.name, sizeBytes: 1e12, usedBytes: 1, availableBytes: 1e12, external: true, libraryRoot: '', fsType: x.fsType ?? 'apfs', readOnly: !!x.readOnly })),
    diskList: async () => (reads.n++, listed),
    volumeInfo: async (m: string) => ({ uuid: o.ids?.[m] ?? null, name: path.basename(m) }),
    hardlinks: () => true,
  });
  const rows = async () => (await d.list()).candidates as unknown as { name: string; reason: string | null; erase: unknown; readOnly: boolean; renameTo: string | null; fsType: string }[];
  return { d, rows, reads, calls, env, settings: () => st };
}
/** The owner's list with the mounts of this test's folders. */
const ownerAt = (names: Record<string, string>, external: string | null = OWNER_EXTERNAL) => parsePlainList(OWNER_LIST, external)!.map((v) => (v.name && names[v.name] ? { ...v, mountPoint: mnt(names[v.name]) } : v));
const SSD_ROW = { 'Spare SSD': 'Spare SSD' };

test('the card\'s row of an empty disk carries the erase with the volume\'s own id; ten reads of the card start one read of the Mac\'s list', async () => {
  const c = card([{ name: 'Spare SSD' }], ownerAt(SSD_ROW));
  const all = await Promise.all(Array.from({ length: 10 }, () => c.rows()));
  for (const rows of all) assert.deepEqual(rows.map((r) => [r.name, r.reason, r.erase, r.readOnly]), [['Spare SSD', null, { key: SSD_ID }, false]]);
  assert.equal(c.reads.n, 1);
});

test('a disk that holds a library\'s folders is offered for the erase as the code stands (the gate open), and not while the gate is closed by hand; one that bears the library disk\'s name is renamed first and never offered', async () => {
  fs.mkdirSync(path.join(mnt('Old Copy'), 'CineHarbor', 'Movies', 'A Film'), { recursive: true });
  fs.writeFileSync(path.join(mnt('Old Copy'), 'CineHarbor', 'Movies', 'A Film', 'film.mkv'), 'x');
  const list = ownerAt({ 'Spare SSD': 'Old Copy' });
  // As the server builds the card: nothing set by hand.
  const open = card([{ name: 'Old Copy' }], list);
  assert.deepEqual((await open.rows()).map((r) => [r.reason, r.erase]), [['disk_has_library', { key: SSD_ID }]]);
  // The gate closed through the private member: nothing is offered, and the row says why.
  const closed = card([{ name: 'Old Copy' }], list);
  (closed.d as unknown as { eraseCopies: boolean }).eraseCopies = false;
  assert.deepEqual((await closed.rows()).map((r) => [r.reason, r.erase]), [['disk_has_library', { why: 'erase_copy_later' }]]);
  // An empty disk named like the library disk: the rename, and no erase — the owner is never asked to type his library disk's name.
  const twin = card([{ name: 'Library Disk 1' }], ownerAt({ 'Spare SSD': 'Library Disk 1' }).map((v) => (v.name === 'Spare SSD' ? { ...v, name: 'Library Disk' } : v)));
  const rows = await twin.rows();
  assert.deepEqual(rows.map((r) => [r.reason, r.erase]), [['disk_same_name', null]]);
  assert.ok(rows[0].renameTo);
});

test('a disk the Mac opened for reading only is a row with no Add and the erase: a Windows disk, or any other format', async () => {
  for (const fsType of ['ntfs', 'exfat']) {
    const c = card([{ name: 'Spare SSD', fsType, readOnly: true }], ownerAt(SSD_ROW));
    assert.deepEqual((await c.rows()).map((r) => [r.reason, r.erase, r.readOnly, r.fsType, r.renameTo]), [['read_only', { key: SSD_ID }, true, fsType, null]]);
    await assert.rejects(() => c.d.add(mnt('Spare SSD')), /read_only/);
    assert.deepEqual(c.calls, []);
  }
});

test('not offered: a disk the Mac did not call outside, an id of another form, a disk with an erase pending; a row the Mac\'s list is silent about has no erase at all', async () => {
  const unsaid = card([{ name: 'Spare SSD' }], ownerAt(SSD_ROW, null));
  assert.deepEqual((await unsaid.rows())[0].erase, { why: 'erase_not_external' });
  const form = card([{ name: 'Spare SSD' }], ownerAt(SSD_ROW).map((v) => (v.name === 'Spare SSD' ? { ...v, uuid: 'BBBB-2222' } : v)));
  assert.deepEqual((await form.rows())[0].erase, { why: 'erase_id_form' });
  const pending = card([{ name: 'Spare SSD' }], ownerAt(SSD_ROW));
  pending.env.state.set(ERASE_PENDING, [{ id: 'x', uuid: SSD_ID, partUuid: null, whole: 'disk6', wholeSize: 1, model: null, name: 'Spare SSD', size: 1, newName: 'Library 2', boot: 1, at: 1 }]);
  assert.deepEqual((await pending.rows())[0].erase, { why: 'erase_pending' });
  const silent = card([{ name: 'Spare SSD' }], null);
  assert.deepEqual((await silent.rows()).map((r) => [r.reason, r.erase]), [['disk_unknown', null]]);
  // A disk that is plugged in and not mounted is no row here at all (it has its Connect).
  const none = card([], ownerAt({}));
  assert.deepEqual(await none.rows(), []);
});

test('the erase\'s key is about the volume at the mount now: a volume that came to the mount while the Mac answered gets none', async () => {
  const c = card([{ name: 'Spare SSD' }], ownerAt(SSD_ROW));
  let n = 0;
  // Another volume at the same mount once the list was asked for.
  (c.d as unknown as { volumeKey: (m: string) => string }).volumeKey = () => `key-${n++ < 2 ? 'before' : 'after'}`;
  assert.deepEqual((await c.rows()).map((r) => [r.reason, r.erase]), [['disk_unknown', null]]);
});

test('the Add after an erase adds only the very volume that was made, through the usual add; then the erase\'s card is closed', async () => {
  const done = () => ({ ...record('done'), result: { uuid: NEW_ID, mount: mnt('Library 2'), name: 'Library 2', fsType: 'apfs', partKept: 'yes' } });
  const run = async (said: string | null, sent: string | undefined) => {
    const c = card([{ name: 'Library 2' }], ownerAt({}), { ids: { [mnt('Library 2')]: said } });
    c.env.state.set(ERASE, done());
    const r = await routes(c.env, c.d);
    const a = await r.post('/api/library-disks/add', { mount: mnt('Library 2'), uuid: sent });
    await r.app.close();
    return { a, c };
  };
  // Another disk at that mount, or a disk the Mac names no id for: nothing is added, the card stays.
  for (const said of ['ABABABAB-1111-4111-8111-ABABABABABAB', null]) {
    const { a, c } = await run(said, NEW_ID);
    assert.deepEqual([a.status, a.body.error], [400, said ? 'not_that_disk' : 'not_that_disk']);
    assert.deepEqual(c.calls, []);
    assert.equal(c.env.rec()?.phase, 'done');
    assert.deepEqual(c.settings().libraryDisks, []);
  }
  const { a, c } = await run(NEW_ID.toLowerCase(), NEW_ID);
  assert.equal(a.status, 200);
  assert.deepEqual(c.calls, [`note ${NEW_ID.toLowerCase()}`, 'apply']);
  assert.equal(c.settings().libraryDisks.length, 1);
  assert.equal(c.env.rec(), null, 'the card stayed after the disk was added');
  assert.equal(c.env.state.get<{ phase: string }[]>('disks.eraseLog')?.[0].phase, 'done');
});

test('a disk whose erase is pending is not added and not renamed', async () => {
  const c = card([{ name: 'Spare SSD' }], ownerAt(SSD_ROW), { ids: { [mnt('Spare SSD')]: SSD_ID } });
  c.d.erasePending = async (m) => m === mnt('Spare SSD');
  await assert.rejects(() => c.d.add(mnt('Spare SSD')), /erase_pending/);
  await assert.rejects(() => c.d.renameTwin(mnt('Spare SSD')), /erase_pending/);
  // The question itself failing is a doubt, and a doubt refuses.
  c.d.erasePending = async () => {
    throw new Error('the Mac did not answer');
  };
  await assert.rejects(() => c.d.add(mnt('Spare SSD')), /erase_pending/);
  assert.deepEqual(c.calls, []);
});

test('"Remove it from Plex" is asked through its route: done says how many, a refusal comes with its code', async () => {
  const r = await routes();
  const folders = ['/Volumes/Library Disk/CineHarbor/Movies', '/Volumes/Spare SSD/Films'];
  // Plex takes its time: the request does not wait for it (away from home a request lives 100 seconds).
  let plexAnswers = () => {};
  const slow = new Promise<void>((done) => (plexAnswers = done));
  r.env.world.plexDrop = async (pick) => (await slow, { outcome: 'done', removed: folders.filter(pick), left: [] });
  const ok = await r.post('/api/library-disks/erase/plex-remove', { key: SSD_ID, folder: '/Volumes/Spare SSD/Films' });
  const began = ok.body.plexRemove as unknown as { id: string; phase: string; folder: string; until: number };
  assert.deepEqual([ok.status, ok.body.ok, began.phase, began.folder], [200, true, 'working', '/Volumes/Spare SSD/Films']);
  // The sheet follows it in the erase's status.
  const status = async () => ((await r.get('/api/library-disks/erase')) as unknown as { plexRemove: { id: string; phase: string; end?: string } | null }).plexRemove;
  assert.deepEqual([(await status())?.id, (await status())?.phase], [began.id, 'working']);
  plexAnswers();
  await settle(() => r.env.state.get<{ phase: string }>('disks.erase.plexRemove')?.phase === 'ended');
  assert.deepEqual([(await status())?.id, (await status())?.phase, (await status())?.end], [began.id, 'ended', 'done']);
  const no = await r.post('/api/library-disks/erase/plex-remove', { key: SSD_ID, folder: '/Volumes/Library Disk/CineHarbor/Movies' });
  assert.deepEqual([no.status, no.body.error], [400, 'erase_plex_not_on_disk']);
  // The removal of a library disk says how its Plex folders went.
  const d = await routes(setup(), { remove: async () => ({ plex: { outcome: 'plex_no_answer', removed: 0, left: 0 } }) });
  const rm = await d.post('/api/library-disks/remove', { slug: 'second' });
  assert.deepEqual(rm.body, { ok: true, plex: { outcome: 'plex_no_answer', removed: 0, left: 0 } });
});

// Nov 23: the red lines of moves that did not finish stayed on the card for ever. Each line has an "x" now; its route
// saves the close on the job (the real LibraryDisks over a made-up store).
test('the "x" on a move line: its route saves the close of a move that ended, and refuses one that still runs', async () => {
  const mem = new Map<string, unknown>([['disks.moves', [
    { id: 'cut', kind: 'movie', ids: [1, 2], titles: ['A', 'B'], to: 'main', fromFolders: [], toFolder: '/data/Movies', bytes: 1, startedAt: Date.now() - 7200_000, finishedAt: Date.now() - 3600_000, problem: 'interrupted', left: 2 },
    { id: 'run', kind: 'movie', ids: [3], titles: ['C'], to: 'main', fromFolders: [], toFolder: '/data/Movies', bytes: 1, startedAt: Date.now() - 60_000 },
  ]]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const disks = new LibraryDisks({ get: () => ({ libraryRoot: '/Volumes/Library Disk/CineHarbor', libraryDisks: [] }) } as never, { holds: () => [] } as never, state as never, () => {}, { ensure: async () => {}, scan: async () => {} });
  const r = await routes(setup(), disks);
  const saved = () => (mem.get('disks.moves') as { id: string; closedAt?: number }[]).map((m) => [m.id, typeof m.closedAt]);
  const ok = await r.post('/api/library-disks/move/close', { id: 'cut' });
  assert.deepEqual([ok.status, ok.body], [200, { ok: true }]);
  assert.deepEqual(saved(), [['cut', 'number'], ['run', 'undefined']]);
  const no = await r.post('/api/library-disks/move/close', { id: 'run' });
  assert.deepEqual([no.status, no.body.error], [409, 'move_running']);
  assert.equal((await r.post('/api/library-disks/move/close', {})).status, 200, 'an id that is not on the list is no error (a second device)');
  assert.deepEqual(saved(), [['cut', 'number'], ['run', 'undefined']]);
  await r.app.close();
});
