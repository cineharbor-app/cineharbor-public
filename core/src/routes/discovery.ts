import type { FastifyInstance } from 'fastify';
import type { Discovery } from '../discovery/discovery.ts';
import type { SecretsStore } from '../secrets.ts';
import type { Rules, SettingsStore } from '../settings.ts';
import { TmdbClient, TMDB_IMAGE } from '../discovery/tmdb.ts';
import { titleFacts, namesOf } from '../discovery/facts.ts';
import { LANGUAGE_CODE } from '../discovery/rules.ts';
import type { Candidate } from '../discovery/candidates.ts';
import type { TvMonitor } from '../engines/library.ts';
import type { ManualPriority } from '../engines/priority.ts';

/** The same rules, whatever the order of their fields. */
function sameRules(a: Rules, b: Rules): boolean {
  const flat = (v: unknown): string =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? `{${Object.keys(v).sort().map((k) => `${k}:${flat((v as Record<string, unknown>)[k])}`).join(',')}}`
      : JSON.stringify(v);
  return flat(a) === flat(b);
}

const KINDS = ['movies', 'tv'] as const;

/**
 * The excluded languages of each kind as they will be stored: lower-cased, each once. Missing means "as
 * stored": a page from before the rule knows nothing of it, and its save must neither wipe the list nor be
 * refused as changed elsewhere because of it. Null when a list is not at most 60 language codes.
 */
function withLanguages(r: Rules, stored: Rules): Rules | null {
  const out = { ...r } as Rules;
  for (const kind of KINDS) {
    const part = r[kind] as Rules[typeof kind] | undefined;
    if (!part || typeof part !== 'object') continue;
    const list: unknown = part.excludedLanguages;
    if (list === undefined) {
      out[kind] = { ...part, excludedLanguages: stored[kind].excludedLanguages } as never;
      continue;
    }
    if (!Array.isArray(list) || list.length > 60) return null;
    const codes = list.map((c) => (typeof c === 'string' ? c.toLowerCase() : ''));
    if (!codes.every((c) => LANGUAGE_CODE.test(c))) return null;
    out[kind] = { ...part, excludedLanguages: [...new Set(codes)] } as never;
  }
  return out;
}

/** Candidate as sent to the UI (image URLs resolved). */
const view = (c: Candidate) => ({
  ...c,
  poster: c.posterPath ? `${TMDB_IMAGE}/w342${c.posterPath}` : null,
  backdrop: c.backdropPath ? `${TMDB_IMAGE}/w1280${c.backdropPath}` : null,
  imdbUrl: c.imdbId ? `https://www.imdb.com/title/${c.imdbId}/` : null,
});

export async function discoveryRoutes(app: FastifyInstance, opts: { discovery: Discovery; secrets: SecretsStore; settings: SettingsStore; priority: ManualPriority }) {
  const { discovery, secrets, settings, priority } = opts;

  app.get('/api/tmdb/key', async () => ({ hasKey: !!secrets.get().tmdbApiKey }));

  app.post<{ Body: { key: string } }>('/api/tmdb/key', async (req, reply) => {
    const key = req.body?.key?.trim();
    if (!key) return reply.code(400).send({ error: 'key_required' });
    try {
      await new TmdbClient(key).configuration();
    } catch {
      return reply.code(400).send({ error: 'tmdb_key_invalid' });
    }
    secrets.set({ tmdbApiKey: key });
    return { ok: true };
  });

  app.get('/api/discovery/status', async () => ({ ...discovery.status(), counts: discovery.candidates.counts() }));

  app.post<{ Body: { lookbackDays?: number } }>('/api/discovery/run', async (req, reply) => {
    if (!discovery.tmdb()) return reply.code(400).send({ error: 'tmdb_key_missing' });
    const days = req.body?.lookbackDays;
    discovery.run({ lookbackDays: days && days > 0 && days <= 730 ? days : undefined });
    return { ok: true };
  });

  app.put<{ Body: Rules & { expected?: Rules } }>('/api/rules', async (req, reply) => {
    // `expected`: the rules the page's draft started from. When they were changed elsewhere since (another
    // device switched discovery off), saving the old draft would switch it on again and add every title
    // skipped meanwhile: refused, and the page shows the current rules to check.
    const { expected: sent, ...body } = req.body ?? ({} as Rules);
    const now = settings.get().rules;
    // Both kinds must be there, each an object: a body with one missing used to be stored, and the settings then
    // read that kind's rules as the defaults (every list emptied, the languages too).
    const part = (x: unknown) => !!x && typeof x === 'object' && !Array.isArray(x);
    if (!KINDS.every((kind) => part((body as Record<string, unknown>)[kind]))) return reply.code(400).send({ error: 'bad_request' });
    const rules = withLanguages(body as Rules, now);
    // Rules to compare with are checked only when some were sent: a body with none (left out, or null) is a
    // plain save, as it always was.
    const compares = !!sent && typeof sent === 'object';
    const expected = compares ? withLanguages(sent, now) : sent;
    if (!rules || (compares && !expected)) return reply.code(400).send({ error: 'bad_request' });
    if (expected && !sameRules(expected, now)) return reply.code(409).send({ error: 'rules_changed', rules: now });
    const updated = settings.update({ rules });
    discovery.reevaluate();
    void discovery.addApproved().catch(() => {});
    return updated.rules;
  });

  /**
   * Preview of a movie/show that is not in the library (from "Not downloaded" or a search result):
   * TMDB details, cast and trailer, why it was skipped, and whether it is in the library after all.
   */
  app.get<{ Params: { kind: 'movie' | 'tv'; tmdbId: string } }>('/api/preview/:kind/:tmdbId', async (req, reply) => {
    const { kind } = req.params;
    const tmdbId = Number(req.params.tmdbId);
    const tmdb = discovery.tmdb();
    if (!tmdb) return reply.code(400).send({ error: 'no_tmdb_key' });
    const d = (await tmdb.details(kind, tmdbId).catch(() => null)) as null | Record<string, any>;
    if (!d) return reply.code(404).send({ error: 'not_found' });
    const { hebrew } = await import('../discovery/tmdb.ts');
    const he = hebrew(d.translations);
    const img = (p?: string | null, size = 'w342') => (p ? `${TMDB_IMAGE}/${size}${p}` : null);
    const trailer = (d.videos?.results ?? []).find((v: any) => v.site === 'YouTube' && /Trailer/i.test(v.type)) ?? (d.videos?.results ?? []).find((v: any) => v.site === 'YouTube');
    const cand = discovery.candidates.skipped(kind).find((c) => c.tmdbId === tmdbId) ?? null;
    return {
      kind,
      tmdbId,
      tvdbId: d.external_ids?.tvdb_id ?? null,
      imdbId: d.external_ids?.imdb_id ?? d.imdb_id ?? null,
      title: d.title ?? d.name,
      titleHe: he.title,
      overview: d.overview || null,
      overviewHe: he.overview,
      tagline: d.tagline || null,
      year: Number(String(d.release_date ?? d.first_air_date ?? '').slice(0, 4)) || null,
      releaseDate: d.release_date ?? d.first_air_date ?? null,
      runtime: d.runtime ?? d.episode_run_time?.[0] ?? null,
      seasons: d.number_of_seasons ?? null,
      episodes: d.number_of_episodes ?? null,
      status: d.status ?? null,
      genres: (d.genres ?? []).map((g: any) => g.name),
      networks: namesOf(d.networks ?? d.production_companies),
      // Where it was made, its language, who made it, from the same answer (nothing when TMDB did not answer).
      facts: titleFacts(kind, d),
      poster: img(d.poster_path),
      backdrop: img(d.backdrop_path, 'w1280'),
      cast: (d.credits?.cast ?? []).slice(0, 12).map((c: any) => ({ name: c.name, character: c.character || null, photo: img(c.profile_path, 'w185') })),
      trailer: trailer ? `https://www.youtube.com/watch?v=${trailer.key}` : null,
      candidate: cand ? view(cand) : null,
    };
  });

  app.get<{ Querystring: { kind?: 'movie' | 'tv' } }>('/api/skipped', async (req) => discovery.candidates.skipped(req.query.kind).map(view));

  app.post<{ Params: { id: string }; Body: { monitor?: TvMonitor } }>('/api/skipped/:id/download', async (req, reply) => {
    const c = discovery.candidates.get(Number(req.params.id));
    if (!c) return reply.code(404).send({ error: 'not_found' });
    const added = await discovery.add(c, 'manual', req.body?.monitor ?? 'all');
    priority.request(c.kind === 'movie' ? 'movie' : 'series', [added?.id]);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/skipped/:id/dismiss', async (req, reply) => {
    const c = discovery.candidates.get(Number(req.params.id));
    if (!c) return reply.code(404).send({ error: 'not_found' });
    discovery.candidates.setStatus(c.id, 'dismissed');
    return { ok: true };
  });
}
