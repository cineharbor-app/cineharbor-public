/**
 * Builds a small `.sup` file (Blu-ray picture subtitles) for the tests: each subtitle is a bitmap of simple block
 * glyphs, run-length coded as the format has it, with a palette (white fill, black outline, transparent) and a
 * presentation that shows it and one that clears it. Made-up text only.
 */

/** 5x7 block glyphs for the few letters the tests draw ('#' is ink). */
const GLYPHS: Record<string, string[]> = {
  H: ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  I: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '#####'],
  O: ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  ' ': ['.....', '.....', '.....', '.....', '.....', '.....', '.....'],
};

/** A word drawn in glyphs, each pixel `scale` wide, as palette indexes: 1 is the fill, 2 the outline around it, 0 empty. */
export function drawText(text: string, scale = 3): { width: number; height: number; px: Uint8Array } {
  const rows = 7;
  const cells: string[] = Array.from({ length: rows }, () => '');
  [...text].forEach((ch, i) => {
    const g = GLYPHS[ch] ?? GLYPHS[' '];
    for (let r = 0; r < rows; r++) cells[r] += (i ? '.' : '') + g[r];
  });
  const pad = 2;
  const width = (cells[0].length + 2 * pad) * scale;
  const height = (rows + 2 * pad) * scale;
  const px = new Uint8Array(width * height);
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cells[r].length; c++)
      if (cells[r][c] === '#')
        for (let dy = -scale; dy < 2 * scale; dy++)
          for (let dx = -scale; dx < 2 * scale; dx++) {
            const y = (r + pad) * scale + dy;
            const x = (c + pad) * scale + dx;
            const inside = dy >= 0 && dy < scale && dx >= 0 && dx < scale;
            if (inside) px[y * width + x] = 1;
            else if (px[y * width + x] === 0) px[y * width + x] = 2;
          }
  return { width, height, px };
}

/** The run-length coding of a bitmap of palette indexes (every form the format has: short and long runs, of 0 and of a colour). */
export function encodeRle(px: Uint8Array, width: number, height: number): Uint8Array {
  const out: number[] = [];
  for (let y = 0; y < height; y++) {
    let x = 0;
    while (x < width) {
      const c = px[y * width + x];
      let n = 1;
      while (x + n < width && px[y * width + x + n] === c && n < 16383) n++;
      if (c !== 0 && n < 3) {
        for (let k = 0; k < n; k++) out.push(c);
      } else if (c === 0) {
        if (n < 64) out.push(0, n);
        else out.push(0, 0x40 | (n >> 8), n & 0xff);
      } else if (n < 64) out.push(0, 0x80 | n, c);
      else out.push(0, 0xc0 | (n >> 8), n & 0xff, c);
      x += n;
    }
    out.push(0, 0);
  }
  return Uint8Array.from(out);
}

const segment = (pts: number, type: number, body: number[]): number[] => {
  const ticks = Math.round(pts * 90);
  return [0x50, 0x47, (ticks >>> 24) & 255, (ticks >>> 16) & 255, (ticks >>> 8) & 255, ticks & 255, 0, 0, 0, 0, type, (body.length >> 8) & 255, body.length & 255, ...body];
};
const u16 = (n: number) => [(n >> 8) & 255, n & 255];

export type SupCue = { start: number; end: number; text: string; x?: number; y?: number };

/**
 * A `.sup` file of these subtitles (times in ms). `split`: each object's data in fragments of at most this many bytes
 * (the format splits big objects over several segments). `fadeAt`: a palette-only update in the middle of each cue.
 */
export function buildSup(cues: SupCue[], o: { split?: number; fade?: boolean; odsFirst?: boolean; backToBack?: boolean } = {}): Uint8Array {
  const bytes: number[] = [];
  let comp = 0;
  for (const [n, cue] of cues.entries()) {
    const { width, height, px } = drawText(cue.text);
    const rle = Array.from(encodeRle(px, width, height));
    const x = cue.x ?? 400;
    const y = cue.y ?? 900;
    // Show: an epoch start with its window, palette and object. `backToBack`: each next one a normal case (the objects
    // kept) shown right as the one before ends, with no clear between; `odsFirst`: its object and palette written before
    // its composition (an order some authoring tools write).
    const head = [
      ...segment(cue.start, 0x16, [...u16(1920), ...u16(1080), 0x10, ...u16(comp++), o.backToBack && n > 0 ? 0x00 : 0x80, 0x00, 0, 1, ...u16(0), 0, 0x00, ...u16(x), ...u16(y)]),
      ...segment(cue.start, 0x17, [1, 0, ...u16(x), ...u16(y), ...u16(width), ...u16(height)]),
    ];
    if (!o.odsFirst) bytes.push(...head);
    bytes.push(...segment(cue.start, 0x14, [0, 0, 1, 235, 128, 128, 255, 2, 16, 128, 128, 255]));
    const total = 4 + rle.length;
    const chunk = o.split ?? rle.length;
    for (let at = 0; at < rle.length || at === 0; at += chunk) {
      const first = at === 0;
      const last = at + chunk >= rle.length;
      const flags = (first ? 0x80 : 0) | (last ? 0x40 : 0);
      const head = first ? [...u16(0), 0, flags, (total >> 16) & 255, (total >> 8) & 255, total & 255, ...u16(width), ...u16(height)] : [...u16(0), 0, flags];
      bytes.push(...segment(cue.start, 0x15, [...head, ...rle.slice(at, at + chunk)]));
      if (last) break;
    }
    if (o.odsFirst) bytes.push(...head);
    bytes.push(...segment(cue.start, 0x80, []));
    if (o.fade) {
      const mid = Math.round((cue.start + cue.end) / 2);
      bytes.push(...segment(mid, 0x16, [...u16(1920), ...u16(1080), 0x10, ...u16(comp++), 0x00, 0x80, 0, 1, ...u16(0), 0, 0x00, ...u16(x), ...u16(y)]));
      bytes.push(...segment(mid, 0x80, []));
    }
    // Clear: a presentation with no object.
    if (o.backToBack && n < cues.length - 1) continue;
    bytes.push(...segment(cue.end, 0x16, [...u16(1920), ...u16(1080), 0x10, ...u16(comp++), 0x00, 0x00, 0, 0]));
    bytes.push(...segment(cue.end, 0x17, [1, 0, ...u16(x), ...u16(y), ...u16(width), ...u16(height)]));
    bytes.push(...segment(cue.end, 0x80, []));
  }
  return Uint8Array.from(bytes);
}
