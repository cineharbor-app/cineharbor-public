// Drives the built page (core/public) through "stop and remove" (docs/STATE-MACHINES.md 2.19): the quiet line at the
// bottom of the TV's controls opens one question; a film is stopped and removed with one button; an episode offers
// only this episode, the whole show, or cancel; a refusal keeps the controls open with its sentence. On a title's
// page that plays, "Stop and remove…" stands above "Remove from library", which stays. Every /api answer is mocked by
// the shots harness, in Playwright. English at 412 x 915.
// Run: npm run build -w web && npm run shots:drive   (see tools/shots/README.md, "Driving tests").
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createMocks, layer, reply } from '../mocks.mjs';
import { baseFixtures } from '../fixtures/base.mjs';
import { MOVIES, SHOWS, showDetail } from '../fixtures/library.mjs';
import { filmPlaying, playing } from '../states/player.mjs';
import { onPage } from './moves.mjs';
import { openBrowser, closeBrowser } from './browser.mjs';
import en from '../../../web/src/i18n/en.ts';

const BUILD = fileURLToPath(new URL('../../../core/public', import.meta.url));

let playwright = null;
try {
  playwright = createRequire(import.meta.url)('playwright');
} catch {
  console.log('Playwright is not available, so the driving tests are skipped (tools/shots/README.md says how to get it).');
}
const skip = playwright ? false : 'Playwright is not available';

let mocks = null;
let server;
let browser;
before(async () => {
  if (skip) return;
  assert.ok(fs.existsSync(`${BUILD}/index.html`), 'no built page in core/public: run "npm run build -w web" first');
  server = await startServer(BUILD, () => mocks);
  browser = await openBrowser(playwright);
});
after(async () => {
  if (browser) await closeBrowser();
  await server?.close();
});

const LONG = 20_000;
async function until(ok, ms = LONG) {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

function drive(name, fn) {
  test(name, { skip }, async () => {
    const pages = [];
    try {
      await fn((h) => (pages.push(h.page), h));
    } finally {
      for (const p of pages) await p.context().close().catch(() => {});
    }
  });
}

const FILM = MOVIES[2];
const SHOW = SHOWS[0];

/** A new tab (English, a phone) on `route`, with the calm install's answers, what plays, and `more` answers. */
async function open(route, nowPlaying, more = {}) {
  const now = Date.now();
  const ctx = { lang: 'en', width: 412, now };
  const sent = [];
  const answer = more.answer ?? (() => ({ ok: true, stopped: ['Living room TV'] }));
  mocks = createMocks(
    layer(baseFixtures(ctx), {
      '/api/tvs/now': nowPlaying ? [nowPlaying(now)] : [],
      'POST /api/library/stop-remove': (req) => (sent.push(req.body), answer(req)),
      ...(more.fixtures ?? {}),
    }),
    ctx,
  );
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, locale: 'en', hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('cineharbor.lang', 'en'));
  const page = await context.newPage();
  await page.goto(server.url + route, { waitUntil: 'load' });
  return { page, sent };
}

const openButton = (page) => page.getByRole('button', { name: en.mini.open, exact: true });
const panelOpen = (page) => page.getByRole('button', { name: en.mini.back30, exact: true }).isVisible();
async function openPanel(page) {
  await openButton(page).click();
  assert.ok(await until(() => panelOpen(page)), 'the controls did not open');
}
const question = (page) => page.getByRole('alertdialog');
const line = (page) => page.getByRole('button', { name: en.stopRemove.line, exact: true });
/** A sentence as the page shows it: the TV's name and the title isolated (the marks are not part of the words). */
const fill = (s, o) => s.replace(/{{(\w+)}}/g, (_, k) => `⁨${o[k]}⁩`);

drive("the quiet line at the bottom of a film's controls opens one question; Stop and remove stops and removes it, and the controls close", async (own) => {
  const { page, sent } = own(await open('/', filmPlaying));
  await onPage(page, 'home');
  await openPanel(page);
  await line(page).click();
  const q = question(page);
  await q.waitFor({ timeout: LONG });
  assert.equal(await q.getByText(fill(en.stopRemove.askFilm, { tv: 'Living room TV', title: FILM.title }), { exact: true }).count(), 1, 'the question for a film');
  assert.equal(await q.getByRole('button').count(), 2, 'two buttons: stop and remove, cancel');
  assert.deepEqual(sent, [], 'sent before the answer');
  await q.getByRole('button', { name: en.stopRemove.yes, exact: true }).click();
  assert.ok(await until(async () => sent.length === 1), 'nothing was sent');
  assert.deepEqual(sent[0], { kind: 'movie', id: FILM.id, player: 'p-lg1' });
  assert.ok(await until(async () => !(await panelOpen(page)) && (await q.count()) === 0), 'the controls or the question stayed open');
});

drive('Cancel closes the question and sends nothing; the controls stay open', async (own) => {
  const { page, sent } = own(await open('/', filmPlaying));
  await onPage(page, 'home');
  await openPanel(page);
  await line(page).click();
  await question(page).getByRole('button', { name: en.stopRemove.cancel, exact: true }).click();
  assert.ok(await until(async () => (await question(page).count()) === 0), 'the question stayed');
  assert.ok(await panelOpen(page), 'the controls closed');
  assert.deepEqual(sent, []);
});

drive("an episode's question has three choices; only this episode sends that episode, the whole show sends the show", async (own) => {
  const { page, sent } = own(await open('/', playing));
  await onPage(page, 'home');
  await openPanel(page);
  await line(page).click();
  const q = question(page);
  await q.waitFor({ timeout: LONG });
  assert.equal(await q.getByText(fill(en.stopRemove.askEpisode, { tv: 'Living room TV' }), { exact: true }).count(), 1, 'the question for an episode');
  const only = q.getByRole('button', { name: `${en.stopRemove.onlyEpisode} ${en.stopRemove.onlyEpisodeHelp}`, exact: true });
  const whole = q.getByRole('button', { name: `${en.stopRemove.wholeShow} ${en.stopRemove.wholeShowHelp}`, exact: true });
  assert.ok(await whole.isVisible(), 'no "Remove the whole show" with its second line');
  assert.ok(await q.getByRole('button', { name: en.stopRemove.cancel, exact: true }).isVisible(), 'no Cancel');
  // The episode's id comes from the show's page: S03E04 of the fixture is 3004.
  assert.ok(await until(() => only.isEnabled()), '"Remove only this episode" stays off');
  await only.click();
  assert.ok(await until(async () => sent.length === 1), 'nothing was sent');
  // With how many episodes the question showed for its file (X4): Core compares it with what it reads.
  assert.deepEqual(sent[0], { kind: 'tv', id: SHOW.id, player: 'p-lg1', episodeId: 3004, fileEpisodes: 1 });
  assert.ok(await until(async () => !(await panelOpen(page))), 'the controls stayed open');
  // The whole show, from the controls opened again.
  await openPanel(page);
  await line(page).click();
  await question(page).getByRole('button', { name: `${en.stopRemove.wholeShow} ${en.stopRemove.wholeShowHelp}`, exact: true }).click();
  assert.ok(await until(async () => sent.length === 2), 'the second was not sent');
  assert.deepEqual(sent[1], { kind: 'tv', id: SHOW.id, player: 'p-lg1' });
});

drive('a refusal keeps the controls open with its sentence (the TV did not stop: nothing removed)', async (own) => {
  const { page, sent } = own(await open('/', filmPlaying, { answer: () => reply(409, { error: 'not_stopped', tv: 'Living room TV' }) }));
  await onPage(page, 'home');
  await openPanel(page);
  await line(page).click();
  await question(page).getByRole('button', { name: en.stopRemove.yes, exact: true }).click();
  assert.ok(await until(async () => sent.length === 1), 'nothing was sent');
  const said = fill(en.stopRemove.notStopped, { tv: 'Living room TV' });
  assert.ok(await until(async () => (await page.getByText(said, { exact: true }).count()) > 0), 'the sentence is not shown');
  assert.ok(await panelOpen(page), 'the controls closed');
  assert.equal(await question(page).count(), 0, 'the question stayed');
});

drive("while the request is out the question's buttons are off and it says the viewing is being stopped", async (own) => {
  let release;
  const held = new Promise((r) => (release = r));
  const { page } = own(await open('/', filmPlaying, { answer: () => held.then(() => ({ ok: true })) }));
  await onPage(page, 'home');
  await openPanel(page);
  await line(page).click();
  const q = question(page);
  await q.getByRole('button', { name: en.stopRemove.yes, exact: true }).click();
  assert.ok(await until(async () => (await q.getByText(en.stopRemove.stopping, { exact: true }).count()) === 1), 'no "Stopping the viewing…"');
  assert.equal(await q.getByRole('button', { name: en.stopRemove.yes, exact: true }).isDisabled(), true, 'Stop and remove is still on');
  assert.equal(await q.getByRole('button', { name: en.stopRemove.cancel, exact: true }).isDisabled(), true, 'Cancel is still on');
  // The phone's Back while the request is out: the question stays until the answer comes.
  await page.goBack();
  await page.waitForTimeout(500);
  assert.equal(await q.count(), 1, 'Back closed the question while the request was out');
  assert.equal(await q.getByText(en.stopRemove.stopping, { exact: true }).count(), 1, 'no longer "Stopping the viewing…"');
  release();
  assert.ok(await until(async () => (await q.count()) === 0), 'the question stayed after the answer');
});

drive("a film's page while it plays shows Stop and remove above Remove from library, which stays, and says why; after it worked the page goes back to the list", async (own) => {
  const { page, sent } = own(await open(`/movies/${FILM.id}`, filmPlaying));
  await page.locator('main').getByRole('heading', { level: 1, name: FILM.title, exact: true }).waitFor({ timeout: LONG });
  const action = page.locator('main').getByRole('button', { name: en.stopRemove.action, exact: true });
  assert.ok(await until(() => action.isVisible()), 'no "Stop and remove…" on the page');
  const plain = page.locator('main').getByRole('button', { name: en.remove.button, exact: true });
  assert.ok(await plain.isVisible(), '"Remove from library…" is gone');
  assert.ok((await action.boundingBox()).y < (await plain.boundingBox()).y, '"Stop and remove…" is not above "Remove from library…"');
  assert.equal(await page.getByText(fill(en.stopRemove.playingNow, { tv: 'Living room TV' }), { exact: true }).count(), 1, 'the line that says why');
  await action.click();
  await question(page).getByRole('button', { name: en.stopRemove.yes, exact: true }).click();
  assert.ok(await until(async () => sent.length === 1), 'nothing was sent');
  assert.ok(await until(async () => new URL(page.url()).pathname === '/movies'), `still on ${page.url()}`);
});

drive("a film's page when nothing plays keeps Remove from library", async (own) => {
  const { page } = own(await open(`/movies/${FILM.id}`, null));
  await page.locator('main').getByRole('heading', { level: 1, name: FILM.title, exact: true }).waitFor({ timeout: LONG });
  assert.ok(await until(() => page.locator('main').getByRole('button', { name: en.remove.button, exact: true }).isVisible()), 'no "Remove from library"');
  assert.equal(await page.getByRole('button', { name: en.stopRemove.action, exact: true }).count(), 0);
});

drive('only this episode, on a file that holds two episodes, says so under the choice and sends that episode', async (own) => {
  const double = (now) => {
    const d = showDetail(now, SHOW.id);
    const s3 = d.seasons.find((x) => x.number === 3);
    const e4 = s3.episodes.find((e) => e.number === 4);
    return { ...d, seasons: d.seasons.map((x) => (x.number === 3 ? { ...x, episodes: x.episodes.map((e) => (e.number === 3 ? { ...e, fileId: e4.fileId } : e)) } : x)) };
  };
  const { page, sent } = own(await open('/', playing, { fixtures: { [`/api/show/${SHOW.id}`]: double(Date.now()) } }));
  await onPage(page, 'home');
  await openPanel(page);
  await line(page).click();
  const q = question(page);
  const help = en.stopRemove.onlyEpisodeFileHelp.replace('{{n}}', '2');
  const only = q.getByRole('button', { name: `${en.stopRemove.onlyEpisode} ${help}`, exact: true });
  assert.ok(await until(() => only.isEnabled()), 'no "Remove only this episode" saying the file holds 2 episodes');
  await only.click();
  assert.ok(await until(async () => sent.length === 1), 'nothing was sent');
  assert.deepEqual(sent[0], { kind: 'tv', id: SHOW.id, player: 'p-lg1', episodeId: 3004, fileEpisodes: 2 });
});

drive('an episode the page cannot find: "Remove only this episode" stays off with the line that only the whole show can be removed', async (own) => {
  const lost = (now) => ({ ...playing(now), href: `/tv/${SHOW.id}?season=9&episode=1` });
  const { page, sent } = own(await open('/', lost));
  await onPage(page, 'home');
  await openPanel(page);
  await line(page).click();
  const q = question(page);
  assert.ok(await until(async () => (await q.getByText(en.stopRemove.episodeNotFound, { exact: true }).count()) === 1), 'no line that the episode was not found');
  assert.equal(await q.getByRole('button', { name: `${en.stopRemove.onlyEpisode} ${en.stopRemove.onlyEpisodeHelp}`, exact: true }).isDisabled(), true, '"Remove only this episode" is on');
  assert.deepEqual(sent, []);
});

drive('the removal window refused because the film plays offers Stop and remove at once for a TV the page can stop, and only says to stop it there for another player', async (own) => {
  for (const [player, offered] of [
    ['p-lg1', true],
    ['phone-1', false],
  ]) {
    const { page } = own(
      await open(`/movies/${FILM.id}`, filmPlaying, { fixtures: { 'POST /api/library/remove': () => reply(409, { error: 'playing', tv: 'Study TV', player }) } }),
    );
    const main = page.locator('main');
    await main.getByRole('button', { name: en.remove.button, exact: true }).click();
    await main.getByRole('button', { name: en.remove.do, exact: true }).click();
    const said = fill(offered ? en.stopRemove.playing : en.stopRemove.playingElsewhere, { tv: 'Study TV' });
    assert.ok(await until(async () => (await page.getByText(said, { exact: true }).count()) === 1), `no sentence for ${player}`);
    // The offer sits under the sentence, inside the window (the page's own action above is apart from it).
    const offer = main.locator('.max-w-xl').getByRole('button', { name: en.stopRemove.action, exact: true });
    assert.equal(await offer.count(), offered ? 1 : 0, `the offer for ${player}`);
    assert.equal(await page.getByText('playing', { exact: true }).count(), 0, 'the raw code is shown');
  }
});

drive("the controls of something not in this app's library have no quiet line", async (own) => {
  const notHere = (now) => ({ ...filmPlaying(now), href: null });
  const { page } = own(await open('/', notHere));
  await onPage(page, 'home');
  await openPanel(page);
  await page.waitForTimeout(500);
  assert.equal(await line(page).count(), 0, 'the quiet line is shown for a title with no page here');
});

drive("a film's page while another title plays keeps Remove from library alone, with no Stop and remove", async (own) => {
  const { page } = own(await open(`/movies/${FILM.id}`, playing));
  await page.locator('main').getByRole('heading', { level: 1, name: FILM.title, exact: true }).waitFor({ timeout: LONG });
  assert.ok(await until(() => page.locator('main').getByRole('button', { name: en.remove.button, exact: true }).isVisible()), 'no "Remove from library"');
  // The mini player has looked (the show's episode is in the bar) before this is judged.
  assert.ok(await until(async () => (await openButton(page).count()) > 0), 'the mini player did not look');
  assert.equal(await page.locator('main').getByRole('button', { name: en.stopRemove.action, exact: true }).count(), 0, '"Stop and remove…" for another title');
});

drive('Escape while the request is out does nothing, as Back: the question stays until the answer comes', async (own) => {
  let release;
  const held = new Promise((r) => (release = r));
  const { page } = own(await open('/', filmPlaying, { answer: () => held.then(() => reply(409, { error: 'not_stopped', tv: 'Study TV' })) }));
  await onPage(page, 'home');
  await openPanel(page);
  await line(page).click();
  const q = question(page);
  await q.getByRole('button', { name: en.stopRemove.yes, exact: true }).click();
  assert.ok(await until(async () => (await q.getByText(en.stopRemove.stopping, { exact: true }).count()) === 1), 'no "Stopping the viewing…"');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  assert.equal(await q.count(), 1, 'Escape closed the question while the request was out');
  assert.equal(await q.getByText(en.stopRemove.stopping, { exact: true }).count(), 1, 'no longer "Stopping the viewing…"');
  release();
  const said = fill(en.stopRemove.notStopped, { tv: 'Study TV' });
  assert.ok(await until(async () => (await page.getByText(said, { exact: true }).count()) > 0), 'the answer was not said');
  assert.equal(await q.count(), 0, 'the question stayed after the answer');
});

drive('Escape before the request closes the question, as Back', async (own) => {
  const { page, sent } = own(await open('/', filmPlaying));
  await onPage(page, 'home');
  await openPanel(page);
  await line(page).click();
  await question(page).waitFor({ timeout: LONG });
  await page.keyboard.press('Escape');
  assert.ok(await until(async () => (await question(page).count()) === 0), 'Escape did not close the question');
  assert.deepEqual(sent, []);
});

drive('the removal window refused because the film plays says it at once, offers Stop and remove when its look at what plays comes back, and keeps the offer whatever is picked', async (own) => {
  let release;
  const held = new Promise((r) => (release = r));
  // Every look at what plays waits (the mini player's too) until the test lets it answer.
  const { page } = own(
    await open(`/movies/${FILM.id}`, null, {
      fixtures: {
        '/api/tvs/now': () => held.then(() => [{ ...filmPlaying(Date.now()), name: 'Study TV' }]),
        'POST /api/library/remove': () => reply(409, { error: 'playing', tv: 'Study TV', player: 'p-lg1' }),
      },
    }),
  );
  const main = page.locator('main');
  await main.getByRole('heading', { level: 1, name: FILM.title, exact: true }).waitFor({ timeout: LONG });
  await main.getByRole('button', { name: en.remove.button, exact: true }).click();
  await main.getByRole('button', { name: en.remove.do, exact: true }).click();
  const windowPart = main.locator('.max-w-xl');
  const offer = windowPart.getByRole('button', { name: en.stopRemove.action, exact: true });
  // At once, while the look is out: the sentence without the offer.
  const plain = fill(en.stopRemove.playingElsewhere, { tv: 'Study TV' });
  assert.ok(await until(async () => (await page.getByText(plain, { exact: true }).count()) === 1, 3000), 'no sentence while the look was out');
  assert.equal(await offer.count(), 0, 'an offer before the look came back');
  release();
  const offered = fill(en.stopRemove.playing, { tv: 'Study TV' });
  assert.ok(await until(async () => (await page.getByText(offered, { exact: true }).count()) === 1), 'the sentence did not take its offer form');
  assert.ok(await until(async () => (await offer.count()) === 1), 'no offer after the look');
  // "Remove from the list only" (keep), then back to delete: the offer stays while the sentence stands.
  for (const n of [1, 2]) {
    await page.locator('input[name="remove-files"]').nth(n).check();
    await page.waitForTimeout(200);
    assert.equal(await offer.count(), 1, `the offer went away when choice ${n} was picked`);
    assert.equal(await page.getByText(offered, { exact: true }).count(), 1, 'the sentence went away');
  }
});

drive("the Suspicious matches card: this file only, moved back or deleted, refused because its title plays, says so with the TV's name and no code, and the file stays listed", async (own) => {
  const row = { id: 1, kind: 'movie', path: '/Volumes/Library Disk/CineHarbor/Movies/Paper Lanterns (2022)/Paper.Lantern.Festival.mkv', title: FILM.title, year: 2022, episode: null, score: 0.31, libraryId: FILM.id };
  for (const [choice, action] of [
    ['fileUnsorted', 'unsorted'],
    ['fileDelete', 'delete'],
  ]) {
    const wrong = [];
    const { page } = own(
      await open('/organize', null, {
        fixtures: {
          '/api/organize/suspicious': [row],
          'POST /api/organize/suspicious/wrong': (req) => (wrong.push(req.body), reply(409, { error: 'playing', tv: 'Study TV', player: 'p-lg1' })),
        },
      }),
    );
    await page.getByRole('button', { name: en.suspicious.title.replace('{{n}}', '1') }).click();
    await page.getByRole('button', { name: en.suspicious.remove, exact: true }).click();
    await page.getByText(en.suspicious.choice[choice], { exact: true }).click();
    await page.locator('li').getByRole('button', { name: en.remove.do, exact: true }).click();
    // Deleting asks first.
    if (action === 'delete') await page.getByRole('alertdialog').getByRole('button').nth(1).click();
    const said = fill(en.stopRemove.playingElsewhere, { tv: 'Study TV' });
    assert.ok(await until(async () => (await page.getByText(said, { exact: true }).count()) === 1), `no sentence for ${choice}`);
    assert.deepEqual(wrong, [{ id: 1, action }]);
    assert.equal(await page.getByText('playing', { exact: true }).count(), 0, 'the raw code is shown');
    assert.equal(await page.getByText(row.path.split('/').slice(-2).join('/'), { exact: true }).count(), 1, 'the row left the list');
  }
});

drive('a TV where it began playing meanwhile is named, with its episode for "only this episode", the controls stay open, and it is not said as a TV that could not be stopped', async (own) => {
  // A film: the viewing was stopped, and the film began on the den's TV meanwhile.
  const film = own(await open('/', filmPlaying, { answer: () => reply(409, { error: 'began_playing', tv: 'Den TV', stopped: true }) }));
  await onPage(film.page, 'home');
  await openPanel(film.page);
  await line(film.page).click();
  await question(film.page).getByRole('button', { name: en.stopRemove.yes, exact: true }).click();
  const saidFilm = fill(en.stopRemove.beganPlaying, { tv: 'Den TV' });
  assert.ok(await until(async () => (await film.page.getByText(saidFilm, { exact: true }).count()) > 0), 'the sentence for a film is not shown');
  assert.ok(await panelOpen(film.page), 'the controls closed');
  assert.equal(await film.page.getByText(fill(en.stopRemove.notStopped, { tv: 'Den TV' }), { exact: true }).count(), 0);
  // Only this episode: the other episode of its file began there.
  const one = own(await open('/', playing, { answer: () => reply(409, { error: 'began_playing', tv: 'Den TV', other: 'S03E03', stopped: true }) }));
  await onPage(one.page, 'home');
  await openPanel(one.page);
  await line(one.page).click();
  const only = question(one.page).getByRole('button', { name: `${en.stopRemove.onlyEpisode} ${en.stopRemove.onlyEpisodeHelp}`, exact: true });
  assert.ok(await until(() => only.isEnabled()), '"Remove only this episode" stays off');
  await only.click();
  const saidOne = fill(en.stopRemove.beganPlayingFile, { tv: 'Den TV', other: 'S03E03' });
  assert.ok(await until(async () => (await one.page.getByText(saidOne, { exact: true }).count()) > 0), 'the sentence for one episode is not shown');
  assert.ok(await panelOpen(one.page), 'the controls closed');
  assert.equal(await question(one.page).count(), 0, 'the question stayed');
});

drive("a title another device removed meanwhile: from the controls on another page it is said that the viewing was stopped and the title is no longer in the library; on the title's own page the page goes back to its list, as after a removal", async (own) => {
  const gone = () => reply(404, { error: 'not_found', stopped: true });
  const home = own(await open('/', filmPlaying, { answer: gone }));
  await onPage(home.page, 'home');
  await openPanel(home.page);
  await line(home.page).click();
  await question(home.page).getByRole('button', { name: en.stopRemove.yes, exact: true }).click();
  assert.ok(await until(async () => (await home.page.getByText(en.stopRemove.goneAfterStop, { exact: true }).count()) > 0), 'the sentence is not shown');
  assert.ok(await panelOpen(home.page), 'the controls closed');
  assert.equal(await home.page.getByText(en.stopRemove.stoppedButFailed.split('{{')[0], { exact: false }).count(), 0, 'said as a removal that did not work');
  // On the film's own page, asked from the page.
  const film = own(await open(`/movies/${FILM.id}`, filmPlaying, { answer: gone }));
  const action = film.page.locator('main').getByRole('button', { name: en.stopRemove.action, exact: true });
  await action.waitFor({ timeout: LONG });
  await action.click();
  await question(film.page).getByRole('button', { name: en.stopRemove.yes, exact: true }).click();
  assert.ok(await until(async () => new URL(film.page.url()).pathname === '/movies'), `the page stayed on ${film.page.url()}`);
});
