/**
 * "Stop and remove" on the page: which action a title's page shows while it plays, which question is asked, and the
 * sentence of each answer of `POST /api/library/stop-remove` (core/src/routes/library.ts; docs/STATE-MACHINES.md 2.19).
 * No React and no browser, so these rules are tested on their own (core/test/stopremovepage.test.ts).
 */

/** What plays on one TV, as far as these rules read GET /api/tvs/now. */
/** `ratingKey`: the item in Plex (a "Recently watched" card is matched by it). */
export type Playing = {
  player: string;
  name: string;
  kind: 'movie' | 'episode';
  title: string;
  episode: string | null;
  href?: string | null;
  ratingKey?: string;
  /** A title in Plex on a paired Apple TV, steered by the box's own keys: its Stop names the box (`via: 'atv'`). */
  via?: string;
  appleTv?: string;
  /** Where it is (ms) at `at`, its length, and whether it plays: for the title page's one block (WatchButton). */
  state?: 'playing' | 'paused' | 'buffering';
  time?: number;
  duration?: number;
  at?: number;
};
export type Page = { kind: 'movie' | 'tv'; id: number; season?: number; episode?: number };
type T = (key: string, o?: Record<string, unknown>) => string;

/** `/movies/5` → a film; `/tv/7?season=1&episode=2` → that episode of a show; anything else → null. */
export function pageOf(href: string | null | undefined): Page | null {
  const m = href ? /^\/(movies|tv)\/(\d+)(?:\?season=(\d+)&episode=(\d+))?$/.exec(href) : null;
  if (!m) return null;
  return { kind: m[1] === 'movies' ? 'movie' : 'tv', id: Number(m[2]), ...(m[3] ? { season: Number(m[3]), episode: Number(m[4]) } : {}) };
}

/** The first TV that plays this film, or an episode of this show. */
export function playingHere<P extends Playing>(list: P[], kind: 'movie' | 'tv', id: number): P | null {
  return list.find((x) => {
    const p = pageOf(x.href);
    return !!p && p.kind === kind && p.id === id;
  }) ?? null;
}

/** A title's page: "Stop and remove…" in place of "Remove from library" while the title plays. */
export function actionOnPage<P extends Playing>(list: P[], kind: 'movie' | 'tv', id: number): { action: 'remove' } | { action: 'stopRemove'; playing: P } {
  const playing = playingHere(list, kind, id);
  return playing ? { action: 'stopRemove', playing } : { action: 'remove' };
}

/** The quiet line at the bottom of the TV's controls: only for what is in this app's library (its page is known). */
export const lineInControls = (p: Playing) => !!pageOf(p.href);

/** One question for a film; three choices for an episode (only this episode, the whole show, cancel). */
export function askFor(p: Playing): 'film' | 'episode' | null {
  const page = pageOf(p.href);
  if (!page) return null;
  return page.kind === 'tv' && p.kind === 'episode' && page.season != null ? 'episode' : page.kind === 'movie' ? 'film' : null;
}

/** The show's page as these rules read it (GET /api/show/:id): its seasons, and its specials (season 0) apart. */
export type ShowEpisodes = {
  seasons: { number: number; episodes: { id: number; number: number; fileId?: number | null }[] }[];
  specials?: { id: number; number: number; fileId?: number | null }[];
};

/**
 * The episode at this season and number, from the show's page — a special (season 0) like any other — with how many
 * episodes its file holds (a double episode is one file for two: "only this episode" deletes the file). Null when it
 * cannot be found, or its file is not known (then how many cannot be told).
 */
export function episodeOf(show: ShowEpisodes, season: number, episode: number): { id: number; n: number } | null {
  const all = [...show.seasons.map((s) => ({ number: s.number, episodes: s.episodes })), { number: 0, episodes: show.specials ?? [] }];
  const ep = all.find((s) => s.number === season)?.episodes.find((e) => e.number === episode);
  if (!ep || !ep.fileId) return null;
  const n = all.flatMap((s) => s.episodes).filter((e) => e.fileId === ep.fileId).length;
  return { id: ep.id, n };
}

/** The second line under "Remove only this episode": one episode, or how many its file holds. */
export const onlyEpisodeHelp = (t: T, n: number) => (n > 1 ? t('stopRemove.onlyEpisodeFileHelp', { n }) : t('stopRemove.onlyEpisodeHelp'));

/**
 * The plain removal refused because the title plays (`playing`, with the TV's name and its player): the page looks
 * at what plays at once. When that player plays this title and the page can stop it (it is among the TVs the page
 * lists, with this title's page), the sentence offers "stop and remove" and `offer` is that viewing; otherwise (a
 * phone, a browser, another user's player, or what plays could not be read) the sentence says to stop it there.
 */
export function playingRefusal<P extends Playing>(t: T, body: { tv?: string; player?: string }, list: P[] | null, kind: 'movie' | 'tv', id: number): { sentence: string; offer: P | null } {
  const tv = isolate(body.tv ?? '');
  const offer =
    (list ?? []).find((x) => {
      const p = pageOf(x.href);
      return !!body.player && x.player === body.player && !!p && p.kind === kind && p.id === id;
    }) ?? null;
  return offer ? { sentence: t('stopRemove.playing', { tv }), offer } : { sentence: t('stopRemove.playingElsewhere', { tv }), offer: null };
}

/** A TV's name or a title inside a sentence of the other direction: isolated, so the punctuation stays where it is. */
export const isolate = (s: string) => `⁨${s}⁩`;

/**
 * The sentence of a failed answer. `status` null: no answer at all. `tv`: the TV the question named (Core names
 * the TV itself when it knows it). `why`: the plain removal's own sentence for a code (api.ts `removeFailText`).
 * `one`: only one episode was asked about. A 5xx with no code of Core's own is the tunnel's page (Core restarting):
 * not known whether it was removed.
 */
export function failText(t: T, answer: { status: number | null; body: { error?: string; tv?: string; stopped?: boolean; other?: string } }, tv: string, why: (code: string) => string, one = false): string {
  const { status, body } = answer;
  const code = body.error ?? '';
  const name = isolate(body.tv || tv);
  if (status === null || (status >= 500 && !code)) return t('stopRemove.noAnswer');
  // After the stop, what is true now comes first: never "nothing was stopped" or "what plays changed" once it was.
  if (body.stopped) {
    // One episode: its file stayed after its episodes stopped being followed (it changed meanwhile, or could not be read
    // again), or the engine still follows one of them; the queue not read (only playing it again removes one episode).
    if (code === 'unfollowed_kept' || (one && code === 'changed')) return t('stopRemove.unfollowedKept');
    // The engine no longer knows the title: it was removed meanwhile (from another device).
    if (code === 'not_found') return t('stopRemove.goneAfterStop');
    if (code === 'not_unfollowed') return t('stopRemove.notUnfollowed');
    if (one && code === 'queue_unavailable') return t('stopRemove.notCheckedEpisode');
    // It began playing on a TV that was never sent a stop (during the wait, or right before the files were taken):
    // never said as a TV that could not be stopped. One episode: the episode that plays there is named.
    if (code === 'began_playing') return one ? t('stopRemove.beganPlayingFile', { tv: name, other: isolate(body.other ?? '') }) : t('stopRemove.beganPlaying', { tv: name });
    // The look right before the files were taken told nothing: the stop could not be checked.
    if (code === 'stop_unknown') return t(one ? 'stopRemove.stopUnknownEpisode' : 'stopRemove.stopUnknown', { tv: name });
    // Stop and remove always deletes: the plain removal's sentence for this code speaks of moving files.
    if (code === 'delete_unconfirmed') return t(one ? 'stopRemove.deleteUnconfirmedEpisode' : 'stopRemove.deleteUnconfirmed');
    return t('stopRemove.stoppedButFailed', { why: why(code) });
  }
  if (code === 'playing') return t('stopRemove.playing', { tv: name });
  if (code === 'file_playing') return t('stopRemove.filePlaying', { tv: name, other: isolate(body.other ?? '') });
  if (code === 'not_stopped') return t('stopRemove.notStopped', { tv: name });
  if (code === 'stop_unknown') return t(one ? 'stopRemove.stopUnknownEpisode' : 'stopRemove.stopUnknown', { tv: name });
  if (code === 'changed') return t('stopRemove.changed', { tv: name });
  if (code === 'busy') return t('stopRemove.busy');
  if (code === 'playing_unknown') return t('stopRemove.unknown');
  if (code === 'no_file') return t('stopRemove.noFile');
  if (code === 'not_read') return t('stopRemove.notRead');
  return why(code);
}

/**
 * The viewing was stopped and the title turned out to be gone from the library already (removed meanwhile from another
 * device): the page behaves as after a removal.
 */
export const goneAfterStop = (body: { error?: string; stopped?: boolean }) => !!body.stopped && body.error === 'not_found';

/** The episode question's two choices that remove, in their order on the screen: each says whether it is one episode. */
export const EPISODE_CHOICES = [
  { key: 'onlyEpisode', one: true },
  { key: 'wholeShow', one: false },
] as const;

/**
 * What "stop and remove" sends: the page of what plays and the player; `one` (only this episode) adds the episode's
 * id and how many episodes the question showed for its file (Core compares it with what it reads: another number is
 * `changed`). Only this episode with no episode known sends nothing (null) — never the whole show in its place.
 */
export function requestFor(
  page: Page,
  player: string,
  one: boolean,
  episode: { id: number; n: number } | null,
): { kind: 'movie' | 'tv'; id: number; player: string; episodeId?: number; fileEpisodes?: number } | null {
  if (one && !episode) return null;
  return { kind: page.kind, id: page.id, player, ...(one && episode ? { episodeId: episode.id, fileEpisodes: episode.n } : {}) };
}
