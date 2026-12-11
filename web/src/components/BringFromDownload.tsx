import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, api } from '../api.ts';

/** Core's refusal of "Bring it from the download" (routes/manualimport.ts, core/src/engines/bringfrom.ts), in words. */
export const bringRefusalKey = (code: string) =>
  ({
    busy: 'bring.busy',
    none: 'bring.none',
    changed: 'bring.none',
    place_first: 'bring.placeFirst',
    viewing_now: 'place.season.watching',
    disk_away: 'place.season.diskAway',
    disk_unread: 'place.season.diskUnread',
    engine_busy: 'place.season.engineBusy',
    unknown: 'manualImport.unknown',
  })[code] ?? (/_running$|^engines_|^stop_everything$|^disk_disconnected$/.test(code) ? 'place.season.libraryBusy' : 'manualImport.refusedAll');

/**
 * The tap that brings one missing episode from a download already in the download program (a link: the download keeps
 * its file and goes on sharing). One request in flight; its answer said under it.
 */
export default function BringButton({ seriesId, season, episodeId, number, via, label, onDone, primary }: { seriesId: number; season: number; episodeId: number; number: number; via: 'episode' | 'already'; label: string; onDone?: () => void; primary?: boolean }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.bring(seriesId, season, [episodeId], via);
      setDone(true);
      onDone?.();
    } catch (err) {
      setError(t(bringRefusalKey(err instanceof ApiError ? err.code : 'unknown')));
    } finally {
      setBusy(false);
    }
  };
  if (done) return <span data-bring-started className="text-xs text-green-400">✓ {t('bring.started', { n: number })}</span>;
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <button data-bring={episodeId} className={primary ? 'bg-accent rounded-lg px-3 py-1 text-xs font-medium text-black disabled:opacity-50' : 'border-accent text-accent rounded border px-2 py-0.5 text-xs disabled:opacity-50'} disabled={busy} onClick={() => void go()}>
        {busy ? '…' : label}
      </button>
      {error && <span role="alert" className="text-xs text-red-400">{error}</span>}
    </span>
  );
}
