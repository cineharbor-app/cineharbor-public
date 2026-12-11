/**
 * Binary property lists ("bplist00"), the body format of AirPlay's requests and answers (SETUP, /play,
 * /playback-info). Only what AirPlay uses: dictionaries, arrays, texts, whole and real numbers, yes/no, bytes,
 * nothing. Written here (no new dependency) after Apple's open CF source (CFBinaryPList.c) and pyatv's use of
 * Python's plistlib.
 *
 * Reading is for answers of a box on the home network: bounded (size, objects, depth), and anything malformed is an
 * error, never a crash or a long loop.
 */
export type Plist = null | boolean | number | bigint | string | Buffer | PlistUid | Plist[] | { [key: string]: Plist };
/** What can be written: a read value, or a real number kept a real (`PlistReal`). */
export type PlistOut = Plist | PlistReal | PlistOut[] | { [key: string]: PlistOut };
/**
 * A reference to another object of the list, by its place (`$objects` of an NSKeyedArchiver archive: the Apple TV's
 * text input, tv/appletv/textinput.ts). Kept apart from a number, as Python's `plistlib.UID`.
 */
export class PlistUid {
  constructor(public readonly n: number) {}
}

/**
 * A real number written as one even when it is whole (1.0): JavaScript has one kind of number, and Python's plistlib
 * (pyatv's) writes `1.0` as a real, never as the whole number 1. Read back, it is a plain number.
 */
export class PlistReal {
  constructor(public readonly v: number) {}
}

// --- writing --------------------------------------------------------------------------------------------------------
function intBytes(n: number): Buffer {
  if (n >= 0 && n < 0x100) return Buffer.from([0x10, n]);
  if (n >= 0 && n < 0x10000) return Buffer.from([0x11, n >> 8, n & 255]);
  if (n >= 0 && n < 0x100000000) {
    const b = Buffer.alloc(5);
    b[0] = 0x12;
    b.writeUInt32BE(n, 1);
    return b;
  }
  const b = Buffer.alloc(9);
  b[0] = 0x13;
  b.writeBigInt64BE(BigInt(n), 1);
  return b;
}
/** A marker with its count: in the low half when under 15, else 0x?F and the count as a whole number. */
const marker = (high: number, count: number) => (count < 15 ? Buffer.from([high | count]) : Buffer.concat([Buffer.from([high | 0x0f]), intBytes(count)]));

/** A value as a binary property list. */
export function plistWrite(top: PlistOut): Buffer {
  const objects: Buffer[] = [];
  const refs: number[][] = [];
  // Each object gets its index first (references point down the table), then its bytes are made.
  const add = (v: PlistOut): number => {
    const at = objects.length;
    objects.push(Buffer.alloc(0));
    refs.push([]);
    if (v === null) objects[at] = Buffer.from([0x00]);
    else if (v === false) objects[at] = Buffer.from([0x08]);
    else if (v === true) objects[at] = Buffer.from([0x09]);
    else if (v instanceof PlistUid) {
      const size = v.n < 0x100 ? 1 : v.n < 0x10000 ? 2 : 4;
      const b = Buffer.alloc(1 + size);
      b[0] = 0x80 | (size - 1);
      b.writeUIntBE(v.n, 1, size);
      objects[at] = b;
    } else if (v instanceof PlistReal) {
      const b = Buffer.alloc(9);
      b[0] = 0x23;
      b.writeDoubleBE(v.v, 1);
      objects[at] = b;
    } else if (typeof v === 'bigint') {
      const b = Buffer.alloc(9);
      b[0] = 0x13;
      b.writeBigInt64BE(v, 1);
      objects[at] = b;
    } else if (typeof v === 'number') {
      if (Number.isInteger(v)) objects[at] = intBytes(v);
      else {
        const b = Buffer.alloc(9);
        b[0] = 0x23;
        b.writeDoubleBE(v, 1);
        objects[at] = b;
      }
    } else if (typeof v === 'string') {
      // eslint-disable-next-line no-control-regex
      if (/^[\x00-\x7f]*$/.test(v)) objects[at] = Buffer.concat([marker(0x50, v.length), Buffer.from(v, 'latin1')]);
      else {
        const le = Buffer.from(v, 'utf16le');
        for (let i = 0; i < le.length; i += 2) [le[i], le[i + 1]] = [le[i + 1], le[i]];
        objects[at] = Buffer.concat([marker(0x60, le.length / 2), le]);
      }
    } else if (Buffer.isBuffer(v)) objects[at] = Buffer.concat([marker(0x40, v.length), v]);
    else if (Array.isArray(v)) {
      const kids = v.map(add);
      refs[at] = kids;
      objects[at] = marker(0xa0, kids.length);
    } else {
      const keys = Object.keys(v);
      const ks = keys.map((k) => add(k));
      const vs = keys.map((k) => add(v[k]));
      refs[at] = [...ks, ...vs];
      objects[at] = marker(0xd0, keys.length);
    }
    return at;
  };
  add(top);
  const refSize = objects.length < 256 ? 1 : 2;
  const ref = (n: number) => (refSize === 1 ? Buffer.from([n]) : Buffer.from([n >> 8, n & 255]));
  const parts: Buffer[] = [Buffer.from('bplist00', 'latin1')];
  const offsets: number[] = [];
  let pos = 8;
  objects.forEach((o, i) => {
    const whole = Buffer.concat([o, ...refs[i].map(ref)]);
    offsets.push(pos);
    parts.push(whole);
    pos += whole.length;
  });
  const offSize = pos < 256 ? 1 : pos < 65536 ? 2 : 4;
  const table = Buffer.alloc(offsets.length * offSize);
  offsets.forEach((o, i) => table.writeUIntBE(o, i * offSize, offSize));
  const trailer = Buffer.alloc(32);
  trailer[6] = offSize;
  trailer[7] = refSize;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(pos), 24);
  return Buffer.concat([...parts, table, trailer]);
}

// --- reading ----------------------------------------------------------------------------------------------------------
export class PlistError extends Error {}
const LIMITS = { bytes: 1 << 20, objects: 20000, depth: 24 };

/** A binary property list read whole; a malformed one throws `PlistError` (never anything else). */
export function plistRead(buf: Buffer): Plist {
  const bad = (why: string): never => {
    throw new PlistError(why);
  };
  if (buf.length > LIMITS.bytes) bad('too_big');
  if (buf.length < 40 || buf.toString('latin1', 0, 6) !== 'bplist') bad('not_a_plist');
  const t = buf.subarray(buf.length - 32);
  const offSize = t[6];
  const refSize = t[7];
  if (![1, 2, 4, 8].includes(offSize) || ![1, 2, 4, 8].includes(refSize)) bad('bad_sizes');
  const count = Number(t.readBigUInt64BE(8));
  const top = Number(t.readBigUInt64BE(16));
  const tableAt = Number(t.readBigUInt64BE(24));
  if (count < 1 || count > LIMITS.objects || top >= count || tableAt + count * offSize > buf.length - 32 || tableAt < 8) bad('bad_table');
  const uint = (at: number, size: number): number => {
    if (at < 0 || at + size > buf.length) bad('out_of_range');
    return size === 8 ? Number(buf.readBigUInt64BE(at)) : buf.readUIntBE(at, size);
  };
  const offsetOf = (i: number) => uint(tableAt + i * offSize, offSize);
  let made = 0;
  const read = (i: number, depth: number): Plist => {
    if (depth > LIMITS.depth || ++made > LIMITS.objects * 2 || i >= count) bad('too_deep');
    let at = offsetOf(i);
    if (at >= tableAt) bad('out_of_range');
    const m = buf[at];
    const high = m >> 4;
    const low = m & 15;
    // A count: in the low half, or (when 15) the whole number after the marker.
    const length = (): number => {
      if (low !== 15) return low;
      const im = buf[at + 1];
      if (im === undefined || im >> 4 !== 1) bad('bad_length');
      const size = 1 << (im & 15);
      const n = uint(at + 2, size);
      at += 1 + size;
      return n;
    };
    switch (high) {
      case 0:
        return m === 0x08 ? false : m === 0x09 ? true : null;
      case 1: {
        const size = 1 << low;
        if (size === 8) {
          if (at + 9 > buf.length) bad('out_of_range');
          const v = buf.readBigInt64BE(at + 1);
          return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
        }
        return uint(at + 1, size);
      }
      case 2:
        if (low === 2) return at + 5 <= buf.length ? buf.readFloatBE(at + 1) : bad('out_of_range');
        if (low === 3) return at + 9 <= buf.length ? buf.readDoubleBE(at + 1) : bad('out_of_range');
        return bad('bad_real');
      case 3:
        return at + 9 <= buf.length ? buf.readDoubleBE(at + 1) : bad('out_of_range');
      case 4: {
        const n = length();
        if (at + 1 + n > buf.length) bad('out_of_range');
        return Buffer.from(buf.subarray(at + 1, at + 1 + n));
      }
      case 5: {
        const n = length();
        if (at + 1 + n > buf.length) bad('out_of_range');
        return buf.toString('latin1', at + 1, at + 1 + n);
      }
      case 6: {
        const n = length();
        if (at + 1 + n * 2 > buf.length) bad('out_of_range');
        const be = Buffer.from(buf.subarray(at + 1, at + 1 + n * 2));
        for (let k = 0; k < be.length; k += 2) [be[k], be[k + 1]] = [be[k + 1], be[k]];
        return be.toString('utf16le');
      }
      case 8:
        return low < 4 ? new PlistUid(uint(at + 1, low + 1)) : bad('bad_uid');
      case 10: {
        const n = length();
        const out: Plist[] = [];
        for (let k = 0; k < n; k++) out.push(read(uint(at + 1 + k * refSize, refSize), depth + 1));
        return out;
      }
      case 13: {
        const n = length();
        const out: { [key: string]: Plist } = {};
        for (let k = 0; k < n; k++) {
          const key = read(uint(at + 1 + k * refSize, refSize), depth + 1);
          if (typeof key !== 'string') bad('bad_key');
          out[key as string] = read(uint(at + 1 + (n + k) * refSize, refSize), depth + 1);
        }
        return out;
      }
      default:
        return bad('unknown_kind');
    }
  };
  return read(top, 0);
}
