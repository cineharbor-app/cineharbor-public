// How the driving tests go from one page to another: the way the owner does. A phone (under 768 px) has no row of
// tabs: a page of the bar at the bottom (Home, Movies, TV Shows, Recently watched) is its item in the bar, and a page
// under "More" (Not downloaded, Organize, Settings) is a tap on "More" and then its row in the sheet. From 768 px
// up the side menu is there instead, and its link is used. Found by roles and by the words of web/src/i18n/en.ts
// (the tests drive the page in English), never by class names.
//
// A move waits, with a limit, until the owner would see that he arrived: the sheet gone, the page's path, and the
// page's own heading on the screen. A move that did not happen fails right there, naming the page asked for and the
// page found: a test can no longer pass by staying on the page it meant to leave (on Settings the first link named
// "Home" is the outside address of the away-from-home card).
import en from '../../../web/src/i18n/en.ts';

/** The pages a move can reach: the path, the word of the menu, the page's own heading (its h1). */
export const PAGES = {
  home: { path: '/', name: en.nav.home, heading: en.home.title, inBar: true },
  movies: { path: '/movies', name: en.nav.movies, heading: en.nav.movies, inBar: true },
  tv: { path: '/tv', name: en.nav.tv, heading: en.nav.tv, inBar: true },
  skipped: { path: '/skipped', name: en.nav.skipped, heading: en.nav.skipped, inBar: false },
  watched: { path: '/watched', name: en.nav.watched, heading: en.nav.watched, inBar: true },
  organize: { path: '/organize', name: en.nav.organize, heading: en.organize.title, inBar: false },
  settings: { path: '/settings', name: en.nav.settings, heading: en.nav.settings, inBar: false },
};

/** From this width up the menu is the side column; under it, the bar at the bottom (Tailwind's `md`). */
export const WIDE = 768;
/** How long a move may take: far more than a busy machine ever needs. */
const LIMIT = 20_000;

/** The bar at the bottom of a phone. */
export const bar = (page) => page.locator('nav[data-bar]');
/** The "More" sheet while it is open (a modal dialog named by its title). */
export const moreSheet = (page) => page.getByRole('dialog', { name: en.nav.more, exact: true });
/** The page's own heading. */
const heading = (page, to) => page.locator('main').getByRole('heading', { level: 1, name: to.heading, exact: true });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** Where the page stands now, in words for a failed move's message. */
async function found(page) {
  return page
    .evaluate(() => ({
      path: location.pathname,
      headings: [...document.querySelectorAll('main h1')].map((h) => (h.textContent ?? '').trim()),
      dialog: [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].map((d) => (d.textContent ?? '').trim().slice(0, 30)),
    }))
    .then((f) => `${f.path} with the heading ${f.headings.length ? f.headings.map((h) => `"${h}"`).join(', ') : 'none'}${f.dialog.length ? `, and open over it: ${f.dialog.map((d) => `"${d}"`).join(', ')}` : ''}`)
    .catch((e) => `nothing that could be read (${e.message.split('\n')[0]})`);
}

const pathOf = (page) => new URL(page.url()).pathname;

async function there(page, to) {
  if (pathOf(page) !== to.path) return false;
  if ((await moreSheet(page).count()) > 0) return false;
  return heading(page, to).isVisible();
}

/**
 * Goes to the page `key` (a key of PAGES) as the owner does at this width, and returns once it is on the screen.
 * Throws when it is not reached within the limit, or when the test asks for the page it is already on (that is
 * no move at all).
 */
export async function toPage(page, key, { limit = LIMIT } = {}) {
  const to = PAGES[key];
  if (!to) throw new Error(`toPage: there is no page "${key}"`);
  const end = Date.now() + limit;
  const left = () => Math.max(1, end - Date.now());
  const fail = async (why) => new Error(`toPage: asked for ${to.name} (${to.path}), found ${await found(page)}${why ? ` — ${why}` : ''}`);
  if (pathOf(page) === to.path) throw await fail('the test is on that page already: a move must leave the page it is on');
  const phone = (page.viewportSize()?.width ?? 0) < WIDE;
  try {
    if (!phone) await page.locator('aside').getByRole('link', { name: to.name, exact: true }).click({ timeout: left() });
    else if (to.inBar) await bar(page).getByRole('link', { name: to.name, exact: true }).click({ timeout: left() });
    else await throughMore(page, to, end);
  } catch (e) {
    throw await fail(e.message.split('\n')[0]);
  }
  while (!(await there(page, to))) {
    if (Date.now() > end) throw await fail(`not there after ${limit / 1000} s`);
    await pause(50);
  }
}

/** "More", then the page's row in the sheet. */
async function throughMore(page, to, end) {
  const left = () => Math.max(1, end - Date.now());
  const sheet = moreSheet(page);
  if ((await sheet.count()) > 0) throw new Error('the More sheet was open before the move');
  await bar(page).getByRole('button', { name: en.nav.more, exact: true }).click({ timeout: left() });
  await sheet.waitFor({ state: 'visible', timeout: left() });
  const row = sheet.getByRole('button', { name: to.name, exact: true });
  // A sheet takes no tap in its first 400 ms (web/src/sheet.ts, SHEET_GUARD_MS: the second tap of a double tap
  // must not press a row). A tap that came too early did nothing at all, so the owner taps again: so does this.
  while ((await sheet.count()) > 0) {
    if (Date.now() > end) throw new Error(`the row "${to.name}" of the More sheet never took a tap`);
    await row.click({ timeout: Math.min(2_000, left()) }).catch(() => {});
    const gone = Date.now() + Math.min(500, left());
    while ((await sheet.count()) > 0 && Date.now() < gone) await pause(50);
  }
}

/** Waits (with the same limit) until the page `key` is on the screen, the sheet gone; fails naming what is there. */
export async function onPage(page, key, { limit = LIMIT } = {}) {
  const to = PAGES[key];
  const end = Date.now() + limit;
  while (!(await there(page, to))) {
    if (Date.now() > end) throw new Error(`onPage: waited for ${to.name} (${to.path}), found ${await found(page)}`);
    await pause(50);
  }
}

export const toHome = (page, opts) => toPage(page, 'home', opts);
export const toSettings = (page, opts) => toPage(page, 'settings', opts);
