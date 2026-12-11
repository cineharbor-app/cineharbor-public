// The Apple TV's text input (atv-search-1): the archives Core sends to type into Plex's search field, and the field's
// session read from the box's answer. The bytes below were made by Python's plistlib from the same objects pyatv
// sends (protocols/companion/plist_payloads/rti_text_operations.py), with a made-up session and made-up titles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plistRead, plistWrite, PlistUid } from '../src/tv/airplay/bplist.ts';
import { rtiClear, rtiInsert, rtiSession } from '../src/tv/appletv/textinput.ts';

const PY_CLEAR = Buffer.from('62706c6973743030d4010203040506070a582476657273696f6e592461726368697665725424746f7058246f626a6563747312000186a05f10105254494b657965644172636869766572d108095e746578744f7065726174696f6e738001a80b0c15171d1e222555246e756c6cd40d0e0f10111213145624636c6173735f101174617267657453657373696f6e555549445e6b6579626f6172644f75747075745c74657874546f4173736572748007800580028004d10d168003d218191a1b5a24636c6173736e616d655824636c61737365735f101054494b6579626f6172644f7574707574a21a1c584e534f626a65637450d21f0d20215c4e532e7575696462797465734f1010000102030405060708090a0b0c0d0e0f8006d218192324564e5355554944a2231cd2181926275f1011525449546578744f7065726174696f6e73a2261c00080011001a0024002900320037004a004d005c005e0067006d0076007d009100a000ad00af00b100b300b500b800ba00bf00ca00d300e600e900f200f300f801050118011a011f01260129012e01420000000000000201000000000000002800000000000000000000000000000145', 'hex');
const PY_INSERT = Buffer.from('62706c6973743030d4010203040506070a582476657273696f6e592461726368697665725424746f7058246f626a6563747312000186a05f10105254494b657965644172636869766572d108095e746578744f7065726174696f6e738001a80b0c1317181e222555246e756c6cd30d0e0f1011125e6b6579626f6172644f75747075745624636c6173735f101174617267657453657373696f6e55554944800280078005d2140e15165d696e73657274696f6e54657874800380045c4d6164652055702046696c6dd2191a1b1c5a24636c6173736e616d655824636c61737365735f101054494b6579626f6172644f7574707574a21b1d584e534f626a656374d21f0e20215c4e532e7575696462797465734f1010000102030405060708090a0b0c0d0e0f8006d2191a2324564e5355554944a2231dd2191a26275f1011525449546578744f7065726174696f6e73a2261d00080011001a0024002900320037004a004d005c005e0067006d00740083008a009e00a000a200a400a900b700b900bb00c800cd00d800e100f400f701000105011201250127012c01330136013b014f0000000000000201000000000000002800000000000000000000000000000152', 'hex');
const PY_INSERT_HE = Buffer.from('62706c6973743030d4010203040506070a582476657273696f6e592461726368697665725424746f7058246f626a6563747312000186a05f10105254494b657965644172636869766572d108095e746578744f7065726174696f6e738001a80b0c1317181e222555246e756c6cd30d0e0f1011125e6b6579626f6172644f75747075745624636c6173735f101174617267657453657373696f6e55554944800280078005d2140e15165d696e73657274696f6e54657874800380046805e105e805d8002005d105d305d505d9d2191a1b1c5a24636c6173736e616d655824636c61737365735f101054494b6579626f6172644f7574707574a21b1d584e534f626a656374d21f0e20215c4e532e7575696462797465734f1010000102030405060708090a0b0c0d0e0f8006d2191a2324564e5355554944a2231dd2191a26275f1011525449546578744f7065726174696f6e73a2261d00080011001a0024002900320037004a004d005c005e0067006d00740083008a009e00a000a200a400a900b700b900bb00cc00d100dc00e500f800fb0104010901160129012b01300137013a013f01530000000000000201000000000000002800000000000000000000000000000156', 'hex');
const PY_START = Buffer.from('62706c6973743030d4010203040506070c582476657273696f6e592461726368697665725424746f7058246f626a6563747312000186a05f10105254494b657965644172636869766572d208090a0b5b73657373696f6e555549445d646f63756d656e74537461746580018002a60d0e0f14181955246e756c6c4f1010000102030405060708090a0b0c0d0e0fd21011121355646f6353745624636c61737380038005d2151116175f1012636f6e746578744265666f7265496e70757480048005536f6c64d21a1b1c1d5a24636c6173736e616d655824636c61737365735f1010525449446f63756d656e745374617465a21c1e584e534f626a65637408111a242932374a4f5b696b6d747a8d92989fa1a3a8bdbfc1c5cad5def1f40000000000000101000000000000001f000000000000000000000000000000fd', 'hex');
const SESSION = Buffer.from(Array.from({ length: 16 }, (_, i) => i));

test("the archives that clear the field and type a title read the same as Python's, in English and in Hebrew", () => {
  assert.deepEqual(plistRead(rtiClear(SESSION)), plistRead(PY_CLEAR));
  assert.deepEqual(plistRead(rtiInsert(SESSION, 'Made Up Film')), plistRead(PY_INSERT));
  assert.deepEqual(plistRead(rtiInsert(SESSION, 'סרט בדוי')), plistRead(PY_INSERT_HE));
});

test('a reference inside a binary plist stays a reference, apart from a number', () => {
  const back = plistRead(plistWrite({ a: new PlistUid(7), b: 7, c: new PlistUid(300) })) as Record<string, unknown>;
  assert.ok(back.a instanceof PlistUid && back.a.n === 7);
  assert.equal(back.b, 7);
  assert.ok(back.c instanceof PlistUid && back.c.n === 300);
});

test("the focused field's session is read from the box's answer; an answer that names none, or is no archive, gives none", () => {
  assert.deepEqual(rtiSession(PY_START), SESSION);
  // As an NSUUID object.
  const asObject = plistWrite({ $top: { sessionUUID: new PlistUid(1) }, $objects: ['$null', { 'NS.uuidbytes': SESSION }] });
  assert.deepEqual(rtiSession(asObject), SESSION);
  assert.equal(rtiSession(plistWrite({ $top: {}, $objects: ['$null'] })), null);
  assert.equal(rtiSession(plistWrite({ $top: { sessionUUID: new PlistUid(1) }, $objects: ['$null', Buffer.alloc(3)] })), null);
  assert.equal(rtiSession(Buffer.from('not a plist at all, but long enough to be read')), null);
});

test("the field's archive is described by its key names only, and its text is read back; never a value in the names", async () => {
  const { rtiKeyNames, rtiText } = await import('../src/tv/appletv/textinput.ts');
  const U = (n: number) => new PlistUid(n);
  const a = plistWrite({ $top: { sessionUUID: U(1), documentState: U(2), documentTraits: U(4) }, $objects: ['$null', SESSION, { docSt: U(3) }, { contextBeforeInput: 'Made Up Film' }, { 'com.made.up.app': 1, applicationBundleID: 'com.made.up.app', 'a key with spaces': 1 }] });
  const names = rtiKeyNames(a);
  assert.match(names, /^\$top: documentState, documentTraits, sessionUUID; objects: applicationBundleID, contextBeforeInput, docSt; and 2 other key name\(s\)$/);
  assert.ok(!names.includes('Made Up') && !names.includes('com.made.up'));
  assert.equal(rtiText(a), 'Made Up Film');
  assert.equal(rtiText(Buffer.from('not a plist at all, but long enough to be read')), null);
});
