// The small pure pieces under the Apple TV pairing, each against bytes fixed from outside this code: the vectors of
// the RFCs for what Node's crypto does, the published SRP vectors for the hand-written SRP, and byte examples for
// OPACK and TLV8 (OPACK's are the examples of the open project pyatv's own tests, MIT licence, Copyright (c) 2020
// Pierre Ståhl; TLV8's are worked out by hand from the rule "tag, length, value, 255 bytes a piece").
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { tlvDecode, tlvEncode } from '../src/tv/appletv/tlv8.ts';
import { opackDecode, opackEncode } from '../src/tv/appletv/opack.ts';
import { FrameReader, frameEncode, MAX_FRAME } from '../src/tv/appletv/frames.ts';
import { fromBig, hapGroup, srpClient, srpInside, type SrpGroup } from '../src/tv/appletv/srp.ts';
import { agree, agreePublic, countNonce, derive, namedNonce, seal, sign, signPublic, signedBy, unseal } from '../src/tv/appletv/hap.ts';

const hex = (s: string) => Buffer.from(s.replace(/\s+/g, ''), 'hex');

// --- TLV8 ---------------------------------------------------------------------------------------------------------
test('a pairing message is written tag, length, value, in the order given', () => {
  assert.equal(tlvEncode([[0x00, hex('00')], [0x06, hex('01')]]).toString('hex'), '000100060101');
  assert.deepEqual([...tlvDecode(hex('000100060101'))], [[0, hex('00')], [6, hex('01')]]);
});
test('a value longer than 255 bytes is cut into pieces of one tag, and read back as one', () => {
  const big = Buffer.alloc(384, 0xab);
  const out = tlvEncode([[0x06, hex('02')], [0x03, big]]);
  // 3 bytes, then 03 ff <255 bytes>, 03 81 <129 bytes>
  assert.equal(out.length, 3 + 2 + 255 + 2 + 129);
  assert.equal(out.subarray(3, 5).toString('hex'), '03ff');
  assert.equal(out.subarray(3 + 2 + 255, 3 + 2 + 255 + 2).toString('hex'), '0381');
  assert.deepEqual(tlvDecode(out).get(3), big);
  // A value of exactly 255 bytes is one piece, of 510 two.
  assert.equal(tlvEncode([[1, Buffer.alloc(255)]]).length, 257);
  assert.equal(tlvEncode([[1, Buffer.alloc(510)]]).length, 514);
});
test('a pairing message cut in the middle is refused, never read as a shorter one', () => {
  assert.throws(() => tlvDecode(hex('0601')), /tlv_cut/);
  assert.throws(() => tlvDecode(hex('060201')), /tlv_cut/);
  assert.throws(() => tlvDecode(hex('06')), /tlv_cut/);
  assert.equal(tlvDecode(Buffer.alloc(0)).size, 0);
  assert.deepEqual(tlvDecode(hex('0700')).get(7), Buffer.alloc(0));
});

test('a frame full of empty pieces of one tag is read in one pass: the work grows with the pieces, not with their square', () => {
  // The largest list one frame can carry: 32,700 pieces of tag 9. Counted, not timed: how often the reader files
  // something under a tag. Once per tag is one pass; once per piece (each time copying the list so far) held Core
  // for five seconds on this one frame.
  const flood = Buffer.concat(Array.from({ length: 32_700 }, () => Buffer.from([9, 0])));
  const set = Map.prototype.set;
  let filed = 0;
  Map.prototype.set = function (this: Map<unknown, unknown>, k: unknown, v: unknown) {
    filed++;
    return set.call(this, k, v);
  } as typeof Map.prototype.set;
  let out: Map<number, Buffer>;
  const t0 = Date.now();
  try {
    out = tlvDecode(flood);
  } finally {
    Map.prototype.set = set;
  }
  assert.ok(filed <= 4, `filed ${filed} times for one tag`);
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual([...out], [[9, Buffer.alloc(0)]]);
});

// --- OPACK --------------------------------------------------------------------------------------------------------
const OPACK: [unknown, string][] = [
  [true, '01'],
  [false, '02'],
  [null, '04'],
  [0, '08'],
  [0xf, '17'],
  [0x27, '2f'],
  [0x28, '3028'],
  [0x1ff, '31ff01'],
  [0x1ffffff, '32ffffff01'],
  [0x1ffffffffffffffn, '33ffffffffffffff01'],
  [1.5, '36000000000000f83f'],
  ['a', '4161'],
  ['abc', '43616263'],
  ['a'.repeat(0x20), `60${'61'.repeat(0x20)}`],
  ['a'.repeat(33), `6121${'61'.repeat(33)}`],
  ['a'.repeat(256), `620001${'61'.repeat(256)}`],
  [hex('ac'), '71ac'],
  [hex('123456'), '73123456'],
  [Buffer.alloc(0x20, 0xad), `90${'ad'.repeat(0x20)}`],
  [Buffer.alloc(33, 0x61), `9121${'61'.repeat(33)}`],
  [Buffer.alloc(256, 0x61), `920001${'61'.repeat(256)}`],
  [[], 'd0'],
  [[1, 'test', false], 'd3094474657374 02'],
  [[[true]], 'd1d101'],
  [{}, 'e0'],
  [{ a: 12 }, 'e1416114'],
  [{ k: { a: 2 } }, 'e1416be141610a'],
];
test('every kind of value the link uses is written as the known bytes, and read back', () => {
  for (const [value, bytes] of OPACK) {
    assert.equal(opackEncode(value as never).toString('hex'), bytes.replace(/\s+/g, ''), `writing ${JSON.stringify(String(value)).slice(0, 30)}`);
    const back = opackDecode(hex(bytes));
    if (Buffer.isBuffer(value)) assert.ok(Buffer.isBuffer(back) && back.equals(value));
    else assert.deepEqual(JSON.parse(JSON.stringify(back, (_k, v) => (typeof v === 'bigint' ? `n${v}` : v))), JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? `n${v}` : v))));
  }
});
test('the first pairing message is these exact bytes', () => {
  // { "_pd": <00 01 00 06 01 01>, "_pwTy": 1, "_x": 5 }: e3, "_pd" (43 5f 70 64), 6 bytes (76 …), "_pwTy", 1 (09), "_x", 5 (0d)
  const m1 = opackEncode({ _pd: tlvEncode([[0, hex('00')], [6, hex('01')]]), _pwTy: 1, _x: 5 });
  assert.equal(m1.toString('hex'), 'e3' + '435f7064' + '76000100060101' + '455f70775479' + '09' + '425f78' + '0d');
});
test('a list or a dictionary of fifteen or more is written open-ended and closed with its mark', () => {
  const list = Array.from({ length: 15 }, (_, i) => i);
  assert.equal(opackEncode(list).toString('hex'), `df${list.map((i) => (i + 8).toString(16).padStart(2, '0')).join('')}03`);
  assert.deepEqual(opackDecode(opackEncode(list)), list);
  const dict = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, i]));
  assert.deepEqual({ ...(opackDecode(opackEncode(dict)) as object) }, dict);
});
test('a value named again by its place ("the same as before") is read as that value', () => {
  // pyatv's examples: ["a","a"]; ["foo","bar","foo","bar"]; {a: b, c: {d: a}, d: true}; a number named by a longer place.
  assert.deepEqual(opackDecode(hex('d24161a0')), ['a', 'a']);
  assert.deepEqual(opackDecode(hex('d443666f6f43626172a0a1')), ['foo', 'bar', 'foo', 'bar']);
  assert.deepEqual(JSON.parse(JSON.stringify(opackDecode(hex('e3416141624163e14164a0a301')))), { a: 'b', c: { d: 'a' }, d: true });
  assert.deepEqual(opackDecode(hex('df30013002c10103')), [1, 2, 2]);
  assert.deepEqual(opackDecode(hex('df30013002c2010003')), [1, 2, 2]);
  assert.deepEqual(opackDecode(hex(`df4161${'a0'.repeat(15)}03`)), Array(16).fill('a'));
  // The other kinds a box may send: an identifier of 16 bytes, a time, a short float, minus one.
  assert.ok((opackDecode(hex(`05${'12345678'.repeat(4)}`)) as Buffer).equals(hex('12345678'.repeat(4))));
  assert.equal(opackDecode(hex('350000803f')), 1);
  assert.equal(opackDecode(hex('36000000000000f03f')), 1);
});
test('bytes that are cut, unknown, too deep, too many or left over are refused, quickly', () => {
  for (const bad of ['', '43', '6121', '9121aa', 'd2', 'e1', 'e14161', 'a0', 'c105', 'ff', '0808', 'df0808', '31ff', '05aa', '64ffffffff', '94ffffffffffffffff'])
    assert.throws(() => opackDecode(hex(bad)), /opack_/, `"${bad}"`);
  assert.throws(() => opackDecode(Buffer.alloc(40, 0xd1)), /opack_(deep|cut)/);
  const t0 = Date.now();
  // A megabyte of open-ended lists inside one another, and a megabyte of single values in one list.
  assert.throws(() => opackDecode(Buffer.alloc(1 << 20, 0xdf)), /opack_deep/);
  assert.throws(() => opackDecode(Buffer.concat([Buffer.from([0xdf]), Buffer.alloc(1 << 20, 0x08)])), /opack_many/);
  assert.ok(Date.now() - t0 < 1000);
  // A dictionary cannot overwrite what every object has.
  const d = opackDecode(opackEncode({ ['__proto__']: 1, constructor: 2 } as never)) as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(d), null);
  assert.equal(({} as { polluted?: unknown }).polluted, undefined);
});

test('a list of hundreds of apps is read whole, references and all, and each value is looked up in one step, not compared with every value before it', () => {
  // 3000 different byte values, then the first and the last named again by their place.
  const n = 3000;
  const bytes = Buffer.concat([Buffer.from([0xdf]), ...Array.from({ length: n }, (_, i) => Buffer.from([0x72, i & 255, i >> 8])), Buffer.from([0xa0, 0xc2, (n - 1) & 255, (n - 1) >> 8, 0x03])]);
  // Counted, not timed: how often two values are compared byte by byte. One list of earlier values searched for
  // every new value is millions of comparisons; a look-up by the value itself is none.
  const equals = Buffer.prototype.equals;
  let compared = 0;
  Buffer.prototype.equals = function (this: Buffer, other: Uint8Array) {
    compared++;
    return equals.call(this, other);
  };
  let out: Buffer[];
  try {
    out = opackDecode(bytes) as Buffer[];
  } finally {
    Buffer.prototype.equals = equals;
  }
  assert.equal(compared, 0);
  assert.equal(out.length, n + 2);
  assert.ok(out[n].equals(Buffer.from([0, 0])) && out[n + 1].equals(Buffer.from([(n - 1) & 255, (n - 1) >> 8])));
  // Texts, bytes and numbers of one spelling are different values; a value that came before keeps its first place.
  assert.deepEqual(opackDecode(hex('d6 4161 7161 3061 4161 a0 a2'.replace(/ /g, ''))), ['a', Buffer.from('a'), 0x61, 'a', 'a', 0x61]);
  // A dictionary of 300 apps (bundle id and name) as one answer.
  const apps = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`com.example.app${i}`, `App ${i}`]));
  assert.equal(Object.keys(opackDecode(opackEncode(apps)) as object).length, 300);
});

// --- frames -------------------------------------------------------------------------------------------------------
test('a frame is one byte of type and three of length, big end first', () => {
  assert.equal(frameEncode(3, hex('aabb')).toString('hex'), '03000002aabb');
  assert.equal(frameEncode(8, Buffer.alloc(0x10203)).subarray(0, 4).toString('hex'), '08010203');
});
test('frames are cut out of the bytes however they arrive: split, joined, one byte at a time', () => {
  const stream = Buffer.concat([frameEncode(4, hex('01')), frameEncode(1, Buffer.alloc(0)), frameEncode(6, Buffer.alloc(300, 7))]);
  const whole = new FrameReader().push(stream);
  assert.deepEqual(whole.map((f) => [f.type, f.payload.length]), [[4, 1], [1, 0], [6, 300]]);
  assert.equal(whole[2].header.toString('hex'), '0600012c');
  const r = new FrameReader();
  const got: number[] = [];
  for (const byte of stream) got.push(...r.push(Buffer.from([byte])).map((f) => f.type));
  assert.deepEqual(got, [4, 1, 6]);
  assert.equal(r.waiting, 0);
});
test('a frame that says it is larger than any real one is refused before a byte of it is kept', () => {
  const r = new FrameReader();
  const head = Buffer.from([4, 0xff, 0xff, 0xff]);
  assert.throws(() => r.push(Buffer.concat([head, Buffer.alloc(5000)])), /frame_too_large/);
  assert.equal(r.waiting, 0);
  // The largest allowed one is taken; while it gathers, only its own bytes are held.
  const ok = new FrameReader();
  const big = frameEncode(8, Buffer.alloc(MAX_FRAME, 1));
  assert.equal(ok.push(big.subarray(0, 1000)).length, 0);
  assert.equal(ok.waiting, 1000);
  assert.equal(ok.push(big.subarray(1000)).length, 1);
  // A megabyte of bytes fed one by one into a 64 kB frame does not take seconds (the pieces are not copied again and again).
  const t0 = Date.now();
  const slow = new FrameReader();
  for (let i = 0; i < 60_000; i++) slow.push(big.subarray(i, i + 1));
  assert.ok(Date.now() - t0 < 2000);
});

// --- SRP ----------------------------------------------------------------------------------------------------------
// The inputs of RFC 5054 appendix B, which the HomeKit specification uses again for its own vector.
const SALT = hex('BEB25379D1A8581EB5A727673A2441EE');
const A_SECRET = hex('60975527035CF2AD1989806F0407210BC81EDC04E2762A56AFD529DDDA2D4393');
const B_SECRET = BigInt('0xE487CB59D31AC550471E81F00F6928E01DDA08E974A004F49E61F5D105284D20');
const big = (b: Buffer) => BigInt(`0x${b.toString('hex')}`);
function power(base: bigint, exp: bigint, mod: bigint) {
  let r = 1n;
  for (base %= mod; exp > 0n; exp >>= 1n, base = (base * base) % mod) if (exp & 1n) r = (r * base) % mod;
  return r;
}
/** The other side's public value for the vectors' inputs: B = k*v + g^b. */
function vectorB(g: SrpGroup): Buffer {
  const H = (...p: Buffer[]) => p.reduce((h, x) => h.update(x), crypto.createHash(g.hash)).digest();
  const v = power(g.g, big(H(SALT, H(Buffer.from('alice:password123')))), g.N);
  return fromBig((big(H(fromBig(g.N), fromBig(g.g, g.bytes))) * v + power(g.g, B_SECRET, g.N)) % g.N);
}
test('SRP gives the values of RFC 5054 appendix B (1024 bits, SHA-1)', () => {
  const N = big(hex(`EEAF0AB9 ADB38DD6 9C33F80A FA8FC5E8 60726187 75FF3C0B 9EA2314C 9C256576 D674DF74 96EA81D3 383B4813 D692C6E0 E0D5D8E2 50B98BE4
    8E495C1D 6089DAD1 5DC7D7B4 6154D6B6 CE8EF4AD 69B15D49 82559B29 7BCF1885 C529F566 660E57EC 68EDBC3C 05726CC0 2FD4CBF4 976EAA9A FD5138FE 8376435B 9FC61D2F C0EB06E3`));
  const g: SrpGroup = { N, g: 2n, bytes: 128, hash: 'sha1' };
  const B = vectorB(g);
  assert.equal(B.toString('hex').toUpperCase(), `BD0C6151 2C692C0C B6D041FA 01BB152D 4916A1E7 7AF46AE1 05393011 BAF38964 DC46A067 0DD125B9 5A981652 236F99D9 B681CBF8 7837EC99
    6C6DA044 53728610 D0C6DDB5 8B318885 D7D82C7F 8DEB75CE 7BD4FBAA 37089E6F 9C6059F3 88838E7A 00030B33 1EB76840 910440B1 B27AAEAE EB4012B7 D7665238 A8E3FB00 4B117B58`.replace(/\s+/g, ''));
  const i = srpInside(g, 'alice', 'password123', SALT, B, A_SECRET);
  assert.equal(i.k.toString('hex').toUpperCase(), '7556AA045AEF2CDD07ABAF0F665C3E818913186F');
  assert.equal(i.x.toString('hex').toUpperCase(), '94B7555AABE9127CC58CCF4993DB6CF84D16C124');
  assert.equal(i.u.toString('hex').toUpperCase(), 'CE38B9593487DA98554ED47D70A7AE5F462EF019');
  assert.equal(i.A.toString('hex').toUpperCase(), `61D5E490 F6F1B795 47B0704C 436F523D D0E560F0 C64115BB 72557EC4 4352E890 3211C046 92272D8B 2D1A5358 A2CF1B6E 0BFCF99F 921530EC
    8E393561 79EAE45E 42BA92AE ACED8251 71E1E8B9 AF6D9C03 E1327F44 BE087EF0 6530E69F 66615261 EEF54073 CA11CF58 58F0EDFD FE15EFEA B349EF5D 76988A36 72FAC47B 0769447B`.replace(/\s+/g, ''));
  assert.equal(i.S.toString('hex').toUpperCase(), `B0DC82BA BCF30674 AE450C02 87745E79 90A3381F 63B387AA F271A10D 233861E3 59B48220 F7C4693C 9AE12B0A 6F67809F 0876E2D0 13800D6C
    41BB59B6 D5979B5C 00A172B4 A2A5903A 0BDCAF8A 709585EB 2AFAFA8F 3499B200 210DCC1F 10EB3394 3CD67FC8 8A2F39A4 BE5BEC4E C0A3212D C346D7E4 74B29EDE 8A469FFE CA686E5A`.replace(/\s+/g, ''));
});
test('SRP gives the values of the HomeKit vector (3072 bits, SHA-512), and the proofs of an implementation that pairs with real devices', () => {
  const g = hapGroup();
  assert.equal(fromBig(g.N).length, 384);
  // The prime is RFC 5054's 3072-bit one: how it begins and ends (that it is the right one all through is shown by K below).
  assert.match(fromBig(g.N).toString('hex').toUpperCase(), /^FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD1.*E0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF$/);
  const B = vectorB(g);
  const i = srpInside(g, 'alice', 'password123', SALT, B, A_SECRET);
  // The HomeKit specification's own numbers for u and K (and how A, B and S begin).
  assert.equal(i.u.toString('hex').toUpperCase(), '03AE5F3C3FA9EFF1A50D7DBB8D2F60A1EA66EA712D50AE976EE34641A1CD0E51C4683DA383E8595D6CB56A15D5FBC7543E07FBDDD316217E01A391A18EF06DFF');
  assert.match(i.A.toString('hex').toUpperCase(), /^FAB6F5D2615D1E323512E7991CC37443/);
  assert.match(B.toString('hex').toUpperCase(), /^40F57088A482D4C7733384FE0D301FDD/);
  assert.match(i.S.toString('hex').toUpperCase(), /^F1036FECD017C8239C0D5AF7E0FCF0D4/);
  const p = srpClient(g, 'alice', 'password123', SALT, B, A_SECRET);
  assert.equal(p.K.toString('hex').toUpperCase(), '5CBC219DB052138EE1148C71CD4498963D682549CE91CA24F098468F06015BEB6AF245C2093F98C3651BCA83AB8CAB2B580BBF02184FEFDF26142F73DF95AC50');
  // M1 and M2 are in no specification. These two were worked out on Nov 16, 2026 with the Python library srptools
  // (the one pyatv pairs real Apple TVs with) from the same inputs, outside this repository.
  assert.equal(p.M1.toString('hex'), '5f7c14ab57ed0e94fd1d78c6b4dd09ed7e340b7e05d419a9fd760f6b35e523d1310777a1ae1d2826f596f3a85116cc457c7c964d4f44ded5559da818c88b617f');
  assert.equal(p.M2.toString('hex'), '2fa0e81f5cb73b88fa0964270f321dd641f2227a5d805c40f1bfe96aaf6a19ffce8e23287965a39eab9d5a02215f89e128177ed2c4f103e655a045531bcbf7ad');
});
test('our own public value never begins with a zero byte, and a value no SRP side would send is refused', () => {
  const g = hapGroup();
  const B = vectorB(g);
  for (let n = 0; n < 3; n++) assert.equal(srpClient(g, 'Pair-Setup', '1234', SALT, B).A.length, 384);
  assert.throws(() => srpClient(g, 'Pair-Setup', '1234', SALT, Buffer.alloc(384)), /srp_bad_value/);
  assert.throws(() => srpClient(g, 'Pair-Setup', '1234', SALT, fromBig(g.N)), /srp_bad_value/);
  assert.throws(() => srpClient(g, 'Pair-Setup', '1234', SALT, Buffer.alloc(385, 1)), /srp_bad_value/);
  // Another code gives another proof.
  assert.notEqual(srpClient(g, 'Pair-Setup', '1234', SALT, B, A_SECRET).M1.toString('hex'), srpClient(g, 'Pair-Setup', '1235', SALT, B, A_SECRET).M1.toString('hex'));
});

// --- Node's own pieces, against their RFCs ----------------------------------------------------------------------------
test('key derivation: Node gives RFC 5869 its first test case, and the pairing derives with SHA-512 as that RFC says', () => {
  const okm = Buffer.from(crypto.hkdfSync('sha256', hex('0b'.repeat(22)), hex('000102030405060708090a0b0c'), hex('f0f1f2f3f4f5f6f7f8f9'), 42));
  assert.equal(okm.toString('hex'), '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865');
  // The same two steps written out by hand (extract, then one round of expand) with SHA-512.
  const secret = hex('00112233445566778899aabbccddeeff');
  const prk = crypto.createHmac('sha512', 'Pair-Setup-Encrypt-Salt').update(secret).digest();
  const byHand = crypto.createHmac('sha512', prk).update(Buffer.concat([Buffer.from('Pair-Setup-Encrypt-Info'), Buffer.from([1])])).digest().subarray(0, 32);
  assert.ok(derive('Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info', secret).equals(byHand));
  // An empty salt (the connection's keys) is a salt of zero bytes.
  const prk0 = crypto.createHmac('sha512', Buffer.alloc(64)).update(secret).digest();
  assert.ok(derive('', 'ClientEncrypt-main', secret).equals(crypto.createHmac('sha512', prk0).update(Buffer.concat([Buffer.from('ClientEncrypt-main'), Buffer.from([1])])).digest().subarray(0, 32)));
});
test('sealing: RFC 8439 section 2.8.2, with its extra data and tag', () => {
  const key = hex('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f');
  const nonce = hex('070000004041424344454647');
  const aad = hex('50515253c0c1c2c3c4c5c6c7');
  const plain = Buffer.from("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.");
  const sealed = seal(key, nonce, plain, aad);
  assert.equal(sealed.subarray(0, 16).toString('hex'), 'd31a8d34648e60db7b86afbc53ef7ec2');
  assert.equal(sealed.subarray(-16).toString('hex'), '1ae10b594f09e26a7e902ecbd0600691');
  assert.ok(unseal(key, nonce, sealed, aad).equals(plain));
  // One changed bit anywhere (the bytes, the tag, the extra data, the nonce) and nothing is given back.
  const bent = Buffer.from(sealed);
  bent[3] ^= 1;
  assert.throws(() => unseal(key, nonce, bent, aad), /seal_bad/);
  assert.throws(() => unseal(key, nonce, sealed, hex('50515253c0c1c2c3c4c5c6c8')), /seal_bad/);
  assert.throws(() => unseal(key, hex('070000004041424344454648'), sealed, aad), /seal_bad/);
  assert.throws(() => unseal(key, nonce, sealed.subarray(0, 10), aad), /seal_bad/);
  // The two kinds of nonce: a message's name after four zero bytes; a count, small end first.
  assert.equal(namedNonce('PS-Msg05').toString('hex'), '0000000050532d4d73673035');
  assert.equal(countNonce(0).toString('hex'), '000000000000000000000000');
  assert.equal(countNonce(258).toString('hex'), '020100000000000000000000');
});
test('signatures: RFC 8032 test 1 and test 2', () => {
  const seed = hex('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
  const pub = hex('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
  const sig = hex('e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b');
  assert.ok(signPublic(seed).equals(pub));
  assert.ok(sign(seed, Buffer.alloc(0)).equals(sig));
  assert.equal(signedBy(pub, Buffer.alloc(0), sig), true);
  assert.equal(signedBy(pub, Buffer.from('x'), sig), false);
  assert.equal(signedBy(pub.subarray(1), Buffer.alloc(0), sig), false);
  assert.equal(signedBy(pub, Buffer.alloc(0), sig.subarray(1)), false);
  const seed2 = hex('4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb');
  assert.ok(signPublic(seed2).equals(hex('3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c')));
  assert.ok(sign(seed2, hex('72')).equals(hex('92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00')));
});
test('key agreement: RFC 7748 section 6.1', () => {
  const a = hex('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
  const b = hex('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb');
  assert.equal(agreePublic(a).toString('hex'), '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a');
  assert.equal(agreePublic(b).toString('hex'), 'de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f');
  const shared = '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742';
  assert.equal(agree(a, agreePublic(b)).toString('hex'), shared);
  assert.equal(agree(b, agreePublic(a)).toString('hex'), shared);
  assert.throws(() => agree(a, Buffer.alloc(31)), /key_bad/);
});
