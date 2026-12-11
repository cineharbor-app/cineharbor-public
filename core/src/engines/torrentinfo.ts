import { createHash } from 'node:crypto';

/** Index just past the bencoded value that starts at `i`. */
function skip(b: Buffer, i: number): number {
  const c = b[i];
  if (c === 0x69 /* i */) {
    const end = b.indexOf(0x65 /* e */, i);
    if (end < 0) throw new Error('bad_torrent');
    return end + 1;
  }
  if (c === 0x6c /* l */ || c === 0x64 /* d */) {
    i++;
    while (b[i] !== 0x65 /* e */) {
      if (i >= b.length) throw new Error('bad_torrent');
      const next = skip(b, i);
      // A damaged file (a wrong length) would send this back or nowhere — and loop for ever.
      if (!(next > i)) throw new Error('bad_torrent');
      i = next;
    }
    return i + 1;
  }
  const colon = b.indexOf(0x3a /* : */, i);
  // A string is "<digits>:<that many bytes>". Anything else (a minus sign, a length past the end) is a
  // damaged file: refused, never followed backwards or out of the file.
  const len = b.toString('latin1', i, colon);
  if (colon < 0 || !/^\d+$/.test(len) || colon + 1 + Number(len) > b.length) throw new Error('bad_torrent');
  return colon + 1 + Number(len);
}

/** The torrent's v1 info hash (lower-case hex), as qBittorrent shows it. */
export function infoHash(file: Buffer): string {
  if (file[0] !== 0x64) throw new Error('bad_torrent');
  let i = 1;
  while (i < file.length && file[i] !== 0x65) {
    const keyEnd = skip(file, i);
    const key = file.toString('latin1', file.indexOf(0x3a, i) + 1, keyEnd);
    const valEnd = skip(file, keyEnd);
    // Each step must move on, or a damaged file would keep this loop (and all of Core) busy for ever.
    if (!(keyEnd > i && valEnd > keyEnd)) throw new Error('bad_torrent');
    if (key === 'info') return createHash('sha1').update(file.subarray(keyEnd, valEnd)).digest('hex');
    i = valEnd;
  }
  throw new Error('bad_torrent');
}
