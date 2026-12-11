/**
 * The line of "Are you sure?" questions behind the confirm dialog (ConfirmDialog.tsx), without React: one on
 * the screen, the others waiting their turn in order.
 */
export type Ask = {
  text: string;
  /** The yes button removes or stops something: red, and never what a bare Enter presses. */
  danger?: boolean;
  /** The words of the two buttons ("Disconnect" / "Keep"); OK and Cancel when not given. */
  yes?: string;
  no?: string;
  resolve: (ok: boolean) => void;
};

export class QuestionLine {
  private list: Ask[] = [];
  // A question that comes up right as another is answered sits where the finger is: a second tap (or a held
  // Enter) in its first moment is not taken as its yes.
  private nextAt = 0;

  constructor(
    private onShow: (a: Ask | null) => void,
    private now: () => number = Date.now,
  ) {}

  current(): Ask | null {
    return this.list[0] ?? null;
  }

  push(a: Ask) {
    this.list.push(a);
    if (this.list.length === 1) this.onShow(a);
  }

  answer(a: Ask, ok: boolean) {
    if (this.list[0] !== a) return; // already answered (a double tap)
    if (ok && this.now() - this.nextAt < 400) return;
    this.list.shift();
    a.resolve(ok);
    const next = this.list[0] ?? null;
    this.nextAt = next ? this.now() : 0;
    this.onShow(next);
  }

  /** The dialog is gone (the setup wizard, a reload): every question still open is answered no. */
  closeAll() {
    for (const a of this.list.splice(0)) a.resolve(false);
  }
}

/**
 * What a key pressed anywhere answers: Escape no; Enter yes, but never for a dangerous question: there a bare
 * Enter presses nothing (`block`: the browser must not press the focused "no" either, so a held Enter from the
 * last screen does not close it). Only on the yes button itself, where the owner moved on purpose, does Enter
 * press it (the browser does that: nothing to answer here).
 */
export function keyAnswer(key: string, danger: boolean | undefined, onYesButton: boolean): { answer: boolean | null; block: boolean } {
  if (key === 'Escape') return { answer: false, block: false };
  if (key !== 'Enter') return { answer: null, block: false };
  if (!danger) return { answer: true, block: false };
  return { answer: null, block: !onYesButton };
}

/** The words of the two buttons: the question's own, or OK and Cancel (a caller not given words yet keeps its look). */
export function buttonWords(a: { yes?: string; no?: string }, t: (key: string) => string): { yes: string; no: string } {
  return { yes: a.yes ?? t('common.ok'), no: a.no ?? t('common.cancel') };
}
