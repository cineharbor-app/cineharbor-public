// What a state can do after the page loaded, to reach a dialog or an open list: tap a button by its words.
// Words are given by their key in web/src/i18n (so one step works in Hebrew and in English) or as is.
//
//   { click: 'detail.findVersions' }               the first visible button, link or summary with these words
//   { click: 'detail.versions', in: '#ep-3-6' }    only inside this part of the page (a CSS selector)
//   { click: 'cleanup.apply', section: 'cleanup.title' }   only in the card under this heading (an i18n key)
//   { clickText: 'Season 2' }                      the words as written, not a key
//   { tick: true, section: 'cleanup.title' }       tick every checkbox there that is not ticked yet
//   { waitFor: 'cleanup.notRemoved' }              wait until these words are on the screen
//   { pick: 'Israel' }                             choose this option in the first list on the screen that has it
//   { scrollTo: 'settings.vpnProvider' }           bring the first thing with exactly these words to the middle of the screen
//   { fill: 'Alder/1', into: '[data-rename-name]' } type these words into the first field this CSS selector finds
//   { wait: 500 }                                  wait this many milliseconds
//   { scroll: 'end' }                              scroll the page to its last line (a phone's screen, not a full page)
//   { click: 'nav.more', only: 'phone' }           only under 768 px (the bar at the bottom); 'wide': from 768 px up
//   { click: 'place.confirm', soon: true }         do not wait for the page to go quiet after the tap (a short toast follows)
// The i18n files are TypeScript: Node 22.18 or later reads them as they are (type stripping).
import he from '../../web/src/i18n/he.ts';
import en from '../../web/src/i18n/en.ts';

const STRINGS = { he, en };

/**
 * The words of an i18n key in a language. A {{value}} changes per screen, so only the longest piece of
 * fixed words is looked for ("{{n}} matches worth checking" → "matches worth checking").
 */
export function words(key, lang) {
  const value = key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), STRINGS[lang]);
  if (typeof value !== 'string') throw new Error(`no words for "${key}" in ${lang}`);
  return value
    .split(/\{\{[^}]*\}\}/)
    .map((x) => x.trim())
    .reduce((a, b) => (b.length > a.length ? b : a), '');
}

/**
 * Runs in the page: the part of the page a step is limited to (a CSS selector, or the card under a heading),
 * then marks what to tap there. Hebrew screens wrap Latin words in invisible marks: they are ignored.
 */
function mark({ text, css, heading, what }) {
  const clean = (s) => (s ?? '').replace(/[⁦-⁩‎‏]/g, '').replace(/\s+/g, ' ').trim();
  document.querySelectorAll('[data-shots-target]').forEach((e) => e.removeAttribute('data-shots-target'));
  let root = document;
  if (css) root = document.querySelector(css);
  if (heading) root = [...document.querySelectorAll('h1, h2, h3')].find((h) => clean(h.textContent).includes(clean(heading)))?.parentElement;
  if (!root) return 0;
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && !el.disabled;
  };
  if (what === 'tick') {
    const boxes = [...root.querySelectorAll('input[type="checkbox"]')].filter((b) => visible(b) && !b.checked);
    boxes.forEach((b) => b.setAttribute('data-shots-target', ''));
    return boxes.length;
  }
  for (const el of root.querySelectorAll('button, a, summary, [role="button"], [role="tab"], label')) {
    if (!visible(el) || !clean(el.textContent).includes(clean(text))) continue;
    el.setAttribute('data-shots-target', '');
    return 1;
  }
  return 0;
}

export async function runSteps(page, steps, lang) {
  for (const step of steps ?? []) {
    // The menu differs by width (the bar at the bottom of a phone, the column of a wide screen).
    if (step.only) {
      const phone = (page.viewportSize()?.width ?? 0) < 768;
      if (step.only !== (phone ? 'phone' : 'wide')) continue;
    }
    if (step.scroll === 'end') {
      // The app scrolls inside <body> (index.css): its last line, as the owner scrolls to it.
      await page.evaluate(() => {
        for (const el of [document.body, document.documentElement]) el.scrollTop = el.scrollHeight;
      });
      await page.waitForTimeout(200);
      continue;
    }
    const where = { css: step.in ?? null, heading: step.section ? words(step.section, lang) : null };
    if (step.wait) {
      await page.waitForTimeout(step.wait);
      continue;
    }
    if (step.scrollTo) {
      const text = words(step.scrollTo, lang);
      await page.evaluate((t) => {
        const clean = (x) => (x ?? '').replace(/[⁦-⁩‎‏]/g, '').replace(/\s+/g, ' ').trim();
        [...document.querySelectorAll('body *')].find((e) => e.children.length === 0 && clean(e.textContent) === t)?.scrollIntoView({ block: 'center' });
      }, text);
      await page.waitForTimeout(300);
      continue;
    }
    if (step.fill !== undefined) {
      await page.locator(step.into).first().fill(step.fill);
      await page.waitForTimeout(200);
      continue;
    }
    if (step.pick) {
      await page.locator(`select:has(option[value="${step.pick}"]):enabled`).first().selectOption(step.pick);
      await page.waitForTimeout(300);
      continue;
    }
    if (step.waitFor) {
      const text = words(step.waitFor, lang);
      await page.waitForFunction((t) => document.body.innerText.replace(/[⁦-⁩]/g, '').includes(t), text, { timeout: 8000 });
      continue;
    }
    const tick = step.tick === true;
    const text = tick ? null : step.click ? words(step.click, lang) : step.clickText;
    if (!tick && !text) throw new Error(`step not understood: ${JSON.stringify(step)}`);
    // What to tap may come with the next poll: try for a few seconds before giving up.
    let found = 0;
    for (let i = 0; i < 20 && !found; i++) {
      found = await page.evaluate(mark, { text, ...where, what: tick ? 'tick' : 'click' });
      if (!found) await page.waitForTimeout(250);
    }
    if (!found) throw new Error(`step: nothing to ${tick ? 'tick' : `tap with the words "${text}"`}${step.in ? ` in ${step.in}` : ''}${step.section ? ` under "${where.heading}"` : ''}`);
    for (let i = 0; i < found; i++) await page.locator('[data-shots-target]').nth(i).click();
    // `soon`: what the tap brings is on the screen for a few seconds only (a toast of good news stays four), and Home
    // never goes quiet (it asks again every few seconds): the next step looks at once.
    if (!step.soon) await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(300);
  }
}
