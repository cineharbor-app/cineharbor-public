/**
 * Google Cast, the wire (CastV2): each message is a protobuf `CastMessage` sent with a 4-byte big-endian length
 * before it, over TLS to the device's port 8009. Written by hand (no dependency): only the six fields CastV2 uses,
 * and only text payloads (JSON), the kind every namespace Core speaks uses.
 *
 *   message CastMessage {
 *     required ProtocolVersion protocol_version = 1;  // 0: CASTV2_1_0
 *     required string source_id = 2;
 *     required string destination_id = 3;
 *     required string namespace = 4;
 *     required PayloadType payload_type = 5;          // 0: STRING, 1: BINARY
 *     optional string payload_utf8 = 6;
 *     optional bytes payload_binary = 7;
 *   }
 *
 * (cast_channel.proto in Chromium's components/cast_channel; the framing in its message_framer.)
 */

export interface CastMessage {
  source: string;
  destination: string;
  namespace: string;
  /** The JSON text. */
  payload: string;
}

function varint(n: number): Buffer {
  const out: number[] = [];
  let v = n >>> 0;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}
const textField = (field: number, s: string) => {
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([varint((field << 3) | 2), varint(b.length), b]);
};
const numberField = (field: number, n: number) => Buffer.concat([varint(field << 3), varint(n)]);

export function encodeCastMessage(m: CastMessage): Buffer {
  return Buffer.concat([numberField(1, 0), textField(2, m.source), textField(3, m.destination), textField(4, m.namespace), numberField(5, 0), textField(6, m.payload)]);
}

/** A message read back; null when it is cut, not text, or misses a field CastV2 requires. Never throws. */
export function decodeCastMessage(buf: Buffer): CastMessage | null {
  let pos = 0;
  const readVarint = (): number | null => {
    let n = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      if (pos >= buf.length) return null;
      const b = buf[pos++];
      n += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) return n;
    }
    return null;
  };
  const f: Record<number, string | number> = {};
  while (pos < buf.length) {
    const tag = readVarint();
    if (tag === null) return null;
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 0) {
      const v = readVarint();
      if (v === null) return null;
      f[field] = v;
    } else if (wire === 2) {
      const len = readVarint();
      if (len === null || pos + len > buf.length) return null;
      if (field >= 2 && field <= 6) f[field] = buf.subarray(pos, pos + len).toString('utf8');
      pos += len;
    } else if (wire === 5) pos += 4;
    else if (wire === 1) pos += 8;
    else return null;
  }
  if (pos > buf.length) return null;
  if (typeof f[2] !== 'string' || typeof f[3] !== 'string' || typeof f[4] !== 'string' || (f[5] ?? 0) !== 0 || typeof f[6] !== 'string') return null;
  return { source: f[2], destination: f[3], namespace: f[4], payload: f[6] };
}

/** One message with its length in front. */
export function frame(message: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(message.length);
  return Buffer.concat([head, message]);
}

/** Collects what the socket gives into whole messages; a length over the limit is an error (the device is not believed). */
export class FrameReader {
  private parts: Buffer[] = [];
  private held = 0;
  /** The whole length of the frame being gathered, once its length is here. */
  private want: number | null = null;
  private max: number;
  constructor(max = 64 * 1024) {
    this.max = max;
  }
  push(chunk: Buffer): Buffer[] {
    this.parts.push(chunk);
    this.held += chunk.length;
    const out: Buffer[] = [];
    // The pieces are joined only when a length or a whole frame is there: a device that sends a byte at a time
    // does not make Core copy all it has so far again for every byte.
    while (this.held >= (this.want ?? 4)) {
      let buf = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
      if (this.want === null) {
        const len = buf.readUInt32BE(0);
        if (len > this.max) {
          this.parts = [];
          this.held = 0;
          throw new Error('a message too long');
        }
        this.want = 4 + len;
      }
      if (buf.length >= this.want) {
        out.push(buf.subarray(4, this.want));
        buf = buf.subarray(this.want);
        this.want = null;
      }
      this.parts = buf.length ? [buf] : [];
      this.held = buf.length;
    }
    return out;
  }
}
