import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { QuestionLine, buttonWords, keyAnswer, type Ask } from '../confirmline.ts';
import { overlays, questionsWithBack, type HeldEntry } from '../overlayback.ts';
import { lockScroll } from './Sheet.tsx';

/**
 * "Are you sure?" in CineHarbor's own look. The browser's confirm() shows the page's address
 * ("The page at http://192.168.1.10:8080 says") and looks foreign, especially in the Android app.
 * `yes` / `no`: the words of the two buttons ("Disconnect" / "Keep"), so the answer is read, not guessed.
 * `danger`: the yes button is red, the "no" button holds the focus, and a bare Enter presses nothing.
 */
let show: ((a: Ask) => void) | null = null;

export function askConfirm(text: string, opts: { danger?: boolean; yes?: string; no?: string } = {}): Promise<boolean> {
  // Before the dialog is on the page (should not happen): the plain browser question.
  if (!show) return Promise.resolve(window.confirm(text));
  return new Promise((resolve) => show!({ text, ...opts, resolve }));
}

/**
 * Put once on the page (in the layout). A question asked while another is on the screen waits its turn: a
 * late one (an answer from Home that took seconds) used to take the place of the open one, and the tap meant
 * for the question read went to the other.
 */
export function ConfirmHost() {
  const { t } = useTranslation();
  const [ask, setAsk] = useState<Ask | null>(null);
  const line = useRef<QuestionLine | null>(null);
  // One history entry while a question is on the screen (kept while the next of the line takes its place):
  // the phone's Back answers the question on the screen "no", and closes nothing under it.
  const entry = useRef<HeldEntry | null>(null);
  const yesRef = useRef<HTMLButtonElement | null>(null);
  const noRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const { line: l, held } = questionsWithBack(overlays(), setAsk);
    line.current = l;
    entry.current = held;
    show = (a) => l.push(a);
    return () => {
      show = null;
      l.closeAll();
      held.shown(false);
    };
  }, []);
  useEffect(() => {
    if (!ask) return;
    // Each question, also one that follows another in the same dialog: the safe button of a dangerous one.
    (ask.danger ? noRef : yesRef).current?.focus();
    const onKey = (e: KeyboardEvent) => {
      // Escape belongs to the overlay on top only (the question is always above what asked it).
      if (e.key === 'Escape' && !overlays().escape(e, entry.current?.overlay ?? null)) return;
      const k = keyAnswer(e.key, ask.danger, document.activeElement === yesRef.current);
      if (k.block) e.preventDefault();
      if (k.answer !== null) answer(k.answer);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ask]);
  // The page behind does not scroll while a question is on the screen: the sheets' own lock (counted, so the
  // question's end never frees the page under a window still open).
  const asking = !!ask;
  useEffect(() => (asking ? lockScroll() : undefined), [asking]);
  const answer = (ok: boolean) => {
    if (ask) line.current?.answer(ask, ok);
  };
  if (!ask) return null;
  const words = buttonWords(ask, t);
  // A question with its own words shows which button has the focus (a ring), so the safe one is seen to be it.
  const ring = ask.yes ? 'focus:outline-none focus:ring-2 focus:ring-sky-300' : '';
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4" onClick={() => answer(false)}>
      <div role="alertdialog" aria-modal="true" className="bg-panel border-line w-full max-w-sm space-y-5 rounded-2xl border p-5 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <p className="text-base leading-relaxed whitespace-pre-line">{ask.text}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button ref={noRef} className={`text-muted rounded-lg px-4 py-2 ${ask.yes ? 'border-line border' : ''} ${ring}`} onClick={() => answer(false)}>
            {words.no}
          </button>
          <button
            ref={yesRef}
            className={`rounded-lg px-4 py-2 font-medium ${ask.danger ? 'bg-red-500 text-white' : 'bg-accent text-black'} ${ring}`}
            onClick={() => answer(true)}
          >
            {words.yes}
          </button>
        </div>
      </div>
    </div>
  );
}
