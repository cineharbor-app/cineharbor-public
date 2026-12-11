import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, isNoAnswer, type SubtitleMarksView } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { askConfirm } from './ConfirmDialog.tsx';

/**
 * Settings → Subtitles: "Punctuation in Hebrew subtitles" (Core: routes/submarks.ts). CineHarbor marks every Hebrew
 * subtitle line so that the comma and the full stop show on the correct side on the TV; here the owner sees how far
 * that is, why it waits, and can take the marks out of every file again (and put them back). The switch only saves
 * the choice: the work goes on at home in the background, and this card follows it.
 */
export default function SubtitleMarks() {
  const { t } = useTranslation();
  const { data, apply } = usePoll<SubtitleMarksView>(() => api.subtitleMarks(), 10_000);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<'refused' | 'noAnswer' | null>(null);
  if (!data) return null;
  const on = data.mode === 'wrap';

  const change = async (mode: 'wrap' | 'off') => {
    // Taking the marks out brings the fault back on the TV: asked first. Putting them back needs no question.
    if (mode === 'off' && !(await askConfirm(t('subs.marks.offConfirm'), { yes: t('subs.marks.offYes'), no: t('common.cancel') }))) return;
    setBusy(true);
    setFailed(null);
    try {
      apply(await api.setSubtitleMarks(mode));
    } catch (e) {
      // Home said no, or no answer came back (it may have been saved): either way, what home holds is read again.
      setFailed(isNoAnswer(e) ? 'noAnswer' : 'refused');
      await api.subtitleMarks().then(apply, () => {});
    } finally {
      setBusy(false);
    }
  };

  const last = data.last;
  return (
    <div className="bg-panel border-line mt-3 space-y-2 rounded-xl border p-4 text-sm" data-marks={`${data.mode}-${data.phase}`}>
      <h3 className="font-medium">{t('subs.marks.title')}</h3>
      <p className="text-muted">{t(on ? 'subs.marks.about' : 'subs.marks.aboutOff')}</p>
      {data.phase === 'running' && data.waiting !== 'list' && data.waiting !== 'short' && data.waiting !== 'disk' && (
        <p data-marks-progress>
          {data.total == null ? t('subs.marks.preparing') : t(on ? 'subs.marks.progress' : 'subs.marks.progressOff', { done: Math.min(data.done ?? 0, data.total), total: data.total })}
        </p>
      )}
      {data.phase === 'running' && data.waiting && <p className="text-amber-300">{t(`subs.marks.waiting.${data.waiting}`)}</p>}
      {data.phase === 'idle' && last && last.listed === 0 && <p data-marks-done>{t('subs.marks.none')}</p>}
      {data.phase === 'idle' && last && last.listed > 0 && (
        <p data-marks-done>
          {t(on ? 'subs.marks.done' : 'subs.marks.doneOff', { n: last.files })}
          {last.skipped > 0 && ` ${t('subs.marks.skipped', { skipped: last.skipped })}`}
        </p>
      )}
      {data.phase === 'idle' && last && last.away > 0 && <p className="text-amber-300">{t('subs.marks.away', { n: last.away })}</p>}
      {data.phase === 'idle' && last && last.failed + last.later > 0 && <p className="text-amber-300">{t('subs.marks.left', { n: last.failed + last.later })}</p>}
      <button className="border-line hover:border-muted rounded-lg border px-3 py-2 text-xs disabled:opacity-50" disabled={busy} onClick={() => void change(on ? 'off' : 'wrap')} data-marks-switch>
        {t(on ? 'subs.marks.off' : 'subs.marks.on')}
      </button>
      {failed && <p className="text-xs text-red-400">{t(failed === 'refused' ? 'subs.marks.saveRefused' : 'subs.marks.saveNoAnswer')}</p>}
    </div>
  );
}
