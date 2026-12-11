// An LG TV whose address changed (the home router gave it another one): a connection that finds nobody at the saved
// address runs one quick search for LG TVs (shared by callers at once, within the caller's limit), saves the new
// address it finds the TV at by its own id, and tries once more there. Against a stand-in TV on a loopback address of
// this run's own (as lgpath.test.ts does), with a stand-in search. Made-up names only.
import './nodocker.ts';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { lgReadInputs, lgSwitchInput, lgTurnOn } from '../src/tv/lgpath.ts';
import { lgAddress, lgAddressLines, lgFindAgain } from '../src/tv/lgaddress.ts';
import { keepFound, tvRecords, type TvRecord } from '../src/tv/records.ts';
import type { FoundTv } from '../src/tv/lg.ts';
import { foregroundApp, resolvePlayerTv } from '../src/tv/identify.ts';
import { pairTv } from '../src/tv/records.ts';

const net = `127.${1 + ((process.pid >> 9) % 254)}.${(process.pid + 7) & 255}`;
const NEW = `${net}.21`;
const OLD = `${net}.22`;
const OTHER = `${net}.25`;
const asked: string[] = [];
/** Every key a stand-in TV was handed, by its address. */
const keysAt: Record<string, (string | undefined)[]> = { [NEW]: [], [OTHER]: [] };
/** Called when the TV at NEW is asked its model (a pairing does, after the TV accepted). */
let onPair: () => void = () => {};
const server = new WebSocketServer({ host: NEW, port: 3000 });
server.on('connection', (ws) => {
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.type === 'register') keysAt[NEW].push(m.payload['client-key']);
    if (m.type === 'register' && !m.payload['client-key']) {
      return ws.send(JSON.stringify({ type: 'registered', id: m.id, payload: { 'client-key': 'made-up-key' } }));
    }
    if (m.type === 'register') return ws.send(JSON.stringify({ type: m.payload['client-key'] === 'made-up-key' ? 'registered' : 'error', id: m.id, payload: { 'client-key': 'made-up-key' } }));
    asked.push(m.uri);
    if (m.uri === 'ssap://system/getSystemInfo') onPair();
    if (m.uri === 'ssap://tv/getExternalInputList') return ws.send(JSON.stringify({ type: 'response', id: m.id, payload: { returnValue: true, devices: [{ id: 'HDMI_2', label: 'Switcher' }] } }));
    if (m.uri === 'ssap://com.webos.applicationManager/getForegroundAppInfo') return ws.send(JSON.stringify({ type: 'response', id: m.id, payload: { returnValue: true, appId: 'cdp-30' } }));
    if (m.uri === 'ssap://com.webos.service.tvpower/power/getPowerState') return ws.send(JSON.stringify({ type: 'response', id: m.id, payload: { returnValue: true, state: 'Active' } }));
    ws.send(JSON.stringify({ type: 'response', id: m.id, payload: { returnValue: true } }));
  });
});
// Another TV, at the address the Den TV had: it does not know the Den TV's key (refuses it, or asks "allow?").
let otherSays: 'refuse' | 'prompt' = 'refuse';
const other = new WebSocketServer({ host: OTHER, port: 3000 });
other.on('connection', (ws) => {
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.type !== 'register') return;
    keysAt[OTHER].push(m.payload['client-key']);
    if (otherSays === 'prompt') return ws.send(JSON.stringify({ type: 'response', id: m.id, payload: { pairingType: 'PROMPT', returnValue: true } }));
    ws.send(JSON.stringify({ type: 'error', id: m.id, error: '403 cancelled' }));
  });
});
after(() => {
  server.close();
  other.close();
  lgAddress.state = null;
});

function store() {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
}
const DEN: TvRecord = { id: 'uuid:lg-den', ip: OLD, name: 'Den TV', clientKey: 'made-up-key' };
const found = (ip: string, usn = DEN.id): FoundTv => ({ ip, usn, location: `http://${ip}:1/none.xml` });
let searches = 0;
let st = store();
function world(answer: () => Promise<FoundTv[]>) {
  st = store();
  st.set('tvs', [DEN, { id: 'uuid:lg-hall', ip: `${net}.23`, name: 'Hall TV' }]);
  searches = 0;
  lgAddress.state = st as never;
  lgAddress.quietMs = 0;
  lgAddress.search = () => (searches++, answer());
}
const saved = (id = DEN.id) => tvRecords(st as never).find((t) => t.id === id)!;
beforeEach(() => {
  asked.length = 0;
  keysAt[NEW].length = 0;
  keysAt[OTHER].length = 0;
  lgAddress.cutMs = 6000;
});

test("a TV not reached at its saved address is found again by its own id, its new address saved, and its inputs read there", async () => {
  world(async () => [found(NEW), found(`${net}.30`, 'uuid:lg-someone-else')]);
  assert.deepEqual(await lgReadInputs(DEN, 12_000), { ok: true, inputs: [{ id: 'HDMI_2', label: 'Switcher' }] });
  assert.equal(searches, 1);
  assert.equal(saved().ip, NEW);
  assert.equal(saved().clientKey, 'made-up-key', 'the key and the name are kept');
  assert.equal(saved().name, 'Den TV');
  // A TV the search found that is in no record is not added by this search (only the TVs card adds TVs).
  assert.equal(tvRecords(st as never).length, 2);
});

test('the input is switched and the TV said on at its new address', async () => {
  world(async () => [found(NEW)]);
  assert.equal(await lgSwitchInput(DEN, 'HDMI_2', 8000), true);
  assert.ok(asked.includes('ssap://tv/switchInput'));
  world(async () => [found(NEW)]);
  // Woken first (a TV not reached may simply be off), then found at its new address by the search right after, and
  // answering that it is on: it was on, not woken.
  let woke = 0;
  assert.equal(await lgTurnOn({ ...DEN, macs: ['aa:bb:cc:00:11:22'] }, 12_000, async () => void woke++, 200), 'on');
  assert.equal(woke, 1);
  assert.equal(searches, 1);
  assert.equal(saved().ip, NEW);
});

test('which app a TV that moved shows is still asked, at its new address', async () => {
  world(async () => [found(NEW)]);
  assert.equal(await foregroundApp(DEN), 'cdp-30');
  assert.equal(saved().ip, NEW);
});

test('a TV whose address was stale, found again by a search at that same address, is used there', async () => {
  world(async () => [found(OLD)]);
  st.set('tvs', [{ ...DEN, ipStale: true }]);
  const again = await lgFindAgain({ ...DEN, ipStale: true }, 4000);
  assert.equal(again?.ip, OLD);
  assert.equal(again?.ipStale, undefined);
  assert.equal(searches, 1);
  // And so an action on it does not fail: its inputs are read there.
  world(async () => [found(NEW)]);
  st.set('tvs', [{ ...DEN, ip: NEW, ipStale: true }]);
  assert.deepEqual(await lgReadInputs({ ...DEN, ip: NEW, ipStale: true }, 9000), { ok: true, inputs: [{ id: 'HDMI_2', label: 'Switcher' }] });
});

test('two callers at once share one search', async () => {
  let release!: (v: FoundTv[]) => void;
  world(() => new Promise((r) => (release = r)));
  const a = lgFindAgain(DEN, 4000);
  const b = lgFindAgain(DEN, 4000);
  await new Promise((r) => setTimeout(r, 30));
  release([found(NEW)]);
  const [x, y] = await Promise.all([a, b]);
  assert.equal(searches, 1);
  assert.equal(x?.ip, NEW);
  assert.equal(y?.ip, NEW);
});

test('a search that does not find the TV, finds it at the same address, or fails, leaves its address as it was', async () => {
  world(async () => []);
  assert.deepEqual(await lgReadInputs(DEN, 9000), { ok: false, why: 'unreachable' });
  assert.equal(saved().ip, OLD);
  world(async () => [found(OLD)]);
  assert.equal(await lgFindAgain(DEN, 4000), null);
  assert.equal(saved().ip, OLD);
  // A search that could not be made has told nothing (rule 6): nothing saved, and it is not noted as a search.
  world(async () => Promise.reject(new Error('no network')));
  assert.equal(await lgFindAgain(DEN, 4000), null);
  assert.equal(saved().ip, OLD);
  assert.equal(st.get('tv.lgSearch'), null);
});

test('an address another search saved meanwhile is used without a search of its own', async () => {
  world(async () => []);
  st.set('tvs', [{ ...DEN, ip: NEW }]);
  assert.equal((await lgFindAgain(DEN, 4000))?.ip, NEW);
  assert.equal(searches, 0);
});

test('right after a search, another caller is not made to search again: it reads what that search saved', async () => {
  world(async () => []);
  assert.equal(await lgFindAgain(DEN, 4000), null);
  lgAddress.quietMs = 60_000;
  assert.equal(await lgFindAgain(DEN, 4000), null);
  assert.equal(searches, 1);
  lgAddress.quietMs = 0;
});

test("the report says per LG TV whether its saved address is the one the last search found, in fixed words and never an address", () => {
  st = store();
  st.set('tvs', [DEN, { id: 'uuid:lg-hall', ip: `${net}.23`, name: 'Hall TV' }, { id: 'uuid:lg-attic', ip: `${net}.24`, clientKey: 'k' }]);
  assert.match(lgAddressLines(st as never).join('\n'), /no search yet/);
  keepFound(st as never, [found(NEW), found(`${net}.23`, 'uuid:lg-hall')], { add: false, at: Date.UTC(2026, 10, 18, 9, 30), by: 'a TV not reached' });
  const text = lgAddressLines(st as never).join('\n');
  assert.match(text, /the last search for LG TVs \(a TV not reached\): 2026-11-18 09:30 UTC, 2 found/);
  assert.match(text, /LG TV 1 \(paired\): its saved address differs from the one it had: updated at 2026-11-18 09:30 UTC/);
  assert.match(text, /LG TV 2 \(not paired\): its saved address is the same as found/);
  assert.match(text, /LG TV 3 \(paired\): not found in the last search/);
  assert.doesNotMatch(text, /\d+\.\d+\.\d+\.\d+|Den|Hall|uuid/);
});

test('the TVs card adds a TV it finds; a search of its own adds none and matches by id only', () => {
  st = store();
  st.set('tvs', [DEN]);
  keepFound(st as never, [found(OLD, 'uuid:lg-new')], { add: false, at: 1, by: 'Devices at home' });
  assert.equal(tvRecords(st as never).length, 1);
  assert.equal(saved().ip, OLD, 'an unknown TV at a stored address is not taken for the stored one');
  keepFound(st as never, [found(`${net}.40`, 'uuid:lg-new')], { add: true, at: 2, by: 'the TVs card' });
  assert.equal(tvRecords(st as never).length, 2);
});

test('a search that moves a TV onto the address another record holds marks that record\'s address stale: its key never goes there, and a player there is never taken for it', async () => {
  // The Hall TV had the address the Den TV answers from now; the Den TV had another. The search finds only the Den TV.
  const HALL: TvRecord = { id: 'uuid:lg-hall', ip: NEW, name: 'Hall TV', model: 'LG Smart TV', clientKey: 'hall-key', playerId: 'hall-player' };
  world(async () => [found(NEW)]);
  st.set('tvs', [HALL, { ...DEN, model: 'LG Smart TV', playerId: 'den-player' }]);
  keepFound(st as never, [found(NEW)], { add: false, at: Date.now(), by: 'a TV not reached' });
  assert.equal(saved().ip, NEW);
  assert.equal(saved('uuid:lg-hall').ipStale, true);
  assert.equal(saved().ipStale, undefined);
  assert.match(lgAddressLines(st as never).join('\n'), /LG TV 1 \(paired\): its saved address is another TV's now \(stale\)/);
  // The Hall TV is not reached at a stale address (a search does not find it): its key is never sent to the Den TV.
  world(async () => [found(NEW)]);
  st.set('tvs', [HALL, { ...DEN, ip: NEW }].map((t) => (t.id === HALL.id ? { ...t, ipStale: true } : t)));
  assert.deepEqual(await lgReadInputs({ ...HALL, ipStale: true }, 9000), { ok: false, why: 'unreachable' });
  assert.equal(await lgSwitchInput(HALL, 'HDMI_1', 9000), false);
  assert.equal(await foregroundApp(HALL), null);
  assert.ok(!keysAt[NEW].includes('hall-key'), keysAt[NEW].join());
  // A player answering from that address is the Den TV's, never the Hall TV's.
  const plex = { raw: async () => ({ MediaContainer: { Metadata: [{ Player: { machineIdentifier: 'new-player', address: NEW } }] } }), players: async () => [] };
  st.set('tvs', [{ ...HALL, ipStale: true, playerId: 'new-player' }, { ...DEN, ip: NEW, model: 'LG Smart TV', playerId: 'new-player' }]);
  const tv = await resolvePlayerTv(st as never, 'new-player', true, false, plex as never);
  assert.equal(tv?.id, DEN.id);
  // Found again later at an address of its own: no longer stale.
  keepFound(st as never, [found(`${net}.26`, HALL.id)], { add: false, at: Date.now(), by: 'Devices at home' });
  assert.equal(saved(HALL.id).ipStale, undefined);
});

for (const says of ['refuse', 'prompt'] as const) {
  test(`a kept key the TV at the saved address ${says === 'refuse' ? 'refuses' : 'answers with "allow?"'} is taken for another TV there: one search, and the TV read at its new address, never waiting on the question`, async () => {
    otherSays = says;
    world(async () => [found(NEW)]);
    st.set('tvs', [{ ...DEN, ip: OTHER }]);
    const t0 = Date.now();
    assert.deepEqual(await lgReadInputs({ ...DEN, ip: OTHER }, 12_000), { ok: true, inputs: [{ id: 'HDMI_2', label: 'Switcher' }] });
    assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
    assert.equal(searches, 1);
    assert.equal(saved().ip, NEW);
  });
}

test("the record found again is used with its own saved key, not the caller's older copy", async () => {
  world(async () => [found(NEW)]);
  assert.equal(await lgSwitchInput({ ...DEN, clientKey: 'an-older-copy' }, 'HDMI_2', 9000), true);
  assert.deepEqual(keysAt[NEW], ['made-up-key']);
});

test('a TV that is off is woken before any search, and searched for once more after the wake, past the quiet time, where it came up at a new address', async () => {
  const events: string[] = [];
  let n = 0;
  // From the first search on, a quiet time no ordinary search would get past.
  world(async () => (events.push('search'), (lgAddress.quietMs = 60_000), ++n === 1 ? [] : [found(NEW)]));
  st.set('tvs', [{ ...DEN, macs: ['aa:bb:cc:00:11:22'] }]);
  const end = await lgTurnOn({ ...DEN, macs: ['aa:bb:cc:00:11:22'] }, 12_000, async () => void events.push('wake'), 200, 600);
  assert.equal(end, 'woken');
  assert.equal(events[0], 'wake');
  assert.deepEqual(events.filter((e) => e === 'search'), ['search', 'search']);
  assert.equal(saved().ip, NEW);
  lgAddress.quietMs = 0;
});

test("a search that ran past its cut writes nothing; a search's answer older than a record's last change does not undo it", async () => {
  let release!: (v: FoundTv[]) => void;
  world(() => new Promise((r) => (release = r)));
  lgAddress.cutMs = 100;
  assert.equal(await lgFindAgain(DEN, 4000), null);
  release([found(NEW)]);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(saved().ip, OLD);
  // A search that began before the record last changed: its address for it is older, and is not taken.
  st.set('tvs', [{ ...DEN, ip: NEW, ipChangedAt: 2000 }]);
  keepFound(st as never, [found(OLD)], { add: false, at: 3000, since: 1000, by: 'Devices at home' });
  assert.equal(saved().ip, NEW);
});

test('a pairing saves the key on the list as it is after its waits: a name given meanwhile and when its address changed are kept', async () => {
  world(async () => []);
  st.set('tvs', [{ id: DEN.id, ip: NEW, ipChangedAt: 1234 }]);
  onPair = () => st.set('tvs', [{ id: DEN.id, ip: NEW, ipChangedAt: 1234, name: 'Den TV' }]);
  await pairTv(st as never, `lg:${DEN.id}`, true, async () => 0);
  onPair = () => {};
  assert.equal(saved().clientKey, 'made-up-key');
  assert.equal(saved().name, 'Den TV');
  assert.equal(saved().ipChangedAt, 1234);
  // A TV whose saved address is stale is not paired at it (that address is another TV's now).
  st.set('tvs', [{ id: DEN.id, ip: NEW, ipStale: true }]);
  await assert.rejects(pairTv(st as never, `lg:${DEN.id}`, true, async () => 0), /tv_unreachable/);
});

// Last: the search it starts never ends, and is let go only after its own bound.
test("the whole thing keeps to the caller's limit, even when the search does not end", async () => {
  world(() => new Promise(() => {}));
  const t0 = Date.now();
  assert.deepEqual(await lgReadInputs(DEN, 7500), { ok: false, why: 'unreachable' });
  assert.ok(Date.now() - t0 < 7800, `took ${Date.now() - t0} ms`);
  assert.equal(saved().ip, OLD);
});
