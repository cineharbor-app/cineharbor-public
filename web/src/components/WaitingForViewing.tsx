import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError, isNoAnswer, type ViewingWaiting } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { askConfirm } from './ConfirmDialog.tsx';
import { asksBeforeAnyway, canStartAnyway, rowReason, shownWaiting, waitReason, waitingKey, type WaitReason } from '../viewing.ts';

/** Every page that shows a waiting job asks the same answer; 15 s is soon enough to see it start after the viewing. */
export const useViewing = (tick = 0) => usePoll(api.fetchViewing, 15_000, [tick]);

/**
 * A heavy job tapped while somebody watches waits, written down by Core, and starts by itself after the viewing.
 * One line under the job's button says so (`textKey`, the page's own words while the viewing holds it;
 * otherwise what it waits for, each line its own), with "Don't start it", and "Start now anyway" when only the
 * viewing or nothing holds it. The page finds its own entry again in GET /api/viewing after a reload (`match`); `known` are
 * the ids its own tap was just answered with (a new tap changes `tick`): they are shown until an answer fetched
 * after the tap has come, also when the list on the page is older than the tap or the next look at it is cut.
 * `onChange`: an entry was started or cancelled here.
 */
export default function WaitingForViewing({
  textKey,
  match,
  known = [],
  tick = 0,
  detail,
  onChange,
  onCount,
  onShown,
}: {
  textKey: string;
  match: (w: ViewingWaiting) => boolean;
  known?: string[];
  tick?: number;
  /** A second, muted line about one entry (what a move moves, and where). */
  detail?: (w: ViewingWaiting) => string | null;
  onChange?: () => void;
  /** How many entries are shown, for a page that hides its own button meanwhile. */
  onCount?: (n: number) => void;
  /** The entries shown and why each waits, for a page that marks what they hold (the Disk space card's titles). */
  onShown?: (shown: { entry: ViewingWaiting; reason: WaitReason }[]) => void;
}) {
  const { t } = useTranslation();
  const [again, setAgain] = useState(0);
  const { data } = useViewing(tick + again);
  // A tap was answered: its ids stay until an answer fetched after it. usePoll drops an answer to a fetch sent
  // before the tick, so the next change of `data` comes from a fetch sent after the tap.
  // Kept as the tick an answer was applied at, so the render of the tap itself already counts it as pending.
  const [answeredAt, setAnsweredAt] = useState(tick);
  const tickNow = useRef(tick);
  tickNow.current = tick;
  useEffect(() => setAnsweredAt(tickNow.current), [data]);
  const pending = known.length > 0 && answeredAt !== tick;
  const shown: ViewingWaiting[] = shownWaiting(data?.waiting ?? null, match, known, pending);
  const [said, setSaid] = useState<string | null>(null);
  useEffect(() => onCount?.(shown.length), [shown.length]);
  // Each line says what really holds it (a cleanup behind a move between disks: the move; a move behind a
  // cleanup from the list: the cleanup). A line just held by this page's tap was held because somebody watches:
  // the viewing's words until an answer after the tap.
  const list = waitReason(data);
  const rows = shown.map((w) => ({ entry: w, reason: pending && known.includes(w.id) ? ('viewing' as const) : rowReason(list, w) }));
  useEffect(() => onShown?.(rows), [JSON.stringify(rows)]);
  // A new tap of the page: what was said about the last entry is old news.
  useEffect(() => setSaid(null), [tick]);
  const after = (note: string | null) => {
    setSaid(note);
    setAgain((x) => x + 1);
    onChange?.();
  };
  if (!shown.length && !said) return null;
  return (
    <div className="space-y-2">
      {rows.map(({ entry: w, reason }) => (
        // While the viewing holds it, the page's own words; otherwise what the job waits for.
        <WaitingRow key={w.id} entry={w} reason={reason} text={t(waitingKey(reason, textKey))} detail={detail?.(w) ?? null} onDone={after} />
      ))}
      {said && <p className="text-xs text-amber-300">{said}</p>}
    </div>
  );
}

/**
 * One waiting job and its buttons (also used by the list in the Settings card). "Start now anyway" only when
 * the viewing or nothing holds it (`reason`, the line's own: anything else would refuse it), asking first only while somebody
 * watches; "Don't start it" always. Both are disabled while a request is on its way; `onDone` gets what to say
 * afterwards (null: nothing, the job left the list) and the caller fetches the list again.
 */
export function WaitingRow({
  entry,
  reason,
  text,
  detail,
  onDone,
}: {
  entry: ViewingWaiting;
  reason: WaitReason;
  text: string;
  detail?: string | null;
  onDone: (note: string | null) => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const act = async (start: boolean) => {
    if (start && asksBeforeAnyway(reason) && !(await askConfirm(t('viewing.job.confirmAnyway')))) return;
    setBusy(true);
    let note: string | null = null;
    try {
      await (start ? api.startWaiting(entry.id) : api.cancelWaiting(entry.id));
    } catch (e) {
      // Gone already: started by itself, started or cancelled on another device, or too old.
      // Held by something else than the viewing (a page older than that, or it began between the look and the
      // tap): it stays on the list and starts by itself.
      note =
        e instanceof ApiError && e.code === 'not_waiting'
          ? t('viewing.job.gone')
          : e instanceof ApiError && e.code === 'cannot_start_now'
            ? t('viewing.job.cannotNow')
            : isNoAnswer(e)
              ? t('viewing.job.noAnswer')
              : t('viewing.job.failed');
    }
    setBusy(false);
    onDone(note);
  };
  return (
    <div className="rounded-lg border border-sky-500/40 p-3 text-sm">
      <p className="text-sky-300">⏳ {text}</p>
      {detail && <p className="text-muted text-xs">{detail}</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        {canStartAnyway(reason) && (
          <button className="border-line rounded-lg border px-3 py-1 text-xs disabled:opacity-50" disabled={busy} onClick={() => void act(true)}>
            {t('viewing.job.startAnyway')}
          </button>
        )}
        <button className="text-muted rounded-lg px-3 py-1 text-xs underline disabled:opacity-50" disabled={busy} onClick={() => void act(false)}>
          {t('viewing.job.cancel')}
        </button>
      </div>
    </div>
  );
}
