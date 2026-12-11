import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';
import { askConfirm } from './ConfirmDialog.tsx';
import { disksPost, errParts, RawWords, size, type DisksState } from './LibraryDisksPanel.tsx';
import WaitingForViewing from './WaitingForViewing.tsx';
import MoveWaitLine, { isolated, type MoveWaitView } from './MoveWaitLine.tsx';

/** A title's place in Core's move-all queue, as GET /api/library-disks/item sends it (`moveAll`). */
export type MovePlace = { n: number; of: number; to: string; toName: string; mode: 'move' | 'back'; now: boolean };
/** "In the library — being moved to <disk> (n of M)", or "brought back" in a cancel. */
export const movePlaceWords = (t: (k: string, o?: Record<string, unknown>) => string, p: MovePlace) =>
  t(p.mode === 'back' ? 'disks.run.inLibraryBack' : 'disks.run.inLibrary', { to: isolated(p.toName), n: p.n, m: p.of });

/** Which library disk a movie/show is on, and moving it to another one. Shown only with more than one disk. */
export default function DiskPlacement({ kind, id }: { kind: 'movie' | 'tv'; id: number }) {
  const { t } = useTranslation();
  // `tick`: this page's own move tap (the waiting line's "a new tap": what it said is old news). `reload`: the
  // disks asked again after a tap on the waiting line's own buttons, whose answer it keeps on the screen.
  const [tick, setTick] = useState(0);
  const [reload, setReload] = useState(0);
  const { data: all } = usePoll(() => fetch('/api/library-disks').then((r) => r.json() as Promise<DisksState>), 30_000, [tick, reload]);
  const { data: me } = usePoll(
    () =>
      // A refusal or "not answering" is not an answer about the title: it throws, and the last good one stays.
      fetch(`/api/library-disks/item?kind=${kind}&id=${id}`).then(
        (r) =>
          (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))) as Promise<{
            disk: string | null;
            moving: boolean;
            bytes: number;
            /** A move of it that waits until its viewing ends; how the last such wait ended (an older Core sends neither). */
            waiting?: (MoveWaitView & { to: string }) | null;
            waitEnded?: { outcome: 'started' | 'expired' | 'gone' | 'failed' | 'cancelled'; to: string; error?: string } | null;
            /** In Core's move-all queue (or its cancel): which of how many, and to which disk (an older Core sends none). */
            moveAll?: MovePlace | null;
          }>,
      ),
    15_000,
    [kind, id, tick, reload],
  );
  // What Core would refuse a move for, known beforehand: the library copy to another disk, and "Stop everything".
  const { data: libMove } = usePoll(() => fetch('/api/library-move').then((r) => r.json() as Promise<{ phase?: string; totalBytes?: number; copiedBytes?: number; rateBps?: number }>), 60_000);
  const { data: quiet } = usePoll(() => fetch('/api/quiet-all').then((r) => r.json() as Promise<{ phase?: string }>), 60_000);
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; detail?: string } | null>(null);
  // A move tapped while somebody watches waits for the end of the viewing. Meanwhile no other disk is offered:
  // a second, different move of the same item would run after it. "Don't start it" comes first.
  const [held, setHeld] = useState<string[]>([]);
  const [waiting, setWaiting] = useState(0);

  if (!all?.disks || !me || all.disks.length < 2) return null;
  const here = all.disks.find((d) => d.slug === me.disk);
  const others = all.disks.filter((d) => d.slug !== me.disk && d.mounted);
  // Unplugged: say so, and offer no move (Core would refuse it after the confirmation).
  const away = !!here && !here.mounted;
  // A move of it that waits for its viewing: no other disk is offered meanwhile (Core would refuse it: move_waiting).
  const titleWait = me.waiting ?? null;
  // How the last wait ended, said plainly when it did not move (a started one shows as "Moving…" or as its new disk).
  const ended = !titleWait && !me.moving && me.waitEnded && ['expired', 'gone', 'failed'].includes(me.waitEnded.outcome) ? me.waitEnded : null;
  const endedTo = ended ? isolated(all.disks.find((d) => d.slug === ended.to)?.name ?? ended.to) : '';
  const copying = ['copying', 'copied', 'switching'].includes(libMove?.phase ?? '');
  const copyLeft = (() => {
    if (!copying || !libMove?.rateBps || !libMove.totalBytes || libMove.copiedBytes == null) return null;
    const h = (libMove.totalBytes - libMove.copiedBytes) / libMove.rateBps / 3600;
    return h < 1 ? t('move.etaMin', { n: Math.max(1, Math.round(h * 60)) }) : t('move.etaHours', { n: Math.round(h) });
  })();
  // Core keeps 30 GB free on a disk after any move (it must never fill up), and counts what other moves are
  // still bringing to it, so a disk is offered only when all of that fits; otherwise Core refuses after the confirmation.
  const KEEP_FREE = 30e9;
  const coming = (slug: string) => (all.moves ?? []).filter((m) => !m.finishedAt && m.to === slug).reduce((n, m) => n + m.bytes, 0);
  const noRoom = (d: { slug: string; freeBytes: number }) => me.bytes + coming(d.slug) + KEEP_FREE > d.freeBytes;
  const blocked = copying
    ? `${t('placement.afterLibraryMove')}${copyLeft ? ` (${copyLeft})` : ''}`
    : quiet?.phase && !['idle', 'starting'].includes(quiet.phase)
      ? t('placement.stopEverything')
      : null;

  const move = async () => {
    const target = all.disks.find((d) => d.slug === to);
    if (!target || !(await askConfirm(t('disks.confirmMoveOne', { to: target.name, size: size(me.bytes) })))) return;
    setBusy(true);
    setError(null);
    // The ids of this tap only: an older tap's must not come back as this one's while the list catches up.
    setHeld([]);
    try {
      const r = await disksPost('move', { kind, ids: [id], to });
      // Our own sentence; an engine's or macOS's words go on their own line under it, not inside the sentence.
      if (!r.ok) setError(errParts(t, r.error));
      // A title that plays now: Core saved the move as waiting; the item's answer, read again below, shows it.
      setHeld(r.waiting);
    } catch {
      // The connection dropped (no answer to read): the button must not stay stuck at "…" until the page is left.
      setError({ text: t('placement.noAnswer') });
    }
    setBusy(false);
    setTick((x) => x + 1);
  };

  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-muted">{t('disks.onDisk')}</span>
      <bdi className="font-medium">{here?.name ?? '?'}</bdi>
      {away ? (
        <span className="text-amber-300">— {t('placement.disconnected')}</span>
      ) : me.moveAll ? (
        // Waiting in the move's queue or being moved now: still in the library, playable where it is.
        <span className="text-sky-300" data-move-place>
          ⏳ {movePlaceWords(t, me.moveAll)}
        </span>
      ) : me.moving ? (
        <span className="text-sky-300">⏳ {t('disks.movingThis')}</span>
      ) : (
        others.length > 0 &&
        !waiting &&
        !titleWait && (
          // Kept on one line: the button never wraps away from its list.
          <span className="flex max-w-full min-w-0 items-center gap-2">
            <select className="bg-bg border-line min-w-0 rounded-lg border px-2 py-1 text-xs disabled:opacity-50" value={to} disabled={!!blocked} onChange={(e) => setTo(e.target.value)} aria-label={t('disks.moveTo')}>
              <option value="">{t('disks.moveTo')}</option>
              {others.map((d) => (
                // A disk without room for it cannot be chosen (see noRoom above).
                <option key={d.slug} value={d.slug} disabled={noRoom(d)}>
                  {d.name} ({noRoom(d) ? t('placement.noRoom') : `${size(d.freeBytes)} ${t('common.free')}`})
                </option>
              ))}
            </select>
            <button className="border-accent text-accent shrink-0 rounded-lg border px-3 py-1 text-xs disabled:opacity-50" disabled={!to || busy || !!blocked} onClick={move}>
              {busy ? '…' : t('disks.move')}
            </button>
          </span>
        )
      )}
      {titleWait && (
        <div className="basis-full">
          <MoveWaitLine wait={titleWait} onDone={() => setReload((x) => x + 1)} />
        </div>
      )}
      {ended && (
        <span className={`basis-full text-xs ${ended.outcome === 'failed' ? 'text-red-400' : 'text-amber-300'}`}>
          {ended.outcome === 'expired' ? t('placement.waitExpired', { to: endedTo }) : ended.outcome === 'gone' ? t('placement.waitGone', { to: endedTo }) : `${t('placement.waitFailed', { to: endedTo })} ${errParts(t, ended.error).text}`}
          {ended.outcome === 'failed' && <RawWords text={errParts(t, ended.error).detail} />}
        </span>
      )}
      <div className="basis-full empty:hidden">
        <WaitingForViewing
          textKey="disks.moveWaitsViewing"
          match={(w) => w.job === 'move' && w.kind === kind && !!w.ids?.includes(id)}
          known={held}
          tick={tick}
          onChange={() => setReload((x) => x + 1)}
          onCount={setWaiting}
        />
      </div>
      {blocked && !away && !me.moving && !me.moveAll && !waiting && !titleWait && others.length > 0 && <span className="basis-full text-xs text-amber-300">{blocked}</span>}
      {error && (
        <span className="basis-full text-xs text-red-400">
          {error.text}
          <RawWords text={error.detail} />
        </span>
      )}
    </div>
  );
}
