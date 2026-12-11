// A stand-in for a Google TV Streamer's remote service, on this machine, over real TLS: the pairing port shows a code
// and trusts the certificate whose secret matches it; the remote port takes only a trusted certificate (a TLS refusal
// otherwise, as a TV that does not know the remote), says it is ready, and writes down every key, text and app link.
import crypto from 'node:crypto';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { makeClientCert, rsaNumbers } from '../src/tv/googletv/cert.ts';
import { frame, FrameReader, varint } from '../src/tv/googletv/proto.ts';

const OK = Buffer.from([8, 2, 16, 200, 1]);
const m = (no: number, body: Buffer) => Buffer.concat([varint(no * 8 + 2), varint(body.length), body]);
const n = (no: number, v: number) => Buffer.concat([varint(no * 8), varint(v)]);

/** The fields of one message, top level only (number → values). */
export function top(buf: Buffer): Map<number, (number | Buffer)[]> {
  const out = new Map<number, (number | Buffer)[]>();
  let pos = 0;
  const vint = () => {
    let v = 0;
    for (let s = 0; ; s += 7) {
      const b = buf[pos++];
      v += (b & 0x7f) * 2 ** s;
      if (!(b & 0x80)) return v;
    }
  };
  while (pos < buf.length) {
    const key = vint();
    const val = key % 8 === 0 ? vint() : ((len) => buf.subarray(pos, (pos += len)))(vint());
    out.set(Math.floor(key / 8), [...(out.get(Math.floor(key / 8)) ?? []), val]);
  }
  return out;
}

let serverId: { cert: string; key: string } | null = null;
/** One server certificate for every stand-in of a test run (a key takes a moment to make). */
export const standInCert = () => (serverId ??= makeClientCert());

export class GoogleTvStandIn {
  pairPort = 0;
  remotePort = 0;
  /** The certificates paired here (PEM, as the client showed them). */
  trusted: string[] = [];
  /** The code shown now (null: none). */
  code: string | null = null;
  /** What the pairing port received, by kind; the secrets received. */
  pairSeen: string[] = [];
  secrets = 0;
  /** The client certificate shown at each pairing connection (DER, base64). */
  shown: string[] = [];
  keys: number[] = [];
  texts: string[] = [];
  apps: string[] = [];
  remoteConnections = 0;
  /** The remote port says it is ready (false: it never does, as a TV stuck). */
  ready = true;
  /** The pairing port answers (false: it takes the connection and says nothing). */
  answers = true;
  private servers: tls.Server[] = [];
  private socks = new Set<tls.TLSSocket>();

  async start(): Promise<this> {
    const id = standInCert();
    const pair = tls.createServer({ cert: id.cert, key: id.key, requestCert: true, rejectUnauthorized: false }, (s) => this.onPair(s));
    // The remote port asks for a certificate and takes only one paired here (its trust list is set by `retrust`).
    const remote = tls.createServer({ cert: id.cert, key: id.key, requestCert: true, rejectUnauthorized: true, ca: [id.cert] }, (s) => this.onRemote(s));
    this.servers.push(pair, remote);
    for (const srv of this.servers) srv.on('tlsClientError', () => {});
    await Promise.all(this.servers.map((srv) => new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))));
    this.pairPort = (pair.address() as AddressInfo).port;
    this.remotePort = (remote.address() as AddressInfo).port;
    this.remoteServer = remote;
    this.retrust();
    return this;
  }
  private remoteServer: tls.Server | null = null;
  retrust(): void {
    const id = standInCert();
    // No trusted certificate yet: a CA list of only our own server certificate, which no client shows.
    this.remoteServer?.setSecureContext({ cert: id.cert, key: id.key, ca: this.trusted.length ? this.trusted : [id.cert] });
  }
  private track(s: tls.TLSSocket): void {
    this.socks.add(s);
    s.on('close', () => this.socks.delete(s));
    s.on('error', () => {});
  }
  private onPair(s: tls.TLSSocket): void {
    this.track(s);
    const peer = s.getPeerCertificate(true);
    this.shown.push(peer?.raw ? peer.raw.toString('base64') : '');
    const reader = new FrameReader();
    s.on('data', (chunk: Buffer) => {
      for (const msg of reader.push(chunk)) {
        if (!this.answers) continue;
        const f = top(msg);
        if (f.has(10)) {
          this.pairSeen.push('request');
          s.write(frame(Buffer.concat([OK, m(11, Buffer.alloc(0))])));
        } else if (f.has(20)) {
          this.pairSeen.push('options');
          s.write(frame(Buffer.concat([OK, m(20, Buffer.concat([m(2, Buffer.concat([n(1, 3), n(2, 6)])), n(3, 1)]))])));
        } else if (f.has(30)) {
          this.pairSeen.push('configuration');
          this.code = this.makeCode(peer);
          s.write(frame(Buffer.concat([OK, m(31, Buffer.alloc(0))])));
        } else if (f.has(40)) {
          this.pairSeen.push('secret');
          this.secrets++;
          const got = top(top(msg).get(40)![0] as Buffer).get(1)?.[0] as Buffer;
          if (this.code && got.equals(this.expect!)) {
            this.trusted.push(`-----BEGIN CERTIFICATE-----\n${peer.raw.toString('base64')}\n-----END CERTIFICATE-----\n`);
            this.retrust();
            s.write(frame(Buffer.concat([OK, m(41, m(1, got))])));
          } else s.write(frame(Buffer.from([8, 2, 16, 146, 3])));
        }
      }
    });
  }
  private expect: Buffer | null = null;
  private makeCode(peer: tls.DetailedPeerCertificate): string {
    const client = rsaNumbers(new crypto.X509Certificate(peer.raw));
    const server = rsaNumbers(new crypto.X509Certificate(standInCert().cert));
    const tail = crypto.randomBytes(2);
    const h = crypto.createHash('sha256').update(client.n).update(client.e).update(server.n).update(server.e).update(tail).digest();
    this.expect = h;
    return `${h.subarray(0, 1).toString('hex')}${tail.toString('hex')}`.toUpperCase();
  }
  private onRemote(s: tls.TLSSocket): void {
    this.track(s);
    this.remoteConnections++;
    const reader = new FrameReader();
    // The TV speaks first: what it takes (639: everything but one).
    s.write(frame(m(1, n(1, 639))));
    s.on('data', (chunk: Buffer) => {
      for (const msg of reader.push(chunk)) {
        const f = top(msg);
        if (f.has(1)) s.write(frame(m(2, Buffer.alloc(0))));
        else if (f.has(2) && this.ready) {
          s.write(frame(m(40, n(1, 1))));
          s.write(frame(m(8, Buffer.concat([n(1, 7), n(2, 9)]))));
        } else if (f.has(10)) this.keys.push(top(f.get(10)![0] as Buffer).get(1)![0] as number);
        else if (f.has(21)) {
          const edit = top(top(f.get(21)![0] as Buffer).get(3)![0] as Buffer);
          this.texts.push((top(edit.get(2)![0] as Buffer).get(3)![0] as Buffer).toString('utf8'));
        } else if (f.has(90)) this.apps.push((top(f.get(90)![0] as Buffer).get(1)![0] as Buffer).toString('utf8'));
      }
    });
  }
  /** Closes every connection open now (the TV went away). */
  drop(): void {
    for (const s of this.socks) s.destroy();
  }
  async stop(): Promise<void> {
    this.drop();
    await Promise.all(this.servers.map((srv) => new Promise<void>((r) => srv.close(() => r()))));
  }
}
