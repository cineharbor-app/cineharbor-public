/**
 * The mini player's quiet line while Plex converts the video of what plays: which sentences it is made of (their
 * keys). Two strengths. The Mac keeps up: Plex is converting, and that is heavy work for the Mac. The Mac barely
 * keeps up (`slow`): the stronger sentences. With subtitles drawn into the picture (`burn`), each ends with what
 * would help. Only the sound is converted (`video` false, `sound` true): one sentence, that it is light work.
 * The Mac's video chip does the whole conversion (`light`) and keeps up: nothing to say, it is light work.
 * Null: nothing to say — nothing is converted, the answer does not say, or the connection to home is lost (what
 * is shown then is old).
 */
export type Converting = { video: boolean; slow: boolean; burn?: boolean; sound?: boolean; light?: boolean } | null | undefined;

export function convertingLine(c: Converting, kind: 'movie' | 'episode', lost: boolean): string[] | null {
  if (lost || !c) return null;
  if (!c.video) return c.sound ? ['mini.convertingSound'] : null;
  const episode = kind === 'episode';
  if (c.light && !c.slow) return null;
  if (c.slow) return [episode ? 'mini.convertingSlowEpisode' : 'mini.convertingSlowFilm', ...(c.burn ? ['mini.convertingSlowSubs'] : [])];
  return [episode ? 'mini.convertingEpisode' : 'mini.convertingFilm', ...(c.burn ? ['mini.convertingSubs'] : [])];
}
