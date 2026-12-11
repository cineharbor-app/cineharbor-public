/**
 * OPACK: Apple's small binary way of writing dictionaries, used by the Companion link. Only what the link needs.
 *
 * WHERE THIS COMES FROM. There is no public description by Apple. The byte values are those of the open project
 * pyatv (`pyatv/support/opack.py`, MIT licence), read on Nov 16, 2026, and the tests use the byte examples of its
 * own tests. Two things here are a choice, not a known fact:
 *   - the writer never uses "the same value as before" references (0xA0-0xC4). A reader builds its list of earlier
 *     values whether they are used or not, so this is expected to be read by anything; pyatv's writer does use them.
 *   - the reader counts a value as "earlier" only when it took more than one byte to write (pyatv's writer does
 *     this; its reader also counts an empty text). The two differ only for an empty text or empty bytes.
 *
 * Reading is bounded (depth, number of values) and throws on anything cut or unknown: the bytes come from the
 * network.
 */
export type OpackValue = null | boolean | number | bigint | string | Buffer | OpackValue[] | { [key: string]: OpackValue };

const MAX_DEPTH = 12;
const MAX_VALUES = 4000;

function le(n: number | bigint, bytes: number): Buffer {
  const b = Buffer.alloc(bytes);
  let v = BigInt(n);
  for (let i = 0; i < bytes; i++, v >>= 8n) b[i] = Number(v & 0xffn);
  return b;
}

export function opackEncode(v: OpackValue): Buffer {
  if (v === null) return Buffer.from([0x04]);
  if (v === true) return Buffer.from([0x01]);
  if (v === false) return Buffer.from([0x02]);
  if (typeof v === 'number' || typeof v === 'bigint') {
    if (typeof v === 'number' && !Number.isInteger(v)) {
      const b = Buffer.alloc(9);
      b[0] = 0x36;
      b.writeDoubleLE(v, 1);
      return b;
    }
    const n = BigInt(v);
    if (n < 0n || n > 0xffffffffffffffffn) throw new Error('opack_number');
    if (n < 0x28n) return Buffer.from([Number(n) + 8]);
    if (n <= 0xffn) return Buffer.concat([Buffer.from([0x30]), le(n, 1)]);
    if (n <= 0xffffn) return Buffer.concat([Buffer.from([0x31]), le(n, 2)]);
    if (n <= 0xffffffffn) return Buffer.concat([Buffer.from([0x32]), le(n, 4)]);
    return Buffer.concat([Buffer.from([0x33]), le(n, 8)]);
  }
  if (typeof v === 'string' || Buffer.isBuffer(v)) {
    const text = typeof v === 'string';
    const b = text ? Buffer.from(v, 'utf8') : v;
    if (b.length <= 0x20) return Buffer.concat([Buffer.from([(text ? 0x40 : 0x70) + b.length]), b]);
    if (b.length <= 0xff) return Buffer.concat([Buffer.from([text ? 0x61 : 0x91]), le(b.length, 1), b]);
    if (b.length <= 0xffff) return Buffer.concat([Buffer.from([text ? 0x62 : 0x92]), le(b.length, 2), b]);
    // Text: a length of three bytes comes next; bytes: of four.
    if (text && b.length <= 0xffffff) return Buffer.concat([Buffer.from([0x63]), le(b.length, 3), b]);
    return Buffer.concat([Buffer.from([text ? 0x64 : 0x93]), le(b.length, 4), b]);
  }
  if (Array.isArray(v)) {
    const items = v.map(opackEncode);
    return Buffer.concat([Buffer.from([0xd0 + Math.min(v.length, 0xf)]), ...items, ...(v.length >= 0xf ? [Buffer.from([0x03])] : [])]);
  }
  if (typeof v === 'object') {
    const entries = Object.entries(v);
    const items = entries.flatMap(([k, x]) => [opackEncode(k), opackEncode(x)]);
    return Buffer.concat([Buffer.from([0xe0 + Math.min(entries.length, 0xf)]), ...items, ...(entries.length >= 0xf ? [Buffer.from([0x03])] : [])]);
  }
  throw new Error('opack_type');
}

/** The one value the bytes hold. Bytes left over after it, a cut value or an unknown byte throw. */
export function opackDecode(data: Buffer): OpackValue {
  const earlier: OpackValue[] = [];
  // The same values by what they are (their kind and their bytes): a new value is looked up in one step. A list
  // searched for every new value made an answer of hundreds of apps cost hundreds of thousands of comparisons.
  const known = new Set<string>();
  const nameOf = (v: OpackValue) => (Buffer.isBuffer(v) ? `b${v.toString('latin1')}` : `${typeof v === 'string' ? 's' : 'n'}${String(v)}`);
  let values = 0;
  let pos = 0;
  const need = (n: number) => {
    if (n < 0 || pos + n > data.length) throw new Error('opack_cut');
  };
  const take = (n: number): Buffer => {
    need(n);
    pos += n;
    return data.subarray(pos - n, pos);
  };
  const uint = (bytes: number): number | bigint => {
    let v = 0n;
    const b = take(bytes);
    for (let i = bytes - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
    return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
  };
  const length = (bytes: number): number => {
    const n = uint(bytes);
    if (typeof n !== 'number' || n > data.length) throw new Error('opack_cut');
    return n;
  };
  // A key of a dictionary becomes text (a number or a yes/no as its word): only text keys are ever looked up.
  const asKey = (k: OpackValue): string => (typeof k === 'string' ? k : Buffer.isBuffer(k) ? `bytes:${k.length}` : typeof k === 'object' && k !== null ? 'odd key' : String(k));
  const read = (depth: number): OpackValue => {
    if (depth > MAX_DEPTH) throw new Error('opack_deep');
    if (++values > MAX_VALUES) throw new Error('opack_many');
    const start = pos;
    const t = take(1)[0];
    let v: OpackValue;
    if (t === 0x01 || t === 0x02) return t === 0x01;
    if (t === 0x04) return null;
    if (t === 0x05) v = Buffer.from(take(16));
    else if (t === 0x06) v = take(8).readDoubleLE(0);
    else if (t === 0x07) return -1;
    else if (t >= 0x08 && t <= 0x2f) return t - 8;
    else if (t >= 0x30 && t <= 0x33) v = uint(1 << (t - 0x30));
    else if (t === 0x35) v = take(4).readFloatLE(0);
    else if (t === 0x36) v = take(8).readDoubleLE(0);
    else if (t >= 0x40 && t <= 0x60) v = take(t - 0x40).toString('utf8');
    else if (t >= 0x61 && t <= 0x64) v = take(length(t - 0x60)).toString('utf8');
    else if (t >= 0x70 && t <= 0x90) v = Buffer.from(take(t - 0x70));
    else if (t >= 0x91 && t <= 0x94) v = Buffer.from(take(length(1 << (t - 0x91))));
    else if (t >= 0xa0 && t <= 0xc0) return ref(t - 0xa0);
    else if (t >= 0xc1 && t <= 0xc4) return ref(length(t - 0xc0));
    else if ((t & 0xf0) === 0xd0) {
      const list: OpackValue[] = [];
      const count = t & 0xf;
      for (let i = 0; count === 0xf ? !end() : i < count; i++) list.push(read(depth + 1));
      return list;
    } else if ((t & 0xf0) === 0xe0) {
      const dict: { [key: string]: OpackValue } = Object.create(null) as { [key: string]: OpackValue };
      const count = t & 0xf;
      for (let i = 0; count === 0xf ? !end() : i < count; i++) {
        const k = asKey(read(depth + 1));
        dict[k] = read(depth + 1);
      }
      return dict;
    } else throw new Error('opack_unknown');
    // Texts, bytes and large numbers can be named again later by their place in this list.
    if (pos - start > 1) {
      const name = nameOf(v);
      if (!known.has(name)) {
        known.add(name);
        earlier.push(v);
      }
    }
    return v;
  };
  /** At the mark that ends a list of any length? Then it is passed. */
  const end = (): boolean => {
    need(1);
    if (data[pos] !== 0x03) return false;
    pos++;
    return true;
  };
  const ref = (i: number): OpackValue => {
    if (i >= earlier.length) throw new Error('opack_ref');
    return earlier[i];
  };
  const v = read(0);
  if (pos !== data.length) throw new Error('opack_more');
  return v;
}
