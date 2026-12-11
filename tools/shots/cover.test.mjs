// The pictures' check that nothing is under the bar at the bottom of a phone or the mini player (shoot.mjs
// `endOfPage`, report.mjs `covered`): a page made to fail it and one made to pass it.
//
// The decision is plain and always tested here. What the page itself measures runs in a browser: that part runs
// only when asked (SHOTS_BROWSER_TESTS=1) and Playwright resolves, so `npm test` never opens a browser by itself
// (on a shared machine, two browser runs at once disturb each other's pictures).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { covered, problems } from './report.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { endOfPage, focusShot } from './shoot.mjs';

// A phone 412 x 915: the bar is the last 64 px, the mini player the 90 px above it.
const bar = { name: 'the bar', top: 851, bottom: 915, left: 0, right: 412 };
const mini = { name: 'the mini player', top: 761, bottom: 851, left: 0, right: 412 };
const line = (label, top, bottom, left = 16, right = 396) => ({ label, top, bottom, left, right });

test('the last line of a page under the bar, scrolled to the end, is a problem that names it', () => {
  const found = { covers: [bar], content: [line('p "The last line"', 860, 880)], stuck: [] };
  assert.deepEqual(covered([found]), ['p "The last line" under the bar']);
  assert.match(problems({ under: covered([found]) })[0], /under the bar or the mini player \(1\): p "The last line" under the bar/);
});

test('a page whose end stays above the bar and the mini player passes, even with its last line right on their edge', () => {
  const found = { covers: [bar, mini], content: [line('p "The last line"', 720, 745), line('div "card"', 700, 761)], stuck: [] };
  assert.deepEqual(covered([found]), []);
  assert.deepEqual(problems({ under: [] }), []);
});

test('the mini player that stopped saying its height leaves the end of the page under it: a problem', () => {
  // The page made room for the bar only: its end is above the bar, under the mini player.
  const found = { covers: [bar, mini], content: [line('button "Remove from library"', 800, 830)], stuck: [] };
  assert.deepEqual(covered([found]), ['button "Remove from library" under the mini player']);
});

test('a bar that sticks at the bottom of a page (Organize\'s) over the bar or the mini player is a problem; right above them it is not', () => {
  const over = { covers: [bar, mini], content: [], stuck: [line('div "Apply"', 790, 840, 0, 412)] };
  assert.deepEqual(covered([over]), ['div "Apply" (stuck at the bottom) over the mini player']);
  const above = { covers: [bar, mini], content: [], stuck: [line('div "Apply"', 700, 761, 0, 412)] };
  assert.deepEqual(covered([above]), []);
});

test('beside a cover is not under it (the mini player of a wide screen starts after the menu column), and each finding is named once', () => {
  const wideMini = { name: 'the mini player', top: 800, bottom: 900, left: 224, right: 1280 };
  assert.deepEqual(covered([{ covers: [wideMini], content: [line('a "Home"', 820, 840, 16, 200)], stuck: [] }]), []);
  const twice = { covers: [bar], content: [], stuck: [line('div "Apply"', 860, 900, 0, 412)] };
  assert.deepEqual(covered([twice, twice]), ['div "Apply" (stuck at the bottom) over the bar']);
});

/** Playwright, when asked for and installed (NODE_PATH, as `npm run shots` finds it); else null. */
function playwright() {
  if (process.env.SHOTS_BROWSER_TESTS !== '1') return null;
  try {
    return createRequire(import.meta.url)('playwright');
  } catch {
    return null;
  }
}

/** The frame of the app as far as the check sees it: a page in <main>, the bar, maybe a mini player and a stuck bar. */
const frame = ({ room, mini = false, stuck = false }) => `<!doctype html><html><head><style>
  html, body { height: 100%; margin: 0; } body { overflow-y: auto; font: 16px sans-serif; }
  main { padding: 16px 16px ${room}px; }
  nav[data-bar] { position: fixed; inset: auto 0 0 0; height: 64px; background: #222; }
  [data-mini-player] { position: fixed; inset: auto 0 64px 0; height: 90px; background: #333; }
  .stuck { position: sticky; bottom: ${stuck === 'over' ? 0 : 64 + (mini ? 90 : 0)}px; background: #111; height: 48px; }
</style></head><body><main>
  ${Array.from({ length: 40 }, (_, i) => `<p>Line ${i + 1}</p>`).join('')}
  ${stuck ? '<div class="stuck">Apply</div>' : ''}
  <p>The last line</p>
</main>${mini ? '<div data-mini-player>playing</div>' : ''}<nav data-bar>bar</nav></body></html>`;

test('in a browser: a page made to fail the check is caught, and the same page with room at its end passes', { skip: playwright() ? false : 'only with SHOTS_BROWSER_TESTS=1 and Playwright installed' }, async () => {
  const browser = await playwright().chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 412, height: 915 } });
    const run = async (html) => {
      await page.setContent(html);
      // setContent writes into the same document, which keeps the last page's scroll: start from the top.
      await page.evaluate(() => (document.body.scrollTop = document.documentElement.scrollTop = 0));
      const here = await page.evaluate(endOfPage, 'here');
      await page.evaluate(() => (document.body.scrollTop = document.documentElement.scrollTop = 1e7));
      const end = await page.evaluate(endOfPage, 'end');
      return covered([here, end]);
    };
    // No room at the end for the bar: its last line is under it.
    assert.deepEqual(await run(frame({ room: 16 })), ['p "The last line" under the bar']);
    // Room for the bar, none for the mini player (it stopped saying its height): the last lines are under it.
    const underMini = await run(frame({ room: 64 + 16, mini: true }));
    assert.ok(underMini.includes('p "The last line" under the mini player'), underMini.join(' | '));
    assert.ok(underMini.every((x) => x.endsWith('under the mini player')), underMini.join(' | '));
    // Room for both, and a bar stuck right above them: nothing.
    assert.deepEqual(await run(frame({ room: 64 + 90 + 16, mini: true, stuck: 'above' })), []);
    // A bar stuck at the very bottom, over the bar.
    assert.deepEqual(await run(frame({ room: 64 + 16, stuck: 'over' })), ['div "Apply" (stuck at the bottom) over the bar']);
  } finally {
    await browser.close();
  }
});

test('in a browser: the close-up of a card that ends at the bottom edge of a phone shows the card\'s last line, not the bar or the mini player over it', { skip: playwright() ? false : 'only with SHOTS_BROWSER_TESTS=1 and Playwright installed' }, async () => {
  const browser = await playwright().chromium.launch();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'focus-'));
  try {
    const page = await browser.newPage({ viewport: { width: 412, height: 915 } });
    // A long page whose last card runs to its bottom edge; the card's last line green, the bar red, the mini player
    // blue. Scrolled into sight, the card ends at the bottom of the screen, under the bar and the mini player.
    await page.setContent(`<!doctype html><html><head><style>
      html, body { height: 100%; margin: 0; } body { overflow-y: auto; font: 16px sans-serif; background: #fff; }
      .before { height: 2000px; }
      section { padding: 16px 16px 0; }
      .last { background: #00ff00; height: 40px; margin: 0; }
      nav[data-bar] { position: fixed; inset: auto 0 0 0; height: 64px; background: #ff0000; }
      [data-mini-player] { position: fixed; inset: auto 0 64px 0; height: 90px; background: #0000ff; }
    </style></head><body><main><div class="before"></div><section><h2>The card</h2>
      ${Array.from({ length: 8 }, (_, i) => `<p>Line ${i + 1}</p>`).join('')}
      <p class="last">The card's last line</p>
    </section></main><div data-mini-player>playing</div><nav data-bar>bar</nav></body></html>`);
    const file = await focusShot(page, 'The card', path.join(dir, 'card.focus.png'));
    assert.ok(file, 'the card was found by its heading');
    // The picture's colours, counted by the browser itself (no image library here).
    const seen = await page.evaluate(async (b64) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      const n = { green: 0, red: 0, blue: 0 };
      for (let i = 0; i < d.length; i += 4) {
        const [r, gr, b] = [d[i], d[i + 1], d[i + 2]];
        if (gr > 200 && r < 60 && b < 60) n.green++;
        else if (r > 200 && gr < 60 && b < 60) n.red++;
        else if (b > 200 && r < 60 && gr < 60) n.blue++;
      }
      return n;
    }, fs.readFileSync(file).toString('base64'));
    assert.ok(seen.green > 1000, `the card's last line is in the picture (${seen.green} green pixels)`);
    assert.equal(seen.red, 0, 'the bar is not in the picture');
    assert.equal(seen.blue, 0, 'the mini player is not in the picture');
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
