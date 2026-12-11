/**
 * A Blu-ray's picture subtitles (PGS, `hdmv_pgs_subtitle`), as ffmpeg writes one track of them into a `.sup` file:
 * read here into one grey picture per subtitle, with its exact times, for the text reader (engines/subocr.ts).
 *
 * The format is a run of segments, each `PG`, a presentation time and a decoding time (90 kHz), a type and a size:
 * a palette (PDS, 0x14), an object (ODS, 0x15: a run-length coded bitmap, in fragments), a presentation (PCS, 0x16:
 * which objects show where, from its time on), a window (WDS, 0x17) and an end (0x80). A presentation with objects
 * shows a subtitle; the next presentation (with none, or with other objects) ends it. Objects and palettes live for an
 * "epoch" (a presentation marked as an epoch start begins a new one).
 *
 * Nothing here reads a file or writes one: bytes in, pictures out. A broken segment ends the reading (what was read
 * before it is kept); a subtitle whose object is missing is skipped.
 */

export interface PgsPicture {
  /** From and until when it shows, in ms from the start of the video (the presentation times, exactly). */
  start: number;
  end: number;
  width: number;
  height: number;
  /** One byte per pixel, row by row: 0 is black ink (the subtitle's text), 255 is white (its outline and the empty). */
  grey: Uint8Array;
  /** Every object it shows is marked forced (a sign, shown even with subtitles off). */
  forced: boolean;
}

export interface PgsRead {
  pictures: PgsPicture[];
  /** Presentations read, and those that showed something (before same pictures were joined). */
  presentations: number;
  /** The time of every presentation read (ms), in the file's order: the self-check compares them with ffprobe's. */
  times: number[];
  /** Where the reading stopped short (a broken segment): its byte offset; null when the whole file was read. */
  brokenAt: number | null;
}

type Palette = Map<number, { y: number; a: number }>;
type Obj = { width: number; height: number; data: Uint8Array; parts: Uint8Array[]; whole: boolean };
type Shown = { objectId: number; x: number; y: number; crop: { x: number; y: number; w: number; h: number } | null; forced: boolean };

const PDS = 0x14;
const ODS = 0x15;
const PCS = 0x16;
const END = 0x80;

/** Decodes one object's run-length coded bitmap into palette indexes. Short data leaves the rest at 0 (transparent). */
export function decodeRle(data: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height);
  let i = 0;
  let x = 0;
  let y = 0;
  const put = (n: number, c: number) => {
    for (let k = 0; k < n && x < width; k++) out[y * width + x++] = c;
  };
  while (i < data.length && y < height) {
    const b = data[i++];
    if (b !== 0) {
      put(1, b);
      continue;
    }
    if (i >= data.length) break;
    const f = data[i++];
    if (f === 0) {
      // The end of a line.
      x = 0;
      y++;
      continue;
    }
    const long = (f & 0x40) !== 0;
    let n = f & 0x3f;
    if (long) {
      if (i >= data.length) break;
      n = (n << 8) | data[i++];
    }
    let c = 0;
    if (f & 0x80) {
      if (i >= data.length) break;
      c = data[i++];
    }
    put(n, c);
  }
  return out;
}

/** The time of a segment, in ms (90 kHz ticks), rounded to the ms as subtitle files keep them. */
const ms = (ticks: number) => Math.round(ticks / 90);

/** All the subtitles of a `.sup` file, in time order, each as one picture of everything it shows. */
export function readPgs(buf: Uint8Array): PgsRead {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const palettes = new Map<number, Palette>();
  const objects = new Map<number, Obj>();
  /**
   * The presentation showing now, waiting for the next one to give it its end. Its picture is made at the end of its own
   * display set (`pic`), from the objects and palette as they stand then: made only when it is closed, an object or a
   * palette of the NEXT subtitle written before that one's composition (or sent ahead) would give this subtitle the next
   * one's text (shown early by one subtitle: 30 November 2026). A picture with nothing opaque yet (a fade-in) is made
   * again at the next display set's end, and at the close as the last chance.
   */
  let open: { start: number; shown: Shown[]; palette: number; pic: ReturnType<typeof compose> } | null = null;
  /** Objects and palettes defined in the display set being read (an epoch start keeps them: they are its own). */
  const thisSet = { objects: new Set<number>(), palettes: new Set<number>() };
  const pictures: PgsPicture[] = [];
  let presentations = 0;
  const times: number[] = [];
  let brokenAt: number | null = null;

  const close = (end: number) => {
    if (!open) return;
    const pic = open.pic ?? compose(open.shown, objects, palettes.get(open.palette) ?? new Map());
    if (pic && end > open.start) pictures.push({ start: open.start, end, ...pic, forced: open.shown.every((x) => x.forced) });
    open = null;
  };

  let at = 0;
  while (at + 13 <= buf.length) {
    if (buf[at] !== 0x50 || buf[at + 1] !== 0x47) {
      brokenAt = at;
      break;
    }
    const pts = view.getUint32(at + 2);
    const type = buf[at + 10];
    const size = view.getUint16(at + 11);
    const body = at + 13;
    if (body + size > buf.length) {
      brokenAt = at;
      break;
    }
    const seg = buf.subarray(body, body + size);
    at = body + size;
    if (type === PDS && seg.length >= 2) {
      const id = seg[0];
      const pal: Palette = palettes.get(id) ?? new Map();
      for (let k = 2; k + 5 <= seg.length; k += 5) pal.set(seg[k], { y: seg[k + 1], a: seg[k + 4] });
      palettes.set(id, pal);
      thisSet.palettes.add(id);
    } else if (type === ODS && seg.length >= 4) {
      const id = (seg[0] << 8) | seg[1];
      const first = (seg[3] & 0x80) !== 0;
      const last = (seg[3] & 0x40) !== 0;
      if (first) {
        if (seg.length < 11) continue;
        const width = (seg[7] << 8) | seg[8];
        const height = (seg[9] << 8) | seg[10];
        objects.set(id, { width, height, data: new Uint8Array(0), parts: [seg.slice(11)], whole: false });
        thisSet.objects.add(id);
      } else {
        const o = objects.get(id);
        if (o && !o.whole) o.parts.push(seg.slice(4));
      }
      const o = objects.get(id);
      if (o && last) {
        const all = new Uint8Array(o.parts.reduce((n, p) => n + p.length, 0));
        let off = 0;
        for (const p of o.parts) {
          all.set(p, off);
          off += p.length;
        }
        o.data = decodeRle(all, o.width, o.height);
        o.parts = [];
        o.whole = true;
      }
    } else if (type === PCS && seg.length >= 11) {
      presentations++;
      times.push(ms(pts));
      const state = seg[7];
      const paletteOnly = seg[8] === 0x80;
      const paletteId = seg[9];
      const count = seg[10];
      const shown: Shown[] = [];
      let k = 11;
      for (let n = 0; n < count && k + 8 <= seg.length; n++) {
        const objectId = (seg[k] << 8) | seg[k + 1];
        // The object's flags: 0x80 cropped (a rectangle of 8 bytes follows), 0x40 forced (nothing follows). Read as 0x40
        // before 0.9.345: a forced object then ate the next object's bytes as its rectangle.
        const cropped = (seg[k + 3] & 0x80) !== 0;
        const forced = (seg[k + 3] & 0x40) !== 0;
        const x = (seg[k + 4] << 8) | seg[k + 5];
        const y = (seg[k + 6] << 8) | seg[k + 7];
        k += 8;
        let crop: Shown['crop'] = null;
        if (cropped && k + 8 <= seg.length) {
          crop = { x: (seg[k] << 8) | seg[k + 1], y: (seg[k + 2] << 8) | seg[k + 3], w: (seg[k + 4] << 8) | seg[k + 5], h: (seg[k + 6] << 8) | seg[k + 7] };
          k += 8;
        }
        shown.push({ objectId, x, y, crop, forced });
      }
      // A change of the palette only (a fade): the same subtitle goes on showing.
      if (paletteOnly && open && shown.length) {
        open.palette = paletteId;
        continue;
      }
      // The picture showing until now ends here, before this presentation's objects are known.
      close(ms(pts));
      // An epoch start: what was kept before is no longer used (objects are numbered anew); what this display set has
      // defined already (written before its composition) is its own, and stays.
      if (state === 0x80) {
        for (const id of [...objects.keys()]) if (!thisSet.objects.has(id)) objects.delete(id);
        for (const id of [...palettes.keys()]) if (!thisSet.palettes.has(id)) palettes.delete(id);
      }
      if (shown.length) open = { start: ms(pts), shown, palette: paletteId, pic: null };
    } else if (type === END) {
      // The display set is whole: the picture showing is made now, from its own objects.
      if (open && !open.pic) open.pic = compose(open.shown, objects, palettes.get(open.palette) ?? new Map());
      thisSet.objects.clear();
      thisSet.palettes.clear();
    }
    // Windows say nothing the pictures need.
  }
  // Bytes left over that are not a whole segment: cut there.
  if (brokenAt == null && at < buf.length) brokenAt = at;
  // A last subtitle that nothing ended has no end: it is not kept (no time can be given to it).
  return { pictures: joinSame(pictures), presentations, times, brokenAt };
}

/**
 * One picture of what a presentation shows: its objects at their places, cut to the box around them all. Null when an
 * object it shows was never read, or nothing in it is ink.
 */
function compose(shown: Shown[], objects: Map<number, Obj>, palette: Palette): { width: number; height: number; grey: Uint8Array } | null {
  const parts: { x: number; y: number; w: number; h: number; ox: number; oy: number; o: Obj }[] = [];
  for (const s of shown) {
    const o = objects.get(s.objectId);
    if (!o || !o.whole) return null;
    const c = s.crop ?? { x: 0, y: 0, w: o.width, h: o.height };
    parts.push({ x: s.x, y: s.y, w: Math.min(c.w, o.width - c.x), h: Math.min(c.h, o.height - c.y), ox: c.x, oy: c.y, o });
  }
  if (!parts.length) return null;
  const left = Math.min(...parts.map((p) => p.x));
  const top = Math.min(...parts.map((p) => p.y));
  const width = Math.max(...parts.map((p) => p.x + p.w)) - left;
  const height = Math.max(...parts.map((p) => p.y + p.h)) - top;
  if (width <= 0 || height <= 0 || width * height > 4096 * 2160) return null;
  // The picture as luminance and opacity.
  const lum = new Uint8Array(width * height);
  const alpha = new Uint8Array(width * height);
  for (const p of parts)
    for (let y = 0; y < p.h; y++)
      for (let x = 0; x < p.w; x++) {
        const e = palette.get(p.o.data[(p.oy + y) * p.o.width + p.ox + x]);
        const at = (p.y - top + y) * width + (p.x - left + x);
        if (e && e.a > alpha[at]) {
          alpha[at] = e.a;
          lum[at] = e.y;
        }
      }
  const ink = inkOf(lum, alpha, width, height);
  if (!ink) return null;
  const grey = new Uint8Array(width * height).fill(255);
  for (let i = 0; i < grey.length; i++) if (ink[i]) grey[i] = 0;
  return { width, height, grey };
}

/**
 * Which pixels are the letters. A subtitle is a fill with an outline around it (or a fill alone), whatever their colours:
 * white on black is the usual, but dark letters on a darker outline are real too (a public Blu-ray sample: luminance 37
 * to 62), and reading "bright is ink" lost them. So the opaque pixels are split in two by luminance, and the letters are
 * the part that touches the empty least (the outline is around them). With one luminance only, all of it is the letters.
 * Null when nothing is opaque.
 */
function inkOf(lum: Uint8Array, alpha: Uint8Array, width: number, height: number): Uint8Array | null {
  const opaque = (i: number) => alpha[i] >= 128;
  let lo = 255;
  let hi = 0;
  let n = 0;
  for (let i = 0; i < lum.length; i++)
    if (opaque(i)) {
      n++;
      if (lum[i] < lo) lo = lum[i];
      if (lum[i] > hi) hi = lum[i];
    }
  if (!n) return null;
  const ink = new Uint8Array(lum.length);
  if (hi - lo < 24) {
    for (let i = 0; i < lum.length; i++) if (opaque(i)) ink[i] = 1;
    return ink;
  }
  // Two means of the opaque luminances.
  let a = lo;
  let b = hi;
  for (let round = 0; round < 8; round++) {
    let sa = 0, na = 0, sb = 0, nb = 0;
    for (let i = 0; i < lum.length; i++) {
      if (!opaque(i)) continue;
      if (Math.abs(lum[i] - a) <= Math.abs(lum[i] - b)) (sa += lum[i]), na++;
      else (sb += lum[i]), nb++;
    }
    if (na) a = sa / na;
    if (nb) b = sb / nb;
  }
  if (Math.abs(a - b) < 24) {
    for (let i = 0; i < lum.length; i++) if (opaque(i)) ink[i] = 1;
    return ink;
  }
  // How much of each part touches the empty (or the picture's edge).
  const empty = (x: number, y: number) => x < 0 || y < 0 || x >= width || y >= height || !opaque(y * width + x);
  const touch = [0, 0];
  const count = [0, 0];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!opaque(i)) continue;
      const c = Math.abs(lum[i] - a) <= Math.abs(lum[i] - b) ? 0 : 1;
      count[c]++;
      if (empty(x - 1, y) || empty(x + 1, y) || empty(x, y - 1) || empty(x, y + 1)) touch[c]++;
    }
  const letters = (count[0] ? touch[0] / count[0] : 1) <= (count[1] ? touch[1] / count[1] : 1) ? 0 : 1;
  for (let i = 0; i < lum.length; i++) if (opaque(i) && (Math.abs(lum[i] - a) <= Math.abs(lum[i] - b) ? 0 : 1) === letters) ink[i] = 1;
  return ink;
}

/** Two pictures in a row that are the same, the second beginning where the first ends: one subtitle (a re-show). */
function joinSame(list: PgsPicture[]): PgsPicture[] {
  const out: PgsPicture[] = [];
  for (const p of list) {
    const last = out[out.length - 1];
    if (last && p.start - last.end <= 50 && last.width === p.width && last.height === p.height && sameBytes(last.grey, p.grey)) last.end = p.end;
    else out.push(p);
  }
  return out;
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * A picture as a PGM file (binary greyscale, which the reader takes as it is), with a white border around it: the
 * reader finds letters that touch the edge less well.
 */
export function toPgm(p: { width: number; height: number; grey: Uint8Array }, border = 12): Buffer {
  const w = p.width + 2 * border;
  const h = p.height + 2 * border;
  const head = Buffer.from(`P5\n${w} ${h}\n255\n`, 'ascii');
  const px = Buffer.alloc(w * h, 255);
  for (let y = 0; y < p.height; y++) px.set(p.grey.subarray(y * p.width, (y + 1) * p.width), (y + border) * w + border);
  return Buffer.concat([head, px]);
}
