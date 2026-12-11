// Takes one screenshot: a fresh browser context, the state's page, its steps, a few checks, the PNG.
import { runSteps, words } from './steps.mjs';
import { covered } from './report.mjs';
import { standInApp } from './appbridge.mjs';

// A phone (412 x 915), a small phone (360 x 740), that phone turned (740 x 360), a computer (1280 x 900).
const VIEWPORT_HEIGHT = { 360: 740, 412: 915, 740: 360, 1280: 900 };

/**
 * What is worth knowing about the page once it settled (runs in the page).
 *
 * `html, body { overflow-x: hidden }` and `#root { overflow-x: clip }` (web/src/index.css): nothing here
 * ever scrolls sideways, whatever is too wide is CUT at the edge instead. So the checks look for what is cut:
 * - `wide`: the body (the page's scroller) holds more than its width (a portal or dialog outside #root);
 * - `past`: boxes that stick out past the left or right edge, partly visible;
 * - `cutText`: text that runs past the screen edge, or past a box that hides its overflow without an
 *   ellipsis ("…" from `truncate` is a choice, not a cut).
 * - `cutSelects`: a closed select narrower than its chosen option needs. The browser draws a select's words
 *   itself (no text node to measure), so a copy of the select holding only the chosen option is laid out next
 *   to it at its natural width, with the same classes and font, and the two widths are compared.
 * And the menu: `tabHidden` names the selected tab when it is out of sight there (the bar at the bottom of a
 * phone's width, the column of a wide screen).
 * Left out on purpose: what scrolls inside its own box (overflow auto/scroll), what is wholly off the
 * screen (a closed drawer), tiny clipped boxes (sr-only text), and text that spills over a visible
 * neighbour but stays on the screen (that needs eyes).
 */
export function measure() {
  const vw = window.innerWidth;
  const body = document.body;
  const root = document.getElementById('root') ?? body;
  const style = (el) => getComputedStyle(el);
  const scrolls = (el) => /(auto|scroll)/.test(style(el).overflowX);
  const clips = (el) => /(hidden|clip)/.test(style(el).overflowX);
  const label = (el) => `${el.tagName.toLowerCase()} "${(el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').replace(/[\u2066-\u2069\u200e\u200f]/g, '').slice(0, 40)}"`;
  const inScroller = (el) => {
    for (let p = el.parentElement; p && p !== body; p = p.parentElement) if (scrolls(p) && p.scrollWidth > p.clientWidth + 1) return true;
    return false;
  };

  const wide = body.scrollWidth > body.clientWidth + 1 || document.documentElement.scrollWidth > vw + 1;

  // Boxes partly past an edge. Clipped by an ancestor box that is itself on the screen: not cut by the edge.
  const past = [];
  const clippedInside = (el) => {
    for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
      if (!clips(p)) continue;
      const r = p.getBoundingClientRect();
      if (r.left >= -1 && r.right <= vw + 1) return true;
    }
    return false;
  };
  for (const el of root.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || style(el).position === 'fixed') continue;
    if (r.right <= vw + 1 && r.left >= -1) continue;
    if (r.right <= 0 || r.left >= vw) continue; // wholly off the screen: hidden on purpose
    if (past.some((p) => p.contains(el)) || inScroller(el) || clippedInside(el)) continue;
    past.push(el);
  }

  // Text, line by line (a Range over each text node), against the boxes that clip it and the screen.
  const cutText = [];
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!node.textContent.trim() || !parent || parent.closest('script, style, noscript, [aria-hidden="true"]')) continue;
    if (cutText.some((c) => c.contains(parent))) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const lines = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    if (!lines.length) continue;
    let left = Math.min(...lines.map((r) => r.left));
    let right = Math.max(...lines.map((r) => r.right));
    if (right <= 0 || left >= vw) continue; // wholly off the screen
    let cut = null;
    let ellipsis = false;
    for (let p = parent; p && p !== body && !cut; p = p.parentElement) {
      const s = style(p);
      if (s.textOverflow === 'ellipsis') ellipsis = true;
      if (s.visibility === 'hidden' || s.display === 'none') {
        cut = 'hidden';
        break;
      }
      if (scrolls(p)) {
        cut = 'scrolls';
        break;
      }
      if (!clips(p) || p === root) continue;
      const b = p.getBoundingClientRect();
      if (b.width <= 2 || b.height <= 2) {
        cut = 'hidden'; // sr-only and the like
        break;
      }
      if ((right > b.right + 1 || left < b.left - 1) && !ellipsis) cut = p;
      left = Math.max(left, b.left);
      right = Math.min(right, b.right);
    }
    if (cut === 'hidden' || cut === 'scrolls') continue;
    if (cut || right > vw + 1 || left < -1) cutText.push(cut instanceof Element ? cut : parent);
  }

  // The menu: the tab of the page one is on must be in sight. On a phone's width (under 768 px) the menu is the
  // bar at the bottom: its marked item must be drawn whole inside the screen (the bar is fixed there, and hidden
  // only while the keyboard is up). From 768 px up it is the column: it scrolls up and down only in a window too
  // short for it. (When the menu of a phone was a row that scrolled sideways, a change of language sent it back
  // to its start, and "Settings", at its far end, was gone.)
  let tabHidden = null;
  const name = (el) => (el.textContent ?? '').replace(/[\u2066-\u2069\u200e\u200f]/g, '').trim().slice(0, 40);
  const bar = vw < 768 ? document.querySelector('nav[data-bar]') : null;
  const barTab = bar?.querySelector('[aria-current="page"]');
  if (barTab) {
    const t = barTab.getBoundingClientRect();
    // The screen as the state opened it (measured before a full-page shot makes the window as tall as the page).
    const vh = window.innerHeight;
    if (bar.hidden || !t.width || !t.height || t.left < -1 || t.right > vw + 1 || t.top < -1 || t.bottom > vh + 1) tabHidden = name(barTab);
  }
  const menu = bar ? null : document.querySelector('aside');
  const tab = menu?.querySelector('[aria-current="page"]');
  if (menu && tab) {
    const m = menu.getBoundingClientRect();
    const t = tab.getBoundingClientRect();
    const sideways = menu.scrollWidth > menu.clientWidth + 1 && (t.left < m.left - 1 || t.right > m.right + 1);
    // (On a wide screen the menu is a column, which scrolls up and down only in a window too short for it.)
    const upDown = menu.scrollHeight > menu.clientHeight + 1 && (t.top < m.top - 1 || t.bottom > m.bottom + 1);
    if (sideways || upDown) tabHidden = name(tab);
  }

  // Closed selects: the copy, with only the chosen option, at the width it wants; hidden, and removed at once.
  const cutSelects = [];
  for (const sel of root.querySelectorAll('select')) {
    const r = sel.getBoundingClientRect();
    const chosen = sel.options[sel.selectedIndex];
    if (!r.width || !r.height || !chosen || r.right <= 0 || r.left >= vw || !sel.parentElement) continue;
    const copy = sel.cloneNode(false);
    copy.removeAttribute('id');
    copy.append(chosen.cloneNode(true));
    Object.assign(copy.style, { position: 'absolute', visibility: 'hidden', left: '0', top: '0', width: 'max-content', minWidth: '0', maxWidth: 'none' });
    sel.parentElement.append(copy);
    const needs = copy.getBoundingClientRect().width;
    copy.remove();
    if (needs > r.width + 1) cutSelects.push(`select "${chosen.text.trim().slice(0, 40)}" (${Math.round(r.width)} of ${Math.round(needs)} px)`);
  }

  const text = body.innerText.replace(/[⁦-⁩]/g, '');
  return {
    cutSelects,
    tabHidden,
    wide,
    scrollWidth: Math.max(body.scrollWidth, document.documentElement.scrollWidth),
    past: past.slice(0, 3).map(label),
    pastCount: past.length,
    cutText: cutText.slice(0, 3).map(label),
    cutTextCount: cutText.length,
    dir: document.documentElement.dir,
    height: Math.max(body.scrollHeight, document.documentElement.scrollHeight),
    empty: text.trim().length < 20,
  };
}

/**
 * What lies at the bottom of the screen (runs in the page; `covered` in report.mjs decides): the covers (the bar
 * at the bottom of a phone, `nav[data-bar]`, and the mini player, `[data-mini-player]`, when drawn), every bar
 * that sticks at the bottom of the page (`position: sticky` with a `bottom`: Organize's), and, at `'end'` (the
 * page scrolled to its end), the drawn parts of the page's own content (in `main`) that reach below the top of
 * a cover: each line of text, a picture or a control, a box with its own background or border, cut to what the
 * boxes around it let show. Left out: what sits inside a fixed or sticky box (a dialog, Organize's bar itself).
 */
export function endOfPage(phase) {
  const vh = window.innerHeight;
  const shown = (el) => {
    const s = getComputedStyle(el);
    return !el.hidden && s.display !== 'none' && s.visibility !== 'hidden';
  };
  const box = (r) => ({ top: r.top, bottom: r.bottom, left: r.left, right: r.right });
  const label = (el) => `${el.tagName.toLowerCase()} "${(el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').replace(/[\u2066-\u2069\u200e\u200f]/g, '').slice(0, 40)}"`;
  const out = { covers: [], content: [], stuck: [] };
  const bar = document.querySelector('nav[data-bar]');
  if (bar && shown(bar)) out.covers.push({ name: 'the bar', ...box(bar.getBoundingClientRect()) });
  const mini = document.querySelector('[data-mini-player]');
  if (mini && shown(mini)) out.covers.push({ name: 'the mini player', ...box(mini.getBoundingClientRect()) });
  const main = document.querySelector('main');
  if (!main || !out.covers.length) return out;
  const all = [...main.querySelectorAll('*')];
  for (const el of all) {
    const s = getComputedStyle(el);
    if (s.position === 'sticky' && s.bottom !== 'auto' && shown(el)) out.stuck.push({ label: label(el), ...box(el.getBoundingClientRect()) });
  }
  if (phase !== 'end') return out;
  const top = Math.min(...out.covers.map((c) => c.top));
  // The part of a box that can be seen: cut by every box around it that does not show what overflows it.
  const seen = (el, r) => {
    let { top: t, bottom: b, left: l, right: rr } = r;
    for (let p = el; p && p !== main; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.position === 'fixed' || s.position === 'sticky' || !shown(p) || s.opacity === '0') return null;
      if (p === el || (s.overflowX === 'visible' && s.overflowY === 'visible')) continue;
      const c = p.getBoundingClientRect();
      t = Math.max(t, c.top);
      b = Math.min(b, c.bottom);
      l = Math.max(l, c.left);
      rr = Math.min(rr, c.right);
    }
    return b - t >= 1 && rr - l >= 1 ? { top: t, bottom: b, left: l, right: rr } : null;
  };
  const add = (el, r) => {
    if (r.bottom <= top + 1 || r.top >= vh) return;
    const v = seen(el, r);
    if (v && v.bottom > top + 1) out.content.push({ label: label(el), ...v });
  };
  const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent.trim() || !node.parentElement) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) if (r.width > 0 && r.height > 0) add(node.parentElement, r);
  }
  for (const el of all) {
    const s = getComputedStyle(el);
    const own =
      /^(img|svg|video|canvas|input|select|textarea|button)$/i.test(el.tagName) ||
      s.backgroundColor !== 'rgba(0, 0, 0, 0)' ||
      s.backgroundImage !== 'none' ||
      ['Top', 'Bottom', 'Left', 'Right'].some((side) => s[`border${side}Style`] !== 'none' && parseFloat(s[`border${side}Width`]) > 0);
    if (own) add(el, el.getBoundingClientRect());
  }
  out.content = out.content.slice(0, 20);
  return out;
}

/** The page scrolled to its end (the app scrolls inside <body>) and the check run there, then put back as it was. */
async function underAtEnd(page) {
  const here = await page.evaluate(endOfPage, 'here');
  const was = await page.evaluate(() => {
    const at = [document.body.scrollTop, document.documentElement.scrollTop];
    document.body.scrollTop = document.documentElement.scrollTop = 1e7;
    return at;
  });
  await page.waitForTimeout(150);
  const end = await page.evaluate(endOfPage, 'end');
  await page.evaluate(([b, d]) => {
    document.body.scrollTop = b;
    document.documentElement.scrollTop = d;
  }, was);
  await page.waitForTimeout(150);
  return covered([here, end]);
}

/**
 * The app scrolls inside <body> (html, body and #root are 100% high), so Playwright's "full page" would
 * only be the first screen: the viewport is made as tall as the content for the shot instead.
 */
async function fullPageShot(page, file) {
  const vp = page.viewportSize();
  let h = await page.evaluate(() => Math.max(document.body.scrollHeight, document.documentElement.scrollHeight));
  if (h > vp.height) {
    await page.setViewportSize({ width: vp.width, height: Math.min(h, 16000) });
    await page.waitForTimeout(250);
    h = await page.evaluate(() => Math.max(document.body.scrollHeight, document.documentElement.scrollHeight));
    if (h > page.viewportSize().height) await page.setViewportSize({ width: vp.width, height: Math.min(h, 16000) });
  }
  await page.screenshot({ path: file });
  await page.setViewportSize(vp);
}

/** The card under a heading, on its own (a long page shrinks too much to read one card in it). */
export async function focusShot(page, heading, file) {
  const marked = await page.evaluate((text) => {
    const clean = (x) => (x ?? '').replace(/[\u2066-\u2069]/g, '').trim();
    const h = [...document.querySelectorAll('h1, h2, h3')].find((el) => clean(el.textContent).includes(clean(text)));
    h?.parentElement?.setAttribute('data-shots-focus', '');
    return !!h;
  }, heading);
  if (!marked) return null;
  // The card alone: the bar at the bottom of a phone and the mini player, fixed over the screen, would be drawn over
  // the end of a card that reaches the bottom edge. The main picture keeps them (the page as the owner sees it, and
  // the check of what lies under them).
  await page.locator('[data-shots-focus]').screenshot({ path: file, style: 'nav[data-bar],[data-mini-player]{visibility:hidden!important}' });
  return file;
}

/**
 * `mocks` answers this shot's /api calls (the server asks for them); `state` is the state object.
 * Returns the findings of the shot; never throws for a problem of the page itself.
 */
export async function shoot({ browser, baseUrl, state, lang, width, file }) {
  const context = await browser.newContext({
    viewport: { width, height: VIEWPORT_HEIGHT[width] ?? 900 },
    deviceScaleFactor: 1,
    locale: lang === 'he' ? 'he-IL' : 'en-US',
    timezoneId: 'Asia/Jerusalem',
    hasTouch: width < 700,
  });
  const out = { consoleErrors: [], pageErrors: [], failedRequests: [], stepError: null };
  try {
    // Only the harness's own server is reached: a tap on an outside link (the private site, GitHub) must not open a
    // real site, and nothing may ever reach a real CineHarbor. Others are cut (listed as failed requests).
    const home = new URL(baseUrl).host;
    await context.route('**/*', (route) => (new URL(route.request().url()).host === home ? route.continue() : route.abort('blockedbyclient')));
    // The app takes its language from the settings answer; the "cannot reach home" screen, which has
    // no settings, from what it saved last time. Both are set, so every screen is in the asked language.
    await context.addInitScript((l) => {
      try {
        localStorage.setItem('cineharbor.lang', l);
      } catch {
        /* no storage: the browser's language (set above) is used */
      }
    }, lang);
    // `app`: the page as it is inside the Android app (its bridge stood in for).
    // `app: { offline: true }`: an app that keeps copies for a flight (1.9 and later).
    if (state.app) await context.addInitScript(standInApp, state.app === true ? {} : state.app);
    // `storage`: what the page finds kept in this browser (localStorage), e.g. the record of sound this phone turned on.
    if (state.storage) await context.addInitScript((kept) => {
      try {
        for (const [k, v] of Object.entries(kept)) localStorage.setItem(k, v);
      } catch {
        /* no storage */
      }
    }, state.storage);
    const page = await context.newPage();
    page.on('console', (m) => {
      // A 404 or 503 the state asked for is not a fault of the page; the request list says it anyway.
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) out.consoleErrors.push(m.text().slice(0, 200));
    });
    page.on('pageerror', (e) => out.pageErrors.push(e.message.slice(0, 200)));
    page.on('requestfailed', (r) => out.failedRequests.push(`${r.method()} ${new URL(r.url()).pathname} (${r.failure()?.errorText ?? 'failed'})`));

    await page.goto(baseUrl + state.route, { waitUntil: 'load' });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    await page.evaluate(() => document.fonts.ready);
    try {
      await runSteps(page, state.steps, lang);
    } catch (e) {
      out.stepError = e.message.split('\n')[0];
    }
    // Polls and late images settle; fonts may have been asked for by the steps. `soon`: the picture is of something
    // that stays a few seconds only (a toast of good news): taken at once, not after Home's next polls.
    if (!state.soon) await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(state.settle ?? 400);
    Object.assign(out, await page.evaluate(measure));
    out.under = await underAtEnd(page);
    if (state.fullPage === false) await page.screenshot({ path: file });
    else await fullPageShot(page, file);
    if (state.focus) {
      const heading = words(state.focus, lang);
      out.focusFile = await focusShot(page, heading, file.replace(/\.png$/, '.focus.png'));
      if (!out.focusFile) out.focusMissing = heading;
    }
  } finally {
    await context.close();
  }
  return out;
}
