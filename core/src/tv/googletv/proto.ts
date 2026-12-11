/**
 * The Google TV Streamer's remote, the wire: the Android TV Remote protocol v2, the one Google's own TV app speaks.
 * Two TLS ports: 6467 to pair (the "polo" messages, `OuterMessage`), 6466 for the remote (`RemoteMessage`). Each
 * message is a protobuf with its length before it as a varint. Written by hand (no dependency): only the fields used.
 *
 * Where the definitions come from: polo.proto of Android's google-tv-pairing-protocol, and remotemessage.proto as the
 * open projects that pair real TVs read it (androidtvremote2, androidtv-remote); the bytes are checked against the
 * dumps of a real exchange (core/test/googletvwire.test.ts).
 *
 *   OuterMessage  { protocol_version = 1; status = 2; pairing_request = 10 {service_name = 1; client_name = 2};
 *                   pairing_request_ack = 11; options = 20 {input_encodings = 1 {type = 1; symbol_length = 2};
 *                   preferred_role = 3}; configuration = 30 {encoding = 1; client_role = 2}; configuration_ack = 31;
 *                   secret = 40 {secret = 1}; secret_ack = 41 }
 *   RemoteMessage { remote_configure = 1 {code1 = 1; device_info = 2}; remote_set_active = 2 {active = 1};
 *                   remote_error = 3; remote_ping_request = 8 {val1 = 1}; remote_ping_response = 9 {val1 = 1};
 *                   remote_key_inject = 10 {key_code = 1; direction = 2}; remote_ime_key_inject = 20 {app_info = 1
 *                   {counter = 1; app_package = 12}; text_field_status = 2 {counter_field = 1}};
 *                   remote_ime_batch_edit = 21 {ime_counter = 1; field_counter = 2; edit_info = 3 {insert = 1;
 *                   text_field_status = 2 {start = 1; end = 2; value = 3}}}; remote_ime_show_request = 22
 *                   {remote_text_field_status = 2 {counter_field = 1}}; remote_start = 40 {started = 1};
 *                   remote_set_volume_level = 50 {volume_max = 6; volume_level = 7; volume_muted = 8};
 *                   remote_app_link_launch_request = 90 {app_link = 1} }
 */

export function varint(n: number): Buffer {
  const out: number[] = [];
  let v = Math.max(0, Math.floor(n));
  while (v > 0x7f) {
    out.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return Buffer.from(out);
}
const tag = (no: number, wire: 0 | 2) => varint(no * 8 + wire);
const num = (no: number, n: number) => Buffer.concat([tag(no, 0), varint(n)]);
const bytes = (no: number, b: Buffer) => Buffer.concat([tag(no, 2), varint(b.length), b]);
const str = (no: number, s: string) => bytes(no, Buffer.from(s, 'utf8'));
const msg = (no: number, ...parts: Buffer[]) => bytes(no, Buffer.concat(parts));

/** The message with its length before it. */
export const frame = (m: Buffer) => Buffer.concat([varint(m.length), m]);

/**
 * Splits what comes from the socket into messages: a piece may hold part of one (even half its length), or several.
 * A length over the limit stops the reading (`too_big`): a TV never sends one, and a stream that went wrong cannot be
 * found in step again.
 */
export class FrameReader {
  private buf = Buffer.alloc(0);
  constructor(private max = 65_536) {}
  push(chunk: Buffer): Buffer[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out: Buffer[] = [];
    for (;;) {
      let len = 0;
      let pos = 0;
      let done = false;
      for (let shift = 0; pos < this.buf.length && shift < 35; shift += 7) {
        const b = this.buf[pos++];
        len += (b & 0x7f) * 2 ** shift;
        if (!(b & 0x80)) {
          done = true;
          break;
        }
      }
      if (!done) {
        if (pos >= 5) throw new Error('too_big');
        return out;
      }
      if (len > this.max) throw new Error('too_big');
      if (this.buf.length < pos + len) return out;
      out.push(this.buf.subarray(pos, pos + len));
      this.buf = this.buf.subarray(pos + len);
    }
  }
}

/** A message's fields by number: numbers for varints, bytes for the rest. Null when it is cut or not protobuf. */
function fields(buf: Buffer): Map<number, (number | Buffer)[]> | null {
  const out = new Map<number, (number | Buffer)[]>();
  let pos = 0;
  const vint = (): number | null => {
    let n = 0;
    for (let shift = 0; shift < 70; shift += 7) {
      if (pos >= buf.length) return null;
      const b = buf[pos++];
      // Past 2^53 the number is not exact; such a number is a negative int32 at most, read as a large one.
      if (shift < 53) n += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) return n;
    }
    return null;
  };
  while (pos < buf.length) {
    const key = vint();
    if (key === null) return null;
    const no = Math.floor(key / 8);
    const wire = key % 8;
    let v: number | Buffer;
    if (wire === 0) {
      const n = vint();
      if (n === null) return null;
      v = n;
    } else if (wire === 2) {
      const len = vint();
      if (len === null || pos + len > buf.length) return null;
      v = buf.subarray(pos, pos + len);
      pos += len;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return null;
      v = buf.subarray(pos, (pos += 4));
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return null;
      v = buf.subarray(pos, (pos += 8));
    } else return null;
    if (no < 1) return null;
    out.set(no, [...(out.get(no) ?? []), v]);
  }
  return out;
}
const one = (f: Map<number, (number | Buffer)[]> | null, no: number) => f?.get(no)?.at(-1);
const n0 = (v: unknown) => (typeof v === 'number' ? v : 0);
const sub = (v: unknown) => (Buffer.isBuffer(v) ? fields(v) : null);

// ---- pairing (port 6467) ---------------------------------------------------------------------------------------

/** Every pairing message starts so: protocol version 2, status 200 (OK). */
const outer = (...parts: Buffer[]) => Buffer.concat([num(1, 2), num(2, 200), ...parts]);
/** Hexadecimal, six signs: the code the TV shows. */
const encoding = () => Buffer.concat([num(1, 3), num(2, 6)]);
/** Role "input": this side types the code the TV shows. */
const INPUT = 1;

export const pairingRequest = (service: string, client: string) => outer(msg(10, str(1, service), str(2, client)));
export const pairingOptions = () => outer(msg(20, msg(1, encoding()), num(3, INPUT)));
export const pairingConfiguration = () => outer(msg(30, msg(1, encoding()), num(2, INPUT)));
export const pairingSecretMessage = (secret: Buffer) => outer(msg(40, bytes(1, secret)));

export type PairingKind = 'request_ack' | 'options' | 'configuration_ack' | 'secret_ack' | 'other';
/** A pairing answer: its status (200 is OK; 400, 401, 402 are refusals) and which answer it is. Null: not readable. */
export function readPairing(buf: Buffer): { status: number; kind: PairingKind } | null {
  const f = fields(buf);
  const status = one(f, 2);
  if (!f || typeof status !== 'number') return null;
  const kind: PairingKind = f.has(11) ? 'request_ack' : f.has(20) ? 'options' : f.has(31) ? 'configuration_ack' : f.has(41) ? 'secret_ack' : 'other';
  return { status, kind };
}

// ---- the remote (port 6466) ------------------------------------------------------------------------------------

export function remoteConfigure(features: number, info: { model?: string; vendor?: string; unknown1: number; unknown2: string; packageName: string; appVersion: string }): Buffer {
  const parts = [...(info.model ? [str(1, info.model)] : []), ...(info.vendor ? [str(2, info.vendor)] : []), num(3, info.unknown1), str(4, info.unknown2), str(5, info.packageName), str(6, info.appVersion)];
  return msg(1, num(1, features), msg(2, ...parts));
}
export const remoteSetActive = (features: number) => msg(2, num(1, features));
export const remotePingResponse = (val: number) => msg(9, num(1, val));
/** Direction 3 is one short press (1 and 2: held down and let go). */
export const remoteKey = (code: number, direction = 3) => msg(10, num(1, code), num(2, direction));
export const remoteAppLink = (link: string) => msg(90, str(1, link));
/** Text for the field open on the TV, as one edit (the counters are those the TV last gave). */
export const imeBatchEdit = (e: { ime: number; field: number; insert: number; start: number; end: number; value: string }) =>
  msg(21, num(1, e.ime), num(2, e.field), msg(3, num(1, e.insert), msg(2, num(1, e.start), num(2, e.end), str(3, e.value))));

/** What one message of the TV says, as far as the remote needs it. An unknown or unreadable message says nothing. */
export interface RemoteSaid {
  configure?: { features: number };
  setActive?: true;
  error?: true;
  ping?: number;
  start?: { on: boolean };
  ime?: { counter: number; field: number; app: string };
  batch?: { ime: number; field: number };
  imeShow?: { field: number };
  volume?: { level: number; max: number; muted: boolean };
}
export function readRemote(buf: Buffer): RemoteSaid {
  const f = fields(buf);
  if (!f) return {};
  const out: RemoteSaid = {};
  if (f.has(1)) out.configure = { features: n0(one(sub(one(f, 1)), 1)) };
  if (f.has(2)) out.setActive = true;
  if (f.has(3)) out.error = true;
  if (f.has(8)) out.ping = n0(one(sub(one(f, 8)), 1));
  if (f.has(40)) out.start = { on: n0(one(sub(one(f, 40)), 1)) === 1 };
  if (f.has(20)) {
    const m = sub(one(f, 20));
    const app = sub(one(m, 1));
    const field = sub(one(m, 2));
    const pkg = one(app, 12);
    out.ime = { counter: n0(one(app, 1)), field: n0(one(field, 1)), app: Buffer.isBuffer(pkg) ? pkg.toString('utf8') : '' };
  }
  if (f.has(21)) {
    const m = sub(one(f, 21));
    out.batch = { ime: n0(one(m, 1)), field: n0(one(m, 2)) };
  }
  if (f.has(22)) out.imeShow = { field: n0(one(sub(one(sub(one(f, 22)), 2)), 1)) };
  if (f.has(50)) {
    const m = sub(one(f, 50));
    out.volume = { level: n0(one(m, 7)), max: n0(one(m, 6)), muted: n0(one(m, 8)) === 1 };
  }
  return out;
}
