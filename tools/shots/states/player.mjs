// What plays on the TVs: the mini player bar, and "Recently watched".
import { still } from '../fixtures/art.mjs';
import { MOVIES, SHOWS, showDetail } from '../fixtures/library.mjs';
import { hang, reply } from '../mocks.mjs';

const MIN = 60e3;
// One "now playing" entry (GET /api/tvs/now, nowPlaying in core/src/tv/remote.ts).
export const playing = (now) => ({
  player: 'p-lg1', tv: 'lg:1', name: 'Living room TV', ratingKey: '5001', kind: 'episode',
  title: SHOWS[0].title, episode: 'S03E04 · Low Water', thumb: still(SHOWS[0].title),
  state: 'playing', time: 21 * MIN + 12e3, duration: 52 * MIN, at: now,
  subtitles: [{ id: 11, label: 'עברית (SRT)', selected: true }, { id: 12, label: 'English (SRT)', selected: false }],
  audio: [{ id: 21, label: 'English (EAC3 5.1)', selected: true }],
  canVolume: true, canPower: true, hasNext: true, hasPrev: true, resumingTo: null, autoNext: true, volume: { level: 23, muted: false },
  // The show's page at that episode (titlePage in core/src/plex/history.ts).
  href: `/tv/${SHOWS[0].id}?season=3&episode=4`,
  // Plex does not convert the video (or it cannot be told): the player says nothing about it.
  converting: null,
});

// A film playing (the first of the library), with its page.
const film = (now) => ({ ...playing(now), ratingKey: '6001', kind: 'movie', title: MOVIES[0].title, episode: null, thumb: still(MOVIES[0].title), hasNext: false, hasPrev: false, href: `/movies/${MOVIES[0].id}` });
// A film of the library playing (its page is known), for "stop and remove".
const FILM = MOVIES[2];
export const filmPlaying = (now) => ({ ...playing(now), ratingKey: '6009', kind: 'movie', title: FILM.title, episode: null, thumb: still(FILM.title), hasNext: false, hasPrev: false, href: `/movies/${FILM.id}` });
/** A made-up record of sound on the phone (128 bits, as Core makes them). */
export const PHONE_SOUND_ID = '0123456789abcdef0123456789abcdef';
const openControls = (title) => ({ clickText: title, in: '[data-mini-player]' });
// The same on the made-up Study TV (pass 2's states).
const studyFilm = (now) => ({ ...filmPlaying(now), name: 'Study TV' });
const studyEpisode = (now) => ({ ...playing(now), name: 'Study TV' });
/** A film of the library playing by Google Cast on a made-up TV (core/src/tv/directnow.ts): Pause, jumps and Stop only. */
const castFilm = (now) => ({ ...filmPlaying(now), player: 'cast:c0ffee012345', tv: 'cast:c0ffee012345', via: 'cast', name: 'Made-Up Den TV · Google Cast', time: 27 * MIN + 26e3, subtitles: [], audio: [], canVolume: false, canPower: false, volume: null, autoNext: false });
/** The same with its subtitle files, its sounds, the TV's volume and "Turn off the TV" (cast-tracks). */
const castTracked = (now) => ({
  ...castFilm(now),
  subtitles: [{ id: 91, label: 'Hebrew (SRT External)', selected: true }, { id: 92, label: 'English (SRT External)', selected: false }],
  audio: [{ id: 201, label: 'English (DTS-HD MA 5.1)', selected: true }, { id: 202, label: 'Hebrew (AC3 5.1)', selected: false }],
  volume: { level: 50, muted: false },
  canVolume: true,
  canPower: true,
  converting: { video: true, slow: false },
});
/** The show's page (GET /api/show/:id) with S03E03 and S03E04 on one file: a double episode. */
const doubleEpisode = (now) => {
  const d = showDetail(now, SHOWS[0].id);
  const s3 = d.seasons.find((x) => x.number === 3);
  const e4 = s3.episodes.find((e) => e.number === 4);
  return { ...d, seasons: d.seasons.map((x) => (x.number === 3 ? { ...x, episodes: x.episodes.map((e) => (e.number === 3 ? { ...e, fileId: e4.fileId } : e)) } : x)) };
};
/** A refusal of stop and remove, asked from the controls: for a film (`yes`) or for only the episode. */
const refused = (name, description, answer, episode = false) => ({
  name,
  description,
  route: '/',
  fullPage: false,
  overrides: ({ now }) => ({ '/api/tvs/now': [episode ? studyEpisode(now) : studyFilm(now)], 'POST /api/library/stop-remove': answer }),
  steps: [openControls(episode ? SHOWS[0].title : FILM.title), { wait: 600 }, { click: 'stopRemove.line' }, { wait: 800 }, { click: episode ? 'stopRemove.onlyEpisode' : 'stopRemove.yes' }, { wait: 1200 }],
});

export default [
  {
    name: 'player/mini-appletv',
    description: 'The mini player bar for an episode playing on a paired Apple TV: a small Remote button beside the play controls, and no remote keys until it is tapped',
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...playing(now), player: 'p-atv', tv: 'plex:p-atv', name: 'Den Apple TV', canVolume: false, canPower: false, appleTv: '3f9a12c07b55' }] }),
  },
  {
    name: 'player/mini-appletv-plex-only',
    description: 'The mini player bar for a film playing on a paired Apple TV whose Plex app Plex cannot control (Plex for Apple TV): no play controls, only the Remote button; a tap on the bar opens the remote too',
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...playing(now), player: 'p-atv', tv: 'plex:p-atv', name: 'Den Apple TV', canVolume: false, canPower: false, hasNext: false, hasPrev: false, remoteOnly: true, appleTv: '3f9a12c07b55', appleTvName: 'Den Apple TV' }] }),
  },
  {
    name: 'player/mini-atv-controls',
    description: "A film playing in Plex on a paired Apple TV with no LG TV on its path (atv-mini): the open controls have Pause, Plex's own skip back and forward (⟲10, 30⟳; a line says they are Plex's and work while it plays, item 4), Stop, a Remote button (item 4), the volume keys (no number, a line says the Apple TV passes them on) and Turn off (the Apple TV's sleep); the Remote stays on the bar too",
    route: '/',
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...filmPlaying(now), player: 'p-atv', tv: 'plex:p-atv', via: 'atv', name: 'Study Apple TV', appleTv: '3f9a12c07b55', appleTvName: 'Study Apple TV', subtitles: [], audio: [], canVolume: true, volume: null, volumeKeys: true, canPower: true, powerSleep: true, autoNext: false }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/mini-atv-lg',
    description: "The same with an LG TV on the Apple TV's path: the LG's own number and mute, and Turn off the TV by the LG",
    route: '/',
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...filmPlaying(now), player: 'p-atv', tv: 'plex:p-atv', via: 'atv', name: 'Study Apple TV', appleTv: '3f9a12c07b55', appleTvName: 'Study Apple TV', subtitles: [], audio: [], canVolume: true, volume: { level: 18, muted: false }, volumeKeys: false, canPower: true, powerSleep: false, autoNext: false }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/mini-appletv-remote',
    description: "The mini player's remote for a paired Apple TV (slice 3, pass 2): the bar has a small Remote button only because Core matched the player to the box for certain; its tap opens the remote in a sheet named after the box, bound to the player that plays",
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/tvs/now': [{ ...playing(now), player: 'p-atv', tv: 'plex:p-atv', name: 'Den Apple TV', canVolume: false, canPower: false, appleTv: '3f9a12c07b55', appleTvName: 'Den Apple TV' }],
      'POST /api/appletvs/3f9a12c07b55/remote/open': { ok: true },
    }),
    steps: [{ click: 'mini.remote', in: '[data-mini-player]' }, { wait: 500 }],
  },
  {
    name: 'player/mini-googletv-remote',
    description: "The mini player's remote for a film playing by Google Cast on a Google TV Streamer paired with its remote in Settings: the bar has a small Remote button; its tap opens the Streamer's keys in a sheet named after the device",
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/tvs/now': [{ ...castFilm(now), googleTv: 'c0ffee012345' }],
      'POST /api/googletvs/c0ffee012345/remote/open': { ok: true },
    }),
    steps: [{ click: 'mini.remote', in: '[data-mini-player]' }, { wait: 500 }],
  },
  {
    name: 'player/mini',
    description: 'Home with the mini player bar: an episode playing on the living room TV',
    route: '/',
    // The bar sits at the bottom of the screen: shot as the phone shows it.
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [playing(now)] }),
  },
  {
    name: 'player/controls',
    description: "The mini player's open controls: the show's picture and name are a quiet link to its page at that episode",
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [playing(now)] }),
    // The bar's button is named only for a screen reader: tapped by the title it shows.
    steps: [{ clickText: SHOWS[0].title, in: '[data-mini-player]' }, { wait: 600 }],
  },
  {
    name: 'player/converting-slow',
    description: 'Plex converts the film that plays and the Mac barely keeps up: the bar says so in one quiet line under what plays',
    route: '/',
    fullPage: false,
    // nowPlaying's `converting` (core/src/tv/converting.ts): the video is converted, and slow in two reads in a row.
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...film(now), converting: { video: true, slow: true } }] }),
  },
  {
    name: 'player/converting-slow-controls',
    description: "The same in the mini player's open controls, for an episode: the quiet line sits above the buttons",
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...playing(now), converting: { video: true, slow: true } }] }),
    steps: [{ clickText: SHOWS[0].title, in: '[data-mini-player]' }, { wait: 600 }],
  },
  {
    name: 'player/converting-slow-subtitles',
    description: 'The same while Plex also draws the subtitles into the picture: the line ends with "Without subtitles it plays more smoothly."',
    route: '/',
    fullPage: false,
    // `burn` (core/src/tv/converting.ts): Plex says it burns the subtitles in.
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...film(now), converting: { video: true, slow: true, burn: true } }] }),
  },
  {
    name: 'player/converting',
    description: 'Plex converts the film that plays and the Mac keeps up: the bar says so in one quiet line under what plays ("That is heavy work for the Mac.")',
    route: '/',
    fullPage: false,
    // nowPlaying's `converting` (core/src/tv/converting.ts): the video is converted, and not slow.
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...film(now), converting: { video: true, slow: false } }] }),
  },
  {
    name: 'player/converting-subtitles',
    description: 'The same while Plex also draws the subtitles into the picture: the line ends with "Without subtitles the conversion is much lighter."',
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...film(now), converting: { video: true, slow: false, burn: true } }] }),
  },
  {
    name: 'player/converting-subtitles-controls',
    description: "The same in the mini player's open controls, for an episode: the quiet line sits above the buttons",
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...playing(now), converting: { video: true, slow: false, burn: true } }] }),
    steps: [{ clickText: SHOWS[0].title, in: '[data-mini-player]' }, { wait: 600 }],
  },
  {
    name: 'player/converting-sound',
    description: 'Plex converts only the sound of what plays: the bar says so in one quiet line ("That is light work for the Mac.")',
    route: '/',
    fullPage: false,
    // A sound-only conversion as Core sends it: the video is not converted, the sound is.
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...film(now), converting: { video: false, sound: true, slow: false } }] }),
  },
  {
    name: 'player/remove-line',
    description: 'The open controls of a film of the library: at the very bottom, the quiet line "Not worth watching? Stop and remove from the library"',
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [filmPlaying(now)] }),
    steps: [openControls(FILM.title), { wait: 600 }, { scrollTo: 'stopRemove.line' }, { wait: 300 }],
  },
  {
    name: 'player/remove-film',
    description: 'The question for a film, asked from the controls: stop the viewing on the TV and remove it with its files, or cancel',
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [filmPlaying(now)] }),
    steps: [openControls(FILM.title), { wait: 600 }, { click: 'stopRemove.line' }, { wait: 400 }],
  },
  {
    name: 'player/remove-episode',
    description: 'The question for an episode: only this episode, the whole show, or cancel, each choice with its own second line',
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [playing(now)] }),
    steps: [openControls(SHOWS[0].title), { wait: 600 }, { click: 'stopRemove.line' }, { wait: 800 }],
  },
  {
    name: 'player/remove-stopping',
    description: 'Stop and remove while the request is out: the buttons off, "Stopping the viewing…"',
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [filmPlaying(now)], 'POST /api/library/stop-remove': hang() }),
    steps: [openControls(FILM.title), { wait: 600 }, { click: 'stopRemove.line' }, { wait: 300 }, { click: 'stopRemove.yes' }, { wait: 400 }],
  },
  {
    name: 'player/remove-not-stopped',
    description: 'The TV did not stop: the controls stay open, with the sentence that nothing was removed',
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [filmPlaying(now)], 'POST /api/library/stop-remove': reply(409, { error: 'not_stopped', tv: 'Living room TV' }) }),
    steps: [openControls(FILM.title), { wait: 600 }, { click: 'stopRemove.line' }, { wait: 300 }, { click: 'stopRemove.yes' }, { wait: 1200 }],
  },
  {
    name: 'title/playing-remove',
    description: "A film's page while it plays: \"Stop and remove…\" with the line that says why, and \"Remove from library…\" under it, which stays",
    route: `/movies/${FILM.id}`,
    overrides: ({ now }) => ({ '/api/tvs/now': [studyFilm(now)] }),
    steps: [{ waitFor: 'stopRemove.action' }, { scrollTo: 'stopRemove.action' }, { wait: 300 }],
  },
  {
    name: 'title/remove-refused-playing',
    description: 'The removal window, opened while the film plays, refused with the files: its own sentence and "Stop and remove…" at once (the page looked at what plays)',
    route: `/movies/${FILM.id}`,
    overrides: ({ now }) => ({ '/api/tvs/now': [studyFilm(now)], 'POST /api/library/remove': reply(409, { error: 'playing', tv: 'Study TV', player: 'p-lg1' }) }),
    steps: [{ waitFor: 'stopRemove.action' }, { click: 'remove.button' }, { wait: 200 }, { click: 'remove.do', in: '.max-w-xl .pt-1' }, { waitFor: 'stopRemove.playing' }, { scrollTo: 'remove.do' }, { wait: 300 }],
  },
  {
    name: 'title/remove-refused-elsewhere',
    description: 'The removal refused because the film plays on a player the page cannot stop (a phone, a browser): stop it there, or keep the files; nothing offered',
    route: `/movies/${FILM.id}`,
    overrides: { '/api/tvs/now': [], 'POST /api/library/remove': reply(409, { error: 'playing', tv: 'Den TV', player: 'phone-1' }) },
    steps: [{ click: 'remove.button' }, { wait: 200 }, { click: 'remove.do', in: '.max-w-xl .pt-1' }, { waitFor: 'stopRemove.playingElsewhere' }, { scrollTo: 'remove.do' }, { wait: 300 }],
  },
  {
    name: 'player/remove-episode-double',
    description: 'The question for an episode whose file holds two episodes: "Remove only this episode" says the file holds 2 episodes, deleted, and not downloaded again',
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [studyEpisode(now)], [`/api/show/${SHOWS[0].id}`]: doubleEpisode(now) }),
    steps: [openControls(SHOWS[0].title), { wait: 600 }, { click: 'stopRemove.line' }, { wait: 800 }],
  },
  {
    name: 'player/remove-episode-not-found',
    description: 'The question for an episode the page cannot find in the library: "Remove only this episode" off, with the line that only the whole show can be removed',
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...studyEpisode(now), href: `/tv/${SHOWS[0].id}?season=9&episode=1` }] }),
    steps: [openControls(SHOWS[0].title), { wait: 600 }, { click: 'stopRemove.line' }, { wait: 800 }],
  },
  refused('player/remove-stop-unknown', 'The stop went out and Plex did not answer after it (a film): nothing removed, remove it from its page if it stopped', reply(503, { error: 'stop_unknown', tv: 'Study TV' })),
  refused('player/remove-stop-unknown-episode', 'The stop went out and Plex did not answer after it (only this episode): play it again and choose Stop and remove', reply(503, { error: 'stop_unknown', tv: 'Study TV' }), true),
  refused('player/remove-no-file', "Only this episode, and the library knows no file for it: nothing stopped or removed", reply(409, { error: 'no_file' }), true),
  refused('player/remove-not-read', "The title's details could not be read: nothing stopped or removed, try again in a minute", reply(503, { error: 'not_read' })),
  refused('player/remove-delete-unconfirmed', 'Stopped, and the delete of the film got no confirmation: look at its page', reply(503, { error: 'delete_unconfirmed', stopped: true })),
  refused('player/remove-delete-unconfirmed-episode', "Stopped, and the delete of the episode's file got no confirmation: not downloaded again, look at the show's page", reply(503, { error: 'delete_unconfirmed', stopped: true }), true),
  // The third rulings' sentences (X1, X3), and the removal window's offer (X6).
  refused('player/remove-file-playing', 'Only this episode, while another TV plays the other episode of the same file: nothing stopped or removed, that TV and its episode named', reply(409, { error: 'file_playing', tv: 'Den TV', other: 'S03E03' }), true),
  refused('player/remove-unfollowed-kept', 'Only this episode: stopped and no longer followed, but the file changed meanwhile and was not deleted; still in the library', reply(409, { error: 'unfollowed_kept', stopped: true }), true),
  refused('player/remove-not-unfollowed', 'Only this episode: stopped, but the engine still follows one episode of the file, so it was not deleted', reply(502, { error: 'not_unfollowed', stopped: true }), true),
  refused('player/remove-queue-after-stop-episode', 'Only this episode: stopped, then the downloads could not be checked, so nothing was removed; play it again to remove only the episode', reply(503, { error: 'queue_unavailable', stopped: true }), true),
  // The fourth rulings' sentences (Z3): a TV that was never sent a stop, where it began playing meanwhile.
  refused('player/remove-began-playing', 'A film: the viewing was stopped, and meanwhile the film began playing on another TV, so nothing was removed; that TV is named', reply(409, { error: 'began_playing', tv: 'Den TV', stopped: true })),
  refused('player/remove-began-playing-file', 'Only this episode: the viewing was stopped, and meanwhile the other episode of the same file began playing on another TV, so nothing was removed; that TV and its episode are named', reply(409, { error: 'began_playing', tv: 'Den TV', other: 'S03E03', stopped: true }), true),
  // The fifth rulings' sentence (L3): stopped, and the title was already gone (removed from another device).
  refused('player/remove-gone-after-stop', 'A film: the viewing was stopped, and the film had been removed from the library meanwhile from another device; said as it is, not as a failed removal', reply(404, { error: 'not_found', stopped: true })),
  {
    name: 'title/remove-refused-looking',
    description: 'The removal window refused because the film plays, while the page still looks at what plays: the sentence at once, without the offer',
    route: `/movies/${FILM.id}`,
    overrides: { '/api/tvs/now': hang(), 'POST /api/library/remove': reply(409, { error: 'playing', tv: 'Study TV', player: 'p-lg1' }) },
    steps: [{ click: 'remove.button' }, { wait: 200 }, { click: 'remove.do', in: '.max-w-xl .pt-1' }, { waitFor: 'stopRemove.playingElsewhere' }, { scrollTo: 'remove.do' }, { wait: 300 }],
  },
  {
    name: 'title/remove-refused-keep',
    description: 'The removal window refused because the film plays, with the offer; "Remove from the list only" picked afterwards: the offer stays under the sentence',
    route: `/movies/${FILM.id}`,
    overrides: ({ now }) => ({ '/api/tvs/now': [studyFilm(now)], 'POST /api/library/remove': reply(409, { error: 'playing', tv: 'Study TV', player: 'p-lg1' }) }),
    steps: [{ waitFor: 'stopRemove.action' }, { click: 'remove.button' }, { wait: 200 }, { click: 'remove.do', in: '.max-w-xl .pt-1' }, { waitFor: 'stopRemove.playing' }, { click: 'remove.keep' }, { wait: 200 }, { scrollTo: 'remove.do' }, { wait: 300 }],
  },
  { name: 'watch/recent', description: 'Recently watched, from the Plex history', route: '/watched', overrides: {} },
  {
    name: 'player/mini-cast-tracks',
    description: 'A film playing by Google Cast with what an LG TV has in the mini player: the subtitle files, the sounds, the TV volume, Turn off the TV, and the note that Plex converts it',
    route: `/movies/${FILM.id}`,
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [castTracked(now)] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/mini-cast-fixed',
    description: 'A film playing by Google Cast on a device whose own volume is fixed and with no LG TV on its path: no volume buttons, a line says the volume is set on the TV',
    route: `/movies/${FILM.id}`,
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castTracked(now), volume: null, canVolume: false, volumeFixed: true, canPower: false }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/mini-airplay',
    description: 'A film playing straight on an Apple TV by AirPlay (airplay-subs), its controls open: Pause, the jumps, the subtitles Plex has (Hebrew burned in now, and Off), the sounds, Stop, Turn off the TV, and the note that Plex converts it and draws the subtitles in; no volume (built apart)',
    route: `/movies/${FILM.id}`,
    fullPage: true,
    overrides: ({ now }) => ({
      '/api/tvs/now': [
        {
          ...castFilm(now),
          player: 'air:a1b2c3d4e5f6',
          tv: 'air:a1b2c3d4e5f6',
          via: 'airplay',
          name: 'Den Apple TV · AirPlay',
          subtitles: [{ id: 91, label: 'Hebrew (SRT External)', selected: true }, { id: 93, label: 'Hebrew (PGS)', selected: false }, { id: 92, label: 'English (SRT External)', selected: false }],
          audio: [{ id: 201, label: 'English (DTS-HD MA 5.1)', selected: true }, { id: 202, label: 'Hebrew (AC3 5.1)', selected: false }],
          converting: { video: true, slow: false, burn: true },
          canPower: true,
        },
      ],
    }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/mini-airplay-remote',
    description: "Item 13: a film sent straight to a paired Apple TV by AirPlay: the bar has the box's Remote, and the open controls a Remote button beside Stop",
    route: '/',
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), player: 'air:3f9a12c07b55', tv: 'air:3f9a12c07b55', via: 'airplay', name: 'Den Apple TV · AirPlay', appleTv: '3f9a12c07b55', appleTvName: 'Den Apple TV', canPower: true }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/mini-airplay-remote-sheet',
    description: "Item 13: the remote's sheet opened from the controls of a film sent straight to an Apple TV by AirPlay (arrows, OK, Back, Home, Play/Pause), named after the box",
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/tvs/now': [{ ...castFilm(now), player: 'air:3f9a12c07b55', tv: 'air:3f9a12c07b55', via: 'airplay', name: 'Den Apple TV · AirPlay', appleTv: '3f9a12c07b55', appleTvName: 'Den Apple TV', canPower: true }],
      'POST /api/appletvs/3f9a12c07b55/remote/open': { ok: true },
    }),
    steps: [openControls(FILM.title), { wait: 700 }, { click: 'mini.remote', in: '[data-mini-panel]' }, { wait: 600 }],
  },
  // airplay-off (the owner on 6 Dec 2026): Turn off the TV for a film straight on an Apple TV, and the row of the play's
  // ends (Stop, Remote, Turn off) the same for every kind of play.
  {
    name: 'player/mini-airplay-off',
    description: "A film sent straight by AirPlay to an Apple TV paired for its remote, with no LG TV on its path: the row of equal buttons Stop, Remote and Turn off the TV (the box's sleep, in a calm warning colour)",
    route: '/',
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), player: 'air:3f9a12c07b55', tv: 'air:3f9a12c07b55', via: 'airplay', name: 'Den Apple TV · AirPlay', appleTv: '3f9a12c07b55', appleTvName: 'Den Apple TV', canPower: true, powerSleep: true }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/mini-airplay-off-ask',
    description: "Turn off the TV tapped on a film straight on an Apple TV: the question says the film stops, the place is kept, and the TV turns off with the box only when it follows it",
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), player: 'air:3f9a12c07b55', tv: 'air:3f9a12c07b55', via: 'airplay', name: 'Den Apple TV · AirPlay', appleTv: '3f9a12c07b55', appleTvName: 'Den Apple TV', canPower: true, powerSleep: true }] }),
    steps: [openControls(FILM.title), { wait: 700 }, { click: 'mini.power', in: '[data-mini-panel]' }, { wait: 500 }],
  },
  {
    name: 'player/mini-airplay-stop-only',
    description: 'A film sent straight by AirPlay to an Apple TV not paired for its remote and with no LG TV on its path: Stop alone in the row (no remote, nothing to turn the TV off with)',
    route: '/',
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), player: 'air:3f9a12c07b55', tv: 'air:3f9a12c07b55', via: 'airplay', name: 'Den Apple TV · AirPlay', canPower: false }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/mini-cast-off',
    description: "A film playing by Google Cast on a Google TV Streamer paired with its remote, with an LG TV on its path: the row Stop, Remote and Turn off the TV, the same buttons as for an Apple TV",
    route: '/',
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), googleTv: 'c0ffee012345', canPower: true, canVolume: true, volume: { level: 14, muted: false } }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'title/playing-airplay-remote',
    description: "Item 13: a film's page while it plays straight on an Apple TV by AirPlay: the \"Playing now on … — remote\" block has its position, Stop and the box's Remote",
    route: `/movies/${FILM.id}`,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), player: 'air:3f9a12c07b55', tv: 'air:3f9a12c07b55', via: 'airplay', name: 'Den Apple TV · AirPlay', appleTv: '3f9a12c07b55', appleTvName: 'Den Apple TV' }] }),
    steps: [{ waitFor: 'watch.stop' }, { wait: 300 }],
  },
  {
    name: 'player/mini-cast',
    description: 'A film playing by Google Cast, in the mini player of its own page: the bar names the TV and the way, and its open controls have Pause, the jumps and Stop, no tracks or volume',
    route: `/movies/${FILM.id}`,
    fullPage: false,
    overrides: ({ now }) => ({ '/api/tvs/now': [castFilm(now)] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  // Sound on the phone (core/src/tv/phonesound.ts, web/src/components/PhoneSound.tsx): only inside the Android app, only
  // for a play whose way carries it (Core says `phoneSound` on such a play, `viewFor`).
  {
    name: 'player/phone-sound-off',
    description: 'Inside the Android app, a film playing by Google Cast with its controls open: the "Sound on the phone" switch, off, with what it does in one line',
    route: `/movies/${FILM.id}`,
    app: true,
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), phoneSound: { state: 'off' } }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/phone-sound-on',
    description: 'Inside the Android app, the sound of a Google Cast film playing on the phone (headphones or its speaker), in step with the picture (35 ms behind it), the TV muted by Core',
    route: `/movies/${FILM.id}`,
    app: true,
    storage: { 'cineharbor.phoneSound': PHONE_SOUND_ID },
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), phoneSound: { state: 'in_sync', id: PHONE_SOUND_ID, gapMs: -35, tvMuted: true } }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/phone-sound-drifting',
    description: 'Inside the Android app, the phone\'s sound out of step with the picture for a while: what to do, with "Sync again"; the TV did not say whether it is muted, so a line asks to mute it with its remote',
    route: `/movies/${FILM.id}`,
    app: true,
    storage: { 'cineharbor.phoneSound': PHONE_SOUND_ID },
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), phoneSound: { state: 'drifting', id: PHONE_SOUND_ID, gapMs: 640, tvMuted: null } }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/phone-sound-paused',
    description: 'Inside the Android app, the whole play paused from the phone (the headphones\' button, or the headphones taken off): the picture paused on the TV, the phone\'s sound paused with it, still on and the TV still muted; the line says to press play to go on',
    route: `/movies/${FILM.id}`,
    app: true,
    storage: { 'cineharbor.phoneSound': PHONE_SOUND_ID },
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), state: 'paused', phoneSound: { state: 'in_sync', id: PHONE_SOUND_ID, gapMs: 10, tvMuted: true, phone: 'paused' } }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/phone-sound-loading',
    description: 'Inside the Android app, the sound just turned on: the phone says it is still loading the sound, so the line says so (not only "Starting")',
    route: `/movies/${FILM.id}`,
    app: true,
    storage: { 'cineharbor.phoneSound': PHONE_SOUND_ID },
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), phoneSound: { state: 'starting', id: PHONE_SOUND_ID, gapMs: null, tvMuted: true, phone: 'loading' } }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/phone-sound-phone-error',
    description: "Inside the Android app, the phone's player failed to load the sound and tries again by itself: the line says so",
    route: `/movies/${FILM.id}`,
    app: true,
    storage: { 'cineharbor.phoneSound': PHONE_SOUND_ID },
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), phoneSound: { state: 'starting', id: PHONE_SOUND_ID, gapMs: null, tvMuted: true, phone: 'error' } }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/phone-sound-plex-refused',
    description: 'Inside the Android app, Plex on the Mac refused to make the sound (Nov 23): the line says the Mac could not make it now, to try again in a minute, instead of "Starting"',
    route: `/movies/${FILM.id}`,
    app: true,
    storage: { 'cineharbor.phoneSound': PHONE_SOUND_ID },
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), phoneSound: { state: 'starting', id: PHONE_SOUND_ID, gapMs: null, tvMuted: true, phone: 'error', trouble: 'plex_refused' } }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/phone-sound-no-headphones',
    description: 'Inside the Android app, an older app on the phone (1.8.1 or before) ended the sound a moment ago because no headphones were connected: the switch is off and the line says to update the app, which now plays from the phone\'s speaker',
    route: `/movies/${FILM.id}`,
    app: true,
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), phoneSound: { state: 'off', ended: 'no_headphones' } }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/phone-sound-gave-up-refused',
    description: 'Inside the Android app, the phone gave up after Plex on the Mac kept refusing to make the sound (no try got past it): the switch is off and the line says the Mac could not make it, to try again in a minute',
    route: `/movies/${FILM.id}`,
    app: true,
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), phoneSound: { state: 'off', ended: 'phone_failed', trouble: 'plex_refused' } }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
  {
    name: 'player/phone-sound-other-sound',
    description: 'Inside the Android app, another app on the phone took the sound a moment ago (an earlier refusal of Plex was cured by the next try, so it is not said): the switch is off and the line says why',
    route: `/movies/${FILM.id}`,
    app: true,
    fullPage: true,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...castFilm(now), phoneSound: { state: 'off', ended: 'other_sound' } }] }),
    steps: [openControls(FILM.title), { wait: 700 }],
  },
];
