import { Link } from 'react-router-dom';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';
import { formatSpeed } from '../api.ts';
import { askConfirm } from './ConfirmDialog.tsx';

interface Target { name: string; mount: string; fsType: string | null; freeBytes: number; sizeBytes: number; problem: string | null }
interface MoveStatus {
  phase: 'idle' | 'copying' | 'paused' | 'copied' | 'switching' | 'done' | 'error';
  sourceName?: string;
  targetName?: string;
  totalBytes?: number;
  copiedBytes?: number;
  /** Bytes per second over the last 10 minutes. */
  rateBps?: number;
  startedAt?: string;
  step?: string;
  error?: string;
  warning?: string;
  /** The first copy is in its Nth run (it carries on by itself after stopping early). */
  pass?: number;
  /** The copy is waiting for one of the two disks to be connected again. */
  disksAway?: boolean;
  /** A failed first copy can be carried on. */
  canRetry?: boolean;
  oldNotRenamed?: boolean;
  /** Whether the old disk was erased since the move ('erased'), or an erase of it was begun and its end is not known ('maybe'): Core's, from the erase's own record. */
  oldDisk?: 'erased' | 'maybe' | null;
  /** While the copy waits for a disk: which one (the name it must come back under). */
  away?: string[];
  current: { name: string; mount: string; fsType: string | null; usedBytes: number; hardlinks: boolean } | null;
  targets: Target[];
  /** While it copies: what downloads and uploads are held to (bytes/s; 0 = no limit), so the copy keeps its speed; null when neither is. */
  limits?: { down: number; up: number } | null;
}

// A speed inside a Hebrew line stays left to right and whole ("4.0 MB/s", never "MB/s 4.0").
const speed = (n: number) => `\u2066${formatSpeed(n).replace(' ', '\u00a0')}\u2069`;

const size = (b?: number) => (b == null ? '?' : b >= 1e12 ? `${(b / 1e12).toFixed(2)} TB` : `${(b / 1e9).toFixed(0)} GB`);

/** Moves the library disk to another disk formatted for the Mac, copying in the background with a short switch at the end. */
export default function LibraryMovePanel() {
  const { t } = useTranslation();
  const [tick, setTick] = useState(0);
  const { data: s } = usePoll(() => fetch('/api/library-move').then((r) => r.json() as Promise<MoveStatus>), 5_000, [tick]);
  const [target, setTarget] = useState('');
  /** A refused or unanswered request: our own words (`text`), or the error as Core sent it (`e`). */
  const [msg, setMsg] = useState<{ text?: string; e?: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // "copy_failed: rsync 23 …" → the words for the code, and the technical detail apart from them.
  const errorParts = (e?: string) => {
    if (!e) return { text: '', detail: '' };
    const key = e.split(':')[0];
    const known = t(`move.err.${key}`, { defaultValue: '' });
    return known ? { text: known, detail: e.includes(':') ? e.slice(key.length + 1).trim() : '' } : { text: '', detail: e };
  };
  /** An error in the card: Hebrew words on their own line, rsync's English (paths, brackets) on a left-to-right one
   *  (lined up with the Hebrew above it). An error with no words of its own gets `fallback` first, so the owner
   *  is never left with English alone. */
  const ErrorLines = ({ e, tone = 'text-red-400', fallback }: { e?: string; tone?: string; fallback?: string }) => {
    const parts = errorParts(e);
    const text = parts.text || fallback || '';
    const detail = parts.detail;
    return (
      <>
        {text && <p className={tone}>{text}</p>}
        {detail && (
          <p className={`${text ? 'text-muted' : tone} text-xs break-words rtl:text-right`} dir="ltr">
            {detail}
          </p>
        )}
      </>
    );
  };

  const post = async (path: string, body?: unknown, confirmText?: string) => {
    if (confirmText && !(await askConfirm(confirmText))) return;
    setBusy(true);
    const res = await fetch(`/api/library-move/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }).catch(() => null);
    // With no answer at all there is no body to read (reading it used to throw, leaving the card busy and silent).
    const b = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
    // No answer from CineHarbor itself: the request failed outright, or the tunnel answered for a Mac that is
    // restarting or out of reach (a 5xx with no error code of Core's, as `isNoAnswer` in api.ts reads it).
    const noAnswer = !res || (res.status >= 500 && !b?.error);
    setMsg(res?.ok ? null : noAnswer ? { text: t('move.noAnswer') } : b?.error ? { e: b.error } : { text: t('move.failed') });
    setBusy(false);
    setTick((x) => x + 1);
  };

  if (!s?.phase) return null;
  // With no move going on and the library not on an external disk there is nothing to offer. In the middle
  // of a move the library disk can be away for a moment (it dropped off, or the switch is renaming it):
  // the card must stay.
  if (!s.current && s.phase === 'idle')
    return <div className="bg-panel border-line rounded-xl border p-4 text-sm text-muted">{t('move.notExternal')}</div>;

  const pct = s.totalBytes && s.copiedBytes != null ? Math.min(100, Math.round((s.copiedBytes / s.totalBytes) * 100)) : 0;
  const eta = (() => {
    if (!s.copiedBytes || !s.totalBytes || !s.rateBps) return null;
    const rate = s.rateBps;
    // No guess while the copy (almost) stands still: "175,694 hours left" tells nothing.
    if (rate < 100_000) return null;
    const h = (s.totalBytes - s.copiedBytes) / rate / 3600;
    return h < 1 ? t('move.etaMin', { n: Math.max(1, Math.round(h * 60)) }) : t('move.etaHours', { n: h.toFixed(1) });
  })();

  return (
    <div className="bg-panel border-line space-y-3 rounded-xl border p-4 text-sm">
      {s.current ? (
        // Why to move at all is said before a move begins. Once one runs, the card leads with what is
        // happening (the paragraph about the format used to stand above the progress in every phase).
        s.phase === 'idle' ? (
          <p>
            {t('move.current', { name: s.current.name, format: s.current.fsType ?? '?', used: size(s.current.usedBytes) })}{' '}
            {s.current.hardlinks ? <span className="text-green-400">{t('move.alreadyGood')}</span> : <span className="text-amber-300">{t('move.why')}</span>}
          </p>
        ) : (
          <p className="text-muted text-xs">{t('move.current', { name: s.current.name, format: s.current.fsType ?? '?', used: size(s.current.usedBytes) })}</p>
        )
      ) : (
        s.phase !== 'switching' && s.phase !== 'done' && <p className="text-amber-300">{t('move.sourceAway', { name: s.sourceName })}</p>
      )}

      {s.phase === 'idle' && s.current && (
        <>
          <p className="text-muted">{t('move.help', { name: s.current.name })}</p>
          {s.targets.length ? (
            <div className="space-y-1">
              {s.targets.map((d) => (
                <label key={d.mount} className={`flex items-center gap-2 ${d.problem ? 'opacity-60' : ''}`}>
                  <input type="radio" name="move-target" disabled={!!d.problem} checked={target === d.mount} onChange={() => setTarget(d.mount)} />
                  <bdi>{d.name}</bdi>
                  <span className="text-muted text-xs">
                    <bdi dir="ltr">{d.fsType ?? '?'}</bdi> · <bdi dir="ltr">{size(d.freeBytes)}</bdi> {t('common.free')}
                    {d.problem && <> · {t(`move.err.${d.problem}`)}</>}
                  </span>
                </label>
              ))}
            </div>
          ) : (
            <p className="text-muted">{t('move.noTargets')}</p>
          )}
          <button
            className="bg-accent rounded-lg px-4 py-1.5 text-black disabled:opacity-60"
            disabled={!target || busy}
            onClick={() => post('start', { target })}
          >
            {t('move.start')}
          </button>
        </>
      )}

      {(s.phase === 'copying' || s.phase === 'paused') && (
        <>
          <p>{t('move.copying', { from: s.sourceName, to: s.targetName })}</p>
          {s.copiedBytes != null && (
            <>
              <div className="bg-bg h-2 overflow-hidden rounded-full">
                <div className="bg-accent h-full" style={{ width: `${pct}%` }} />
              </div>
              <p className="text-muted text-xs">
                <bdi dir="ltr">
                  {size(s.copiedBytes)} / {size(s.totalBytes)} · {pct}%{s.rateBps != null && !s.disksAway ? ` · ${(s.rateBps / 1e6).toFixed(0)} MB/s` : ''}
                </bdi>
                {eta && !s.disksAway ? <> · {eta}</> : null}
              </p>
            </>
          )}
          {s.disksAway ? (
            <p className="text-xs text-amber-300">{s.away?.length ? t('move.diskAway', { disks: s.away.join('", "') }) : t('move.disksAway')}</p>
          ) : (s.pass ?? 1) > 1 ? (
            <p className="text-muted text-xs">{t('move.pass', { n: s.pass })}</p>
          ) : (
            // "0 MB/s" alone says nothing: after ten minutes with (almost) nothing copied, say so.
            s.rateBps != null && s.rateBps < 100_000 && !!s.startedAt && Date.now() - Date.parse(s.startedAt) > 15 * 60_000 && <p className="text-xs text-amber-300">{t('move.noProgress')}</p>
          )}
          {s.phase === 'copying' && s.limits && (s.limits.down > 0 || s.limits.up > 0) && (
            <p className="text-muted text-xs">
              {s.limits.down > 0 && s.limits.up > 0
                ? t('move.limits', { down: speed(s.limits.down), up: speed(s.limits.up) })
                : s.limits.down > 0
                  ? t('move.limitsDown', { down: speed(s.limits.down) })
                  : t('move.limitsUp', { up: speed(s.limits.up) })}
            </p>
          )}
          <button className="text-muted text-xs underline" disabled={busy} onClick={() => post('cancel', undefined, t('move.confirmCancel'))}>
            {t('move.cancel')}
          </button>
        </>
      )}

      {s.phase === 'copied' && (
        <>
          <p className="text-green-400">✓ {t('move.copied', { to: s.targetName })}</p>
          {s.warning && (
            <>
              <p className="text-xs text-amber-300">{t('move.copiedWarning')}</p>
              <p className="text-muted text-xs break-words rtl:text-right" dir="ltr">
                {s.warning.split('\n').slice(-2).join(' · ')}
              </p>
            </>
          )}
          <p className="text-muted">{t('move.switchHelp', { from: s.sourceName, to: s.targetName })}</p>
          <ErrorLines e={s.error} />
          <div className="flex flex-wrap items-center gap-3">
            <button
              className="bg-accent rounded-lg px-4 py-1.5 text-black disabled:opacity-60"
              disabled={busy}
              onClick={() => post('switch', undefined, t('move.confirmSwitch'))}
            >
              {t('move.switch')}
            </button>
            <button className="text-muted text-xs underline" disabled={busy} onClick={() => post('cancel', undefined, t('move.confirmCancel'))}>
              {t('move.cancel')}
            </button>
          </div>
        </>
      )}

      {s.phase === 'switching' && <p className="text-amber-300">⏳ {t(`move.step.${s.step ?? 'sync'}`)}</p>}

      {s.phase === 'done' && (
        <>
          <p className="text-green-400">✓ {t('move.done', { name: s.sourceName })}</p>
          {s.oldNotRenamed ? <p className="text-amber-300">{t('move.oldNotRenamed')}</p> : <p className="text-muted">{t(s.oldDisk === 'erased' ? 'move.doneHelpErased' : s.oldDisk === 'maybe' ? 'move.doneHelpMaybeErased' : 'move.doneHelp', { name: s.sourceName })}</p>}
          <button className="text-muted text-xs underline" onClick={() => post('dismiss', undefined, s.oldNotRenamed ? t('move.confirmCloseNotRenamed') : undefined)}>
            {t('settings.close')}
          </button>
        </>
      )}

      {s.phase === 'error' && (
        <>
          {s.canRetry ? (
            <>
              <p className="text-red-400">{t('move.copyStopped')}</p>
              <ErrorLines e={s.error} tone="text-muted" />
              <p className="text-muted">{t('move.retryHelp')}</p>
            </>
          ) : (
            <ErrorLines e={s.error} fallback={t('move.unexpectedStop')} />
          )}
          <div className="flex flex-wrap items-center gap-3">
            {s.canRetry && (
              <button className="bg-accent rounded-lg px-4 py-1.5 text-black disabled:opacity-60" disabled={busy} onClick={() => post('retry')}>
                {t('move.retry')}
              </button>
            )}
            <button className="text-muted text-xs underline" disabled={busy} onClick={() => post('dismiss', undefined, s.canRetry ? t('move.confirmClose') : t('move.confirmCloseCheck'))}>
              {t('settings.close')}
            </button>
          </div>
        </>
      )}

      {msg && <div className="text-xs">{msg.text ? <p className="text-red-400">{msg.text}</p> : <ErrorLines e={msg.e} fallback={t('move.failed')} />}</div>}
    </div>
  );
}

/** Home: one line while the library is being copied (the full controls are in Settings). */
export function LibraryMoveLine() {
  const { t } = useTranslation();
  const { data: s } = usePoll(() => fetch('/api/library-move').then((r) => r.json() as Promise<MoveStatus>), 10_000);
  // A copy that failed stays on Home too (it used to vanish, as if nothing had happened).
  if (!s || !['copying', 'paused', 'copied', 'switching', 'error'].includes(s.phase)) return null;
  const pct = s.totalBytes && s.copiedBytes != null ? Math.min(100, Math.round((s.copiedBytes / s.totalBytes) * 100)) : 0;
  const h = s.copiedBytes && s.totalBytes && s.rateBps && s.rateBps >= 100_000 ? (s.totalBytes - s.copiedBytes) / s.rateBps / 3600 : null;
  const eta = h == null ? null : h < 1 ? t('move.etaMin', { n: Math.max(1, Math.round(h * 60)) }) : t('move.etaHours', { n: h.toFixed(1) });
  const to = s.targetName;
  // What the line says, and how loud: something that needs the owner (a copy that stopped or waits for a
  // disk, a switch that went back) in amber; a finished copy stands out as the next thing to do.
  const waiting = s.phase === 'copying' && !!s.disksAway;
  // A copy that ended with only "some files vanished" (rsync's code 24: files renamed or replaced on the old
  // disk during days of copying) is a normal end: nothing is missing, and there is nothing to check.
  const warned = !!s.warning && !(/\(code 24\)/.test(s.warning) && !/\(code (?!24\))\d+\)/.test(s.warning));
  const trouble = s.phase === 'error' || waiting || (s.phase === 'copied' && (!!s.error || warned));
  const label =
    s.phase === 'error'
      ? t('move.homeFailed', { to })
      : waiting
        ? t('move.homeAway', { to, disk: s.away?.join(', ') || '?' })
        : s.phase === 'copied'
          ? t(s.error ? 'move.homeBack' : warned ? 'move.homeCopiedWarn' : 'move.homeCopied', { to })
          : s.phase === 'switching'
            ? t('move.homeSwitching', { to })
            : t('move.homeCopying', { to });
  const frame = trouble ? 'border-amber-500/60 text-amber-300' : s.phase === 'copied' ? 'border-accent' : 'border-line';
  return (
    <Link to="/settings#library-move" className={`bg-panel mb-4 block rounded-xl border px-3 py-2 text-xs ${frame}`}>
      <div className="flex flex-wrap items-center gap-x-2">
        <span>💽 {label}</span>
        {s.phase === 'copying' && !waiting && (
          <span className="text-muted">
            <bdi dir="ltr">{pct}%{s.rateBps != null ? ` · ${(s.rateBps / 1e6).toFixed(0)} MB/s` : ''}</bdi>
            {eta ? <> · {eta}</> : null}
          </span>
        )}
      </div>
      {s.phase !== 'switching' && s.phase !== 'error' && (
        <div className="bg-bg mt-1.5 h-1 overflow-hidden rounded-full">
          <div className="bg-accent h-full" style={{ width: `${pct}%` }} />
        </div>
      )}
    </Link>
  );
}
