# Working on CineHarbor

For people and for coding agents. Short on purpose: the details are in `docs/`.

## What this is

A self-hosted media manager for one Mac mini at home. **Core** (`core/`, Node 22 + TypeScript, Fastify,
SQLite) steers download engines that run as Docker containers (qBittorrent behind a VPN, Sonarr, Radarr,
Prowlarr, Bazarr) and Plex. The **web UI** (`web/`, React 19 + Vite + Tailwind) is in Hebrew
(right-to-left) and English. The **Android app** (`android/`) is a shell around the web UI with a
playback notification. The owner is one person, often away from home, mostly on a phone.

- `docs/ARCHITECTURE.md` — how the parts fit.
- `docs/STATE-MACHINES.md` — the state machines in short: which there are, the modes that cut across them, the rules.
  **Read it before you touch one.**
- `changelog.json` — what each version changed, in the owner's words (Hebrew and English).

## Commands

```bash
npm run check                 # type checks, all tests, build — run before every commit
npm run typecheck             # both workspaces
npm test                      # core tests (node:test); a test or a test file that does not end fails after ten minutes
cd core && node --test --import tsx test/quietall.test.ts    # one test file
npm run build                 # web → core/public, core → core/dist
```

Screens of the web UI are checked with `npm run shots`: it serves the built UI (`core/public`) with every
`/api` answer mocked, opens each named state in Playwright, in Hebrew and English, at 412 px and 1280 px,
and saves the screenshots (default folder `web-shots/`). Four commands are worth knowing:

```bash
npm run build -w web                                  # the shots show the build, not web/src
npm run shots -- --list                               # the states, and what each shows
npm run shots -- home/downloading settings/disks --lang he,en --width 412,1280 --out /tmp/shots
npm run shots:drive                                   # tests that tap through forms of the built UI (not in npm test)
```

A state is a small object in `tools/shots/states/` (one file per area): a name, a page, the answers that
differ from the calm install in `tools/shots/fixtures/base.mjs`, and taps to open a dialog. To add one,
copy a nearby state, check its answers against what Core really sends, run it, and read the "no mock"
line: it names the answers the screen still needs. A `!!` line names a problem (`--strict` exits 1 on
any), including text cut at the side of the screen. Then **look at the pictures**; a shot that passes
every check can still show the wrong screen. Playwright is not a dependency: it comes from outside the
repository (see `tools/shots/README.md`).

## How it really runs (design for this)

- Core **restarts several times a day** (every self-update), and on any crash or reboot. The containers
  and Plex keep running meanwhile. What is only in memory is gone; what is stored is read back by code
  that must cope with a world that moved on.
- Many timers tick every minute and wait on HTTP calls to the engines, which are slow and fail often.
- Disks drop off the USB bus and come back, sometimes as `<name> 1`. A path under `/Volumes/<name>`
  whose disk is gone is an **empty folder on the Mac's own disk** (`volumeMounted`). Never make a folder
  on a library disk with `fs.mkdirSync`: `makeDirOnDisk` asks first whether the disk is there, right
  before the folder is made (a folder made in a disk's place is what brings it back as `<name> 1`).
- The owner taps twice, uses two devices, and loses the connection in the middle of a request. Away from
  home, a request longer than 100 seconds is cut.

## Diagnosing

Start with "State now": `GET /api/state`, which is also the first section of every diagnostics report.
It has one line per state machine (its state, since when) and marks with `!!` whatever should never be
true — engines held with nobody who owns the hold, a duty nothing is finishing, a job that outlived its
work (`core/src/system/statenow.ts`). A new machine, or a new invariant that ties two machines together,
gets its line and its check there.

## Rules that keep the state machines sound

They are spelled out, with the modes every new feature must honour, at the top of
`docs/STATE-MACHINES.md`. In short:

1. Save the intent before the action (a phase, a job, a record), so a restart in between can carry on.
2. One owner per saved value: undo only what you did (your pause, your hold, your cap).
3. Re-read after every `await` before acting on what you read before it.
4. One run at a time: a single flight or a refusal, never two overlapping runs.
5. Know what you are about to destroy: a torrent by its own trackers (`fromSite`), a disk by its volume
   id. "Could not find out" means "do not".
6. An engine that did not answer has told you nothing: never read a failed or empty answer as "gone".
7. Nothing waits for ever: every wait on Docker, a disk or an engine has a limit and a next try.
8. Requests answer at once; work that takes minutes runs in the background behind a saved phase.

## Changing code

- **Test first.** Write a test that fails for the bug's own reason, then fix. A test's name states the
  behaviour it guards ("a cancel cut off by a restart stays a cancel"), not the function it calls.
- Tests are `core/test/*.test.ts` with hand-written fakes: a `Map`-backed state store, a fake stack with
  only the methods used, cast `as never`. The Mac's side (Plex, `diskutil`, mounts, waits) is reached
  through private members that tests replace (see `QuietAll` and `LibraryMigration`). A test that needs
  a data folder sets `CINEHARBOR_DATA_DIR` to a fresh temp folder before importing. One that builds the server,
  the engines' manager or the whole report imports `./nodocker.ts` first: a test never starts the machine's own
  docker (a test keeps this true).
- Tests run on Linux too: `/Volumes` does not exist there (a path under it counts as not mounted, any
  other path as mounted), and `diskutil` is missing.
- Small, plain TypeScript. Comments say **why**, in everyday words. Imports end in `.ts`. No new
  dependencies without a strong reason.
- Background promises always get a `.catch`: an unhandled rejection stops Core.
- A commit message says what changed and why, in plain words, and never names an AI model or its version.
  A co-author line, when there is one, reads `Co-Authored-By: Claude <noreply@anthropic.com>`.

## Words on the screen

- Every visible text lives in `web/src/i18n/he.ts` and `en.ts` (same keys; `en.ts` defines the type).
- Plain everyday words, short sentences, no jargon, no engine names where avoidable, **no personal names**.
- English inside Hebrew (file names, engine messages, paths, disk names) is isolated (`dir="ltr"`,
  `<bdi>`), or the punctuation jumps.
- A failed action says what happened and what to do next. A long wait says why and until when.

## Decided by the owner — do not reopen

- No extra guard on tapping "Next episode" right after an automatic next.
- No confirmation before a seek jump of more than 10 minutes.
- No engine or feature is removed without asking first.

## Secrets and private data

Tokens, cookies, keys and passwords are typed only into the app (or kept as CI secrets). Never write one
into the repository, a log, a test, a report or a chat. The diagnostics repository is private.

## Releasing

Releases are made by the maintainer.
