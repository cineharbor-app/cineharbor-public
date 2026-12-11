import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ReadingCard as Card } from '../subocr.ts';
import { askConfirm } from './ConfirmDialog.tsx';

/**
 * The card of a reading of the built-in English picture subtitles (and of the translation it asked after it): the step,
 * a bar with its percent, and the lines that say why it stands, since when and about how long is left. `compact`: the
 * film's page (one line and the bar). `onStop`: "Stop reading" (asks first).
 */
export default function ReadingCard({ card, compact, onStop }: { card: Card; compact?: boolean; onStop?: () => Promise<void> }) {
  const { t } = useTranslation();
  const [stopping, setStopping] = useState(false);
  const [stopFailed, setStopFailed] = useState(false);
  const say = (parts: { key: string; values?: Record<string, unknown> }[]) => parts.map((p) => t(p.key, p.values)).join('');
  const stop = async () => {
    if (!onStop || !(await askConfirm(t('subs.ocr.card.stopConfirm'), { danger: true, yes: t('subs.ocr.card.stop'), no: t('subs.ocr.card.keepReading') }))) return;
    setStopping(true);
    setStopFailed(false);
    try {
      await onStop();
    } catch {
      setStopFailed(true);
    } finally {
      setStopping(false);
    }
  };
  const step = t(card.he ? 'subs.ocr.card.stepOfHe' : 'subs.ocr.card.stepOf', { n: card.n, step: t(`subs.ocr.card.steps.${card.step}`) });
  // Once read, the card stands for the translation the reading asked: its title says so. The film's Hebrew pictures: their own title.
  const title = t(card.he ? 'subs.ocr.card.titleHe' : card.step === 'translate' ? 'subs.ocr.card.titleTranslate' : 'subs.ocr.card.title');
  return (
    <div className={`border-accent/40 bg-accent/5 space-y-2 rounded-xl border ${compact ? 'p-3' : 'p-3.5'}`} data-reading-card={card.step} role="status">
      {!compact && <p className="text-sm font-medium">{title}</p>}
      <div className="flex items-baseline justify-between gap-3 text-xs">
        <span className="min-w-0">{compact ? `${title} · ${step}` : step}</span>
        <bdi className="shrink-0 font-medium tabular-nums" dir="ltr">
          {card.percent}%
        </bdi>
      </div>
      <div className="bg-line h-2 overflow-hidden rounded-full" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={card.percent} aria-label={step}>
        <div className="bg-accent h-full rounded-full transition-[width] duration-700" style={{ width: `${Math.max(2, card.percent)}%` }} />
      </div>
      {card.lines.slice(0, compact ? 2 : undefined).map((l, i) => (
        <p key={i} className={`text-xs ${i === 0 && card.tone === 'amber' ? 'text-amber-300' : 'text-muted'}`}>
          {say(l)}
        </p>
      ))}
      {!compact && card.canStop && onStop && (
        <button className="border-line text-muted rounded-lg border px-3 py-1.5 text-xs disabled:opacity-50" disabled={stopping} onClick={stop}>
          {stopping ? '…' : t('subs.ocr.card.stop')}
        </button>
      )}
      {stopFailed && <p className="text-xs text-red-400">{t('subs.ocr.card.stopFailed')}</p>}
    </div>
  );
}
