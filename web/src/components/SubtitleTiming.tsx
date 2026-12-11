import { useEffect, useRef, useState } from 'react';
import { answerOrder } from '../answerorder.ts';
import { useTranslation } from 'react-i18next';
import { api, ApiError, type Kind } from '../api.ts';
import { READ_AGAIN_MS, WINDOW_LIMIT_MS, canGoBack, codeOf, endLine, keepsLine, missingFile, readFailLine, readsAgain, refusalLine, stateLine, stepTotal, withinLimit, type FileTiming, type Line } from '../subtiming.ts';
import RawDetails from './RawDetails.tsx';

/**
 * The timing of one subtitle file, opened under its row in the subtitles window (routes/subtiming.ts keeps how far the
 * file was moved). A tap asks Core for a TOTAL taken from the last answer, so a tap repeated after a lost answer asks
 * for the same total and moves nothing twice. While any act is out (a step as well as a re-time) it is read again every
 * 5 s, one read at a time, so the buttons come back by themselves when it ends. Its first line names the file the way
 * its row does (`name`). A request with no answer of Core's own (a network failure, a tunnel's bare status, nothing
 * within 95 s) says "no answer from home" and the file is read again; a read with no answer is tried again in 5 s.
 */
export default function SubtitleTiming({ kind, id, path, name }: { kind: Kind; id: number; path: string; name: string }) {
  const { t } = useTranslation();
  const [file, setFile] = useState<FileTiming | null>(null);
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState<Line | null>(null);
  const [words, setWords] = useState<string | null>(null);
  /** An act of this window (or a re-time it followed) ended: its end is said. */
  const [sayEnd, setSayEnd] = useState(false);
  const alive = useRef(true);
  /** The file as last read, for a read that runs later (its timer). */
  const known = useRef<FileTiming | null>(null);
  known.current = file;
  /** The next read after one with no answer. */
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (retry.current) clearTimeout(retry.current);
    };
  }, []);

  // Answers can come back out of order: a read sent before a tap's answer came must not bring back, after it, the
  // state from before the tap (the old total with no Back, while home holds the new one).
  const order = useRef(answerOrder()).current;
  const read = async () => {
    if (retry.current) clearTimeout(retry.current);
    retry.current = null;
    const fresh = order.send();
    const r = await api.subtitleTiming(kind, id).catch((e) => e);
    if (!alive.current || !fresh()) return;
    if (r instanceof Error) {
      const code = codeOf(r);
      // No answer of Core's own, or an act out that must be seen to end: read again in 5 s.
      if (code == null || readsAgain(known.current)) retry.current = setTimeout(() => alive.current && void read(), READ_AGAIN_MS);
      // Before any tap only what can be true: never "the engine did not move the file", never "you can tap again". With
      // the file already shown, a read with no answer leaves the line as it is (the buttons it shows still work).
      if (code != null || !known.current) setError({ ...readFailLine(code), byRead: true });
      return;
    }
    const f = (r.files as FileTiming[]).find((x) => x.path === path) ?? null;
    if (!f) {
      // The disk did not answer: the file may well be there. What is shown stays, and it is read again in 5 s.
      const miss = missingFile(r.folderRead);
      setError({ ...miss.line, byRead: true });
      if (miss.keep) {
        retry.current = setTimeout(() => alive.current && void read(), READ_AGAIN_MS);
        return;
      }
    } else setError((e) => (keepsLine(e, f) ? e : null));
    setFile(f);
  };
  useEffect(() => {
    void read();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, id, path]);
  // An act out (a step or a re-time): read again every 5 s (a re-time's progress, then any act's end), the next read only
  // once this one answered.
  useEffect(() => {
    if (!readsAgain(file)) return;
    const timer = setTimeout(() => {
      setSayEnd(true);
      void read();
    }, READ_AGAIN_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file]);

  const act = async (send: () => Promise<{ timing: FileTiming }>) => {
    setPosting(true);
    setError(null);
    setWords(null);
    try {
      const r = await withinLimit(send(), WINDOW_LIMIT_MS);
      if (!alive.current) return;
      order.applied();
      setFile(r.timing);
      setSayEnd(true);
    } catch (e) {
      if (!alive.current) return;
      // No answer from home (Core's own code missing): the move may have been applied or not. The file is read again,
      // so a re-time that did begin shows as running; a tap again asks for a total from that answer, never twice.
      const code = codeOf(e);
      const line = refusalLine(code);
      // "You can tap again" is true over the total this tap was computed from: the line remembers it (`keepsLine`).
      if (line) setError(code == null && file ? { ...line, from: { total: file.total, origin: file.origin } } : line);
      if (e instanceof ApiError && code && typeof e.info.words === 'string') setWords(e.info.words);
      const timing = e instanceof ApiError && code ? (e.info.timing as FileTiming | undefined) : undefined;
      if (timing) (order.applied(), setFile({ ...timing, path }));
      else if (code == null || code === 'changed' || code === 'no_answer') await read();
    } finally {
      if (alive.current) setPosting(false);
    }
  };
  const move = (total: number) => file && act(() => api.moveSubtitle(kind, id, path, total, file.origin));

  const busy = posting || !file || !!file.act;
  return (
    <TimingBody
      t={t}
      path={path}
      name={name}
      file={file}
      busy={busy}
      sayEnd={sayEnd}
      error={error}
      words={words}
      onMove={(total) => void move(total)}
      onRetime={() => void act(() => api.retimeSubtitle(kind, id, path))}
    />
  );
}

/**
 * What the control shows, from the file as Core last told it (no state of its own, no hook: `t` is given). Every line
 * comes from the helpers of `subtiming.ts` (the state line, "Back", the end), which the plain tests check
 * (core/test/subtimingwindow.test.ts); a plain test renders this too, so its line is the helpers' line.
 */
export function TimingBody({
  t,
  path,
  name,
  file,
  busy,
  sayEnd,
  error,
  words,
  onMove,
  onRetime,
  now = Date.now(),
}: {
  t: (key: string, values?: Record<string, unknown>) => string;
  path: string;
  name: string;
  file: FileTiming | null;
  busy: boolean;
  sayEnd: boolean;
  error: Line | null;
  words: string | null;
  onMove: (total: number) => void;
  onRetime: () => void;
  now?: number;
}) {
  const state = file ? stateLine(file) : null;
  // The last end is said after an act of this window, and for ten minutes after it ended (a re-time ended while the window was shut).
  const recent = !!file?.last && now - file.last.at < 10 * 60_000;
  const end = file && (sayEnd || recent) ? endLine(file) : null;
  const btn = 'border-accent text-accent rounded-lg border px-3 py-1.5 text-xs disabled:opacity-50';
  return (
    <div className="space-y-2 rounded-lg border border-white/10 p-3 text-sm" data-timing={path}>
      {/* Which file it moves, named as its row names it (with a Hebrew and an English file both listed). */}
      <p className="text-xs font-medium" data-timing-of>
        {t('subs.timing.of', { name })}
      </p>
      <div className="flex flex-wrap gap-2">
        <button className={btn} disabled={busy} onClick={() => file && onMove(stepTotal(file, -1))}>
          {t('subs.timing.earlier')}
        </button>
        <button className={btn} disabled={busy} onClick={() => file && onMove(stepTotal(file, 1))}>
          {t('subs.timing.later')}
        </button>
        <button className={btn} disabled={busy} onClick={onRetime}>
          {t('subs.timing.retime')}
        </button>
      </div>
      {state && (
        <p className="text-muted text-xs" data-timing-state>
          {t(state.key, state.values)}
          {state.percent != null ? ` ${state.percent}%` : ''}
          {file && canGoBack(file) && (
            <>
              {' '}
              <button className="text-accent underline disabled:opacity-50" disabled={busy} onClick={() => onMove(0)}>
                {t('subs.timing.back')}
              </button>
            </>
          )}
        </p>
      )}
      {end && <p className="text-xs text-green-300">{t(end.key, end.values)}</p>}
      {error && <p className="text-xs text-amber-300">{t(error.key, error.values)}</p>}
      {error && words && <RawDetails text={words} />}
    </div>
  );
}
