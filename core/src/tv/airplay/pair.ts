/**
 * AirPlay's own pairing and pair-verify, over HTTP on the AirPlay port, as pyatv does them
 * (protocols/airplay/auth/hap.py and hap_transient.py): the same HomeKit steps as the Companion link's (SRP-6a with
 * the code on the TV, Ed25519, X25519), sent as POST bodies in TLV8.
 *
 *  - With a code: POST /pair-pin-start (the box shows four digits), then /pair-setup M1, M3, M5. Gives keys to keep.
 *  - Transient (no code): the same start, M1 with the "transient" flag (0x10) and M3 with the fixed code 3939; the
 *    SRP session key is the shared secret. Works only when the box lets anyone on the network play (its setting).
 *  - Pair-verify with kept keys: /pair-verify M1 and M3.
 * Then the connection is sealed with keys derived from the shared secret ("Control-Salt"); the event channel's keys
 * come from the same secret ("Events-Salt").
 */
import crypto from 'node:crypto';
import { agree, agreePublic, derive, namedNonce, seal, sign, signedBy, signPublic, unseal } from '../appletv/hap.ts';
import { hapGroup, srpClient } from '../appletv/srp.ts';
import { Tag, tlvDecode, tlvEncode } from '../appletv/tlv8.ts';
import { AirPlayConn, AirPlayError } from './conn.ts';

/** The "flags" tag of HomeKit's TLV8 (pyatv `TlvValue.Flags`), and its transient-pairing bit. */
const FLAGS = 0x13;
const TRANSIENT = 0x10;
export const TRANSIENT_PIN = '3939';
const headers = (hkp: 3 | 4) => ({ 'User-Agent': 'AirPlay/320.20', Connection: 'keep-alive', 'X-Apple-HKP': hkp, 'Content-Type': 'application/octet-stream' });

/** Kept per box after a pairing with a code: never printed, kept with the secrets. */
export interface AirPlayCredentials {
  clientId: string;
  /** Our Ed25519 seed (hex). */
  seed: string;
  boxId: string;
  boxKey: string;
}
export type Trace = (line: string) => void;

async function post(conn: AirPlayConn, path: string, hkp: 3 | 4, items: [number, Buffer][] | null, limitMs: number, trace: Trace, label: string): Promise<Map<number, Buffer>> {
  const a = await conn.request('POST', path, { headers: headers(hkp), body: items ? tlvEncode(items) : Buffer.alloc(0), limitMs });
  trace(`${label}: ${a.status}${a.body.length ? `, ${a.body.length} bytes` : ''}`);
  // 470 / 403: the box wants a pairing with a code (or this one is not allowed).
  if (a.status === 470 || a.status === 403 || a.status === 401) throw new AirPlayError('needs_pin', a.status);
  if (a.status !== 200) throw new AirPlayError('said_no', a.status);
  if (!items || !a.body.length) return new Map();
  let said: Map<number, Buffer>;
  try {
    said = tlvDecode(a.body);
  } catch {
    throw new AirPlayError('garbage');
  }
  const err = said.get(Tag.error);
  if (err?.length) {
    trace(`${label}: the box said no (pairing error ${err[0]})`);
    throw new AirPlayError(err[0] === 2 ? 'refused' : err[0] === 3 || err[0] === 5 ? 'said_no' : 'refused');
  }
  return said;
}
const need = (m: Map<number, Buffer>, tag: number) => {
  const v = m.get(tag);
  if (!v) throw new AirPlayError('garbage');
  return v;
};

/** Pairing with a code, first half: the box shows four digits on its TV. */
export async function pinStart(conn: AirPlayConn, limitMs: number, trace: Trace): Promise<{ salt: Buffer; B: Buffer }> {
  await post(conn, '/pair-pin-start', 3, null, limitMs, trace, 'pair-pin-start');
  const m2 = await post(conn, '/pair-setup', 3, [[Tag.method, Buffer.from([0])], [Tag.state, Buffer.from([1])]], limitMs, trace, 'pair-setup M1');
  return { salt: need(m2, Tag.salt), B: need(m2, Tag.publicKey) };
}

/** Pairing with a code, second half, with the four digits typed by the owner. Gives the keys to keep. */
export async function pinFinish(conn: AirPlayConn, asked: { salt: Buffer; B: Buffer }, code: string, limitMs: number, trace: Trace): Promise<AirPlayCredentials> {
  let proof;
  try {
    proof = srpClient(hapGroup(), 'Pair-Setup', code, asked.salt, asked.B);
  } catch {
    throw new AirPlayError('garbage');
  }
  const m4 = await post(conn, '/pair-setup', 3, [[Tag.state, Buffer.from([3])], [Tag.publicKey, proof.A], [Tag.proof, proof.M1]], limitMs, trace, 'pair-setup M3');
  const theirs = need(m4, Tag.proof);
  if (theirs.length !== proof.M2.length || !crypto.timingSafeEqual(theirs, proof.M2)) throw new AirPlayError('refused');
  const seed = crypto.randomBytes(32);
  const mine = signPublic(seed);
  const clientId = crypto.randomUUID();
  const id = Buffer.from(clientId, 'utf8');
  const key = derive('Pair-Setup-Encrypt-Salt', 'Pair-Setup-Encrypt-Info', proof.K);
  const signature = sign(seed, Buffer.concat([derive('Pair-Setup-Controller-Sign-Salt', 'Pair-Setup-Controller-Sign-Info', proof.K), id, mine]));
  const inner = tlvEncode([[Tag.identifier, id], [Tag.publicKey, mine], [Tag.signature, signature]]);
  const m6 = await post(conn, '/pair-setup', 3, [[Tag.state, Buffer.from([5])], [Tag.encrypted, seal(key, namedNonce('PS-Msg05'), inner)]], limitMs, trace, 'pair-setup M5');
  let said: Map<number, Buffer>;
  try {
    said = tlvDecode(unseal(key, namedNonce('PS-Msg06'), need(m6, Tag.encrypted)));
  } catch (err) {
    if (err instanceof AirPlayError) throw err;
    throw new AirPlayError('garbage');
  }
  const boxId = need(said, Tag.identifier);
  const boxKey = need(said, Tag.publicKey);
  if (boxKey.length !== 32 || boxId.length > 128) throw new AirPlayError('garbage');
  trace('pair-setup M6: the box gave its key');
  return { clientId, seed: seed.toString('hex'), boxId: boxId.toString('hex'), boxKey: boxKey.toString('hex') };
}

/** A verified connection's shared secret, and how it was made. */
export interface Verified {
  shared: Buffer;
  how: 'pin' | 'transient';
}

/** Transient pairing: no code typed, no keys kept (the box must let anyone on the network play). */
export async function transientVerify(conn: AirPlayConn, limitMs: number, trace: Trace): Promise<Verified> {
  await post(conn, '/pair-pin-start', 4, null, limitMs, trace, 'pair-pin-start (no code)');
  const m2 = await post(conn, '/pair-setup', 4, [[Tag.method, Buffer.from([0])], [Tag.state, Buffer.from([1])], [FLAGS, Buffer.from([TRANSIENT])]], limitMs, trace, 'pair-setup M1 (no code)');
  let proof;
  try {
    proof = srpClient(hapGroup(), 'Pair-Setup', TRANSIENT_PIN, need(m2, Tag.salt), need(m2, Tag.publicKey));
  } catch (err) {
    if (err instanceof AirPlayError) throw err;
    throw new AirPlayError('garbage');
  }
  const m4 = await post(conn, '/pair-setup', 4, [[Tag.state, Buffer.from([3])], [Tag.publicKey, proof.A], [Tag.proof, proof.M1]], limitMs, trace, 'pair-setup M3 (no code)');
  const theirs = m4.get(Tag.proof);
  if (theirs && (theirs.length !== proof.M2.length || !crypto.timingSafeEqual(theirs, proof.M2))) throw new AirPlayError('refused');
  return { shared: proof.K, how: 'transient' };
}

/** Pair-verify with the keys kept from a pairing with a code. */
export async function pinVerify(conn: AirPlayConn, c: AirPlayCredentials, limitMs: number, trace: Trace): Promise<Verified> {
  const secret = crypto.randomBytes(32);
  const mine = agreePublic(secret);
  const m2 = await post(conn, '/pair-verify', 3, [[Tag.state, Buffer.from([1])], [Tag.publicKey, mine]], limitMs, trace, 'pair-verify M1');
  const theirs = need(m2, Tag.publicKey);
  let shared: Buffer;
  let said: Map<number, Buffer>;
  let key: Buffer;
  try {
    shared = agree(secret, theirs);
    key = derive('Pair-Verify-Encrypt-Salt', 'Pair-Verify-Encrypt-Info', shared);
    said = tlvDecode(unseal(key, namedNonce('PV-Msg02'), need(m2, Tag.encrypted)));
  } catch (err) {
    if (err instanceof AirPlayError) throw err;
    throw new AirPlayError('garbage');
  }
  const boxId = need(said, Tag.identifier);
  const signature = need(said, Tag.signature);
  if (boxId.toString('hex') !== c.boxId || !signedBy(Buffer.from(c.boxKey, 'hex'), Buffer.concat([theirs, boxId, mine]), signature)) throw new AirPlayError('not_this_box');
  const id = Buffer.from(c.clientId, 'utf8');
  const inner = tlvEncode([[Tag.identifier, id], [Tag.signature, sign(Buffer.from(c.seed, 'hex'), Buffer.concat([mine, id, theirs]))]]);
  await post(conn, '/pair-verify', 3, [[Tag.state, Buffer.from([3])], [Tag.encrypted, seal(key, namedNonce('PV-Msg03'), inner)]], limitMs, trace, 'pair-verify M3');
  return { shared, how: 'pin' };
}

/** The keys of the sealed control connection, and of the event channel (pyatv: "Control-…", "Events-…"). */
export function controlKeys(v: Verified): { out: Buffer; in: Buffer } {
  return { out: derive('Control-Salt', 'Control-Write-Encryption-Key', v.shared), in: derive('Control-Salt', 'Control-Read-Encryption-Key', v.shared) };
}
export function eventKeys(v: Verified): { out: Buffer; in: Buffer } {
  // pyatv's setup_channel takes the "read" info for what it sends on the event channel, and "write" for what it reads.
  return { out: derive('Events-Salt', 'Events-Read-Encryption-Key', v.shared), in: derive('Events-Salt', 'Events-Write-Encryption-Key', v.shared) };
}
