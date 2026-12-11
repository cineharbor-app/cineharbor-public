/**
 * The Hebrew and English subtitle files beside a video, read from the folder itself.
 *
 * Why: the subtitle engine lists only the files it can match to the video by name. Its match takes off a language tag of
 * two or three letters ("Film.he.srt", "Film.heb.srt") and nothing longer, so "Film.Hebrew.srt" (a file that came with
 * a download, or was put there by hand) is not in its list, and the Subtitles window had no "Timing" for it; while a
 * phone's offline copy does take it (the owner, 9 December 2026: a Hebrew file that came with the download ran a few
 * seconds late on the phone). The engine moves and re-times a file by its path whether it lists it or not, so Core
 * names such a file itself. Only Hebrew and English, only `.srt` in small letters (the engine moves no other kind).
 */
import fs from 'node:fs';
import path from 'node:path';
import { volumeMounted, withLimit } from '../system/disks.ts';

export interface BesideFile {
  name: string;
  lang: 'he' | 'en';
  size: number;
  /** The file of its language a phone's offline copy takes (`phonePick`). */
  phone?: true;
}

/** The folder is read within this long, one try: a step's whole request still ends before a tunnel from away cuts it. */
export const BESIDE_LIMIT_MS = 2_000;

/** Hebrew or English by a subtitle file's name ("Film.he.srt", "Film.Hebrew.srt"; "Film.heb.forced.srt" is left out). */
export function subLang(name: string): 'he' | 'en' | null {
  const m = /\.([a-z]{2,7})(\.(sdh|hi|cc))?\.srt$/i.exec(name);
  if (!m || /\.forced\./i.test(name)) return null;
  const l = m[1].toLowerCase();
  return ['he', 'heb', 'hebrew', 'iw'].includes(l) ? 'he' : ['en', 'eng', 'english'].includes(l) ? 'en' : null;
}

const nfc = (x: string) => x.normalize('NFC');

/**
 * Of a folder's names, the Hebrew and English `.srt` files of this video: "<the video's name>.<language>.srt", with
 * nothing else between (the same file names a phone's copy takes, plus the small-letters `.srt` the engine asks for).
 * The engine's own work file of a re-time ("….he.synced.srt") has no language where one is looked for, and is left out.
 * Names are compared in one form of their letters (a Mac disk may give "é" as two marks where the engines give one),
 * and each name is given back as the folder has it.
 */
export function besideNames(videoName: string, names: string[]): { name: string; lang: 'he' | 'en' }[] {
  const base = nfc(videoName).replace(/\.[^.]*$/, '');
  const out: { name: string; lang: 'he' | 'en' }[] = [];
  for (const name of [...names].sort()) {
    const n = nfc(name);
    if (!n.startsWith(`${base}.`) || !n.endsWith('.srt')) continue;
    const lang = subLang(n);
    // Only "<video>.<language>.srt" and "<video>.<language>.<sdh|hi|cc>.srt": nothing of another video whose name begins the same.
    if (!lang || !/^\.[a-z]{2,7}(\.(sdh|hi|cc))?\.srt$/i.test(n.slice(base.length))) continue;
    out.push({ name, lang });
  }
  return out;
}

/**
 * The file of each language a phone's offline copy takes from a folder's names (offline/wiring.ts reads them with this
 * very rule): of the names that begin with the video's and say Hebrew or English, the first in the order of the names.
 */
export function phonePick(videoName: string, names: string[]): { name: string; lang: 'he' | 'en' }[] {
  const base = videoName.replace(/\.[^.]*$/, '');
  const out: { name: string; lang: 'he' | 'en' }[] = [];
  for (const name of [...names].sort()) {
    if (!name.startsWith(`${base}.`)) continue;
    const lang = subLang(name);
    if (lang && !out.some((x) => x.lang === lang)) out.push({ name, lang });
  }
  return out;
}

/** One read of a folder at a time: a disk that hangs keeps one read waiting, not one for every look. */
const reading = new Map<string, Promise<BesideFile[]>>();

/**
 * Those files of a video on the Mac (`hostVideo`), each with its size, and `phone` on the one a phone's copy takes.
 * Null when it cannot be told: the disk is not there (its folder is then an empty one on the Mac's own disk), the
 * folder did not read within its limit. Read only. Never a link: only a file that is itself in the folder.
 */
export async function readBeside(
  hostVideo: string,
  limitMs = BESIDE_LIMIT_MS,
  mounted: (p: string) => boolean = volumeMounted,
  io: { readdir: (dir: string) => Promise<string[]>; lstat: (file: string) => Promise<{ isFile(): boolean; size: number }> } = fs.promises,
): Promise<BesideFile[] | null> {
  if (!mounted(hostVideo)) return null;
  const dir = path.dirname(hostVideo);
  let work = reading.get(hostVideo);
  if (!work) {
    const mine = (async () => {
      const names = await io.readdir(dir);
      const phone = phonePick(path.basename(hostVideo), names);
      const out: BesideFile[] = [];
      for (const f of besideNames(path.basename(hostVideo), names)) {
        const st = await io.lstat(path.join(dir, f.name)).catch(() => null);
        if (st?.isFile()) out.push({ ...f, size: st.size, ...(phone.some((x) => x.name === f.name) ? { phone: true as const } : {}) });
      }
      return out;
    })();
    work = mine;
    reading.set(hostVideo, mine);
    const done = () => void (reading.get(hostVideo) === mine && reading.delete(hostVideo));
    mine.then(done, done);
  }
  try {
    return await withLimit(work, limitMs, 'the library disk');
  } catch {
    return null;
  }
}
