import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { api, type Kind, type SubtitleResult, type SubtitleStatus, type TranslationJob } from '../api.ts';
import { askConfirm } from './ConfirmDialog.tsx';
import RawDetails from './RawDetails.tsx';
import { lockScroll } from './Sheet.tsx';
import SubtitleTiming from './SubtitleTiming.tsx';
import SubtitleTrial from './SubtitleTrial.tsx';
import SubtitleReading from './SubtitleReading.tsx';
import ReadingCard from './ReadingCard.tsx';
import { cardOf, pollGap, useReading } from '../useReading.ts';
import { quietEnd, translationErrorShown } from '../subocr.ts';
import { chipMarks, hasTiming, keepBeside, refusalLine, translatedRetimeLine } from '../subtiming.ts';
import type { RetimeAfter } from '../api.ts';
import { translateFailText, pausedText as pausedWords } from '../translateText.ts';
import { busyLine, lookCounts, nextSlowClock, noProgressYet, pausedAgain, percentOf, restartFailed, restartGoesOn, SLOW_MS, stuckBlock } from '../translatewindow.ts';
import { languageName } from '../languages.ts';
import { overlays, type Overlay } from '../overlayback.ts';
import { kindKeys, splitPresent } from '../subtracks.ts';
import { allRestingKey, emptyResultKey, restingLines, type SubtitleSite } from '../subsites.ts';

/** Shows subtitles on disk and lets the user search all providers and pick one manually. */
export default function SubtitlesDialog({ kind, id, seriesId, title, onClose }: { kind: Kind; id: number; seriesId?: number; title: string; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const [status, setStatus] = useState<SubtitleStatus | null>(null);
  const [results, setResults] = useState<SubtitleResult[] | null>(null);
  const [searching, setSearching] = useState(false);
  /** The sites now (read when the window opens and after every search); null: not read, or an older Core without the route. */
  const [sites, setSites] = useState<SubtitleSite[] | null>(null);
  /** The last search asked no site at all: every one rests (Core's `all_resting`). */
  const [allResting, setAllResting] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  /** The translator's own words for a failed translation, folded under "Details". */
  const [errorRaw, setErrorRaw] = useState<string | null>(null);
  /** The code of the translation's failure shown (`translationErrorShown` decides whether it still stands). */
  const [errorCode, setErrorCode] = useState<string | null>(null);
  /** Why the list of subtitles could not be read (paused for a library copy, engines stopped, no answer). */
  const [loadError, setLoadError] = useState<string | null>(null);
  // The list could not be read because subtitles are stopped for now: a search could only be refused again.
  const [loadPaused, setLoadPaused] = useState(false);

  const [gemini, setGemini] = useState(false);
  /** A subtitle site with an account (OpenSubtitles, Ktuvit, SubDL, SubSource). Without one, only the free sites are searched. */
  const [accountSites, setAccountSites] = useState(true);
  // The engine translates in the background: 'busy' until the Hebrew file shows up (checked every 15 s).
  const [translate, setTranslate] = useState<'idle' | 'busy' | 'done' | 'slow'>('idle');
  // Read by a request that answers late: it must not undo what the poll found meanwhile.
  const translateNow = useRef(translate);
  translateNow.current = translate;
  const [deleting, setDeleting] = useState(false);
  const [progress, setProgress] = useState<{ value: number; max: number } | null>(null);
  const [stuck, setStuck] = useState(false);
  /** What Core said last of the translation (waiting in CineHarbor's line with its place, being started, the job). */
  const [lastJob, setLastJob] = useState<TranslationJob | null>(null);
  // A translation was in the line when the subtitles were stopped (a library copy, the engines held): the reason's code.
  const [heldNow, setHeldNow] = useState<string | null>(null);
  /** The engine's job list could not be read: Core says what its record saw last, and the window says so. */
  const [silent, setSilent] = useState(false);
  /** Core asked the engine and it answered, but the engine does not show the translation yet. */
  const [notShown, setNotShown] = useState(false);
  /**
   * The tap's request is out: the window does not look until it has answered (a look meanwhile still gets the earlier
   * attempt's kept failure), and its quick looks begin from the answer.
   */
  const [posting, setPosting] = useState(false);
  const [restarting, setRestarting] = useState(false);
  /** The engine's restart did not answer (cut from away, or docker failed): said until a look shows the translation going on. */
  const [restartNoAnswer, setRestartNoAnswer] = useState(false);
  /** The file whose timing is open under the list (one at a time), and the re-time owed after a translation. */
  const [timingOpen, setTimingOpen] = useState<string | null>(null);
  const [retimeAfter, setRetimeAfter] = useState<RetimeAfter | null>(null);
  /** What the look before said of the job: a job "moves" against it. */
  const lookBefore = useRef<TranslationJob | null>(null);
  /** Set by a tap on Translate: the first looks then come at 2 and 6 seconds (a start that fails at once is said within seconds). */
  const tapped = useRef(false);
  const failText = (job: TranslationJob) => translateFailText(t, job, kind);
  /**
   * A reading of the built-in English picture subtitles, and the translation it asked after it: Core's record, read at
   * once when the window opens. While it runs its card is the window's main thing, Translate is not offered, and an
   * earlier failure is no longer true: it is cleared, and an answer about it that comes later is not shown.
   */
  const reading = useReading(kind, id);
  const card = cardOf(reading.status, reading.now, t, i18n.language);
  const cardActive = !!card;
  const readingNow = useRef(false);
  readingNow.current = reading.running;
  useEffect(() => {
    api
      .subtitleAccounts()
      .then((a) => {
        setGemini(a.gemini);
        setAccountSites(a.opensubtitles || a.ktuvit || a.subdl || a.subsource);
      })
      .catch(() => {});
    // Reopened while a translation asked earlier is still starting or running: show it as such.
    api
      .translationStatus(kind, id)
      .then((tr) => {
        setRetimeAfter(tr.retime ?? null);
        // A tap came first: what it started is followed by its own looks, never by this older answer.
        if (translateNow.current !== 'idle') return;
        if (tr.hebrew || !tr.job) return;
        // It failed while the dialog was closed (or a moment after the tap): say so with its own sentence, and offer
        // Translate again. Core keeps the failure until a new start, or for a day.
        if (tr.job.status === 'failed') {
          // A reading runs now, or the reading this translation waited for was stopped: no red line of before.
          if (readingNow.current || quietEnd(tr.job)) return;
          const f = failText(tr.job);
          setErrorCode(tr.job.message);
          setError(f.text);
          setErrorRaw(f.raw);
          return;
        }
        if (!['queued', 'starting', 'pending', 'running'].includes(tr.job.status)) return;
        setProgress(percentOf(tr.job));
        lookBefore.current = tr.job;
        setStuck(tr.job.stuck);
        setSilent(!!tr.engineSilent);
        setNotShown(!!tr.notShown);
        setLastJob(tr.job);
        setTranslate('busy');
      })
      .catch(() => {});
  }, [kind, id]);
  const hasHebrew = (st: SubtitleStatus | null) => !!st && st.present.some((s) => s.code2 === 'he' && !s.forced && (s.file_size ?? 2000) >= 2000);
  const hebrewMissing = !!status && !hasHebrew(status);
  useEffect(() => {
    if (translate !== 'busy' || posting) return;
    // The time toward "slow": only looks in which the translation could be moving (not waiting in a line, not while the
    // engine or subtitles are silent) count.
    let clock = { counted: 0, lastAt: Date.now() };
    // Since when Core has said "no job, no Hebrew, nothing kept" (an older Core, or a record lost). While Core's record
    // holds the translation it answers from it (`engineSilent`), so an engine that does not answer never counts here.
    let nothingSince: number | null = null;
    // After a tap: the first looks at 2 and 6 seconds, then every 15 seconds.
    const quick = tapped.current ? [2_000, 4_000] : [];
    tapped.current = false;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // One question at a time: the next look is set only once this one is answered (a slow answer is not overtaken).
    const next = () => {
      if (!stopped) timer = setTimeout(() => void look().finally(next), quick.shift() ?? pollGap());
    };
    const look = async () => {
      const got = await api.translationStatus(kind, id).then(
        (tr) => ({ tr, code: '' }),
        (e) => ({ tr: null, code: e instanceof Error ? e.message : String(e) }),
      );
      if (stopped) return;
      const tr = got.tr;
      // Subtitles are stopped for now: said in place of "still translating" (the line waits and goes on by itself).
      const held = pausedText(got.code) ? got.code : null;
      setHeldNow(held);
      clock = nextSlowClock(clock, Date.now(), lookCounts({ held, tr }));
      // A percent only for a job that runs with a size: after the engine lost one, none until the new job reports.
      if (tr?.job) setProgress(percentOf(tr.job));
      if (restartGoesOn(lookBefore.current, tr)) setRestartNoAnswer(false);
      if (tr) lookBefore.current = tr.job;
      if (tr) setRetimeAfter(tr.retime ?? null);
      setLastJob(tr?.job ?? null);
      setStuck(!!tr?.job?.stuck);
      setSilent(!!tr?.engineSilent);
      setNotShown(!!tr?.notShown);
      if (tr?.hebrew) {
        setRestartNoAnswer(false);
        setTranslate('done');
        loadStatus();
      } else if (tr?.job?.status === 'failed') {
        const f = failText(tr.job);
        setErrorCode(tr.job.message);
        setRestartNoAnswer(false);
        if (!quietEnd(tr.job)) {
          setError(f.text);
          setErrorRaw(f.raw);
        }
        setTranslate('idle');
      } else if (tr && !tr.job && Date.now() - (nothingSince ??= Date.now()) > 2 * 60_000) {
        // Nothing to follow for two minutes: not twenty minutes of "Translating…" over nothing.
        setError(t('subs.translateErrors.failed_reason'));
        setTranslate('idle');
      } else {
        if (tr?.job) nothingSince = null;
        if (clock.counted > SLOW_MS) setTranslate('slow');
      }
    };
    next();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [translate, posting, kind, id]);
  // A stuck translation: Bazarr is restarted (the only way to stop it). Its own: asked again (answered "already running"
  // and followed). One ahead of it in the line: the window goes on following its own record, which starts by itself.
  const restartTranslation = async () => {
    const again = stuckBlock(lastJob)?.again ?? true;
    setRestarting(true);
    setError(null);
    setErrorCode(null);
    setErrorRaw(null);
    setRestartNoAnswer(false);
    try {
      await api.restartTranslations();
      setStuck(false);
      if (again) await doTranslate();
    } catch (e) {
      // Refused while subtitles are paused (the copy, "Stop everything"): said so. Anything else: no answer about the
      // restart (cut after a hundred seconds from away, or docker failed); the translation stays in the line, so this is
      // no failure of it, and the window goes on looking.
      const code = e instanceof Error ? e.message : String(e);
      if (pausedText(code)) setError(restartFailed(code).map((p) => t(p.key, p.values)).join(''));
      else setRestartNoAnswer(true);
    } finally {
      setRestarting(false);
    }
  };
  const doTranslate = async () => {
    setProgress(null);
    tapped.current = true;
    // Busy at once, but no look until the request has answered: Core writes the new start only then, and a look
    // before it would get the earlier attempt's failure and end the window on it.
    setPosting(true);
    setTranslate('busy');
    setError(null);
    setErrorCode(null);
    setErrorRaw(null);
    setSilent(false);
    setNotShown(false);
    setLastJob(null);
    setRestartNoAnswer(false);
    lookBefore.current = null;
    try {
      // The title and this page go with it: Home lists the translations asked, each with a link back here.
      await api.translateSubtitles(kind, id, { title, page: window.location.pathname });
    } catch (e) {
      // The request was cut late, but the poll already saw the Hebrew subtitle: it worked.
      if (translateNow.current === 'done') return;
      const code = e instanceof Error ? e.message : String(e);
      // Refused because subtitles are stopped right now: nothing was taken into the line, so it needs a new tap later.
      const again = pausedAgain(code);
      setError(again ? again.map((p) => t(p.key, p.values)).join('') : retimingText(code) ?? t(`subs.translateErrors.${code}`, { defaultValue: t('subs.translateErrors.translation_failed') }));
      setTranslate('idle');
      // The list shown was out of date: show the Hebrew subtitle that is there.
      if (code === 'hebrew_present') loadStatus();
    } finally {
      setPosting(false);
    }
  };

  /**
   * A reading of the picture subtitles ended: the list shows the English file it wrote, and the translation it asked by
   * itself is followed here like one tapped (a window that is translating already goes on with its own).
   */
  const readingEnded = () => {
    loadStatus();
    api
      .translationStatus(kind, id)
      .then((tr) => {
        // What Core says now stands, whatever the window held before (a line of before must not stay: 30 November 2026,
        // "Looking on the subtitle sites…" was still shown after the reading had ended).
        setRetimeAfter(tr.retime ?? null);
        if (tr.hebrew) {
          setLastJob(null);
          setProgress(null);
          setTranslate('done');
          return;
        }
        if (tr.job && ['queued', 'starting', 'pending', 'running'].includes(tr.job.status)) {
          setError(null);
          setErrorCode(null);
          setErrorRaw(null);
          setLastJob(tr.job);
          setProgress(percentOf(tr.job));
          setTranslate('busy');
          return;
        }
        setLastJob(null);
        if (translateNow.current === 'busy') setTranslate('idle');
        if (!tr.job) return;
        // The translation the reading asked ended failed while the card stood for it: its own sentence now.
        if (tr.job.status === 'failed' && !quietEnd(tr.job)) {
          const f = failText(tr.job);
          setErrorCode(tr.job.message);
          setError(f.text);
          setErrorRaw(f.raw);
        }
      })
      .catch(() => {});
  };

  // A reading began (a tap here, on another device, or by the line): what was said before it is no longer true.
  useEffect(() => {
    if (!cardActive) return;
    setError(null);
    setErrorCode(null);
    setErrorRaw(null);
  }, [cardActive]);
  // A reading ended while the window was open: the list and the translation it asked are looked at again.
  const wasRunning = useRef(false);
  useEffect(() => {
    if (reading.running) wasRunning.current = true;
    else if (wasRunning.current) {
      wasRunning.current = false;
      readingEnded();
    }
  }, [reading.running]);
  const stopReading = async () => {
    await api.stopOcr(kind, id);
    await reading.refresh();
  };

  const removeSub = async (path: string, name: string) => {
    if (!(await askConfirm(t('subs.confirmDelete', { lang: name, file: path.split('/').pop() }), { danger: true }))) return;
    setError(null);
    setErrorCode(null);
    setErrorRaw(null);
    setDeleting(true);
    try {
      await api.deleteSubtitle(kind, id, path, seriesId);
      // A translation still running goes on (and is still followed); otherwise Translate is offered again.
      setTranslate((x) => (x === 'busy' ? x : 'idle'));
      loadStatus();
    } catch (e) {
      const code = e instanceof Error ? e.message : String(e);
      setError(retimingText(code) ?? (code === 'translating_from' ? t('subs.deleteTranslating') : t('subs.deleteFailed', { error: code })));
    }
    setDeleting(false);
  };
  /** A download, a delete or a translation refused because the file is being re-timed to the sound (its own sentence). */
  const retimingText = (code: string) => (code === 'retiming' ? t(refusalLine(code)!.key) : null);

  /** Subtitles stopped on purpose (a library copy, the engines held): said in plain words, not as a failure. */
  const pausedText = (code: string) => pausedWords(t, code);
  // A list that could not be read is not an empty one: no "None", and no Translate over a Hebrew file
  // that may well be there.
  const loadStatus = () =>
    api
      .subtitleStatus(kind, id)
      .then((st) => {
        // The disk did not answer: the chips of the files the engine does not list stay as they were.
        setStatus((old) => keepBeside(st, old));
        setLoadError(null);
        setLoadPaused(false);
      })
      .catch((e) => {
        setStatus(null);
        const paused = pausedText(e instanceof Error ? e.message : String(e));
        setLoadPaused(!!paused);
        setLoadError(paused ?? t('subs.unavailable'));
      });
  // Subtitles were stopped when the dialog read its list: asked again every half minute, so the list and the
  // search button come back by themselves once the subtitles do.
  useEffect(() => {
    if (!loadPaused) return;
    const again = setInterval(() => void loadStatus(), 30_000);
    return () => clearInterval(again);
  }, [loadPaused]);
  // Which sites the engine does not ask now, and why: a failed read shows nothing (the window as before).
  const loadSites = () =>
    api
      .subtitleSites()
      .then((r) => setSites(Array.isArray(r?.sites) ? r.sites : null))
      .catch(() => setSites(null));
  useEffect(() => {
    loadStatus();
    void loadSites();
  }, [kind, id]);

  const search = async () => {
    setSearching(true);
    setError(null);
    setErrorCode(null);
    setErrorRaw(null);
    setAllResting(false);
    try {
      setResults(await api.searchSubtitles(kind, id));
    } catch (e) {
      // A clear sentence, not the browser's raw error; and no "no subtitles found" — the search did not finish.
      const code = e instanceof Error ? e.message : String(e);
      // No site was asked: said under the sites' lines (with the earliest hour when one is known), not as a failure.
      if (code === 'all_resting') setAllResting(true);
      else setError(pausedText(code) ?? t(code === 'search_timeout' ? 'subs.errors.timeout' : /fetch|network|load failed/i.test(code) ? 'subs.errors.connection' : 'subs.errors.other'));
      setResults(null);
    } finally {
      setSearching(false);
      // What the sites are now: the search may have made one rest.
      void loadSites();
    }
  };

  const download = async (r: SubtitleResult) => {
    setBusy(r.subtitle);
    try {
      await api.downloadSubtitle(kind, id, r, seriesId);
      setDone((d) => new Set(d).add(r.subtitle));
      loadStatus();
    } catch (e) {
      const code = e instanceof Error ? e.message : String(e);
      setError(pausedText(code) ?? retimingText(code) ?? t(/fetch|network|load failed/i.test(code) ? 'subs.errors.connection' : 'subs.errors.download'));
    } finally {
      setBusy(null);
    }
  };

  // Any language by name ("ar" was shown as "ar"); Hebrew and English keep their own words.
  // Escape and the phone's Back gesture close the dialog (before, Back left the page and Escape did nothing).
  // It has its own entry in the history while it is open (overlayback.ts), held in a ref: the development
  // double run of the effect neither pushes twice nor goes back.
  const entry = useRef<Overlay | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const closed = useRef(onClose);
  closed.current = onClose;
  useEffect(() => {
    if (!entry.current) {
      const o: Overlay = overlays().open('subtitles', () => {
        if (entry.current === o) entry.current = null;
        closed.current();
      });
      entry.current = o;
    }
    panel.current?.focus();
    // Not while the "delete this subtitle?" question is open: Escape answers that one (it is on top).
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && overlays().escape(e, entry.current) && close();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const close = () => {
    const o = entry.current;
    entry.current = null;
    o?.close();
    onClose();
  };
  // To the subtitles part of Settings, in place of this dialog's history entry (so Back from there returns to the page),
  // through the helper's one way of leaving: nothing goes back over the new page.
  const nav = useNavigate();
  const toSettings = () => {
    const o = entry.current;
    entry.current = null;
    overlays().leave((replace) => nav('/settings#subtitles', { replace }), o);
  };
  const settingsLink = (label: string) => (
    <button className="underline" onClick={toSettings}>
      {label}
    </button>
  );

  // While the window is open the page behind it does not scroll (a drag on the dimmed part moved a show's page through
  // several screens under it): the sheets' own lock, so there is one way in the app. The page has its place back on close.
  useEffect(() => lockScroll(), []);

  const lang = (code: string) => t(`subs.languages.${code}`, { defaultValue: languageName(code, i18n.language) });

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 sm:items-center sm:p-4" onClick={close}>
      <div
        ref={panel}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="subs-title"
        className="bg-panel border-line flex max-h-[90vh] w-full max-w-3xl flex-col rounded-t-2xl border outline-none sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="border-line flex items-center justify-between gap-3 border-b p-4">
          <h2 id="subs-title" className="min-w-0 font-semibold break-words">
            {t('subs.title', { title })}
          </h2>
          {/* A full finger's size (it was 13x24 px). */}
          <button className="text-muted -m-2 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-lg hover:text-white" onClick={close} aria-label={t('subs.close')}>
            ✕
          </button>
        </div>
        {/* overscroll-contain: a scroll that reaches the list's end is not handed on to the page behind. */}
        <div className="space-y-4 overflow-y-auto overscroll-contain p-4">
          {/* A reading (and the translation after it) runs: its card first, with its bar, from Core's record. */}
          {card && <ReadingCard card={card} onStop={stopReading} />}
          {!status && loadError && <p className="text-sm text-amber-300">{loadError}</p>}
          {status && (
            <div className="flex flex-wrap gap-4 text-sm">
              {(() => {
                // The files beside the video first, then every track inside it, whatever its language.
                const { files, inside, compact } = splitPresent(status.present);
                // A code with no name is shown as it is, left to right (so it does not jump inside a Hebrew line).
                const name = (code: string) => (lang(code) === code.trim() ? <bdi dir="ltr">{code.trim()}</bdi> : lang(code));
                // What tells two tracks of one language apart: for the hard of hearing, foreign parts only.
                const kind = (s: (typeof inside)[number]) => kindKeys(s).map((k) => ` \u00b7 ${t(k)}`).join('');
                // Two files of one language are told apart: the ending of one the engine does not list, and which one a copy for the phone takes.
                const marks = chipMarks(files, status.beside ?? [], status.phonePlays);
                const mark = (path: string | null) => {
                  const m = path ? marks.get(path) : undefined;
                  if (!m || (!m.ending && !m.phone)) return null;
                  return (
                    <span className="text-xs opacity-80" data-chip-mark="">
                      {m.ending && <bdi dir="ltr">{m.ending}</bdi>}
                      {m.ending && m.phone && ' \u00b7 '}
                      {m.phone && t('subs.forPhone')}
                    </span>
                  );
                };
                return (
                  <div className="min-w-0">
                    <span className="text-muted">{t('subs.present')}: </span>
                    {!status.present.length && !status.beside?.length && t('subs.none')}
                    {files.map((s) => (
                      <span key={s.path} className="me-1 inline-flex items-center gap-1 rounded bg-green-500/15 px-1.5 py-0.5 text-green-300" data-sub={s.code2}>
                        {lang(s.code2)}
                        {mark(s.path)}
                        {/* A file (not inside the video) can be deleted: e.g. a bad translation. */}
                        {/* A file ending in .srt can be moved earlier or later (its timing opens under the list). */}
                        {hasTiming(s.path) && (
                          // The open row's link is shown as selected: a filled chip, so it is clear which file the control below moves.
                          <button
                            className={`-my-1 inline-flex h-7 items-center rounded px-1.5 text-xs ${timingOpen === s.path ? 'bg-accent font-medium text-black' : 'text-muted hover:text-accent underline'}`}
                            aria-expanded={timingOpen === s.path}
                            aria-pressed={timingOpen === s.path}
                            data-timing-open={timingOpen === s.path ? 'open' : undefined}
                            onClick={() => setTimingOpen((o) => (o === s.path ? null : s.path))}
                          >
                            {t('subs.timing.open')}
                          </button>
                        )}
                        <button className="text-muted hover:text-red-300 -my-1 ms-0.5 inline-flex h-7 w-7 items-center justify-center rounded text-xs" title={t('subs.delete')} aria-label={t('subs.delete')} disabled={deleting} onClick={() => removeSub(s.path!, lang(s.code2))}>
                          ✕
                        </button>
                      </span>
                    ))}
                    {/* A file beside the video that the subtitle engine does not list (it came with the download under a
                        name the engine does not match): its timing can be moved; deleting is the engine's, for its own files. */}
                    {(status.beside ?? [])
                      .filter((s) => hasTiming(s.path))
                      .map((s) => (
                        <span key={s.path} className="me-1 inline-flex items-center gap-1 rounded bg-green-500/15 px-1.5 py-0.5 text-green-300" data-sub={s.code2} data-beside="">
                          {lang(s.code2)}
                          {mark(s.path)}
                          <button
                            className={`-my-1 inline-flex h-7 items-center rounded px-1.5 text-xs ${timingOpen === s.path ? 'bg-accent font-medium text-black' : 'text-muted hover:text-accent underline'}`}
                            aria-expanded={timingOpen === s.path}
                            aria-pressed={timingOpen === s.path}
                            data-timing-open={timingOpen === s.path ? 'open' : undefined}
                            onClick={() => setTimingOpen((o) => (o === s.path ? null : s.path))}
                          >
                            {t('subs.timing.open')}
                          </button>
                        </span>
                      ))}
                    {/* A few tracks: each says in words that it is inside the video file (not a sign nobody explained). */}
                    {!compact &&
                      inside.map((s, i) => (
                        <span key={i} className="me-1 inline-flex items-center gap-1 rounded bg-green-500/15 px-1.5 py-0.5 text-green-300" data-sub={s.code2} data-inside="">
                          {name(s.code2)}
                          <span className="text-xs opacity-80">
                            ({t('subs.inVideo')}){kind(s)}
                          </span>
                        </span>
                      ))}
                    {/* Many tracks (a disc's file can hold a dozen): said once that they are inside the video, then small chips that wrap. */}
                    {compact && (
                      <div className="mt-2 flex flex-wrap items-center gap-1 text-xs" data-inside-row="">
                        <span className="text-muted">{t('subs.inVideoMany', { n: inside.length })}:</span>
                        {inside.map((s, i) => (
                          <span key={i} className="rounded bg-green-500/15 px-1.5 py-0.5 text-green-300" data-sub={s.code2} data-inside="">
                            {name(s.code2)}
                            {kind(s) && <span className="opacity-80">{kind(s)}</span>}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })()}
              <div>
                <span className="text-muted">{t('subs.missing')}: </span>
                {status.missing.length ? status.missing.map((s) => <span key={s.code2} className="me-1 rounded bg-red-500/15 px-1.5 py-0.5 text-red-300">{lang(s.code2)}</span>) : t('subs.none')}
              </div>
            </div>
          )}

          {(() => {
            const open = status && timingOpen ? (status.present.find((s) => s.path === timingOpen) ?? status.beside?.find((s) => s.path === timingOpen)) : undefined;
            return open ? <SubtitleTiming key={timingOpen!} kind={kind} id={id} path={timingOpen!} name={lang(open.code2)} /> : null;
          })()}

          <div className="flex flex-wrap items-center gap-2">
            {!loadPaused && (
              <button className="bg-accent rounded-lg px-4 py-2 text-sm font-medium text-black disabled:opacity-50" disabled={searching} onClick={search}>
                {searching ? t('subs.searching') : t('subs.search')}
              </button>
            )}
            {/* Machine translation with Gemini: only here, only when asked. */}
            {gemini && !cardActive && (hebrewMissing || translate === 'done') && (
              <button className="border-accent text-accent rounded-lg border px-4 py-2 text-sm disabled:opacity-50" disabled={translate === 'busy' || translate === 'done'} onClick={doTranslate}>
                {translate === 'busy' ? `${t('subs.translating')}${progress && progress.max && progress.value > 0 ? ` ${Math.round((progress.value / progress.max) * 100)}%` : ''}` : translate === 'done' ? `✓ ${t('subs.translated')}` : t('subs.translate')}
              </button>
            )}
          </div>
          {/* The film's English subtitles are pictures: read as text on the Mac, then translated by themselves. */}
          {status && <SubtitleReading kind={kind} id={id} title={title} s={reading.status} running={reading.running} onStarted={reading.started} hebrewMissing={hebrewMissing} settingsLink={settingsLink} />}
          {/* The sites the engine does not ask now, one quiet line each: why, and until when only when it is known exactly. */}
          {!loadPaused && restingLines(sites, Date.now()).length > 0 && (
            <div className="text-muted space-y-0.5 text-xs" data-sites-resting="">
              <p>{t('subs.sites.head')}</p>
              {restingLines(sites, Date.now()).map((line, i) => (
                <p key={i} data-site-line="">
                  {line.map((p) => t(p.key, p.values)).join(' ')}
                  {line[0].key === 'subs.sites.signin' && <> {settingsLink(t('subs.toSettings'))}</>}
                </p>
              ))}
            </div>
          )}
          {allResting && !searching && (
            <p className="text-sm text-amber-300" data-all-resting="">
              {t(allRestingKey(sites, Date.now()))}
            </p>
          )}
          {/* No number yet is not "stuck at 0%": said as what is known. */}
          {!cardActive && translate === 'busy' && !stuck && noProgressYet({ held: heldNow, silent, notShown, job: lastJob, percent: progress }) && <p className="text-muted text-xs" data-translate-noprogress>{t('subs.translateNoProgress')}</p>}
          {/* What comes after a translation, and when it is seen: not promised for the play that is on now. */}
          {/* Done: said plainly, and the list above shows the Hebrew file (it was read again). */}
          {translate === 'done' && (
            <p className="text-sm text-green-300" data-hebrew-ready>
              ✓ {t('subs.hebrewReady')}
            </p>
          )}
          {translate === 'done' && <p className="text-muted text-xs" data-translated-after>{t('subs.translatedAfter')}</p>}
          {(() => {
            // The re-time to the sound owed after a translation, under "✓ Translated" while Core's record stays.
            const line = translatedRetimeLine(retimeAfter);
            return line ? <p className="text-muted text-xs" data-retime-after>{translate === 'done' ? '' : `✓ ${t('subs.translated')} · `}{t(line.key, line.values)}</p> : null;
          })()}
          {/* The translation exists but is not set up: say so once, quietly, instead of hiding it. */}
          {!gemini && hebrewMissing && (
            <p className="text-muted text-xs">
              {t('subs.translateHint')} {settingsLink(t('subs.setUp'))}
            </p>
          )}
          {!cardActive && translate === 'busy' && !stuck && (() => {
            // The line under the button (translatewindow.ts): stopped with its ending, not answering, waiting in the line, not shown yet…
            const line = busyLine({ held: heldNow, silent, notShown, job: lastJob });
            if (!line.parts.length) return null;
            // The search of the sites is over once a reading of the pictures was asked: its line is not true any more.
            if (line.parts[0].key === 'subs.translateSearchingEnglish' && reading.status && reading.status.state !== 'none') return null;
            return <p className={line.tone === 'amber' ? 'text-xs text-amber-300' : 'text-muted text-xs'}>{line.parts.map((p) => t(p.key, p.values)).join('')}</p>;
          })()}
          {translate === 'busy' && stuck && (() => {
            // Its own translation stuck, or one ahead of it in the line (translatewindow.ts chooses the words).
            const block = stuckBlock(lastJob) ?? { text: 'subs.translateStuck', button: 'subs.translateRestart', again: true };
            return (
              <div className="space-y-2 rounded-lg border border-amber-500/40 p-3 text-xs text-amber-300">
                <p>{t(block.text)}</p>
                <button className="border-accent text-accent rounded-lg border px-3 py-1.5 disabled:opacity-50" disabled={restarting} onClick={restartTranslation}>
                  {restarting ? '…' : t(block.button)}
                </button>
              </div>
            );
          })()}
          {!cardActive && translate === 'slow' && <p className="text-xs text-amber-300">{t('subs.translateSlow')}</p>}
          {restartNoAnswer && translate === 'busy' && <p className="text-sm text-amber-300">{t('subs.translateRestartNoAnswer')}</p>}
          {error && (!errorCode || translationErrorShown(errorCode, reading.status, cardActive)) && !cardActive && <p className="text-sm text-red-400 [overflow-wrap:anywhere]">{error}</p>}
          {error && (!errorCode || translationErrorShown(errorCode, reading.status, cardActive)) && !cardActive && <RawDetails text={errorRaw} />}
          {/* The punctuation trial is over (its answer became Settings → Subtitles): only files it left beside a film are shown, with their removal. */}
          {status && kind === 'movie' && <SubtitleTrial kind={kind} id={id} />}

          {results && results.length === 0 && !searching && (
            // Without an account only the free sites were searched: "none found" alone would sound final.
            // With a site resting, "none found" would sound final: said on the sites that were asked.
            <p className="text-muted">
              {emptyResultKey(sites) ? t(emptyResultKey(sites)!) : accountSites ? t('subs.noResults') : <>{t('subs.noResultsFreeOnly')} {settingsLink(t('subs.toSettings'))}</>}
            </p>
          )}
          {results && results.length > 0 && (
            <ul className="space-y-2">
              {results.map((r) => (
                <li key={r.subtitle} className="border-line flex items-start gap-3 rounded-lg border p-3 text-sm">
                  <span className="bg-line shrink-0 rounded px-1.5 py-0.5 text-xs font-medium">{lang(r.language)}</span>
                  <div className="min-w-0 flex-1">
                    {/* The whole release name: it is what tells which subtitle matches the file. */}
                    <div className="break-all" dir="ltr" title={r.releases.join('\n')}>
                      {r.releases[0] ?? '—'}
                    </div>
                    <div className="text-muted text-xs">
                      <span dir="ltr">{r.provider}</span> · {t('subs.score')} <bdi dir="ltr">{r.score}%</bdi>
                      {r.hi ? ` · ${t('subs.hi')}` : ''}
                      {r.uploader ? (
                        <>
                          {' · '}
                          <bdi>{r.uploader}</bdi>
                        </>
                      ) : null}
                    </div>
                  </div>
                  {done.has(r.subtitle) ? (
                    <span className="shrink-0 text-xs text-green-400">✓ {t('subs.downloaded')}</span>
                  ) : (
                    <button className="border-accent text-accent shrink-0 rounded-lg border px-3 py-1 text-xs disabled:opacity-50" disabled={busy !== null} onClick={() => download(r)}>
                      {busy === r.subtitle ? '…' : t('subs.download')}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
