import type { TFunction } from 'i18next';
import { translateQuotaUsed } from './engineText.ts';
import { pausedAgain } from './translatewindow.ts';

/** Subtitles stopped on purpose (a library copy, the engines held): said in plain words, not as a failure. */
export const pausedText = (t: TFunction, code: string) => (code === 'subtitles_paused_copy' || code === 'subtitles_paused_held' ? t(`subs.${code}`) : null);

/**
 * The sentence for a failed translation into Hebrew, and the engine's own words for "Details" when they add
 * something. Core says a code it has a sentence for (also a failure it kept from earlier), or the engine's own words
 * (routes/subtitles.ts). Used by the subtitles window and by Home's list of translations.
 */
export function translateFailText(t: TFunction, job: { message: string; codec?: string | null; words?: string | null }, kind?: string): { text: string; raw: string | null } {
  const m = job.message;
  const words = job.words || null;
  // Every English track inside the video a picture, and what the search of the sites for an English text subtitle found.
  // The button's own name, so the sentence points at what is on the screen.
  if (m === 'image_no_english' || m === 'image_sites_resting' || m === 'image_search_failed' || m === 'image_ocr_failed' || m === 'image_english_not_found')
    return { text: t(`subs.translateErrors.${m}`, { whose: t(kind === 'episode' || kind === 'tv' ? 'subs.translateErrors.whoseEpisode' : 'subs.translateErrors.whoseMovie'), search: t('subs.search') }), raw: m === 'image_search_failed' ? words : null };
  // The format's name is English inside a Hebrew sentence: isolated, or the brackets jump.
  if (m === 'source_unreadable')
    return { text: job.codec ? t('subs.translateErrors.source_unreadable', { codec: `⁦${job.codec}⁩` }) : t('subs.translateErrors.source_unreadable_plain'), raw: words };
  // A Hebrew file was written and is not whole: how many of the lines it has (Core sends "N/M").
  if (m === 'translation_partial') {
    const [he, all] = (words ?? '').split('/');
    return { text: t('subs.translateErrors.partial', { he: he || '?', all: all || '?' }), raw: null };
  }
  // A Hebrew file was written since the request, and Core could not tell that it is whole, or whose it is.
  if (m === 'translation_unchecked') return { text: t('subs.translateErrors.unchecked'), raw: words };
  const code: Record<string, string> = {
    translation_too_short: 'too_short',
    translation_cut: 'cut',
    translation_not_started: 'not_started',
    queued_too_long: 'queued_too_long',
    source_is_image: 'source_is_image',
    no_source_subtitle: 'no_source_subtitle',
    bazarr_busy: 'bazarr_busy',
    hebrew_present: 'hebrew_present',
    translation_failed: 'translation_failed',
    source_not_listed: 'source_not_listed',
    translation_refused: 'translation_refused',
  };
  if (code[m]) return { text: t(`subs.translateErrors.${code[m]}`), raw: m === 'translation_failed' || m === 'translation_refused' ? words : null };
  // A failure kept by an older Core because subtitles were stopped: nothing runs, and it needs a new tap once they are
  // back (the line of this Core waits instead, and goes on by itself).
  const again = pausedAgain(m);
  if (again) return { text: again.map((p) => t(p.key, p.values)).join(''), raw: null };
  // Any other failure of the engine: its own words (kept, or the job's text from an older Core).
  const own = m === 'failed_reason' ? (words ?? '') : m;
  // An image track inside the video (every English one tried), said by an older Core in the engine's words.
  if (/image[- ]based|bitmap|dvd_subtitle|pgs/i.test(own)) return { text: t('subs.translateErrors.source_is_image'), raw: null };
  return { text: translateQuotaUsed(own) ? t('subs.translateErrors.quota') : t('subs.translateErrors.failed_reason'), raw: own || null };
}
