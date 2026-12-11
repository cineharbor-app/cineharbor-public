/**
 * TLV8: the small "tag, length, value" list HomeKit-style pairing is written in. One byte of tag, one byte of
 * length, the value; a value longer than 255 bytes is cut into pieces that carry the same tag one after another.
 * Pure: bytes in, bytes out, nothing else.
 */
export const Tag = {
  method: 0x00,
  identifier: 0x01,
  salt: 0x02,
  publicKey: 0x03,
  proof: 0x04,
  encrypted: 0x05,
  state: 0x06,
  error: 0x07,
  backOff: 0x08,
  signature: 0x0a,
  /** Apple's own: a small OPACK dictionary about the device (its name). */
  name: 0x11,
} as const;

/** The other side's "no", as the pairing rules number them. */
export const TlvError = { unknown: 1, authentication: 2, backOff: 3, maxPeers: 4, maxTries: 5, unavailable: 6, busy: 7 } as const;

export function tlvEncode(items: [number, Buffer][]): Buffer {
  const parts: Buffer[] = [];
  for (const [tag, value] of items) {
    // An empty value still says "this tag is here".
    if (!value.length) parts.push(Buffer.from([tag, 0]));
    for (let pos = 0; pos < value.length; pos += 255) {
      const piece = value.subarray(pos, pos + 255);
      parts.push(Buffer.from([tag, piece.length]), piece);
    }
  }
  return Buffer.concat(parts);
}

/**
 * The values by tag; pieces of one tag are joined. A list that ends in the middle of an item throws: half a
 * pairing message must never be taken for a whole one.
 */
export function tlvDecode(data: Buffer): Map<number, Buffer> {
  const out = new Map<number, Buffer[]>();
  let pos = 0;
  while (pos < data.length) {
    if (pos + 2 > data.length) throw new Error('tlv_cut');
    const tag = data[pos];
    const len = data[pos + 1];
    if (pos + 2 + len > data.length) throw new Error('tlv_cut');
    // Added to the tag's own list: a list copied for every piece made one frame of 32,700 pieces cost five seconds.
    const piece = data.subarray(pos + 2, pos + 2 + len);
    const pieces = out.get(tag);
    if (pieces) pieces.push(piece);
    else out.set(tag, [piece]);
    pos += 2 + len;
  }
  return new Map([...out].map(([tag, pieces]) => [tag, Buffer.concat(pieces)]));
}
