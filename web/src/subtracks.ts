/**
 * The subtitles window's "On disk" list: the files beside the video first, each with its own chip (timing, delete),
 * then the tracks inside the video. No React, so core/test/subtracks.test.ts runs it.
 */

export interface PresentSub {
  code2: string;
  path: string | null;
  forced: boolean;
  hi: boolean;
}

/** With more tracks inside the video than this, they are shown in one short wrapped row (a phone's width). */
export const COMPACT_OVER = 4;

/**
 * Files in the engine's order; tracks with Hebrew first, then English (what the owner looks for), the rest in
 * the file's order. Two tracks of one language both stay: they are two versions.
 */
export function splitPresent<T extends PresentSub>(present: readonly T[]): { files: T[]; inside: T[]; compact: boolean } {
  const rank = (s: T) => (s.code2 === 'he' ? 0 : s.code2 === 'en' ? 1 : 2);
  const files = present.filter((s) => !!s.path);
  const inside = present.map((s, i) => ({ s, i })).filter((x) => !x.s.path).sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i).map((x) => x.s);
  return { files, inside, compact: inside.length > COMPACT_OVER };
}

/** What tells two tracks of one language apart, as keys of the language files; nothing for a plain track. */
export function kindKeys(s: PresentSub): string[] {
  return [...(s.forced ? ['subs.forced'] : []), ...(s.hi ? ['subs.hi'] : [])];
}
