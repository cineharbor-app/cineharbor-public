# CineHarbor — state machines, in short

CineHarbor is many small state machines that run side by side: timers that tick every minute, routes the screens
call, and jobs that take hours. This page says which machines there are, the conditions that cut across all of
them, and the eight rules every one of them keeps. It is a map, not the full description: the detail of each machine
is in its own source file, in the comments beside the code and in the tests named after the behaviour they guard.

Comments in the code sometimes point at a numbered section ("6.1 I8", "Issue W"). Those numbers belong to the
maintainer's longer working document, which is not part of this copy; the comment beside the number says what matters.

## How it really runs

- Core (the server on the Mac) restarts several times a day: at every update, and on any crash or reboot. The engines
  (the Docker containers) and Plex keep running meanwhile. What is only in memory is gone; what is stored is read back
  by code that must cope with a world that moved on.
- The engines are slow and fail often. Disks drop off the USB bus and come back, sometimes under another name.
- The person at the screen taps twice, uses two devices, and loses the connection in the middle of a request.

## The machines

File names are under `core/src/` unless they begin with `web/` or `android/`.

| Area | What it keeps in order | Where |
|---|---|---|
| Engines | starting and stopping the containers, the holds that keep them stopped, the VPN and its watchdogs, health alerts | `stack/manager.ts`, `stack/watchdog.ts`, `system/health.ts` |
| The engines' host | a host that does not answer, restarting it, moving a Mac still on the old host to Docker Desktop | `system/hostsilent.ts`, `stack/hostrestart.ts`, `stack/hostswitch.ts` |
| Downloads | pause and resume, the pause guard, new-only mode, priority, the stalled cleaner, downloads with no source, torrents left in error mended | `engines/pause.ts`, `engines/newonly.ts`, `engines/priority.ts`, `engines/stalled.ts`, `engines/stuck.ts`, `engines/mend.ts` |
| Private sites | the list of private sites a build has (none in this copy), and what shared code asks of it | `sites/site.ts`, `sites/index.ts` |
| Packs | whole-show packs, one episode out of a season pack, season packs for stuck episodes, each file put in its own episode | `engines/seriespacks.ts`, `engines/partialpack.ts`, `engines/seasonpacks.ts`, `engines/placebytitle.ts` |
| Library move | copying the library to another disk, the switch, and recovery after a cut | `system/migrate.ts` |
| Library disks | disconnect and reconnect, item moves, erase, rename, space, backups | `system/librarydisks.ts`, `system/diskerase.ts`, `system/diskrename.ts`, `system/backup.ts` |
| Stop everything | a full stop of downloads, engines, Plex and disks, and the way back | `system/quietall.ts` |
| Organize | scan, identify and apply over loose files | `organize/organizer.ts` |
| Discovery and Plex | suggestions, the Plex connection, library scans, the play log | `discovery/discovery.ts`, `plex/refresher.ts` |
| Subtitles | finding, fixing and placing subtitle files | `engines/subplace.ts` |
| Playing on a TV | sessions with a TV or a streaming box, the remote | `tv/remote.ts` |
| Viewing mode | knowing somebody watches, slower downloads, jobs that wait | `system/viewing.ts` |
| Platform | updates, notices, reports, remote access, the move to a new Mac | `updater/updater.ts`, `system/movemac.ts` |
| Web UI | Home, the lists, Settings, the setup wizard, the mini player | `web/src/pages/HomePage.tsx`, `web/src/pages/Setup.tsx` |
| Android app | a shell around the web UI with a playback notification | `android/app/src/main/java/app/cineharbor/android/MainActivity.kt` |

`GET /api/state` ("State now") prints one line per machine, its state and since when, and marks with `!!` whatever
should never be true (`system/statenow.ts`). A new machine gets its line and its check there.

## Modes that cut across every machine

A few conditions change what every other machine may do. Each is stored in one place and read by many; most bugs were
a reader that did not know about one of them. Before adding a timer, a route or a button, check it against each.

| Mode | While it is on |
|---|---|
| Engines held, or not ready | The containers are stopped on purpose, or still starting. Every timer that needs them skips its round. Nothing that deletes may read "the engine did not answer" as "it is gone". |
| A library disk missing, or another disk in its place | The engines stop and the start is tried again every minute. Nothing makes a folder in the place of a disk that is away. A disk is known by its volume id, never by its name or path. |
| Downloads paused | Unfinished downloads are stopped and seeding goes on. A guard stops what started anyway. Each owner of a pause resumes only its own. |
| New only / finish only | Old content is kept stopped unless allowed; a resume never starts a held download. |
| Library copy and switch | Plex's background work is off and uploads are capped; during the switch downloads are paused, the engines held and Plex quit. Most other long jobs are refused meanwhile. |
| Stop everything | Downloads paused, then engines held and Plex quit, then the library disks ejected. Other long jobs are refused. |
| A disk disconnected on purpose, or being erased | Engines held; changes to the library's disks are refused until it ends. |
| Items moving between disks | Whatever stops or recreates the engines would cut the move, so it waits or is refused. |
| Organize running | The switch and Stop everything wait; an update waits while files are being applied. |
| Move to a new Mac | Downloads paused, then engines held and Plex quit; once handed over, the old Mac serves one page only. |
| Viewing mode | While somebody watches, downloads are slowed and heavy jobs wait their turn. |
| Update installing, CineHarbor starting | Core exits and starts again within seconds: every machine must find its way from what is stored alone. |

A build has a list of private sites (`sites/installed.ts`; this copy has none). Shared code asks the whole list through
`sites/index.ts`: a download is a site's when a site claims it, and "cannot tell" when none claims it and one could not
find out (rule 5). With no site every download is a public one; so a build with no site does not start on an install
that holds a private site's stored data (`siteDataLeft`, asked first thing in `index.ts`): it ends with the reason in
its log, and a version on trial is rolled back like any version that fails to start.

## The eight rules

1. Save the intent before the action (a phase, a job, a record), so a restart in between can carry on.
2. One owner per saved value: undo only what you did (your pause, your hold, your cap).
3. Re-read after every `await` before acting on what you read before it.
4. One run at a time: a single flight or a refusal, never two overlapping runs.
5. Know what you are about to destroy: a torrent by its own trackers (`fromSite`), a disk by its volume
   id. "Could not find out" means "do not".
6. An engine that did not answer has told you nothing: never read a failed or empty answer as "gone".
7. Nothing waits for ever: every wait on Docker, a disk or an engine has a limit and a next try.
8. Requests answer at once; work that takes minutes runs in the background behind a saved phase.

## Keeping it sound

- A change to a machine comes with a test that fails for the bug's own reason, named after the behaviour it guards.
- What a machine stores is read back after a restart: say in a comment beside the stored value who writes it, who
  clears it, and what a restart in the middle leaves behind.
- A new mode, or a new invariant that ties two machines together, gets its line in State now.
