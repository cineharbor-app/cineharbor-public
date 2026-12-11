import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// The report finds the Apple TVs of the home by Bonjour and prints what kind each is. Nothing here was tried on a
// real Apple TV: every packet below is made up in the test, shaped as the open implementations describe them.
// Nothing is sent on the network: the Mac's side of the look is a member the tests replace.

// --- made-up packets ------------------------------------------------------------------------------------------
const PTR = 12;
const TXT = 16;
const SRV = 33;
const A = 1;
const AAAA = 28;
const u16 = (n: number) => Buffer.from([(n >> 8) & 255, n & 255]);
const u32 = (n: number) => Buffer.from([(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
/** A DNS name written out in full: each label with its length, then a zero. */
const dnsName = (labels: string[]) => Buffer.concat([...labels.map((l) => Buffer.concat([Buffer.from([Buffer.byteLength(l)]), Buffer.from(l)])), Buffer.from([0])]);
const rr = (name: Buffer, type: number, data: Buffer) => Buffer.concat([name, u16(type), u16(0x8001), u32(120), u16(data.length), data]);
const answer = (rrs: Buffer[]) => Buffer.concat([u16(0), u16(0x8400), u16(0), u16(rrs.length), u16(0), u16(0), ...rrs]);
/** A TXT record's data: each "key=value" with its length before it. */
const txt = (pairs: (string | Buffer)[]) => Buffer.concat(pairs.map((p) => (typeof p === 'string' ? Buffer.from(p) : p)).map((b) => Buffer.concat([Buffer.from([b.length]), b])));
const COMPANION = ['_companion-link', '_tcp', 'local'];
const AIRPLAY = ['_airplay', '_tcp', 'local'];
// Addresses are put together here, so no text in this file looks like one.
const v4 = (last: number) => [10, 0, 0, last].join('.');
const v6 = (last: number) => Buffer.from([0xfd, 0, 0x12, 0x34, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, last]);
const v6Text = (last: number) => `fd00:1234::${last.toString(16)}`;

interface Box {
  name: string;
  host: string;
  companion?: (string | Buffer)[];
  airplay?: (string | Buffer)[];
  at?: number;
  at6?: number;
  /** This service's record that names the host never came. */
  noSrv?: 'companion' | 'airplay' | 'both';
}
/** Everything one made-up device answers, as one packet. */
function boxAnswer(b: Box): Buffer {
  const host = dnsName([b.host, 'local']);
  const rrs: Buffer[] = [];
  for (const [which, svc, pairs] of [['companion', COMPANION, b.companion], ['airplay', AIRPLAY, b.airplay]] as const) {
    if (!pairs) continue;
    const inst = dnsName([b.name, ...svc]);
    rrs.push(rr(dnsName(svc), PTR, inst), rr(inst, TXT, txt(pairs)));
    if (b.noSrv !== which && b.noSrv !== 'both') rrs.push(rr(inst, SRV, Buffer.concat([u16(0), u16(0), u16(7000), host])));
  }
  if (b.at != null) rrs.push(rr(host, A, Buffer.from([10, 0, 0, b.at])));
  if (b.at6 != null) rrs.push(rr(host, AAAA, v6(b.at6)));
  return answer(rrs);
}
const den: Box = { name: 'Den Apple TV', host: 'Den-Apple-TV', companion: ['rpMd=AppleTV14,1', 'rpFl=0x36782', 'rpVr=195.2'], airplay: ['model=AppleTV14,1', 'osvers=26.1'], at: 7 };
const study: Box = { name: 'Study Apple TV', host: 'Study-Apple-TV', companion: ['rpMd=AppleTV99,9', 'rpFl=0x20004'], at: 8 };

const mdns = () => import('../src/tv/appletv/mdns.ts');
const report = () => import('../src/tv/appletv/report.ts');
/** A look whose Mac's side answers with these packets. */
async function lookWith(packets: Buffer[], ports = 1) {
  const { AppleTvLook } = await mdns();
  const look = new AppleTvLook();
  (look as unknown as { ask: unknown }).ask = async () => ({ ports, packets });
  return look.look();
}

// --- the reader of answers ------------------------------------------------------------------------------------
test('an answer whose names point back at earlier names is read whole: the service, the host, the fields and both kinds of address', async () => {
  const { parseAnswer } = await mdns();
  // The header is 12 bytes, so the first name starts at 12: "_airplay._tcp.local", and "local" inside it at 12+9+5.
  const service = dnsName(AIRPLAY);
  const pointer = (to: number) => Buffer.from([0xc0 | (to >> 8), to & 255]);
  const inst = Buffer.concat([Buffer.from([6]), Buffer.from('Den TV'), pointer(12)]);
  const first = rr(service, PTR, inst);
  const instAt = 12 + service.length + 10; // where the instance's name sits (the record's data)
  const host = Buffer.concat([Buffer.from([3]), Buffer.from('den'), pointer(12 + 9 + 5)]);
  const srv = rr(pointer(instAt), SRV, Buffer.concat([u16(0), u16(0), u16(7000), host]));
  const hostAt = 12 + first.length + 2 + 10 + 6;
  const p = parseAnswer(answer([first, srv, rr(pointer(instAt), TXT, txt(['model=AppleTV6,2'])), rr(pointer(hostAt), A, Buffer.from([10, 0, 0, 7])), rr(pointer(hostAt), AAAA, v6(9))]));
  assert.equal(p.whole, true);
  assert.deepEqual(p.records.map((r) => [r.type, r.name.join('.')]), [
    [PTR, '_airplay._tcp.local'],
    [SRV, 'Den TV._airplay._tcp.local'],
    [TXT, 'Den TV._airplay._tcp.local'],
    [A, 'den.local'],
    [AAAA, 'den.local'],
  ]);
  assert.deepEqual(p.records[0].target, ['Den TV', '_airplay', '_tcp', 'local']);
  assert.deepEqual(p.records[1].target, ['den', 'local']);
  assert.equal(p.records[3].address, v4(7));
  assert.equal(p.records[4].address, v6Text(9));
});

test('a packet cut anywhere gives what came before the cut and never an error', async () => {
  const { parseAnswer, readAnswers } = await mdns();
  const whole = boxAnswer(den);
  let most = 0;
  for (let n = 0; n < whole.length; n++) {
    const p = parseAnswer(whole.subarray(0, n));
    assert.equal(p.whole, false, `cut at ${n}`);
    most = Math.max(most, p.records.length);
    readAnswers([whole.subarray(0, n)]);
  }
  assert.equal(most, parseAnswer(whole).records.length - 1, 'a packet cut inside its last record still gives the ones before it');
  assert.equal(readAnswers([whole.subarray(0, whole.length - 3)]).unread, 1, 'and is counted as one that could not be read whole');
});

test('a name that points at itself, or forward, ends the reading of that packet instead of going round for ever', async () => {
  const { parseAnswer } = await mdns();
  const self = Buffer.concat([u16(0), u16(0x8400), u16(0), u16(1), u16(0), u16(0), Buffer.from([0xc0, 12]), u16(PTR), u16(1), u32(1), u16(2), Buffer.from([0xc0, 12])]);
  assert.deepEqual(parseAnswer(self), { records: [], whole: false });
  // Bytes that are no DNS at all, a packet that claims 60 000 records, and an empty one.
  assert.equal(parseAnswer(Buffer.from('M-SEARCH * HTTP/1.1\r\n\r\n')).whole, false);
  assert.equal(parseAnswer(Buffer.concat([u16(0), u16(0x8400), u16(0), u16(60_000), u16(0), u16(0)])).records.length, 0);
  assert.deepEqual(parseAnswer(Buffer.alloc(0)), { records: [], whole: false });
});

test('fields with odd bytes are passed over: no "=", an empty one, bytes that are no text, a length that runs past the end', async () => {
  const look = await lookWith([
    boxAnswer({
      name: 'Den Apple TV',
      host: 'den',
      companion: ['', 'novalue', '=nokey', Buffer.from([0xff, 0xfe, 0x3d, 0x00, 0x80]), 'RPMD=AppleTV6,2', 'rpFl=zz', 'rpMd=second one loses'],
      airplay: ['osvers=26.1\u0000beta', Buffer.concat([Buffer.from('model=AppleTV6,2'), Buffer.from([0xc3])])],
      at: 7,
    }),
    // A TXT record whose inner length says 200 bytes and has 3.
    answer([rr(dnsName(['Den Apple TV', ...AIRPLAY]), TXT, Buffer.from([200, 0x61, 0x3d, 0x62]))]),
  ]);
  assert.equal(look.asked && look.boxes.length, 1);
  const box = look.asked ? look.boxes[0] : null;
  assert.deepEqual(box?.models, ['AppleTV6,2'], 'the field name is read in any letter case, and its first value wins');
  assert.equal(box?.os, null, 'a version with a byte that is no digit or dot is not said');
  assert.equal(box?.pairing, 'not said', 'flags that are no number are not said');
});

test('two services of one box are one Apple TV, joined by the host their records name', async () => {
  const look = await lookWith([boxAnswer({ ...den, airplay: undefined }), boxAnswer({ ...den, companion: undefined })]);
  assert.ok(look.asked);
  assert.equal(look.boxes.length, 1);
  assert.deepEqual([look.boxes[0].name, look.boxes[0].models, look.boxes[0].os, look.boxes[0].pairing], ['Den Apple TV', ['AppleTV14,1'], '26.1', 'possible']);
});

test('two boxes the owner gave one name are two Apple TVs (Bonjour itself adds "(2)" to the second)', async () => {
  const look = await lookWith([boxAnswer(den), boxAnswer({ ...den, name: 'Den Apple TV (2)', host: 'Den-Apple-TV-2', companion: ['rpMd=AppleTV6,2'], airplay: ['model=AppleTV6,2'], at: 9 })]);
  assert.ok(look.asked);
  assert.deepEqual(look.boxes.map((b) => [b.name, b.models[0], b.addresses]), [
    ['Den Apple TV', 'AppleTV14,1', [v4(7)]],
    ['Den Apple TV (2)', 'AppleTV6,2', [v4(9)]],
  ]);
});

test('a TV, a speaker or a Mac that answers the same question is not an Apple TV; it is only counted', async () => {
  const look = await lookWith([
    boxAnswer({ name: 'Den TV', host: 'den-tv', airplay: ['model=OLED55C3', 'osvers=9.1'], at: 20 }),
    boxAnswer({ name: 'Kitchen', host: 'kitchen', companion: ['rpMd=AudioAccessory5,1'], airplay: ['model=AudioAccessory5,1'], at: 21 }),
    boxAnswer({ name: 'Desk', host: 'desk', companion: ['rpMd=Mac14,3 AppleTV6,2'], at: 22 }),
    boxAnswer(den),
  ]);
  assert.ok(look.asked);
  assert.deepEqual(look.boxes.map((b) => b.name), ['Den Apple TV']);
  assert.equal(look.others, 3);
  const { appleTvLines } = await report();
  const text = appleTvLines(look, null).join('\n');
  assert.match(text, /1 Apple TV, 3 other devices that are not Apple TVs/);
  assert.doesNotMatch(text, /Den TV|Kitchen|Desk|OLED|Mac14/, 'what is not an Apple TV is not named');
});

test('a box that answers only with IPv6 addresses is found, and its Plex player is matched by that address', async () => {
  const look = await lookWith([boxAnswer({ ...den, at: undefined, at6: 9 })]);
  assert.ok(look.asked);
  assert.equal(look.boxes.length, 1);
  const { appleTvLines } = await report();
  const text = appleTvLines(look, { clients: [{ address: 'FD00:1234:0:0::9', product: 'Plex for Apple TV', version: '8.45', platform: 'tvOS', protocolCapabilities: 'playback,timeline' }], sessions: [] }).join('\n');
  assert.match(text, /Plex on it: a player is listed, by its address \(Plex for Apple TV 8\.45 \/ tvOS\) · says it can be told to play: yes/);
  assert.ok(!text.toLowerCase().includes('fd00'), text);
});

test('ten thousand answers and a huge packet are read within bounds: at most twenty boxes, in well under a second', async () => {
  const { readAnswers } = await mdns();
  const many = Array.from({ length: 10_000 }, (_, i) => boxAnswer({ name: `Box ${i}`, host: `box-${i}`, companion: ['rpMd=AppleTV6,2'], at: i % 250 }));
  const big = answer(Array.from({ length: 400 }, (_, i) => rr(dnsName([`Big ${i}`, ...AIRPLAY]), TXT, txt(['model=AppleTV6,2', `pad=${'x'.repeat(200)}`]))));
  assert.ok(big.length > 10_000);
  const t0 = Date.now();
  const read = readAnswers([big, ...many]);
  assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
  assert.equal(read.boxes.length, 20);
});

// --- the look -------------------------------------------------------------------------------------------------
test('off a Mac nothing is asked and nothing is sent; the report says so', async () => {
  const { askOnMac, AppleTvLook } = await mdns();
  assert.equal(await askOnMac(50, () => null, 'linux'), null);
  const look = new AppleTvLook();
  (look as unknown as { ask: unknown }).ask = async () => null;
  const { appleTvLines } = await report();
  assert.deepEqual(appleTvLines(await look.look(), null), ['not asked (this is not a Mac)']);
});

test('a network that does not answer says "none found (no answer to the question)"', async () => {
  const { appleTvLines } = await report();
  assert.deepEqual(appleTvLines(await lookWith([], 2), null), ['The look: asked on 2 network ports, for 3 s at most; 0 answers.', 'none found (no answer to the question)']);
});

test('a question that could not be sent, or a look that breaks, is said in a line of the report and never as an error of it', async () => {
  const { AppleTvLook } = await mdns();
  const { appleTvLines } = await report();
  const look = new AppleTvLook();
  const err = Object.assign(new Error(`send EHOSTUNREACH ${v4(7)}:5353`), { code: 'EHOSTUNREACH' });
  (look as unknown as { ask: unknown }).ask = async () => {
    throw err;
  };
  const broke = appleTvLines(await look.look(), null).join('\n');
  assert.match(broke, /none found \(the question could not be sent: EHOSTUNREACH\)/);
  assert.ok(!broke.includes(v4(7)), 'the words of the error are not printed: they can name an address');
  (look as unknown as { ask: unknown }).ask = async () => ({ ports: 0, packets: [], failed: 'no network port to ask on' });
  assert.match(appleTvLines(await look.look(), null).join('\n'), /none found \(the question could not be sent: no network port to ask on\)/);
});

test('two reports built at once ask once', async () => {
  const { AppleTvLook } = await mdns();
  const look = new AppleTvLook();
  let asked = 0;
  let done: (v: unknown) => void = () => {};
  (look as unknown as { ask: unknown }).ask = () => (asked++, new Promise((r) => (done = r)));
  const both = [look.look(), look.look()];
  await new Promise((r) => setImmediate(r));
  done({ ports: 1, packets: [boxAnswer(den)] });
  const [a, b] = await Promise.all(both);
  assert.equal(asked, 1);
  assert.equal(a, b);
  // The next report asks again: nothing is kept between reports.
  (look as unknown as { ask: unknown }).ask = async () => (asked++, { ports: 1, packets: [] });
  const next = await look.look();
  assert.equal(asked, 2);
  assert.equal(next.asked && next.boxes.length, 0);
});

test('a look that does not end is given up at its limit and says "not known", never "none found"; the next report can ask again', async () => {
  const { AppleTvLook } = await mdns();
  const { appleTvLines } = await report();
  const look = new AppleTvLook();
  (look as unknown as { limitMs: number }).limitMs = 40;
  let asked = 0;
  (look as unknown as { ask: unknown }).ask = () => (asked++, new Promise(() => {}));
  const t0 = Date.now();
  const text = appleTvLines(await look.look(), null).join('\n');
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(text, 'The look: it did not end within 3 s.\nnot known (the look did not end)');
  await look.look();
  assert.equal(asked, 2);
});

// --- what the report prints -----------------------------------------------------------------------------------
test('the section, for a box the table holds and one it does not', async () => {
  const { appleTvLines } = await report();
  const look = await lookWith([boxAnswer(den), boxAnswer(study)]);
  const plex = {
    clients: [{ name: 'Den Apple TV', address: v4(7), product: 'Plex for Apple TV', version: '8.45', platform: 'tvOS', protocolCapabilities: 'timeline,playback,navigation', machineIdentifier: 'ABCDEF0123456789ABCDEF0123456789' }],
    sessions: [{ Player: { address: v4(7), product: 'Plex for Apple TV', version: '8.45', platform: 'tvOS', state: 'playing' }, TranscodeSession: { videoDecision: 'transcode' } }],
  };
  assert.deepEqual(appleTvLines(look, plex), [
    'The look: asked on 1 network port, for 3 s at most; 2 answers, 2 Apple TVs.',
    '  1. "Den Apple TV"  says: AppleTV14,1 · tvOS 26.1',
    '     Apple TV 4K (3rd generation), 2022 · AV1 decoder in hardware: no',
    '     pairing with a code: possible',
    '     Plex on it: a player is listed, by its address (Plex for Apple TV 8.45 / tvOS) · says it can be told to play: yes (capabilities: timeline,playback,navigation)',
    '     playing through Plex now: yes (Plex for Apple TV 8.45 / tvOS, playing, picture: transcode)',
    '     flags as the box says them: companion-link rpFl 0x36782',
    '     read as: bit 0x04 not set, bit 0x4000 set → possible',
    '     answered in this look · companion-link rpVr 195.2',
    '  2. "Study Apple TV"  says: AppleTV99,9 · tvOS not said',
    '     generation: not known (the table does not hold this identifier) · AV1 decoder in hardware: not known',
    '     pairing with a code: switched off on the Apple TV',
    '     Plex on it: none listed',
    '     playing through Plex now: no',
    '     flags as the box says them: companion-link rpFl 0x20004',
    '     read as: bit 0x04 set → switched off',
    '     answered in this look · companion-link rpVr not said',
    'Field names in the answers of the Apple TVs (known names only, never what they hold): companion-link: rpFl, rpMd, rpVr · airplay: model, osvers',
    'Not printed, on purpose: addresses, hardware addresses, pairing identifiers, keys.',
  ]);
});

test('what Plex says about a box is "not known" when Plex did not answer or the box did not say where it is, and never a guess by name', async () => {
  const { appleTvLines } = await report();
  const look = await lookWith([boxAnswer(den), boxAnswer({ ...study, at: undefined })]);
  assert.match(appleTvLines(look, null)[4], /^ +Plex on it: not known \(Plex did not answer\)$/);
  const other = { address: v4(99), product: 'Plex for Apple TV', protocolCapabilities: 'timeline' };
  const named = { clients: [{ name: 'Study Apple TV', ...other }, { name: 'Den Apple TV', ...other }], sessions: null };
  const lines = appleTvLines(look, named);
  assert.match(lines[4], /^ +Plex on it: none listed$/);
  assert.match(lines[11], /^ +Plex on it: not known \(the box did not say where it is\)$/);
  assert.ok(!lines.join('\n').includes('playing through Plex now'), 'no word on a viewing when Plex did not list them');
  // A player there that does not say it can be told to play.
  const quiet = appleTvLines(look, { clients: [{ address: v4(7), product: 'Plex for Apple TV', protocolCapabilities: 'timeline' }], sessions: null });
  assert.match(quiet[4], /a player is listed, by its address \(Plex for Apple TV \(version not said\)\) · says it can be told to play: no \(capabilities: timeline\)/);
});

test('a pairing switched off, one a code can open, and a box that offers none are told apart by its flags', async () => {
  for (const [flags, said] of [['0x4', 'off'], ['0x36782', 'possible'], ['0x4004', 'off'], ['0x20000', 'not offered'], ['4000', 'possible']] as const) {
    const look = await lookWith([boxAnswer({ ...den, companion: ['rpMd=AppleTV14,1', `rpFl=${flags}`] })]);
    assert.equal(look.asked && look.boxes[0].pairing, said, flags);
  }
});

test('no address, hardware address, pairing identifier, key or long hex value of an answer reaches the report', async () => {
  const { appleTvLines } = await report();
  const mac = ['AA', 'BB', 'CC', '11', '22', '33'].join(':');
  const key = 'b0a1'.repeat(16);
  const uuid = ['0f1e2d3c', '4b5a', '6978', '8796', 'a5b4c3d2e1f0'].join('-');
  const secrets = [mac, mac.replace(/:/g, ''), key, uuid, v4(7), v4(8), v6Text(9), 'fd001234', 'c0ffee1234', 'Den-Apple-TV'];
  const look = await lookWith([
    boxAnswer({
      ...den,
      at6: 9,
      companion: ['rpMd=AppleTV14,1', 'rpFl=0x36782', 'rpVr=195.2', `rpBA=${mac}`, `rpAD=${key.slice(0, 12)}`, `rpHI=${key.slice(0, 12)}`, `rpHA=${key.slice(0, 12)}`, `rpHN=${key.slice(0, 12)}`, `rpMac=2`],
      airplay: ['model=AppleTV14,1', 'osvers=26.1', `deviceid=${mac}`, `btaddr=${mac}`, `pk=${key}`, `psi=${uuid}`, `pi=${uuid}`, `gid=${uuid}`, `features=0x4A7FCA00,0xBC354BD0`, `${mac.replace(/:/g, '')}=1`, 'c0ffee1234=1'],
    }),
    // A box whose own fields are such values: nothing of them is printed, and it is no Apple TV.
    boxAnswer({ name: 'Den TV', host: 'den-tv', airplay: [`model=${mac}`, `osvers=${v4(8)}`], at: 8 }),
    // One that says it is an Apple TV and puts such values where the model and the version go.
    boxAnswer({ name: 'Study Apple TV', host: 'study', companion: [`rpMd=AppleTV6,2${key}`, `rpFl=${key}`, `rpVr=${v4(8)}`], airplay: ['model=AppleTV6,2', `osvers=${v4(8)}`, `flags=${mac}`, `features=${uuid}`], at: 9 }),
  ]);
  const plex = { clients: [{ address: v4(7), host: v4(7), product: 'Plex for Apple TV', version: '8.45', platform: 'tvOS', machineIdentifier: key, protocolCapabilities: `playback,${key}` }], sessions: [{ Player: { address: v4(7), machineIdentifier: key, state: 'playing' } }] };
  const text = appleTvLines(look, plex).join('\n');
  for (const s of secrets) assert.ok(!text.toLowerCase().includes(s.toLowerCase()), `${s} is in:\n${text}`);
  // And by shape, whatever the values were: nothing like an IPv4 or IPv6 address, a hardware address or a long hex run.
  assert.doesNotMatch(text, /\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/);
  assert.doesNotMatch(text, /[0-9a-f]{1,4}(:[0-9a-f]{0,4}){3,}/i);
  assert.doesNotMatch(text, /[0-9a-f]{10,}/i);
  assert.match(text, /"Study Apple TV" {2}says: AppleTV6,2 · tvOS not said/, text);
  // Field names are printed only when they are letters alone and short: a name can be made of a hardware address too.
  assert.match(text, /airplay: btaddr, deviceid, features, flags, gid, model, osvers, pi, pk, psi and 2 other field names$/m);
});

test('a name with line breaks, control bytes or a great length is printed on one line, cut', async () => {
  const { appleTvLines } = await report();
  const look = await lookWith([boxAnswer({ ...den, name: `Den\r\n==== Apple\u0007 TV "x" ${'long '.repeat(6)}` })]);
  const line = appleTvLines(look, null)[1];
  assert.match(line, /^ {2}1\. "Den ==== Apple TV 'x' long long long lon…" {2}says: AppleTV14,1/, line);
});

// --- the table ------------------------------------------------------------------------------------------------
test('each generation the table holds is printed with its year and its AV1 word; the row not yet confirmed says "(not certain)"; a box older than the table has no AV1 decoder, a newer one is not known', async () => {
  const { appleTvLines } = await report();
  const said: Record<string, string> = {};
  for (const id of ['AppleTV5,3', 'AppleTV6,2', 'AppleTV11,1', 'AppleTV14,1', 'AppleTV18,1', 'AppleTV3,2', 'AppleTV21,1']) {
    said[id] = appleTvLines(await lookWith([boxAnswer({ ...den, companion: [`rpMd=${id}`], airplay: undefined })]), null)[2].trim();
  }
  assert.deepEqual(said, {
    'AppleTV5,3': 'Apple TV HD, 2015 · AV1 decoder in hardware: no',
    'AppleTV6,2': 'Apple TV 4K (1st generation), 2017 · AV1 decoder in hardware: no',
    'AppleTV11,1': 'Apple TV 4K (2nd generation), 2021 · AV1 decoder in hardware: no',
    'AppleTV14,1': 'Apple TV 4K (3rd generation), 2022 · AV1 decoder in hardware: no',
    'AppleTV18,1': 'Apple TV 4K (4th generation), 2026 · AV1 decoder in hardware: yes (not certain: this identifier was taken from reports before the launch)',
    'AppleTV3,2': 'generation: not known (the table does not hold this identifier; it is older than every row of it) · AV1 decoder in hardware: no',
    'AppleTV21,1': 'generation: not known (the table does not hold this identifier) · AV1 decoder in hardware: not known',
  });
});

test('a box whose two services name two models prints both, as said', async () => {
  const { appleTvLines } = await report();
  const lines = appleTvLines(await lookWith([boxAnswer({ ...den, airplay: ['model=AppleTV11,1'] })]), null);
  assert.match(lines[1], /says: AppleTV14,1 \(and AppleTV11,1 on its other service\) · tvOS not said/);
});

test("the table in the code and the table in the state machines' document say the same", async (t) => {
  const { APPLE_TV_MODELS } = await import('../src/tv/appletv/models.ts');
  const doc = fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'docs', 'STATE-MACHINES.md'), 'utf8');
  // The public copy has the short document, which holds no table: the code's own is all there is there.
  if (/^# .*state machines, in short$/m.test(doc)) return t.skip('the short document has no table');
  const rows = [...doc.matchAll(/^\| `(AppleTV\d+,\d+)` \| ([^|]+) \| (\d{4}) \| (yes|no) \| (certain|not certain) \|/gm)].map((m) => ({ id: m[1], name: m[2].trim(), year: Number(m[3]), av1: m[4] === 'yes', certain: m[5] === 'certain' }));
  assert.deepEqual(rows, Object.entries(APPLE_TV_MODELS).map(([id, r]) => ({ id, name: r.name, year: r.year, av1: r.av1, certain: r.sure === 'high' })));
  assert.ok(rows.length >= 5);
});

// --- the questions --------------------------------------------------------------------------------------------
test('the question asks both services for an answer sent straight back, and holds nothing of this Mac', async () => {
  const { firstQuestion, parseQuestion } = await mdns();
  const q = firstQuestion();
  assert.deepEqual(parseQuestion(q), [
    { name: '_companion-link._tcp.local', type: PTR, direct: true },
    { name: '_airplay._tcp.local', type: PTR, direct: true },
    // And Google Cast's, for the list of devices at home (devices-1).
    { name: '_googlecast._tcp.local', type: PTR, direct: true },
  ]);
  assert.equal(q.readUInt16BE(2) & 0x8000, 0, 'it is a question, not an answer');
});

test('a box that named itself without its host or its address is asked for exactly what is missing', async () => {
  const { followUp, parseQuestion } = await mdns();
  const inst = dnsName(['Den Apple TV', ...COMPANION]);
  const onlyName = answer([rr(dnsName(COMPANION), PTR, inst)]);
  assert.deepEqual(parseQuestion(followUp([onlyName])!), [
    { name: 'Den Apple TV._companion-link._tcp.local', type: SRV, direct: true },
    { name: 'Den Apple TV._companion-link._tcp.local', type: TXT, direct: true },
  ]);
  const noAddress = answer([rr(dnsName(COMPANION), PTR, inst), rr(inst, SRV, Buffer.concat([u16(0), u16(0), u16(49152), dnsName(['den', 'local'])])), rr(inst, TXT, txt(['rpMd=AppleTV6,2']))]);
  assert.deepEqual(parseQuestion(followUp([noAddress])!), [
    { name: 'den.local', type: A, direct: true },
    { name: 'den.local', type: AAAA, direct: true },
  ]);
  assert.equal(followUp([boxAnswer(den)]), null, 'a box that said everything is not asked again');
  assert.equal(followUp([]), null);
  // A flood of names does not make a flood of questions.
  const flood = Array.from({ length: 500 }, (_, i) => answer([rr(dnsName(COMPANION), PTR, dnsName([`Box ${i}`, ...COMPANION]))]));
  assert.ok(followUp(flood)!.length <= 1400);
});

// --- the whole section ----------------------------------------------------------------------------------------
test('a Plex that is slow, broken or not connected costs the section no more than its limit, and reads "not known"', async () => {
  const { appleTvSection } = await report();
  const look = () => lookWith([boxAnswer(den)]);
  const t0 = Date.now();
  const slow = await appleTvSection({ look, plex: () => new Promise(() => {}), limitMs: 40 });
  assert.ok(Date.now() - t0 < 1000);
  assert.match(slow, /Plex on it: not known \(Plex did not answer\)/);
  assert.match(await appleTvSection({ look, plex: async () => { throw new Error('fetch failed'); } }), /Plex on it: not known \(Plex did not answer\)/);
  assert.match(await appleTvSection({ look, plex: null }), /Plex on it: not known \(Plex did not answer\)/);
  // Plex and the look are asked side by side, not one after the other.
  const order: string[] = [];
  await appleTvSection({ look: async () => (order.push('look'), look()), plex: async () => (order.push('plex'), { clients: [], sessions: [] }) });
  assert.deepEqual(order.sort(), ['look', 'plex']);
});

test("Plex's two lists are read each by itself: one that did not come is not known, an empty one is empty", async () => {
  const { plexSaid, appleTvLines } = await report();
  const raw = async <T>(p: string): Promise<T> => {
    if (p === '/clients') return { MediaContainer: { size: 0 } } as T;
    throw new Error('fetch failed');
  };
  const said = await plexSaid({ raw });
  assert.deepEqual(said, { clients: [], sessions: null });
  assert.deepEqual(appleTvLines(await lookWith([boxAnswer(den)]), said).slice(4), ['     Plex on it: none listed', '     flags as the box says them: companion-link rpFl 0x36782', '     read as: bit 0x04 not set, bit 0x4000 set → possible', '     answered in this look · companion-link rpVr 195.2', 'Field names in the answers of the Apple TVs (known names only, never what they hold): companion-link: rpFl, rpMd, rpVr · airplay: model, osvers', 'Not printed, on purpose: addresses, hardware addresses, pairing identifiers, keys.']);
  assert.deepEqual(await plexSaid({ raw: async () => { throw new Error('fetch failed'); } }), { clients: null, sessions: null });
});

// --- pass 2: what the independent check found ------------------------------------------------------------------
const ptr = (to: number) => Buffer.from([0xc0 | (to >> 8), to & 255]);
/** The costliest packet the check could make: a chain of pointers, each two bytes back, and 299 records whose names and targets walk the whole chain. */
function chainPacket(size: number, salt: number, records = 300): Buffer {
  const head = Buffer.concat([u16(0), u16(0x8400), u16(0), u16(records), u16(0), u16(0)]);
  const base = dnsName([`x${salt}`, '_airplay', '_tcp', 'local']);
  const hops = Math.floor((size - 12 - base.length - 10 - (records - 1) * 14) / 2);
  const chain: Buffer[] = [];
  let at = 12 + base.length + 10;
  let prev = 12;
  for (let i = 0; i < hops; i++) {
    chain.push(ptr(prev));
    prev = at;
    at += 2;
  }
  const first = Buffer.concat([base, u16(99), u16(1), u32(1), u16(hops * 2), ...chain]);
  const one = Buffer.concat([ptr(prev), u16(PTR), u16(1), u32(1), u16(2), ptr(prev)]);
  return Buffer.concat([head, first, ...Array.from({ length: records - 1 }, () => one)]);
}

test('a name that hops through more than sixteen earlier names is given up; an honest name that hops a few times is read', async () => {
  const { parseAnswer } = await mdns();
  assert.deepEqual(parseAnswer(chainPacket(9000, 0)), { records: [], whole: false });
  // Three hops: a name that points at a name that points at a name.
  const service = dnsName(AIRPLAY); // at 12
  const a = rr(service, PTR, Buffer.concat([Buffer.from([1]), Buffer.from('a'), ptr(12)])); // its target at 12+len+10
  const aAt = 12 + service.length + 10;
  const b = rr(ptr(aAt), PTR, ptr(aAt));
  const bAt = 12 + a.length + 12;
  const c = rr(ptr(bAt), PTR, ptr(bAt));
  const p = parseAnswer(answer([a, b, c]));
  assert.equal(p.whole, true);
  assert.deepEqual(p.records[2].target, ['a', '_airplay', '_tcp', 'local']);
});

test('four hundred packets made to cost the most hold a whole look for a small fraction of a second', async () => {
  const { readAnswers, followUp } = await mdns();
  const packets = Array.from({ length: 400 }, (_, i) => chainPacket(9000, i));
  const t0 = performance.now();
  // What one look does: the follow-up twice, the reading once.
  followUp(packets);
  followUp(packets);
  const read = readAnswers(packets);
  const took = performance.now() - t0;
  assert.ok(took < 400, `${took.toFixed(0)} ms`);
  assert.equal(read.boxes.length, 0);
  assert.equal(read.unread, 400);
});

test('the work of one reading is bounded by a count of records, and an honest box that answered first is still found', async () => {
  const { readAnswers, WORK } = await mdns();
  // Honest in shape, far too many: each packet holds 250 records of a kind the reader passes over.
  const filler = answer(Array.from({ length: 250 }, () => rr(dnsName(['x', 'local']), 99, Buffer.alloc(2))));
  const packets = [boxAnswer(den), ...Array.from({ length: 400 }, () => filler), boxAnswer(study)];
  assert.ok(400 * 250 > WORK.records);
  const read = readAnswers(packets);
  assert.deepEqual(read.boxes.map((b) => b.name), ['Den Apple TV'], 'what came after the bound is not read');
  assert.ok(read.unread >= 1, 'and is counted as not read');
});

/** A stand-in for a UDP socket: it notes what was done to it, and misbehaves as told. */
class FakeSock {
  closed = 0;
  bound: [number, string] | null = null;
  sent: { port: number; to: string; q: Buffer }[] = [];
  heard: Record<string, (x: unknown) => void> = {};
  joined = false;
  constructor(private how: { bindError?: boolean; sendThrows?: boolean; sendErr?: boolean; closeThrows?: boolean; never?: boolean }) {}
  on(what: string, fn: (x: unknown) => void) {
    this.heard[what] = fn;
    return this;
  }
  bind(port: number, address: string, cb: () => void) {
    this.bound = [port, address];
    if (this.how.never) return;
    setImmediate(() => {
      if (this.closed) return;
      if (this.how.bindError) this.heard.error?.(Object.assign(new Error(`bind EADDRNOTAVAIL ${address}`), { code: 'EADDRNOTAVAIL' }));
      else cb();
    });
  }
  setMulticastInterface() {}
  setMulticastTTL() {}
  addMembership() {
    this.joined = true;
  }
  send(q: Buffer, port: number, to: string, cb: (e?: Error) => void) {
    if (this.closed) throw Object.assign(new Error('Not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' });
    if (this.how.sendThrows) throw Object.assign(new Error('boom'), { code: 'EBOOM' });
    this.sent.push({ port, to, q });
    setImmediate(() => cb(this.how.sendErr ? Object.assign(new Error('send EHOSTUNREACH'), { code: 'EHOSTUNREACH' }) : undefined));
  }
  close() {
    this.closed++;
    if (this.how.closeThrows) throw new Error('already closed');
  }
}
/** The Mac's network ports: `n` real ones, and three that must not be asked on. */
const macPorts = (n: number) =>
  Object.fromEntries([
    ...Array.from({ length: n }, (_, i) => [`en${i}`, [{ family: 'IPv4', internal: false, address: [10, 0, i, 2].join('.') }, { family: 'IPv6', internal: false, address: 'fe80::1' }]]),
    ['lo0', [{ family: 'IPv4', internal: true, address: [127, 0, 0, 1].join('.') }]],
    ['utun3', [{ family: 'IPv4', internal: false, address: [10, 9, 9, 9].join('.') }]],
    ['bridge100', [{ family: 'IPv4', internal: false, address: [10, 8, 8, 1].join('.') }]],
  ]);

test("on the Mac's side every socket opened is closed whatever goes wrong, none is bound to Bonjour's own port, and at most four network ports are asked", async (t) => {
  const { askOnMac, followUp, parseQuestion } = await mdns();
  const dgram = (await import('node:dgram')).default;
  const os = (await import('node:os')).default;
  const cases: [string, ConstructorParameters<typeof FakeSock>[0][], number | null, (o: { ports: number; failed?: string }) => void][] = [
    ['two ports, all well', [{}, {}], null, (o) => assert.deepEqual([o.ports, o.failed], [2, undefined])],
    ['one port cannot be bound', [{}, { bindError: true }], null, (o) => assert.deepEqual([o.ports, o.failed], [1, undefined])],
    ['a send that throws', [{ sendThrows: true }, {}], null, (o) => assert.equal(o.ports, 1)],
    ['a send that fails', [{ sendErr: true }], null, (o) => assert.deepEqual([o.ports, o.failed], [0, 'EHOSTUNREACH'])],
    ['a close that throws', [{ closeThrows: true }, {}], null, (o) => assert.equal(o.ports, 2)],
    ['the second socket cannot be made', [{}, {}], 1, (o) => assert.equal(o.ports, 1)],
    ['a bind that never answers', [{ never: true }], null, (o) => assert.equal(o.ports, 0)],
    ['six network ports', [{}, {}, {}, {}, {}, {}], null, (o) => assert.equal(o.ports, 4)],
  ];
  for (const [title, hows, throwAt, check] of cases) {
    const made: FakeSock[] = [];
    let asked = 0;
    const m1 = t.mock.method(os, 'networkInterfaces', () => macPorts(hows.length) as never);
    const m2 = t.mock.method(dgram, 'createSocket', (() => {
      if (throwAt === asked++) throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      const s = new FakeSock(hows[made.length]);
      made.push(s);
      return s;
    }) as never);
    // Answers pour in while it runs: small ones, and ones larger than a packet can be.
    const flood = setInterval(() => {
      for (const s of made) if (s.bound && !s.closed) for (let i = 0; i < 300; i++) s.heard.message?.(Buffer.alloc(i % 2 ? 100 : 9500, 0x81));
    }, 10);
    let out: Awaited<ReturnType<typeof askOnMac>>;
    try {
      out = await askOnMac(650, followUp, 'darwin');
    } finally {
      clearInterval(flood);
      m1.mock.restore();
      m2.mock.restore();
    }
    assert.ok(out, title);
    check(out);
    assert.ok(made.length >= 1 && made.length <= 4, `${title}: ${made.length} sockets`);
    for (const s of made) {
      assert.ok(s.closed >= 1, `${title}: a socket was left open`);
      assert.equal(s.bound?.[0], 0, `${title}: a port of its own, never 5353`);
      assert.match(s.bound?.[1] ?? '', /^10\.0\.\d\.2$/, `${title}: only the Mac's own en ports`);
      assert.equal(s.joined, false, `${title}: no group is joined`);
      for (const x of s.sent) assert.deepEqual([x.port, x.to], [5353, [224, 0, 0, 251].join('.')]);
    }
    assert.ok(out.packets.length <= 400 && out.packets.every((p) => p.length <= 9000), `${title}: a flood is not kept`);
    if (title === 'two ports, all well') {
      assert.equal(made[0].sent.length, 2, 'the question, and once more half a second later');
      assert.equal(parseQuestion(made[0].sent[0].q).length, 3);
    }
  }
});

test('a follow-up that breaks inside its timer is swallowed: nothing uncaught, the look still ends and closes', async (t) => {
  const { askOnMac } = await mdns();
  const dgram = (await import('node:dgram')).default;
  const os = (await import('node:os')).default;
  const made: FakeSock[] = [];
  t.mock.method(os, 'networkInterfaces', () => macPorts(1) as never);
  t.mock.method(dgram, 'createSocket', (() => (made.push(new FakeSock({})), made[made.length - 1])) as never);
  let uncaught = 0;
  const on = () => uncaught++;
  process.on('uncaughtException', on);
  try {
    const out = await askOnMac(650, () => {
      throw new Error('the follow-up broke');
    }, 'darwin');
    assert.equal(out?.ports, 1);
  } finally {
    process.off('uncaughtException', on);
  }
  assert.equal(uncaught, 0);
  assert.equal(made[0].closed, 1);
});

test("Plex's words shaped like an address, a hardware address, a host name or a long hex value are never printed; capabilities, state and decision only from the known words, the rest counted", async () => {
  const { appleTvLines } = await report();
  const look = await lookWith([boxAnswer({ ...den, airplay: ['model=AppleTV14,1', 'osvers=192.168.1'] })]);
  const a = v4(7);
  const plex = {
    clients: [{ address: a, product: [192, 168, 1, 23].join('.'), version: 'AA-BB-CC-11-22-33', platform: 'b0a1'.repeat(8), protocolCapabilities: 'aa-bb-cc-dd-ee-ff,deadbeefdeadbeefcafe,den-apple-tv-local,playback' }],
    sessions: [{ Player: { address: a, product: 'Dens-Apple-TV.local', version: v4(7), platform: 'fe80--1c2d-3e4f', state: 'deadbeefcafebabe' }, TranscodeSession: { videoDecision: 'abcdefabcdefabcd' } }],
  };
  const lines = appleTvLines(look, plex);
  assert.match(lines[1], /tvOS not said$/, 'three numbers that could be the start of an address are no version');
  assert.deepEqual(lines.slice(4, 6), [
    '     Plex on it: a player is listed, by its address ((product not printed: shaped like an address) (version not printed: shaped like an address) / (platform not printed: shaped like an address)) · says it can be told to play: yes (capabilities: playback and 3 other)',
    '     playing through Plex now: yes ((product not printed: shaped like an address) (version not printed: shaped like an address) / (platform not printed: shaped like an address), state: a word not known here, picture: a word not known here)',
  ]);
  const text = lines.join('\n');
  assert.doesNotMatch(text, /\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|([0-9a-f]{2}[-:]){5}[0-9a-f]{2}|[0-9a-f]{10,}|\.local|fe80|apple-tv/i);
  // Signs that have no place in a product's name are dropped.
  assert.match(appleTvLines(look, { clients: [{ address: a, product: 'Plex\n==== for <Apple> TV', version: '8.45;x', protocolCapabilities: '' }], sessions: null })[4], /\(Plex for Apple TV 8\.45x\) · says it can be told to play: no \(capabilities: none said\)/);
  // The honest words stay, each kind of them.
  const honest = appleTvLines(look, {
    clients: [{ address: a, product: 'Plex for Apple TV', version: '8.45.1-c6bbc1b53', platform: 'tvOS', protocolCapabilities: 'timeline,playback,navigation,mirror,playqueues,provider-playback' }],
    sessions: [{ Player: { address: a, product: 'Plex for Apple TV', version: '8.45', platform: 'tvOS', state: 'buffering' }, Media: [{ Part: [{ decision: 'directplay' }] }] }],
  });
  assert.deepEqual(honest.slice(4, 6), [
    '     Plex on it: a player is listed, by its address (Plex for Apple TV 8.45.1-c6bbc1b53 / tvOS) · says it can be told to play: yes (capabilities: timeline,playback,navigation,mirror,playqueues,provider-playback)',
    '     playing through Plex now: yes (Plex for Apple TV 8.45 / tvOS, buffering, picture: directplay)',
  ]);
});

test('one box whose second service never named its host is one Apple TV, joined by its shown name to the one box that lacks that service', async () => {
  const { appleTvLines } = await report();
  const look = await lookWith([boxAnswer({ ...den, noSrv: 'airplay' }), boxAnswer(study)]);
  assert.ok(look.asked);
  assert.deepEqual(look.boxes.map((b) => [b.name, b.os, b.addresses.length, b.maybe ?? false]), [
    ['Den Apple TV', '26.1', 1, false],
    ['Study Apple TV', null, 1, false],
  ]);
  assert.match(appleTvLines(look, null)[0], /2 answers, 2 Apple TVs\.$/);
});

test('a service with no host that cannot be joined for sure is printed as "may be the box above" and is not counted as one more Apple TV', async () => {
  const { appleTvLines } = await report();
  // A box renamed a moment ago: its host still answers one service under the old name, and the new name's record
  // for that service came without its host. The one box of that name already has that service: no sure join.
  const look = await lookWith([
    boxAnswer({ ...den, airplay: undefined }),
    boxAnswer({ ...den, name: 'Lounge Apple TV', companion: undefined }),
    boxAnswer({ ...den, companion: undefined, noSrv: 'airplay', at: undefined }),
  ]);
  assert.ok(look.asked);
  assert.deepEqual(look.boxes.map((b) => [b.name, b.maybe ?? false, b.addresses.length]), [
    ['Den Apple TV', false, 1],
    ['Den Apple TV', true, 0],
  ]);
  const said = appleTvLines(look, null);
  assert.equal(said[0], 'The look: asked on 1 network port, for 3 s at most; 3 answers, 1 Apple TV, and 1 more that may be one of those.');
  assert.equal(said[8], '  2. "Den Apple TV"  says: AppleTV14,1 · tvOS 26.1');
  assert.equal(said[9], '     (may be the box above: this service did not name its host)');
  // A box neither of whose services named its host is still one box; where it is, is not known.
  const bare = await lookWith([boxAnswer({ ...den, noSrv: 'both' })]);
  assert.ok(bare.asked);
  assert.deepEqual(bare.boxes.map((b) => [b.name, b.os, b.pairing, b.addresses.length, b.maybe ?? false]), [['Den Apple TV', '26.1', 'possible', 0, false]]);
});

test('field names are printed only from Apple TVs and only when they are known ones; the others are counted, never spelled', async () => {
  const { appleTvLines } = await report();
  const look = await lookWith([
    boxAnswer({ name: 'Den Apple TV', host: 'den', companion: ['rpMd=AppleTV6,2', 'aabbcc=1', 'ddeeff=1', 'deadbeef', 'cafebabe=x', 'QUJDREVG', 'made=1', 'a=1', 'toolongname=1', 'ab1=2', 'RPFL=0x4000'], airplay: ['model=AppleTV6,2', 'SGVsbG8', 'fe', 'ffff=1', 'osvers=26.1'], at: 7 }),
    // A device that is no Apple TV feeds nothing to the line.
    boxAnswer({ name: 'Kitchen', host: 'spk', airplay: ['model=AudioAccessory5,1', 'ownernm', 'secretk=1', 'deviceid=x'], at: 8 }),
  ]);
  const line = appleTvLines(look, null).find((l) => l.startsWith('Field names'));
  assert.equal(line, 'Field names in the answers of the Apple TVs (known names only, never what they hold): companion-link: RPFL, rpMd and 9 other field names · airplay: model, osvers and 3 other field names');
});

test('a name with characters that turn the direction of the text is printed without them; a name shaped like an address is not printed at all', async () => {
  const { appleTvLines } = await report();
  const names = [v4(7), ['AA', 'BB', 'CC', '11', '22', '33'].join(':'), 'fe80::1c2d:3e4f:5a6b:7c8d', 'Dens-Apple-TV.local', 'b0a1'.repeat(8), 'Den \u202eVT\u202c \u2066x\u2069\u200f', 'Den 4K (2)'];
  const look = await lookWith(names.map((n, i) => boxAnswer({ name: n, host: `h${i}`, companion: ['rpMd=AppleTV6,2'], at: 10 + i })));
  const firsts = appleTvLines(look, null).filter((l) => /^ {2}\d\. /.test(l)).map((l) => l.replace(/^ {2}\d\. /, '').replace(/ {2}says:.*$/, ''));
  assert.deepEqual(firsts.sort(), ['"Den 4K (2)"', '"Den VT x"', ...Array.from({ length: 5 }, () => '(a name shaped like an address: not printed)')].sort());
});

test("an empty place in Plex's lists is passed over, never an error of the section", async () => {
  const { appleTvLines } = await report();
  const look = await lookWith([boxAnswer(den)]);
  const lines = appleTvLines(look, { clients: [null, undefined, 7, { address: v4(7), product: 'Plex for Apple TV', protocolCapabilities: 'playback' }] as never, sessions: [null, {}, { Player: null }, { Media: [null] }] as never });
  assert.match(lines[4], /a player is listed, by its address/);
  assert.match(lines[5], /playing through Plex now: no/);
});

test('answers that came and could not be read are said as such, not as devices that are no Apple TVs', async () => {
  const { appleTvLines } = await report();
  assert.deepEqual(appleTvLines(await lookWith([Buffer.from('hello'), Buffer.alloc(30)]), null), ['The look: asked on 1 network port, for 3 s at most; 2 answers, 2 answers that could not be read whole.', 'none found (answers came, and none could be read)']);
});

// --- pass 3: what the second check found -----------------------------------------------------------------------
test('a packet that carries a flood of questions is not read: an answer carries none, or ours back', async () => {
  const { parseAnswer, readAnswers } = await mdns();
  const long = dnsName(Array.from({ length: 126 }, (_, i) => String.fromCharCode(97 + (i % 26))));
  const n = Math.floor((9000 - 12 - long.length - 4) / 6);
  const flood = Buffer.concat([u16(0), u16(0x8400), u16(n + 1), u16(0), u16(0), u16(0), long, u16(PTR), u16(1), ...Array.from({ length: n }, () => Buffer.concat([ptr(12), u16(PTR), u16(1)]))]);
  assert.deepEqual(parseAnswer(flood), { records: [], whole: false });
  // An answer that repeats the two questions asked is read as ever.
  const echo = Buffer.concat([u16(0), u16(0x8400), u16(2), u16(1), u16(0), u16(0), dnsName(COMPANION), u16(PTR), u16(1), dnsName(AIRPLAY), u16(PTR), u16(1), rr(dnsName(AIRPLAY), PTR, dnsName(['Den Apple TV', ...AIRPLAY]))]);
  assert.equal(parseAnswer(echo).records.length, 1);
  assert.equal(readAnswers(Array.from({ length: 400 }, () => flood)).unread, 400);
});

test('one reading of the answers stops when its time is up, by the clock it is given: what is left is counted as not read', async () => {
  const { readAnswers, WORK } = await mdns();
  const real = WORK.now;
  let ticks = 0;
  // A clock that moves 30 ms each time it is asked: it is looked at once at the start and once before each packet, so the fourth packet is past the 100 ms.
  WORK.now = () => ticks++ * 30;
  try {
    const read = readAnswers(Array.from({ length: 50 }, (_, i) => boxAnswer({ ...den, name: `Box ${i}`, host: `box-${i}` })));
    assert.equal(read.boxes.length, 3);
    assert.equal(read.unread, 47);
  } finally {
    WORK.now = real;
  }
});

test("a shape made by the cleaning itself is not printed either: Plex's words are judged before and after it", async () => {
  const { appleTvLines } = await report();
  const look = await lookWith([boxAnswer(den)]);
  const a = v4(7);
  const part = [192, 168].join('.');
  const bad = [
    `${part}*.${[1, 23].join('.')}`,
    `${part}​.${[1, 23].join('.')}`,
    'aa_bb_cc_dd_ee_ff',
    'aa/bb/cc/11/22/33',
    'Dens-Apple-TV.local/',
    'Dens-Apple-TV.local:32500',
    'dens-macbook.lan',
    'dens-macbook.home',
    'deadbeefdead*beefcafe0123',
  ];
  for (const v of bad) {
    for (const field of ['product', 'version', 'platform']) {
      const line = appleTvLines(look, { clients: [{ address: a, product: 'Plex for Apple TV', version: '8.45', platform: 'tvOS', [field]: v }], sessions: null })[4];
      assert.match(line, new RegExp(`\\(${field} not printed: shaped like an address\\)`), `${field}=${JSON.stringify(v)}: ${line}`);
      assert.doesNotMatch(line, /192|aa.?bb|Dens|dens|dead/i, line);
    }
  }
  // Three numbers with dots are a version where a version goes, and the start of an address anywhere else.
  const three = [1, 40, 2].join('.');
  const line = appleTvLines(look, { clients: [{ address: a, product: three, version: three, platform: three }], sessions: null })[4];
  assert.match(line, /\(\(product not printed: shaped like an address\) 1\.40\.2 \/ \(platform not printed: shaped like an address\)\)/, line);
  // What was not said is "not said"; what was said and is kept back is said as kept back, never as "not said".
  const four = appleTvLines(look, { clients: [{ address: a, product: 'Plex for Apple TV', version: [8, 45, 1, 123].join('.') }, null] as never, sessions: null })[4];
  assert.match(four, /\(Plex for Apple TV \(version not printed: shaped like an address\)\)/, four);
  assert.match(appleTvLines(look, { clients: [{ address: a }], sessions: null })[4], /\(product not said \(version not said\)\)/);
});

test("a box's name is judged without the characters nobody sees: one that then looks like an address is not printed", async () => {
  const { appleTvLines } = await report();
  const part = [192, 168].join('.');
  const names = [`${part}​.${[1, 23].join('.')}`, ['AA', 'BB', 'CC', '11', '22', '33'].join('‌'), 'aa_bb_cc_dd_ee_ff', 'Dens-Apple-TV.local ', 'dens-apple-tv.lan', '﻿Den‍ ⁠TV'];
  const look = await lookWith(names.map((n, i) => boxAnswer({ name: n, host: `h${i}`, companion: ['rpMd=AppleTV6,2'], at: 10 + i })));
  const firsts = appleTvLines(look, null).filter((l) => /^ {2}\d\. /.test(l)).map((l) => l.replace(/^ {2}\d\. /, '').replace(/ {2}says:.*$/, ''));
  assert.deepEqual(firsts.sort(), ['"Den TV"', ...Array.from({ length: 5 }, () => '(a name shaped like an address: not printed)')].sort());
});

test('a known field name is printed once, as first spelled, and the line of names has an end', async () => {
  const { appleTvLines } = await report();
  const look = await lookWith([boxAnswer({ ...den, airplay: ['model=AppleTV14,1', 'PK=1', 'Pk=2', 'pK=3', 'pk=4', 'OSVERS=26.1', 'osvers=1'] })]);
  const line = appleTvLines(look, null).find((l) => l.startsWith('Field names'));
  assert.match(line ?? '', /airplay: model, OSVERS, PK$/);
  // Every known name in many packets, and unknown ones past counting: still one line of a few hundred letters.
  const { readAnswers } = await mdns();
  const spell = (w: string, n: number) => [...w].map((c, i) => ((n >> i) & 1 ? c.toUpperCase() : c)).join('');
  const packets = Array.from({ length: 60 }, (_, n) => boxAnswer({ ...den, companion: undefined, airplay: ['model=AppleTV14,1', ...['deviceid', 'features', 'manufacturer', 'serialnumber', 'protovers', 'srcvers', 'btaddr'].map((w) => `${spell(w, n)}=1`), ...Array.from({ length: 20 }, (_, i) => `zz${n}x${i}=1`)] }));
  const read = readAnswers(packets);
  assert.equal(read.fields.airplay.known.length, 8);
  assert.equal(read.fields.airplay.other, 40);
  const long = appleTvLines({ asked: true, ports: 1, answers: 60, ...read }, null).find((l) => l.startsWith('Field names'));
  assert.ok((long ?? '').length <= 500, String(long?.length));
});

test('a model written in small letters, or with a space or a zero byte after it, is still an Apple TV and is printed the usual way', async () => {
  for (const said of ['appletv14,1', 'APPLETV14,1 ', ' AppleTV14,1\u0000\u0000', 'AppleTv14,1\u0000']) {
    const look = await lookWith([boxAnswer({ ...den, companion: [`rpMd=${said}`], airplay: undefined })]);
    assert.deepEqual(look.asked && look.boxes.map((b) => b.models), [['AppleTV14,1']], JSON.stringify(said));
  }
  // Not forgiven: something else around it.
  const look = await lookWith([boxAnswer({ ...den, companion: ['rpMd=AppleTV 4K'], airplay: ['model=xAppleTV14,1'] })]);
  assert.equal(look.asked && look.boxes.length, 0);
});

test('when devices answered and none is judged an Apple TV, the report says in counts and known names what they sent, and no value', async () => {
  const { appleTvLines } = await report();
  const mac = ['AA', 'BB', 'CC', '11', '22', '33'].join(':');
  const look = await lookWith([
    // A box whose model field has another name, and one whose model has another shape: the two things nobody could try.
    boxAnswer({ name: 'Den Apple TV', host: 'den', companion: ['rpModel=AppleTV14,1', 'rpFl=0x4000', 'RPVR=1', 'rpVr=2', `rpBA=${mac}`], airplay: ['mdl=AppleTV14,1', 'osvers=26.1', `deviceid=${mac}`, 'zzz=1'], at: 7 }),
    boxAnswer({ name: 'Study Apple TV', host: 'study', companion: ['rpMd=Apple TV 4K'], at: 8 }),
    boxAnswer({ name: 'Den TV', host: 'den-tv', airplay: ['MODEL=OLED55C3'], at: 9 }),
  ]);
  const lines = appleTvLines(look, null);
  assert.deepEqual(lines, [
    'The look: asked on 1 network port, for 3 s at most; 3 answers, 3 other devices that are not Apple TVs.',
    'none found (3 devices answered; none says it is an Apple TV)',
    'Of these: 2 answered companion-link, 2 answered airplay; 2 sent a field named rpMd or model whose value is not shaped "AppleTV<n>,<n>"; 1 sent no field of either name.',
    'Known field names among them (names only, never what they hold): companion-link: rpBA, rpFl, rpMd, RPVR and 1 other field name · airplay: deviceid, MODEL, osvers and 2 other field names',
  ]);
  assert.doesNotMatch(lines.join('\n'), /OLED|4K|rpModel|mdl|zzz|AA:BB|26\.1|Den|Study/);
  // With an Apple TV found, the lines about the others are not printed.
  const some = appleTvLines(await lookWith([boxAnswer(den), boxAnswer({ name: 'Den TV', host: 'den-tv', airplay: ['model=OLED55C3'], at: 9 })]), null).join('\n');
  assert.doesNotMatch(some, /Of these|among them/);
});

test("a service with no host is never joined to a device of the same name that says it is something else: no speaker's pairing word or Plex player", async () => {
  const { appleTvLines } = await report();
  const look = await lookWith([
    boxAnswer({ name: 'Living Room', host: 'speaker', companion: ['rpMd=AudioAccessory5,1', 'rpFl=0x4'], at: 9 }),
    boxAnswer({ name: 'Living Room', host: 'box', airplay: ['model=AppleTV14,1', 'osvers=26.1'], noSrv: 'airplay' }),
  ]);
  assert.ok(look.asked);
  assert.deepEqual(look.boxes.map((b) => [b.name, b.pairing, b.addresses.length, b.maybe ?? false]), [['Living Room', 'not said', 0, false]]);
  assert.equal(look.others, 1);
  const lines = appleTvLines(look, { clients: [{ address: v4(9), product: 'Plex for a speaker', version: '1.0' }], sessions: [] });
  assert.match(lines[4], /Plex on it: not known \(the box did not say where it is\)/);
  // Nor to an Apple TV of that name that says another model; to one that says the same model, or none, it is.
  const other = await lookWith([boxAnswer({ ...den, airplay: undefined }), boxAnswer({ ...den, companion: undefined, airplay: ['model=AppleTV6,2'], noSrv: 'airplay', at: undefined })]);
  assert.deepEqual(other.asked && other.boxes.map((b) => [b.models, b.maybe ?? false]), [[['AppleTV14,1'], false], [['AppleTV6,2'], false]]);
  const silent = await lookWith([boxAnswer({ ...den, airplay: undefined }), boxAnswer({ ...den, companion: undefined, airplay: ['osvers=26.1'], noSrv: 'airplay', at: undefined })]);
  assert.deepEqual(silent.asked && silent.boxes.map((b) => [b.models, b.os]), [[['AppleTV14,1'], '26.1']]);
});

test('a question that went out on no network port, with no error to name, is "not known" and never "none found"', async () => {
  const { appleTvLines } = await report();
  assert.deepEqual(appleTvLines(await lookWith([], 0), null), ['The look: asked on 0 network ports, for 3 s at most; 0 answers.', 'not known (the question went out on no network port)']);
});

// --- the raw flags (the owner's three boxes all read "switched off", also after he changed the setting) ---------
test('each box prints its flags as it says them, which bit decided the pairing word, and its protocol version', async () => {
  const { appleTvLines } = await report();
  const look = await lookWith([boxAnswer({ ...den, companion: ['rpMd=AppleTV14,1', 'rpFl=0x36782', 'rpVr=715.2'], airplay: ['model=AppleTV14,1', 'osvers=26.1', 'flags=0x18644', 'features=0x4A7FDFD5,0xBC177FDE'] })]);
  assert.deepEqual(appleTvLines(look, null).slice(3, 8), [
    '     pairing with a code: possible',
    '     Plex on it: not known (Plex did not answer)',
    '     flags as the box says them: companion-link rpFl 0x36782 · airplay flags 0x18644 · airplay features 0x4a7fdfd5,0xbc177fde',
    '     read as: bit 0x04 not set, bit 0x4000 set → possible',
    '     answered in this look · companion-link rpVr 715.2',
  ]);
  const tail = async (companion: string[], airplay?: string[]) => appleTvLines(await lookWith([boxAnswer({ ...den, companion: ['rpMd=AppleTV14,1', ...companion], airplay })]), null).slice(5, 8).map((l) => l.trim());
  assert.deepEqual(await tail(['rpFl=0x4', 'rpVr=195.2']), ['flags as the box says them: companion-link rpFl 0x4', 'read as: bit 0x04 set → switched off', 'answered in this look · companion-link rpVr 195.2']);
  assert.deepEqual(await tail(['rpFl=0x4004']), ['flags as the box says them: companion-link rpFl 0x4004', 'read as: bit 0x04 set → switched off', 'answered in this look · companion-link rpVr not said']);
  assert.deepEqual((await tail(['rpFl=ABCD0F00'])).slice(0, 2), ['flags as the box says them: companion-link rpFl 0xabcd0f00', 'read as: neither bit 0x04 nor bit 0x4000 set → not offered']);
  assert.deepEqual((await tail([])).slice(0, 2), ['flags as the box says them: companion-link rpFl not said', 'read as: rpFl not said → not said']);
  // The airplay service's two are printed only when it sent them.
  assert.deepEqual((await tail(['rpFl=0x4'], ['model=AppleTV14,1', 'features=0x1']))[0], 'flags as the box says them: companion-link rpFl 0x4 · airplay features 0x1');
});

test('a flags value that is no short hex number, and a protocol version that is no short dotted number, are never printed', async () => {
  const { appleTvLines } = await report();
  const mac = ['AA', 'BB', 'CC', '11', '22', '33'].join(':');
  const odd = ['zz', '0x123456789', '0x', '0x12 34', mac, 'b0a1'.repeat(8), '-1', '0x1,0x2'];
  for (const v of odd) {
    const lines = appleTvLines(await lookWith([boxAnswer({ ...den, companion: ['rpMd=AppleTV14,1', `rpFl=${v}`], airplay: undefined })]), null);
    assert.equal(lines[5], '     flags as the box says them: companion-link rpFl not printed: odd value', v);
    assert.equal(lines[6], '     read as: rpFl not said → not said', v);
  }
  const oddAir = ['zz', '0x1,0x2,0x3', `0x${'1'.repeat(17)}`, mac, '0x1,', ',0x1', '0x1, 0x2', ['0f1e2d3c', '4b5a', '6978'].join('-')];
  for (const v of oddAir) {
    const line = appleTvLines(await lookWith([boxAnswer({ ...den, airplay: ['model=AppleTV14,1', `flags=${v}`, `features=${v}`] })]), null)[5];
    assert.equal(line, '     flags as the box says them: companion-link rpFl 0x36782 · airplay flags not printed: odd value · airplay features not printed: odd value', v);
  }
  // Sixteen hex digits a part is the most airplay's two may have.
  const full = `0x${'a1'.repeat(8)},0x${'B2'.repeat(8)}`;
  assert.match(appleTvLines(await lookWith([boxAnswer({ ...den, airplay: ['model=AppleTV14,1', `features=${full}`] })]), null)[5], new RegExp(`airplay features ${full.toLowerCase()}$`));
  // The protocol version: up to four parts of up to four digits, and never one shaped like an address.
  const oddVr = ['1.2.3.4.5', '12345.1', 'v715', '715.', v4(8), [192, 168, 1, 23].join('.'), mac];
  for (const v of oddVr) {
    const line = appleTvLines(await lookWith([boxAnswer({ ...den, companion: ['rpMd=AppleTV14,1', `rpVr=${v}`] })]), null)[7];
    assert.equal(line, '     answered in this look · companion-link rpVr not printed: odd value', v);
  }
  const fine = appleTvLines(await lookWith([boxAnswer({ ...den, companion: ['rpMd=AppleTV14,1', 'rpVr=1234.5678.9.1000'] })]), null)[7];
  assert.equal(fine, '     answered in this look · companion-link rpVr 1234.5678.9.1000');
});
