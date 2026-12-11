import { useEffect, useState } from 'react';

/**
 * A short message at the bottom of the screen, e.g. "Couldn't cancel the download. Try again."
 * An action that failed used to change nothing on screen, so the owner could not tell whether it worked.
 */
type Toast = { text: string; error: boolean; id: number };
let push: ((t: Toast) => void) | null = null;
let next = 0;

export function showToast(text: string, opts: { error?: boolean } = {}) {
  push?.({ text, error: opts.error ?? true, id: ++next });
}

/** Put once on the page (in the layout). */
export function ToastHost() {
  const [toast, setToast] = useState<Toast | null>(null);
  useEffect(() => {
    push = setToast;
    return () => {
      push = null;
    };
  }, []);
  useEffect(() => {
    if (!toast) return;
    // Errors stay longer: they usually need reading.
    const id = setTimeout(() => setToast((cur) => (cur === toast ? null : cur)), toast.error ? 8000 : 4000);
    return () => clearTimeout(id);
  }, [toast]);
  if (!toast) return null;
  return (
    // A box across the screen (16 px from each side, centred on wide screens), never a pill: long Hebrew text wraps inside it.
    // Above what is used at the bottom (the bar, the mini player: the one number), and never lower than it always was.
    <div
      role="status"
      onClick={() => setToast(null)}
      style={{ bottom: 'max(6rem, calc(var(--bottom-used) + 1rem))' }}
      className={`fixed inset-x-4 z-50 mx-auto max-w-md rounded-xl px-4 py-2.5 text-sm font-medium shadow-lg ${toast.error ? 'border border-s-4 border-red-500/60 border-s-red-500 bg-[#1a0f12] text-red-100 shadow-black/60' : 'bg-accent text-black'}`}
    >
      {/* Five lines: the longest message (a planned download whose plan cannot be changed yet, in English at phone
          width) needs them whole, or its last sentence (when the next look comes) is cut off. */}
      <span className="line-clamp-5">{toast.text}</span>
    </div>
  );
}
