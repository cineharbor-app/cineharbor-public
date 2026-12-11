/**
 * The Google TV Streamer's remote: this Mac's own certificate, and the secret the pairing code proves.
 *
 * The TV knows a remote by the certificate it shows in the TLS handshake: pairing is the TV writing that certificate
 * down as trusted. So Core makes one, once, at the first pairing: an RSA key of 2048 bits and a self-signed X.509
 * certificate (version 3, SHA-256 with RSA, ten years, "atvremote", a CA's basic constraints and the name again as a
 * DNS name: as the reference library makes its own). Made here with node:crypto: Node makes the key and signs, and
 * the few DER structures of the certificate are written below. The openssl of macOS (LibreSSL) could make it too,
 * but its flags differ from version to version, and it would need the key in a file of its own on the way: Node keeps
 * it in memory until it is written to the secrets store (Core's data folder), the only place it ever is.
 */
import crypto from 'node:crypto';

// ---- DER, the few shapes a certificate needs -------------------------------------------------------------------

function der(tagByte: number, body: Buffer): Buffer {
  const n = body.length;
  const len = n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : n < 0x10000 ? Buffer.from([0x82, n >> 8, n & 0xff]) : Buffer.from([0x83, n >> 16, (n >> 8) & 0xff, n & 0xff]);
  return Buffer.concat([Buffer.from([tagByte]), len, body]);
}
const seq = (...parts: Buffer[]) => der(0x30, Buffer.concat(parts));
const set = (...parts: Buffer[]) => der(0x31, Buffer.concat(parts));
const int = (b: Buffer) => der(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
// Written as lists of numbers, not dotted strings: the shared copy's privacy scan reads four numbers joined by dots as an address.
const oid = (p: number[]) => {
  const out = [p[0] * 40 + p[1]];
  for (const v of p.slice(2)) {
    const chunk = [v & 0x7f];
    for (let x = v >> 7; x > 0; x >>= 7) chunk.unshift((x & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return der(0x06, Buffer.from(out));
};
const utf8 = (s: string) => der(0x0c, Buffer.from(s, 'utf8'));
const time = (d: Date) => {
  const iso = d.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  // UTCTime until 2049, GeneralizedTime after (RFC 5280, the section on a certificate's validity).
  return d.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(`${iso.slice(2)}Z`)) : der(0x18, Buffer.from(`${iso}Z`));
};
const SHA256_RSA = seq(oid([1, 2, 840, 113549, 1, 1, 11]), der(0x05, Buffer.alloc(0)));

const NAME = 'atvremote';

/**
 * A new key and its self-signed certificate, both PEM. `now`: the start of its ten years; `random`: where the serial's
 * bytes come from (tests give the edge cases).
 */
export function makeClientCert(now = new Date(), random: (n: number) => Buffer = crypto.randomBytes): { cert: string; key: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent: 65537 });
  const name = seq(set(seq(oid([2, 5, 4, 3]), utf8(NAME))));
  const until = new Date(now.getTime() + 3650 * 24 * 3600_000);
  const serial = random(8);
  // Positive (top bit clear) and never a zero first byte: DER writes a number with no needless leading zero, so a first
  // byte of 0 (one certificate in 512) made a certificate OpenSSL refuses ("illegal padding"), and a pairing that fails.
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const extensions = der(
    0xa3,
    seq(
      // Basic constraints: a CA (the reference certificate says so too), not critical.
      seq(oid([2, 5, 29, 19]), der(0x04, seq(der(0x01, Buffer.from([0xff]))))),
      // Subject alternative name: the same name as a DNS name.
      seq(oid([2, 5, 29, 17]), der(0x04, seq(der(0x82, Buffer.from(NAME))))),
    ),
  );
  const tbs = seq(der(0xa0, int(Buffer.from([2]))), int(serial), SHA256_RSA, name, seq(time(now), time(until)), name, publicKey.export({ type: 'spki', format: 'der' }), extensions);
  const signature = crypto.sign('sha256', tbs, privateKey);
  const cert = seq(tbs, SHA256_RSA, der(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const pem = `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').replace(/.{64}/g, '$&\n').replace(/\n$/, '')}\n-----END CERTIFICATE-----\n`;
  return { cert: pem, key: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString() };
}

/** A number as the reference writes it (Python's `_int_to_bytes`): big-endian, no leading zero byte. */
const trim = (b: Buffer) => {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  return b.subarray(i);
};
const hexBytes = (hex: string) => {
  const h = hex.replace(/^0x/i, '');
  return trim(Buffer.from(h.length % 2 ? `0${h}` : h, 'hex'));
};
/**
 * The RSA numbers of a key: from a certificate read by Node (`X509Certificate`), or from the TV's certificate as the
 * TLS socket gives it (`getPeerCertificate()`: `modulus` in hex, `exponent` as "0x10001").
 */
export function rsaNumbers(c: crypto.X509Certificate | { modulus?: string; exponent?: string }): { n: Buffer; e: Buffer } {
  if (c instanceof crypto.X509Certificate) {
    const jwk = c.publicKey.export({ format: 'jwk' }) as { n?: string; e?: string };
    return { n: trim(Buffer.from(jwk.n ?? '', 'base64url')), e: trim(Buffer.from(jwk.e ?? '', 'base64url')) };
  }
  return { n: hexBytes(c.modulus ?? ''), e: hexBytes(c.exponent ?? '') };
}

/**
 * The secret the pairing sends: SHA-256 of this side's modulus and exponent, the TV's, and the code's last four signs
 * as two bytes. The code's first two signs are the hash's first byte: a code typed wrong is found here, before anything
 * is sent (null). Null too for a code that is not six hexadecimal signs.
 */
export function pairingSecret(client: { n: Buffer; e: Buffer }, server: { n: Buffer; e: Buffer }, code: string): Buffer | null {
  if (!/^[0-9a-f]{6}$/i.test(code)) return null;
  const h = crypto.createHash('sha256').update(client.n).update(client.e).update(server.n).update(server.e).update(Buffer.from(code.slice(2), 'hex')).digest();
  return h[0] === parseInt(code.slice(0, 2), 16) ? h : null;
}
