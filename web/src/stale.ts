/**
 * An answer Core gave from memory while it asks the engines again (core/src/engines/kept.ts): `stale` with when it
 * was known (`asOf`), `updateFailed` once asking again failed, and `restarted` when it was known before CineHarbor
 * restarted (kept on disk, core/src/engines/keptdisk.ts). No React, so a test can run it.
 */
export interface StaleMarks {
  stale?: boolean;
  asOf?: string;
  updateFailed?: boolean;
  restarted?: boolean;
}

/** How soon a page asks again after an answer from memory (Core has the fresh one by then, or still the old one). */
export const STALE_ASK_MS = 2_000;

/** The marks of an answer whose body is a list: from its headers. */
export function staleOfHeaders(h: { get: (k: string) => string | null }): StaleMarks {
  if (h.get('x-cineharbor-stale') !== '1') return {};
  return {
    stale: true,
    asOf: h.get('x-cineharbor-as-of') ?? undefined,
    ...(h.get('x-cineharbor-update-failed') === '1' ? { updateFailed: true } : {}),
    ...(h.get('x-cineharbor-restarted') === '1' ? { restarted: true } : {}),
  };
}

/** The keys of the lines that say a time. */
type Timed = 'stale.failed' | 'stale.restarted' | 'stale.restartedFailed';

/**
 * What the page's quiet line says: nothing, "Updating…", or "Could not update — showing what was known at HH:MM";
 * for an answer from before CineHarbor restarted, the time it was known with "before CineHarbor restarted".
 */
export function staleLine(x: unknown): { key: 'stale.updating' } | { key: Timed; at: Date | null } | null {
  const m = (x && typeof x === 'object' ? x : {}) as StaleMarks;
  if (m.stale !== true) return null;
  if (!m.updateFailed && !m.restarted) return { key: 'stale.updating' };
  const at = m.asOf ? new Date(m.asOf) : null;
  const key: Timed = m.restarted ? (m.updateFailed ? 'stale.restartedFailed' : 'stale.restarted') : 'stale.failed';
  return { key, at: at && !Number.isNaN(at.getTime()) ? at : null };
}

/** Whether the page should ask again soon: an answer from memory while Core is still asking. */
export const askAgainSoon = (x: unknown): boolean => {
  const key = staleLine(x)?.key;
  return key === 'stale.updating' || key === 'stale.restarted';
};

/**
 * An answer from before CineHarbor restarted is the shape of the answer then (core/src/engines/keptshape.ts keeps the
 * shape numbers, and drops what changed). Should one still come in a shape this page does not read, it is no answer:
 * the page keeps waiting, asks again `STALE_ASK_MS` later (Core has the fresh one within seconds), and after `tries`
 * gives null (the caller says "not answering"). A fresh answer is not checked.
 */
export async function restartedFit<T>(ask: () => Promise<T>, fits: (x: unknown) => boolean, o: { wait?: (ms: number) => Promise<void>; tries?: number } = {}): Promise<T | null> {
  const wait = o.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const tries = o.tries ?? 15;
  for (let i = 0; ; i++) {
    const x = await ask();
    let ok = true;
    if ((x as StaleMarks | null)?.restarted === true) {
      try {
        ok = fits(x);
      } catch {
        ok = false;
      }
    }
    if (ok) return x;
    if (i >= tries) return null;
    await wait(STALE_ASK_MS);
  }
}

const obj = (x: unknown): Record<string, unknown> => (x && typeof x === 'object' ? (x as Record<string, unknown>) : {});
const str = (x: unknown) => typeof x === 'string';
const every = (x: unknown, ok: (o: Record<string, unknown>) => boolean) => Array.isArray(x) && x.every((v) => ok(obj(v)));
const titled = (o: Record<string, unknown>) => str(o.title) && str(o.status) && str(o.kind);
/** A title's page: its words, its genres (drawn as a list) and its facts (an object, or none: "missing from a Core from before"). */
const title = (o: Record<string, unknown>) => titled(o) && Array.isArray(o.genres) && (o.facts == null || typeof o.facts === 'object');

/** What each kept page reads first from its answer (the fields it draws without asking whether they are there). */
export const answerFits = {
  activity: (x: unknown) => every(obj(x).items, (i) => str(i.id) && str(i.title)),
  library: (x: unknown) => every(obj(x).items, titled),
  movie: (x: unknown) => title(obj(x)) && Array.isArray(obj(x).queue),
  show: (x: unknown) => title(obj(x)) && every(obj(x).seasons, (s) => Array.isArray(s.episodes)),
  watched: (x: unknown) => every(obj(x).list, (w) => str(w.key) && str(w.title) && str(w.at)),
};

/** The time an old answer is from, as the note says it: HH:MM today, with its day when it is not today. */
export function staleTime(at: Date, now: Date, lang: string): string {
  const time: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' };
  if (at.toDateString() === now.toDateString()) return at.toLocaleTimeString(lang, time);
  return at.toLocaleString(lang, { ...time, day: 'numeric', month: 'short' });
}
