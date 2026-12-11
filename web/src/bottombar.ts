/**
 * The plain rules of the bar at the bottom of a phone (`components/BottomBar.tsx`). Without React, so they are
 * tested from core/test/bottombar.test.ts. Whether the bar shows at all (a phone's width or a computer's) is
 * decided by CSS, never here: the page lives through a turn of the phone and a split screen without being told.
 */

export type BarItem = 'home' | 'movies' | 'tv' | 'watched' | 'more';

/** The pages that live under "More" (the sheet it opens). */
export const UNDER_MORE = ['/skipped', '/organize', '/offline', '/settings'] as const;

/**
 * The item of the page one is on: a title's page is under its list, as in the menu of a wide screen; a page that
 * lives under "More" marks "More"; a page of its own (a title not in the library, a title playing) marks nothing.
 */
export function barItem(path: string): BarItem | null {
  const under = (p: string) => path === p || path.startsWith(`${p}/`);
  if (path === '/') return 'home';
  if (under('/movies')) return 'movies';
  if (under('/tv')) return 'tv';
  if (under('/watched')) return 'watched';
  if (UNDER_MORE.some(under)) return 'more';
  return null;
}

/** How much shorter than the window was the visible part must be to be the keyboard (a browser's address bar moves it by some 60 px). */
export const KEYBOARD_PX = 150;

/** What the measure remembers: the width it was taken at, and the tallest visible height seen at that width. */
export type ViewMeasure = { width: number; tallest: number };

/**
 * Is the keyboard up? Only when both hold: the visible part is at least 150 px shorter than the window was, and
 * the focus is in something that takes typing (`takesTyping`). Each alone is not the keyboard: the phone's Back
 * closes the keyboard and leaves the focus in the field (the height grows back), and a window made shorter with
 * nothing to type in (a split screen's divider, something a phone's browser does) is not a keyboard. On a phone
 * the bar is the only way to another page, so it hides only while the owner is typing. A new width (a turn of the
 * phone, a split screen side by side) and a page shown again (a split screen chosen from the list of apps) start
 * the measure anew, so a window that became shorter is not taken as the height to compare with.
 */
export function measureView(prev: ViewMeasure | null, width: number, height: number, shownAgain: boolean, typing: boolean): { measure: ViewMeasure; keyboard: boolean } {
  if (!prev || prev.width !== width || shownAgain) return { measure: { width, tallest: height }, keyboard: false };
  const tallest = Math.max(prev.tallest, height);
  return { measure: { width, tallest }, keyboard: typing && tallest - height >= KEYBOARD_PX };
}

/** What the measure needs of the element that has the focus (`document.activeElement`). */
export type Focused = { tagName: string; type?: string; readOnly?: boolean; disabled?: boolean; isContentEditable?: boolean };

/** Kinds of `<input>` the phone's keyboard comes up for (one with no type is a text field). */
const TYPED = new Set(['', 'text', 'search', 'email', 'number', 'password', 'tel', 'url']);

/**
 * Does the focus sit in something that takes typing, so that the keyboard may be up? A text field, a text area or
 * an editable part, on and not read-only. Not a button, a checkbox, a list or a date (chosen, not typed).
 */
export function takesTyping(el: Focused | null): boolean {
  if (!el || el.disabled || el.readOnly) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName.toUpperCase();
  if (tag === 'TEXTAREA') return true;
  return tag === 'INPUT' && TYPED.has((el.type ?? '').toLowerCase());
}
