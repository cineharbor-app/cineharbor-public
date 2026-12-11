import fs from 'node:fs';
import path from 'node:path';

export const VIDEO_EXT = new Set(['.mkv', '.mp4', '.m4v', '.avi', '.mov', '.wmv', '.ts', '.m2ts', '.mpg', '.mpeg', '.webm', '.flv', '.iso']);
export const SUBTITLE_EXT = new Set(['.srt', '.ass', '.ssa', '.sub', '.idx', '.vtt']);
/** Files that are never worth keeping next to a video. */
const JUNK_EXT = new Set(['.nfo', '.txt', '.url', '.lnk', '.exe', '.bat', '.cmd', '.scr', '.htm', '.html', '.website', '.sfv', '.md5', '.par2', '.torrent', '.db', '.ds_store']);
const JUNK_NAMES = /^(rarbg|www\.|torrent|downloaded from|read ?me|thumbs\.db|\.ds_store)/i;
const SAMPLE = /(^|[ ._\-\[(])(sample|trailer|teaser)([ ._\-\])]|$)/i;
const SKIP_DIRS = new Set(['.Trashes', '.Spotlight-V100', '.fseventsd', '.TemporaryItems', '.DocumentRevisions-V100', 'System Volume Information', '$RECYCLE.BIN', 'lost+found']);

export interface ScannedVideo {
  path: string;
  size: number;
  /** Subtitle files that belong to this video (same base name). */
  subtitles: string[];
  /** Extras / samples are reported as junk, not as videos. */
}

export interface ScanResult {
  videos: ScannedVideo[];
  junk: { path: string; size: number; reason: 'junk_file' | 'sample' }[];
  bytes: number;
}

/** The path with every link followed, or as written when that cannot be told (not there, no permission). */
export function realPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const baseOf = (p: string) => path.basename(p, path.extname(p)).toLowerCase();

/** Walks the given folders (skipping hidden/system folders and anything under `exclude`). */
export function scanFolders(roots: string[], exclude: string[] = []): ScanResult {
  const videos: ScannedVideo[] = [];
  const junk: ScanResult['junk'] = [];
  let bytes = 0;
  const under = (p: string) => exclude.some((e) => p === e || p.startsWith(`${e}/`));
  // Also by the folder's real path: a library folder reached through a link is the library all the same.
  const excluded = (p: string) => under(p) || under(realPath(p));

  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const files: { p: string; size: number }[] = [];
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name.startsWith('.') || SKIP_DIRS.has(e.name) || excluded(p)) continue;
        walk(p);
      } else if (e.isFile() && !e.name.startsWith('._')) {
        let size = 0;
        try {
          size = fs.statSync(p).size;
        } catch {
          continue;
        }
        files.push({ p, size });
      }
    }
    const subs = files.filter((f) => SUBTITLE_EXT.has(path.extname(f.p).toLowerCase()));
    for (const f of files) {
      const ext = path.extname(f.p).toLowerCase();
      const name = path.basename(f.p);
      if (VIDEO_EXT.has(ext)) {
        if (SAMPLE.test(baseOf(f.p)) && f.size < 1024 ** 3) {
          junk.push({ path: f.p, size: f.size, reason: 'sample' });
          continue;
        }
        const b = baseOf(f.p);
        videos.push({ path: f.p, size: f.size, subtitles: subs.filter((s) => baseOf(s.p).startsWith(b)).map((s) => s.p) });
        bytes += f.size;
      } else if (JUNK_EXT.has(ext) || JUNK_NAMES.test(name)) {
        junk.push({ path: f.p, size: f.size, reason: 'junk_file' });
      }
    }
  };
  for (const r of roots) walk(r);
  return { videos, junk, bytes };
}

/** Episode-looking names: S01E02, 1x02, "Season 1/…". */
export function looksLikeEpisode(p: string): boolean {
  const name = path.basename(p);
  return /\bS\d{1,2}[ ._-]?E\d{1,3}\b/i.test(name) || /\b\d{1,2}x\d{2}\b/.test(name) || /[\\/](season|s)[ ._-]?\d{1,2}[\\/]/i.test(p);
}

/**
 * Best string to identify a file: the file name, or the release folder's name when the file name
 * is generic (e.g. "movie.mkv", "ABC-123.mkv" without a year).
 */
export function identityName(p: string): string {
  const file = path.basename(p, path.extname(p));
  const parent = path.basename(path.dirname(p));
  const hasYear = /\b(19|20)\d{2}\b/.test(file);
  const hasEp = /\bS\d{1,2}E\d{1,3}\b/i.test(file);
  if (hasYear || hasEp || file.length > 25) return file;
  return /\b(19|20)\d{2}\b/.test(parent) ? parent : `${parent} ${file}`;
}

/** Rough quality rank for choosing the best of duplicates. */
export function qualityRank(q: string | null): number {
  if (!q) return 0;
  if (/2160|4k|uhd/i.test(q)) return 4;
  if (/1080/i.test(q)) return 3;
  if (/720/i.test(q)) return 2;
  return 1;
}
