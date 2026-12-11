// The path to the screen (screen-path-1): which LG TV, which of its inputs and which switcher port a player reaches
// the screen through, kept per player; and the walk before a play: the TV on, its input, the switcher. Fakes only:
// an LG that answers as told, a switcher driver that answers as told. Made-up names only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ScreenPaths, pathReport, type PathDeps } from '../src/tv/screenpath.ts';
import type { SwitcherDriver } from '../src/tv/switchers.ts';
import type { InputsRead } from '../src/tv/lgpath.ts';

const BOX = 'atv-a1b2c3d4e5f6';
const CAST = 'cast-0f1e2d3c4b5a';
function store() {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
}
function world(o: { power?: 'on' | 'woken' | 'not_paired' | 'unreachable' | 'slow'; switchOk?: boolean; inputs?: InputsRead | 'slow'; driver?: SwitcherDriver; shows?: 'input' | 'other' | 'off' | null; own?: (device: string) => boolean } = {}) {
  const st = store();
  const calls: string[] = [];
  const deps: PathDeps = {
    state: st,
    tvs: () => [{ id: 'uuid:lg-living', name: 'Living Room TV' }],
    lg: {
      turnOn: async (tv) => {
        calls.push(`on ${tv}`);
        if (o.power === 'slow') await new Promise(() => {});
        return o.power === 'slow' ? 'on' : (o.power ?? 'on');
      },
      inputs: async (tv) => {
        calls.push(`inputs ${tv}`);
        if (o.inputs === 'slow') await new Promise(() => {});
        await new Promise((r) => setTimeout(r, 20));
        return o.inputs === undefined || o.inputs === 'slow' ? { ok: true, inputs: [{ id: 'HDMI_1', label: 'HDMI 1' }, { id: 'HDMI_4', label: 'Switcher' }] } : o.inputs;
      },
      switchInput: async (tv, input) => (calls.push(`input ${tv} ${input}`), o.switchOk ?? true),
      shows: async (tv, input) => (calls.push(`shows ${tv} ${input}`), o.shows === undefined ? 'input' : o.shows),
    },
    driver: () => o.driver ?? { kind: 'manual', switchTo: async (n) => (calls.push(`switcher ${n}`), 'manual') },
    ownScreen: (k) => o.own?.(k) ?? false,
  };
  const p = new ScreenPaths(deps);
  Object.assign(p.limits, { tvMs: 200, inputMs: 200, readMs: 200, switcherMs: 200 });
  return { p, st, calls };
}

test('a path is kept per player by its own key: the LG TV, its input and the switcher port; never an address', () => {
  const { p, st } = world();
  const sw = p.addSwitcher({ name: 'Living room switcher', kind: 'manual', ports: 8 });
  assert.ok(sw.ok);
  const id = sw.ok ? sw.id : '';
  assert.deepEqual(p.set(BOX, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher', switcher: id, port: 3 }), { ok: true });
  assert.deepEqual(p.paths()[BOX], { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher', switcher: { id, port: 3 } });
  // Refused: a TV not known, a player key of another shape, a port the switcher does not have, a switcher not known.
  assert.deepEqual(p.set(BOX, { tv: 'uuid:other', input: 'HDMI_4', inputLabel: 'x' }), { ok: false, error: 'tv_unknown' });
  assert.deepEqual(p.set('atv-10.0.0.7', { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'x' }), { ok: false, error: 'bad_device' });
  assert.deepEqual(p.set(BOX, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'x', switcher: id, port: 9 }), { ok: false, error: 'bad_port' });
  assert.deepEqual(p.set(BOX, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'x', switcher: 'nope', port: 2 }), { ok: false, error: 'switcher_unknown' });
  assert.deepEqual(p.set(BOX, { tv: 'uuid:lg-living', input: 'bad input!', inputLabel: 'x' }), { ok: false, error: 'bad_input' });
  // A switcher in use is removed with the paths through it made direct.
  assert.deepEqual(p.removeSwitcher(id), { ok: true });
  assert.equal(p.paths()[BOX].switcher, undefined);
  assert.deepEqual(p.remove(BOX), { ok: true });
  assert.equal(p.paths()[BOX], undefined);
  assert.ok(!JSON.stringify([...st.m]).match(/10\.0\.0/));
});

test('an input chosen by hand (HDMI 1 to 4, when the TV cannot be read) is kept as chosen by hand, and walked by its id as any other', async () => {
  const { p, calls } = world();
  assert.deepEqual(p.set(BOX, { tv: 'uuid:lg-living', input: 'HDMI_3', inputLabel: 'HDMI 3', byHand: true }), { ok: true });
  assert.deepEqual(p.paths()[BOX], { tv: 'uuid:lg-living', input: 'HDMI_3', inputLabel: 'HDMI 3', byHand: true });
  await p.walk(BOX);
  assert.ok(calls.includes('input uuid:lg-living HDMI_3'));
  // Read from the TV afterwards: no longer by hand.
  p.set(BOX, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher' });
  assert.equal(p.paths()[BOX].byHand, undefined);
  // A switcher's input, too.
  const sw = p.addSwitcher({ name: 'Living room switcher', kind: 'manual', ports: 8, tv: 'uuid:lg-living', input: 'HDMI_2', inputLabel: 'HDMI 2', byHand: true });
  const id = sw.ok ? sw.id : '';
  assert.equal(p.switchers()[0].inputByHand, true);
  p.updateSwitcher(id, { name: 'Den switcher' });
  assert.equal(p.switchers()[0].inputByHand, true, 'a new name keeps how the input was chosen');
  p.updateSwitcher(id, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher' });
  assert.equal(p.switchers()[0].inputByHand, undefined);
});

test('the walk before a play: the TV turned on, its input chosen, then the switcher; each step said in fixed words', async () => {
  const { p, calls } = world({ power: 'woken' });
  const sw = p.addSwitcher({ name: 'Living room switcher', kind: 'manual', ports: 8 });
  p.set(BOX, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher', switcher: sw.ok ? sw.id : '', port: 3 });
  const w = await p.walk(BOX);
  assert.deepEqual(calls, ['on uuid:lg-living', 'input uuid:lg-living HDMI_4', 'switcher 3']);
  assert.deepEqual(w?.steps, [{ step: 'tv', end: 'woken' }, { step: 'input', end: 'switched' }, { step: 'switcher', end: 'manual' }]);
  assert.equal(w?.port, 3);
  assert.deepEqual(p.lastWalk(BOX)?.steps, w?.steps);
});

test('a failed step is said plainly and the walk goes on; a TV that cannot be reached skips its input', async () => {
  const a = world({ switchOk: false });
  a.p.set(CAST, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher' });
  assert.deepEqual((await a.p.walk(CAST))?.steps, [{ step: 'tv', end: 'on' }, { step: 'input', end: 'failed' }]);
  const b = world({ power: 'unreachable' });
  b.p.set(CAST, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher' });
  assert.deepEqual((await b.p.walk(CAST))?.steps, [{ step: 'tv', end: 'unreachable' }, { step: 'input', end: 'not_tried' }]);
  assert.deepEqual(b.calls, ['on uuid:lg-living']);
});

test('every step has its limit: a TV that never answers costs its limit, and the walk goes on', async () => {
  const { p } = world({ power: 'slow' });
  p.set(BOX, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher' });
  const t0 = Date.now();
  const w = await p.walk(BOX);
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(w?.steps[0], { step: 'tv', end: 'took_too_long' });
});

test('one walk per player at a time: two plays at once share it; a player with no path has none', async () => {
  const { p, calls } = world();
  p.set(BOX, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher' });
  const [a, b] = await Promise.all([p.walk(BOX), p.walk(BOX)]);
  assert.equal(a, b);
  assert.equal(calls.filter((c) => c.startsWith('on')).length, 1);
  assert.equal(await p.walk(CAST), null);
});

test("the TV's inputs are read from the TV, with its own labels; when it cannot be read, why is said", async () => {
  assert.deepEqual(await world().p.inputs('uuid:lg-living'), { ok: true, inputs: [{ id: 'HDMI_1', label: 'HDMI 1' }, { id: 'HDMI_4', label: 'Switcher' }] });
  for (const why of ['not_paired', 'unreachable', 'refused', 'no_reply'] as const) assert.deepEqual(await world({ inputs: { ok: false, why } }).p.inputs('uuid:lg-living'), { ok: false, why });
  assert.deepEqual(await world().p.inputs('uuid:other'), { ok: false, why: 'tv_unknown' });
});

test('reading a TV\'s inputs keeps to its limit, and two taps on the same TV share one read', async () => {
  const slow = world({ inputs: 'slow' });
  const t0 = Date.now();
  assert.deepEqual(await slow.p.inputs('uuid:lg-living'), { ok: false, why: 'no_reply' });
  assert.ok(Date.now() - t0 < 2000 + 400);
  const { p, calls } = world();
  const [a, b] = await Promise.all([p.inputs('uuid:lg-living'), p.inputs('uuid:lg-living')]);
  assert.equal(a, b);
  assert.equal(calls.filter((c) => c.startsWith('inputs')).length, 1);
  // Over: the next tap reads again.
  await p.inputs('uuid:lg-living');
  assert.equal(calls.filter((c) => c.startsWith('inputs')).length, 2);
});

test("the last read of a TV's inputs is kept in fixed words for the report: how it ended, never a label or an address", async () => {
  const { p } = world({ inputs: { ok: false, why: 'refused' } });
  assert.match(pathReport(p).join('\n'), /the last read of a TV's inputs: none yet/);
  await p.inputs('uuid:lg-living');
  const text = pathReport(p).join('\n');
  assert.match(text, /the last read of a TV's inputs: the TV refused the question; \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
  const ok = world();
  await ok.p.inputs('uuid:lg-living');
  assert.match(pathReport(ok.p).join('\n'), /the last read of a TV's inputs: 2 inputs read/);
  assert.ok(!/Switcher|HDMI|lg-living/.test(pathReport(ok.p).join('\n')));
});

test('the report counts the paths by kind of player and says the last walk in fixed words: no names, no labels, no keys', async () => {
  const { p } = world({ power: 'woken' });
  const sw = p.addSwitcher({ name: 'Living room switcher', kind: 'aten_vs', ports: 8, host: [10, 0, 0, 40].join('.'), tcpPort: 4001 });
  p.set(BOX, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher', switcher: sw.ok ? sw.id : '', port: 3 });
  p.set(CAST, { tv: 'uuid:lg-living', input: 'HDMI_1', inputLabel: 'HDMI 1' });
  await p.walk(BOX);
  const text = pathReport(p).join('\n');
  assert.match(text, /paths set: 1 Apple TV, 1 Google Cast device \(1 through a switcher\)/);
  assert.match(text, /switchers: 1 \(ATEN by its adapter 1, by hand 0\)/);
  assert.match(text, /the last walk \(Apple TV\): the TV woken, the input switched, the switcher by hand \(the line says the port\)/);
  for (const x of ['Living', 'Switcher', 'lg-living', 'a1b2c3', '10.0.0', '4001', 'HDMI_4']) assert.ok(!text.includes(x), x);
});

// --- the switcher's own remote (the owner's addition) ----------------------------------------------------------------
function withSwitcher(o: Parameters<typeof world>[0] = {}) {
  const w = world(o);
  const sw = w.p.addSwitcher({ name: 'Living room switcher', kind: 'manual', ports: 8, tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher' });
  assert.ok(sw.ok);
  return { ...w, id: sw.ok ? sw.id : '' };
}

test("each port of a switcher can be named with the device on it, and linked to a known player; the switcher feeds one TV's input", () => {
  const { p, id } = withSwitcher();
  assert.deepEqual(p.namePort(id, 2, { name: 'Google TV Streamer', device: 'cast-0f1e2d3c4b5a' }), { ok: true });
  assert.deepEqual(p.namePort(id, 5, { name: '  PlayStation\u0007 ' }), { ok: true });
  assert.deepEqual(p.namePort(id, 9, { name: 'x' }), { ok: false, error: 'bad_port' });
  assert.deepEqual(p.namePort(id, 3, { name: 'x', device: 'atv-10.0.0.7' }), { ok: false, error: 'bad_device' });
  const s = p.switchers().find((x) => x.id === id)!;
  assert.deepEqual(s.portNames, { 2: { name: 'Google TV Streamer', device: 'cast-0f1e2d3c4b5a' }, 5: { name: 'PlayStation' } });
  assert.deepEqual([s.tv, s.input, s.inputLabel], ['uuid:lg-living', 'HDMI_4', 'Switcher']);
  // A name cleared: the port has none.
  p.namePort(id, 5, { name: '' });
  assert.deepEqual(Object.keys(p.switchers().find((x) => x.id === id)!.portNames ?? {}), ['2']);
  assert.deepEqual(p.updateSwitcher(id, { tv: 'uuid:other' }), { ok: false, error: 'tv_unknown' });
  assert.deepEqual(p.updateSwitcher(id, { name: 'Den switcher', input: 'HDMI_3', inputLabel: 'HDMI 3' }), { ok: true });
  assert.equal(p.switchers().find((x) => x.id === id)!.input, 'HDMI_3');
});

test("a tap on a port: the TV turned on, turned to the switcher's input, the switcher to that port; answered at once, each step kept", async () => {
  const { p, id, calls } = withSwitcher({ power: 'woken' });
  const r = p.pressPort(id, 2);
  assert.equal(r.ok, true);
  await until(() => !!p.portWalk(id));
  assert.deepEqual(calls, ['on uuid:lg-living', 'input uuid:lg-living HDMI_4', 'switcher 2']);
  assert.deepEqual(p.portWalk(id)?.steps, [{ step: 'tv', end: 'woken' }, { step: 'input', end: 'switched' }, { step: 'switcher', end: 'manual' }]);
  assert.equal(p.portWalk(id)?.port, 2);
  assert.deepEqual(p.pressPort(id, 9), { ok: false, error: 'bad_port' });
  assert.deepEqual(p.pressPort('nope', 1), { ok: false, error: 'switcher_unknown' });
  const bare = p.addSwitcher({ name: 'Spare switcher', kind: 'manual', ports: 4 });
  assert.deepEqual(p.pressPort(bare.ok ? bare.id : '', 1), { ok: false, error: 'no_tv' });
});

test('one walk at a time per TV: a tap while the TV is being walked is told so, and a play walks after it, never beside it', async () => {
  const { p, id, calls } = withSwitcher({ power: 'slow' });
  p.limits.tvMs = 150;
  p.set(BOX, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher', switcher: id, port: 3 });
  const play = p.walk(BOX);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(p.pressPort(id, 2), { ok: false, error: 'busy' });
  await play;
  assert.equal(p.pressPort(id, 2).ok, true);
  await until(() => p.portWalk(id)?.port === 2);
  assert.deepEqual(calls.filter((c) => c.startsWith('on')).length, 2);
});

test('the report counts the switchers\' named ports and their remote, never a name', async () => {
  const { p, id } = withSwitcher();
  p.namePort(id, 2, { name: 'Google TV Streamer' });
  p.pressPort(id, 2);
  await until(() => !!p.portWalk(id));
  const text = pathReport(p).join('\n');
  assert.match(text, /named ports: 1; the last tap of a switcher's port: the TV was on, the input switched, the switcher by hand/);
  assert.ok(!/Streamer|Living/.test(text));
});

async function until(ok: () => boolean, ms = 3000) {
  for (const t0 = Date.now(); !ok(); await new Promise((r) => setTimeout(r, 10))) if (Date.now() - t0 > ms) throw new Error('waited too long');
}

test("the switcher's routes: a port named, a tap answered at once with its time, a busy TV said, and no adapter address in any answer", async () => {
  const Fastify = (await import('fastify')).default;
  const { screenPathRoutes } = await import('../src/routes/screenpath.ts');
  const { p, id } = withSwitcher({ power: 'slow' });
  p.updateSwitcher(id, { host: [10, 0, 0, 40].join('.'), tcpPort: 4001 });
  const app = Fastify();
  await app.register(screenPathRoutes, { paths: p, players: () => [{ key: 'cast-0f1e2d3c4b5a', name: 'Living Room Streamer' }] });
  assert.equal((await app.inject({ method: 'PUT', url: `/api/screen/switchers/${id}/ports/2`, payload: { name: 'Google TV Streamer', device: 'cast-0f1e2d3c4b5a' } })).statusCode, 200);
  const first = await app.inject({ method: 'POST', url: `/api/screen/switchers/${id}/press/2` });
  assert.equal(first.statusCode, 200);
  assert.equal(typeof first.json().since, 'number');
  assert.equal((await app.inject({ method: 'POST', url: `/api/screen/switchers/${id}/press/3` })).statusCode, 409);
  const all = (await app.inject({ url: '/api/screen' })).body;
  assert.ok(!all.includes('10.0.0.40') && !all.includes('4001'), 'no adapter address');
  assert.match(all, /"portNames":\{"2":\{"name":"Google TV Streamer","device":"cast-0f1e2d3c4b5a"\}\}/);
  await app.close();
});

test('what the screen of a path shows now, for "Turn off the TV": the TV first, then a switcher that can be read; one set by hand is taken as set', async () => {
  const at = (n: number | null): SwitcherDriver => ({ kind: 'aten_vs', switchTo: async () => 'switched', port: async () => n });
  const direct = (o: Parameters<typeof world>[0]) => {
    const w = world(o);
    w.p.set(CAST, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher' });
    return w.p;
  };
  assert.equal(await world({}).p.shows(CAST), 'unknown', 'no path');
  assert.equal(await direct({}).shows(CAST), 'input');
  assert.equal(await direct({ shows: 'other' }).shows(CAST), 'other');
  assert.equal(await direct({ shows: 'off' }).shows(CAST), 'off');
  assert.equal(await direct({ shows: null }).shows(CAST), 'unknown');
  const through = (o: Parameters<typeof world>[0], kind: 'manual' | 'aten_vs' = 'aten_vs') => {
    const w = world(o);
    const sw = w.p.addSwitcher({ name: 'Living room switcher', kind, ports: 8, ...(kind === 'aten_vs' ? { host: [10, 0, 0, 40].join('.'), tcpPort: 4001 } : {}) });
    w.p.set(CAST, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher', switcher: sw.ok ? sw.id : '', port: 3 });
    return w.p;
  };
  assert.equal(await through({ driver: at(3) }).shows(CAST), 'input');
  assert.equal(await through({ driver: at(5) }).shows(CAST), 'other', 'the switcher on another port');
  assert.equal(await through({ driver: at(null) }).shows(CAST), 'unknown');
  assert.equal(await through({ driver: at(5), shows: 'other' }).shows(CAST), 'other');
  assert.equal(await through({}, 'manual').shows(CAST), 'input', 'a switcher set by hand cannot be read');
});

test("the inputs' route says why a TV's inputs could not be read, and the log says it in fixed words", async () => {
  const Fastify = (await import('fastify')).default;
  const { screenPathRoutes } = await import('../src/routes/screenpath.ts');
  const lines: string[] = [];
  const { p } = world({ inputs: { ok: false, why: 'not_paired' } });
  const app = Fastify({ logger: { level: 'info', stream: { write: (l: string) => void lines.push(l) } } });
  await app.register(screenPathRoutes, { paths: p });
  assert.deepEqual((await app.inject({ url: '/api/screen/inputs/uuid%3Alg-living' })).json(), { inputs: null, why: 'not_paired' });
  assert.deepEqual((await app.inject({ url: '/api/screen/inputs/uuid%3Aother' })).json(), { inputs: null, why: 'tv_unknown' });
  assert.ok(lines.some((l) => l.includes("A TV's inputs not read: the TV not paired with CineHarbor")), lines.join(''));
  const ok = world();
  const app2 = Fastify();
  await app2.register(screenPathRoutes, { paths: ok.p });
  assert.deepEqual((await app2.inject({ url: '/api/screen/inputs/uuid%3Alg-living' })).json(), { inputs: [{ id: 'HDMI_1', label: 'HDMI 1' }, { id: 'HDMI_4', label: 'Switcher' }] });
  await app.close();
  await app2.close();
});

test("the report's section says each LG TV's address word as Core gives it, and a failing one leaves the rest", () => {
  const { p } = world();
  assert.doesNotMatch(pathReport(p).join('\n'), /LG TV 1/);
  const wired = new ScreenPaths({ state: world().st, tvs: () => [], lg: {} as never, addressLines: () => ['LG TV 1 (paired): not found in the last search'] });
  assert.match(pathReport(wired).join('\n'), /LG TV 1 \(paired\): not found in the last search/);
  const broken = new ScreenPaths({ state: world().st, tvs: () => [], lg: {} as never, addressLines: () => { throw new Error('x'); } });
  assert.match(pathReport(broken).join('\n'), /the last walk: none yet/);
});

test('every save of a path, or of a switcher a path goes through, is counted: what was learned of the old path is not used for the new one', () => {
  const { p } = world();
  const n0 = p.saves;
  p.set(CAST, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher' });
  assert.equal(p.saves, n0 + 1);
  p.set(CAST, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'Switcher' });
  assert.equal(p.saves, n0 + 2, 'the same path saved again counts too');
  const sw = p.addSwitcher({ name: 'Living room switcher', kind: 'manual', ports: 8 });
  const id = sw.ok ? sw.id : '';
  p.updateSwitcher(id, { name: 'Den switcher' });
  assert.equal(p.saves, n0 + 3);
  p.removeSwitcher(id);
  p.remove(CAST);
  assert.equal(p.saves, n0 + 5);
});

test('a player that is its own screen (a Google Cast tablet or hub) has no path: a saved one is kept but ignored, never walked, never listed, never used to turn a TV off, and a new one is refused', async () => {
  const own = new Set<string>();
  const { p, st, calls } = world({ own: (k) => own.has(k) });
  const TABLET = 'cast-ab12cd34ef56';
  // Saved before the tablet was known for what it is.
  assert.deepEqual(p.set(TABLET, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'HDMI 4' }), { ok: true });
  assert.deepEqual(p.set(CAST, { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'HDMI 4' }), { ok: true });
  own.add(TABLET);
  assert.deepEqual(Object.keys(p.paths()), [CAST], 'not listed (nor to the page)');
  assert.equal(await p.walk(TABLET), null, 'never walked');
  assert.deepEqual(calls, [], 'the TV is not touched');
  assert.equal(await p.shows(TABLET), 'unknown', 'no TV to read for "Turn off the TV"');
  assert.deepEqual(p.set(TABLET, { tv: 'uuid:lg-living', input: 'HDMI_1', inputLabel: 'HDMI 1' }), { ok: false, error: 'own_screen' });
  // Kept as it was: a save of another player's path does not drop it (one owner, nothing else undone).
  assert.deepEqual(p.set(CAST, { tv: 'uuid:lg-living', input: 'HDMI_1', inputLabel: 'HDMI 1' }), { ok: true });
  assert.equal((st.get<Record<string, unknown>>('screen.paths') ?? {})[TABLET] !== undefined, true);
  assert.ok(pathReport(p)[0].endsWith('; 1 more kept but ignored (a device that is its own screen)'), pathReport(p)[0]);
  // Taken for a player again (a model said otherwise): its path is back as it was.
  own.clear();
  assert.deepEqual(p.paths()[TABLET], { tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'HDMI 4' });
});
