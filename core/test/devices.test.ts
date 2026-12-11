// "Devices at home" (devices-1): one list of every device CineHarbor could play to, the first step of AirPlay and
// Google Cast. Nothing is played. Every packet below is made up in the test, shaped as pyatv (AirPlay) and Google's
// Open Screen (Cast) describe them; nothing is sent on the network and no docker is started.
import './nodocker.ts';
import { test } from 'node:test';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { readDevices, firstQuestion, parseQuestion } from '../src/tv/appletv/mdns.ts';

// --- made-up packets ------------------------------------------------------------------------------------------
const PTR = 12;
const TXT = 16;
const SRV = 33;
const A = 1;
const u16 = (n: number) => Buffer.from([(n >> 8) & 255, n & 255]);
const u32 = (n: number) => Buffer.from([(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
const dnsName = (labels: string[]) => Buffer.concat([...labels.map((l) => Buffer.concat([Buffer.from([Buffer.byteLength(l)]), Buffer.from(l)])), Buffer.from([0])]);
const rr = (name: Buffer, type: number, data: Buffer) => Buffer.concat([name, u16(type), u16(0x8001), u32(120), u16(data.length), data]);
const answer = (rrs: Buffer[]) => Buffer.concat([u16(0), u16(0x8400), u16(0), u16(rrs.length), u16(0), u16(0), ...rrs]);
const txt = (pairs: string[]) => Buffer.concat(pairs.map((p) => Buffer.from(p)).map((b) => Buffer.concat([Buffer.from([b.length]), b])));
export const at = (last: number) => [10, 0, 0, last].join('.');
type Svc = { service: string; name: string; fields: string[] };
/** One box: its services (each a name and TXT fields), one host, one address. */
export function box(host: string, last: number, services: Svc[]): Buffer {
  const rrs: Buffer[] = [];
  const hostName = dnsName([host, 'local']);
  for (const s of services) {
    const inst = dnsName([s.name, s.service, '_tcp', 'local']);
    rrs.push(rr(dnsName([s.service, '_tcp', 'local']), PTR, inst), rr(inst, TXT, txt(s.fields)), rr(inst, SRV, Buffer.concat([u16(0), u16(0), u16(7000), hostName])));
  }
  rrs.push(rr(hostName, A, Buffer.from([10, 0, 0, last])));
  return answer(rrs);
}
const CAST_ID = '0123456789abcdef0123456789abcdef';
export const HOME = [
  // An Apple TV: Companion and AirPlay, one host.
  box('Study-Apple-TV', 7, [
    { service: '_companion-link', name: 'Study Apple TV', fields: ['rpMd=AppleTV14,1', 'rpFl=0x36782'] },
    { service: '_airplay', name: 'Study Apple TV', fields: ['model=AppleTV14,1', 'deviceid=AA:BB:CC:00:11:22', 'features=0x4A7FDFD5,0xBC177FDE'] },
  ]),
  // A HomePod: AirPlay for sound (its model says so, whatever its feature bits).
  box('Kitchen-Speaker', 9, [{ service: '_airplay', name: 'Kitchen Speaker', fields: ['model=AudioAccessory5,1', 'deviceid=AA:BB:CC:00:11:33', 'features=0x4A7FDFD5,0x3C155FDE'] }]),
  // A TV of another maker with AirPlay: video bit 0, and its maker named.
  box('Den-TV', 11, [{ service: '_airplay', name: 'Den TV', fields: ['model=OLED55C2', 'manufacturer=LG Electronics', 'deviceid=AA:BB:CC:00:11:44', 'features=0x7F8AD0,0x38BCF46'] }]),
  // A speaker of another maker: AirPlay sound only (no video bits).
  box('Porch-Speaker', 12, [{ service: '_airplay', name: 'Porch Speaker', fields: ['model=Speaker1', 'manufacturer=Made Up Audio', 'features=0x445F8A00,0x1C340'] }]),
  // A Google TV: Cast with video out (bit 0) and sound (bit 2). Its instance name carries its id: never shown.
  box('Living-Room-TV', 13, [{ service: '_googlecast', name: `Google-TV-Streamer-${CAST_ID}`, fields: [`id=${CAST_ID}`, 'md=Google TV Streamer', 'fn=Living Room TV', 'ca=4101', 've=05', 'st=0', 'rs=', 'cd=ABCDEF'] }]),
  // A Cast speaker: sound only (bit 2, no bit 0).
  box('Bedroom-Speaker', 14, [{ service: '_googlecast', name: 'Nest-Audio-fedcba98765432100123456789abcdef', fields: ['id=fedcba98765432100123456789abcdef', 'md=Nest Audio', 'fn=Bedroom Speaker', 'ca=199172'] }]),
];
/** As the pairing's marks: a keyed hash, never the value itself. */
const mark = (kind: string, value: string) => crypto.createHmac('sha256', 'made-up secret').update(`${kind}:${value}`).digest('hex').slice(0, 12);

test('every device that answers is one device per box: an Apple TV\'s two services are one, and each speaker and TV is its own', () => {
  const found = readDevices(HOME, mark);
  assert.deepEqual(found.devices.map((d) => [d.name, d.services.join('+')]).sort(), [
    ['Bedroom Speaker', 'googlecast'],
    ['Den TV', 'airplay'],
    ['Kitchen Speaker', 'airplay'],
    ['Living Room TV', 'googlecast'],
    ['Porch Speaker', 'airplay'],
    ['Study Apple TV', 'companion+airplay'],
  ]);
  const by = (n: string) => found.devices.find((d) => d.name === n)!;
  assert.deepEqual([by('Study Apple TV').appleTv, by('Study Apple TV').model, by('Study Apple TV').airplayVideo], [true, 'AppleTV14,1', true]);
  assert.deepEqual([by('Kitchen Speaker').model, by('Kitchen Speaker').appleTv], ['AudioAccessory5,1', false]);
  assert.deepEqual([by('Den TV').manufacturer, by('Den TV').airplayVideo, by('Den TV').airplayAudio], ['LG Electronics', true, true]);
  assert.deepEqual([by('Porch Speaker').airplayVideo, by('Porch Speaker').airplayAudio], [false, true]);
  assert.deepEqual([by('Living Room TV').castVideo, by('Living Room TV').castAudio, by('Living Room TV').model], [true, true, 'Google TV Streamer']);
  assert.deepEqual([by('Bedroom Speaker').castVideo, by('Bedroom Speaker').castAudio], [false, true]);
  // The address is kept inside Core (to join the services of one box, and an LG found another way); the ids only as marks.
  assert.deepEqual(by('Den TV').addresses, [at(11)]);
  assert.equal(by('Living Room TV').mark, mark('cast', CAST_ID));
  assert.equal(by('Den TV').mark, mark('deviceid', 'aa:bb:cc:00:11:44'));
  // The field names each service sent, for the report: names only.
  assert.deepEqual(found.fields.googlecast.known, ['ca', 'cd', 'fn', 'id', 'md', 'rs', 'st', 've']);
  assert.ok(found.fields.airplay.known.includes('manufacturer') && found.fields.airplay.known.includes('features'));
});

test('a Cast device without its own shown name is named by its model, never by its record\'s name (which carries its id)', () => {
  const p = box('Some-Cast', 15, [{ service: '_googlecast', name: `Chromecast-${CAST_ID}`, fields: [`id=${CAST_ID}`, 'md=Chromecast', 'ca=5'] }]);
  const [d] = readDevices([p], mark).devices;
  assert.equal(d.name, null);
  assert.equal(d.model, 'Chromecast');
  assert.ok(!JSON.stringify({ ...d, addresses: [] }).includes(CAST_ID));
});

test('the Bonjour question also asks for Google Cast', () => {
  assert.deepEqual(parseQuestion(firstQuestion()).map((q) => q.name), ['_companion-link._tcp.local', '_airplay._tcp.local', '_googlecast._tcp.local']);
});

// --- the list (core/src/tv/devices.ts) ------------------------------------------------------------------------------------
const { DeviceList, deviceLines } = await import('../src/tv/devices.ts');
type LgFound = { ip: string; usn: string; friendlyName?: string; model?: string };
type LgRec = { id: string; ip: string; name: string; paired: boolean };
function world(o: { packets?: Buffer[] | null; lg?: LgFound[]; records?: LgRec[]; paired?: string[]; slow?: boolean; rows?: Record<string, string>; airplay?: string[] } = {}) {
  const w = { t: 1_800_000_000_000, looks: 0, lgSearches: 0, o };
  const list = new DeviceList({
    look: async () => {
      w.looks++;
      if (w.o.slow) await new Promise(() => {});
      return w.o.packets === null ? null : readDevices(w.o.packets ?? HOME, mark);
    },
    lgSearch: async () => (w.lgSearches++, w.o.lg ?? []),
    lgRecords: () => w.o.records ?? [],
    appleTvPaired: (addresses: string[]) => addresses.some((a) => (w.o.paired ?? []).includes(a)),
    // The Apple TV card's row at an address (its name inside Core), and whether that row is set up for AirPlay.
    appleTvRowAt: (addresses: string[]) => addresses.map((a) => w.o.rows?.[a]).find(Boolean) ?? null,
    airplaySetUp: (row: string) => (w.o.airplay ?? []).includes(row),
    mark,
    now: () => w.t,
    limitMs: 300,
  });
  return { w, list };
}
const byName = (v: { devices: { name: string | null }[] }, n: string) => v.devices.find((d) => d.name === n) as unknown as { kind: string; today: string[]; later: string[]; seenNow: boolean; lastSeen: number | null; model: string | null };

test('each device has its kind, what CineHarbor can do with it today, and what it could take later', async () => {
  const { list } = world({ paired: [at(7)] });
  await list.search();
  const v = list.view();
  const row = (n: string) => ((d) => [d.kind, d.today.join(','), d.later.join(','), d.seenNow])(byName(v, n));
  assert.deepEqual(row('Study Apple TV'), ['apple_tv', 'apple_tv_control,airplay_setup', 'airplay_video', true]);
  assert.deepEqual(row('Kitchen Speaker'), ['airplay_audio', 'sound_only', 'airplay_audio', true]);
  assert.deepEqual(row('Den TV'), ['airplay_tv', 'airplay_not', 'airplay_video', true]);
  assert.deepEqual(row('Porch Speaker'), ['airplay_audio', 'sound_only', 'airplay_audio', true]);
  assert.deepEqual(row('Living Room TV'), ['cast_tv', 'cast_play', 'cast_video', true]);
  assert.deepEqual(row('Bedroom Speaker'), ['cast_audio', 'sound_only', 'cast_audio', true]);
  // A paired Apple TV only when its address is a paired box's: the other is not controlled.
  const { list: other } = world({ paired: [] });
  await other.search();
  assert.deepEqual(byName(other.view(), 'Study Apple TV').today, ['airplay_setup']);
});

test('an LG TV found by its own search and by AirPlay is one device, joined by its address inside Core; its name is the one given in CineHarbor', async () => {
  const { list } = world({ lg: [{ ip: at(11), usn: 'uuid:lg-1', friendlyName: 'LG webOS TV' }], records: [{ id: 'uuid:lg-1', ip: at(11), name: 'Den TV', paired: true }] });
  await list.search();
  const v = list.view();
  assert.equal(v.devices.filter((d) => d.name === 'Den TV').length, 1);
  const den = byName(v, 'Den TV');
  assert.deepEqual([den.kind, den.today, den.later], ['lg', ['lg_control'], ['airplay_video']]);
  // Nothing of an address or an identifier reaches the page.
  const page = JSON.stringify(v);
  for (const x of [at(7), at(11), 'uuid:lg-1', CAST_ID, 'AA:BB:CC']) assert.ok(!page.includes(x), x);
});

test('a stored LG TV that did not answer is listed as not seen now, and an LG found only by its own search is listed', async () => {
  const { list } = world({ packets: [], lg: [{ ip: at(21), usn: 'uuid:lg-2', friendlyName: '[LG] webOS TV' }], records: [{ id: 'uuid:lg-3', ip: at(22), name: 'Study TV', paired: true }] });
  await list.search();
  const v = list.view();
  assert.deepEqual([byName(v, '[LG] webOS TV').kind, byName(v, '[LG] webOS TV').seenNow, byName(v, '[LG] webOS TV').today], ['lg', true, ['lg_setup']]);
  assert.deepEqual([byName(v, 'Study TV').kind, byName(v, 'Study TV').seenNow, byName(v, 'Study TV').today], ['lg', false, ['lg_control']]);
});

test('a device that did not answer the next search is not seen now, with when it was last seen; after a day it is dropped', async () => {
  const { w, list } = world();
  await list.search();
  const seenAt = w.t;
  w.t += 2 * 60_000;
  w.o.packets = HOME.slice(1);
  await list.search();
  const apple = byName(list.view(), 'Study Apple TV');
  assert.deepEqual([apple.seenNow, apple.lastSeen], [false, seenAt]);
  assert.equal(byName(list.view(), 'Den TV').seenNow, true);
  // A search that could not be made tells nothing (rule 6): nothing is dropped, and what was seen stays as it was.
  w.o.packets = null;
  w.t += 2 * 60_000;
  await list.search();
  assert.deepEqual([byName(list.view(), 'Study Apple TV').seenNow, byName(list.view(), 'Den TV').seenNow], [false, true]);
  assert.equal(list.view().devices.length, 6);
  assert.equal(list.view().failed, true);
  w.t += 25 * 3600_000;
  w.o.packets = [];
  await list.search();
  assert.equal(list.view().devices.length, 0);
});

test('one search at a time, reused for a minute, and ended by its time limit when the network does not answer', async () => {
  const { w, list } = world();
  assert.equal(list.view().searching, true, 'the first view starts a search');
  list.view();
  await list.search();
  assert.equal(w.looks, 1, 'two views made two searches');
  list.view();
  await list.search();
  assert.equal(w.looks, 1, 'a search of a moment ago was made again');
  w.t += 61_000;
  assert.equal(list.view().searching, true);
  await list.search();
  assert.equal(w.looks, 2);
  // A network that never answers: the search ends at its limit, as one that told nothing.
  w.o.slow = true;
  w.t += 61_000;
  const t0 = Date.now();
  list.view();
  await list.search();
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(list.view().failed, true);
});

test('the report says the devices by kind and the field names each service sent: no names, no ids, no addresses', async () => {
  const { list } = world({ lg: [{ ip: at(11), usn: 'uuid:lg-1' }], records: [{ id: 'uuid:lg-1', ip: at(11), name: 'Den TV', paired: true }] });
  await list.search();
  const lines = deviceLines(list.view(), list.fieldNames(), list.computers());
  assert.equal(lines[0], 'The last search: 0 s ago; seen now: 6, not seen now: 0');
  assert.ok(lines.includes('  by kind: Apple TV 1, TV with AirPlay 0, AirPlay speaker 2, TV with Google Cast 1, Google Cast speaker 1, LG TV 1'), lines.join('\n'));
  // Models of a known shape only (Z-5), and Google's own Cast models by a fixed list.
  assert.ok(lines.includes('  models: AppleTV14,1, AudioAccessory5,1, Google TV Streamer, Nest Audio, OLED55C2, Speaker1'), lines.join('\n'));
  assert.ok(lines.includes('  field names, googlecast: ca, cd, fn, id, md, rs, st, ve'), lines.join('\n'));
  for (const l of lines) assert.ok(!/Study|Kitchen|Den TV|Living|Bedroom|Porch|10\.0\.0|uuid|0123456789abcdef|AA:BB/.test(l), l);
});

test('the page reads the list at once: a search starts behind it, and the answer says it is searching', async () => {
  const Fastify = (await import('fastify')).default;
  const { deviceRoutes } = await import('../src/routes/devices.ts');
  const { w, list } = world();
  const app = Fastify();
  await app.register(deviceRoutes, { devices: list });
  const r = await app.inject({ method: 'GET', url: '/api/devices' });
  assert.equal(r.statusCode, 200);
  assert.deepEqual([r.json().searching, r.json().devices], [true, []]);
  await list.search();
  const again = (await app.inject({ method: 'GET', url: '/api/devices' })).json();
  assert.deepEqual([again.searching, again.devices.length, w.looks], [false, 6, 1]);
  await app.close();
});

test('State now says when the devices were last searched and how many were seen', async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const { w, list } = world();
  await list.search();
  w.t += 3 * 60_000;
  const line = stateNow({ now: w.t, get: () => null, holds: [], engines: { phase: 'ready' }, devices: list.summary() } as never).find((l) => l.machine === 'Devices at home');
  assert.equal(line?.state, 'the last search 3 min ago: 6 seen, 0 not seen now (searched only while the list is shown)');
  const none = stateNow({ now: w.t, get: () => null, holds: [], engines: { phase: 'ready' }, devices: world().list.summary() } as never).find((l) => l.machine === 'Devices at home');
  assert.equal(none, undefined, 'a line before any search');
});

// --- the check of 3187bd06 (Z-1 to Z-7); the first three tests are the check's own -----------------------------------------
const listOf = async (packets: Buffer[], lgRecords: { id: string; ip: string; name: string; paired: boolean }[] = []) => {
  const list = new DeviceList({ look: async () => readDevices(packets, mark), lgSearch: async () => [], lgRecords: () => lgRecords, appleTvPaired: () => false, mark });
  await list.search();
  return list.view().devices;
};

test('an iPhone, an iPad and a Mac at home are not listed as Google Cast speakers or as TVs', async () => {
  const devices = await listOf([
    box('Danas-iPhone', 21, [{ service: '_companion-link', name: "Dana's iPhone", fields: ['rpMd=iPhone14,2'] }]),
    box('Kids-iPad', 22, [{ service: '_companion-link', name: "Noam's iPad", fields: ['rpMd=iPad13,1'] }]),
    box('Mac-mini', 23, [
      { service: '_companion-link', name: 'Mac mini', fields: ['rpMd=Macmini9,1'] },
      { service: '_airplay', name: 'Mac mini', fields: ['model=Macmini9,1', 'features=0x5A7FFFF7,0x1E'] },
    ]),
  ]);
  assert.deepEqual(devices.map((d) => [d.name, d.kind]), []);
});

test('a stored LG TV that does not answer is not taken for another device that now has its old address', async () => {
  const devices = await listOf([box('Den-TV', 11, [{ service: '_airplay', name: 'Den TV', fields: ['model=OLED55C2', 'features=0x7F8AD0,0x38BCF46'] }])], [{ id: 'uuid:lg-1', ip: at(11), name: 'Living room LG', paired: true }]);
  assert.deepEqual(devices.filter((d) => d.seenNow).map((d) => [d.name, d.kind]), [['Den TV', 'airplay_tv']]);
});

test('a failed search leaves what was seen as it was (rule 6)', async () => {
  let fail = false;
  const list = new DeviceList({ look: async () => (fail ? null : readDevices([box('Den-TV', 11, [{ service: '_airplay', name: 'Den TV', fields: ['features=0x1,0x0'] }])], mark)), lgSearch: async () => [], lgRecords: () => [], appleTvPaired: () => false, mark, now: (() => { let t = 0; return () => (t += 61_000); })() });
  await list.search();
  fail = true;
  await list.search();
  assert.equal(list.view().devices[0].seenNow, true);
});

test('phones, tablets and computers are counted for the report, never listed; a device with neither AirPlay nor Google Cast is no device', async () => {
  const found = readDevices([
    box('Danas-iPhone', 21, [{ service: '_companion-link', name: "Dana's iPhone", fields: ['rpMd=iPhone14,2'] }]),
    box('Some-Host', 24, [{ service: '_companion-link', name: 'Something', fields: [] }]),
    box('Study-MacBook', 25, [{ service: '_airplay', name: 'Study MacBook', fields: ['model=MacBookPro18,3', 'features=0x5A7FFFF7,0x1E'] }]),
    ...HOME,
  ], mark);
  assert.equal(found.devices.length, 6);
  assert.equal(found.computers, 3);
  const { list } = world({ packets: [box('Danas-iPhone', 21, [{ service: '_companion-link', name: "Dana's iPhone", fields: ['rpMd=iPhone14,2'] }]), ...HOME] });
  await list.search();
  assert.ok(deviceLines(list.view(), list.fieldNames(), list.computers()).includes('  phones, tablets and computers (not listed): 1'));
});

test('two devices of one kind and one name that send no identifier are two rows', async () => {
  const speaker = (host: string, last: number) => box(host, last, [{ service: '_googlecast', name: `Nest-${host}`, fields: ['md=Nest Audio', 'fn=Kitchen', 'ca=4'] }]);
  const { list } = world({ packets: [speaker('one', 31), speaker('two', 32)] });
  await list.search();
  assert.equal(list.view().devices.filter((d) => d.name === 'Kitchen').length, 2);
});

test('the report prints only models of a known shape, and counts the others', async () => {
  const { list } = world({ packets: [...HOME, box('Home-Made', 33, [{ service: '_airplay', name: 'Home Made', fields: ['model=Danas Speaker', 'features=0x200,0x0'] }])] });
  await list.search();
  const lines = deviceLines(list.view(), list.fieldNames(), list.computers());
  assert.ok(lines.includes('  models: AppleTV14,1, AudioAccessory5,1, Google TV Streamer, Nest Audio, OLED55C2, Speaker1 (and 1 other, not printed)'), lines.join('\n'));
  for (const l of lines) assert.ok(!/Danas/.test(l), l);
});

test("the Apple TVs' report counts no Google Cast device among its other devices", async () => {
  const { readAnswers } = await import('../src/tv/appletv/mdns.ts');
  const withCast = readAnswers(HOME, mark);
  const without = readAnswers(HOME.filter((_, i) => i !== 4 && i !== 5), mark);
  assert.equal(withCast.others, without.others);
});

// --- the re-check of d9161cb1 (R-1, R-2; the check's own tests, with R2's assertion) ---------------------------------------
test('R1 two stored LG TVs: the one that is off is not taken for the other that answers its own search at the old address', async () => {
  const list = new DeviceList({
    look: async () => readDevices([box('LG-B', 11, [{ service: '_airplay', name: '[LG] webOS TV', fields: ['model=OLED55C2', 'manufacturer=LG Electronics', 'features=0x7F8AD0,0x38BCF46'] }])], mark),
    lgSearch: async () => [{ ip: at(11), usn: 'uuid:lg-bedroom', friendlyName: '[LG] webOS TV' }],
    lgRecords: () => [{ id: 'uuid:lg-living', ip: at(11), name: 'Living room LG', paired: true }, { id: 'uuid:lg-bedroom', ip: at(12), name: 'Bedroom LG', paired: true }],
    appleTvPaired: () => false, mark,
  });
  await list.search();
  assert.deepEqual(list.view().devices.filter((d) => d.seenNow).map((d) => d.name), ['Bedroom LG']);
});

test('R1 the same for an LG that answered only its own search: its own id first, an old address of another record never', async () => {
  const list = new DeviceList({
    look: async () => readDevices([], mark),
    lgSearch: async () => [{ ip: at(11), usn: 'uuid:lg-bedroom', friendlyName: '[LG] webOS TV' }],
    lgRecords: () => [{ id: 'uuid:lg-living', ip: at(11), name: 'Living room LG', paired: true }, { id: 'uuid:lg-bedroom', ip: at(12), name: 'Bedroom LG', paired: true }],
    appleTvPaired: () => false, mark,
  });
  await list.search();
  assert.deepEqual(list.view().devices.filter((d) => d.seenNow).map((d) => d.name), ['Bedroom LG']);
});

test('R2 the LG search failing while Bonjour answers: an LG seen only by its own search stays as it was', async () => {
  let fail = false;
  let t = 0;
  const list = new DeviceList({
    look: async () => readDevices([], mark),
    lgSearch: async () => {
      if (fail) throw new Error('no');
      return [{ ip: at(12), usn: 'uuid:lg-bedroom', friendlyName: '[LG] TV' }];
    },
    lgRecords: () => [{ id: 'uuid:lg-bedroom', ip: at(12), name: 'Bedroom LG', paired: true }],
    appleTvPaired: () => false,
    mark,
    now: () => (t += 61_000),
  });
  await list.search();
  fail = true;
  await list.search();
  assert.deepEqual(list.view().devices.map((d) => [d.name, d.seenNow]), [['Bedroom LG', true]]);
});

test("the report prints Google Cast models of a fixed list, in the list's own spelling, exactly; any other Cast model stays counted", async () => {
  const cast = (host: string, last: number, md: string) => box(host, last, [{ service: '_googlecast', name: `x-${host}`, fields: [`md=${md}`, `fn=${host}`, 'ca=5'] }]);
  const { list } = world({ packets: [cast('a', 41, 'Chromecast with Google TV'), cast('b', 42, 'Nest Audio'), cast('c', 43, 'nest audio'), cast('d', 44, 'Nest Audio Dana'), cast('e', 45, 'Google Nest Hub Max')] });
  await list.search();
  const models = deviceLines(list.view(), list.fieldNames(), list.computers()).find((l) => l.startsWith('  models: '));
  assert.equal(models, '  models: Chromecast with Google TV, Google Nest Hub Max, Nest Audio (and 2 others, not printed)');
});

// --- the re-check of e85ac3f3 (R-5) ----------------------------------------------------------------------------------------
test('an LG that answered its own search with an id that is no stored TV is never taken for a stored one by address', async () => {
  const records = [{ id: 'uuid:lg-living', ip: at(11), name: 'Living room LG', paired: true }];
  // With AirPlay at that address too, and alone.
  for (const packets of [[box('LG-New', 11, [{ service: '_airplay', name: '[LG] webOS TV', fields: ['model=OLED48C3', 'manufacturer=LG Electronics', 'features=0x7F8AD0,0x38BCF46'] }])], []]) {
    const list = new DeviceList({ look: async () => readDevices(packets, mark), lgSearch: async () => [{ ip: at(11), usn: 'uuid:lg-guest', friendlyName: '[LG] webOS TV' }], lgRecords: () => records, appleTvPaired: () => false, mark });
    await list.search();
    const v = list.view().devices;
    assert.deepEqual(v.filter((d) => d.name === 'Living room LG').map((d) => [d.seenNow, d.today]), [[false, ['lg_control']]], String(packets.length));
    assert.equal(v.filter((d) => d.seenNow && d.kind === 'lg').length, 1);
    assert.deepEqual(v.find((d) => d.seenNow && d.kind === 'lg')?.today, ['lg_setup']);
  }
});

test('a Cast TV is found again by its mark on a fresh look, with its address and Cast port for Core alone; a speaker, an unknown mark, or a failed look give nothing', async () => {
  const { w, list } = world();
  await list.search();
  const tvs = list.castTvs();
  assert.deepEqual(tvs.map((d) => [d.name, d.model]), [['Living Room TV', 'Google TV Streamer']]);
  const looksBefore = w.looks;
  assert.deepEqual(await list.castTarget(tvs[0].key), { host: at(13), port: 7000, model: 'Google TV Streamer', caps: 4101 });
  assert.equal(w.looks, looksBefore + 1, 'a fresh look, not the list of a minute ago (the TV may have a new address)');
  const speaker = list.view().devices.find((d) => d.kind === 'cast_audio')!;
  assert.equal(await list.castTarget(speaker.key), null);
  assert.equal(await list.castTarget('000000000000'), null);
  w.o.packets = null;
  assert.equal(await list.castTarget(tvs[0].key), null);
  // The page's list never carries the address or the port.
  assert.ok(!JSON.stringify(list.view()).includes(at(13)));
});

// --- devices-2: the card by kind, each kind in words, and what is true today -----------------------------------------
const castBox = (host: string, last: number, name: string, model: string, ca = '4101') =>
  box(host, last, [{ service: '_googlecast', name: `${model.replace(/ /g, '-')}-${crypto.createHash('md5').update(host).digest('hex')}`, fields: [`id=${crypto.createHash('md5').update(host).digest('hex')}`, `md=${model}`, `fn=${name}`, `ca=${ca}`] }]);
type Row = { key: string; kind: string; group: string; label: string; product: string | null; name: string | null; today: string[]; seenNow: boolean };
const rows = (list: InstanceType<typeof DeviceList>) => list.view().devices as unknown as Row[];

test('the card goes by kind: Apple TVs, Google Cast, LG TVs, other AirPlay TVs, speakers; in each, seen now first, then by name', async () => {
  const packets = [...HOME, castBox('Attic-TV', 21, 'Attic TV', 'Chromecast'), castBox('Hall-Screen', 22, 'Hall Screen', 'Google Nest Hub')];
  const { w, list } = world({ packets, lg: [{ ip: at(30), usn: 'uuid:lg-2', friendlyName: 'LG webOS TV' }], records: [{ id: 'uuid:lg-2', ip: at(30), name: 'Bedroom LG', paired: true }, { id: 'uuid:lg-3', ip: at(31), name: 'Attic LG', paired: true }] });
  await list.search();
  // The Chromecast goes quiet: not seen now, so it goes to the end of its own group.
  w.t += 61_000;
  w.o.packets = [...HOME, castBox('Hall-Screen', 22, 'Hall Screen', 'Google Nest Hub')];
  await list.search();
  const v = rows(list);
  assert.deepEqual(
    v.map((d) => [d.group, d.name]),
    [
      ['apple_tv', 'Study Apple TV'],
      ['cast', 'Hall Screen'],
      ['cast', 'Living Room TV'],
      ['cast', 'Attic TV'],
      ['lg', 'Bedroom LG'],
      ['lg', 'Attic LG'],
      ['airplay_tv', 'Den TV'],
      ['speaker', 'Bedroom Speaker'],
      ['speaker', 'Kitchen Speaker'],
      ['speaker', 'Porch Speaker'],
    ],
  );
});

test('each row says its kind in words: Apple TV, the Google device by its own model, a screen with Google Cast by a fixed list, LG TV, speaker', async () => {
  const packets = [...HOME, castBox('Attic-TV', 21, 'Attic TV', 'Chromecast'), castBox('Hall-Screen', 22, 'Hall Screen', 'Google Nest Hub Max'), castBox('Kids-Tablet', 23, 'Kids Tablet', 'Pixel Tablet'), castBox('Guest-TV', 24, 'Guest TV', 'XR-55A80L')];
  const { list } = world({ packets, lg: [{ ip: at(30), usn: 'uuid:lg-2' }], records: [{ id: 'uuid:lg-2', ip: at(30), name: 'Bedroom LG', paired: true }] });
  await list.search();
  const label = (n: string) => ((d) => [d.label, d.product])(rows(list).find((d) => d.name === n)!);
  assert.deepEqual(label('Study Apple TV'), ['apple_tv', null]);
  assert.deepEqual(label('Living Room TV'), ['cast_device', 'Google TV Streamer']);
  assert.deepEqual(label('Attic TV'), ['cast_device', 'Chromecast']);
  assert.deepEqual(label('Hall Screen'), ['cast_screen', null]);
  assert.deepEqual(label('Kids Tablet'), ['cast_screen', null]);
  assert.deepEqual(label('Guest TV'), ['cast_tv', null], 'any other model: a TV with Google Cast');
  assert.deepEqual(label('Bedroom LG'), ['lg', null]);
  assert.deepEqual(label('Den TV'), ['airplay_tv', null]);
  assert.deepEqual(label('Kitchen Speaker'), ['speaker', null]);
  assert.deepEqual(label('Bedroom Speaker'), ['speaker', null]);
  // A screen still plays films by Google Cast: it stays in the watch sheet's list.
  assert.ok(list.castTvs().some((d) => d.name === 'Kids Tablet'));
});

test('each row says what is true today: Google Cast plays, an Apple TV plays directly once set up for AirPlay, an LG is turned on, and what CineHarbor does not play to', async () => {
  // An LG TV that also answers Google Cast.
  const lgCast = box('Den-TV', 11, [
    { service: '_airplay', name: 'Den TV', fields: ['model=OLED55C2', 'manufacturer=LG Electronics', 'deviceid=AA:BB:CC:00:11:44', 'features=0x7F8AD0,0x38BCF46'] },
    { service: '_googlecast', name: 'LG-TV-00112233445566778899aabbccddeeff', fields: ['id=00112233445566778899aabbccddeeff', 'md=OLED55C2', 'fn=Den TV', 'ca=4101'] },
  ]);
  const packets = [...HOME.filter((_, i) => i !== 2), lgCast, box('Guest-TV', 25, [{ service: '_airplay', name: 'Guest TV', fields: ['model=Made-Up-TV1', 'manufacturer=Made Up', 'features=0x7F8AD0,0x38BCF46'] }])];
  const { w, list } = world({ packets, lg: [{ ip: at(11), usn: 'uuid:lg-1' }], records: [{ id: 'uuid:lg-1', ip: at(11), name: 'Den TV', paired: true }], paired: [at(7)], rows: { [at(7)]: 'row0study000' } });
  await list.search();
  const today = (n: string) => rows(list).find((d) => d.name === n)!.today;
  assert.deepEqual(today('Study Apple TV'), ['apple_tv_control', 'airplay_setup']);
  assert.deepEqual(today('Living Room TV'), ['cast_play']);
  assert.deepEqual(today('Den TV'), ['lg_control', 'cast_also']);
  assert.deepEqual(today('Guest TV'), ['airplay_not']);
  assert.deepEqual(today('Kitchen Speaker'), ['sound_only']);
  assert.deepEqual(today('Bedroom Speaker'), ['sound_only']);
  // Set up for AirPlay on its card: said at the next read of the list, with no new search.
  const looks = w.looks;
  w.o.airplay = ['row0study000'];
  assert.deepEqual(today('Study Apple TV'), ['apple_tv_control', 'airplay_play']);
  assert.equal(w.looks, looks);
  // An LG CineHarbor does not control yet: what to do.
  const { list: other } = world({ lg: [{ ip: at(30), usn: 'uuid:lg-9' }] });
  await other.search();
  assert.deepEqual(rows(other).find((d) => d.kind === 'lg')!.today, ['lg_setup']);
  // The row's name inside Core never reaches the page.
  assert.ok(!JSON.stringify(list.view()).includes('row0study000'));
});

// --- backlog item 8: a device that is its own screen has no "Connected to" ---------------------------------------
test('a Google Cast tablet, hub or phone is its own screen, by its model; a Chromecast, a Streamer or another box is a player plugged into a TV; any other model is taken as before', async () => {
  const { castForm, ownScreen } = await import('../src/tv/devices.ts');
  for (const m of ['Pixel Tablet', 'Google Pixel Tablet', 'Lenovo Tab M10']) assert.equal(castForm(m), 'tablet', m);
  for (const m of ['Google Nest Hub', 'Google Nest Hub Max', 'Lenovo Smart Display 8']) assert.equal(castForm(m), 'display', m);
  for (const m of ['Chromecast', 'Chromecast with Google TV', 'Google TV Streamer', 'SHIELD Android TV', 'onn. 4K Streaming Box']) assert.equal(castForm(m), 'player', m);
  for (const m of ['XR-55A80L', '', null]) assert.equal(castForm(m), 'tv', String(m));
  assert.deepEqual((['player', 'tablet', 'display', 'phone', 'tv'] as const).map(ownScreen), [false, true, true, true, false]);

  const packets = [...HOME, castBox('Kitchen-Tablet', 23, 'Kitchen Tablet', 'Pixel Tablet', '4105'), castBox('Hall-Screen', 22, 'Hall Screen', 'Google Nest Hub')];
  const { list } = world({ packets });
  await list.search();
  const v = list.view().devices as unknown as (Row & { ownScreen?: boolean; caps?: number })[];
  const tablet = v.find((d) => d.name === 'Kitchen Tablet')!;
  const streamer = v.find((d) => d.name === 'Living Room TV')!;
  assert.equal(tablet.ownScreen, true);
  assert.equal(tablet.caps, 4105);
  assert.equal(v.find((d) => d.name === 'Hall Screen')!.ownScreen, true);
  assert.equal(streamer.ownScreen, undefined);
  assert.equal(list.ownScreen(tablet.key), true);
  assert.equal(list.ownScreen(streamer.key), false);
  assert.equal(list.ownScreen('000000000000'), false, 'a device not found since Core started: as before');
  assert.equal(list.castTvs().find((d) => d.key === tablet.key)?.form, 'tablet');
  // The report: each Cast device's model (Google's own only), its capability bits and what Core takes it for.
  const lines = deviceLines(list.view(), list.fieldNames(), list.computers());
  assert.ok(lines.includes('  Google Cast device 1: Google Nest Hub, capabilities 4101; a screen of its own, a hub (no "Connected to")'), lines.join('\n'));
  assert.ok(lines.includes('  Google Cast device 2: Pixel Tablet, capabilities 4105; a tablet: its own screen (no "Connected to")'), lines.join('\n'));
  assert.ok(lines.includes('  Google Cast device 3: Google TV Streamer, capabilities 4101; a player plugged into a TV (it has "Connected to")'), lines.join('\n'));
  for (const l of lines) assert.ok(!/Kitchen|Hall|Living/.test(l), l);
});
