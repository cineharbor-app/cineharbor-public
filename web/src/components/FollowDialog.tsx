import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { LibraryItem, TvMonitor } from '../api.ts';
import { lockScroll } from './Sheet.tsx';

export default function FollowDialog({ item, onConfirm, onClose, error }: {
  item: LibraryItem;
  /** May return a promise: the dialog shows "Adding…" and takes no second tap until it settles. */
  onConfirm: (m: TvMonitor) => void | Promise<unknown>;
  onClose: () => void;
  /** Why the last try failed (the dialog stays open for another try). */
  error?: string | null;
}) {
  const { t } = useTranslation();
  const [choice, setChoice] = useState<TvMonitor>('latestSeason');
  // Adding can take seconds when the engines are slow: a second tap used to add the show again.
  const [busy, setBusy] = useState(false);
  // The page behind does not scroll while the question is open: the sheets' own lock.
  useEffect(() => lockScroll(), []);
  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onConfirm(choice);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 sm:items-center" onClick={() => !busy && onClose()}>
      <div className="bg-panel border-line w-full max-w-md rounded-2xl border p-6" onClick={(e) => e.stopPropagation()}>
        <h2 className="mb-1 text-lg font-semibold">{t('follow.title', { title: item.title })}</h2>
        <p className="text-muted mb-4 text-sm">{t('follow.body')}</p>
        <div className="space-y-2">
          {(['future', 'latestSeason', 'all'] as const).map((m) => (
            <button
              key={m}
              disabled={busy}
              onClick={() => setChoice(m)}
              className={`w-full rounded-xl border p-3 text-start disabled:opacity-60 ${choice === m ? 'border-accent bg-accent/10' : 'border-line'}`}
            >
              <div className="font-medium">{t(`follow.${m}`)}</div>
              <div className="text-muted text-xs">{t(`follow.${m}Hint`)}</div>
            </button>
          ))}
        </div>
        {error && <p className="mt-4 text-sm text-red-400">{error}</p>}
        <div className="mt-6 flex justify-end gap-2">
          <button className="text-muted px-4 py-2 disabled:opacity-50" disabled={busy} onClick={onClose}>
            {t('follow.cancel')}
          </button>
          <button className="bg-accent rounded-lg px-5 py-2 font-medium text-black disabled:opacity-60" disabled={busy} onClick={confirm}>
            {busy ? t('follow.adding') : t('media.follow')}
          </button>
        </div>
      </div>
    </div>
  );
}
