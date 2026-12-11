/**
 * The words of Home's "downloads with no source" card (components/StuckLine.tsx) that are built from Core's numbers
 * (GET /api/downloads/stuck, core/src/engines/stuck.ts `stuckView`): the button's question, the reasons a waiting
 * download gets no search, and each row of the list (`stuckRows`: what it is, how far it got, what is going on with it).
 * Plain functions with plain tests (core/test/stuckwords.test.ts). No number is counted here: the card and the question say Core's own count.
 */
import type { StuckAnswer } from './homereads.ts';

type Words = (key: string, o?: Record<string, unknown>) => string;

/** Every reason Core gives for leaving a waiting download out of the search, in the order said (a test holds them to Core's). */
export const LEFT = ['job', 'tapped', 'pack', 'kept', 'outside'] as const satisfies readonly (keyof StuckAnswer['left'])[];

/** One sentence per reason that has any, each with its own number. `job: false`: the card's own "searches under way" line says it. */
export function leftLines(left: StuckAnswer['left'], t: Words, o: { job: boolean } = { job: true }): string[] {
  return LEFT.filter((why) => (left[why] ?? 0) > 0 && (o.job || why !== 'job')).map((why) => t(`stuck.left.${why}`, { n: left[why] }));
}

/**
 * The button's question. When some of the group get no search it says both numbers ("15 of the 16") and why, per
 * reason: the card said 16 and the question 15, with nothing between them (the owner, Nov 23).
 */
export function searchQuestion(data: Pick<StuckAnswer, 'count' | 'searchable' | 'left'>, t: Words): string {
  const ask = data.searchable === data.count ? t('stuck.searchAllConfirm', { n: data.count }) : t('stuck.searchSomeConfirm', { n: data.searchable, all: data.count });
  return [ask, ...leftLines(data.left, t), t('stuck.searchStays')].join('\n');
}

/** The card's second line when some wait their turn: how many, and how many may look for a source at once. Null: none. */
export function turnsLine(data: Pick<StuckAnswer, 'turns' | 'turnMost'>, t: Words): string | null {
  return data.turns ? t('stuck.turns', { n: data.turns, most: data.turnMost ?? 30 }) : null;
}

/** "Automatic search in about N hours" (days from two days on), from Core's time for a row; null when Core names none. */
export function autoIn(ms: number | null | undefined, t: Words): string | null {
  if (ms == null) return null;
  const hours = Math.max(1, Math.round(ms / 3_600_000));
  if (hours === 1) return t('stuck.row.autoHour');
  return hours < 48 ? t('stuck.row.autoHours', { n: hours }) : t('stuck.row.autoDays', { n: Math.round(hours / 24) });
}

/** As much of Home's own card (GET /api/activity) as a row needs: its title, and the episode in its subtitle. */
type Item = { hash: string | null; title: string; subtitle: string | null };

/** One row of the card's list, all its words made: the component only lays them out. */
export type StuckRow = {
  hash: string;
  /** As Home's card names it; else the name the download program gives it (`ltr`); else a plain "a download". */
  title: string;
  ltr: boolean;
  /** "S01E02" of an episode, "3 episodes" of a season pack; null for a film. */
  episode: string | null;
  /** Home has a card for it (the title can take the owner to it). */
  listed: boolean;
  percent: number | null;
  size: number | null;
  /** "No source for 3 day(s)". */
  waited: string;
  /** What is going on with it: its search, why it gets none, or when the automatic one is due; null: nothing to say. */
  state: string | null;
  /** It gets a "Look for another version" button (Core's one rule: no reason left out, and not paused). */
  search: boolean;
};

const DAY = 86_400_000;

/**
 * The card's rows from Core's one answer and Home's own cards. Every row Core counts is here (so the summary, the rows
 * and the question say one number), with its title from the card whose download is the same torrent (`hash`). The
 * ones that get a search come first, then the longest waiting.
 */
export function stuckRows(data: StuckAnswer, items: Item[], o: { paused: boolean; now?: number }, t: Words): StuckRow[] {
  const now = o.now ?? Date.now();
  const rows = data.rows.map((r): StuckRow => {
    const mine = items.filter((i) => i.hash?.toLowerCase() === r.hash);
    const first = mine[0];
    const code = first?.subtitle?.split(' · ')[0] ?? '';
    const episode = mine.length > 1 ? t('stuck.row.episodes', { n: mine.length }) : /^S\d+E\d+/i.test(code) ? code : null;
    const days = Math.floor((now - r.since) / DAY);
    const waited = days >= 1 ? t('stuck.row.days', { n: days }) : t('stuck.row.hours', { n: Math.max(1, Math.floor((now - r.since) / 3_600_000)) });
    const search = !r.left && !o.paused;
    // A download waiting its turn (the stuck limit stopped it) says so before anything else but its search: it is not
    // trying now, and no automatic search comes while it waits.
    const state = r.job
      ? t(`stuck.job.${r.job}`)
      : r.turn
        ? t('stuck.row.turn')
        : r.left
        ? t(`stuck.row.${r.left}`)
        : o.paused
          ? t('stuck.row.paused')
          : autoIn(r.autoInMs, t);
    return {
      hash: r.hash,
      title: first?.title || r.name || t('stuck.row.unnamed'),
      ltr: !first?.title && !!r.name,
      episode,
      listed: !!first,
      percent: r.progress == null ? null : Math.floor(r.progress * 100),
      size: r.size ?? null,
      waited,
      state,
      search,
    };
  });
  const order = new Map(data.rows.map((r) => [r.hash, r]));
  return rows.sort((a, b) => Number(!!order.get(a.hash)!.left) - Number(!!order.get(b.hash)!.left) || order.get(a.hash)!.since - order.get(b.hash)!.since);
}
