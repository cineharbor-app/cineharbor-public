import type { Db } from '../db.ts';
import type { SettingsStore } from '../settings.ts';
import type { SecretsStore } from '../secrets.ts';
import type { StackManager } from '../stack/manager.ts';
import { addMovie, addShow } from '../engines/library.ts';
import { CandidateStore, StateStore, type Candidate, type CandidateInput } from './candidates.ts';
import { evaluateMovie, evaluateShow } from './rules.ts';
import { hebrew, homeReleaseDate, TmdbClient, type TmdbMovie, type TmdbShow } from './tmdb.ts';
import { importImdbRatings, imdbRating } from './imdb.ts';
import { lowSpace } from '../system/space.ts';

const DAY = 86_400_000;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export interface DiscoveryStatus {
  running: boolean;
  lastRun: string | null;
  lastError: string | null;
  lastResult: { movies: number; shows: number; added: number } | null;
  ratingsUpdated: string | null;
}

/** Runs `fn` over items with limited concurrency (TMDB allows ~40 req/s). */
async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    }),
  );
  return out;
}

/**
 * Finds new movies and shows on TMDB, rates them with IMDb data, applies the user's rules,
 * and adds approved ones to Radarr/Sonarr. Everything else lands in "Not downloaded" with reasons.
 */
export class Discovery {
  readonly candidates: CandidateStore;
  private state: StateStore;
  private running: Promise<void> | null = null;
  private log: (msg: string) => void;

  constructor(
    private db: Db,
    private settings: SettingsStore,
    private secrets: SecretsStore,
    private stack: StackManager,
    log: (msg: string) => void = () => {},
  ) {
    this.candidates = new CandidateStore(db);
    this.state = new StateStore(db);
    this.log = log;
  }

  tmdb(): TmdbClient | null {
    const key = this.secrets.get().tmdbApiKey;
    return key ? new TmdbClient(key) : null;
  }

  status(): DiscoveryStatus {
    return {
      running: !!this.running,
      lastRun: this.state.get('discovery.lastRun'),
      lastError: this.state.get('discovery.lastError'),
      lastResult: this.state.get('discovery.lastResult'),
      ratingsUpdated: this.state.get('imdb.updated'),
    };
  }

  /** Starts a run in the background (no-op if one is running). */
  run(opts: { lookbackDays?: number } = {}): void {
    if (this.running) return;
    this.running = this.doRun(opts)
      .then((r) => {
        this.state.set('discovery.lastResult', r);
        this.state.set('discovery.lastError', null);
      })
      .catch((err) => {
        this.state.set('discovery.lastError', err instanceof Error ? err.message : String(err));
        this.log(`Discovery failed: ${err}`);
      })
      .finally(() => {
        this.state.set('discovery.lastRun', new Date().toISOString());
        this.running = null;
      });
  }

  async runAndWait(opts: { lookbackDays?: number } = {}) {
    this.run(opts);
    await this.running;
  }

  /** IMDb ratings are refreshed at most once a day. */
  async refreshRatings(force = false): Promise<void> {
    const updated = this.state.get<string>('imdb.updated');
    if (!force && updated && Date.now() - Date.parse(updated) < DAY) return;
    this.log('Updating IMDb ratings…');
    const n = await importImdbRatings(this.db);
    this.state.set('imdb.updated', new Date().toISOString());
    this.log(`IMDb ratings updated (${n} titles)`);
  }

  private async doRun({ lookbackDays }: { lookbackDays?: number }) {
    const tmdb = this.tmdb();
    if (!tmdb) throw new Error('tmdb_key_missing');
    // One failed part (fresh ratings, a TMDB list, one title's details) must not stop the rest: titles
    // approved earlier are still added, with the ratings already stored if need be. What failed is
    // reported when the run is over, and tried again at the next run.
    const problems: string[] = [];
    const attempt = async <T>(fallback: T, fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        problems.push(msg);
        this.log(`Discovery: ${msg}`);
        return fallback;
      }
    };
    let missed = 0;
    const each = <T>(fn: () => Promise<T>): Promise<T | null> =>
      fn().catch(() => {
        missed++;
        return null;
      });
    await attempt(undefined, () => this.refreshRatings());
    const { rules } = this.settings.get();
    const today = isoDay(new Date());

    // Movies released digitally/physically within the window.
    const movieDays = lookbackDays ?? rules.movies.lookbackDays;
    const movieList = await attempt([], () => tmdb.discover<{ id: number }>(
      'movie',
      {
        with_release_type: '4|5',
        'release_date.gte': isoDay(new Date(Date.now() - movieDays * DAY)),
        'release_date.lte': today,
        'vote_count.gte': 10,
        sort_by: 'popularity.desc',
      },
      movieDays > 120 ? 25 : 10,
    ));
    const movies = (await mapLimit(movieList, 6, ({ id }) => each(async () => this.ingestMovie(await tmdb.movie(id), today)))).filter(Boolean);
    this.log(`Discovery: ${movies.length} movies checked`);

    // Shows that premiered within the window.
    const tvDays = lookbackDays ?? rules.tv.lookbackDays;
    const showList = await attempt([], () => tmdb.discover<{ id: number }>(
      'tv',
      {
        'first_air_date.gte': isoDay(new Date(Date.now() - tvDays * DAY)),
        'first_air_date.lte': today,
        'vote_count.gte': 5,
        sort_by: 'popularity.desc',
      },
      tvDays > 120 ? 15 : 6,
    ));
    const shows = (await mapLimit(showList, 6, ({ id }) => each(async () => this.ingestShow(await tmdb.show(id))))).filter(Boolean);
    this.log(`Discovery: ${shows.length} shows checked`);
    if (missed) this.log(`Discovery: ${missed} titles could not be read from TMDB (tried again next run)`);
    // One title that failed is simply tried again; most of them failing (TMDB refusing or the network
    // gone after the list came) must not look like a run that went fine with nothing new.
    if (missed > movies.length + shows.length) problems.push(`${missed} titles could not be read from TMDB`);

    const added = await this.addApproved();
    const result = { movies: movies.length, shows: shows.length, added };
    if (problems.length) {
      // The adds did happen: keep their count on the screen next to what went wrong.
      this.state.set('discovery.lastResult', result);
      throw new Error(problems.join(' · '));
    }
    return result;
  }

  ingestMovie(m: TmdbMovie, today: string): Candidate {
    const imdbId = m.external_ids?.imdb_id ?? null;
    const rating = imdbRating(this.db, imdbId);
    const release = homeReleaseDate(m);
    const he = hebrew(m.translations);
    const genres = m.genres.map((g) => ({ id: g.id, name: g.name }));
    const evaluated = evaluateMovie(
      { genres, imdbRating: rating?.rating ?? null, imdbVotes: rating?.votes ?? null, homeReleaseDate: release, originalLanguage: m.original_language },
      this.settings.get().rules.movies,
      today,
    );
    const input: CandidateInput = {
      kind: 'movie',
      tmdbId: m.id,
      imdbId,
      tvdbId: null,
      title: m.title,
      titleHe: he.title,
      year: m.release_date ? Number(m.release_date.slice(0, 4)) : null,
      overview: m.overview || null,
      overviewHe: he.overview,
      posterPath: m.poster_path,
      backdropPath: m.backdrop_path,
      genres,
      networks: [],
      originalLanguage: m.original_language,
      releaseDate: release ?? m.release_date ?? null,
      popularity: m.popularity,
      imdbRating: rating?.rating ?? null,
      imdbVotes: rating?.votes ?? null,
      ...evaluated,
    };
    return this.candidates.upsert(input);
  }

  ingestShow(s: TmdbShow): Candidate {
    const imdbId = s.external_ids?.imdb_id ?? null;
    const rating = imdbRating(this.db, imdbId);
    const he = hebrew(s.translations);
    const genres = s.genres.map((g) => ({ id: g.id, name: g.name }));
    const networks = s.networks.map((n) => ({ id: n.id, name: n.name }));
    const evaluated = evaluateShow({ genres, networks, imdbRating: rating?.rating ?? null, imdbVotes: rating?.votes ?? null, originalLanguage: s.original_language }, this.settings.get().rules.tv);
    return this.candidates.upsert({
      kind: 'tv',
      tmdbId: s.id,
      imdbId,
      tvdbId: s.external_ids?.tvdb_id ?? null,
      title: s.name,
      titleHe: he.title,
      year: s.first_air_date ? Number(s.first_air_date.slice(0, 4)) : null,
      overview: s.overview || null,
      overviewHe: he.overview,
      posterPath: s.poster_path,
      backdropPath: s.backdrop_path,
      genres,
      networks,
      originalLanguage: s.original_language,
      releaseDate: s.first_air_date || null,
      popularity: s.popularity,
      imdbRating: rating?.rating ?? null,
      imdbVotes: rating?.votes ?? null,
      ...evaluated,
    });
  }

  /** Re-applies the current rules to stored candidates (after the user edits rules) — no TMDB calls. */
  reevaluate(): void {
    const { rules } = this.settings.get();
    const today = isoDay(new Date());
    // One transaction for all titles: thousands of separate writes would hold up Core for seconds inside
    // the save, and a failed write leaves no title judged by half a save. Nothing is awaited in between,
    // so no other part of Core can write while it is open.
    this.db.exec('BEGIN');
    try {
      for (const kind of ['movie', 'tv'] as const) {
        for (const c of [...this.candidates.skipped(kind, { all: true }), ...this.candidates.pendingDownloads().filter((x) => x.kind === kind)]) {
          const common = { genres: c.genres, imdbRating: c.imdbRating, imdbVotes: c.imdbVotes, originalLanguage: c.originalLanguage };
          const evaluated =
            kind === 'movie'
              ? evaluateMovie({ ...common, homeReleaseDate: c.reasons.some((r) => r.code === 'not_released_digitally') ? null : c.releaseDate }, rules.movies, today)
              : evaluateShow({ ...common, networks: c.networks }, rules.tv);
          const { id, status, addedBy, error, firstSeen, updatedAt, ...input } = c;
          void id, status, addedBy, error, firstSeen, updatedAt;
          this.candidates.upsert({ ...input, ...evaluated });
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Adds every approved candidate that is not in Radarr/Sonarr yet. Failures are retried next run. */
  async addApproved(): Promise<number> {
    if (lowSpace(this.settings)) {
      this.log('Discovery: little free space where new titles can go — automatic downloads paused');
      return 0;
    }
    let added = 0;
    for (const listed of this.candidates.pendingDownloads()) {
      // Each add can take many seconds: by its turn the owner may have tightened the rules or dismissed
      // the title. Read it again and go on only if it is still approved and not added yet.
      const c = this.candidates.get(listed.id);
      if (!c || c.decision !== 'download' || (c.status !== 'new' && c.status !== 'failed')) continue;
      try {
        await this.add(c, 'auto');
        added++;
      } catch (err) {
        this.candidates.setStatus(c.id, 'failed', null, err instanceof Error ? err.message : String(err));
      }
    }
    if (added) this.log(`Discovery: added ${added} new titles`);
    return added;
  }

  /** New shows download everything aired so far (usually a few episodes). */
  async add(c: Candidate, by: 'auto' | 'manual', monitor: 'future' | 'latestSeason' | 'all' = 'all'): Promise<{ id?: number }> {
    const engines = this.stack.engines();
    let added: { id?: number };
    if (c.kind === 'movie') added = await addMovie(engines, c.tmdbId, by === 'auto' ? 'list' : 'owner');
    else {
      if (!c.tvdbId) throw new Error('show_missing_tvdb_id');
      added = await addShow(engines, c.tvdbId, monitor, by === 'auto' ? 'list' : 'owner');
    }
    this.candidates.setStatus(c.id, 'added', by);
    return added;
  }
}
