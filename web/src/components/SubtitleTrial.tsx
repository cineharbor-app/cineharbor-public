import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Kind, type SubtitleTrialView } from '../api.ts';
import { codeOf } from '../subtiming.ts';
import { pausedText } from '../translateText.ts';

/** The sentence for a removal that was refused or failed (Core's code; none: no answer from home). */
const failKey = (code: string | null) => {
  if (code == null) return 'subs.trial.noAnswer';
  if (code === 'trial_disk_away') return 'subs.trial.errors.remove_disk_away';
  const known = ['trial_remove_refused', 'trial_remove_failed', 'engines_unavailable'];
  return known.includes(code) ? `subs.trial.errors.${code}` : 'subs.trial.errors.other';
};

/**
 * What is left of the punctuation trial, in a film's subtitles window (Core: routes/rtltrial.ts). The trial is over:
 * its answer is the marks CineHarbor now puts in every Hebrew subtitle file (Settings → Subtitles), and it is no
 * longer offered. Trial files still beside a film (this one or another) are shown here with one tap that removes
 * them; with none, the window shows nothing of it.
 */
export default function SubtitleTrial({ kind, id }: { kind: Kind; id: number }) {
  const { t } = useTranslation();
  /** Core's record of the one trial there can be; undefined until it was read. */
  const [trial, setTrial] = useState<SubtitleTrialView | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** What Remove ended as: the files removed, or none found where they should be (then nothing was deleted). */
  const [removed, setRemoved] = useState<'removed' | 'notFound' | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    api
      .subtitleTrial()
      .then((r) => alive.current && setTrial(r.trial))
      // Not read (subtitles stopped, no answer): nothing is offered; the window says itself why it cannot read.
      .catch(() => {});
    return () => {
      alive.current = false;
    };
  }, [kind, id]);

  const remove = async () => {
    setBusy(true);
    setError(null);
    setRemoved(null);
    try {
      const r = await api.removeSubtitleTrial();
      if (!alive.current) return;
      setTrial(null);
      setRemoved(r.found === false ? 'notFound' : 'removed');
    } catch (e) {
      if (!alive.current) return;
      const code = codeOf(e);
      setError(pausedText(t, code ?? '') ?? t(failKey(code)));
      // What Core holds now (the trial still there, or gone after all): shown as it is.
      await api.subtitleTrial().then((r) => alive.current && setTrial(r.trial), () => {});
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  if (trial === undefined) return null;
  const here = !!trial && kind === 'movie' && trial.id === id;
  if (!trial && !removed && !error) return null;
  const removeButton = (
    <button className="border-line rounded-lg border px-3 py-1.5 text-xs disabled:opacity-50" disabled={busy} onClick={() => void remove()} data-trial-remove>
      {busy ? t('subs.trial.removing') : t('subs.trial.remove')}
    </button>
  );
  return (
    <div className="border-line space-y-2 border-t pt-3 text-xs" data-trial={trial ? (here ? trial.state : 'elsewhere') : 'none'}>
      {trial && here && trial.state === 'written' && (
        <>
          <p>{t('subs.trial.written')}</p>
          <ul className="space-y-1">
            {trial.files.map((f) => (
              <li key={f.letter} className="flex gap-2">
                <bdi dir="ltr" className="font-medium">
                  {f.letter}
                </bdi>
                {/* A file name is English inside Hebrew: isolated, and it may break anywhere (a release's name is long). */}
                <bdi dir="ltr" className="text-muted min-w-0 [overflow-wrap:anywhere]">
                  {f.name}
                </bdi>
              </li>
            ))}
          </ul>
          {removeButton}
        </>
      )}
      {trial && here && trial.state !== 'written' && (
        <>
          <p className="text-amber-300">{t('subs.trial.cut')}</p>
          {removeButton}
        </>
      )}
      {trial && !here && (
        <>
          <p>{t('subs.trial.elsewhere')}</p>
          {removeButton}
        </>
      )}
      {removed === 'removed' && !trial && <p className="text-green-300">{t('subs.trial.removed')}</p>}
      {removed === 'notFound' && !trial && <p className="text-amber-300">{t('subs.trial.notFound')}</p>}
      {error && <p className="text-amber-300">{error}</p>}
    </div>
  );
}
