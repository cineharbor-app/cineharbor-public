import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, api, formatBytes, type AsideFile, type PlaceFile, type PlaceProposal, type ShiftedSeasons } from '../api.ts';
import { episodesText, placePaths, replacesWords, runLineShown } from '../homecard.ts';
import { waitLines, waitToast, type SeasonWaitView } from '../seasonwait.ts';
import Sheet, { useSheetClose } from './Sheet.tsx';
import { showToast } from './Toast.tsx';
import { ownFailureKey } from '../failwords.ts';

/** Core's refusal of the OK, in words (routes/manualimport.ts, the same refusals as "Add to the library"). */
const refusalKey = (code: string) =>
  ({
    busy: 'manualImport.busy',
    changed: 'manualImport.changed',
    unknown: 'manualImport.unknown',
    refused: 'manualImport.refusedAll',
    no_title: 'manualImport.noTitle',
    no_files: 'manualImport.noFiles',
    // The library's own files (core/src/engines/placeseason.ts).
    disk_away: 'place.season.diskAway',
    disk_unread: 'place.season.diskUnread',
    move_failed: 'place.season.moveFailed',
    viewing_now: 'place.season.watching',
    plex_unknown: 'place.season.plexUnknown',
    engine_busy: 'place.season.engineBusy',
    not_free: 'place.season.asideNotFree',
    two_names: 'place.season.asideTwoNames',
    gone: 'place.season.asideGone',
    not_aside: 'place.season.asideNotAside',
    plex_other: 'place.season.asidePlexOther',
    same_quality: 'place.season.asideSameQuality',
    told_other: 'place.season.asideToldOther',
    no_file: 'place.season.asideNoFile',
    not_told: 'place.season.asideNotTold',
    no_single_title: 'place.season.asideNoTitle',
    // A season's OK waiting for the download program (core/src/engines/seasonwait.ts).
    waiting_other: 'place.season.wait.other',
    starting: 'place.season.wait.tooLate',
  })[code] ?? (/_running$|^engines_|^stop_everything$|^disk_disconnected$/.test(code) ? 'place.season.libraryBusy' : 'manualImport.refusedAll');

/** A failed OK in words: CineHarbor's own failure as what it is (failwords.ts), a refusal in its own words. */
const failureKey = (err: unknown) => ownFailureKey(err instanceof ApiError ? err.status : null) ?? refusalKey((err as ApiError).code);

/** A quality ("HDTV-1080p") inside a sentence: isolated, so Hebrew punctuation stays in place. */
const isolate = (q: string) => `\u2068${q}\u2069`;

/** What the sheet sends: the pack's files (Home, or a season whose pack is still in the queue), or the library's own. */
type Send = {
  library: boolean;
  go: (paths: string[]) => Promise<{ files?: number; already?: true; gone?: true; waiting?: SeasonWaitView }>;
  /** The library's sheet: the files ticked to be set aside, and the tick (the sheet is asked again with it). */
  aside?: { ticked: string[]; toggle: (path: string) => void; loading: boolean };
  /** The library's sheet: the episodes ticked to bring from a download (`key` each). */
  bring?: { ticked: string[]; toggle: (key: string) => void };
};

/**
 * "Put each file in its own episode" on the card of a pack numbered otherwise than the library: a sheet with each file,
 * the episode its title names, and what it replaces there; one OK sends exactly the files Core said it would send.
 */
export default function PlaceByTitle({ hash, name, onDone }: { hash: string; name: string; onDone: () => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(0);
  return (
    <>
      <button data-place-by-title className="bg-accent mt-2 rounded px-2 py-0.5 text-xs text-black" onClick={() => setOpen((n) => n + 1)}>
        {t('place.button')}
      </button>
      {open > 0 && <PlaceSheet key={open} hash={hash} name={name} onClose={() => setOpen(0)} onDone={onDone} />}
    </>
  );
}

function PlaceSheet({ hash, name, onClose, onDone }: { hash: string; name: string; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const [p, setP] = useState<PlaceProposal | null>(null);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.placeProposal(hash).then(
      (a) => live && (a.ok ? setP(a.proposal) : setNote(t(a.why === 'gone' ? 'manualImport.gone' : a.why === 'no_title' ? 'manualImport.noTitle' : a.why === 'no_files' ? 'manualImport.noFiles' : 'manualImport.unknown'))),
      () => live && setNote(t('manualImport.unknown')),
    );
    return () => void (live = false);
  }, [hash, t]);
  return (
    <Sheet id="place-by-title" title={t('place.title', { name })} note={note} onClose={onClose}>
      {!p && !note && <li className="text-muted px-4 py-3 text-sm">{t('place.loading')}</li>}
      {p && <Lines p={p} onDone={onDone} send={{ library: false, go: (paths) => api.placeConfirm(hash, paths) }} />}
    </Sheet>
  );
}

/**
 * The same, on the show's page, for a season the check of shifted seasons names: a small action on the season, and the
 * line of the last run there (core/src/engines/placeseason.ts). The sheet is the season's pack when it is still in the
 * download program's queue, else the library's own files, moved on their disk.
 */
export function PlaceSeason({ seriesId, season, name, run, wait, partly, flagged, onDone }: { seriesId: number; season: number; name: string; run: ShiftedSeasons['runs'][number] | null; wait?: SeasonWaitView | null; partly?: NonNullable<ShiftedSeasons['partly']>[number] | null; flagged: boolean; onDone: () => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(0);
  // An OK waiting for the download program counts as on its way: the files go by themselves, nothing is offered again.
  const onTheWay = (run && (run.phase === 'moving' || run.phase === 'sending' || run.phase === 'sent')) || (!!wait && wait.phase !== 'ended');
  return (
    <div data-place-season={season} className="border-line border-t px-4 py-3 text-sm">
      {wait && <WaitLine seriesId={seriesId} wait={wait} onDone={onDone} />}
      {/* A download's files that did not all come in (Home's card says the same): how many did, which did not, and the way to try again. */}
      {partly && !onTheWay && (
        <div data-place-partly className="mb-2 text-amber-300">
          {t('verdict.need.packNumberingPartly', { n: partly.placed, m: partly.of, k: partly.names.length })}
          <div dir="ltr" className="border-line my-1 rounded border px-2 py-1 text-start text-xs break-all">
            {partly.names.map((n) => <div key={n}>{n}</div>)}
          </div>
          {t('place.season.partlyRetry', { button: t(flagged ? 'place.season.button' : 'place.season.check') })}
        </div>
      )}
      {run && runLineShown(run, { flagged, onTheWay: !!onTheWay }) && <p data-place-run={run.phase} className={run.held ? 'text-amber-300' : 'text-muted'}>{runWords({ ...run, files: run.files || (run.bring?.length ?? 0) }, t)}</p>}
      {run && !onTheWay && !!run.bring?.some((b) => b.end === 'placed') && <p className="text-muted">{t('place.season.bringDone', { n: run.bring.filter((b) => b.end === 'placed').length })}</p>}
      {run && !onTheWay && !!run.bring?.some((b) => b.end && b.end !== 'placed') && <p className="text-amber-300">{t('place.season.bringNot', { n: run.bring.filter((b) => b.end && b.end !== 'placed').length })}</p>}
      {run && !onTheWay && !!run.aside?.length && <p className="text-muted mt-2 text-xs">{t('place.season.asideTitle')}</p>}
      {run && !onTheWay && run.aside?.map((a) => <AsideLine key={`${a.at ?? run.at}/${a.fileId}`} seriesId={seriesId} season={season} at={run.at} file={a} onDone={onDone} />)}
      {flagged && !onTheWay && <p className="text-amber-300">{t('place.season.flagged')}</p>}
      {flagged && !onTheWay && (
        <button data-place-by-title className="bg-accent mt-2 rounded px-2 py-0.5 text-xs text-black" onClick={() => setOpen((n) => n + 1)}>
          {t('place.season.button')}
        </button>
      )}
      {/* Any season (Nov 29: a season the check could not tell had no way in at all): the sheet itself decides what may move. */}
      {!flagged && !onTheWay && (
        <button data-place-check className="text-muted text-xs underline" onClick={() => setOpen((n) => n + 1)}>
          {t('place.season.check')}
        </button>
      )}
      {open > 0 && <SeasonSheet key={open} seriesId={seriesId} season={season} name={name} onClose={() => setOpen(0)} onDone={onDone} />}
    </div>
  );
}

/** The season's OK that waits for the download program: what for and until when, "Do not wait"; or how it ended. */
function WaitLine({ seriesId, wait, onDone }: { seriesId: number; wait: SeasonWaitView; onDone: () => void }) {
  const { t, i18n } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const said = waitLines(wait, t, (ms) => new Date(ms).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' }));
  if (!said) return null;
  const cancel = async () => {
    setBusy(true);
    setNote(null);
    try {
      await api.seasonWaitCancel(seriesId, wait.season);
      onDone();
    } catch (err) {
      // Gone meanwhile (it ended by itself): the season is read again and says how.
      if (err instanceof ApiError && err.code === 'gone') onDone();
      else setNote(t(failureKey(err)));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-place-wait={wait.phase === 'ended' ? (wait.end ?? 'ended') : wait.phase} className="mb-2">
      <p className={said.tone === 'bad' ? 'text-amber-300' : said.tone === 'wait' ? 'text-accent' : 'text-muted'}>{said.text}</p>
      {said.note && <p className="text-muted mt-1 text-xs">{said.note}</p>}
      {said.cancel && (
        <button data-place-wait-cancel className="border-line mt-2 rounded border px-2 py-0.5 text-xs disabled:opacity-50" disabled={busy} onClick={() => void cancel()}>
          {busy ? '…' : t('place.season.wait.cancel')}
        </button>
      )}
      {note && <p role="alert" className="mt-1 text-xs text-amber-300">{note}</p>}
    </div>
  );
}

/** A file set aside by any run of the season: what it is, what its episode has now, and what can be done with it. */
function AsideLine({ seriesId, season, at, file, onDone }: { seriesId: number; season: number; at: number; file: AsideFile; onDone: () => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  // Deleted on this screen: "Deleted. Undo" stays until the page is read again (the season says it for ten minutes).
  const [deleted, setDeleted] = useState(file.state === 'trashed');
  const runAt = file.at ?? at;
  const tap = async (what: 'back' | 'delete' | 'undo' | 'swap') => {
    setBusy(true);
    setNote(null);
    try {
      if (what === 'back') {
        await api.seasonPutBack(seriesId, season, runAt, file.fileId);
        showToast(t('place.season.asideBack'), { error: false });
        onDone();
      } else {
        await api.asideTap(what, seriesId, season, runAt, file.fileId, what === 'swap' && !!file.swap?.unsure);
        if (what === 'delete') setDeleted(true);
        if (what === 'undo') setDeleted(false);
        if (what === 'swap') onDone();
      }
    } catch (err) {
      setNote(t(failureKey(err)));
    } finally {
      setBusy(false);
    }
  };
  const facts = [file.size != null ? formatBytes(file.size) : null, file.quality ?? null].filter(Boolean).join(' · ');
  return (
    <div data-place-aside={file.fileId} className="border-line mt-2 rounded-lg border p-2 text-xs">
      <div dir="ltr" className="text-start break-all">{file.name}</div>
      {facts && <div className="text-muted" dir="ltr">{facts}</div>}
      {file.hint && !deleted && (
        // Never "a copy of an episode the library has" for a file whose content was never told (review, Nov 29).
        <div className={file.hint.has ? 'text-muted' : 'text-amber-300'}>
          {t(file.hint.unchecked ? 'place.season.asideUnchecked' : !file.hint.has ? 'place.season.asideNone' : file.hint.told === false ? 'place.season.asideUntold' : 'place.season.asideHas', { n: file.hint.number })}
        </div>
      )}
      {file.swap?.unsure && !deleted && file.state !== 'swapping' && <div data-place-aside-unsure className="text-amber-300">{t('place.season.asideSwapUnsure', { n: file.swap.number })}</div>}
      {deleted ? (
        <div data-place-aside-deleted className="mt-1 flex flex-wrap items-center gap-2">
          <span className="text-muted">{t('place.season.asideDeleted')}</span>
          <button data-place-aside-undo className="border-line rounded border px-2 py-0.5 disabled:opacity-50" disabled={busy} onClick={() => void tap('undo')}>
            {busy ? '…' : t('place.season.asideUndo')}
          </button>
        </div>
      ) : file.returning || file.state === 'returning' ? (
        <div className="text-muted mt-1">{t('place.season.asideReturning')}</div>
      ) : file.state === 'trashing' ? (
        <div className="text-muted mt-1">{t('place.season.asideDeleting')}</div>
      ) : file.state === 'swapping' ? (
        <div className="text-muted mt-1">{t('place.season.asideSwapping')}</div>
      ) : (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          {file.swap && (
            <button data-place-aside-swap className="bg-accent rounded px-2 py-0.5 font-medium text-black disabled:opacity-50" disabled={busy} onClick={() => void tap('swap')}>
              {busy ? '…' : t('place.season.asideSwap', { quality: `\u2066${file.swap.quality ?? ''}\u2069` })}
            </button>
          )}
          {(!file.hint || !file.hint.has) && (
            <button data-place-aside-back className="border-line rounded border px-2 py-0.5 disabled:opacity-50" disabled={busy} onClick={() => void tap('back')}>
              {busy ? '…' : t('place.season.asideBackButton')}
            </button>
          )}
          <button data-place-aside-delete className="rounded border border-red-400/60 px-2 py-0.5 text-red-300 disabled:opacity-50" disabled={busy} onClick={() => void tap('delete')}>
            {busy ? '…' : t('place.season.asideDelete')}
          </button>
        </div>
      )}
      {note && <p role="alert" className="mt-1 text-amber-300">{note}</p>}
    </div>
  );
}

function runWords(run: ShiftedSeasons['runs'][number], t: (k: string, o?: Record<string, unknown>) => string): string {
  if (run.phase === 'moving' || run.phase === 'sending' || run.phase === 'sent') return t('place.season.running', { n: run.files });
  // "Nothing was lost" only when every file is back in its place: else how many wait on the disk.
  if (run.phase === 'putBack' && run.held) return t('place.season.putBackHeld', { n: run.files - run.held, held: run.held });
  if (run.phase === 'putBack') return t(run.why === 'interrupted' ? 'place.season.putBackCut' : 'place.season.putBack', { n: run.files });
  if (run.held) return t('place.season.doneHeld', { n: run.placed, held: run.held });
  if (run.putBack) return t('place.season.doneSome', { n: run.placed, back: run.putBack });
  return t('place.season.done', { n: run.placed });
}

function SeasonSheet({ seriesId, season, name, onClose, onDone }: { seriesId: number; season: number; name: string; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const [p, setP] = useState<{ proposal: PlaceProposal; pack: string | null } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // The files ticked to be set aside: each tick asks Core for the plan again (what then moves changes along the chain).
  const [ticked, setTicked] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const key = ticked.join('\n');
  useEffect(() => {
    let live = true;
    setLoading(true);
    api.seasonPlace(seriesId, season, key ? key.split('\n') : []).then(
      (a) => {
        if (!live) return;
        setLoading(false);
        if (!a.ok) return setNote(t(a.why === 'no_files' ? 'manualImport.noFiles' : 'manualImport.unknown'));
        setP({ proposal: a.proposal, pack: a.source === 'pack' ? a.hash : null });
      },
      () => live && (setLoading(false), setNote(t('manualImport.unknown'))),
    );
    return () => void (live = false);
  }, [seriesId, season, key, t]);
  const toggle = (path: string) => setTicked((xs) => (xs.includes(path) ? xs.filter((x) => x !== path) : [...xs, path]));
  // The episodes ticked to bring from a download: only those the sheet offers as ready now are sent.
  const [bringTicked, setBringTicked] = useState<string[]>([]);
  const toggleBring = (key: string) => setBringTicked((xs) => (xs.includes(key) ? xs.filter((x) => x !== key) : [...xs, key]));
  const bringNow = bringTicked.filter((k) => p?.proposal.bring?.some((b) => b.key === k && b.ready));
  const send: Send | null = !p
    ? null
    : p.pack
      ? { library: false, go: (paths) => api.placeConfirm(p.pack!, paths) }
      : { library: true, go: (paths) => api.seasonPlaceConfirm(seriesId, season, paths, p.proposal.files.filter((f) => f.aside).map((f) => f.path), bringNow), aside: { ticked, toggle, loading }, bring: { ticked: bringNow, toggle: toggleBring } };
  return (
    <Sheet id="place-by-title" title={t('place.season.title', { name, n: season })} note={note} onClose={onClose}>
      {!p && !note && <li className="text-muted px-4 py-3 text-sm">{t('place.loading')}</li>}
      {p && send && <Lines p={p.proposal} onDone={onDone} send={send} />}
    </Sheet>
  );
}

function Line({ f, library, aside }: { f: PlaceFile; library: boolean; aside?: Send['aside'] }) {
  const { t } = useTranslation();
  const ticked = !!aside?.ticked.includes(f.path);
  return (
    <li className="border-line rounded-lg border p-2" data-place-file={f.state}>
      <div dir="ltr" className="text-start text-xs break-all">{f.name}</div>
      {library && f.told && (
        <div className="text-muted mt-1 text-xs">
          {t(f.byCount ? 'place.season.toldByCount' : f.bySize ? 'place.season.toldBySize' : 'place.season.toldBy')}
          <div dir="ltr" className="text-start break-all">{f.told}</div>
        </div>
      )}
      {f.state === 'send' && (
        <>
          <div className="mt-1 font-medium">{t('place.to', { eps: episodesText(f.to.map((e) => ({ season: e.season, number: e.number, title: e.title ?? '' }))) })}</div>
          {f.replaces.map((r) => (
            <div key={r.episode.id} className="text-amber-300 text-xs">
              {library && r.aside ? t('place.season.replacesAside') : library && r.holds?.length ? t('place.season.movesOn', { eps: episodesText(r.holds) }) : replacesWords(r, t)}
            </div>
          ))}
          {!!f.leaves?.length && <div className="text-muted text-xs">{t('place.season.leaves', { eps: episodesText(f.leaves.map((e) => ({ season: e.season, number: e.number, title: e.title ?? '' }))) })}</div>}
        </>
      )}
      {f.state === 'inPlace' && <div className="text-muted mt-1 text-xs">{t('place.inPlace')}</div>}
      {f.state === 'unsure' && !f.aside && <div className="mt-1 text-xs text-amber-300">{t(library && !f.told ? 'place.season.noTitle' : !library && f.noTitle ? 'place.noTitle' : 'place.unsure')}</div>}
      {f.state === 'kept' && (
        <div className="mt-1 text-xs text-amber-300">
          {f.same ? (f.same.quality ? t('place.season.sameQuality', { quality: isolate(f.same.quality) }) : t('place.season.same')) : t(f.plexRight ? 'place.plexRight' : f.stays ? 'place.season.stays' : 'place.kept')}
        </div>
      )}
      {library && aside && (f.asideOffer || ticked) && (
        <label data-place-aside-tick className="mt-2 flex items-start gap-2 text-xs">
          <input type="checkbox" className="mt-0.5" checked={ticked} disabled={aside.loading} onChange={() => aside.toggle(f.path)} />
          <span>
            {t('place.season.asideTick')}
            {f.asideSame?.quality && f.asideSame.incoming && <span className="block text-amber-300">{t('place.season.asideSame', { quality: isolate(f.asideSame.quality), incoming: isolate(f.asideSame.incoming) })}</span>}
            <span className="text-muted block">{t(f.aside ? 'place.season.asideOn' : ticked ? 'place.season.asideUnused' : 'place.season.asideWhy')}</span>
          </span>
        </label>
      )}
      {f.engineSays && (
        <div className="text-muted mt-1 text-xs">
          {t('place.engineSaid')}
          <div dir="ltr" className="text-start">{f.engineSays}</div>
        </div>
      )}
    </li>
  );
}

function Lines({ p, onDone, send: how }: { p: PlaceProposal; onDone: () => void; send: Send }) {
  const { t } = useTranslation();
  const close = useSheetClose();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const paths = placePaths(p.files);
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      const a = await how.go(paths);
      // The download program at work for those episodes: what it is doing, and that the OK is kept (no second tap).
      // Good news, or a plain note: never drawn as a failure (a toast is red unless told otherwise).
      showToast(a.waiting ? waitToast(a.waiting, t) : t(a.gone ? 'manualImport.gone' : a.already ? 'manualImport.already' : how.library ? 'place.season.sent' : 'place.sent'), { error: false });
      close();
      onDone();
    } catch (err) {
      setError(t(failureKey(err)));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="space-y-3 px-4 py-3 text-sm">
      {/* A pack whose names carry no title goes by its own count: the sheet says so, not "the title its name carries". */}
      <p className="text-muted">{t(how.library ? 'place.season.intro' : p.files.some((f) => f.byCount) ? 'place.introCount' : 'place.intro')}</p>
      {!!p.plexHeld?.length && <p data-place-plex="held" className="text-amber-300">{t('place.plexHeld')}</p>}
      {p.plexUnknown && !how.library && <p data-place-plex="unknown" className="text-muted text-xs">{t('place.plexUnknown')}</p>}
      <ul className="space-y-2">
        {p.files.map((f) => (
          <Line key={f.path} f={f} library={how.library} aside={how.aside} />
        ))}
      </ul>
      {error && <p role="alert" className="text-red-400">{error}</p>}
      {how.library && !!p.bringRefused?.length && (
        <div data-place-bring-refused className="space-y-1 text-xs">
          <p className="font-medium">{t('bring.whyTitle')}</p>
          {p.bringRefused.map((r) => (
            <div key={`${r.episode.id}/${r.name}`} className="border-line rounded-lg border p-2">
              <div>{t('bring.whyEpisode', { n: `\u2066${r.episode.season}×${r.episode.number}\u2069`, title: `\u2068${r.episode.title ?? ''}\u2069` })}</div>
              <div dir="ltr" className="text-start break-all">{r.name}</div>
              <div className="text-amber-300">{t(`bring.why.${r.why}`)}</div>
            </div>
          ))}
        </div>
      )}
      {how.library && how.bring && !!p.bring?.length && (
        <div data-place-bring className="space-y-2">
          <p className="font-medium">{t('place.season.bringTitle')}</p>
          {p.bringPlexUnknown && <p data-place-bring-plex-unknown className="text-xs text-amber-300">{t('place.season.bringPlexUnknown')}</p>}
          {p.bring.map((b) => (
            <div key={b.key} className="border-line rounded-lg border p-2 text-xs" data-place-bring-offer={b.ready ? 'ready' : 'aside'}>
              <div>{t('place.season.bring', { n: `\u2066${b.episode.season}×${b.episode.number}\u2069`, title: `\u2068${b.episode.title ?? ''}\u2069` })}</div>
              <div dir="ltr" className="text-start break-all">{b.name}</div>
              {b.ready ? (
                <label data-place-bring-tick className="mt-1 flex items-start gap-2">
                  <input type="checkbox" className="mt-0.5" checked={how.bring!.ticked.includes(b.key)} disabled={!!how.aside?.loading} onChange={() => how.bring!.toggle(b.key)} />
                  <span>
                    {t('place.season.bringTick')}
                    <span className="text-muted block">{t('place.season.bringWhy')}</span>
                  </span>
                </label>
              ) : (
                <div className="text-muted mt-1">{t('place.season.bringNeedsAside')}</div>
              )}
            </div>
          ))}
        </div>
      )}
      {how.library && p.plexUnknown && (paths.length || how.bring?.ticked.length) ? (
        <p data-place-plex="unknown-library" className="text-amber-300">{t(p.plexRenumbering ? 'place.season.plexRenumbering' : 'place.season.plexUnknown')}</p>
      ) : paths.length || how.bring?.ticked.length ? (
        <>
          {paths.length > 0 && <p className="text-muted text-xs">{t('place.count', { n: paths.length })}</p>}
          {!!how.bring?.ticked.length && <p className="text-muted text-xs">{t('place.season.bringCount', { n: how.bring.ticked.length })}</p>}
          {!!how.aside?.ticked.length && <p className="text-muted text-xs">{t('place.season.asideCount', { n: p.files.filter((f) => f.aside).length })}</p>}
          <button data-place-confirm className="bg-accent w-full rounded-lg px-4 py-2 font-medium text-black disabled:opacity-50" disabled={busy || !!how.aside?.loading} onClick={() => void send()}>
            {busy ? '…' : t('place.confirm', { n: paths.length + (how.bring?.ticked.length ?? 0) })}
          </button>
        </>
      ) : (
        <p className="text-amber-300">{t('place.nothing')}</p>
      )}
    </li>
  );
}
