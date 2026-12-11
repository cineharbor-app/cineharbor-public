import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api, ApiError, isNoAnswer } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { backOnVersion, installWaitsForViewing, restartWaits, updateBusy, versionToAwait } from '../updates.ts';

/** Shown on every page when a newer version is available (or one is being installed). */
export default function UpdateBanner() {
  const { t } = useTranslation();
  const { data: s, reload } = usePoll(api.updateStatus, 60_000);
  // An install tap that got no answer from home, or found nothing newer (Core: no_update), says so instead of
  // nothing happening. "Nothing newer" can also mean the update site could not be reached: the status tells.
  const [note, setNote] = useState<'noAnswer' | 'noUpdate' | 'notReached' | null>(null);
  // The offer may be gone after such a tap, and the banner with it: the note stays a little, then goes.
  useEffect(() => {
    if (note !== 'noUpdate' && note !== 'notReached') return;
    const timer = setTimeout(() => setNote(null), 20_000);
    return () => clearTimeout(timer);
  }, [note]);
  if (!s?.enabled) return null;
  // "Install now", and "Restart now" on a restart that waits for a viewing: the same tap to Core.
  const install = async () => {
    setNote(null);
    // The version Core is installing: it may not be the one this banner last saw on offer.
    let next = s.latest;
    try {
      next = versionToAwait(await api.installUpdate(), s);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'no_update') {
        const now = await api.updateStatus().catch(() => null);
        setNote(now?.state === 'error' ? 'notReached' : 'noUpdate');
      } else setNote(isNoAnswer(e) ? 'noAnswer' : null);
      reload();
      return;
    }
    reload();
    // The app restarts; reload the page once it is back.
    const wait = setInterval(async () => {
      try {
        const v = await api.version();
        if (backOnVersion(v.version, next)) {
          clearInterval(wait);
          location.reload();
        }
      } catch {
        /* restarting */
      }
    }, 3000);
  };
  const waits = restartWaits(s);
  if (waits)
    return (
      <div className="bg-accent/15 flex flex-wrap items-center justify-center gap-3 px-4 py-2 text-sm">
        <span className="text-accent text-center">{t(`updates.restartWaits.${waits}`)}</span>
        {waits === 'viewing' && (
          <button className="bg-accent rounded-md px-3 py-0.5 font-medium text-black" onClick={install}>
            {t('updates.restartNow')}
          </button>
        )}
        {note === 'noAnswer' && <span className="w-full text-center text-amber-300">{t('updates.noAnswer')}</span>}
      </div>
    );
  const busy = ['downloading', 'installing', 'restarting'].includes(s.state);
  if (busy)
    return <div className="bg-accent/15 text-accent px-4 py-2 text-center text-sm">{t(`updates.state.${s.state}`)}</div>;
  if (!s.available || s.latest === s.rolledBack)
    return note === 'noUpdate' || note === 'notReached' ? <div className="bg-accent/15 text-muted px-4 py-2 text-center text-sm">{t(`updates.${note}`)}</div> : null;
  return (
    <div className="bg-accent/15 flex flex-wrap items-center justify-center gap-3 px-4 py-2 text-sm">
      <span className="text-accent">⬆ {t('updates.available', { v: s.latest })}</span>
      <button className="bg-accent rounded-md px-3 py-0.5 font-medium text-black" onClick={install}>
        {t('updates.install')}
      </button>
      <Link to="/settings" className="text-muted underline">
        {t('updates.details')}
      </Link>
      {installWaitsForViewing(s) && <span className="text-muted w-full text-center">{t('updates.waitViewing')}</span>}
      {note && <span className="w-full text-center text-amber-300">{t(`updates.${note}`)}</span>}
      {/* An install held back by a library disk switch or Organize says why. */}
      {updateBusy(s.error) && <span className="w-full text-center text-amber-300">{t(`updates.busy.${updateBusy(s.error)!}`)}</span>}
    </div>
  );
}
