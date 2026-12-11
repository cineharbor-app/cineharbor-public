import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { Decision, PlexMeta, StreamHandles } from '../tv/airplay/stream.ts';
import { decisionLines, relayToPlex } from '../tv/airplay/stream.ts';
import { ffmpegArgs, ffmpegOptions, plexSoundPath, soundOf, soundSession, type PhoneSound } from '../tv/phonesound.ts';

/**
 * Sound on the phone (tv/phonesound.ts): the page's toggle, and the Android app's own requests: where the TV is (once a
 * second), and the sound itself. The app reaches Core as its page does (the home address, or the outside one with the
 * sign-in the app keeps): no other key. Every address of a play's sound holds its record's 128 random bits, so it can
 * be neither guessed nor reused for another play. Every route answers at once, but the sound, which is a stream.
 */
/** The log names the route as written here: the address holds the record's handle. */
export const phoneSoundLogSerializers = { req: (req: { method?: string; routeOptions?: { url?: string } }) => `${req.method ?? ''} ${req.routeOptions?.url ?? '/api/phone-sound/(…)'}` };

const HANDLE = /^[0-9a-f]{32}$/;
/** Sound streams one record carries at once: a jump opens a new one, and the older one is ended. */
const MAX_STREAMS = 2;
/**
 * How long a new sound waits at most for Plex to stop the conversion of an earlier one (rule 7): Plex refused the new
 * conversion while an earlier one was still held (Nov 23), and the sweep stopped that one only up to 5 s after its end.
 */
export const STOP_WAIT_MS = 3000;
/**
 * A stop Plex neither confirms nor answers (a 5xx, or no answer within the wait) is asked again by the sweep this many
 * times in all, then given up and said (rule 7): Plex ends an idle conversion by itself within minutes anyway.
 */
export const STOP_TRIES = 5;
/** The answered status of a failed request (Plex's client throws HttpError for any status that is not 2xx). */
const answeredStatus = (err: unknown): number | null => {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === 'number' && s >= 100 && s < 600 ? s : null;
};

export async function phoneSoundRoutes(
  app: FastifyInstance,
  opts: {
    sound: () => PhoneSound | null;
    /** Plex's details of a title (null: Plex did not answer); given 10 s at most here. */
    meta: (ratingKey: string) => Promise<PlexMeta | null>;
    /** ffmpeg on this Mac, or null (then Plex's conversion). */
    ffmpeg: () => string | null;
    handles: StreamHandles;
    plex: () => { base: string; token: string; clientId: string } | null;
    stopConversion?: (session: string) => Promise<void>;
    /** Plex's decision on a start of its conversion (its question, as the session's client); null: no answer. */
    decide?: (path: string, client: string) => Promise<Decision | null>;
    /** Tests only: the wait for an earlier conversion to stop. */
    stopWaitMs?: number;
    /** Tests only: the sweep's pace (5 s). */
    sweepMs?: number;
    spawn?: (cmd: string, args: string[], o: ReturnType<typeof ffmpegOptions>) => ChildProcess;
    log?: (line: string) => void;
  },
) {
  const spawn = opts.spawn ?? ((cmd, args, o) => nodeSpawn(cmd, args, o));
  const streams = new Map<string, ChildProcess[]>();
  // The title's file and track by record: Plex is asked once per record, not at every jump of the phone.
  const ofs = new Map<string, ReturnType<typeof soundOf>>();
  const soundFor = async (id: string, ratingKey: string) => {
    const kept = ofs.get(id);
    if (kept) return kept;
    // Ten seconds at most (rule 7): Plex not answering is "no answer", and the phone asks again.
    let timer: NodeJS.Timeout | undefined;
    const meta = await Promise.race([opts.meta(ratingKey).catch(() => null), new Promise<null>((res) => (timer = setTimeout(() => res(null), 10_000)))]).finally(() => clearTimeout(timer));
    if (!meta) return null;
    const of = soundOf(meta as never);
    ofs.clear();
    ofs.set(id, of);
    return of;
  };
  // Plex's conversions handed to the phone and not yet known as stopped, by their session: each is stopped once its
  // record ends, and every one of them before a new one starts (a Plex refused the new one while an old one was held).
  const conversions = new Map<string, Promise<boolean> | null>();
  const saidStopFailed = new Set<string>();
  // The stops asked of each session so far: a stop that keeps failing ends after STOP_TRIES (rule 7).
  const tries = new Map<string, number>();
  const forget = (session: string) => {
    conversions.delete(session);
    saidStopFailed.delete(session);
    tries.delete(session);
  };
  const stopOne = (session: string): Promise<boolean> => {
    const running = conversions.get(session);
    if (running) return running;
    if (!opts.stopConversion) {
      forget(session);
      return Promise.resolve(true);
    }
    tries.set(session, (tries.get(session) ?? 0) + 1);
    // One stop at a time per session; it ends within the wait (rule 7) and a failed one is tried again later, a few times.
    let timer: NodeJS.Timeout | undefined;
    const p = Promise.race([opts.stopConversion(session).then(() => 'stopped' as const), new Promise<'late'>((res) => (timer = setTimeout(() => res('late'), opts.stopWaitMs ?? STOP_WAIT_MS)))])
      .catch((err: unknown) => {
        // Plex answered, with a status that is not 2xx. A 4xx is its last word: no such conversion any more (404, it
        // dropped it already), or a stop it will not take (401); asking again changes nothing. A 5xx is tried again.
        const status = answeredStatus(err);
        if (status !== null && status < 500) {
          opts.log?.(`Sound on the phone: Plex answered the stop of an earlier conversion with ${status}: taken as ended`);
          return 'stopped' as const;
        }
        return 'failed' as const;
      })
      .then((how) => {
        clearTimeout(timer);
        const ok = how === 'stopped';
        if (ok) {
          forget(session);
        } else if ((tries.get(session) ?? 0) >= STOP_TRIES) {
          forget(session);
          opts.log?.(`Sound on the phone: Plex did not confirm the end of an earlier conversion after ${STOP_TRIES} tries: gave up (Plex ends an idle one by itself)`);
        } else {
          if (conversions.get(session) === p) conversions.set(session, null);
          if (!saidStopFailed.has(session)) {
            saidStopFailed.add(session);
            opts.log?.('Sound on the phone: Plex did not confirm the end of an earlier conversion: tried again');
          }
        }
        return ok;
      });
    conversions.set(session, p);
    return p;
  };
  const endConversion = (id: string) => {
    opts.handles.close(`phone-${id}`);
    const session = soundSession(id);
    if (conversions.has(session)) stopOne(session).catch(() => false);
  };
  // Plex refused a start of the conversion: its decision asked once per record, in the background.
  const asked = new Set<string>();
  const refusedStart = async (id: string, path: string, status: number) => {
    // Its decision was asked at the first refusal; a later one only undoes a cure (the refusal is true again).
    if (asked.has(id)) return opts.sound()?.plexRefusedAgain(id);
    asked.add(id);
    const d = opts.decide ? await opts.decide(path, soundSession(id)).catch(() => null) : null;
    const said = opts.decide ? decisionLines(d).map((l) => l.replace(/; going on$/, '')).join('; ') : "Plex's decision not asked";
    opts.sound()?.plexRefused(id, `Plex refused to make the sound (it answered ${status}). ${said}`);
  };
  const live = (id: string) => {
    const s = opts.sound();
    const r = s?.record();
    return s && r && HANDLE.test(id) && r.id === id && r.phase !== 'stopping' ? { s, r } : null;
  };

  // The phone's own requests are plain: a stop is an empty POST, which Android labels as a form whatever is sent, and
  // Fastify answered it 415 (Nov 23: Core never heard the phone end the sound). Here only, an empty body is taken
  // whatever its type, and a JSON one as before.
  app.removeAllContentTypeParsers();
  const parse = (body: string, done: (err: Error | null, body?: unknown) => void, json: boolean) => {
    if (!body.trim()) return done(null, undefined);
    if (!json) return done(Object.assign(new Error('Unsupported Media Type'), { statusCode: 415 }));
    try {
      done(null, JSON.parse(body));
    } catch {
      done(Object.assign(new Error('Bad JSON'), { statusCode: 400 }));
    }
  };
  app.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 4096 }, (_req, body, done) => parse(String(body), done, true));
  app.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 4096 }, (_req, body, done) => parse(String(body), done, false));

  app.post<{ Body: { player?: unknown; ratingKey?: unknown } }>('/api/phone-sound/start', async (req, reply) => {
    const s = opts.sound();
    if (!s) return reply.code(503).send({ ok: false, error: 'not_running' });
    const r = s.start(req.body?.player, req.body?.ratingKey);
    return r.ok ? r : reply.code(r.error === 'bad_item' ? 400 : 409).send(r);
  });
  app.post<{ Params: { id: string }; Body: { why?: unknown } | undefined }>('/api/phone-sound/:id/stop', async (req, reply) => {
    const why = req.body && typeof req.body === 'object' ? req.body.why : undefined;
    const r = opts.sound()?.stop(req.params.id, why) ?? { ok: false, error: 'not_found' };
    for (const c of streams.get(req.params.id) ?? []) c.kill('SIGKILL');
    // Plex's conversion ends now, not at the sweep's next round (a new start may follow at once).
    if (r.ok) endConversion(req.params.id);
    return r.ok ? r : reply.code(404).send(r);
  });

  // The phone's look, once a second: where the TV is, when that was read, Core's own clock (the phone's may differ), and
  // how old the reading is. The phone says its gap (ms) and its jumps so far.
  app.get<{ Params: { id: string }; Querystring: { gap?: string; seeks?: string; player?: string } }>('/api/phone-sound/:id/position', async (req, reply) => {
    const s = opts.sound();
    const num = (v: string | undefined) => (typeof v === 'string' && /^-?\d{1,7}$/.test(v) ? Number(v) : null);
    const r = s && HANDLE.test(req.params.id) ? s.look(req.params.id, { gapMs: num(req.query.gap), seeks: num(req.query.seeks), player: req.query.player }) : null;
    if (!r) return reply.code(404).send({ error: 'not_found' });
    return reply.header('cache-control', 'no-store').send(r);
  });

  // Which sound the phone plays: ffmpeg's (the sound alone, from a place) when this Mac has ffmpeg and the file is
  // there, else Plex's conversion (HLS; the phone leaves its small picture out).
  app.get<{ Params: { id: string } }>('/api/phone-sound/:id/source', async (req, reply) => {
    const l = live(req.params.id);
    if (!l) return reply.code(404).send({ error: 'not_found' });
    const of = await soundFor(req.params.id, l.r.ratingKey);
    // Rule 3: still the same record after the wait.
    if (!live(req.params.id)) return reply.code(404).send({ error: 'not_found' });
    if (!of) return reply.code(502).send({ error: 'plex_no_answer' });
    if (opts.ffmpeg() && of.file && fs.existsSync(of.file)) return { kind: 'adts', url: `/api/phone-sound/${req.params.id}/sound.aac`, durationMs: of.durationSec ? Math.round(of.durationSec * 1000) : null };
    if (!opts.plex()) return reply.code(503).send({ error: 'no_way' });
    const session = soundSession(req.params.id);
    // Every earlier conversion of the phone stopped first, and waited for (3 s at most): Plex may refuse a new one
    // while an older one is held. This record's own, when it is asked again, starts afresh too.
    const earlier = [...conversions.keys()];
    if (earlier.length) {
      for (const key of opts.handles.boxes()) if (key.startsWith('phone-')) opts.handles.close(key);
      let timer: NodeJS.Timeout | undefined;
      const all = await Promise.race([Promise.all(earlier.map((x) => stopOne(x))).then((oks) => oks.every(Boolean)), new Promise<boolean>((res) => (timer = setTimeout(() => res(false), opts.stopWaitMs ?? STOP_WAIT_MS)))]).finally(() => clearTimeout(timer));
      opts.log?.(all ? 'Sound on the phone: the earlier conversion was stopped first' : 'Sound on the phone: the earlier conversion did not stop in time: going on');
      // Rule 3: still the same record after the wait.
      if (!live(req.params.id)) return reply.code(404).send({ error: 'not_found' });
    }
    conversions.set(session, conversions.get(session) ?? null);
    const handle = opts.handles.open(`phone-${req.params.id}`, { how: 'hls', path: plexSoundPath(l.r.ratingKey, session, of.streamId), durationSec: of.durationSec, why: 'sound on the phone', session, offsetSec: 0 }, 6 * 3600_000);
    opts.log?.('Sound on the phone: no ffmpeg on this Mac, so Plex converts the sound (with a small picture)');
    return { kind: 'hls', url: `/api/phone-sound/hls/${handle}/video/:/transcode/universal/start.m3u8`, durationMs: of.durationSec ? Math.round(of.durationSec * 1000) : null };
  });

  // The sound alone, from `from` seconds, as ffmpeg makes it (ADTS AAC). The phone ends the connection to jump.
  app.get<{ Params: { id: string }; Querystring: { from?: string } }>('/api/phone-sound/:id/sound.aac', async (req, reply) => {
    const l = live(req.params.id);
    if (!l) return reply.code(404).send({ error: 'not_found' });
    const from = typeof req.query.from === 'string' && /^\d{1,6}(\.\d{1,3})?$/.test(req.query.from) ? Number(req.query.from) : 0;
    const cmd = opts.ffmpeg();
    if (!cmd) return reply.code(503).send({ error: 'no_ffmpeg' });
    const of = await soundFor(req.params.id, l.r.ratingKey);
    if (!live(req.params.id)) return reply.code(404).send({ error: 'not_found' });
    if (!of?.file) return reply.code(502).send({ error: 'plex_no_answer' });
    if (!fs.existsSync(of.file)) return reply.code(404).send({ error: 'no_file' });
    // One jump at a time: the oldest stream is ended when a third would start.
    const mine = streams.get(req.params.id) ?? [];
    while (mine.length >= MAX_STREAMS) mine.shift()?.kill('SIGKILL');
    let child: ChildProcess;
    try {
      child = spawn(cmd, ffmpegArgs(of.file, from, of.streamIndex), ffmpegOptions(of.durationSec, from));
    } catch {
      return reply.code(500).send({ error: 'ffmpeg_failed' });
    }
    mine.push(child);
    streams.set(req.params.id, mine);
    const gone = () => {
      const list = streams.get(req.params.id) ?? [];
      const i = list.indexOf(child);
      if (i >= 0) list.splice(i, 1);
      if (!list.length) streams.delete(req.params.id);
    };
    // Only ffmpeg's first error line's shape is logged (never a file name).
    let said = false;
    child.stderr?.on('data', (b: Buffer) => {
      if (said) return;
      said = true;
      const kind = /No such file|does not exist/i.test(b.toString()) ? 'the file is not there' : /Invalid data|could not find codec|Decoder .* not found/i.test(b.toString()) ? 'it could not read the sound' : 'an error';
      opts.log?.(`Sound on the phone: ffmpeg said ${kind}`);
    });
    child.on('error', () => {
      gone();
      if (!reply.raw.headersSent) reply.raw.writeHead(500, { 'content-length': '0' }).end();
      else reply.raw.destroy();
    });
    child.on('close', gone);
    reply.raw.on('close', () => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'audio/aac', 'cache-control': 'no-store' });
    child.stdout?.pipe(reply.raw);
  });

  // Plex's conversion for a Mac with no ffmpeg: its playlists and pieces, relayed with the token in a header (never in
  // what the phone is given), under the record's own handle.
  app.get<{ Params: { handle: string } }>('/api/phone-sound/hls/:handle/*', async (req, reply) => {
    const prefix = `/api/phone-sound/hls/${req.params.handle}/`;
    const rest = req.url.startsWith(prefix) ? req.url.slice(prefix.length) : null;
    const path = rest !== null ? opts.handles.resolve(req.params.handle, rest) : null;
    if (!path) return reply.code(404).send({ error: 'not_found' });
    const plex = opts.plex();
    if (!plex) return reply.code(503).send({ error: 'plex_not_connected' });
    const release = opts.handles.enter(req.params.handle);
    if (!release) return reply.code(429).send({ error: 'busy' });
    const seen = opts.handles.seen(req.params.handle, rest ?? '');
    reply.raw.on('close', release);
    reply.hijack();
    const status = await relayToPlex({ ...plex, clientId: opts.handles.clientOf(req.params.handle) ?? plex.clientId, path, method: 'GET', limitMs: 20_000, idleMs: 60_000 }, reply.raw);
    // Plex refused to start the conversion: the reason asked of Plex, said once, and told to the page.
    const id = seen.owner?.startsWith('phone-') ? seen.owner.slice('phone-'.length) : null;
    if (status >= 400 && seen.kind === 'start playlist' && id) refusedStart(id, path, status).catch(() => {});
  });

  // The record ended: its streams and Plex's conversion end too (checked with the rounds' pace by the page's looks).
  const sweep = setInterval(() => {
    const r = opts.sound()?.record();
    for (const [id, list] of streams) if (!r || r.id !== id || r.phase === 'stopping') for (const c of list) c.kill('SIGKILL');
    for (const key of opts.handles.boxes()) {
      if (!key.startsWith('phone-')) continue;
      const id = key.slice('phone-'.length);
      if (!r || r.id !== id || r.phase === 'stopping') opts.handles.close(key);
    }
    // Every conversion whose record ended, until Plex confirms its stop (one that failed is tried again here).
    for (const [session, running] of conversions) {
      if (running) continue;
      if (r && r.phase !== 'stopping' && soundSession(r.id) === session) continue;
      stopOne(session).catch(() => false);
    }
  }, opts.sweepMs ?? 5000);
  sweep.unref?.();
  app.addHook('onClose', async () => {
    clearInterval(sweep);
    for (const list of streams.values()) for (const c of list) c.kill('SIGKILL');
  });
}
