# Screenshots of the web UI (`npm run shots`)

Renders screens of the **built** web UI in named states, with every `/api` answer mocked, so a person or
a coding agent can see a screen without a Mac, engines or Plex. Nothing here is shipped (the release packs
only `core/dist` and `core/public`), and nothing here is a dependency of CineHarbor.

```bash
npm run build -w web                                   # the shots show core/public, not web/src
npm run shots -- --list                                # every state, its page and what it shows
npm run shots -- home/downloading settings/disks --lang he,en --width 412,1280 --out /tmp/shots
npm run shots -- settings                              # a whole area; no name at all = every state
node --test tools/shots/                               # the harness's own tests (the same as 'tools/shots/*.test.mjs')
SHOTS_BROWSER_TESTS=1 node --test tools/shots/cover.test.mjs   # also the part of a check that runs in a browser
```

Options: `--lang he,en` (default both), `--width 412,1280` (default both; 412 is a phone 412 x 915; also
360 for a small phone, 360 x 740, 740 for that phone turned, 740 x 360; any other width is 900 high),
`--out <folder>` (default `web-shots/` **inside the working copy**, ignored by git; two runs into the same
folder overwrite each other's files), `--strict` (exit 1 when any shot has a `!!` line, see below). An
unknown state name always exits 1. A shot takes about 1.5-2 s: one state in both languages and widths
about 8 s, every state (about 620 shots) 20 to 30 minutes: give a whole run a time limit of 40 minutes, or
run it area by area.

412 px is desktop Chromium in a narrow window with touch, not a phone browser: what the app decides by
the user agent (the Android app, iOS/Android links to Plex) is not in the shots. The browser reaches only
the harness's own server; any other host is cut (a tap on an outside link opens nothing).

**Playwright** comes from outside the repository: `require('playwright')` must resolve, for example
through `NODE_PATH` pointing at a global install (`npm install -g playwright && npx playwright install
chromium`). Node 22.18 or later is needed (the steps read the i18n files, which are TypeScript, as they are).

## Driving tests (`npm run shots:drive`)

A picture shows a screen; it does not tap. Some screens go wrong only in their wiring: what a form says after a
save that was cut, under which box a refusal stands, which upload a late answer belongs to. The plain tests of
their helper functions stay green when that wiring is wrong. The tests in `tools/shots/drive/` catch it: they
serve the built page with this harness's server and mocks, open a screen in Playwright, type, upload and tap
the way the owner does, and check what the screen then says.

```bash
npm run build -w web          # they drive core/public, not web/src: build after every change to web/src
npm run shots:drive           # node --test tools/shots/drive/
```

They need what `npm run shots` needs: the built page and Playwright from outside the repository. On a machine
whose `NODE_PATH` already points at a global install with Playwright (this is how `npm run shots` finds it),
`npm run shots:drive` is enough; otherwise run `NODE_PATH="$(npm root -g)" npm run shots:drive`. Without
Playwright the tests say so in one line and are skipped, not failed. They are **not** part of `npm test` or
`npm run check` (the machines that build a release have no Playwright), so run them yourself after a change to
a screen they drive.

To add one, copy a test in `drive/vpn.test.mjs` (a new screen gets its own `drive/<area>.test.mjs`): open the
page with its answers (`createMocks`, as in `fixtures`), act, then wait for what must be said and check it.
Find boxes and lines by the words of `web/src/i18n/en.ts`, not by fixed waits or classes alone. Name the test
by the behaviour it guards, and see it fail: put the old line back in `web/src` (in your working tree only),
build, run, see it fail; restore, build, see it pass. Keys and tokens in a test are obviously made up (one
letter repeated) and are never printed, not even in a failed check's message.

A test goes to another page only through `drive/moves.mjs` (`toPage`, `toHome`, `toSettings`), never by a link
found by its word: a phone has no row of tabs, and on Settings the first link named "Home" is the outside address
of the away-from-home card. A move goes the way the owner does at the page's width: under 768 px by the bar at the
bottom, or by "More" and the page's row in its sheet; from 768 px up by the side menu. It returns once the sheet is
gone and the page's path and own heading are on the screen, and fails right there, naming the page asked for and
the page found. `drive/bar.test.mjs` drives the bar, its "More" sheet and the Back helper: which item is marked,
what a row does, where Back and Forward go (read from the browser's own history through Chromium's DevTools
protocol), when the bar hides for the keyboard, and what the released version left in the history.
`drive/mini.test.mjs` drives the mini player's open controls: a tap on the name or the picture of what plays opens
its page, and Back returns to the page before with the controls closed. `drive/av1.test.mjs` drives what the
screen says about AV1 on the TVs: the line under the Watch on TV buttons before a play (and that the play request
is the same with and without it), the lines in Settings, the note in the lists of versions. The files of a run share one browser
(`drive/browser.mjs`).

## What each shot reports

One line per shot, then a summary:

- `!!` instead of `ok`, with one line per problem (`report.mjs`; the summary and `--strict` count the
  same ones):
  - the shot was not taken, a step failed, the page threw an error, or the page is almost empty;
  - `overrides nobody asked for`: a state's own answers that the page never requested. The screen then
    does not show what the state says: fix the state;
  - something is cut at the side. The page **never scrolls sideways**: `html, body { overflow-x: hidden }`
    and `#root { overflow-x: clip }` (web/src/index.css) cut whatever is too wide at the edge, so the
    checks look for the cut, not for a scroll: `wider than the screen` (the body holds more than its
    width, e.g. a dialog outside `#root`), `cut at the side` (a box partly past the left or right edge),
    and `text cut off` (a line of text that runs past the screen edge, or past a box that hides its
    overflow without a "…"). Left out on purpose: what scrolls inside its own box, what is wholly off
    the screen (a closed drawer), sr-only text, text cut with a "…" (`truncate`), and text that spills
    over a neighbour but stays on the screen: that one only your eyes find;
  - `a closed select cuts its chosen words`: a select narrower than the option chosen in it (the browser draws
    a select's words itself, so a hidden copy holding only that option is laid out beside it at its own
    width, with the same classes and font, and the widths are compared; the open list is the phone's own);
  - `the selected tab is out of sight in the menu`: the item of the page one is on must be in sight in the
    menu. Under 768 px the menu is the bar at the bottom of the screen (five items; a page that lives under
    "More" marks "More"), and its marked item must be drawn whole inside the screen; from 768 px up it is the
    column, which scrolls up and down only in a window too short for it;
  - `under the bar or the mini player`: once the page is scrolled to its end, a drawn part of its own content
    (in `main`: a line of text, a picture, a control, a box with its own background or border) lies under the
    bar at the bottom of a phone or under the mini player; or a bar that sticks at the bottom of the page
    (Organize's) overlaps one of them, where the state left the page or at its end. The page must end with room
    for both (the bottom number, `--bottom-used`). Touching an edge is not overlapping; what sits inside a
    fixed or sticky box (a dialog) is left out (`endOfPage` in `shoot.mjs`, `covered` in `report.mjs`);
- after the file name, `+ <file>.focus.png` when the state's `focus` card was saved too (or that its
  heading was not found). The close-up shows the card alone, with the bar at the bottom of a phone and the
  mini player hidden: fixed over the screen, they would be drawn over the end of a card that reaches the
  bottom edge. The main picture keeps them;
- console errors, failed requests (an intended `drop()` shows here, and is not a problem);
- `no mock`: calls nothing answered (a GET got 404 `{"error":"no_mock"}`, anything else `{"ok":true}`).
  This is how you learn which fixture a new screen needs.

The checks do not replace looking. **Open the PNGs** and check that each shows the named state, in the
right language and direction (Hebrew is right-to-left), and not a spinner or "cannot reach CineHarbor".

## How it is put together

| File | Its one job |
| --- | --- |
| `shots.mjs` | The command: options, picking states, the loop over state x language x width, the report. |
| `server.mjs` | Serves `core/public` on 127.0.0.1 and a free port (any other path gets `index.html`), and hands `/api/*` to the mocks of the shot running now. |
| `mocks.mjs` | Pure: which fixture answers a request, and the list of calls with no answer. Tested in `mocks.test.mjs`. |
| `shoot.mjs` | One shot: a fresh browser context (viewport 412x915, 1280x900, 360x740 or 740x360; any other width 900 high; scale 1), language, steps, checks (`measure`), the PNG. |
| `report.mjs` | Pure: which findings of a shot are problems (`!!`, the summary, `--strict`), and what lies under the bar or the mini player (`covered`). Tested in `report.test.mjs` and `cover.test.mjs`. |
| `cover.test.mjs` | The check of what lies under the bar: its decision always; what the page measures (`endOfPage`) on a page made to fail it in a real browser, only with `SHOTS_BROWSER_TESTS=1` (so `npm test` never opens a browser by itself). |
| `steps.mjs` | Taps after load, by the words of an i18n key, so one step works in both languages. |
| `fixtures/base.mjs` | The calm, fully set-up install: answers every GET the pages make on load. |
| `fixtures/library.mjs` | The invented movies and shows, their pages, the busy download queue. |
| `fixtures/art.mjs` | Posters and stills as tiny inline SVG data URLs. |
| `fixtures/diskerase.mjs` | The disk erase's answers as Core sends them (a row, a look, the record), and a made-up Core for its routes: shared by `states/diskerase.mjs` (the `erase/*` states) and `drive/diskerase.test.mjs`. |
| `states/*.mjs` | The named states, one file per area (`show/*` and `movie/*` are in `titles.mjs`, `watch/*` in `player.mjs`); `states/index.mjs` imports the files and lists them. |
| `index.js` | Only so that `node --test tools/shots/` runs the tests on Node 22 (it loads a folder as a module). |
| `drive/*.test.mjs` | The driving tests (`npm run shots:drive`, see above); `drive/index.js` does for them what `index.js` does here. |

The language is chosen the way the app chooses it: the settings answer's `language` (base fixtures), and
`localStorage['cineharbor.lang']` for the screen shown before any settings arrive. Times are relative to
the moment of the run (`ctx.now`), in the Asia/Jerusalem time zone.

The app scrolls inside `<body>`, not the document, so a "full page" shot first makes the viewport as tall
as the content (up to 16000 px). A state with `fullPage: false` is shot as the screen shows it (dialogs,
the mini player bar).

## Fixtures

A fixture set is an object whose keys name requests and whose values are the answers:

```js
'/api/activity': { downloadSpeed: 0, uploadSpeed: 0, items: [], engines: 'ok' },  // a GET, any query
'/api/skipped?kind=tv': [],                         // only that query (wins over the line without one)
'POST /api/cleanup/apply': { results: [] },         // another method
'/api/activity': reply(503, { error: 'engines_unavailable' }),   // a status (and headers) of your choice
'/api/settings': drop(),                            // the connection is cut: fetch() fails in the page
'POST /api/vpn/use': hang(),                        // no answer at all: the request stays on its way
'/api/cleanup/suggestions': (req, ctx) => (req.count === 0 ? first : after),   // per request
```

`req` has `method`, `path`, `query`, `body` (parsed JSON) and `count` (how many times this key answered
before); `ctx` has `lang`, `width` and `now`. Take the shape of an answer from `web/src/api.ts` (or the
component that fetches it) and check it against the code in `core/src` that really answers it: not only
the shape, also **which values go together**. Mistakes made here before: a 503 where Core answers 200 with
`engines: 'down'` (routes/library.ts catches every engine failure); held engines with `phase: 'ready'`
(`hold()` in stack/manager.ts sets `'idle'`); an organize item with the run's own stop reason
`disk_missing` (an item only gets its own move's error); an organize run `'done'` with an item still
pending (Core then says `'ready'`). Each showed a screen the owner can never see.
Note: Chromium sends a GET again by itself when a kept-alive connection is cut before any answer, so a
`drop()` for "only the first call" is not enough; drop every call instead.

To add a fixture every page needs, put it in `fixtures/base.mjs`. Invented titles and names only, no
tokens; Hebrew titles where the app shows Hebrew ones.

## Adding a state

Add an object to the right file in `states/` (a new area gets its own file, imported in `states/index.mjs`
and added to `STATES` there):

```js
{
  name: 'home/paused',                         // area/what; the PNG is home-paused-<lang>-<width>.png
  description: 'Downloads paused by the owner',
  route: '/',                                  // the page to open
  overrides: { '/api/downloads/paused': { paused: true } },   // or ({ lang, now }) => ({ ... })
  steps: [{ click: 'detail.findVersions', in: '#ep-3-6' }],  // optional, see steps.mjs
  fullPage: false,                             // optional: only the screen (dialogs, bars)
  focus: 'disks.title',                        // optional: also save the card under this h1-h3 heading (an i18n key)
  soon: true,                                 // optional: take the picture at once after the steps (a toast of good news stays four seconds)
}
```

Run it in both languages and both widths, read the `no mock` and `overrides nobody asked for` lines,
and look at the pictures. A state needing more than about 40 lines of overrides, or taps that do not work
every time, is better left out than kept half right.
