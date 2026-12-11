import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, api, type EpisodeCheck, type ShowNumbering } from '../api.ts';
import { showToast } from './Toast.tsx';

/** A title inside a sentence: isolated, so Hebrew punctuation stays in place. */
const isolate = (s: string) => `\u2068${s}\u2069`;
/** An episode's number ("3×5"): left to right always (with no letter in it, a first-strong isolate turns it in Hebrew). */
const ltr = (s: string) => `\u2066${s}\u2069`;
/**
 * The small "×" at the card's top corner: the owner's "Hide" (core/src/engines/showcards.ts), kept by Core per show. A
 * refusal or no answer is said, and the card stays.
 */
function HideButton({ seriesId, card, onHidden }: { seriesId: number; card: 'numbering' | 'check'; onHidden: () => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const hide = async () => {
    setBusy(true);
    try {
      await api.showCardHide(seriesId, card);
      onHidden();
      showToast(t('cards.hidden'), { error: false });
    } catch (err) {
      showToast(t(err instanceof ApiError && err.code === 'running' ? 'cards.hideRunning' : 'cards.hideFailed'), { error: true });
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      data-card-hide={card}
      aria-label={t('cards.hide')}
      title={t('cards.hide')}
      disabled={busy}
      className="text-muted float-end -me-1 -mt-1 ms-2 inline-flex h-7 w-7 items-center justify-center rounded-md hover:text-white disabled:opacity-50"
      onClick={() => void hide()}
    >
      <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" aria-hidden="true">
        <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" fill="none" />
      </svg>
    </button>
  );
}

const openPhase = (p: string | undefined) => p === 'setting' || p === 'refreshing' || p === 'checking' || p === 'marks';

/** The jobs that may refuse "Count them the same way" (core/src/engines/showorder.ts `orderBusyOf`), by their codes. */
const JOBS: Record<string, string> = {
  library_move_running: 'libraryMove',
  move_running: 'itemsMoving',
  rename_running: 'diskRename',
  disk_erase_running: 'diskErase',
  organize_running: 'organize',
  stop_everything: 'stopEverything',
  disk_disconnected: 'diskDisconnected',
  move_preparing: 'moveMac',
  season_place_running: 'seasonPlace',
};
/** Core's refusal of "Count them the same way" (core/src/engines/showorder.ts), in words: a busy library names its job. */
const refusal = (code: string, t: (k: string, o?: Record<string, string>) => string) =>
  JOBS[code]
    ? t('numbering.libraryBusy', { job: t(`numbering.jobs.${JOBS[code]}`) })
    : t(({ busy: 'numbering.busy', plex_off: 'numbering.plexOff', not_in_plex: 'numbering.notInPlex', plex_silent: 'numbering.plexSilent', not_offered: 'numbering.notOffered', old_agent: 'numbering.oldAgent', nothing_to_restore: 'numbering.restored', viewing_now: 'numbering.watching', unknown: 'numbering.unknown' } as Record<string, string>)[code] ?? 'numbering.unknown');

/**
 * The show's card for how Plex counts its episodes against the download program: offered only when they differ, or
 * while (and after) CineHarbor changes it. Followed every 20 s while the change is on its way; when it ends, the page
 * reads its seasons again (`onChanged`): the season fix then compares with Plex's new order.
 */
export function NumberingCard({ seriesId, onChanged }: { seriesId: number; onChanged: () => void }) {
  const { t } = useTranslation();
  const [n, setN] = useState<ShowNumbering | null>(null);
  const [ask, setAsk] = useState(0);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  // The "…" of a hidden card: opened, it shows "Put back Plex's own numbering" again.
  const [more, setMore] = useState(false);
  useEffect(() => {
    let live = true;
    api.showNumbering(seriesId).then((a) => live && setN(a), () => {});
    return () => void (live = false);
  }, [seriesId, ask]);
  const running = openPhase(n?.run?.phase);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setAsk((x) => x + 1), 20_000);
    return () => clearInterval(timer);
  }, [running]);
  // Once a change ends, the seasons are read again (their sheets compare with Plex's new order).
  const [wasRunning, setWasRunning] = useState(false);
  useEffect(() => {
    if (running) setWasRunning(true);
    else if (wasRunning) {
      setWasRunning(false);
      onChanged();
    }
  }, [running, wasRunning, onChanged]);
  if (!n) return null;
  const run = n.run;
  const go = async (restore: boolean) => {
    setBusy(true);
    setNote(null);
    try {
      await api.showNumberingSet(seriesId, restore);
      showToast(t('numbering.started'), { error: false });
      setAsk((x) => x + 1);
    } catch (err) {
      setNote(refusal(err instanceof ApiError ? err.code : 'unknown', t));
    } finally {
      setBusy(false);
    }
  };
  const first = n.seasons.find((s) => s.differs);
  const lines: string[] = [];
  let tone = 'text-muted';
  if (running) lines.push(t('numbering.running'));
  else if (run?.phase === 'failed') (lines.push(t('numbering.failed')), (tone = 'text-amber-300'));
  else if (run?.phase === 'done' && run.restore) lines.push(t('numbering.restored'));
  else if (run?.phase === 'done' && run.verdict === 'differs') (lines.push(t('numbering.doneDiffers')), (tone = 'text-amber-300'));
  else if (run?.phase === 'done' && !n.differs) lines.push(t('numbering.doneSame'));
  if (!running && run?.phase === 'done' && run.marksBack) {
    const back = run.marksBack.watched + run.marksBack.unwatched + run.marksBack.progress;
    if (back) lines.push(t('numbering.marks', { n: back }));
    if (run.marksBack.failed) lines.push(t('numbering.marksFailed', { n: run.marksBack.failed }));
    if (run.marksBack.unmatched) lines.push(t('numbering.marksUnmatched', { n: run.marksBack.unmatched }));
  }
  if (!running && run?.marksPending) lines.push(t('numbering.marksPending'));
  if (!running && run?.phase === 'done' && !run.restore && run.verdict !== 'differs' && !n.differs) lines.push(t('numbering.next'));
  const offer = !running && n.plex === 'read' && n.differs && !!first;
  if (!offer && !lines.length && !n.canRestore) return null;
  const restoreButton = (
    <button data-numbering-restore className="border-line block rounded border px-3 py-1 text-xs disabled:opacity-50" disabled={busy} onClick={() => void go(true)}>
      {t('numbering.restore')}
    </button>
  );
  // Hidden by the owner (never while Plex counts again): only "Put back Plex's own numbering" stays, behind a small "…".
  if (n.hidden && !running) {
    if (!n.canRestore) return null;
    return (
      <div data-numbering="hidden" className="space-y-2 text-sm">
        {more ? (
          restoreButton
        ) : (
          <button type="button" data-numbering-more aria-label={t('cards.more')} title={t('cards.more')} className="text-muted border-line rounded border px-3 py-0.5 text-xs hover:text-white" onClick={() => setMore(true)}>
            …
          </button>
        )}
        {note && <p role="alert" className="text-amber-300">{note}</p>}
      </div>
    );
  }
  return (
    <div data-numbering={running ? 'running' : offer ? 'differs' : (run?.phase ?? 'none')} className="bg-panel border-line space-y-2 rounded-xl border p-4 text-sm">
      {!running && <HideButton seriesId={seriesId} card="numbering" onHidden={() => (setMore(false), setN({ ...n, hidden: true }))} />}
      {offer && <p className="text-amber-300">{t('numbering.differs', { season: first!.season, plex: first!.plex, engine: first!.engine })}</p>}
      {lines.map((l) => (
        <p key={l} className={tone}>{l}</p>
      ))}
      {offer && (
        <>
          <p className="text-muted text-xs">{t('numbering.note')}</p>
          <button data-numbering-go className="bg-accent rounded-lg px-4 py-1.5 font-medium text-black disabled:opacity-50" disabled={busy} onClick={() => void go(false)}>
            {busy ? '…' : t('numbering.button')}
          </button>
        </>
      )}
      {!running && n.canRestore && restoreButton}
      {note && <p role="alert" className="text-amber-300">{note}</p>}
    </div>
  );
}

/** "Check every episode": the last result (from the sweep or a tap) and a button for a check now (up to a minute). */
export function EpisodeCheckCard({ seriesId }: { seriesId: number }) {
  const { t, i18n } = useTranslation();
  const [c, setC] = useState<EpisodeCheck | null>(null);
  // Hidden by the owner (core/src/engines/showcards.ts): only the button stays, as before any check.
  const [hidden, setHidden] = useState(false);
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.episodesCheck(seriesId).then((a) => live && (setC(a.check), setHidden(!!a.hidden)), () => {});
    return () => void (live = false);
  }, [seriesId]);
  const check = async () => {
    setChecking(true);
    setNote(null);
    try {
      const a = await api.episodesCheck(seriesId, true);
      setC(a.check);
      setHidden(!!a.hidden);
    } catch {
      setNote(t('epcheck.failed'));
    } finally {
      setChecking(false);
    }
  };
  const when = c ? new Date(c.at).toLocaleString(i18n.language, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : null;
  const notRight = c?.seasons.flatMap((s) => s.items.filter((x) => x.state !== 'right')) ?? [];
  const allRight = !!c && c.seasons.length > 0 && notRight.length === 0;
  // Listed one by one: only what is wrong or shown otherwise in Plex. "Cannot tell" is only counted, in its season's line.
  const listed = notRight.filter((x) => x.state !== 'unknown');
  // One episode named otherwise in Plex, its neighbours alike: a quiet grey note (the owner's choice, 1 December 2026).
  const named = notRight.filter((x) => x.named && x.plexTitle);
  const shown = c && !hidden ? c : null;
  return (
    <div data-epcheck={!shown ? (c ? 'hidden' : 'none') : allRight ? 'right' : 'some'} className={shown || checking || note ? 'bg-panel border-line space-y-2 rounded-xl border p-4 text-sm' : 'text-sm'}>
      {shown && (
        <>
          <HideButton seriesId={seriesId} card="check" onHidden={() => setHidden(true)} />
          {shown.seasons.map((s) => (
            <p key={s.season} className={s.wrong + s.plex ? 'text-amber-300' : 'text-muted'}>
              {t(s.plex ? 'epcheck.seasonPlex' : 'epcheck.season', { n: s.season, right: s.right, wrong: s.wrong, plex: s.plex, unknown: s.unknown })}
            </p>
          ))}
          {allRight && <p className="text-green-400">{t('epcheck.allRight')}</p>}
          {listed.length > 0 && (
            <ul className="space-y-1 text-xs">
              {listed.slice(0, 40).map((x) => (
                <li key={`${x.season}-${x.number}`} className="text-amber-300">
                  {x.state === 'wrong'
                    ? t('epcheck.wrong', { n: ltr(`${x.season}×${x.number}`), title: isolate(x.title), holds: isolate(x.holds ?? '') })
                    : x.plexTitle == null
                      ? t('epcheck.plexMissing', { n: ltr(`${x.season}×${x.number}`), title: isolate(x.title) })
                      : t('epcheck.plex', { n: ltr(`${x.season}×${x.number}`), title: isolate(x.title), other: isolate(x.plexTitle) })}
                </li>
              ))}
            </ul>
          )}
          {named.length > 0 && (
            <ul className="text-muted space-y-1 text-xs" data-epcheck-named>
              {named.slice(0, 20).map((x) => (
                <li key={`n-${x.season}-${x.number}`}>{t('epcheck.named', { n: ltr(`${x.season}×${x.number}`), title: isolate(x.title), other: isolate(x.plexTitle ?? '') })}</li>
              ))}
            </ul>
          )}
          {shown.plex !== 'read' && <p className="text-muted text-xs">{t('epcheck.noPlex')}</p>}
          <p className="text-muted text-xs">{t('epcheck.when', { when })}</p>
        </>
      )}
      {checking && <p className="text-muted">{t('epcheck.checking')}</p>}
      <button data-epcheck-go className="border-line rounded border px-3 py-1 text-xs disabled:opacity-50" disabled={checking} onClick={() => void check()}>
        {c ? t('epcheck.again') : t('epcheck.button')}
      </button>
      {note && <p role="alert" className="text-amber-300">{note}</p>}
    </div>
  );
}
