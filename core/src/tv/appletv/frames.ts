/**
 * The frames of the Companion link: one byte of type, three bytes of length (big end first), then the payload.
 * (From pyatv's protocol page and `pyatv/protocols/companion/connection.py`, read Nov 16, 2026.)
 */
export const Frame = {
  noOp: 0x01,
  pairSetupStart: 0x03,
  pairSetupNext: 0x04,
  pairVerifyStart: 0x05,
  pairVerifyNext: 0x06,
  /** An OPACK message, not encrypted / encrypted (the later steps' commands). */
  plain: 0x07,
  encrypted: 0x08,
} as const;

/**
 * The largest payload taken from a box. A pairing message is under 600 bytes and a list of apps a few thousand:
 * a header that says more than this is not an Apple TV talking (or not to us), and nothing of it is kept.
 */
export const MAX_FRAME = 64 * 1024;

export function frameEncode(type: number, payload: Buffer): Buffer {
  if (payload.length > 0xffffff) throw new Error('frame_long');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(payload.length, 0);
  head[0] = type;
  return Buffer.concat([head, payload]);
}

/** A header that names more than is taken: which type it was and the length it named (two numbers, for the trace). */
export class FrameTooLarge extends Error {
  constructor(public type: number, public declared: number) {
    super('frame_too_large');
  }
}

export interface FrameIn {
  type: number;
  /** The four header bytes as they came: the extra data of an encrypted frame. */
  header: Buffer;
  payload: Buffer;
}

/**
 * Cuts the bytes of a connection into frames. Bytes are kept only until their frame is whole, and never more than
 * one frame's worth: a header that names a payload over the limit throws at once, before a byte of it is kept.
 */
export class FrameReader {
  private parts: Buffer[] = [];
  private held = 0;
  /** The whole length of the frame being gathered, once its header is here. */
  private want: number | null = null;
  constructor(private max = MAX_FRAME) {}

  push(chunk: Buffer): FrameIn[] {
    this.parts.push(chunk);
    this.held += chunk.length;
    const out: FrameIn[] = [];
    // The pieces are joined only when a header or a whole frame is there: bytes that trickle in one by one are
    // not copied again and again.
    while (this.held >= (this.want ?? 4)) {
      let buf = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
      if (this.want === null) {
        const len = buf.readUIntBE(1, 3);
        if (len > this.max) {
          this.parts = [];
          this.held = 0;
          throw new FrameTooLarge(buf[0], len);
        }
        this.want = 4 + len;
      }
      if (buf.length >= this.want) {
        out.push({ type: buf[0], header: Buffer.from(buf.subarray(0, 4)), payload: Buffer.from(buf.subarray(4, this.want)) });
        buf = buf.subarray(this.want);
        this.want = null;
      }
      this.parts = buf.length ? [buf] : [];
      this.held = buf.length;
    }
    return out;
  }
  /** How many bytes wait for the rest of their frame. */
  get waiting(): number {
    return this.held;
  }
}
