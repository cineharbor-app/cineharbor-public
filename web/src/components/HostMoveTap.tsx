import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError, isNoAnswer } from '../api.ts';

/**
 * The one tap for the move of the download engines off the program CineHarbor no longer supports
 * (core/src/stack/hostswitch.ts `moveNow`): `approve` allows a move that closes other things running there; `stopped`
 * tries once more after two tries that went back, only while the new program answers on the Mac. Home and Settings.
 */
export default function HostMoveTap({ state, to, done }: { state: 'approve' | 'stopped'; to: string; done?: () => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ key: string; warn: boolean } | null>(null);
  const tap = async () => {
    setBusy(true);
    setSaid(null);
    try {
      const r = await api.moveHost();
      setSaid({ key: r.begun || r.joined ? 'begun' : 'approved', warn: false });
    } catch (e) {
      const code = e instanceof ApiError && !isNoAnswer(e) ? e.code : '';
      setSaid({ key: code === 'not_answering' ? 'notAnswering' : code ? 'notNow' : 'tapFailed', warn: true });
    } finally {
      setBusy(false);
      done?.();
    }
  };
  return (
    <span className="mt-1 flex flex-wrap items-center gap-2">
      <button className="bg-accent rounded-lg px-3 py-1 text-xs font-medium text-black disabled:opacity-60" disabled={busy} onClick={() => void tap()}>
        {t(state === 'approve' ? 'health.hostMove.moveNow' : 'health.hostMove.tryAgain')}
      </button>
      {said && <span className={said.warn ? 'text-amber-300' : 'text-muted'}>{t(`health.hostMove.${said.key}`, { to })}</span>}
    </span>
  );
}
