/**
 * The Google TV Streamer's remote, the connection: TLS with this Mac's certificate (cert.ts), the messages of
 * proto.ts in and out, the pairing's steps (port 6467) and the remote's (port 6466). Every wait has a limit, and a
 * closed or silent connection is said as such, never taken for an answer.
 */
import crypto from 'node:crypto';
import tls from 'node:tls';
import { frame, FrameReader, imeBatchEdit, pairingConfiguration, pairingOptions, pairingRequest, pairingSecretMessage, readPairing, readRemote, remoteAppLink, remoteConfigure, remoteKey, remotePingResponse, remoteSetActive, type PairingKind } from './proto.ts';
import { pairingSecret, rsaNumbers } from './cert.ts';

export const PAIR_PORT = 6467;
export const REMOTE_PORT = 6466;

/** This Mac's certificate and key (PEM), as kept in the secrets store. */
export interface Identity {
  cert: string;
  key: string;
}
/** Why a connection or a step did not go: in fixed words for the page and the report. */
export type LinkFail = 'no_answer' | 'refused' | 'closed' | 'garbage' | 'took_too_long';

export class LinkError extends Error {
  constructor(public why: LinkFail) {
    super(why);
  }
}

/**
 * A TLS refusal: the TV did not take this Mac's certificate (it does not know it: not paired, or it forgot the
 * pairing). Anything else that ends a connection before it opens is "no answer".
 */
export const isRefusal = (err: unknown) => /alert|certificate|handshake|ssl|tls/i.test(`${(err as { code?: string })?.code ?? ''} ${(err as Error)?.message ?? ''}`);

/** The options of the TLS connection: this Mac's certificate; the TV's own is self-signed, so it is read, not checked. */
export const tlsOptions = (host: string, port: number, id: Identity): tls.ConnectionOptions => ({ host, port, cert: id.cert, key: id.key, rejectUnauthorized: false, servername: '' });

/** One connection, messages in and out. A message waited for comes with a limit; a closed connection ends every wait. */
export class GtvSocket {
  private reader = new FrameReader();
  private queue: Buffer[] = [];
  private waiter: ((m: Buffer | null) => void) | null = null;
  private handler: ((m: Buffer) => void) | null = null;
  /** Set once the connection is closed: why (its error, or a plain end). */
  ended: string | null = null;
  readonly closed: Promise<void>;
  private onClose!: () => void;

  constructor(private sock: tls.TLSSocket) {
    this.closed = new Promise((r) => (this.onClose = r));
    sock.on('data', (chunk: Buffer) => {
      let msgs: Buffer[];
      try {
        msgs = this.reader.push(chunk);
      } catch {
        this.end('garbage');
        return;
      }
      for (const m of msgs) {
        if (this.handler) this.handler(m);
        else if (this.waiter) {
          const w = this.waiter;
          this.waiter = null;
          w(m);
        } else if (this.queue.length < 50) this.queue.push(m);
      }
    });
    sock.on('error', (err) => this.end(isRefusal(err) ? 'refused' : 'closed'));
    sock.on('close', () => this.end('closed'));
  }

  /** Connects within `ms`; a TV that does not answer, or refuses the certificate, throws a LinkError saying which. */
  static open(host: string, port: number, id: Identity, ms: number, connect: typeof tls.connect = tls.connect): Promise<GtvSocket> {
    return new Promise((resolve, reject) => {
      let done = false;
      const sock = connect(tlsOptions(host, port, id));
      const finish = (err: LinkError | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) {
          sock.destroy();
          reject(err);
        } else resolve(new GtvSocket(sock));
      };
      const timer = setTimeout(() => finish(new LinkError('no_answer')), ms);
      sock.once('secureConnect', () => finish(null));
      sock.once('error', (err) => finish(new LinkError(isRefusal(err) ? 'refused' : 'no_answer')));
      sock.once('close', () => finish(new LinkError('no_answer')));
    });
  }

  /** The TV's own key, as its certificate in the handshake says it. */
  peer(): { n: Buffer; e: Buffer } | null {
    const c = this.sock.getPeerCertificate?.();
    if (!c || !('modulus' in c) || !c.modulus) return null;
    return rsaNumbers({ modulus: c.modulus, exponent: c.exponent });
  }
  /** A mark of the TV's key: the same TV shows the same key (it makes it once). Never the key itself. */
  peerMark(salt: string): string | null {
    const p = this.peer();
    return p ? crypto.createHmac('sha256', salt).update(p.n).update(p.e).digest('hex').slice(0, 12) : null;
  }
  send(m: Buffer): boolean {
    if (this.ended) return false;
    return this.sock.write(frame(m)) || !this.ended;
  }
  /** The next message, within `ms`; null when the time ran out or the connection closed. */
  next(ms: number): Promise<Buffer | null> {
    if (this.queue.length) return Promise.resolve(this.queue.shift()!);
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiter === w) this.waiter = null;
        resolve(null);
      }, ms);
      const w = (m: Buffer | null) => {
        clearTimeout(timer);
        resolve(m);
      };
      this.waiter = w;
    });
  }
  /** From now on every message goes to `fn` (the remote's way: the TV speaks when it likes). */
  listen(fn: (m: Buffer) => void): void {
    this.handler = fn;
    for (const m of this.queue.splice(0)) fn(m);
  }
  close(): void {
    this.sock.destroy();
    this.end('closed');
  }
  private end(why: string): void {
    if (this.ended) return;
    this.ended = why;
    const w = this.waiter;
    this.waiter = null;
    w?.(null);
    this.onClose();
  }
}

// ---- pairing ---------------------------------------------------------------------------------------------------

async function expect(s: GtvSocket, kind: PairingKind, ms: number, trace: (l: string) => void): Promise<void> {
  const m = await s.next(ms);
  if (!m) throw new LinkError(s.ended ? (s.ended === 'refused' ? 'refused' : 'closed') : 'took_too_long');
  const r = readPairing(m);
  if (!r) throw new LinkError('garbage');
  // 400, 401, 402: the TV said no (an error, a configuration it does not take, a wrong secret).
  if (r.status !== 200) {
    trace(`the TV said no (status ${r.status})`);
    throw new LinkError('refused');
  }
  if (r.kind !== kind) {
    trace(`the TV answered with another message (${r.kind}) than expected (${kind})`);
    throw new LinkError('garbage');
  }
  trace(`the TV answered: ${kind.replace('_', ' ')}`);
}

/** Pairing, first half: the request, the options, the configuration. At its end the TV shows the code. */
export async function pairAsk(s: GtvSocket, clientName: string, stepMs: number, trace: (l: string) => void): Promise<void> {
  s.send(pairingRequest('atvremote', clientName));
  await expect(s, 'request_ack', stepMs, trace);
  s.send(pairingOptions());
  await expect(s, 'options', stepMs, trace);
  s.send(pairingConfiguration());
  await expect(s, 'configuration_ack', stepMs, trace);
}

/**
 * Pairing, second half: the secret of the code typed. `bad_code`: the code does not fit (a typo, found here, nothing
 * sent; the code on the TV still holds). `paired`: the TV took it. A refusal or silence throws.
 */
export async function pairFinish(s: GtvSocket, id: Identity, code: string, stepMs: number, trace: (l: string) => void): Promise<'paired' | 'bad_code'> {
  const server = s.peer();
  if (!server) throw new LinkError('garbage');
  const secret = pairingSecret(rsaNumbers(new crypto.X509Certificate(id.cert)), server, code.trim());
  if (!secret) {
    trace('the code typed does not fit the keys: not sent');
    return 'bad_code';
  }
  s.send(pairingSecretMessage(secret));
  await expect(s, 'secret_ack', stepMs, trace);
  return 'paired';
}

// ---- the remote ------------------------------------------------------------------------------------------------

/** What this remote asks for: ping, keys, text, power state, volume, app links (no voice). */
export const FEATURES = 1 | 2 | 4 | 32 | 64 | 512;

/**
 * The remote's connection, once the TV has said it is ready (`remote_start`). It answers the TV's configuration, its
 * "set active" and its pings by itself; everything else is sent only when asked.
 */
export class RemoteLink {
  /** Whether the TV said it is on (null: not said yet). */
  on: boolean | null = null;
  /** The text field's counters, as the TV last gave them (the typed text must name them). */
  private ime = 0;
  private field = 0;
  private imeFromInject = false;
  /** Whether the TV said a text field is open (and its app), last. */
  fieldOpen = false;
  private constructor(private s: GtvSocket) {}

  static open(s: GtvSocket, readyMs: number, trace: (l: string) => void): Promise<RemoteLink> {
    const link = new RemoteLink(s);
    return new Promise((resolve, reject) => {
      let ready = false;
      const timer = setTimeout(() => {
        if (ready) return;
        trace('the TV did not say it was ready in time');
        s.close();
        reject(new LinkError('took_too_long'));
      }, readyMs);
      let features = FEATURES;
      let heard = false;
      s.listen((m) => {
        heard = true;
        const r = readRemote(m);
        if (r.configure) {
          features = FEATURES & r.configure.features;
          trace(`the TV said what it takes (${r.configure.features}); this remote uses ${features}`);
          s.send(remoteConfigure(features, { unknown1: 1, unknown2: '1', packageName: 'atvremote', appVersion: '1.0.0' }));
        }
        if (r.setActive) s.send(remoteSetActive(features));
        if (r.ping !== undefined) s.send(remotePingResponse(r.ping));
        if (r.error) trace('the TV said a message was wrong');
        if (r.ime) {
          link.ime = r.ime.counter;
          link.field = r.ime.field;
          link.imeFromInject = !!(r.ime.counter || r.ime.field);
          link.fieldOpen = true;
        }
        if (r.imeShow) {
          link.field = r.imeShow.field;
          link.fieldOpen = true;
        }
        if (r.batch && !link.imeFromInject) {
          link.ime = r.batch.ime;
          link.field = r.batch.field;
        }
        if (r.start) {
          link.on = r.start.on;
          if (!ready) {
            ready = true;
            clearTimeout(timer);
            trace(`ready (the TV says it is ${r.start.on ? 'on' : 'off'})`);
            resolve(link);
          }
        }
      });
      void s.closed.then(() => {
        if (ready) return;
        clearTimeout(timer);
        // The TV speaks first on this port. Closed before a word: it did not take the certificate (under TLS 1.3 its
        // refusal comes after the handshake, as a plain close, not as an error).
        if (!heard) trace('the TV closed the connection before saying anything: it most likely does not know this remote');
        reject(new LinkError(s.ended === 'refused' || !heard ? 'refused' : 'closed'));
      });
    });
  }
  get open(): boolean {
    return !this.s.ended;
  }
  get closed(): Promise<void> {
    return this.s.closed;
  }
  /** One short press. False: the connection is closed (nothing was sent). */
  press(code: number): boolean {
    return this.s.send(remoteKey(code, 3));
  }
  app(link: string): boolean {
    return this.s.send(remoteAppLink(link));
  }
  /** The text, put into the field open on the TV, the cursor after it. */
  text(value: string): boolean {
    return this.s.send(imeBatchEdit({ ime: this.ime, field: this.field, insert: 1, start: value.length, end: value.length, value }));
  }
  close(): void {
    this.s.close();
  }
}
