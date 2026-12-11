/**
 * "Add to the library" (core/src/engines/manualimport.ts): what each line of the sheet holds, and what the OK sends.
 * Plain functions with plain tests (core/test/manualimport.test.ts).
 */
import type { ImportEpisode, ImportProposal } from './api.ts';

/** A line's choice: the episode ids joined ("501", "501,502"), `skip`, or '' (unclear, not chosen yet). */
export type Choice = string;

/** "S01E01", "S01E01-E02" for a line. */
export const episodeLabel = (eps: Pick<ImportEpisode, 'season' | 'number'>[]) =>
  eps.length ? `S${String(eps[0].season).padStart(2, '0')}E${eps.map((e) => String(e.number).padStart(2, '0')).join('-E')}` : '';

/** The first choices: the engine's match, or the name's; an unclear file waits for the owner; a refused one is skipped. */
export function firstPicks(p: ImportProposal): Record<string, Choice> {
  return Object.fromEntries(p.files.map((f) => [f.path, f.refused ? 'skip' : p.kind === 'movie' ? 'movie' : f.episodes.map((e) => e.id).join(',')]));
}

/**
 * What the OK sends, from the choices: every file not skipped, with its episodes. Not ready while a line is not chosen,
 * two lines name the same episode (`twice`), or nothing is left to add.
 */
export function importPlan(p: ImportProposal, picks: Record<string, Choice>): { files: { path: string; episodeIds?: number[] }[]; ready: boolean; twice: boolean } {
  const files: { path: string; episodeIds?: number[] }[] = [];
  const used = new Set<number>();
  let twice = false;
  let open = false;
  for (const f of p.files) {
    const v = picks[f.path] ?? '';
    if (f.refused || v === 'skip') continue;
    if (v === '') {
      open = true;
      continue;
    }
    if (p.kind === 'movie') {
      files.push({ path: f.path });
      continue;
    }
    const ids = v.split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
    for (const id of ids) {
      if (used.has(id)) twice = true;
      used.add(id);
    }
    files.push({ path: f.path, episodeIds: ids });
  }
  return { files, ready: !open && !twice && files.length > 0, twice };
}
