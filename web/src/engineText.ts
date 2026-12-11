/**
 * The download engines explain themselves in English, with their own words ("Custom Formats 3D have score
 * -10000 below Movie's profile minimum 0"). The owner should not need to know the engines exist: these
 * turn their messages into plain sentences (keys under `engine.`). An unknown message still gets a
 * sentence, never nothing; the raw text stays reachable under "Details".
 */

/** Words that name a quality, not a language, in "<X> is not wanted in profile". */
const QUALITY = /\d{3,4}p|CAM|TELESYNC|TELECINE|DVDSCR|SCREENER|WORKPRINT|REGIONAL|BR-DISK|DVD|SDTV|HDTV|WEB|Bluray|Remux|Raw-HD|Unknown/i;

/** Why a version was not chosen automatically: one plain label per engine reason. */
export function rejectionKey(reason: string): string {
  if (/3D/.test(reason)) return 'engine.rejected.threeD';
  if (/upscal/i.test(reason)) return 'engine.rejected.upscaled';
  if (/\b(CAM|HDCAM|TELESYNC|TELECINE)\b/i.test(reason)) return 'engine.rejected.cinema';
  if (/\b(DVDSCR|SCREENER|WORKPRINT)\b/i.test(reason)) return 'engine.rejected.early';
  if (/BR-DISK/i.test(reason)) return 'engine.rejected.disc';
  if (/larger than maximum/i.test(reason)) return 'engine.rejected.tooBig';
  if (/smaller than minimum/i.test(reason)) return 'engine.rejected.tooSmall';
  // "Not enough seeders: 2. Minimum seeders: 3": public sites need 3, so a few sharers is the common case;
  // "nobody" only when the number really is 0, or the card would say "2 sources" next to "nobody".
  if (/seeders/i.test(reason)) return /seeders:\s*0\b/i.test(reason) ? 'engine.rejected.noSeeders' : 'engine.rejected.fewSeeders';
  if (/blocklist|blacklist/i.test(reason)) return 'engine.rejected.blocked';
  if (/hardcoded/i.test(reason)) return 'engine.rejected.burnedIn';
  if (/^sample$|\bsample\b/i.test(reason)) return 'engine.rejected.sample';
  if (/not an upgrade|existing (episode )?file/i.test(reason)) return 'engine.rejected.notBetter';
  if (/language/i.test(reason)) return 'engine.rejected.language';
  const notWanted = /^(.+?) is not wanted in profile/i.exec(reason);
  if (notWanted) return QUALITY.test(notWanted[1]) ? 'engine.rejected.quality' : 'engine.rejected.language';
  if (/custom format/i.test(reason)) return 'engine.rejected.preferences';
  return 'engine.rejected.other';
}

/** What is wrong with a download, from the engine's queue message. */
export function queueProblemKey(problem: string): string {
  if (/stalled|no connections|no seeds|waiting for sources/i.test(problem)) return 'engine.problem.stalled';
  if (/already imported/i.test(problem)) return 'engine.problem.alreadyThere';
  if (/space/i.test(problem)) return 'engine.problem.noSpace';
  if (/no files found are eligible|not a video|sample/i.test(problem)) return 'engine.problem.noVideo';
  if (/unable to parse|unknown series|invalid season|matched to (series|movie) by id/i.test(problem)) return 'engine.problem.whichEpisode';
  if (/download client|qbittorrent/i.test(problem)) return 'engine.problem.client';
  return 'engine.problem.other';
}

/** A failed translation: the daily allowance used up, or anything else. */
export const translateQuotaUsed = (message: string) => /quota|RESOURCE_EXHAUSTED|\b429\b|rate.?limit/i.test(message);

/**
 * Is this version in AV1, by its name ("AV1" as a word of its own)? The home's TVs may not play AV1 as it is; Plex
 * then converts it while it plays, which a 4K film can be too heavy for (Nov 15). Only a note in the lists of
 * versions: nothing is chosen or refused by it.
 */
export const isAv1 = (title: string) => /(^|[^a-z0-9])av1([^a-z0-9]|$)/i.test(title);
