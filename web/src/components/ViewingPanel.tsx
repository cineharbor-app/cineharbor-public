import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { api, ApiError, formatSpeed, isNoAnswer, type ViewingDone, type ViewingStatus, type ViewingWaiting } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { copyCapShown, doneBad, doneKey, lastDoneAt, rowReason, shouldMarkSeen, statusLines, VIEWING_DOWN, VIEWING_UP, waitingKey, waitingTitleKey, waitReason } from '../viewing.ts';
import { errParts, RawWords } from './LibraryDisksPanel.tsx';
import { CLEANUP_ERRORS } from './CleanupPanel.tsx';
import { writeSeenDone } from './ViewingLine.tsx';
import { useViewing, WaitingRow } from './WaitingForViewing.tsx';
import { DismissButton, useOutcomes } from './Outcome.tsx';

// A speed inside a Hebrew line or a select stays left to right and whole ("2.0 MB/s", never "MB/s 2.0", never
// "500" at the end of one line and "KB/s" on the next). An <option> holds text only, so the isolate and the
// no-break space are written into the text itself.
const speed = (n: number) => `\u2066${formatSpeed(n).replace(' ', '\u00a0')}\u2069`;

/**
 * Settings, "Viewing mode": the switch, the two speeds, what it does now, the jobs that wait for the end of a
 * viewing and what became of the last ones. Each change is saved at once, one field at a time, so a change made
 * on another device to another field is not written back.
 */
export default function ViewingPanel() {
  const { t, i18n } = useTranslation();
  const [tick, setTick] = useState(0);
  const { data, reload } = useViewing(tick);
  // The cap note is true only while the library is copied (the copy's cap is the only one CineHarbor sets).
  const { data: copy } = usePoll(() => api.libraryMovePhase(), 60_000);
  // While a save is on its way: the value tapped is shown, and every control waits for the answer.
  const [saving, setSaving] = useState<Partial<Pick<ViewingStatus, 'enabled' | 'up' | 'down'>> | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  // Each job done after a viewing is said for a day (Core keeps them that long), or until the owner hides it.
  const outcomes = useOutcomes();
  // What the last save answered, shown until the poll asked after it answers (one asked before it is dropped).
  const [saved, setSaved] = useState<ViewingStatus | null>(null);
  useEffect(() => setSaved(null), [data]);
  // The owner has seen the last results here: Home's amber line about them can go. The first answer after the
  // card opens counts; a later poll only while the card is really on the screen (see shouldMarkSeen), not while
  // it is scrolled away on this long page, nor from a tab or the app left in the background.
  const firstAnswer = useRef(true);
  const inView = useRef<boolean | null>(null);
  const observer = useRef<IntersectionObserver | null>(null);
  const root = useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    inView.current = false;
    observer.current = new IntersectionObserver((entries) => {
      for (const e of entries) inView.current = e.isIntersecting;
    });
    observer.current.observe(el);
  }, []);
  useEffect(() => () => observer.current?.disconnect(), []);
  useEffect(() => {
    if (!data) return;
    const first = firstAnswer.current;
    firstAnswer.current = false;
    const at = lastDoneAt(data);
    if (at && shouldMarkSeen({ first, visible: document.visibilityState === 'visible', inView: inView.current })) writeSeenDone(at);
  }, [data]);
  const [note, setNote] = useState<string | null>(null);
  const v = saved ?? data;
  if (!v) return null;

  const save = async (patch: { enabled?: boolean; up?: number; down?: number }) => {
    setSaving(patch);
    setFailed(null);
    try {
      setSaved(await api.setViewing(patch));
      setTick((x) => x + 1);
    } catch (e) {
      // The controls go back to what Core last said; one line says why.
      setFailed(t(isNoAnswer(e) ? 'viewing.saveNoAnswer' : e instanceof ApiError && e.status === 400 ? 'viewing.saveBad' : 'viewing.saveNoAnswer'));
      reload();
    }
    setSaving(null);
  };
  const enabled = saving?.enabled ?? v.enabled;
  const up = saving?.up ?? v.up;
  const down = saving?.down ?? v.down;
  const speedText = (n: number) => (n === 0 ? t('viewing.noLimit') : speed(n));
  // A value Core has that is not on the list (set by a newer version) is still shown as it is.
  const options = (list: number[], value: number | null) => (value == null || list.includes(value) ? list : [...list, value].sort((a, b) => a - b));
  const time = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' }) : '?');
  const jobName = (w: Pick<ViewingWaiting, 'job'>) => t(`viewing.jobName.${w.job}`);
  const recent = v.done.filter((d) => doneKey(d) && outcomes.shown(`viewing:${d.id}`, Date.parse(d.at)));
  const reason = waitReason(v);

  return (
    <div ref={root} className="bg-panel border-line space-y-3 rounded-xl border p-4 text-sm">
      <p className="text-muted">{t('viewing.help')}</p>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={enabled} disabled={!!saving} onChange={(e) => void save({ enabled: e.target.checked })} />
        {t('viewing.enabled')}
      </label>
      <div className="space-y-2">
        {(
          [
            ['down', 'viewing.downLabel', VIEWING_DOWN, down],
            ['up', 'viewing.upLabel', VIEWING_UP, up],
          ] as const
        ).map(([field, label, list, value]) => (
          <label key={field} className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-muted">{t(label)}</span>
            <select
              className="bg-bg border-line rounded-lg border px-2 py-1 disabled:opacity-50"
              value={value ?? ''}
              disabled={!!saving || value == null}
              onChange={(e) => void save({ [field]: Number(e.target.value) })}
            >
              {value == null && <option value="">?</option>}
              {options(list, value).map((n) => (
                <option key={n} value={n}>
                  {speedText(n)}
                </option>
              ))}
            </select>
          </label>
        ))}
        <p className="text-muted text-xs">{t('viewing.speedHelp')}</p>
        {copyCapShown(v, copy?.phase === 'copying') && <p className="text-xs text-amber-300">{t('viewing.copyCapNote', { up: speed(v.upInForce ?? 0) })}</p>}
      </div>
      {failed && <p className="text-xs text-red-400">{failed}</p>}

      <div className="border-line space-y-0.5 border-t pt-3">
        {/* The switch as shown: right after a tap, the tapped value, until Core answers. */}
        {statusLines({ ...v, enabled }, Date.now()).map((s) => (
          <p key={s.key} className={'amber' in s ? 'text-amber-300' : ''}>
            {t(s.key, {
              time: 'since' in s ? time(s.since) : undefined,
              up: 'up' in s ? speed(s.up) : undefined,
              down: 'down' in s ? speed(s.down) : undefined,
            })}
          </p>
        ))}
      </div>

      {v.waiting.length > 0 && (
        <div className="space-y-2">
          <p className="font-medium">{t(waitingTitleKey(reason))}</p>
          {v.waiting.map((w) => {
            // Each row what really holds it (a cleanup behind a move between disks: the move; a move behind a
            // cleanup from the list: the cleanup); the title, the list's. A row held by something else than the
            // title names says so itself.
            const own = rowReason(reason, w);
            return (
              <WaitingRow
                key={w.id}
                entry={w}
                reason={own}
                text={jobName(w)}
                detail={
                  // A move to the Trash says how many titles it holds (the Disk space card shows which).
                  [
                    own !== reason ? t(waitingKey(own, 'viewing.waitingTitle')) : null,
                    w.job === 'cleanup' && w.n ? t(w.n === 1 ? 'viewing.job.oneTitle' : 'viewing.job.titles', { n: w.n }) : null,
                    w.at ? t('viewing.waitingSince', { time: time(w.at) }) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ') || null
                }
                onDone={(said) => (setNote(said), setTick((x) => x + 1))}
              />
            );
          })}
        </div>
      )}
      {note && <p className="text-xs text-amber-300">{note}</p>}

      {recent.length > 0 && (
        <div className="space-y-1">
          <p className="text-muted text-xs">{t('viewing.doneTitle')}</p>
          <ul className="space-y-1 text-xs">
            {recent.map((d) => (
              <DoneLine key={d.id} d={d} job={jobName(d)} when={time(d.at)} t={t} onDismiss={() => outcomes.dismiss(`viewing:${d.id}`, Date.parse(d.at))} />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** One last result: what became of a job that waited, with the job's own reason when it did not start. */
function DoneLine({ d, job, when, t, onDismiss }: { d: ViewingDone; job: string; when: string; t: TFunction; onDismiss: () => Promise<unknown> }) {
  const key = doneKey(d)!;
  const bad = doneBad(d);
  const reason = d.outcome === 'failed' && key === 'viewing.done.failed' ? reasonOf(t, d) : null;
  return (
    <li className={bad ? 'text-amber-300' : 'text-muted'}>
      <div className="flex items-start gap-1">
        <span className="min-w-0 flex-1">
          <span className="text-muted">
            <bdi dir="ltr">{when}</bdi> ·{' '}
          </span>
          {t(key, { job, reason: reason?.text ?? '', ok: d.summary?.ok ?? 0, failed: d.summary?.failed ?? 0 })}
          <RawWords text={reason?.detail} />
        </span>
        <DismissButton what={`viewing:${d.id}`} onDismiss={onDismiss} />
      </div>
      {/* A move to the Trash that left titles in place: why, in the words the Disk space card uses. */}
      {bad && !!d.errors?.length && (
        <ul className="ms-3 space-y-0.5">
          {d.errors.map((code) => (
            <li key={code}>
              {'— '}
              {(CLEANUP_ERRORS as readonly string[]).includes(code) ? (
                t(`cleanup.errors.${code}`)
              ) : (
                <>
                  {t('cleanup.errors.other')}
                  <RawWords text={code} />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** The job's own refusal, in the words its page uses for it; an unknown one keeps its raw words apart. */
function reasonOf(t: TFunction, d: ViewingDone): { text: string; detail?: string } {
  const code = d.error ?? 'failed';
  if (d.job === 'organize') {
    const known = t(`organize.failed.${code}`, { defaultValue: '' }) || t(`organize.error.${code}`, { defaultValue: '' });
    return known ? { text: known } : { text: t('organize.error.other'), detail: d.error };
  }
  return errParts(t, code);
}

