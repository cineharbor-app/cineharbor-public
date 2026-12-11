import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Kind, type OcrStatus } from '../api.ts';
import RawDetails from './RawDetails.tsx';
import { inAndroidApp } from '../app/androidApp.ts';

/** A computer's browser: not the Android app, and a fine pointer (a mouse). Only there is a file offered to keep. */
const desktop = () => !inAndroidApp() && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: fine)').matches;
import { otherTracks, readingBlock, readingLive } from '../subocr.ts';

/**
 * Reading a film's built-in English picture subtitles as text, in the subtitles window (Core: routes/subocr.ts): the
 * offer when its English subtitles are known to be pictures, and the end of a reading (the English file to keep, and what
 * came of the translation; a failure's sentence). While a reading runs, the window's card at the top says how far
 * (ReadingCard), and nothing is said here. The status is the window's own (`useReading`), so both say the same.
 */
export default function SubtitleReading({ kind, id, title, s, running, onStarted, hebrewMissing, settingsLink }: { kind: Kind; id: number; title: string; s: OcrStatus | null; running: boolean; onStarted: () => Promise<void>; hebrewMissing: boolean; settingsLink: (label: string) => ReactNode }) {
  const { t } = useTranslation();
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async (more: { track?: number; again?: boolean } = {}) => {
    setAsking(true);
    setError(null);
    try {
      await api.startOcr(kind, id, { title, page: window.location.pathname, ...more });
      await onStarted();
    } catch (e) {
      const code = e instanceof Error ? e.message : String(e);
      // Asked again, or another track: the English file there is one the reading did not write, and goes first.
      setError(code === 'english_present' ? t(more.again || more.track != null ? 'subs.ocr.englishFirst' : 'subs.ocr.failed.english_present') : t('subs.ocr.startFailed'));
    } finally {
      setAsking(false);
    }
  };
  // While it runs the card says it all.
  if (running && readingLive(s)) return error ? <p className="text-sm text-red-400">{error}</p> : null;
  const block0 = readingBlock(s, { hebrewMissing });
  // Read but not written beside the film: on a phone, or in the app, no "keep the read file" (there is no link there).
  const block = block0 && block0.parts[0]?.key === 'subs.ocr.doneNotBeside' && !desktop() ? { ...block0, parts: [{ key: 'subs.ocr.doneNotBesideHere' }] } : block0;
  if (!block && !error) return null;
  const say = (parts: { key: string; values?: Record<string, unknown> }[]) => parts.map((p) => t(p.key, { search: t('subs.search'), ...p.values })).join('');
  const tone = { muted: 'text-muted', amber: 'text-amber-300', green: 'text-green-300', red: 'text-red-400' };
  return (
    <div className="space-y-1.5 text-xs" data-reading={s?.state ?? ''}>
      {block && (
        <p className={tone[block.tone]}>
          {say(block.parts)}
          {block.settings && <> {settingsLink(t('subs.setUp'))}</>}
        </p>
      )}
      {block?.more && <p className="text-muted">{say(block.more)}</p>}
      {/* The file is beside the film, as an English subtitle: said, with no link (a link opened a browser on the phone,
          and left the Android app). Only a file NOT written there can be kept, and only from a computer's browser. */}
      {block?.file && block.beside && <p className="text-muted">{t('subs.ocr.fileNote')}</p>}
      {block?.file && !block.beside && desktop() && (
        <p className="text-muted">
          <a className="text-accent underline" href={api.ocrFileUrl(kind, id)} download data-reading-file="">
            {t('subs.ocr.keepFile')}
          </a>
        </p>
      )}
      {block?.button && (
        <button className="border-accent text-accent rounded-lg border px-4 py-2 text-sm disabled:opacity-50" disabled={asking} onClick={() => start(block.button === 'readAgain' ? { again: true } : {})}>
          {asking ? '…' : t(block.button === 'start' ? 'subs.ocr.start' : block.button === 'readAgain' ? 'subs.ocr.readAgain' : 'subs.ocr.again')}
        </button>
      )}
      {/* The film's other English picture tracks: one of them may be the one that fits the film. */}
      {otherTracks(s).map((o) => (
        <button key={o.index} className="border-line text-muted block rounded-lg border px-3 py-1.5 text-start text-xs disabled:opacity-50" disabled={asking} onClick={() => start({ track: o.index })} data-read-track={o.index}>
          {o.parts.map((p) => t(p.key, p.values)).join(' · ')}
        </button>
      ))}
      {error && <p className="text-sm text-red-400">{error}</p>}
      {block?.raw && <RawDetails text={block.raw} />}
    </div>
  );
}
