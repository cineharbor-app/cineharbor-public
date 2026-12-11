/**
 * One connection to an Apple TV's AirPlay port: HTTP and RTSP requests, one at a time, plain until pair-verify, then
 * sealed as HomeKit sessions are (pyatv's `HAPSession`): the bytes in frames of at most 1024, each sent as its length
 * (2 bytes, small end first), the frame sealed with ChaCha20-Poly1305 and its 16-byte tag; the length is the extra
 * data, the nonce four zero bytes and the frame's count (8 bytes, small end first), one count for each direction.
 *
 * Every wait has a limit; nothing here throws for the box's sake but an `AirPlayError` with a fixed code.
 */
import net from 'node:net';
import { seal, unseal } from '../appletv/hap.ts';

export type AirPlayFail = 'closed' | 'box_no_answer' | 'garbage' | 'refused' | 'said_no' | 'not_this_box' | 'needs_pin';
export class AirPlayError extends Error {
  constructor(
    readonly code: AirPlayFail,
    readonly status?: number,
  ) {
    super(code);
  }
}
/** The nonce of the n-th frame of one direction: four zero bytes, then the count (small end first). */
export function frameNonce(n: number): Buffer {
  const b = Buffer.alloc(12);
  b.writeBigUInt64LE(BigInt(n), 4);
  return b;
}
export interface Answer {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}
const MAX_BODY = 1 << 20;

export class AirPlayConn {
  private plain = Buffer.alloc(0);
  private raw = Buffer.alloc(0);
  private keys: { out: Buffer; in: Buffer; sent: number; read: number } | null = null;
  private waiting: { resolve: (a: Answer) => void; reject: (e: AirPlayError) => void } | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  /** Answers still owed to requests given up on softly (`soft`): the box answers in order, so the next ones it sends
   * belong to them and are dropped, never taken for a later request's. */
  private late = 0;
  private ended: AirPlayError | null = null;
  readonly closed: Promise<void>;
  /** The address the connection goes out from (this Mac's side), for the URL the box is given. */
  localAddress = '';

  private constructor(private socket: net.Socket) {
    this.localAddress = socket.localAddress ?? '';
    socket.on('data', (d) => this.take(d));
    socket.on('error', () => this.end(new AirPlayError('closed')));
    socket.on('close', () => this.end(new AirPlayError('closed')));
    this.closed = new Promise((r) => socket.once('close', () => r()));
  }

  static connect(host: string, port: number, limitMs: number): Promise<AirPlayConn> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new AirPlayError('box_no_answer'));
      }, limitMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.setNoDelay(true);
        resolve(new AirPlayConn(socket));
      });
      socket.once('error', () => {
        clearTimeout(timer);
        socket.destroy();
        reject(new AirPlayError('box_no_answer'));
      });
    });
  }

  /** From now on every byte is sealed (after pair-verify). */
  seal(out: Buffer, inKey: Buffer): void {
    this.keys = { out, in: inKey, sent: 0, read: 0 };
  }
  get isEnded(): boolean {
    return !!this.ended;
  }

  close(): void {
    this.end(new AirPlayError('closed'));
  }

  private end(err: AirPlayError): void {
    if (this.ended) return;
    this.ended = err;
    this.socket.destroy();
    const w = this.waiting;
    this.waiting = null;
    w?.reject(err);
  }

  private take(data: Buffer): void {
    if (this.ended) return;
    if (!this.keys) this.plain = Buffer.concat([this.plain, data]);
    else {
      this.raw = Buffer.concat([this.raw, data]);
      while (this.raw.length >= 2) {
        const len = this.raw.readUInt16LE(0);
        if (len > 1024) return this.end(new AirPlayError('garbage'));
        if (this.raw.length < 2 + len + 16) break;
        try {
          this.plain = Buffer.concat([this.plain, unseal(this.keys.in, frameNonce(this.keys.read++), this.raw.subarray(2, 2 + len + 16), this.raw.subarray(0, 2))]);
        } catch {
          return this.end(new AirPlayError('garbage'));
        }
        this.raw = this.raw.subarray(2 + len + 16);
      }
    }
    if (this.plain.length > MAX_BODY + 65536) return this.end(new AirPlayError('garbage'));
    this.answer();
  }

  /** A whole answer in what came: status line, headers, and its body by Content-Length. */
  private answer(): void {
    for (;;) {
      if (!this.waiting && !this.late) return;
      if (!this.one()) return;
    }
  }
  /** Takes one whole answer, if one is there: dropped when it is owed to a request given up on, else delivered. */
  private one(): boolean {
    const head = this.plain.indexOf('\r\n\r\n');
    if (head < 0) return false;
    const lines = this.plain.toString('latin1', 0, head).split('\r\n');
    const m = /^(HTTP|RTSP)\/1\.[01] (\d{3})/.exec(lines[0]);
    if (!m) return (this.end(new AirPlayError('garbage')), false);
    const headers: Record<string, string> = {};
    for (const l of lines.slice(1)) {
      const i = l.indexOf(':');
      if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
    }
    const len = Number(headers['content-length'] ?? '0');
    if (!Number.isInteger(len) || len < 0 || len > MAX_BODY) return (this.end(new AirPlayError('garbage')), false);
    if (this.plain.length < head + 4 + len) return false;
    const body = Buffer.from(this.plain.subarray(head + 4, head + 4 + len));
    this.plain = this.plain.subarray(head + 4 + len);
    if (this.late > 0) {
      this.late--;
      return true;
    }
    const w = this.waiting;
    this.waiting = null;
    w?.resolve({ status: Number(m[2]), headers, body });
    return true;
  }

  private write(bytes: Buffer): void {
    if (!this.keys) return void this.socket.write(bytes);
    const parts: Buffer[] = [];
    for (let at = 0; at < bytes.length; at += 1024) {
      const frame = bytes.subarray(at, at + 1024);
      const len = Buffer.alloc(2);
      len.writeUInt16LE(frame.length, 0);
      parts.push(len, seal(this.keys.out, frameNonce(this.keys.sent++), frame, len));
    }
    this.socket.write(Buffer.concat(parts));
  }

  /** One request and its answer (requests go one after the other); `limitMs` for the answer. */
  /**
   * `soft`: a request whose answer may be given up on without ending the connection (the mini player's Pause or jump):
   * past its limit it is answered "no answer", the next request goes on, and its late answer is dropped when it comes.
   */
  request(method: string, path: string, o: { protocol?: 'HTTP/1.1' | 'RTSP/1.0'; headers?: Record<string, string | number>; body?: Buffer; limitMs: number; soft?: boolean }): Promise<Answer> {
    const run = this.chain.then(
      () =>
        new Promise<Answer>((resolve, reject) => {
          if (this.ended) return reject(this.ended);
          const soft = !!o.soft || this.late > 0;
          const body = o.body ?? Buffer.alloc(0);
          const headers = { ...(o.headers ?? {}), 'Content-Length': body.length };
          const head = `${method} ${path} ${o.protocol ?? 'HTTP/1.1'}\r\n${Object.entries(headers)
            .map(([k, v]) => `${k}: ${v}`)
            .join('\r\n')}\r\n\r\n`;
          const timer = setTimeout(() => {
            if (this.waiting?.resolve === done) this.waiting = null;
            // A request sent behind one given up on softly waits for that one's late answer first: soft too.
            if (soft) {
              // Its answer, when it comes, is dropped (the box answers in order); the connection goes on.
              this.late++;
              reject(new AirPlayError('box_no_answer'));
              return;
            }
            // A late answer would be taken for the next request's: the connection cannot go on.
            this.end(new AirPlayError('box_no_answer'));
            reject(new AirPlayError('box_no_answer'));
          }, o.limitMs);
          const done = (a: Answer) => {
            clearTimeout(timer);
            resolve(a);
          };
          this.waiting = {
            resolve: done,
            reject: (e) => {
              clearTimeout(timer);
              reject(e);
            },
          };
          this.write(Buffer.concat([Buffer.from(head, 'latin1'), body]));
          this.answer();
        }),
    );
    this.chain = run.catch(() => {});
    return run;
  }
}
