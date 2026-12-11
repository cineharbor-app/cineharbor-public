/**
 * The ready-made cryptography of the pairing, all of it Node's own `crypto`: key derivation (HKDF-SHA-512),
 * sealing (ChaCha20-Poly1305), signatures (Ed25519) and key agreement (X25519). Each is tested against the
 * vectors of its RFC (5869, 8439, 8032, 7748).
 */
import crypto from 'node:crypto';

/** 32 bytes derived from a secret; salt and info are the fixed texts of the pairing rules. */
export function derive(salt: string, info: string, secret: Buffer): Buffer {
  return Buffer.from(crypto.hkdfSync('sha512', secret, Buffer.from(salt, 'utf8'), Buffer.from(info, 'utf8'), 32));
}

/** The 12-byte nonce of a pairing message: four zero bytes, then its 8-letter name ("PS-Msg05"). */
export const namedNonce = (name: string): Buffer => Buffer.concat([Buffer.alloc(4), Buffer.from(name, 'latin1')]);
/** The 12-byte nonce of the n-th message of a connection: the count, small end first. */
export function countNonce(n: number): Buffer {
  const b = Buffer.alloc(12);
  b.writeBigUInt64LE(BigInt(n), 0);
  return b;
}

/** Sealed bytes with their 16-byte tag at the end. */
export function seal(key: Buffer, nonce: Buffer, plain: Buffer, extra?: Buffer): Buffer {
  const c = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  if (extra) c.setAAD(extra, { plaintextLength: plain.length });
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}
/** The bytes back, or a throw (`seal_bad`) when they were not sealed with this key, nonce and extra data. */
export function unseal(key: Buffer, nonce: Buffer, sealed: Buffer, extra?: Buffer): Buffer {
  if (sealed.length < 16) throw new Error('seal_bad');
  try {
    const d = crypto.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
    if (extra) d.setAAD(extra, { plaintextLength: sealed.length - 16 });
    d.setAuthTag(sealed.subarray(sealed.length - 16));
    return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
  } catch {
    throw new Error('seal_bad');
  }
}

// Node takes these keys only wrapped in their standard envelope; the raw 32 bytes are what the pairing sends.
const ED_PRIVATE = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED_PUBLIC = Buffer.from('302a300506032b6570032100', 'hex');
const X_PRIVATE = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X_PUBLIC = Buffer.from('302a300506032b656e032100', 'hex');
const privateKey = (head: Buffer, raw: Buffer) => crypto.createPrivateKey({ key: Buffer.concat([head, raw]), format: 'der', type: 'pkcs8' });
const publicKey = (head: Buffer, raw: Buffer) => crypto.createPublicKey({ key: Buffer.concat([head, raw]), format: 'der', type: 'spki' });
const rawPublic = (key: crypto.KeyObject) => Buffer.from(key.export({ format: 'der', type: 'spki' })).subarray(-32);

/** The public half (32 bytes) of an Ed25519 key given by its 32 secret bytes. */
export const signPublic = (seed: Buffer): Buffer => rawPublic(crypto.createPublicKey(privateKey(ED_PRIVATE, seed)));
export const sign = (seed: Buffer, message: Buffer): Buffer => crypto.sign(null, message, privateKey(ED_PRIVATE, seed));
/** Is this the signature of `message` by the holder of `key`? Anything odd (a key of the wrong length) is "no". */
export function signedBy(key: Buffer, message: Buffer, signature: Buffer): boolean {
  if (key.length !== 32 || signature.length !== 64) return false;
  try {
    return crypto.verify(null, message, publicKey(ED_PUBLIC, key), signature);
  } catch {
    return false;
  }
}

/** The public half of an X25519 key given by its 32 secret bytes. */
export const agreePublic = (secret: Buffer): Buffer => rawPublic(crypto.createPublicKey(privateKey(X_PRIVATE, secret)));
/** The secret two sides share: ours and the other side's public half. Throws on a key that cannot be one. */
export function agree(secret: Buffer, theirs: Buffer): Buffer {
  if (theirs.length !== 32) throw new Error('key_bad');
  return crypto.diffieHellman({ privateKey: privateKey(X_PRIVATE, secret), publicKey: publicKey(X_PUBLIC, theirs) });
}
