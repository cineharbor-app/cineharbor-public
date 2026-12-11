import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, failReason, formatBytes, isNoAnswer, type CleanupSuggestion } from '../api.ts';
import { RawWords } from './LibraryDisksPanel.tsx';
import { usePoll } from '../hooks.ts';
import { spaceWords } from '../diskguards.ts';
import { askConfirm } from './ConfirmDialog.tsx';
import WaitingForViewing from './WaitingForViewing.tsx';
import { waitingIdsOf, waitingKey, waitingTitles, type WaitReason } from '../viewing.ts';

/** Why a title was not removed (the server's error codes that have their own words). */
export const CLEANUP_ERRORS = ['outside_library', 'disk_not_connected', 'folder_not_found', 'folder_not_moved', 'move_running', 'delete_unconfirmed'] as const;

/** Free space + Plex-based cleanup suggestions (nothing is selected or removed without the user). */
/** Stands for a value while a sentence is cut around it. */
const SPLIT = String.fromCharCode(1);

export default function CleanupPanel() {
  const { t, i18n } = useTranslation();
  const { data: space, reload: reloadSpace } = usePoll(api.cleanupSpace, 60_000);
  const [list, setList] = useState<CleanupSuggestion[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A removal is running: a second tap would send the same titles again. */
  const [applying, setApplying] = useState(false);
  /** Titles the last removal left in place, with why (the screen must not look as if they were removed). */
  const [notRemoved, setNotRemoved] = useState<{ key: string; title: string; why: string; raw: boolean }[]>([]);
  const key = (s: CleanupSuggestion) => `${s.kind}:${s.id}`;
  // Moving to the Trash tapped while somebody watches: nothing moved yet, it is done by itself after the viewing.
  const [held, setHeld] = useState<string[]>([]);
  const [heldTick, setHeldTick] = useState(0);
  // The titles a waiting cleanup will move (from every tap folded into it): shown as waiting, not offered again,
  // each with the reason of the entry that holds it.
  const [waitingNow, setWaitingNow] = useState<Map<string, WaitReason>>(new Map());

  const load = async () => {
    setLoading(true);
    setError(null);
    setNotRemoved([]);
    try {
      setList(await api.cleanupSuggestions());
      setSelected(new Set());
    } catch (e) {
      // Our own words: away from home this used to read "TypeError: Failed to fetch".
      setError(String(e).includes('plex_not_connected') ? t('cleanup.needPlex') : t('cleanup.loadFailed', { reason: isNoAnswer(e) ? t('failure.unreachable') : failReason(t, e) }));
    } finally {
      setLoading(false);
    }
  };

  const chosen = (list ?? []).filter((s) => selected.has(key(s)) && !waitingNow.has(key(s)));
  const total = chosen.reduce((a, s) => a + s.size, 0);

  const apply = async () => {
    if (applying) return;
    if (!(await askConfirm(t('cleanup.confirm', { n: chosen.length, size: formatBytes(total) }), { danger: true }))) return;
    const asked = chosen;
    setApplying(true);
    let r: Awaited<ReturnType<typeof api.cleanupApply>> | null = null;
    let noAnswer = false;
    try {
      r = await api.cleanupApply(asked.map((s) => ({ kind: s.kind, id: s.id })));
    } catch {
      // The answer was lost (a cut connection, or the removal took longer than the connection allows).
      // It says nothing about what was done: the removal may still be running on the Mac.
      noAnswer = true;
    } finally {
      setApplying(false);
    }
    // Also after a lost answer: whatever was removed is no longer in the fresh list.
    await load();
    reloadSpace();
    if (noAnswer) setError(t('cleanup.failed'));
    const waiting = waitingIdsOf(r);
    if (waiting.length) (setHeld(waiting), setHeldTick((x) => x + 1));
    setNotRemoved(
      (r?.results ?? [])
        .filter((x) => !x.ok)
        .map((x) => {
          const s = asked.find((c) => c.id === x.id && (!x.kind || c.kind === x.kind));
          const known = !!x.error && (CLEANUP_ERRORS as readonly string[]).includes(x.error);
          return { key: `${x.kind ?? s?.kind}:${x.id}`, title: s?.title ?? String(x.id), why: known ? t(`cleanup.errors.${x.error as (typeof CLEANUP_ERRORS)[number]}`) : (x.error ?? ''), raw: !known };
        }),
    );
  };

  const words = spaceWords(space);
  // The sentence around its figure (the figure and the names are elements of their own, isolated from the Hebrew).
  const around = (key: string, name: string) => t(key, { [name]: SPLIT }).split(SPLIT);
  const mainWords = around('cleanup.freeMain', 'free');
  const otherWords = around('cleanup.freeOthers', 'list');

  return (
    <div className="bg-panel border-line space-y-3 rounded-xl border p-4 text-sm">
      {space?.free != null &&
        (words.others.length ? (
          // The library sits on more than one disk: the figure is the main disk's, the others on a quiet line.
          <>
            <p>
              {mainWords[0]}
              <bdi dir="ltr" className="font-medium whitespace-nowrap">{formatBytes(space.free)}</bdi>
              {mainWords[1]}
            </p>
            <p className="text-muted text-xs">
              {otherWords[0]}
              {words.others.map((d, i) => (
                // A disk and its figure stay together when the line wraps.
                <span key={`${d.name}:${i}`}>
                  {i > 0 && ' · '}
                  <span className="inline-block">
                    <bdi>{d.name}</bdi> <bdi dir="ltr">{formatBytes(d.free)}</bdi>
                  </span>
                </span>
              ))}
              {otherWords[1]}
            </p>
          </>
        ) : (
          <p>
            {t('cleanup.free')}: <bdi dir="ltr" className="font-medium">{formatBytes(space.free)}</bdi>
          </p>
        ))}
      <p className="text-muted">{t('cleanup.explain')}</p>
      <button className="border-line rounded-lg border px-4 py-1.5 disabled:opacity-50" disabled={loading} onClick={load}>
        {loading ? t('common.loading') : t('cleanup.show')}
      </button>
      {error && <p className="text-red-400">{error}</p>}
      <WaitingForViewing
        textKey="cleanup.viewingWaiting"
        match={(w) => w.job === 'cleanup'}
        known={held}
        tick={heldTick}
        detail={(w) => (w.n ? t(w.n === 1 ? 'viewing.job.oneTitle' : 'viewing.job.titles', { n: w.n }) : null)}
        onChange={() => list && void load()}
        onShown={(rows) => setWaitingNow(new Map(rows.flatMap(({ entry, reason }) => [...waitingTitles([entry])].map((k) => [k, reason] as const))))}
      />
      {notRemoved.length > 0 && (
        <div className="space-y-1 text-amber-400">
          <p>{t('cleanup.notRemoved')}</p>
          <ul className="space-y-0.5">
            {notRemoved.map((x) => (
              <li key={x.key} className="break-words">
                <bdi>{x.title}</bdi>
                {' — '}
                {x.raw ? (
                  <>
                    {t('cleanup.errors.other')}
                    <RawWords text={x.why} />
                  </>
                ) : (
                  x.why
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {list && list.length === 0 && <p className="text-green-400">✓ {t('cleanup.none')}</p>}
      {list && list.length > 0 && (
        <>
          <ul className="space-y-1.5">
            {list.map((s) => {
              const waits = waitingNow.get(key(s));
              return (
                <li key={key(s)} className={`flex items-center gap-3 rounded-lg border p-2 ${waits ? 'border-sky-500/40' : 'border-line'}`}>
                  {/* Already in the cleanup that waits: it cannot be chosen a second time. */}
                  <input
                    type="checkbox"
                    checked={!!waits || selected.has(key(s))}
                    disabled={!!waits}
                    aria-label={waits ? t(waitingKey(waits, 'cleanup.waitsViewing')) : undefined}
                    onChange={(e) => {
                      const n = new Set(selected);
                      e.target.checked ? n.add(key(s)) : n.delete(key(s));
                      setSelected(n);
                    }}
                  />
                  {s.poster ? <img src={s.poster} alt="" loading="lazy" className="h-12 w-8 shrink-0 rounded object-cover" /> : <div className="bg-line h-12 w-8 shrink-0 rounded" />}
                  <div className="min-w-0 flex-1">
                    {/* Written in the title's own direction: an English title in the Hebrew page keeps its start and
                        is cut at its end; two lines on a phone, so it can be recognised before ticking it. Only as wide
                        as it needs, so a short one still sits on the page's side (right in Hebrew), like the date under it. */}
                    <div dir="auto" className="line-clamp-2 w-fit max-w-full font-medium break-words" title={s.title}>
                      {s.title} {s.year ? <span className="text-muted font-normal">({s.year})</span> : null}
                    </div>
                    <div className="text-muted text-xs">
                      {s.reason === 'watched_long_ago'
                        ? t('cleanup.watched', { when: s.lastViewed ? new Date(s.lastViewed).toLocaleDateString(i18n.language) : '' })
                        : t('cleanup.never', { when: s.added ? new Date(s.added).toLocaleDateString(i18n.language) : '' })}
                    </div>
                    {waits && <div className="text-xs text-sky-300">⏳ {t(waitingKey(waits, 'cleanup.waitsViewing'))}</div>}
                  </div>
                  <bdi dir="ltr" className="text-muted shrink-0 text-xs">{formatBytes(s.size)}</bdi>
                </li>
              );
            })}
          </ul>
          <div className="flex items-center gap-3">
            <span>{t('cleanup.selected', { n: chosen.length, size: formatBytes(total) })}</span>
            <button className="ms-auto rounded-lg bg-red-500/80 px-4 py-1.5 font-medium text-white disabled:opacity-40" disabled={!chosen.length || applying} onClick={apply}>
              {applying ? t('cleanup.applying') : t('cleanup.apply')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
