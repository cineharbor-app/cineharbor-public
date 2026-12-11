// The invented library every shot shares: a few movies and shows (Hebrew and English titles), their pages,
// and builders for downloads on Home. Shapes follow web/src/api.ts (LibraryItem, MovieDetail, ShowDetail,
// ActivityItem) and the routes in core/src/routes/library.ts.
import { backdrop, poster } from './art.mjs';
import { SITE_INDEXER, SITE_TAG } from './sites.mjs';

export const GB = 1e9;
const DAY = 86400e3;
const iso = (now, days) => new Date(now + days * DAY).toISOString();

export const MOVIES = [
  { id: 7, tmdbId: 900007, title: 'The Salt Road', titleHe: 'דרך המלח', year: 2024, genres: ['Drama', 'Adventure'], rating: 7.8, lang: 'en' },
  { id: 8, tmdbId: 900008, title: 'Night Ferry to Haifa', titleHe: 'מעבורת לילה לחיפה', year: 2023, genres: ['Thriller'], rating: 7.1, lang: 'he' },
  { id: 9, tmdbId: 900009, title: 'Paper Lanterns', titleHe: 'פנסי נייר', year: 2022, genres: ['Romance', 'Drama'], rating: 6.9, lang: 'en' },
  { id: 10, tmdbId: 900010, title: 'The Quiet Orchard', titleHe: 'הפרדס השקט', year: 2021, genres: ['Family'], rating: 7.4, lang: 'en' },
];
export const SHOWS = [
  { id: 42, tvdbId: 800042, tmdbId: 700042, title: 'The Lighthouse Keepers', titleHe: 'שומרי המגדלור', year: 2018, network: 'Canal+', genres: ['Drama', 'Mystery'], rating: 8.4, lang: 'fr' },
  { id: 43, tvdbId: 800043, tmdbId: 700043, title: 'Kibbutz Summer', titleHe: 'קיץ בקיבוץ', year: 2020, network: 'Kan 11', genres: ['Comedy'], rating: 8.1, lang: 'he' },
  { id: 44, tvdbId: 800044, tmdbId: 700044, title: 'Harbor Lights', titleHe: 'אורות הנמל', year: 2019, network: 'HOT', genres: ['Crime', 'Drama'], rating: 7.6, lang: 'he' },
];
/**
 * More made-up films for the filter by original language: three in Mandarin and two in Cantonese (both left out by
 * the films' rule in base.mjs), one more in English, and one whose language nobody knows (null).
 */
export const MORE_MOVIES = [
  { id: 11, tmdbId: 900011, title: 'Jade River', titleHe: 'נהר הירקן', year: 2019, genres: ['Drama'], rating: 7.0, lang: 'zh' },
  { id: 12, tmdbId: 900012, title: 'The Silk Ledger', titleHe: 'פנקס המשי', year: 2021, genres: ['Drama'], rating: 6.8, lang: 'zh' },
  { id: 13, tmdbId: 900013, title: 'Mountain Tea', titleHe: 'תה ההרים', year: 2020, genres: ['Family'], rating: 7.2, lang: 'zh' },
  { id: 14, tmdbId: 900014, title: 'Night Market Detective', titleHe: 'הבלש משוק הלילה', year: 2018, genres: ['Crime'], rating: 6.9, lang: 'cn' },
  { id: 15, tmdbId: 900015, title: 'Ten Thousand Boats', titleHe: 'עשרת אלפים סירות', year: 2022, genres: ['Action'], rating: 6.6, lang: 'cn' },
  { id: 16, tmdbId: 900016, title: 'The Long Winter Road', titleHe: 'דרך החורף הארוכה', year: 2023, genres: ['Drama'], rating: 7.3, lang: 'en' },
  { id: 17, tmdbId: 900017, title: 'An Old Reel', titleHe: 'סליל ישן', year: 2017, genres: ['Documentary'], rating: 7.0, lang: null },
];

export const libraryItem = (kind, x, o = {}) => ({
  kind,
  id: x.id,
  tmdbId: x.tmdbId,
  ...(x.tvdbId ? { tvdbId: x.tvdbId, network: x.network } : {}),
  imdbId: `tt${9000000 + x.id}`,
  title: x.title,
  titleHe: x.titleHe,
  year: x.year,
  overview: `${x.title}: an invented story for screenshots.`,
  overviewHe: `${x.titleHe}: סיפור מומצא לצילומי מסך.`,
  poster: poster(x.title),
  fanart: null,
  imdbRating: x.rating,
  imdbVotes: 12000 + x.id * 1000,
  imdbUrl: null,
  genres: x.genres,
  inLibrary: true,
  downloaded: true,
  status: 'downloaded',
  quality: 'WEBDL-1080p',
  sizeOnDisk: 9.4 * GB,
  ...o,
});

// Only the lists' answer (GET /api/library/:kind) says a title's original language: TMDB's code, null when not known.
const lang = (x) => ({ originalLanguage: x.lang ?? null });
export const movieList = () => MOVIES.map((m) => libraryItem('movie', m, lang(m)));
/** The Movies list with the films of MORE_MOVIES too (the filter by original language). */
export const mixedMovieList = () => [...movieList(), ...MORE_MOVIES.map((m) => libraryItem('movie', m, lang(m)))];
export const showList = () => SHOWS.map((s) => libraryItem('tv', s, { episodes: { have: 30, total: 30 }, sizeOnDisk: 64 * GB, ...lang(s) }));

/**
 * Where a title was made, its language and who made it (`facts`, core/src/discovery/facts.ts), as Core sends them
 * from TMDB's answer: countries as codes, TMDB's language code, three names at most. Made-up companies and networks.
 */
export const FILM_FACTS = { countries: ['FR', 'BE'], originalLanguage: 'fr', companies: ['Lantern Bay Pictures', 'Northfold Films'], networks: [] };
export const SHOW_FACTS = { countries: ['DK'], originalLanguage: 'da', companies: ['Blue Kite Studio'], networks: ['Streamwave+'] };

/** The movie page (GET /api/movie/:id). Downloaded, one file. */
export function movieDetail(now, id = 7, o = {}) {
  const m = [...MOVIES, ...MORE_MOVIES].find((x) => x.id === id) ?? MOVIES[0];
  const release = `${m.title.replaceAll(' ', '.')}.${m.year}.1080p.BluRay.x264.DTS-HD.MA.5.1-GRP`;
  return {
    ...libraryItem('movie', m),
    overviewEn: `${m.title}: an invented story for screenshots.`,
    backdrop: backdrop(m.title),
    runtime: 118,
    certification: 'PG-13',
    releaseDate: `${m.year}-03-14`,
    addedAt: iso(now, -20),
    file: { name: `${m.title} (${m.year})/${release}.mkv`, size: 14.2 * GB, quality: 'Bluray-1080p', hdr: null, video: 'x264', audio: 'DTS-HD MA 5.1', embeddedSubtitles: 'eng/heb', added: iso(now, -20) },
    queue: [],
    facts: FILM_FACTS,
    ...o,
  };
}

function episode(now, season, number, status, o = {}) {
  return {
    id: season * 1000 + number,
    number,
    // Its file, as Core sends it (the engine's file id; null: none known).
    fileId: status === 'downloaded' ? 90000 + season * 1000 + number : null,
    title: o.title ?? `Chapter ${number}`,
    airDate: iso(now, -400 + season * 50 + number * 7),
    overview: '',
    monitored: status !== 'skipped',
    status,
    quality: status === 'downloaded' ? 'WEBDL-1080p' : null,
    hdr: null,
    size: status === 'downloaded' ? 2.4 * GB : null,
    progress: o.progress ?? null,
    download: o.download ?? null,
    ...(o.queueId ? { queueId: o.queueId, hash: o.hash } : {}),
  };
}

/** The show page (GET /api/show/:id): season 3 has one episode missing and one downloading. */
export function showDetail(now, id = 42, o = {}) {
  const s = SHOWS.find((x) => x.id === id) ?? SHOWS[0];
  const full = (n, count) => ({ number: n, monitored: true, have: count, total: count, aired: count, sizeOnDisk: count * 2.4 * GB, episodes: Array.from({ length: count }, (_, i) => episode(now, n, i + 1, 'downloaded')) });
  const s3 = {
    number: 3,
    monitored: true,
    have: 4,
    total: 8,
    aired: 6,
    sizeOnDisk: 4 * 2.4 * GB,
    episodes: [
      ...[1, 2, 3, 4].map((n) => episode(now, 3, n, 'downloaded')),
      episode(now, 3, 5, 'downloading', {
        progress: 0.42,
        queueId: 305,
        hash: 'AB'.repeat(20),
        download: { release: `${s.title.replaceAll(' ', '.')}.S03E05.1080p.WEB-DL.DDP5.1.H.264-GRP`, indexer: `${SITE_INDEXER} (Prowlarr)`, quality: 'WEBDL-1080p', timeleft: '00:24:10', problem: null },
      }),
      episode(now, 3, 6, 'wanted', { title: 'The Long Night' }),
      { ...episode(now, 3, 7, 'upcoming'), airDate: iso(now, 6) },
      { ...episode(now, 3, 8, 'upcoming'), airDate: iso(now, 13) },
    ],
  };
  return {
    ...libraryItem('tv', s, { downloaded: false, status: 'partial', quality: null }),
    overviewEn: `${s.title}: an invented story for screenshots.`,
    backdrop: backdrop(s.title),
    sizeOnDisk: 20 * 2.4 * GB + s3.sizeOnDisk,
    episodes: { have: 24, total: 28 },
    seriesStatus: 'continuing',
    dvd: false,
    seasons: [s3, full(2, 10), full(1, 10)],
    // The specials (season 0), which the page does not show as a season.
    specials: [],
    facts: SHOW_FACTS,
    ...o,
  };
}

/** Versions of a release on the indexers (GET /api/releases), for the "Available versions" list. */
export function releases(name) {
  const r = (i, tail, indexer, size, seeders, quality, rejections = []) => ({
    guid: `g-${i}`,
    indexerId: 10 + i,
    indexer,
    title: `${name}.${tail}`,
    size: size * GB,
    seeders,
    quality,
    score: 1000 - i * 40,
    rejected: rejections.length > 0,
    rejections,
    ageHours: 24 * i,
  });
  return [
    r(1, '2160p.WEB-DL.DDP5.1.Atmos.DV.H.265-GRP', `${SITE_INDEXER} (Prowlarr)`, 21.4, 37, 'WEBDL-2160p'),
    r(2, '1080p.BluRay.x264.DTS-HD.MA.5.1-GRP', 'Public Site A (Prowlarr)', 14.2, 412, 'Bluray-1080p'),
    r(3, '1080p.WEB-DL.DDP5.1.H.264-OTHER', 'Public Site B (Prowlarr)', 6.3, 96, 'WEBDL-1080p'),
    r(4, '720p.HDTV.x264-OLD', 'Public Site A (Prowlarr)', 1.9, 12, 'HDTV-720p', ['HDTV-720p is not wanted in profile']),
    r(5, 'HDCAM.x264-CAM', 'Public Site B (Prowlarr)', 1.4, 210, 'CAM', ['CAM is not wanted in profile']),
  ];
}

/**
 * One download on Home (GET /api/activity items). As Core sends it: `source` by its queue (a whole-show pack has
 * queueId -1), `searchable` for a movie or an episode, `grabbed` by a site named in the record, `privateSite` as known.
 */
export function download(o) {
  const pack = o.queueId === -1;
  return {
    episodeId: null, hash: null, speed: 0, seeds: null, position: null, subtitle: null, poster: null, quality: null, progress: 0, size: 0, status: 'downloading', timeleft: null, error: null,
    source: pack ? 'pack' : o.kind === 'movie' ? 'movies' : 'tv',
    privateSite: false,
    searchable: !pack && (o.kind === 'movie' || o.episodeId != null),
    grabbed: !pack,
    ...(pack ? { phase: 'downloading' } : {}),
    ...o,
  };
}

/** Home's list while neither queue answered (`engines` held, starting, down or silent): nothing is known, nothing was removed. */
export function noQueue(engines) {
  return { downloadSpeed: null, uploadSpeed: null, items: [], engines, sources: { movies: false, tv: false, torrents: false } };
}
const hash = (n) => (n.toString(16).padStart(2, '0') + 'c0ffee1234').repeat(4).slice(0, 40);

/** A busy queue: movies and episodes at different stages, one from a private site, one whole-show pack. */
export function busyQueue() {
  const [salt, ferry, lanterns] = MOVIES;
  const [keepers, kibbutz, harbor] = SHOWS;
  const MB = 1024 ** 2;
  const items = [
    download({ id: 'movie-1', queueId: 1, kind: 'movie', libraryId: salt.id, hash: hash(1), title: salt.title, poster: poster(salt.title), release: 'The.Salt.Road.2024.2160p.WEB-DL.DDP5.1.Atmos.DV.H.265-GRP', quality: 'WEBDL-2160p', progress: 0.62, size: 21.4 * GB, speed: 9.8 * MB, seeds: 140, position: 1, timeleft: '00:31:12' }),
    download({ id: 'tv-11', queueId: 11, kind: 'tv', libraryId: keepers.id, episodeId: 3005, hash: hash(11), title: keepers.title, subtitle: 'S03E05 · The Fog Signal', poster: poster(keepers.title), release: `The.Lighthouse.Keepers.S03E05.1080p.WEB-DL.DDP5.1.H.264-${SITE_TAG}`, quality: 'WEBDL-1080p', privateSite: true, progress: 0.42, size: 2.4 * GB, speed: 2.1 * MB, seeds: 18, position: 2, timeleft: '00:24:10' }),
    download({ id: 'tv-12', queueId: 12, kind: 'tv', libraryId: kibbutz.id, episodeId: 2001, hash: hash(12), title: kibbutz.title, subtitle: 'S02E01 · פרק ראשון', poster: poster(kibbutz.title), release: 'Kibbutz.Summer.S02E01.HEBREW.1080p.WEB-DL.AAC2.0.H.264-GRP', quality: 'WEBDL-1080p', progress: 0, size: 1.8 * GB, status: 'queued', position: 3 }),
    // (Stalled with no seeder anywhere, under 10%: the cleaner replaces it by itself, verdict.ts R2.)
    download({ id: 'movie-2', queueId: 2, kind: 'movie', libraryId: ferry.id, hash: hash(2), title: ferry.title, poster: poster(ferry.title), release: 'Night.Ferry.to.Haifa.2023.1080p.BluRay.x264-GRP', quality: 'Bluray-1080p', progress: 0.08, size: 9.1 * GB, speed: 0, seeds: 0, position: 4, error: 'The download is stalled with no connections', verdict: { note: 'noSources' } }),
    // A whole-show pack CineHarbor fetches itself (queueId -1).
    download({ id: `pack-${hash(60)}`, queueId: -1, kind: 'tv', libraryId: harbor.id, hash: hash(60), title: harbor.title, seriesPack: 'missing', packSeasons: [1, 2, 3], poster: poster(harbor.title), release: `Harbor.Lights.S01-S03.COMPLETE.HEBREW.1080p.WEB-DL.AAC2.0.H.264-${SITE_TAG}`, privateSite: true, progress: 0.15, size: 46.9 * GB, speed: 1.2 * MB, seeds: 6, position: 5, timeleft: '09:40:09' }),
    download({ id: 'movie-3', queueId: 3, kind: 'movie', libraryId: lanterns.id, hash: hash(3), title: lanterns.title, poster: poster(lanterns.title), release: 'Paper.Lanterns.2022.1080p.WEB-DL.DDP5.1.H.264-GRP', quality: 'WEBDL-1080p', progress: 1, size: 6.2 * GB, status: 'importPending', seeds: 33 }),
  ];
  return { downloadSpeed: 13.1 * MB, uploadSpeed: 2.4 * MB, items, engines: 'ok', sources: { movies: true, tv: true, torrents: true } };
}

/**
 * One card for every need and every note Core's verdict gives (core/src/engines/verdict.ts), each built as Core
 * lists such a download: its status, its phase for a whole-show pack, the engine's text where it gives one, and the
 * verdict on it. `waits` ('resume' or 'disk') is what Core says the notes that wait for the cleaner wait for: only the
 * notes it puts it on (`waits` in verdict.ts: the junk stage's notes take both, a no-sources one only 'resume').
 */
export function verdictQueue({ waits = undefined } = {}) {
  const [salt, ferry, lanterns, orchard] = MOVIES;
  const [keepers, kibbutz, harbor] = SHOWS;
  const MB = 1024 ** 2;
  const later = waits ? { waits } : {};
  const laterResume = waits === 'resume' ? { waits } : {};
  const movie = (n, m, o) => download({ id: `movie-${n}`, queueId: n, kind: 'movie', libraryId: m.id, hash: hash(n), title: m.title, poster: poster(m.title), quality: 'WEBDL-1080p', size: 8.2 * GB, ...o });
  const episode = (n, s, ep, o) => download({ id: `tv-${n}`, queueId: n, kind: 'tv', libraryId: s.id, episodeId: 4000 + n, hash: hash(n), title: s.title, subtitle: ep, poster: poster(s.title), quality: 'WEBDL-1080p', size: 2.1 * GB, ...o });
  const pack = (n, s, o) => download({ id: `pack-${hash(n)}`, queueId: -1, kind: 'tv', libraryId: s?.id ?? null, hash: hash(n), title: s?.title ?? o.release, seriesPack: 'all', poster: s ? poster(s.title) : null, size: 38.5 * GB, progress: 1, seeds: 4, ...o });
  // Finished, its import blocked (Core lists it at 100%).
  const blocked = { status: 'importBlocked', progress: 1, seeds: 9 };
  const notUpgrade = 'Not an upgrade for existing movie file. Existing quality: Bluray-1080p. New Quality WEBDL-1080p.';
  const notUpgradeEp = 'Not an upgrade for existing episode file(s). Existing quality: WEBDL-1080p. New Quality HDTV-720p.';
  const needs = [
    pack(70, harbor, { release: 'Harbor.Lights.S01-S03.COMPLETE.1080p.WEB-DL.AAC2.0.H.264-GRP', phase: 'kept', verdict: { need: 'packKept' } }),
    pack(71, kibbutz, { release: 'Kibbutz.Summer.S01-S02.HEBREW.1080p.WEB-DL.AAC2.0.H.264-GRP', phase: 'keptUnchecked', verdict: { need: 'packUnchecked' } }),
    // A pack torrent no job follows: Core names it by the torrent (no show, no poster).
    pack(72, null, { release: 'Old.Coast.Radio.S01-S04.720p.HDTV.x264-GRP', phase: 'orphan', progress: 0.64, verdict: { need: 'packOrphan' } }),
    pack(73, keepers, { release: 'The.Lighthouse.Keepers.S01-S02.1080p.BluRay.x264-GRP', phase: 'downloading', progress: 0.31, speed: 0, seeds: 0, verdict: { need: 'packDead' } }),
    movie(81, salt, { ...blocked, release: 'The.Salt.Road.2024.1080p.WEB-DL.DDP5.1.H.264-GRP', error: notUpgrade, verdict: { need: 'notUpgradeGone' } }),
    movie(82, ferry, { ...blocked, release: `Night.Ferry.to.Haifa.2023.1080p.WEB-DL.H.264-${SITE_TAG}`, privateSite: true, error: notUpgrade, verdict: { need: 'notUpgradePrivate' } }),
    episode(83, keepers, 'S03E07 · Low Tide', { ...blocked, release: 'The.Lighthouse.Keepers.S03E07.1080p.WEB-DL.DDP5.1.H.264-GRP', error: 'Found matching series via grab history, but release was matched to series by ID. Automatic import is not possible.', verdict: { need: 'unclear' } }),
    episode(84, kibbutz, 'S02E03 · יום הולדת', { ...blocked, release: 'Kibbutz.Summer.S02E03.HEBREW.1080p.WEB-DL.AAC2.0.H.264-GRP', error: 'Import failed, path does not exist or is not accessible by Sonarr: /downloads/tv/Kibbutz.Summer.S02E03', verdict: { need: 'filesGone' } }),
    movie(85, lanterns, { ...blocked, release: 'Paper.Lanterns.2022.1080p.WEB-DL.DDP5.1.H.264-GRP', error: 'No files found are eligible for import in /downloads/movies/Paper.Lanterns.2022', verdict: { need: 'noVideo' } }),
    movie(86, orchard, { ...blocked, release: 'The.Quiet.Orchard.2021.1080p.BluRay.x264-GRP', error: 'Movie title mismatch: release year 2012 does not match 2021', verdict: { need: 'engineSays' } }),
    // A message the cleaner never tries to import by itself (stalled.ts `importsItself`).
    movie(93, orchard, { ...blocked, release: 'Quiet.Orchard.2021.1080p.WEB-DL.H.264-GRP', error: 'Unknown Movie. Unable to identify correct movie using release name.', verdict: { need: 'unclearMovie' } }),
  ];
  const notes = [
    pack(74, harbor, { release: `Harbor.Lights.S01-S03.COMPLETE.HEBREW.1080p.WEB-DL.AAC2.0.H.264-${SITE_TAG}`, phase: 'kept', privateSite: true, verdict: { note: 'keptSeeding' } }),
    episode(87, keepers, 'S03E08 · The Keeper', { release: `The.Lighthouse.Keepers.S03E08.1080p.WEB-DL.DDP5.1.H.264-${SITE_TAG}`, privateSite: true, progress: 0.37, speed: 0, seeds: 0, error: 'The download is stalled with no connections', verdict: { note: 'noSourcesPrivate' } }),
    pack(75, kibbutz, { release: 'Kibbutz.Summer.S01.HEBREW.DVDRip.x264-GRP', phase: 'dvdWait', verdict: { note: 'packWaits' } }),
    movie(88, salt, { ...blocked, release: 'The.Salt.Road.2024.1080p.WEB-DL.x264-GRP', error: 'Found executable file with extension: .exe', verdict: { note: 'cleanerRemoves', ...later } }),
    // (Another show, so that no show has four cards here: four fold into one show card.)
    episode(89, { id: 45, title: 'Desert Station' }, 'S01E04 · The Well', { ...blocked, release: 'Desert.Station.S01E04.720p.HDTV.x264-GRP', error: 'Episode file already imported at 11/08/2026 08:14:28', verdict: { note: 'cleanerReleases', ...later } }),
    movie(90, ferry, { ...blocked, release: `Night.Ferry.to.Haifa.2023.720p.WEB-DL.H.264-${SITE_TAG}`, privateSite: true, error: notUpgrade, verdict: { note: 'notUpgradeSeeding', seed: { left: 14 * 60 } } }),
    episode(91, harbor, 'S02E02 · Fog Horn', { ...blocked, release: 'Harbor.Lights.S02E02.720p.HDTV.x264-GRP', error: notUpgradeEp, verdict: { note: 'notUpgrade', ...later } }),
    movie(92, lanterns, { release: 'Paper.Lanterns.2022.2160p.WEB-DL.DDP5.1.H.265-GRP', progress: 0.05, size: 18.7 * GB, speed: 0, seeds: 0, position: 1, error: 'The download is stalled with no connections', verdict: { note: 'noSources', ...laterResume } }),
    // An episode the engine has not imported yet only because its title is not known yet: it imports it itself later.
    episode(95, { id: 46, title: 'Night Market' }, 'S01E05 · TBA', { status: 'importPending', progress: 1, seeds: 9, release: 'Night.Market.S01E05.1080p.WEB-DL.H.264-GRP', error: 'Episode has a TBA title and recently aired', verdict: { note: 'enginePending' } }),
    // A private site's pack no job follows (the round found nothing to take): it seeds out its duty, then the guard removes it.
    pack(76, null, { release: `Old.Coast.Radio.S01-S04.1080p.WEB-DL.H.264-${SITE_TAG}`, phase: 'orphan', privateSite: true, progress: 0.58, speed: 2.4 * MB, verdict: { note: 'packOrphanSeeding' } }),
    // One the cleaner imports itself, not tried yet since Core started.
    movie(94, salt, { ...blocked, release: 'Salt.Road.2024.1080p.WEB-DL.H.264-GRP', error: 'Found matching movie via grab history, but release was matched to movie by ID. Manual Import required.', verdict: { note: 'movieImport', ...later } }),
    // One whose import the cleaner sent a moment ago and the engine accepted: no ending, paused or not (verdict.ts Q4b).
    movie(96, lanterns, { ...blocked, release: 'Paper.Lanterns.2022.1080p.WEB-DL.H.264-GRP', error: 'Found matching movie via grab history, but release was matched to movie by ID. Manual Import required.', verdict: { note: 'movieImportSent' } }),
  ];
  return { downloadSpeed: 0.4 * MB, uploadSpeed: 1.1 * MB, items: [...needs, ...notes], engines: 'ok', sources: { movies: true, tv: true, torrents: true } };
}

/**
 * "Needs your decision" with a real decision (core/src/engines/manualimport.ts): three episodes of a whole-season pack
 * the shows engine would not import ("matched to series by ID"), each its own card with "Add to the library". `adding`:
 * the import was asked a moment ago (Core's `adding`); `notAdded`: it was asked, and the engine did not carry it out.
 */
export function unclearPackQueue({ adding = false, notAdded = false } = {}) {
  const [, , harbor] = SHOWS;
  const h = 'c3'.repeat(20);
  const msg = 'Found matching series via grab history, but release was matched to series by ID. Automatic import is not possible.';
  const items = [1, 2, 3].map((n) =>
    download({
      id: `tv-${700 + n}`, queueId: 700 + n, kind: 'tv', libraryId: harbor.id, episodeId: 4400 + n, hash: h, title: harbor.title, subtitle: `S01E0${n} · Part ${n}`, poster: poster(harbor.title),
      release: 'Harbor.Lights.S01.2160p.WEB-DL.DDP5.1.H.265-GRP', quality: 'WEBDL-2160p', size: 67 * GB, progress: 1, seeds: 14, status: 'importBlocked', error: msg, verdict: { need: 'unclear' }, ...(adding ? { adding: true } : { adding: false }), ...(notAdded ? { notAdded: true } : {}),
    }),
  );
  return { downloadSpeed: 0, uploadSpeed: 2.1e6, items, engines: 'ok', sources: { movies: true, tv: true, torrents: true } };
}

/**
 * A finished season pack the shows engine keeps blocked (Nov 28): as Core sends it, one card per episode record with
 * the same verdict. `verdict`: a joined pack's `cleanerReleases`, or a misnumbered pack's `packNumbering`.
 */
export function blockedPackQueue(verdict) {
  const [, , harbor] = SHOWS;
  const h = 'd4'.repeat(20);
  const msg = 'Episode file already imported (×6) · Episode file on disk contains more episodes than this file contains (×2)';
  const items = [8, 9, 10].map((n) =>
    download({
      id: `tv-${800 + n}`, queueId: 800 + n, kind: 'tv', libraryId: harbor.id, episodeId: 4500 + n, hash: h, title: harbor.title, subtitle: `S02E${String(n).padStart(2, '0')} · Part ${n}`, poster: poster(harbor.title),
      release: 'Harbor.Lights.S02.1080p.WEB-DL.DDP2.0.x264-GRP', quality: 'WEBDL-1080p', size: 4.5 * GB, progress: 1, seeds: 0, status: 'importBlocked', error: msg, privateSite: true, verdict, adding: false,
    }),
  );
  return { downloadSpeed: 0, uploadSpeed: 0, items, engines: 'ok', sources: { movies: true, tv: true, torrents: true } };
}

/**
 * A whole-show pack kept after an import that left episodes out (Dec 3): Core lists it from qBittorrent's row, at 100%,
 * its job `keptUnchecked`, with `verdict` as given (`left`/`episodes`, `packBringing`, …).
 */
export function keptPackQueue(verdict, phase = 'keptUnchecked') {
  const [, , harbor] = SHOWS;
  const h = 'e5'.repeat(20);
  const item = download({
    id: `pack-${h}`, queueId: -1, kind: 'tv', libraryId: harbor.id, hash: h, title: harbor.title, seriesPack: 'missing', poster: poster(harbor.title),
    release: 'Harbor Lights (2019-2022 Complete Series) DVDRIP', size: 91.5 * GB, progress: 1, seeds: 0, phase, verdict,
  });
  return { downloadSpeed: 0, uploadSpeed: 0, items: [item], engines: 'ok', sources: { movies: true, tv: true, torrents: true } };
}

/** "Put each file in its own episode" for that pack, as GET /api/import/place answers (core/src/engines/placebytitle.ts). */
export function placeProposalFixture(o = {}) {
  const [, , harbor] = SHOWS;
  const dir = '/data/.downloads/Harbor.Lights.S02.1080p.WEB-DL.DDP2.0.x264-GRP';
  const ep = (n, title) => ({ id: 4500 + n, season: 2, number: n, title });
  const f = (name, state, to = [], replaces = [], engineSays = null) => ({ path: `${dir}/${name}`, name, size: 1.8e8, to, named: null, state, replaces, engineSays });
  const already = 'Episode file already imported at 11/26/2026 22:43:10';
  const joined = 'Episode file on disk contains more episodes than this file contains';
  const files = [
    f('Harbor.Lights.S02E08.Low.Tide.1080p.WEB-DL.mkv', 'inPlace', [ep(8, 'Low Tide')], [], already),
    f('Harbor.Lights.S02E09.Salt.and.Iron.Parts.1.and.2.1080p.WEB-DL.mkv', 'inPlace', [ep(9, 'Salt and Iron (1)'), ep(10, 'Salt and Iron (2)')], [], joined),
    f('Harbor.Lights.S02E10.Broken.Glass.1080p.WEB-DL.mkv', 'send', [ep(11, 'Broken Glass')], [{ episode: ep(11, 'Broken Glass'), holds: [{ season: 2, number: 12, title: 'Bloodline' }] }], joined),
    f('Harbor.Lights.S02E11.Bloodline.1080p.WEB-DL.mkv', 'send', [ep(12, 'Bloodline')], [{ episode: ep(12, 'Bloodline'), holds: [{ season: 2, number: 13, title: 'Night Ferry' }] }], already),
    f('Harbor.Lights.S02E12.Behind.the.Scenes.1080p.WEB-DL.mkv', 'unsure', [], [], already),
  ];
  // `plexHeld`: Plex already shows each file to be sent as the episode its title names, so the season is held back whole.
  if (o.plexHeld) for (const x of files) if (x.state === 'send') Object.assign(x, { state: 'kept', replaces: [], plexRight: true });
  return { ok: true, proposal: { kind: 'tv', hash: 'd4'.repeat(20), title: harbor.title, files, plexHeld: o.plexHeld ? [2] : [], ...(o.plexUnknown ? { plexUnknown: true } : {}) } };
}

/**
 * The same sheet for a pack whose names carry no title (Dec 9, core/src/engines/placebytitle.ts `packCount`): 15 files
 * for a season of 16 whose first two episodes are one story. The first file (both parts) and the last are already the
 * library's files; each other file goes one number up, replacing the file there, which holds the next episode.
 * `unsure`: the count is not certain, so no file is sent and each says why.
 */
export function placeCountFixture(o = {}) {
  const [, , harbor] = SHOWS;
  const dir = '/data/.downloads/Harbor.Lights.S01.iNTERNAL.480p.WEB.x264-GRP';
  const T = ['Homecoming (1)', 'Homecoming (2)', 'Low Tide', 'Paper Boats', 'The Ferry', 'North Wind', 'Glass Hour', 'Old Maps', 'Second Shift', 'The Orchard', 'Night Bus', 'Cold Harbor', 'Open Water', 'The Long Way', 'Signal Fire', 'Last Light'];
  const ep = (n) => ({ id: 4100 + n, season: 1, number: n, title: T[n - 1] });
  const held = (n) => ({ season: 1, number: n, title: T[n - 1] });
  const already = 'Episode file already imported at 12/07/2026 08:25:14';
  const joined = 'Episode file on disk contains more episodes than this file contains';
  const files = Array.from({ length: 15 }, (_, i) => {
    const n = i + 1;
    const name = `Harbor.Lights.S01E${String(n).padStart(2, '0')}.iNTERNAL.480p.WEB.x264-GRP.mkv`;
    const line = { path: `${dir}/${name}`, name, size: n === 1 ? 1.4e9 : 7e8 + n, named: `S01E${String(n).padStart(2, '0')}`, replaces: [], engineSays: n <= 2 ? joined : already };
    if (o.unsure) return { ...line, to: [], state: 'unsure', noTitle: true };
    if (n === 1) return { ...line, to: [ep(1), ep(2)], state: 'inPlace', byCount: true };
    if (n === 15) return { ...line, to: [ep(16)], state: 'inPlace', byCount: true };
    return { ...line, to: [ep(n + 1)], state: 'send', byCount: true, replaces: [{ episode: ep(n + 1), holds: [held(n + 2)] }] };
  });
  return { ok: true, proposal: { kind: 'tv', hash: 'd4'.repeat(20), title: harbor.title, files, plexHeld: [] } };
}

/**
 * "Put each file in its own episode" from the show's page, with the library's own files (GET /api/show/42/place?season=3,
 * core/src/engines/placeseason.ts): a chain of three moved by their titles (E02's file to E03, E03's to E04, E04's to
 * E05), one already right, one whose names carry no title, one held back because the file in its target stays.
 */
export function seasonPlaceFixture(o = {}) {
  const s = SHOWS.find((x) => x.id === 42) ?? SHOWS[0];
  const dir = `/data/TV/${s.title} {tvdb-42}/Season 03`;
  const ep = (n, title) => ({ id: 4200 + n, season: 3, number: n, title });
  const T = { 1: 'First Light (1)', 2: 'First Light (2)', 3: 'Second Dawn', 4: 'Iron Gate', 5: 'Cold Harbor', 6: 'The Long Night', 7: 'Night Tide', 8: 'Grey Water' };
  const lib = (n) => `${s.title} - S03E0${n} - ${T[n]} [WEBDL-1080p].mkv`;
  const told = (n, t) => `${s.title.replaceAll(' ', '.')}.S03E0${n}.${t.replaceAll(' ', '.')}.NF.WEB-DL.DDP2.0.x264-GRP`;
  const f = (at, state, toN, extra = {}) => ({ path: `${dir}/${lib(at)}`, name: lib(at), size: 1.8e8 + at, at: [ep(at, T[at])], to: toN ? [ep(toN, T[toN])] : [], named: `S03E0${at}`, state, replaces: [], engineSays: null, told: toN ? told(at, T[toN]) : null, leaves: [], ...extra });
  const holds = (n) => [{ season: 3, number: n, title: T[n] }];
  const files = [
    f(1, 'unsure', null, { why: 'its names carry no single episode title' }),
    f(2, 'send', 3, { replaces: [{ episode: ep(3, T[3]), holds: holds(4) }], leaves: [ep(2, T[2])] }),
    f(3, 'send', 4, { replaces: [{ episode: ep(4, T[4]), holds: holds(5) }] }),
    f(4, 'send', 5, { replaces: [{ episode: ep(5, T[5]), holds: [] }] }),
    f(7, 'kept', 8, { stays: true }),
  ];
  if (o.plexHeld) for (const x of files) if (x.state === 'send') Object.assign(x, { state: 'kept', replaces: [], leaves: [], plexRight: true });
  return { ok: true, source: 'library', proposal: { kind: 'tv', source: 'library', hash: '', seriesId: 42, season: 3, title: s.title, files, plexHeld: o.plexHeld ? [3] : [] } };
}

/**
 * The same season shaped like the owner's (Nov 28): the pack's joined first story sits in E01; E02's and E03's files hold
 * the next titles; E04 holds another release (HDTV-1080p) whose only name is the library's, which says E04 itself, so
 * E03's file is held back ("the same episode already") and the chain before it too; E05..E07 move, E07's told only by
 * its size. `ticked`: the owner ticked "Set this file aside" on E04's file: the whole chain moves.
 */
export function seasonAsideFixture(ticked = false) {
  const s = SHOWS.find((x) => x.id === 42) ?? SHOWS[0];
  const dir = `/data/TV/${s.title} {tvdb-42}/Season 03`;
  const ep = (n, title) => ({ id: 4200 + n, season: 3, number: n, title });
  const T = { 1: 'First Light (1)', 2: 'First Light (2)', 3: 'Second Dawn', 4: 'Iron Gate', 5: 'Cold Harbor', 6: 'The Long Night', 7: 'Night Tide', 8: 'Grey Water' };
  const lib = (n, q = 'WEBDL-480p') => `${s.title} - S03E0${n} - ${T[n]} [${q}].mkv`;
  const pack = (n, t) => `${s.title.replaceAll(' ', '.')}.S03E0${n}.${t.replaceAll(' ', '.')}.480p.WEB-DL.x264-GRP`;
  const holds = (n) => [{ season: 3, number: n, title: T[n] }];
  const f = (at, state, to, extra = {}) => ({ path: `${dir}/${lib(at)}`, name: lib(at), size: 4.1e8 + at, at: [ep(at, T[at])], to: to.map((n) => ep(n, T[n])), named: `S03E0${at}`, state, replaces: [], engineSays: null, told: null, leaves: [], quality: 'WEBDL-480p', ...extra });
  const hdtv = lib(4, 'HDTV-1080p');
  const files = [
    ticked ? f(1, 'send', [1, 2], { told: pack(1, 'First Light Parts 1 and 2'), replaces: [{ episode: ep(2, T[2]), holds: holds(3) }] }) : f(1, 'inPlace', [1], { told: pack(1, 'First Light Parts 1 and 2') }),
    ticked ? f(2, 'send', [3], { told: pack(2, T[3]), replaces: [{ episode: ep(3, T[3]), holds: holds(4) }] }) : f(2, 'kept', [3], { told: pack(2, T[3]), stays: true }),
    ticked ? f(3, 'send', [4], { told: pack(3, T[4]), replaces: [{ episode: ep(4, T[4]), holds: null, aside: true }] }) : f(3, 'kept', [4], { told: pack(3, T[4]), stays: true, same: { quality: 'HDTV-1080p' } }),
    { ...f(4, 'unsure', []), path: `${dir}/${hdtv}`, name: hdtv, quality: 'HDTV-1080p', asideOffer: true, asideSame: { quality: 'HDTV-1080p', incoming: 'WEBDL-480p' }, ...(ticked ? { aside: true } : {}), why: 'its names carry no single episode title' },
    f(5, 'send', [6], { told: pack(5, T[6]), replaces: [{ episode: ep(6, T[6]), holds: holds(7) }], leaves: [ep(5, T[5])] }),
    f(6, 'send', [7], { told: pack(6, T[7]), replaces: [{ episode: ep(7, T[7]), holds: holds(8) }] }),
    f(7, 'send', [8], { told: `${pack(7, T[8])}.mkv`, bySize: true, replaces: [{ episode: ep(8, T[8]), holds: [] }] }),
  ];
  return { ok: true, source: 'library', proposal: { kind: 'tv', source: 'library', hash: '', seriesId: 42, season: 3, title: s.title, files, plexHeld: [] } };
}

/**
 * The owner's season of Nov 29: a season pack whose file names carry no titles ("Show.S03E02.iNTERNAL.MULTi.480p.WEB…"),
 * counting the two-part first story as one file. Each library file is told by its size AND the pack's count (`byCount`):
 * E01's file (the joined story) goes to E01+E02, every later one up by one, the last into the empty E08.
 */
export function seasonCountFixture() {
  const s = SHOWS.find((x) => x.id === 42) ?? SHOWS[0];
  const dir = `/data/TV/${s.title} {tvdb-42}/Season 03`;
  const ep = (n, title) => ({ id: 4200 + n, season: 3, number: n, title });
  const T = { 1: 'First Light (1)', 2: 'First Light (2)', 3: 'Second Dawn', 4: 'Iron Gate', 5: 'Cold Harbor', 6: 'The Long Night', 7: 'Night Tide', 8: 'Grey Water' };
  const lib = (n) => `${s.title} - S03E0${n} - ${T[n].replace(/[()]/g, '')} [WEBDL-480p].mkv`;
  const pack = (n) => `${s.title.replaceAll(' ', '.')}.S03E0${n}.iNTERNAL.MULTi.480p.WEB.x264-GRP.mkv`;
  const holds = (n) => (n === 2 ? [{ season: 3, number: 2, title: T[2] }] : [{ season: 3, number: n, title: T[n] }]);
  const f = (at, to) => ({ path: `${dir}/${lib(at)}`, name: lib(at), size: 4.1e8 + at, at: [ep(at, T[at])], to: to.map((n) => ep(n, T[n])), named: `S03E0${at}`, state: 'send', engineSays: null, told: pack(at), bySize: true, byCount: true, leaves: [], quality: 'WEBDL-480p', replaces: to.filter((n) => n !== at).map((n) => ({ episode: ep(n, T[n]), holds: n === 8 ? [] : holds(n + 1) })) });
  const files = [f(1, [1, 2]), ...[2, 3, 4, 5, 6, 7].map((n) => f(n, [n + 1]))];
  return { ok: true, source: 'library', proposal: { kind: 'tv', source: 'library', hash: '', seriesId: 42, season: 3, title: s.title, files, plexHeld: [] } };
}

/** The engine's match per file for that pack, as GET /api/import/proposal answers (one file unclear, the sample left out). */
export function unclearPackProposal() {
  const [, , harbor] = SHOWS;
  const dir = '/data/.downloads/tv/Harbor.Lights.S01.2160p.WEB-DL.DDP5.1.H.265-GRP';
  const ep = (n) => ({ id: 4400 + n, season: 1, number: n, title: `Part ${n}` });
  const files = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ path: `${dir}/Harbor.Lights.S01E0${n}.2160p.WEB-DL.DDP5.1.H.265-GRP.mkv`, name: `Harbor.Lights.S01E0${n}.2160p.WEB-DL.DDP5.1.H.265-GRP.mkv`, size: 8.4 * GB, episodes: [ep(n)], refused: null }));
  files.push({ path: `${dir}/Harbor.Lights.Finale.2160p.WEB-DL.DDP5.1.H.265-GRP.mkv`, name: 'Harbor.Lights.Finale.2160p.WEB-DL.DDP5.1.H.265-GRP.mkv', size: 8.6 * GB, episodes: [], refused: null });
  return { ok: true, proposal: { kind: 'tv', hash: 'c3'.repeat(20), title: harbor.title, files, choices: [1, 2, 3, 4, 5, 6, 7, 8].map(ep) } };
}
