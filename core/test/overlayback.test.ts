import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OverlayBack, questionsWithBack, type BrowserHistory, type Overlay } from '../../web/src/overlayback.ts';
import type { Ask } from '../../web/src/confirmline.ts';

// The Back entry of every overlay (web/src/overlayback.ts: the questions, the mini player's panel, the subtitles
// window), over a fake browser history. Each test writes out the history, entry by entry: `P` is the page's own
// entry (the router's), `M` the panel's, `Q` a question's, `*` where the browser stands.

type State = Record<string, unknown> | null;

/**
 * A browser's history as far as the helper sees it. A push lands at once; a Back (the helper's own or the
 * browser's button) is only asked for, and is carried out later, one step at a time, each with its popstate
 * (`settle`): what goes wrong here goes wrong in that gap.
 */
class FakeHistory implements BrowserHistory {
  entries: { state: State; path: string }[];
  at: number;
  backs = 0;
  private steps: number[] = [];
  private listeners = new Set<() => void>();
  private routerKeys = 0;
  constructor(entries: { state: State; path: string }[], at = entries.length - 1) {
    this.entries = entries;
    this.at = at;
  }
  get state() {
    return this.entries[this.at].state;
  }
  page() {
    return this.entries[this.at].path;
  }
  pushState(state: unknown) {
    this.entries.splice(this.at + 1);
    this.entries.push({ state: structuredClone(state) as State, path: this.page() });
    this.at++;
  }
  replaceState(state: unknown) {
    this.entries[this.at] = { state: structuredClone(state) as State, path: this.page() };
  }
  back() {
    this.backs++;
    this.steps.push(-1);
  }
  forward() {
    this.steps.push(1);
  }
  listen(onPop: () => void) {
    this.listeners.add(onPop);
    return () => this.listeners.delete(onPop);
  }
  /** The browser's own Back and Forward buttons (or the phone's Back). */
  pressBack() {
    this.steps.push(-1);
  }
  pressForward() {
    this.steps.push(1);
  }
  /** A long press on the browser's Back: a jump over several entries at once, one popstate. */
  pressBackBy(n: number) {
    this.steps.push(-n);
  }
  /** The router goes to another page, as React Router does: a state of its own, no popstate. */
  navigate(path: string, replace = false) {
    const idx = ((this.state?.idx as number) ?? 0) + (replace ? 0 : 1);
    const entry = { state: { usr: null, key: `r${++this.routerKeys}`, idx }, path };
    if (replace) this.entries[this.at] = entry;
    else {
      this.entries.splice(this.at + 1);
      this.entries.push(entry);
      this.at++;
    }
  }
  /** The browser carries out the traversals asked for, one at a time, each heard as a popstate. */
  settle() {
    for (let guard = 0; this.steps.length; guard++) {
      assert.ok(guard < 50, 'the helper keeps going back');
      const to = this.at + this.steps.shift()!;
      if (to < 0 || to >= this.entries.length) continue;
      this.at = to;
      for (const f of [...this.listeners]) f();
    }
  }
  /** A reload: the same entries, the page standing where it was; nothing listens and nothing is on its way. */
  reload() {
    return new FakeHistory(structuredClone(this.entries), this.at);
  }
  /** The entries as letters: the overlay's id, or the router's key for a page's own entry. */
  shape() {
    return this.entries.map((e, i) => `${(e.state?.overlay as string) ?? e.state?.key}${i === this.at ? '*' : ''}`).join(' ');
  }
}

// The router's own keys: what the Back button of a title's page reads (`idx`, Hero.tsx) and React Router finds
// its place by (`key`). The page's entry is the second one, opened from the list.
const page = () =>
  new FakeHistory([
    { state: { usr: null, key: 'list', idx: 0 }, path: '/tv' },
    { state: { usr: null, key: 'P', idx: 1 }, path: '/tv/7' },
  ]);

/** Every overlay entry carries the router's keys of the page entry under it, and the page's own entries are untouched. */
function routerKeysKept(h: FakeHistory) {
  assert.deepEqual(h.entries[0].state, { usr: null, key: 'list', idx: 0 });
  assert.deepEqual(h.entries[1].state, { usr: null, key: 'P', idx: 1 });
  for (const e of h.entries.slice(2)) {
    if (e.state?.overlay === undefined) continue;
    assert.equal(e.state.usr, null);
    assert.ok(typeof e.state.key === 'string' && typeof e.state.idx === 'number', JSON.stringify(e.state));
  }
}

function helper(h: FakeHistory) {
  const timers: (() => void)[] = [];
  const back = new OverlayBack(h, { later: (f) => timers.push(f) });
  back.start();
  return { back, timers };
}

/** An overlay wired the way MiniPlayer and SubtitlesDialog wire theirs: the entry in a ref, Back closes it. */
function overlay(back: OverlayBack, id: string) {
  const o = {
    open: false,
    entry: null as Overlay | null,
    backs: 0,
    show() {
      o.open = true;
      if (!o.entry) o.entry = back.open(id, () => ((o.entry = null), (o.open = false), o.backs++));
    },
    close() {
      const e = o.entry;
      o.entry = null;
      e?.close();
      o.open = false;
    },
    escape(ev: object) {
      if (o.open && back.escape(ev, o.entry)) o.close();
    },
  };
  return o;
}

/** The questions' host as ConfirmHost wires it: the real line, with its Back entry. */
function questions(back: OverlayBack) {
  let clock = 10_000;
  const shown: (string | null)[] = [];
  const answers: Record<string, boolean> = {};
  const { line, held } = questionsWithBack(back, (a) => shown.push(a?.text ?? null), () => clock);
  const ask = (text: string) => line.push({ text, resolve: (ok) => (answers[text] = ok) } as Ask);
  const tap = (ok: boolean) => line.answer(line.current()!, ok);
  const escape = (ev: object) => {
    if (line.current() && back.escape(ev, held.overlay)) tap(false);
  };
  return { line, held, shown, answers, ask, tap, escape, wait: (ms: number) => (clock += ms) };
}

test('an overlay, then Back: the overlay closes and the page stays where it was', () => {
  const h = page();
  const { back } = helper(h);
  const m = overlay(back, 'miniPlayer');
  m.show();
  assert.equal(h.shape(), 'list P miniPlayer*');
  h.pressBack();
  h.settle();
  assert.equal(h.shape(), 'list P* miniPlayer');
  assert.equal(m.open, false);
  assert.equal(m.backs, 1);
  routerKeysKept(h);
  // Closed by its own cross instead: one back of its own, and nothing told twice.
  m.show();
  m.close();
  h.settle();
  assert.equal(h.shape(), 'list P* miniPlayer');
  assert.equal(m.backs, 1);
  assert.equal(h.backs, 1);
  routerKeysKept(h);
});

test('an overlay and a question above it: yes and no close the question only, and the overlay keeps its own entry', () => {
  for (const ok of [true, false]) {
    const h = page();
    const { back } = helper(h);
    const m = overlay(back, 'miniPlayer');
    const q = questions(back);
    m.show();
    q.ask('Turn off the TV?');
    assert.equal(h.shape(), 'list P miniPlayer question*');
    q.tap(ok);
    assert.deepEqual(q.answers, { 'Turn off the TV?': ok });
    h.settle();
    assert.equal(h.shape(), 'list P miniPlayer* question');
    assert.equal(m.open, true);
    // The panel's Back is still its own.
    h.pressBack();
    h.settle();
    assert.equal(h.shape(), 'list P* miniPlayer question');
    assert.equal(m.open, false);
    routerKeysKept(h);
  }
});

test('Back on a question over an overlay answers the question no, and only the question', () => {
  const h = page();
  const { back } = helper(h);
  const m = overlay(back, 'subtitles');
  const q = questions(back);
  m.show();
  q.ask('Delete this subtitle?');
  h.pressBack();
  h.settle();
  assert.deepEqual(q.answers, { 'Delete this subtitle?': false });
  assert.deepEqual(q.shown, ['Delete this subtitle?', null]);
  assert.equal(m.open, true);
  assert.equal(m.backs, 0);
  assert.equal(h.shape(), 'list P subtitles* question');
  h.pressBack();
  h.settle();
  assert.equal(m.open, false);
  assert.equal(h.shape(), 'list P* subtitles question');
  assert.equal(h.backs, 0); // the helper itself never went back: each Back was the owner's
  routerKeysKept(h);
});

test('one Escape over a question and an overlay answers the question only, whichever heard the key first', () => {
  for (const questionFirst of [true, false]) {
    const h = page();
    const { back } = helper(h);
    const m = overlay(back, 'miniPlayer');
    const q = questions(back);
    m.show();
    q.ask('Turn off the TV?');
    const key = {}; // one keydown, heard by both listeners on the window
    if (questionFirst) {
      q.escape(key);
      m.escape(key);
    } else {
      m.escape(key);
      q.escape(key);
    }
    assert.deepEqual(q.answers, { 'Turn off the TV?': false });
    assert.equal(m.open, true, `questionFirst=${questionFirst}`);
    h.settle();
    assert.equal(h.shape(), 'list P miniPlayer* question');
    // The next Escape is the panel's.
    m.escape({});
    h.settle();
    assert.equal(m.open, false);
    assert.equal(h.shape(), 'list P* miniPlayer question');
    routerKeysKept(h);
  }
});

test('a second question in the line keeps the entry of the first when the first is answered by a tap, and gets its own when the first is answered by Back', () => {
  // By a tap: [P, Q*] stays [P, Q*] while B takes A's place; B's answer gives it up: [P*].
  {
    const h = page();
    const { back } = helper(h);
    const q = questions(back);
    q.ask('A');
    q.ask('B');
    assert.equal(h.shape(), 'list P question*');
    q.tap(true);
    assert.equal(h.backs, 0); // no back then push in one task
    assert.equal(h.shape(), 'list P question*');
    assert.deepEqual(q.shown, ['A', 'B']);
    q.wait(400);
    q.tap(false);
    h.settle();
    assert.equal(h.shape(), 'list P* question');
    assert.deepEqual(q.answers, { A: true, B: false });
    routerKeysKept(h);
  }
  // By Back: [P, Q*] -> Back -> [P*], A answered no, B shown with an entry of its own: [P, Q*].
  {
    const h = page();
    const { back } = helper(h);
    const q = questions(back);
    q.ask('A');
    q.ask('B');
    h.pressBack();
    h.settle();
    assert.deepEqual(q.answers, { A: false });
    assert.equal(q.line.current()?.text, 'B');
    assert.equal(h.shape(), 'list P question*');
    // B is guarded as today: a yes in its first 400 ms is not taken.
    q.tap(true);
    assert.deepEqual(q.answers, { A: false });
    // And the next Back answers B, not anything under it.
    h.pressBack();
    h.settle();
    assert.deepEqual(q.answers, { A: false, B: false });
    assert.equal(h.shape(), 'list P* question');
    assert.equal(h.backs, 0);
    routerKeysKept(h);
  }
});

test('an overlay opened while a back of the helper is on its way gets its entry on that popstate, and the late popstate does not close it', () => {
  // [P, M*]: close -> back asked (the browser still on M) -> open again in the same task: no push yet.
  // The popstate lands on P; then the new entry is pushed: [P, M*].
  const h = page();
  const { back } = helper(h);
  const m = overlay(back, 'miniPlayer');
  m.show();
  m.close();
  m.show();
  assert.equal(h.shape(), 'list P miniPlayer*'); // the old entry: nothing pushed over it
  h.settle();
  assert.equal(h.shape(), 'list P miniPlayer*');
  assert.equal(m.open, true);
  assert.equal(m.backs, 0);
  // A question asked in that moment waits the same way, and then stands above the panel.
  const q = questions(back);
  m.close();
  m.show();
  q.ask('Turn off the TV?');
  h.settle();
  assert.equal(h.shape(), 'list P miniPlayer question*');
  h.pressBack();
  h.settle();
  assert.deepEqual(q.answers, { 'Turn off the TV?': false });
  assert.equal(m.open, true);
  routerKeysKept(h);
});

test('a back whose popstate never comes holds new entries only for a while', () => {
  const h = page();
  const { back, timers } = helper(h);
  const m = overlay(back, 'miniPlayer');
  m.show();
  m.close(); // its popstate is lost (the fake never settles it)
  (h as unknown as { steps: number[] }).steps.length = 0;
  m.show();
  assert.equal(h.shape(), 'list P miniPlayer*');
  for (const f of timers.splice(0)) f();
  assert.equal(h.shape(), 'list P miniPlayer miniPlayer*');
});

test('the panel closing by itself under an open question leaves the question, and the next Back answers the question, not the panel', () => {
  // [P, M, Q*]: nothing plays any more -> the panel closes: its entry is marked done, no back.
  // Back -> lands on M's entry: Q answered no; nobody owns M's entry -> back once more -> [P*].
  const h = page();
  const { back } = helper(h);
  const m = overlay(back, 'miniPlayer');
  const q = questions(back);
  m.show();
  q.ask('Turn off the TV?');
  m.close();
  h.settle();
  assert.equal(h.backs, 0);
  assert.equal(q.line.current()?.text, 'Turn off the TV?');
  assert.equal(h.shape(), 'list P miniPlayer question*');
  h.pressBack();
  h.settle();
  assert.deepEqual(q.answers, { 'Turn off the TV?': false });
  assert.equal(m.backs, 0);
  assert.equal(h.shape(), 'list P* miniPlayer question');
  routerKeysKept(h);

  // The same, the question answered by a tap: its back lands on the done entry, and the helper goes on over it.
  const h2 = page();
  const b2 = helper(h2).back;
  const m2 = overlay(b2, 'miniPlayer');
  const q2 = questions(b2);
  m2.show();
  q2.ask('Turn off the TV?');
  m2.close();
  q2.tap(true);
  h2.settle();
  assert.equal(h2.shape(), 'list P* miniPlayer question');
  assert.equal(h2.backs, 2);
  routerKeysKept(h2);
});

test('a reload leaves no entry behind: the page goes back over every marked entry once it loads', () => {
  for (const shape of ['miniPlayer', 'miniPlayer question']) {
    const h = page();
    const { back } = helper(h);
    const m = overlay(back, 'miniPlayer');
    m.show();
    if (shape.includes('question')) questions(back).ask('Turn off the TV?');
    assert.equal(h.shape(), `list P ${shape.replace(/(\w+)$/, '$1*')}`);
    const after = h.reload();
    helper(after);
    after.settle();
    assert.equal(after.shape(), `list P* ${shape}`);
    // And the page that was loaded on its own entry does nothing.
    const plain = page();
    helper(plain);
    plain.settle();
    assert.equal(plain.backs, 0);
    routerKeysKept(after);
  }
});

test('Forward onto an entry nobody owns at the end of the history comes back to the page after the limit; onto one still open it stays', () => {
  const h = page();
  const { back, timers } = helper(h);
  const m = overlay(back, 'miniPlayer');
  m.show();
  h.pressBack();
  h.settle();
  assert.equal(h.shape(), 'list P* miniPlayer');
  h.pressForward();
  h.settle();
  // Forward goes on forward over it (A2), and there is nothing beyond: no popstate comes. After the limit the
  // helper goes back over the dead entry instead of leaving the browser standing on it.
  assert.equal(h.shape(), 'list P miniPlayer*');
  for (const f of timers.splice(0)) f();
  h.settle();
  assert.equal(h.shape(), 'list P* miniPlayer');
  assert.equal(m.open, false);
  // A question answered by Back over the open panel, then Forward: back on the panel's entry, the panel open.
  const q = questions(back);
  m.show();
  q.ask('Turn off the TV?');
  h.pressBack();
  h.settle();
  h.pressForward();
  h.settle();
  for (const f of timers.splice(0)) f(); // nothing beyond the answered question's entry: back after the limit
  h.settle();
  assert.equal(h.shape(), 'list P miniPlayer* question');
  assert.equal(m.open, true);
  routerKeysKept(h);
});

test('a change of page with a question open answers it no and leaves its entry where it is, gone back over when reached', () => {
  // [P, Q*] -> the router opens another page: [P, Q, X*] -> the question is answered no, no back.
  // A question waiting in the line comes up on the new page with an entry of its own: [P, Q, X, Q'*].
  const h = page();
  const { back } = helper(h);
  const q = questions(back);
  q.ask('A');
  q.ask('B');
  h.navigate('/tv');
  back.pageChanged();
  assert.equal(h.backs, 0);
  assert.deepEqual(q.answers, { A: false });
  assert.equal(h.shape(), 'list P question r1 question*');
  h.pressBack();
  h.settle();
  assert.deepEqual(q.answers, { A: false, B: false });
  assert.equal(h.shape(), 'list P question r1* question');
  // Back from the new page lands on A's old entry: nobody owns it, so on to the page under it.
  h.pressBack();
  h.settle();
  assert.equal(h.shape(), 'list P* question r1 question');
  routerKeysKept(h);

  // An overlay of the page that is still open is not touched by a change of page it was opened on.
  const h2 = page();
  const b2 = helper(h2).back;
  const m = overlay(b2, 'miniPlayer');
  m.show();
  b2.pageChanged();
  assert.equal(m.open, true);
  h2.navigate('/movies');
  b2.pageChanged();
  assert.equal(m.open, false);
  assert.equal(m.backs, 1); // told, as by Back
  assert.equal(h2.shape(), 'list P miniPlayer r1*');
});

/** A row of an overlay that leads to another page, as the components do it: the helper's one way of leaving. */
function leave(back: OverlayBack, h: FakeHistory, path: string, from: { entry: Overlay | null; open: boolean } | null = null) {
  const e = from?.entry ?? null;
  if (from) (from.entry = null), (from.open = false);
  // The router's push is synchronous; the layout hears of the new page later, from an effect (pageChanged).
  back.leave((replace) => h.navigate(path, replace), e);
}

test('an overlay\'s link to another page takes the place of the overlay\'s entry, and Back from there returns to the page (the subtitles window\'s link to Settings)', () => {
  const h = page();
  const { back } = helper(h);
  const s = overlay(back, 'subtitles');
  s.show();
  leave(back, h, '/settings', s);
  h.settle();
  back.pageChanged(); // the layout's effect, after the render of the new page
  assert.equal(h.shape(), 'list P r1*');
  assert.equal(h.backs, 0);
  h.pressBack();
  h.settle();
  assert.equal(h.shape(), 'list P* r1');
  routerKeysKept(h);
});

test('a page change asked right after a question was answered waits for that question\'s back, and is not undone by it', () => {
  // The checker's X14: [P, Q*] -> yes -> back asked; the router's push in that same task used to land first,
  // and the back then undid it (measured in Chromium). Through the helper the push comes on that popstate.
  const h = page();
  const { back } = helper(h);
  const q = questions(back);
  q.ask('Delete the movie?');
  h.settle();
  q.tap(true);
  leave(back, h, '/movies');
  assert.equal(h.page(), '/tv/7'); // not yet: the question's back is on its way
  h.settle();
  back.pageChanged(); // the layout's effect, after the render of the new page
  assert.equal(h.page(), '/movies', `the router's page was undone: ${h.shape()}`);
  assert.equal(h.shape(), 'list P r1*');
  // Back from there returns to the page the question was asked on.
  h.pressBack();
  h.settle();
  assert.equal(h.shape(), 'list P* r1');
  routerKeysKept(h);
});

test('a page change asked while a back never comes is made after the same limit as a waiting entry', () => {
  const h = page();
  const { back, timers } = helper(h);
  const q = questions(back);
  q.ask('Delete the movie?');
  q.tap(true);
  (h as unknown as { steps: number[] }).steps.length = 0; // that back's popstate is lost
  leave(back, h, '/movies');
  assert.equal(h.page(), '/tv/7');
  for (const f of timers.splice(0)) f();
  assert.equal(h.page(), '/movies');
});

test('an overlay that waited for its entry on a page left meanwhile is closed as left, not pushed over the new page', () => {
  const h = page();
  const { back } = helper(h);
  const q = questions(back);
  const m = overlay(back, 'miniPlayer');
  q.ask('Delete the movie?');
  h.settle();
  q.tap(true); // back on its way
  m.show(); // waits for that popstate
  leave(back, h, '/movies');
  h.settle();
  back.pageChanged(); // the layout's effect, after the render of the new page
  assert.equal(h.shape(), 'list P r1*');
  assert.equal(m.open, false);
  assert.equal(m.backs, 1); // told, as by a change of page
});

test('a sheet\'s row to another page, while a question\'s back is on its way, lands on that page with Back to the page under the sheet', () => {
  // [P, S, Q*]: the question is answered (back on its way), and in the same task the sheet's row leaves.
  // The sheet's entry is given up; once the back lands on it, nobody owns it: the helper goes on over it, and
  // only then the router's page is pushed: [P, r1*].
  const h = page();
  const { back } = helper(h);
  const s = overlay(back, 'sheet');
  const q = questions(back);
  s.show();
  q.ask('Switch?');
  h.settle();
  q.tap(false);
  leave(back, h, '/settings', s);
  h.settle();
  back.pageChanged(); // the layout's effect, after the render of the new page
  assert.equal(h.page(), '/settings', h.shape());
  assert.equal(h.shape(), 'list P r1*');
  assert.equal(s.backs, 0);
  h.pressBack();
  h.settle();
  assert.equal(h.shape(), 'list P* r1');
  routerKeysKept(h);
});

test('Forward after a page change made under a question reaches the new page again (the checker\'s X17)', () => {
  // [P, Q*] -> the router opens /settings: [P, Q(done), r1*]. Back lands on Q's entry: on back to P.
  // Forward from P lands on Q's entry again: on forward to /settings, not back to P.
  const h = page();
  const { back } = helper(h);
  const q = questions(back);
  q.ask('Q');
  h.settle();
  h.navigate('/settings');
  back.pageChanged();
  h.pressBack();
  h.settle();
  assert.equal(h.shape(), 'list P* question r1');
  h.pressForward();
  h.settle();
  assert.equal(h.page(), '/settings', `Forward bounced: ${h.shape()}`);
  assert.equal(h.shape(), 'list P question r1*');
  // And Back from there goes over the dead entry again, back to the page.
  h.pressBack();
  h.settle();
  assert.equal(h.shape(), 'list P* question r1');
  routerKeysKept(h);
});

test('Forward over two dead entries of the same page reaches the page above them', () => {
  // [P, M(done), Q(done), r1*]: both overlays closed while the router left; Back twice-over, Forward twice-over.
  const h = page();
  const { back } = helper(h);
  const m = overlay(back, 'miniPlayer');
  const q = questions(back);
  m.show();
  q.ask('Q');
  h.navigate('/settings');
  back.pageChanged();
  assert.equal(h.shape(), 'list P miniPlayer question r1*');
  h.pressBack();
  h.settle();
  assert.equal(h.shape(), 'list P* miniPlayer question r1');
  h.pressForward();
  h.settle();
  assert.equal(h.shape(), 'list P miniPlayer question r1*');
});

test('two opens of the same overlay in one task push one entry, and one close gives it up', () => {
  const h = page();
  const { back } = helper(h);
  let closedByBack = 0;
  const a = back.open('subtitles', () => closedByBack++);
  const b = back.open('subtitles', () => closedByBack++); // the development double run, or a double tap
  assert.equal(a, b);
  assert.equal(h.shape(), 'list P subtitles*');
  a.close();
  b.close();
  h.settle();
  assert.equal(h.backs, 1);
  assert.equal(h.shape(), 'list P* subtitles');
  assert.equal(closedByBack, 0);
  routerKeysKept(h);
});

test('an overlay opened while the helper goes back over a dead entry gets its entry only after the last of those backs', () => {
  // [P, M(done), Q*]: the panel closed itself under the question; the question is answered (back on its way)
  // and a sheet opens in that moment. The back lands on M's dead entry and the helper goes back once more: the
  // sheet must wait for that second back too, or it is pushed over M and that back closes it unseen.
  const h = page();
  const { back } = helper(h);
  const m = overlay(back, 'miniPlayer');
  const q = questions(back);
  const s = overlay(back, 'sheet');
  m.show();
  q.ask('Turn off the TV?');
  m.close();
  q.tap(true);
  s.show();
  h.settle();
  assert.equal(h.shape(), 'list P sheet*');
  assert.equal(s.open, true);
  assert.equal(s.backs, 0);
  h.pressBack();
  h.settle();
  assert.equal(s.open, false);
  assert.equal(h.shape(), 'list P* sheet');
  routerKeysKept(h);
});

test('a link to another page from an overlay still waiting for its entry is an ordinary new page, never in place of the page under it', () => {
  // [P, M*]: the panel closes (back on its way) and the sheet opens in that moment: it waits. Its row leaves
  // for Settings before the popstate: the sheet's entry was never pushed, so the router must push, not
  // replace, or the title's page itself would be gone from the history.
  const h = page();
  const { back } = helper(h);
  const m = overlay(back, 'miniPlayer');
  const s = overlay(back, 'sheet');
  m.show();
  m.close();
  s.show();
  leave(back, h, '/settings', s);
  h.settle();
  back.pageChanged();
  assert.equal(h.shape(), 'list P r1*');
  h.pressBack();
  h.settle();
  assert.equal(h.shape(), 'list P* r1');
  routerKeysKept(h);
});

test('an entry left by an earlier load under the same overlay id is never taken for the open overlay\'s own', () => {
  // An earlier load: the panel open on the title's page, then a page opened by code: [P, M(old, done), X*].
  // A reload on X, and the panel opened again: [P, M(old), X, M(new)*]. A long press on Back jumps to M(old):
  // it is not the open panel's entry (same id, another key), so the panel is closed and the helper goes on
  // back to the title's page.
  const h = page();
  const first = helper(h).back;
  overlay(first, 'miniPlayer').show();
  h.navigate('/settings');
  first.pageChanged();
  const after = h.reload();
  const { back } = helper(after);
  after.settle();
  const m = overlay(back, 'miniPlayer');
  m.show();
  assert.equal(after.shape(), 'list P miniPlayer r1 miniPlayer*');
  after.pressBackBy(2);
  after.settle();
  assert.equal(m.open, false);
  assert.equal(after.shape(), 'list P* miniPlayer r1 miniPlayer');
  routerKeysKept(after);
});

const runTimers = (timers: (() => void)[]) => {
  for (const f of timers.splice(0)) f();
};

test('a sheet over the panel, its row leaves for a page: Back from that page goes over the panel\'s dead entry to the page under both (the check\'s C5)', () => {
  // [P, M, S*] -> the sheet's row leaves for Settings, in place of the sheet's entry: [P, M, r1*]; the panel is
  // closed as left. Back lands on the panel's dead entry and must go on back, not be read as Forward.
  const h = page();
  const { back } = helper(h);
  const m = overlay(back, 'miniPlayer');
  m.show();
  const sheet = back.open('more', () => {}, () => {});
  back.leave((r) => h.navigate('/settings', r), sheet);
  h.settle();
  back.pageChanged();
  assert.equal(h.page(), '/settings');
  assert.equal(h.shape(), 'list P miniPlayer r1*');
  assert.equal(m.open, false);
  h.pressBack();
  h.settle();
  back.pageChanged();
  assert.equal(h.shape(), 'list P* miniPlayer r1');
  // And Forward from the page goes over the dead entry to Settings again.
  h.pressForward();
  h.settle();
  back.pageChanged();
  assert.equal(h.shape(), 'list P miniPlayer r1*');
  routerKeysKept(h);
});

test('Back from a page that took an overlay\'s place, above another overlay entry of the page under it, never bounces (the check\'s C6)', () => {
  const h = page();
  const { back, timers } = helper(h);
  const m = overlay(back, 'miniPlayer');
  m.show();
  const sheet = back.open('more', () => {}, () => {});
  back.leave((r) => h.navigate('/settings', r), sheet);
  h.settle();
  back.pageChanged();
  const seen: string[] = [h.shape()];
  for (let i = 0; i < 3; i++) {
    h.pressBack();
    h.settle();
    runTimers(timers);
    h.settle();
    back.pageChanged();
    seen.push(h.shape());
  }
  assert.ok(seen.slice(1).some((x) => x.startsWith('list P*')), `never reached the page: ${seen.join(' | ')}`);
  assert.equal(seen[1], 'list P* miniPlayer r1', 'one Back is enough');
});

test('a page that took an overlay\'s place keeps its order after a reload: an overlay opened on it later stands above it', () => {
  // An earlier load: [P, S*] -> the sheet's row leaves for Settings in its place: [P, r1*]. A reload on r1; the
  // panel is opened there, and a page is opened by code while it is open: [P, r1, M(dead), r2*]. Back goes over
  // the dead entry to r1; Forward from r1 lands on it and must be read as Forward, on to r2, never as Back.
  // (The reloaded fake's router counts its keys anew: r2 is shown as a second "r1"; the paths tell them apart.)
  const h = page();
  const first = helper(h).back;
  const s = overlay(first, 'more');
  s.show();
  const e = s.entry;
  s.entry = null;
  first.leave((r) => h.navigate('/settings', r), e);
  first.pageChanged();
  assert.equal(h.shape(), 'list P r1*');
  const after = h.reload();
  const { back } = helper(after);
  after.settle();
  const m = overlay(back, 'miniPlayer');
  m.show();
  after.navigate('/movies');
  back.pageChanged();
  assert.equal(after.shape(), 'list P r1 miniPlayer r1*');
  assert.equal(after.page(), '/movies');
  after.pressBack();
  after.settle();
  assert.equal(after.shape(), 'list P r1* miniPlayer r1');
  assert.equal(after.page(), '/settings');
  after.pressForward();
  after.settle();
  assert.equal(after.page(), '/movies', `Forward was read as Back and bounced: ${after.shape()}`);
});

test('a page that takes an overlay\'s place a moment after the helper asked for it still gets its own place', () => {
  // A router that writes its state later than the call (React Router 7 writes it at once; a later one may not):
  // the helper gives the new page its place when the layout tells of the move.
  const h = page();
  const { back } = helper(h);
  const m = overlay(back, 'miniPlayer');
  m.show();
  const sheet = back.open('more', () => {}, () => {});
  let write = () => {};
  back.leave((r) => (write = () => h.navigate('/settings', r)), sheet);
  write();
  back.pageChanged();
  assert.equal(h.shape(), 'list P miniPlayer r1*');
  h.pressBack();
  h.settle();
  back.pageChanged();
  assert.equal(h.shape(), 'list P* miniPlayer r1');
});

// `quiet()`: whether a page may take a step of its own in the history now (the preview's Hide goes back one page only
// then): nothing of the helper's open, waiting or on its way, and the browser on a page's own entry.

test('the helper is quiet on a page loaded on its own entry and after a sheet closed by its own button once that back\'s popstate came; not while the sheet is open, nor before that popstate', () => {
  const h = page();
  const { back } = helper(h);
  assert.equal(back.quiet(), true, 'loaded on the page\'s own entry');
  const sheet = overlay(back, 'more');
  sheet.show();
  assert.equal(h.shape(), 'list P more*');
  assert.equal(back.quiet(), false, 'the sheet open');
  sheet.close();
  assert.equal(h.shape(), 'list P more*');
  assert.equal(back.quiet(), false, 'closed by its own button, before that back\'s popstate');
  h.settle();
  assert.equal(h.shape(), 'list P* more');
  assert.equal(back.quiet(), true, 'after it');
});

test('the helper is not quiet while an overlay waits for its entry', () => {
  const h = page();
  const { back } = helper(h);
  const panel = overlay(back, 'miniPlayer');
  panel.show();
  panel.close();
  // Opened while the panel's back is on its way: it waits for that popstate before its entry is pushed.
  const sheet = overlay(back, 'more');
  sheet.show();
  assert.equal(h.shape(), 'list P miniPlayer*');
  assert.equal(back.quiet(), false, 'a sheet waiting for its entry');
  h.settle();
  assert.equal(h.shape(), 'list P more*');
  assert.equal(back.quiet(), false, 'the sheet on its entry');
});

// The two below stand on a page's own entry, where only the helper's own memory can answer. No tap makes either
// today (an open overlay covers the page's own links, and no finger is that fast), but a page that asked `quiet()`
// there and stepped back would land on the overlay's entry, or have its step undone by the back on its way.

test('the helper is not quiet while an overlay is open, also when the router put a page\'s own entry of the same path above the overlay\'s', () => {
  const h = page();
  const { back } = helper(h);
  const sheet = overlay(back, 'more');
  sheet.show();
  h.navigate('/tv/7'); // the same path once more (a place inside the page): the sheet was opened on this page and stays
  back.pageChanged();
  assert.equal(h.shape(), 'list P more r1*');
  assert.equal(sheet.open, true);
  assert.equal(back.quiet(), false, 'the sheet is open, its entry one below');
});

test('the helper is not quiet while a back of its own is on its way, also after the router moved to another page before that back\'s popstate came', () => {
  const h = page();
  const { back } = helper(h);
  const sheet = overlay(back, 'more');
  sheet.show();
  sheet.close();
  h.navigate('/movies'); // by hand, around the close: what `leave` is there to prevent
  back.pageChanged();
  assert.equal(h.shape(), 'list P more r1*');
  assert.equal(back.quiet(), false, 'the sheet\'s back is still on its way');
  // That back is carried out from the new page: onto the sheet's entry, which nobody holds, and on over it.
  h.settle();
  assert.equal(h.shape(), 'list P* more r1');
  assert.equal(back.quiet(), true, 'after it');
});

test('the helper is not quiet while the browser stands on an overlay\'s entry, also one nobody holds any more (a back whose popstate never came)', () => {
  const h = page();
  const { back, timers } = helper(h);
  const sheet = overlay(back, 'more');
  sheet.show();
  sheet.close();
  (h as unknown as { steps: number[] }).steps.length = 0; // that back's popstate is lost
  for (const f of timers.splice(0)) f(); // the helper's limit: it waits no more
  assert.equal(h.shape(), 'list P more*');
  assert.equal(back.quiet(), false, 'on the sheet\'s entry, which nobody holds');
});
