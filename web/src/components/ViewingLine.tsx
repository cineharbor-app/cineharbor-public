import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { ViewingStatus } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { homeLine } from '../viewing.ts';

// The newest last result the Settings card has shown (Core's time, see lastDoneAt), kept in this browser only.
// Storage can be missing or refuse (a private window, blocked site data): then Home speaks for the full day.
const SEEN_KEY = 'cineharbor.viewing.seenDone';
export function readSeenDone(): number | null {
  try {
    const n = Number(localStorage.getItem(SEEN_KEY));
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}
export function writeSeenDone(at: number) {
  try {
    if (at > (readSeenDone() ?? 0)) localStorage.setItem(SEEN_KEY, String(at));
  } catch {
    // Not kept: Home keeps its line for the day, as before.
  }
}

/**
 * Home: one line while viewing mode slows things or holds jobs (the card itself is in Settings). `viewing` is
 * polled by Home, which also needs it for the download rows. Silent while "Stop everything" is not idle: its
 * own line speaks then.
 */
export default function ViewingLine({ viewing, downloadsPaused }: { viewing: ViewingStatus | null; downloadsPaused: boolean }) {
  const { t } = useTranslation();
  const { data: quiet } = usePoll(() => fetch('/api/quiet-all').then((r) => r.json() as Promise<{ phase?: string }>), 30_000);
  const line = homeLine(viewing, { downloadsPaused, quietIdle: !quiet?.phase || quiet.phase === 'idle', now: Date.now(), seen: readSeenDone() });
  if (!line) return null;
  return (
    <Link to="/settings#viewing" className={`bg-panel mb-4 block space-y-0.5 rounded-xl border px-3 py-2 text-xs ${line.amber ? 'border-amber-500/60' : 'border-line'}`}>
      {line.first && <p className={line.first.startsWith('viewing.home.stillSlow') ? 'text-amber-300' : ''}>🎬 {t(line.first)}</p>}
      {line.waiting && <p className={line.first ? 'text-muted' : ''}>{!line.first && '🎬 '}{t(line.waiting.key, { n: line.waiting.n })}</p>}
      {line.failed && <p className="text-amber-300">{!line.first && !line.waiting && '🎬 '}{t('viewing.home.afterFailed')}</p>}
    </Link>
  );
}
