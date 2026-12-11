import { Link } from 'react-router-dom';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { usePoll } from '../hooks.ts';
import { askConfirm } from './ConfirmDialog.tsx';
import { isolate } from '../diskguards.ts';

/** Core's own move-all, or its cancel ("bring everything back"), as GET /api/library-disks sends it (`moveAll`). */
export interface MoveAllView {
  id: string;
  mode: 'move' | 'back';
  from: string;
  to: string;
  fromName: string;
  toName: string;
  stage: 'stopping' | 'repoint' | 'moving' | 'checking' | 'done';
  paused: boolean;
  total: number;
  done: number;
  failed: number;
  failedTitles?: string[];
  current: { kind: 'movie' | 'tv'; id: number; title: string; phase: string } | null;
  etaMs: number | null;
  blocked: string | null;
  waitingForEngine?: string | null;
  duplicates: number;
  duplicatesPrivate: number;
  kept: number;
  end: { titlesOnNew: number; mediaOnNew: number; missingWithFile: number } | null;
  allBack: boolean;
}
/** When Core finds titles left on another disk by a move that did not finish: "Cancel the move and bring everything back". */
export interface MoveBackOffer {
  from: string;
  to: string;
  fromName: string;
  toName: string;
}

/** The time left, in the words of the library move's own line. */
export function etaWords(t: TFunction, ms: number | null): string | null {
  if (!ms || ms < 0) return null;
  const h = ms / 3_600_000;
  return h < 1 ? t('move.etaMin', { n: Math.max(1, Math.round(h * 60)) }) : t('move.etaHours', { n: h < 10 ? h.toFixed(1) : Math.round(h) });
}

/** Why nothing moves right now, in plain words (null: it moves). */
export function waitKey(m: Pick<MoveAllView, 'blocked' | 'paused' | 'stage'>): string | null {
  if (m.paused) return 'disks.run.paused';
  if (m.stage === 'stopping') return 'disks.run.stopping';
  const b = m.blocked ?? '';
  if (!b) return null;
  if (b === 'viewing') return 'disks.run.waitViewing';
  if (/^disk_/.test(b)) return 'disks.run.waitDisk';
  if (b === 'not_enough_space') return 'disks.run.waitSpace';
  if (b === 'cannot_tell_playing') return 'disks.run.waitPlaying';
  if (b === 'waiting_for_engine') return 'disks.run.waitEngineMove';
  if (/engine/.test(b) || b === 'torrents_not_known') return 'disks.run.waitEngine';
  return null;
}

/** The headline of a run: how far it is. */
export function headline(t: TFunction, m: MoveAllView): string {
  const to = isolate(m.toName);
  const from = isolate(m.fromName);
  if (m.stage === 'done') {
    if (m.mode === 'move') return t('disks.run.doneMove', { n: m.done, m: m.total, to });
    // Never "everything is back" while a title was left as it was: how many, and Try again.
    if (m.failed > 0) return t('disks.run.backLeft', { to, n: m.failed });
    return m.allBack ? t('disks.run.allBack', { to, from }) : t('disks.run.notAllBack', { from, a: m.end?.titlesOnNew ?? '?', b: m.end?.mediaOnNew ?? '?' });
  }
  if (m.stage === 'repoint') return t('disks.run.repoint');
  if (m.stage === 'checking') return t('disks.run.checking');
  return t(m.mode === 'back' ? 'disks.run.back' : 'disks.run.moving', { to, n: m.done, m: m.total });
}

async function post(path: string, body?: unknown): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`/api/library-disks/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }).catch(() => null);
  const b = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
  return { ok: !!res?.ok, error: res?.ok ? undefined : !res || (res.status >= 500 && !b?.error) ? 'not_answered' : (b?.error ?? 'failed') };
}

/**
 * The library disks card's part for a move-all: "N of M moved, now: <title>", the time left, why it waits, Pause /
 * Resume, and "Cancel the move and bring everything back" (also offered when Core finds titles left on another disk by
 * a move that did not finish). A cancel says "N of M back on the original disk", and at its end whether everything is
 * back and the disk can be removed from the library (it never removes it by itself).
 */
export default function MoveAllCard({ run, offer, onChange, say }: { run: MoveAllView | null | undefined; offer: MoveBackOffer | null | undefined; onChange: () => void; say: (error?: string) => { text: string } }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!run && !offer) return null;
  const act = async (path: string, body?: unknown, confirmText?: string) => {
    if (confirmText && !(await askConfirm(confirmText))) return;
    setBusy(true);
    setError(null);
    const r = await post(path, body);
    if (!r.ok) setError(say(r.error).text);
    setBusy(false);
    onChange();
  };
  const cancelQ = (o: { from: string; to: string; fromName: string; toName: string }) => t('disks.run.confirmCancel', { to: isolate(o.toName), from: isolate(o.fromName) });
  const going = run && run.stage !== 'done';
  const wait = run && going ? waitKey(run) : null;
  const eta = run && going && run.stage === 'moving' && !run.paused ? etaWords(t, run.etaMs) : null;
  const ended = run && !going;
  const frame = ended ? ((run.mode === 'back' && !run.allBack) || run.failed > 0 ? 'border-amber-500/60' : 'border-green-500/50') : 'border-sky-500/40';
  return (
    <div className={`space-y-2 rounded-lg border p-3 ${run ? frame : 'border-amber-500/60'}`} data-move-all={run ? run.mode : 'offer'}>
      {run && (
        <>
          <p className={ended && ((run.mode === 'back' && !run.allBack) || run.failed > 0) ? 'text-amber-300' : ''}>
            {going ? '⏳ ' : ended && !run.failed && (run.mode === 'move' || run.allBack) ? '✓ ' : ''}
            {headline(t, run)}
            {eta && <span className="text-muted"> · {eta}</span>}
          </p>
          {going && run.current && run.stage === 'moving' && (
            <p className="text-muted text-xs">
              {t('disks.run.now', { title: '' })}
              <bdi dir="auto">{run.current.title}</bdi>
            </p>
          )}
          {wait && <p className="text-xs text-amber-300">{t(wait, { to: isolate(run.toName) })}</p>}
          {going && <p className="text-muted text-xs">{t('disks.run.help')}</p>}
          {run.duplicates > 0 && <p className="text-muted text-xs">{t('disks.run.dups', { n: run.duplicates, h: run.duplicatesPrivate })}</p>}
          {run.kept > 0 && <p className="text-muted text-xs">{t('disks.run.kept', { n: run.kept })}</p>}
          {run.failed > 0 && (
            <p className="text-xs text-amber-300">
              {t('disks.run.failed', { n: run.failed })}{' '}
              <bdi dir="auto" className="text-muted">
                {(run.failedTitles ?? []).slice(0, 5).join(', ')}
                {(run.failedTitles ?? []).length > 5 ? '…' : ''}
              </bdi>
            </p>
          )}
          <div className="flex flex-wrap gap-2 text-xs">
            {going && run.stage !== 'stopping' && (
              <button className="border-line rounded-lg border px-3 py-1 disabled:opacity-50" disabled={busy} onClick={() => act('move-all/pause', { paused: !run.paused })}>
                {run.paused ? `▶ ${t('disks.run.resume')}` : `⏸ ${t('disks.run.pause')}`}
              </button>
            )}
            {going && run.mode === 'move' && (
              <button
                className="rounded-lg border border-amber-500/60 px-3 py-1 text-amber-300 disabled:opacity-50"
                disabled={busy}
                onClick={() => act('move-all/cancel', undefined, cancelQ({ from: run.to, to: run.from, fromName: run.toName, toName: run.fromName }))}
              >
                {t('disks.run.cancel')}
              </button>
            )}
            {ended && run.failed > 0 && (
              <button className="bg-accent rounded-lg px-3 py-1 font-medium text-black disabled:opacity-50" disabled={busy} onClick={() => act('move-all/retry')}>
                {t('disks.run.tryAgain')}
              </button>
            )}
            {ended && (
              <button className="border-line rounded-lg border px-3 py-1 disabled:opacity-50" disabled={busy} onClick={() => act('move-all/close')}>
                {t('disks.run.ok')}
              </button>
            )}
          </div>
        </>
      )}
      {offer && (!run || ended) && (
        <>
          <p className="text-amber-300">{t('disks.run.offer', { from: isolate(offer.fromName) })}</p>
          <button className="bg-accent rounded-lg px-4 py-1.5 text-sm font-medium text-black disabled:opacity-50" disabled={busy} onClick={() => act('move-all/cancel', undefined, cancelQ(offer))}>
            {t('disks.run.cancel')}
          </button>
        </>
      )}
      {error && <p className="text-xs text-red-400">{error}</p>}
    </div>
  );
}

/** Home's line while a move-all or its cancel runs (or just ended): how far it is, and a link to the card. */
export function MoveAllLine() {
  const { t } = useTranslation();
  const { data } = usePoll(() => fetch('/api/library-disks/move-all').then((r) => (r.ok ? (r.json() as Promise<{ moveAll: MoveAllView | null }>) : Promise.reject(new Error(String(r.status))))), 15_000);
  const m = data?.moveAll;
  if (!m) return null;
  const going = m.stage !== 'done';
  const wait = going ? waitKey(m) : null;
  const eta = going && m.stage === 'moving' && !m.paused ? etaWords(t, m.etaMs) : null;
  const trouble = (!going && m.mode === 'back' && !m.allBack) || m.failed > 0;
  return (
    <Link to="/settings#library-disks" className={`bg-panel mb-4 block rounded-xl border px-3 py-2 text-xs ${trouble ? 'border-amber-500/60 text-amber-300' : 'border-line'}`} data-move-all-line>
      <span>💽 {headline(t, m)}</span>
      {eta && <span className="text-muted"> · {eta}</span>}
      {wait && <span className="text-muted block">{t(wait, { to: isolate(m.toName) })}</span>}
      {m.duplicates > 0 && <span className="text-muted block">{t('disks.run.dups', { n: m.duplicates, h: m.duplicatesPrivate })}</span>}
      {going && m.mode === 'move' && m.total > 0 && (
        <div className="bg-bg mt-1.5 h-1 overflow-hidden rounded-full">
          <div className="bg-accent h-full" style={{ width: `${Math.round((m.done / m.total) * 100)}%` }} />
        </div>
      )}
    </Link>
  );
}
