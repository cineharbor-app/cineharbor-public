import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

/** What Core knows about AV1 on the home's TVs (GET /api/tvs/av1): the names of those known not to play it as it is, and how many are known to. */
export type Av1Tvs = { no: string[]; yes: number };

// One lookup for all the rows of a list, kept 30 seconds. null: the lookup failed (not kept: the next ask tries again).
let cache: { at: number; got: Promise<Av1Tvs | null> } | null = null;
const load = () => {
  if (!cache || Date.now() - cache.at > 30_000) {
    const mine = {
      at: Date.now(),
      got: fetch('/api/tvs/av1')
        .then((r) => (r.ok ? (r.json() as Promise<Av1Tvs>) : null))
        .then((b) => (b && Array.isArray(b.no) ? b : null))
        .catch(() => null),
    };
    cache = mine;
    void mine.got.then((b) => {
      if (!b && cache === mine) cache = null;
    });
  }
  return cache.got;
};

// Where the name goes, while the words are looked up: a sign that is no letter (in Hebrew, Latin letters in a
// sentence get marks of their own around them, which would split it).
const MARK = '\uE000';
/** A sentence with a name in it: the name is kept apart from the words around it (a TV's name can be in another script). */
export function Named({ text, name }: { text: string; name: string }): ReactNode {
  const [before, after = ''] = text.split(MARK);
  return (
    <>
      {before}
      <bdi>{name}</bdi>
      {after}
    </>
  );
}
export const NAME_MARK = MARK;

/**
 * The quiet note under a version in AV1, in the lists of versions. A TV known not to play AV1 as it is: the note
 * names it. Every TV that is known plays it: no note. Nothing known (or Core did not answer): the general note.
 */
export default function Av1Note() {
  const { t } = useTranslation();
  // undefined: still asking (nothing is shown for that moment).
  const [tvs, setTvs] = useState<Av1Tvs | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void load().then((b) => live && setTvs(b));
    return () => {
      live = false;
    };
  }, []);
  if (tvs === undefined) return null;
  if (tvs && !tvs.no.length && tvs.yes > 0) return null;
  return (
    <div data-av1-note className="text-muted mt-1 text-xs">
      {tvs?.no.length ? <Named text={t('detail.av1NoteTv', { name: MARK })} name={tvs.no[0]} /> : t('detail.av1Note')}
    </div>
  );
}
