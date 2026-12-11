// The Google TV Streamer's remote, the wire (Android TV Remote protocol v2): the protobuf messages, written by hand,
// checked byte for byte against the dumps of a real exchange that the protocol's write-up gives (Aymkdn's wiki page
// "Google TV (aka Android TV) Remote Control (v2)"), the varint length before each message, and the pairing secret,
// checked against the reference library's formula (androidtvremote2 `async_finish_pairing`) worked out apart.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { frame, FrameReader, imeBatchEdit, pairingConfiguration, pairingOptions, pairingRequest, pairingSecretMessage, readPairing, readRemote, remoteAppLink, remoteConfigure, remoteKey, remotePingResponse, remoteSetActive } from '../src/tv/googletv/proto.ts';
import { makeClientCert, pairingSecret, rsaNumbers } from '../src/tv/googletv/cert.ts';

const B = (a: number[]) => Buffer.from(a);
const OK = [8, 2, 16, 200, 1];

test('the pairing messages are the bytes a real exchange shows: options, configuration, and the secret', () => {
  // Step 2: protocol 2, status 200, options: input encoding hexadecimal of 6 symbols, preferred role input.
  assert.deepEqual(pairingOptions(), B([...OK, 162, 1, 8, 10, 4, 8, 3, 16, 6, 24, 1]));
  // Step 3: configuration: the same encoding, client role input.
  assert.deepEqual(pairingConfiguration(), B([...OK, 242, 1, 8, 10, 4, 8, 3, 16, 6, 16, 1]));
  // Step 4: the 32 bytes of the secret, 42 bytes in all.
  const secret = crypto.randomBytes(32);
  const m = pairingSecretMessage(secret);
  assert.deepEqual(m, Buffer.concat([B([...OK, 194, 2, 34, 10, 32]), secret]));
  assert.equal(m.length, 42);
  // The request: service name, then client name (read back; the page's own dump has a wrong inner length).
  const r = pairingRequest('atvremote', 'CineHarbor');
  assert.deepEqual(r.subarray(0, 7), B([...OK, 82, 2 + 9 + 2 + 10]));
});

test("the TV's pairing answers are read: the request's ack, its options, the configuration's ack, a refusal", () => {
  assert.deepEqual(readPairing(B([...OK, 90, 0])), { status: 200, kind: 'request_ack' });
  assert.deepEqual(readPairing(B([...OK, 162, 1, 8, 18, 4, 8, 3, 16, 6, 24, 1])), { status: 200, kind: 'options' });
  assert.deepEqual(readPairing(B([...OK, 250, 1, 0])), { status: 200, kind: 'configuration_ack' });
  assert.deepEqual(readPairing(B([...OK, 202, 2, 2, 10, 0])), { status: 200, kind: 'secret_ack' });
  // A wrong secret: status 402 (STATUS_BAD_SECRET), no message.
  assert.deepEqual(readPairing(B([8, 2, 16, 146, 3])), { status: 402, kind: 'other' });
  // Cut short: nothing made of it.
  assert.equal(readPairing(B([8, 2, 16, 200])), null);
});

test('the remote messages are the bytes of a real exchange: configure, set active, a key, a ping answer, an app link, text', () => {
  // The client's first configuration message (features 622, its device info as the page sent it).
  assert.deepEqual(
    remoteConfigure(622, { unknown1: 1, unknown2: '1', packageName: 'androitv-remote', appVersion: '1.0.0' }),
    B([10, 34, 8, 238, 4, 18, 29, 24, 1, 34, 1, 49, 42, 15, 97, 110, 100, 114, 111, 105, 116, 118, 45, 114, 101, 109, 111, 116, 101, 50, 5, 49, 46, 48, 46, 48]),
  );
  assert.deepEqual(remoteSetActive(622), B([18, 3, 8, 238, 4]));
  // Volume up held down (START_LONG): the page's own dump. A key code over 127 takes two bytes.
  assert.deepEqual(remoteKey(24, 1), B([82, 4, 8, 24, 16, 1]));
  assert.deepEqual(remoteKey(166, 3), B([82, 5, 8, 166, 1, 16, 3]));
  assert.deepEqual(remotePingResponse(25), B([74, 2, 8, 25]));
  assert.deepEqual(remoteAppLink('https://www.netflix.com/title.*'), B([210, 5, 33, 10, 31, ...Buffer.from('https://www.netflix.com/title.*')]));
  // "Hi" with the page's numbers (every number written, zeros included). The page's own dump of it says each inner
  // length two more than what follows it (19, 14, 10 for 17, 12, 8), the whole message one byte longer than it is:
  // the same fields in the same order, with lengths that agree with what they hold.
  assert.deepEqual(imeBatchEdit({ ime: 0, field: 0, insert: 0, start: 11, end: 11, value: 'Hi' }), B([170, 1, 18, 8, 0, 16, 0, 26, 12, 8, 0, 18, 8, 8, 11, 16, 11, 26, 2, 72, 105]));
  // Hebrew is sent as UTF-8.
  const he = imeBatchEdit({ ime: 3, field: 4, insert: 1, start: 4, end: 4, value: 'שלום' });
  assert.ok(he.includes(Buffer.from('שלום', 'utf8')));
});

test("the TV's remote messages are read: its features, set active, its power, the app in front, the volume, a ping, the text field", () => {
  assert.deepEqual(readRemote(B([10, 3, 8, 255, 4])), { configure: { features: 639 } });
  assert.deepEqual(readRemote(B([18, 0])), { setActive: true });
  assert.deepEqual(readRemote(B([194, 2, 2, 8, 1])), { start: { on: true } });
  assert.deepEqual(readRemote(B([194, 2, 2, 8, 0])), { start: { on: false } });
  assert.deepEqual(readRemote(B([194, 2, 0])), { start: { on: false } });
  assert.deepEqual(readRemote(B([162, 1, 22, 10, 20, 98, 18, ...Buffer.from('org.droidtv.playtv')])), { ime: { counter: 0, field: 0, app: 'org.droidtv.playtv' } });
  assert.deepEqual(readRemote(B([146, 3, 15, 8, 9, 16, 10, 26, 7, ...Buffer.from('TPM171E'), 32, 1])), { volume: { level: 0, max: 0, muted: false } });
  assert.deepEqual(readRemote(B([66, 5, 8, 25, 16, 200, 1])), { ping: 25 });
  assert.deepEqual(readRemote(B([170, 1, 4, 8, 7, 16, 9])), { batch: { ime: 7, field: 9 } });
  assert.deepEqual(readRemote(B([26, 2, 8, 1])), { error: true });
  // Garbage is nothing, never a throw.
  assert.deepEqual(readRemote(B([255, 255, 255])), {});
});

test('each message goes with its length as a varint; frames in pieces or together are read whole, one too big stops the reading', () => {
  assert.deepEqual(frame(B([18, 3, 8, 238, 4])), B([5, 18, 3, 8, 238, 4]));
  const big = Buffer.alloc(300, 1);
  assert.deepEqual(frame(big).subarray(0, 2), B([0xac, 0x02]));
  const r = new FrameReader();
  const all = Buffer.concat([frame(B([18, 0])), frame(big), frame(B([194, 2, 2, 8, 1]))]);
  // Cut in the middle of the two-byte length.
  assert.deepEqual(r.push(all.subarray(0, 4)), [B([18, 0])]);
  const rest = r.push(all.subarray(4));
  assert.equal(rest.length, 2);
  assert.deepEqual(rest[0], big);
  assert.deepEqual(rest[1], B([194, 2, 2, 8, 1]));
  assert.throws(() => new FrameReader(100).push(frame(Buffer.alloc(101))), /too_big/);
});

test('the pairing secret is the reference formula: SHA-256 of both keys and the code, its first byte the code\'s first two signs', () => {
  // Small made-up numbers (not real keys): the formula is the same whatever their size.
  const client = { n: Buffer.from('c3a5f1', 'hex'), e: Buffer.from('010001', 'hex') };
  const server = { n: Buffer.from('b7e2d9', 'hex'), e: Buffer.from('010001', 'hex') };
  // Worked out apart, as androidtvremote2 does: sha256(n_c || e_c || n_s || e_s || bytes.fromhex(code[2:])).
  const h = crypto.createHash('sha256').update(Buffer.from('c3a5f1010001b7e2d9010001a1b2', 'hex')).digest();
  const code = `${h.subarray(0, 1).toString('hex')}A1B2`;
  assert.deepEqual(pairingSecret(client, server, code), h);
  // A typo in the code: its check byte does not match, nothing to send.
  const wrong = `${((h[0] + 1) & 0xff).toString(16).padStart(2, '0')}a1b2`;
  assert.equal(pairingSecret(client, server, wrong), null);
  assert.equal(pairingSecret(client, server, 'zz1234'), null);
  // Python's `_int_to_bytes` writes 65537 as three bytes, a modulus with no leading zero byte: so does rsaNumbers.
  assert.deepEqual(rsaNumbers({ modulus: '00C3A5F1', exponent: '0x10001' }), client);
});

test('the client certificate is made here with node:crypto: a self-signed X.509 with a 2048-bit RSA key, readable and verified by OpenSSL', () => {
  const made = makeClientCert(new Date('2026-11-22T00:00:00Z'));
  const x = new crypto.X509Certificate(made.cert);
  assert.match(x.subject, /CN=atvremote/);
  assert.equal(x.issuer, x.subject);
  assert.equal(x.verify(x.publicKey), true);
  assert.equal(x.publicKey.asymmetricKeyDetails?.modulusLength, 2048);
  assert.equal(x.validFrom.includes('2026'), true);
  assert.equal(x.validTo.includes('2036'), true);
  assert.equal(x.ca, true);
  // The key matches the certificate, and its numbers are those the secret is made of.
  assert.equal(x.checkPrivateKey(crypto.createPrivateKey(made.key)), true);
  const nums = rsaNumbers(x);
  assert.equal(nums.n.length, 256);
  assert.deepEqual(nums.e, Buffer.from('010001', 'hex'));
});
