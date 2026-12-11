/**
 * SRP-6a, the client's side: proving the 4-digit code to an Apple TV without sending it. The one piece of the
 * pairing Node's `crypto` does not have; written by hand on BigInt.
 *
 * WHAT IS PROVEN AND WHAT IS A READING. The arithmetic (k, x, u, the shared secret) is checked in the tests against
 * the published vectors: RFC 5054 appendix B (1024 bits, SHA-1) and the HomeKit specification's vector for the
 * group used here (3072 bits, SHA-512). The two proofs M1 and M2 are in no RFC; their form here is the one of
 * the open implementations that pair with real Apple devices (pyatv through `srptools`; Apple's own open HomeKit
 * kit as remembered):
 *   M1 = H( H(N) xor H(g) | H(user) | salt | A | B | K ),  M2 = H( A | M1 | K ),  K = H(S)
 * with g as one byte, the salt as it came, and A, B and S WITHOUT leading zero bytes. Only in the last point
 * do implementations differ, and only for a value that happens to begin with a zero byte (one time in 256):
 *   - A is ours: a secret whose A begins with a zero byte is thrown away and another is made, so A reads the same
 *     either way;
 *   - B and S are not ours to choose: read without leading zeros, as `srptools` and Apple's kit do;
 *   - the salt is hashed as its bytes (Apple's kit); `srptools` would drop a leading zero byte of it.
 * So about one code in 128 may be refused although it was typed right; the owner then taps Pair again.
 */
import crypto from 'node:crypto';

export interface SrpGroup {
  N: bigint;
  g: bigint;
  /** The length of N in bytes: what k and u pad to. */
  bytes: number;
  hash: string;
}

const toBig = (b: Buffer): bigint => (b.length ? BigInt(`0x${b.toString('hex')}`) : 0n);
/** A number as bytes; `bytes` pads on the left, 0 gives the shortest form. */
export function fromBig(n: bigint, bytes = 0): Buffer {
  const hex = n.toString(16);
  const b = Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
  return b.length >= bytes ? b : Buffer.concat([Buffer.alloc(bytes - b.length), b]);
}
function power(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

/** The group HomeKit-style pairing uses: the 3072-bit prime of RFC 5054 (Node holds it as `modp15`), generator 5, SHA-512. */
export function hapGroup(): SrpGroup {
  return { N: toBig(crypto.getDiffieHellman('modp15').getPrime()), g: 5n, bytes: 384, hash: 'sha512' };
}

export interface SrpProof {
  /** Our public value, as sent. */
  A: Buffer;
  /** Our proof that we know the code. */
  M1: Buffer;
  /** The proof the other side must answer with, if it knew the code too. */
  M2: Buffer;
  /** The shared key both sides now hold. */
  K: Buffer;
}

const hasher = (group: SrpGroup) => (...parts: Buffer[]) => {
  const h = crypto.createHash(group.hash);
  for (const p of parts) h.update(p);
  return h.digest();
};

/** The arithmetic, for one secret `a`: the values the published vectors name. */
function work(group: SrpGroup, user: string, password: string, salt: Buffer, B: Buffer, a: bigint) {
  const { N, g, bytes } = group;
  const H = hasher(group);
  const bigB = toBig(B);
  const bigA = power(g, a, N);
  const k = toBig(H(fromBig(N), fromBig(g, bytes)));
  const u = toBig(H(fromBig(bigA, bytes), fromBig(bigB, bytes)));
  const x = toBig(H(salt, H(Buffer.from(`${user}:${password}`, 'utf8'))));
  // S = (B - k * g^x) ^ (a + u * x), all modulo N.
  const base = (((bigB - ((k * power(g, x, N)) % N)) % N) + N) % N;
  return { k, x, u, bigA, bigB, S: power(base, a + u * x, N) };
}

/**
 * Everything the client works out once the salt and the other side's public value B are here. `secret` is the
 * client's one-time secret (tests give the vectors' own); left out, 32 fresh random bytes.
 * Throws `srp_bad_value` when B could only come from something that is not doing SRP (B a multiple of N).
 */
export function srpClient(group: SrpGroup, user: string, password: string, salt: Buffer, B: Buffer, secret?: Buffer): SrpProof {
  const { N, g, bytes } = group;
  const H = hasher(group);
  if (B.length > bytes || toBig(B) % N === 0n) throw new Error('srp_bad_value');
  let a = secret ? toBig(secret) : 0n;
  // Our own public value never begins with a zero byte (see the top of the file); with a given secret it is as it is.
  for (let tries = 0; !secret && tries < 50; tries++) {
    a = toBig(crypto.randomBytes(32));
    if (fromBig(power(g, a, N)).length === bytes) break;
  }
  const w = work(group, user, password, salt, B, a);
  if (w.u === 0n || w.bigA % N === 0n) throw new Error('srp_bad_value');
  const K = H(fromBig(w.S));
  const hN = H(fromBig(N));
  const hg = H(fromBig(g));
  const mix = Buffer.from(hN.map((byte, i) => byte ^ hg[i]));
  const A = fromBig(w.bigA);
  const M1 = H(mix, H(Buffer.from(user, 'utf8')), salt, A, fromBig(w.bigB), K);
  const M2 = H(A, M1, K);
  return { A, M1, M2, K };
}

/** For the tests' vectors: the values in between (k, x, u, the secret S before it is hashed). */
export function srpInside(group: SrpGroup, user: string, password: string, salt: Buffer, B: Buffer, secret: Buffer) {
  const w = work(group, user, password, salt, B, toBig(secret));
  return { k: fromBig(w.k), x: fromBig(w.x), u: fromBig(w.u), A: fromBig(w.bigA), S: fromBig(w.S) };
}
