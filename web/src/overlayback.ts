/**
 * The Back entry of every overlay (a question, a sheet, the mini player's panel, the subtitles window), without React:
 * the phone's Back, a swipe back and the browser's Back close the thing on top, and only that.
 *
 * Each open overlay has its own entry in the browser's history: the page's state with the overlay's id and a key
 * added (React Router keeps its own `idx` and `key` in that state, and the Back button of a title's page reads
 * `idx`, so the state is copied, never replaced). A `history.back()` is not done when it returns: its popstate
 * comes later, and everything here is about that gap.
 *
 * Plain on purpose, over a history it is handed, so it is tested with a fake one (core/test/overlayback.test.ts).
 */
import { QuestionLine, type Ask } from './confirmline.ts';

/** What the helper needs of the browser: `window.history`, its popstate, and the page's path. */
export type BrowserHistory = {
  readonly state: unknown;
  pushState(state: unknown): void;
  replaceState(state: unknown): void;
  back(): void;
  forward(): void;
  /** Hear every popstate; gives back the way to stop. */
  listen(onPop: () => void): () => void;
  /** The page the browser shows now (its path). */
  page(): string;
};

/** One overlay's hold on its entry. */
export type Overlay = {
  readonly id: string;
  /** The overlay closed itself (a cross, an answer, nothing playing any more): its entry is given up. */
  close(): void;
};

type Entry = Overlay & { key: string; page: string; onBack: () => void; onLeave: () => void };

const KEY = 'overlayKey';
const PLACE = 'overlayPlace';
const field = (s: unknown, name: string): unknown => (s && typeof s === 'object' ? (s as Record<string, unknown>)[name] : undefined);
const keyOf = (s: unknown): string | null => {
  const k = field(s, KEY);
  return typeof k === 'string' ? k : null;
};
/**
 * Where an entry stands in the history, to tell Forward from Back: the router's own counter (`idx`), then the
 * helper's own place (`overlayPlace`). An overlay's entry carries the `idx` of the page under it, and so does a
 * page that took the place of an overlay's entry (the router keeps `idx` on a replace), so the counter alone
 * cannot tell them apart: each entry the helper pushes or replaces gets the next place of its own order. A
 * page's own entry has none (0).
 */
const placeOf = (s: unknown): [number, number] => {
  const idx = field(s, 'idx');
  const place = field(s, PLACE);
  const own = typeof place === 'number' ? place : keyOf(s) === null ? 0 : 1;
  return [typeof idx === 'number' ? idx : 0, own];
};
const above = (a: [number, number], b: [number, number]) => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);

/** How long a back of our own may take to be heard before new entries stop waiting for it. */
const BACK_LIMIT_MS = 2000;

export class OverlayBack {
  /** Our entries in the history, open, the top one last. A closed or done one is not here. */
  private stack: Entry[] = [];
  /** Opened while a back of ours was on its way: pushed when its popstate comes. */
  private waiting: Entry[] = [];
  /** Page changes asked while a back of ours was on its way (`leave`): made when its popstate comes. */
  private goes: (() => void)[] = [];
  /** Steps of ours (backs, and forwards over a dead entry) whose popstate has not come yet. */
  private pending = 0;
  private backs = 0;
  /** Where the browser stood when the helper last looked: a popstate onto a dead entry steps on the way it came. */
  private here: [number, number] = [0, 0];
  /**
   * The highest place seen or given in this visit: the next entry pushed or replaced gets the one after it. Raised
   * by every entry the helper looks at, so an entry made after a reload stands above those of the earlier load.
   */
  private last = 0;
  /** The key of an overlay's entry the router is to replace with a page, while it has not yet (see `leave`). */
  private replacing: string | null = null;
  private made = 0;
  /** Keys differ from one load of the page to the next, so an entry left by an earlier load is never taken for one of ours. */
  private stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  /** Key presses an overlay has already taken (Escape belongs to one overlay only). */
  private taken = new WeakSet<object>();
  private stop: (() => void) | null = null;
  private later: (f: () => void, ms: number) => void;

  constructor(
    private h: BrowserHistory,
    opts: { later?: (f: () => void, ms: number) => void } = {},
  ) {
    this.later = opts.later ?? ((f, ms) => void setTimeout(f, ms));
  }

  /** Once, when the page loads. An entry left behind by a reload belongs to nobody: the page goes back over it. */
  start() {
    if (this.stop) return;
    this.stop = this.h.listen(() => this.onPop());
    this.look();
    if (keyOf(this.h.state) !== null) this.goBack();
  }

  /**
   * An overlay opens: it gets its own entry. `onBack` is called when the owner's Back left that entry;
   * `onLeave` (by default `onBack`) when the page changed under an overlay opened on another page.
   * Opening an overlay that is already open (the development double run of an effect, a double tap) gives
   * back the same hold, with no second entry.
   */
  open(id: string, onBack: () => void, onLeave: () => void = onBack): Overlay {
    const same = [...this.stack, ...this.waiting].find((e) => e.id === id);
    if (same) {
      same.onBack = onBack;
      same.onLeave = onLeave;
      return same;
    }
    const e: Entry = {
      id,
      key: `${this.stamp}.${++this.made}`,
      page: this.h.page(),
      onBack,
      onLeave,
      close: () => this.close(e),
    };
    // Never a push while a back of ours is on its way: that back would then leave the new entry instead.
    if (this.pending > 0) this.waiting.push(e);
    else this.push(e);
    return e;
  }

  /**
   * Escape belongs to the overlay on top only. Every overlay listens to the window, in an order nobody keeps:
   * the first one on top takes the key press, and no other one acts on that same press after it.
   */
  escape(event: object, o: Overlay | null): boolean {
    if (!o || this.taken.has(event)) return false;
    const all = [...this.stack, ...this.waiting];
    if (all[all.length - 1] !== o) return false;
    this.taken.add(event);
    return true;
  }

  /**
   * The page changed (the layout calls this on every change of path). An overlay opened on another page is
   * closed as left: its entry is now under the new page's, so it is marked done, never gone back over at this
   * moment (that would undo the change of page); a Back that reaches it later goes on over it.
   */
  pageChanged() {
    if (this.replacing !== null) this.placeReplaced(this.replacing);
    this.look(); // the router moved without a popstate
    const page = this.h.page();
    const gone = [...this.stack, ...this.waiting].filter((e) => e.page !== page);
    if (!gone.length) return;
    this.stack = this.stack.filter((e) => !gone.includes(e));
    this.waiting = this.waiting.filter((e) => !gone.includes(e));
    for (const e of gone.reverse()) e.onLeave();
  }

  /**
   * The one way to go to another page from an overlay (a sheet's row, the subtitles window's link to Settings),
   * or right after one was closed (a question answered yes). Never navigate by hand around a close: a page
   * change made in the same task as a close's `history.back()` is undone by that back (the browser carries the
   * back out after the router's push; measured in Chromium). So `from`'s entry is given up here, without a
   * back, and `go` runs only when no back of the helper's is on its way: at once, or on that back's popstate
   * (or after the same limit as a waiting entry, when none comes). `go(replace)`: the new page takes the
   * place of the overlay's entry when the browser stands on it, so Back from there returns to the page. That
   * page gets a place of its own above the entries under it (it keeps the router's `idx` of the page under
   * the overlay): without it, Back from it onto another overlay entry of that page read as Forward, and
   * bounced for ever (the bar's check, its C6).
   */
  leave(go: (replace: boolean) => void, from: Overlay | null = null) {
    const e = from as Entry | null;
    // Given up: no longer open, never gone back over now; a Back that reaches it later goes on over it.
    const key = e && !drop(this.waiting, e) && drop(this.stack, e) ? e.key : null;
    const run = () => {
      const replace = key !== null && keyOf(this.h.state) === key;
      go(replace);
      if (replace) this.placeReplaced(key);
    };
    if (this.pending > 0) this.goes.push(run);
    else run();
  }

  /** The router wrote the new page's state over the overlay's entry (its own: our fields gone): give it its place. */
  private placeReplaced(key: string) {
    // Not written yet (a router that writes later): done when the layout tells of the move (`pageChanged`).
    this.replacing = keyOf(this.h.state) === key ? key : null;
    if (this.replacing !== null) return;
    const s = this.h.state;
    this.h.replaceState({ ...(s && typeof s === 'object' ? s : {}), [PLACE]: this.last + 1 });
    this.look();
  }

  /**
   * Whether a page may take a step of its own in the history now (the preview goes back one page once a hide is
   * recorded): no overlay open or waiting for its entry, no step of the helper's own on its way, and the browser on
   * a page's own entry, not on an overlay's (one nobody holds any more included). Otherwise such a step would land
   * on an overlay's entry and be taken for the owner's Back. Only reads. (An overlay waits for its entry only while
   * a step of the helper's is on its way, and is pushed or let go when the last one ends: the count says it.)
   */
  quiet(): boolean {
    return this.stack.length === 0 && this.pending === 0 && keyOf(this.h.state) === null;
  }

  /** Where the browser stands now, and the highest place seen. */
  private look() {
    this.here = placeOf(this.h.state);
    this.last = Math.max(this.last, this.here[1]);
  }

  private push(e: Entry) {
    const s = this.h.state;
    this.look();
    this.h.pushState({ ...(s && typeof s === 'object' ? s : {}), overlay: e.id, [KEY]: e.key, [PLACE]: this.last + 1 });
    this.look();
    this.stack.push(e);
  }

  private close(e: Entry) {
    if (drop(this.waiting, e)) return; // never in the history
    if (!drop(this.stack, e)) return; // already closed
    // Its entry is where the browser stands: back. Under another overlay's entry (a question above the panel),
    // or under a page the router put above it: left as done; the helper goes on over it when a Back reaches it.
    if (keyOf(this.h.state) === e.key) this.goBack();
  }

  private goBack() {
    this.step(-1);
  }

  private step(way: -1 | 1) {
    this.pending++;
    const mine = ++this.backs;
    if (way < 0) this.h.back();
    else this.h.forward();
    // A popstate that never comes (nothing to go back to) must not hold new entries for ever. A forward with
    // nothing beyond leaves the browser on the dead entry it was passing: then back over it after all.
    this.later(() => {
      if (mine !== this.backs || this.pending === 0) return;
      this.pending = 0;
      if (way > 0 && keyOf(this.h.state) !== null && !this.stack.some((e) => e.key === keyOf(this.h.state))) this.goBack();
      else this.flush();
    }, BACK_LIMIT_MS);
  }

  private onPop() {
    if (this.pending > 0) this.pending--;
    const key = keyOf(this.h.state);
    const from = this.here;
    this.look();
    const at = key === null ? -1 : this.stack.findIndex((e) => e.key === key);
    let left: Entry[] = [];
    // An entry nobody owns (done, left by a reload, under a page that changed): stepped over in the direction
    // the browser moved, so Forward reaches the page above it and Back the page under it.
    if (key !== null && at < 0) this.step(above(this.here, from) ? 1 : -1);
    // Every open overlay above the entry the browser landed on was left by this Back.
    else left = this.stack.splice(at + 1);
    if (this.pending === 0) this.flush();
    // Told after the helper is in order again: an overlay told may open another one at once (the next question).
    for (const e of left.reverse()) e.onBack();
  }

  private flush() {
    // A page change asked meanwhile first; an overlay that was waiting on a page now left is closed as left,
    // not pushed over the new page.
    for (const go of this.goes.splice(0)) go();
    const page = this.h.page();
    for (const e of this.waiting.splice(0)) {
      if (e.page === page) this.push(e);
      else e.onLeave();
    }
  }
}

function drop<T>(list: T[], x: T): boolean {
  const i = list.indexOf(x);
  if (i < 0) return false;
  list.splice(i, 1);
  return true;
}

/**
 * An entry held while something is on the screen, and kept while one thing on the screen follows another
 * (the line of questions: the next question takes the place of the one answered, with no back and push).
 */
export class HeldEntry {
  overlay: Overlay | null = null;
  constructor(
    private back: OverlayBack,
    private id: string,
    private onBack: () => void,
  ) {}

  shown(on: boolean) {
    if (on && !this.overlay) {
      const o: Overlay = this.back.open(this.id, () => {
        if (this.overlay === o) this.overlay = null;
        this.onBack();
      });
      this.overlay = o;
    } else if (!on && this.overlay) {
      const o = this.overlay;
      this.overlay = null;
      o.close();
    }
  }
}

/**
 * The line of questions with its Back entry (ConfirmHost): one entry while a question is on the screen; Back,
 * or a change of page, answers the question on the screen "no"; a question that follows is shown as before.
 */
export function questionsWithBack(back: OverlayBack, onShow: (a: Ask | null) => void, now?: () => number) {
  const held = new HeldEntry(back, 'question', () => {
    const a = line.current();
    if (a) line.answer(a, false);
  });
  const line: QuestionLine = new QuestionLine((a) => {
    held.shown(a !== null);
    onShow(a);
  }, now);
  return { line, held };
}

let one: OverlayBack | null = null;

/** The page's one helper, over the browser's own history. */
export function overlays(): OverlayBack {
  return (one ??= new OverlayBack({
    get state() {
      return window.history.state;
    },
    pushState: (s) => window.history.pushState(s, ''),
    replaceState: (s) => window.history.replaceState(s, ''),
    back: () => window.history.back(),
    forward: () => window.history.forward(),
    listen: (f) => {
      window.addEventListener('popstate', f);
      return () => window.removeEventListener('popstate', f);
    },
    page: () => window.location.pathname,
  }));
}
