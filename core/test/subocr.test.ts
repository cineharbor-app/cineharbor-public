import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { subtitleRoutes } from '../src/routes/subtitles.ts';
import { BATCH, OCR_KEY, READER_DOCKERFILE, READER_IMAGE, READER_LOOP, pictureTracks, shalomPgm, readPages, readTsv, readerArgs, selfTestArgs, srtOf, srtTime, type OcrEntry } from '../src/engines/subocr.ts';
import type { TranslationEntry } from '../src/engines/translations.ts';
import { buildSup } from './pgsfile.ts';

const VIDEO = '/data/Movies/Glass Isle (2031)/Glass Isle.mkv';
const EN = '/data/Movies/Glass Isle (2031)/Glass Isle.en.srt';
const CROOT = '/config/cineharbor-ocr';
/** A made-up Blu-ray film: three English tracks inside the video, each a picture (PGS); one forced, one for the deaf. */
const probe = JSON.stringify({
  streams: [
    { index: 2, codec_name: 'hdmv_pgs_subtitle', tags: { language: 'eng', title: 'English SDH' }, disposition: { forced: 0, hearing_impaired: 1 } },
    { index: 3, codec_name: 'hdmv_pgs_subtitle', tags: { language: 'eng' }, disposition: { forced: 0 } },
    { index: 4, codec_name: 'hdmv_pgs_subtitle', tags: { language: 'eng', title: 'Forced' }, disposition: { forced: 1 } },
    { index: 5, codec_name: 'hdmv_pgs_subtitle', tags: { language: 'eng', title: 'Commentary' }, disposition: { forced: 0, comment: 1 } },
  ],
  // A film of 100 minutes.
  format: { duration: '6000.000000' },
});
const isle = (extra: unknown[] = []) => ({ data: [{ title: 'Glass Isle', path: VIDEO, subtitles: [41, 42, 43].map((id, i) => ({ code2: 'en', path: null, embedded_track_id: i + 2, id })).concat(extra as never[]) }] });
/** What the made-up reader reads in the pictures, in turn: the mistakes a reader makes. */
const READ = [["l don t know."], ['Where is the Iittle', 'boat?'], ['[WAVES CRASH]'], ['- 1O minutes.', '- lt\'s late.']];

/** What the made-up reader reads in Hebrew pictures, with the noise a reader leaves. */
const READ_HE = [['-שלום ,  מה שלומך ?'], ['[מוזיקה]'], ['אני בסדר.', 'תודה']];
const HE = '/data/Movies/Glass Isle (2031)/Glass Isle.he.srt';
/** A made-up film whose only subtitles inside are Hebrew pictures (one track for the deaf), and no English at all. */
const probeHe = JSON.stringify({
  streams: [
    { index: 2, codec_name: 'hdmv_pgs_subtitle', tags: { language: 'heb' }, disposition: { forced: 0 } },
    { index: 3, codec_name: 'hdmv_pgs_subtitle', tags: { language: 'heb', title: 'Forced' }, disposition: { forced: 1 } },
  ],
  format: { duration: '6000.000000' },
});

type Hang = { what: 'ffmpeg' | 'reader2' | 'write' | null };

/** ffprobe's `packet=pts_time` list of a .sup file: one line per segment, in seconds. */
function packetTimes(sup: Uint8Array): string {
  const out: string[] = [];
  for (let at = 0; at + 13 <= sup.length; ) {
    const pts = ((sup[at + 2] << 24) >>> 0) + (sup[at + 3] << 16) + (sup[at + 4] << 8) + sup[at + 5];
    out.push((pts / 90_000).toFixed(6));
    at += 13 + ((sup[at + 11] << 8) | sup[at + 12]);
  }
  return out.join('\n') + '\n';
}

/** The subtitle engine, docker on the Mac and the reader, all faked; the state store and the work folder are kept across "restarts". */
function world(o: { pictures?: number; store?: Map<string, unknown>; root?: string; films?: Map<string, string>; probe?: string } = {}) {
  const mem = o.store ?? new Map<string, unknown>();
  const root = o.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-'));
  const films = o.films ?? new Map<string, string>();
  const pictures = o.pictures ?? 24;
  const sup = buildSup(Array.from({ length: pictures }, (_x, i) => ({ start: 10_000 + i * 3_000, end: 12_000 + i * 3_000 + (i % 3), text: i % 2 ? 'HI' : 'OH' })));
  const host = (p: string) => p.replace(CROOT, root);
  const calls = { exec: [] as string[][], docker: [] as string[][], runs: [] as string[], patches: [] as Record<string, unknown>[], dels: [] as Record<string, unknown>[], scans: 0 };
  const hang: Hang = { what: null };
  /** The reader's quirks: a picture it gives no page for (a batch run then numbers every later page one less). */
  const reader: { skip: number | null } = { skip: null };
  const never = new Promise<string>(() => {});
  /** A hanging ffmpeg ends as a killed one when its own part file is named to pkill (as in the container). */
  const killable: ((e: Error) => void)[] = [];
  const hangingFfmpeg = () => new Promise<string>((_r, reject) => void killable.push(reject));
  let watching = false;
  let there = true;
  const items = new Map<string, unknown>([['/movies?radarrid[]=50', isle()]]);
  /** The film's tracks, as ffprobe lists them. */
  let look = o.probe ?? probe;
  let ffmpegFails = 0;
  /** What ffprobe says of the extracted file, when a test makes it differ from the file itself. */
  let packetSup: Uint8Array | null = null;
  /** What the film's own track holds, when a test makes it differ from the copy taken out. */
  let filmSup: Uint8Array | null = null;
  const client = {
    get: async (p: string) => {
      if (p === '/system/jobs') return { data: [] };
      if (items.has(p)) return items.get(p);
      if (p.startsWith('/providers/')) return { data: [] };
      if (/history/.test(p)) return { data: [] };
      throw new Error(`unexpected GET ${p}`);
    },
    patch: async (p: string, params: Record<string, unknown>) => {
      // "Look at the title's files again": the engine lists the English file beside the film once it is there.
      if (p === '/movies' && params.action === 'scan-disk') {
        calls.scans++;
        if (films.has(EN)) items.set('/movies?radarrid[]=50', isle([{ code2: 'en', path: EN, file_size: Buffer.byteLength(films.get(EN)!) }]));
        return;
      }
      calls.patches.push(params);
    },
    post: async () => {},
    status: async () => {},
    del: async (p: string, params: Record<string, unknown>) => {
      calls.dels.push({ p, ...params });
      // The engine deletes the file and lists the title without it.
      const k = '/movies?radarrid[]=50';
      const d = items.get(k) as ReturnType<typeof isle>;
      items.set(k, { data: [{ ...d.data[0], subtitles: d.data[0].subtitles.filter((x: { path: string | null }) => x.path !== params.path) }] });
    },
  };
  const stack = { bazarr: () => client, holds: () => [] as string[], configureSubtitles: async () => {}, subtitlesPending: false };
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, structuredClone(v)) };
  const parts: Record<string, unknown> & { idle?: () => Promise<void>; ocrIdle?: () => Promise<void> } = {
    folderThere: () => there,
    watching: () => watching,
    exec: async (args: string[]) => {
      calls.exec.push(args);
      // The self-check's look at the extracted file: ffprobe's packet times (one per segment), as it answers.
      // The film's own track (its packets in some windows of the film): the same times, unless a test says otherwise.
      if (args.includes('ffprobe') && args.includes('-read_intervals')) return packetTimes(filmSup ?? sup);
      if (args.includes('ffprobe') && args.includes('stream=index,codec_type,start_time')) return JSON.stringify({ streams: [{ index: 0, codec_type: 'video', start_time: '0.000000' }, { index: 3, codec_type: 'subtitle', start_time: '10.000000' }] });
      if (args.includes('ffprobe') && args.includes('packet=pts_time')) return packetTimes(packetSup ?? sup);
      if (args.includes('ffprobe')) return look;
      if (args[0] === 'pkill') {
        if (args.at(-1)!.includes('track-')) for (const k of killable.splice(0)) k(new Error('docker exec failed (137): '));
        return '';
      }
      if (args.includes('ffmpeg')) {
        // ffmpeg's own progress, as it writes it to the file named after -progress: 42 minutes of the film so far.
        const prog = args.indexOf('-progress');
        if (prog >= 0) fs.writeFileSync(host(args[prog + 1]), 'frame=0\nout_time_us=1500000000\nprogress=continue\nout_time_us=2520000000\nout_time_ms=2520000000\nprogress=continue\n');
        if (hang.what === 'ffmpeg') return hangingFfmpeg();
        if (ffmpegFails > 0) {
          ffmpegFails--;
          throw new Error('docker exec failed (1): ');
        }
        const out = host(args[args.length - 1]);
        fs.writeFileSync(out, sup);
        return '';
      }
      if (args.includes('sha1sum')) {
        const p = args.at(-1)!;
        const d = items.get('/movies?radarrid[]=50') as ReturnType<typeof isle>;
        const listed = d.data[0].subtitles.find((x: { path: string | null }) => x.path === p) as { file_size?: number } | undefined;
        return `${crypto.createHash('sha1').update(films.get(p) ?? `${p}:${listed?.file_size ?? 'none'}`).digest('hex')}  ${p}\n`;
      }
      if (args[0] === 'mv') {
        fs.renameSync(host(args[2]), host(args[3]));
        return '';
      }
      if (args[0] === 'sh' && args[2].startsWith('cmp')) {
        if (hang.what === 'write') return never;
        const [src, target] = [host(args[4]), args[5]];
        const text = fs.readFileSync(src, 'utf8');
        if (films.has(target)) {
          if (films.get(target) === text) return '';
          // Ours, as we wrote it before (its hash given): replaced; anything else is somebody's.
          const own = args[6];
          if (own && crypto.createHash('sha1').update(films.get(target)!).digest('hex') === own) {
            films.set(target, text);
            return '';
          }
          throw new Error('docker exec failed (3): ');
        }
        films.set(target, text);
        return '';
      }
      throw new Error(`unexpected exec ${args.join(' ')}`);
    },
    ocr: {
      root,
      containerRoot: CROOT,
      watchEveryMs: 5,
      docker: async (args: string[]) => {
        calls.docker.push(args);
        if (args[0] === 'image' || args[0] === 'rm' || args[0] === 'build') return '';
        if (args[0] !== 'run') throw new Error(`unexpected docker ${args.join(' ')}`);
        // The reader's self-test: its version, then "Hello" read back.
        if (args.includes('--version')) return 'tesseract 5.3.4\n leptonica-1.84.1\n';
        if (args.some((a) => a === '/work/hello.pgm')) return 'Hello\n';
        if (args.some((a) => a === '/work/shalom.pgm')) return 'שלום\n';
        const list = args.find((a) => a.startsWith('/work/batch-'))!;
        calls.runs.push(list);
        if (hang.what === 'reader2' && calls.runs.length === 2) return never;
        const work = args[args.indexOf('-v') + 1].split(':')[0];
        const names = fs.readFileSync(path.join(work, list.slice(6)), 'utf8').trim().split('\n');
        const head = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';
        // The Hebrew model reads Hebrew pictures (a run names its model last).
        const textOf = (i: number) => (args.at(-1) === 'heb' ? READ_HE[i % READ_HE.length] : READ[i % READ.length]);
        if (args.includes('/bin/sh')) {
          // One run of the reader per picture, each answer under its picture's name (as the container's loop prints it).
          return names
            .map((n) => {
              const i = Number(/(\d+)\.pgm$/.exec(n)![1]) - 1;
              const base = n.replace(/^.*\//, '');
              const rows = [head, '1\t1\t0\t0\t0\t0\t0\t0\t9\t9\t-1\t'];
              // A picture the reader finds nothing in: its page only (the batch reader skipped it, see `reader.skip`).
              if (i !== reader.skip) textOf(i).forEach((line, l) => line.split(' ').forEach((w, k) => rows.push(['5', 1, 1, 1, l + 1, k + 1, 0, 0, 10, 10, 90, w].join('\t'))));
              // A form feed the reader writes after a page, and one more for an odd picture: never a page of its own.
              return `##CINEHARBOR-PAGE ${base}\n${rows.join('\n')}\n\f${i === reader.skip ? '\f' : ''}\n##CINEHARBOR-END ${base} 0\n`;
            })
            .join('');
        }
        const rows = [head];
        let page = 0;
        names.forEach((n) => {
          const i = Number(/(\d+)\.pgm$/.exec(n)![1]) - 1;
          // A page the batch reader skips is given no number: every page after it is numbered one less.
          if (i === reader.skip) return;
          page++;
          textOf(i).forEach((line, l) => line.split(' ').forEach((w, k) => rows.push(['5', page, 1, 1, l + 1, k + 1, 0, 0, 10, 10, 90, w].join('\t'))));
        });
        return rows.join('\n');
      },
    },
  };
  const secrets = { get: () => ({ geminiApiKey: 'k' }), set: () => {} };
  const app = async () => {
    const a = Fastify();
    await a.register(subtitleRoutes, { stack: stack as never, secrets: secrets as never, state: state as never, parts: parts as never } as never);
    return a;
  };
  /** Until neither the line nor the reading has a step out, a few rounds (each may wake the other). */
  const settle = async () => {
    for (let i = 0; i < 6; i++) {
      await parts.ocrIdle?.();
      await parts.idle?.();
      await new Promise((r) => setTimeout(r, 2));
    }
  };
  return {
    mem, root, films, calls, hang, items, app, settle, parts, reader,
    watch: (v: boolean) => void (watching = v),
    disk: (v: boolean) => void (there = v),
    failFfmpeg: (n: number) => void (ffmpegFails = n),
    tracks: (p: string) => void (look = p),
    probeSays: (b: Uint8Array) => void (packetSup = b),
    filmSays: (b: Uint8Array) => void (filmSup = b),
    ocrRec: () => ((mem.get(OCR_KEY) ?? {}) as Record<string, OcrEntry>)['movie:50'],
    trRec: () => ((mem.get('subtitles.translations') ?? {}) as Record<string, TranslationEntry>)['movie:50'],
  };
}

test('the English picture tracks to read: plain ones before those for the deaf, never forced or commentary ones', () => {
  assert.deepEqual(pictureTracks(probe), [3, 2]);
  assert.deepEqual(pictureTracks(JSON.stringify({ streams: [{ index: 2, codec_name: 'dvd_subtitle', tags: { language: 'eng' } }] })), []);
  assert.throws(() => pictureTracks('{}'));
});

test('the reader\'s table is read back picture by picture, line by line', () => {
  const tsv = ['level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext', '1\t1\t0\t0\t0\t0\t0\t0\t9\t9\t-1\t', '5\t1\t1\t1\t1\t1\t0\t0\t9\t9\t90\tHello', '5\t1\t1\t1\t1\t2\t0\t0\t9\t9\t90\tthere.', '5\t3\t1\t1\t1\t1\t0\t0\t9\t9\t90\t-', '5\t3\t1\t1\t1\t2\t0\t0\t9\t9\t90\tYes.', '5\t3\t1\t1\t2\t1\t0\t0\t9\t9\t90\t-', '5\t3\t1\t1\t2\t2\t0\t0\t9\t9\t90\tNo.'].join('\n');
  const r = readTsv(tsv);
  assert.deepEqual(r.get(1), ['Hello there.']);
  assert.equal(r.get(2), undefined);
  assert.deepEqual(r.get(3), ['- Yes.', '- No.']);
});

test('the subtitle file keeps the pictures\' times to the millisecond', () => {
  assert.equal(srtTime(3_723_045), '01:02:03,045');
  assert.equal(srtOf([{ start: 2_001, end: 3_999, lines: ['B'] }, { start: 1, end: 999, lines: ['A'] }, { start: 5_000, end: 6_000, lines: [] }]), '1\n00:00:00,001 --> 00:00:00,999\nA\n\n2\n00:00:02,001 --> 00:00:03,999\nB\n');
});

test('a film whose English subtitles are pictures, with no English text on the sites, is read on the Mac and translated from the English file made', async () => {
  const w = world();
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate', payload: { title: 'Glass Isle' } });
  await w.settle();
  // The plain English track was read (not the one for the deaf, not the forced one), the file written beside the film.
  assert.ok(w.calls.exec.some((a) => a.includes('ffmpeg') && a.includes('0:3')));
  const srt = w.films.get(EN)!;
  assert.match(srt, /^1\n00:00:10,000 --> 00:00:12,000\nI don't know\.\n/);
  assert.match(srt, /Where is the little\nboat\?/);
  assert.match(srt, /- 10 minutes\.\n- It's late\./);
  assert.doesNotMatch(srt, /WAVES/);
  // The translation was sent from that file, and the reading ended handed over.
  assert.deepEqual(w.calls.patches.map((p) => p.path), [EN]);
  assert.equal(w.ocrRec().phase, 'handed');
  assert.equal(w.ocrRec().handed, 'asked');
  assert.equal(w.ocrRec().by, 'translation');
  assert.equal(w.trRec().fromOcr, w.ocrRec().askedAt);
  const c = w.ocrRec().counts!;
  assert.deepEqual([c.images, c.cues, c.empty, c.dropped], [24, 18, 6, 6]);
  assert.ok(c.fixed >= 5 * 6, `fixed ${c.fixed}`);
  assert.equal(c.unknown, 0);
  // Nothing of the work is left but the English file kept to be downloaded.
  assert.deepEqual(fs.readdirSync(path.join(w.root, 'movie-50')), ['out.srt']);
  const file = await app.inject({ method: 'GET', url: '/api/subtitles/movie/50/ocr/file' });
  assert.equal(file.statusCode, 200);
  assert.equal(file.body, srt);
  assert.match(String(file.headers['content-disposition']), /Glass Isle\.en\.srt/);
  await app.close();
});

test('while it is read, the window and Home say so with how far it is, and the translation is neither in the line nor with the engine', async () => {
  // More than one run of the reader: the second never answers, the first is read.
  const big = world({ pictures: BATCH + 10 });
  big.hang.what = 'reader2';
  const app2 = await big.app();
  await app2.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  for (let i = 0; i < 200 && big.calls.runs.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(big.trRec().phase, 'reading');
  const st = (await app2.inject({ method: 'GET', url: '/api/subtitles/movie/50/translate' })).json();
  assert.equal(st.job.message, 'reading');
  assert.ok(st.job.progress >= 5 && st.job.progress < 96, String(st.job.progress));
  const ocr = (await app2.inject({ method: 'GET', url: '/api/subtitles/movie/50/ocr' })).json();
  assert.equal(ocr.state, 'ocr');
  assert.equal(ocr.pictures, true);
  const rows = (await app2.inject({ method: 'GET', url: '/api/subtitles/translations' })).json();
  assert.equal(rows[0].state, 'reading');
  assert.equal(big.calls.patches.length, 0);
  await app2.close();
});

test('asked by a tap: the English file is written beside the film, and the translation into Hebrew starts by itself', async () => {
  const w = world();
  const app = await w.app();
  const r = await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr', payload: { title: 'Glass Isle', page: '/movies/50' } });
  assert.equal(r.json().starting, true);
  await w.settle();
  assert.ok(w.films.get(EN));
  assert.equal(w.ocrRec().by, 'hand');
  assert.equal(w.ocrRec().handed, 'asked');
  assert.equal(w.trRec().page, '/movies/50');
  assert.deepEqual(w.calls.patches.map((p) => p.path), [EN]);
  const v = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/50/ocr' })).json();
  assert.deepEqual([v.state, v.percent, v.file, v.lines], ['handed', 100, true, 30]);
  await app.close();
});

test('with an English text subtitle beside the film, a tap reads nothing', async () => {
  const w = world();
  w.items.set('/movies?radarrid[]=50', isle([{ code2: 'en', path: EN, file_size: 40_000 }]));
  const app = await w.app();
  const r = await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'english_present');
  await app.close();
});

test('nothing is begun while somebody watches; a viewing that begins in the middle stops the reading, and it goes on afterwards', async () => {
  const w = world();
  w.watch(true);
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  assert.equal(w.calls.exec.filter((a) => a.includes('ffmpeg')).length, 0);
  assert.equal(w.ocrRec().held, 'watching');
  assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/movie/50/ocr' })).json().held, 'watching');
  // The viewing ends; the film's track is being taken out when a new viewing begins: the extraction is ended.
  w.watch(false);
  w.hang.what = 'ffmpeg';
  const kick = app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await kick;
  for (let i = 0; i < 400 && w.ocrRec().phase !== 'extract'; i++) await new Promise((r) => setTimeout(r, 5));
  // (The step looks every 5 ms here.)
  await new Promise((r) => setTimeout(r, 20));
  w.watch(true);
  // The fake ffmpeg never ends by itself: the stop (pkill of its own part file) is what the machine asks.
  for (let i = 0; i < 50 && !w.calls.exec.some((a) => a[0] === 'pkill' && a.at(-1)!.endsWith('.sup.part')); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(w.calls.exec.some((a) => a[0] === 'pkill' && a.at(-1)!.endsWith('.sup.part')));
  await app.close();
});

test('the film\'s disk away: the reading waits, and nothing is read from the film', async () => {
  const w = world();
  w.disk(false);
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  assert.equal(w.ocrRec().phase, 'waiting');
  assert.equal(w.ocrRec().held, 'disk');
  assert.equal(w.calls.exec.filter((a) => a.includes('ffprobe') || a.includes('ffmpeg')).length, 0);
  w.disk(true);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  assert.equal(w.ocrRec().phase, 'handed');
  await app.close();
});

test('a file of the English subtitle\'s name beside the film is never written over: the read file is kept to download, and nothing is translated from it', async () => {
  const w = world();
  w.films.set(EN, 'somebody else’s file');
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  assert.equal(w.films.get(EN), 'somebody else’s file');
  assert.equal(w.ocrRec().phase, 'handed');
  assert.equal(w.ocrRec().handed, 'file_there');
  assert.equal(w.ocrRec().counts?.cues, 18);
  // What was read is kept for "Keep the English file"; no translation was asked by the tap.
  const file = await app.inject({ method: 'GET', url: '/api/subtitles/movie/50/ocr/file' });
  assert.equal(file.statusCode, 200);
  assert.match(file.body, /I don't know\./);
  assert.equal(w.trRec(), undefined);
  assert.equal(w.calls.patches.length, 0);
  await app.close();
});

test('a translation waiting for a reading whose file could not be written beside the film goes back to its own sources, and never waits for ever', async () => {
  const w = world();
  w.films.set(EN, 'somebody else’s file');
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  await w.settle();
  assert.equal(w.ocrRec().handed, 'file_there');
  assert.equal(w.trRec().fromOcr, w.ocrRec().askedAt);
  assert.notEqual(w.trRec().phase, 'reading');
  // Not the reading's file: nothing beside the film is the reading's, so it is not sent as made by it.
  assert.equal(w.trRec().made, undefined);
  assert.equal(w.calls.patches.length, 0);
  await app.close();
});

test('a hold that begins while the reader is built is honoured before the film is read', async () => {
  const w = world();
  const docker = (w.parts.ocr as { docker: (a: string[], l: number) => Promise<string> }).docker;
  (w.parts.ocr as { docker: unknown }).docker = async (args: string[], limit: number) => {
    if (args[0] === 'image') throw new Error('docker image inspect failed (1): No such image');
    // A viewing begins during the build (it can take minutes).
    if (args[0] === 'build') w.watch(true);
    return docker(args, limit);
  };
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  assert.ok(w.calls.docker.some((a) => a[0] === 'build'));
  assert.equal(w.calls.exec.filter((a) => a.includes('ffmpeg')).length, 0);
  assert.equal(w.calls.runs.length, 0);
  assert.equal(w.ocrRec().phase, 'waiting');
  assert.equal(w.ocrRec().held, 'watching');
  await app.close();
});

test('a track that cannot be taken out ends the reading after three tries with Core\'s own words, and the translation waiting for it ends saying why', async () => {
  const w = world();
  w.failFfmpeg(9);
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  await w.settle();
  // A failed step is tried again at the reading's next turn (its timer; here a tap that finds it running).
  for (let i = 0; i < 3 && w.ocrRec().phase !== 'failed'; i++) {
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
    await w.settle();
  }
  assert.equal(w.ocrRec().phase, 'failed');
  assert.equal(w.ocrRec().reason, 'step_failed');
  assert.match(w.ocrRec().words!, /taking the track 0:3 out of the film \(ffmpeg\): exit code 1/);
  assert.doesNotMatch(w.ocrRec().words!, /Glass Isle/);
  assert.equal(w.calls.exec.filter((a) => a.includes('ffmpeg')).length, 3);
  assert.equal(w.trRec().phase, 'failed');
  assert.equal(w.trRec().reason, 'image_ocr_failed');
  // Asked again within the day, the translation says the reading failed; it does not begin another by itself.
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  await w.settle();
  assert.equal(w.trRec().reason, 'image_ocr_failed');
  assert.equal(w.calls.exec.filter((a) => a.includes('ffmpeg')).length, 3);
  await app.close();
});

test('two readings asked: one at a time, the second waits its turn', async () => {
  const w = world();
  w.items.set('/movies?radarrid[]=51', { data: [{ title: 'Tarn', path: '/data/Movies/Tarn (2030)/Tarn.mkv', subtitles: [] }] });
  w.hang.what = 'ffmpeg';
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/51/ocr' });
  for (let i = 0; i < 400 && w.ocrRec().phase !== 'extract'; i++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 20));
  const second = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/51/ocr' })).json();
  assert.equal(second.state, 'waiting');
  assert.equal(second.held, 'turn');
  assert.equal(w.calls.exec.filter((a) => a.includes('ffmpeg')).length, 1);
  await app.close();
});

/** A run cut at `hang` by a restart of CineHarbor: a new server on the same store and work folder carries it on. */
async function cutAndCarryOn(hang: Hang['what'], pictures = 24) {
  const w = world({ pictures });
  w.hang.what = hang;
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  const until = { ffmpeg: 'extract', reader2: 'ocr', write: 'clean' }[hang as string];
  for (let i = 0; i < 200 && !(w.ocrRec()?.phase === until && (hang !== 'reader2' || w.calls.runs.length === 2) && (hang !== 'write' || w.calls.exec.some((a) => a[0] === 'sh'))); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(w.ocrRec().phase, until);
  await app.close();
  // CineHarbor starts again: same store, same work folder, same film folder; the tools answer this time.
  const again = world({ pictures, store: w.mem, root: w.root, films: w.films });
  const app2 = await again.app();
  await again.settle();
  return { w, again, app2 };
}

test('a reading cut by a restart while the track is taken out takes it out again, and goes on to the end', async () => {
  const { again, app2 } = await cutAndCarryOn('ffmpeg');
  assert.equal(again.ocrRec().phase, 'handed');
  assert.equal(again.ocrRec().cuts, 1);
  assert.equal(again.calls.exec.filter((a) => a.includes('ffmpeg')).length, 1);
  assert.deepEqual(again.calls.patches.map((p) => p.path), [EN]);
  await app2.close();
});

test('a reading cut by a restart in the middle of the reader\'s runs does not read again what was read', async () => {
  const { w, again, app2 } = await cutAndCarryOn('reader2', BATCH + 10);
  assert.deepEqual(w.calls.runs, ['/work/batch-0001.list', '/work/batch-0002.list']);
  assert.deepEqual(again.calls.runs, ['/work/batch-0002.list']);
  assert.equal(again.calls.exec.filter((a) => a.includes('ffmpeg')).length, 0);
  assert.equal(again.ocrRec().phase, 'handed');
  assert.equal(again.ocrRec().counts!.images, BATCH + 10);
  assert.deepEqual(again.calls.patches.map((p) => p.path), [EN]);
  await app2.close();
});

test('a reading cut by a restart while its file is written beside the film finds its own file there, and goes on', async () => {
  const { again, app2 } = await cutAndCarryOn('write');
  assert.equal(again.ocrRec().phase, 'handed');
  assert.ok(again.films.get(EN));
  assert.deepEqual(again.calls.patches.map((p) => p.path), [EN]);
  await app2.close();
});

test('a reading saved as waiting, or as ready, before a restart goes on from there', async () => {
  // Waiting: begun after the restart.
  const a = world();
  const now = Date.now();
  a.mem.set(OCR_KEY, { 'movie:50': { kind: 'movie', id: 50, title: 'Glass Isle', page: null, by: 'hand', askedAt: now, phase: 'waiting', phaseAt: now } });
  const appA = await a.app();
  await a.settle();
  assert.equal(a.ocrRec().phase, 'handed');
  await appA.close();
  // Ready (its file written, the hand-over cut): the translation is asked once, also when the restart came after it was.
  const b = world();
  b.mem.set(OCR_KEY, { 'movie:50': { kind: 'movie', id: 50, title: 'Glass Isle', page: null, by: 'hand', askedAt: now, phase: 'ready', phaseAt: now } });
  const appB = await b.app();
  await b.settle();
  assert.equal(b.ocrRec().phase, 'handed');
  assert.equal(b.trRec().fromOcr, now);
  await appB.close();
  const c = world({ store: b.mem });
  c.mem.set(OCR_KEY, { 'movie:50': { ...b.ocrRec(), phase: 'ready', endedAt: undefined } });
  const appC = await c.app();
  await c.settle();
  assert.equal(c.ocrRec().handed, 'asked');
  assert.equal(Object.keys((c.mem.get('subtitles.translations') ?? {}) as object).length, 1);
  await appC.close();
});

test('a translation saved as waiting for a reading that is gone ends saying so (never waits for ever)', async () => {
  const w = world();
  const now = Date.now();
  w.mem.set('subtitles.translations', { 'movie:50': { kind: 'movie', id: 50, title: 'Glass Isle', page: null, askedAt: now, phase: 'reading', phaseAt: now, ocrAt: now - 5 } });
  const app = await w.app();
  await w.settle();
  assert.equal(w.trRec().phase, 'failed');
  assert.equal(w.trRec().reason, 'image_ocr_failed');
  await app.close();
});

test('a reading cut by restarts again and again ends, and says so', async () => {
  const w = world();
  const now = Date.now();
  w.mem.set(OCR_KEY, { 'movie:50': { kind: 'movie', id: 50, title: 'Glass Isle', page: null, by: 'hand', askedAt: now, phase: 'extract', phaseAt: now, track: 3, next: [], runAt: now, cuts: 3 } });
  const app = await w.app();
  await w.settle();
  assert.equal(w.ocrRec().phase, 'failed');
  assert.equal(w.ocrRec().reason, 'cut_too_often');
  await app.close();
});

test('State now has a line for the readings, and calls out one stuck taking its track out, and a translation waiting for a reading that is not going on', async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const now = Date.now();
  const mem = new Map<string, unknown>([
    [OCR_KEY, { 'movie:50': { kind: 'movie', id: 50, title: 'Glass Isle', page: null, by: 'translation', askedAt: now - 90 * 60_000, phase: 'extract', phaseAt: now - 60 * 60_000, track: 3 } }],
    ['subtitles.translations', { 'movie:51': { kind: 'movie', id: 51, title: 'Tarn', page: null, askedAt: now - 60_000, phase: 'reading', phaseAt: now - 60_000, ocrAt: 1 } }],
  ]);
  const lines = stateNow({ now, get: <T,>(k: string) => (mem.get(k) as T) ?? null, holds: [], engines: { phase: 'ready' } } as never);
  const l = lines.find((x) => x.machine === 'Reading picture subtitles')!;
  assert.equal(l.state, 'movie:50 extract');
  assert.ok(l.broken!.some((b) => /taking its track out of the film for 60 minutes/.test(b)));
  assert.ok(l.broken!.some((b) => /translation of movie:51 waits for a reading of its pictures that is not going on/.test(b)));
  assert.match(lines.find((x) => x.machine === 'Translations')!.state, /1 reading/);
});

test('the report says for each reading what was read: pictures, lines, words mended and words in no list, and no path', async () => {
  const w = world();
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  await app.close();
  const { ocrSection } = await import('../src/system/diagnostics.ts');
  const text = ocrSection({ get: <T,>(k: string) => (w.mem.get(k) as T) ?? null });
  assert.match(text, /^movie:50 handed \(asked .* by a tap, track 0:3, 24\/24 pictures read/m);
  assert.match(text, /^reader self-test: passed .*tesseract 5\.3\.4; read "Hello"/m);
  assert.match(text, /24 pictures \(6 with no text\), 18 subtitles, 30 lines read; \d+ words, 30 mended by the clean-up, 0 in no word list; 6 sound notes or marks left out/);
  assert.match(text, /handed to the translation: asked/);
  assert.doesNotMatch(text, /Glass Isle|\/data\//);
});

test('while the track is taken out of the film, how far it is comes from ffmpeg\'s progress against the film\'s length, kept in the record, with an estimate', async () => {
  const w = world();
  w.hang.what = 'ffmpeg';
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  for (let i = 0; i < 400 && w.ocrRec()?.outMs == null; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(w.ocrRec().phase, 'extract');
  assert.equal(w.ocrRec().durationMs, 6_000_000);
  assert.equal(w.ocrRec().outMs, 2_520_000);
  const v = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/50/ocr' })).json();
  assert.equal(v.step, 'extract');
  assert.equal(v.stepPercent, 42);
  assert.equal(typeof v.since, 'number');
  assert.ok(v.etaMs == null || v.etaMs >= 0);
  // Home's list has the reading too (asked by a tap: no translation yet), with the same step and percent.
  const rows = (await app.inject({ method: 'GET', url: '/api/subtitles/translations' })).json();
  assert.deepEqual([rows[0].key, rows[0].state, rows[0].step, rows[0].progress], ['movie:50', 'reading', 'extract', 42]);
  await app.close();
});

test('the reader\'s step says pictures read of all, and the hold says since when it waits, unchanged from turn to turn', async () => {
  const w = world();
  const now = Date.now();
  w.mem.set(OCR_KEY, { 'movie:50': { kind: 'movie', id: 50, title: 'Glass Isle', page: null, by: 'hand', askedAt: now - 60_000, phase: 'ocr', phaseAt: now - 30_000, track: 3, images: 200, read: 50, ranMs: 10_000, held: 'watching', heldAt: now - 20_000 } });
  w.watch(true);
  const app = await w.app();
  await w.settle();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  const v = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/50/ocr' })).json();
  assert.deepEqual([v.step, v.stepPercent, v.held, v.heldSince], ['read', 25, 'watching', now - 20_000]);
  await app.close();
});

test('Stop reading ends the tool at work, empties the work folder, and the translation waiting for it ends without a failure of its own', async () => {
  const w = world();
  w.hang.what = 'ffmpeg';
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  for (let i = 0; i < 400 && w.ocrRec()?.phase !== 'extract'; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(w.trRec().phase, 'reading');
  const r = await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr/stop' });
  assert.equal(r.json().ok, true);
  await w.settle();
  assert.equal(w.ocrRec().phase, 'failed');
  assert.equal(w.ocrRec().reason, 'stopped');
  assert.ok(w.calls.exec.some((a) => a[0] === 'pkill' && a.at(-1)!.includes('/movie-50/track-')));
  assert.equal(fs.existsSync(path.join(w.root, 'movie-50')), false);
  assert.equal(w.trRec().phase, 'failed');
  assert.equal(w.trRec().reason, 'ocr_stopped');
  // Nothing to stop any more: said, never an error.
  assert.equal((await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr/stop' })).json().ok, true);
  await app.close();
});

test('once handed over, the reading\'s card follows the translation it asked: its step and percent', async () => {
  const w = world();
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  const v = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/50/ocr' })).json();
  assert.equal(v.state, 'handed');
  assert.equal(v.step, 'translate');
  assert.equal(typeof v.stepPercent, 'number');
  await app.close();
});

test('the reader is run with an explicit entrypoint of the image CineHarbor builds, and only commands that image has', () => {
  assert.match(READER_IMAGE, /^cineharbor-ocr-reader:5\.3\.4-[0-9a-f]{8}$/);
  assert.deepEqual(readerArgs('/w', 'batch-0001.list'), [
    'run', '--rm', '--name', 'cineharbor-ocr', '--network', 'none', '--read-only', '--cpus', '2', '--memory', '1g', '--pids-limit', '64',
    '--tmpfs', '/tmp:size=64m', '--security-opt', 'no-new-privileges', '--log-driver', 'none', '--user', 'reader',
    '-e', 'OMP_THREAD_LIMIT=1', '-v', '/w:/work:ro', '--entrypoint', '/usr/bin/timeout', READER_IMAGE,
    '-s', 'KILL', '570', '/bin/sh', '-c', READER_LOOP, 'sh', '/work/batch-0001.list', 'eng',
  ]);
  // Only busybox's sh, printf and the package's tesseract by its full path.
  assert.match(READER_LOOP, /\/usr\/bin\/tesseract "\$f" stdout -l "\$2" --psm 6 -c tessedit_create_tsv=1/);
  const t = selfTestArgs('/w');
  assert.deepEqual(t.version.slice(t.version.indexOf('--entrypoint')), ['--entrypoint', '/usr/bin/tesseract', READER_IMAGE, '--version']);
  assert.deepEqual(t.hello.slice(t.hello.indexOf('--entrypoint')), ['--entrypoint', '/usr/bin/timeout', READER_IMAGE, '-s', 'KILL', '50', '/usr/bin/tesseract', '/work/hello.pgm', 'stdout', '-l', 'eng', '--psm', '7']);
});

test('a reader that cannot start (exit code 127) fails its self-test once, plainly, with what it said, and no film is read three times for it', async () => {
  const w = world();
  const said = 'Error loading shared library libwebpmux.so.3: No such file or directory (needed by /usr/local/lib/libleptonica.so.6)';
  const docker = (w.parts.ocr as { docker: (a: string[], l: number) => Promise<string> }).docker;
  (w.parts.ocr as { docker: unknown }).docker = async (args: string[], limit: number) => {
    if (args[0] === 'run') {
      w.calls.docker.push(args);
      throw new Error(`docker ${args.join(' ')} failed (127): ${said}`);
    }
    return docker(args, limit);
  };
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  assert.equal(w.ocrRec().phase, 'failed');
  assert.equal(w.ocrRec().reason, 'reader_broken');
  assert.match(w.ocrRec().words!, /exit code 127/);
  assert.match(w.ocrRec().words!, /libwebpmux\.so\.3/);
  // Never the Mac's own folders (docker's words name them before the code).
  assert.doesNotMatch(w.ocrRec().words!, /\/work|-v|\/tmp\//);
  assert.equal(w.calls.runs.length, 0);
  assert.equal(w.calls.docker.filter((a) => a[0] === 'run').length, 1);
  const v = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/50/ocr' })).json();
  assert.match(v.words, /libwebpmux/);
  const { ocrSection } = await import('../src/system/diagnostics.ts');
  assert.match(ocrSection({ get: <T,>(k: string) => (w.mem.get(k) as T) ?? null }), /reader self-test: failed .*libwebpmux/);
  await app.close();
});

test('a run of the reader that fails says what the reader said, not only its exit code', async () => {
  const w = world();
  const docker = (w.parts.ocr as { docker: (a: string[], l: number) => Promise<string> }).docker;
  (w.parts.ocr as { docker: unknown }).docker = async (args: string[], limit: number) => {
    if (args[0] === 'run' && args.some((a) => a.startsWith('/work/batch-'))) throw new Error(`docker ${args.join(' ')} failed (1): Page 1 : /work/img/00001.pgm\nError in pixReadStream: Unknown format: no pix returned`);
    return docker(args, limit);
  };
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  for (let i = 0; i < 3 && w.ocrRec().phase !== 'failed'; i++) {
    await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
    await w.settle();
  }
  assert.equal(w.ocrRec().reason, 'step_failed');
  assert.match(w.ocrRec().words!, /exit code 1 — it said: .*Unknown format: no pix returned/);
  await app.close();
});

test('a self-test that only timed out once (a busy Mac) does not end the film as "reader broken"; three in a row end it as not available, to be tried again', async () => {
  const w = world();
  const docker = (w.parts.ocr as { docker: (a: string[], l: number) => Promise<string> }).docker;
  let timeouts = 1;
  (w.parts.ocr as { docker: unknown }).docker = async (args: string[], limit: number) => {
    if (args[0] === 'run' && args.includes('--version') && timeouts > 0) {
      timeouts--;
      throw new Error(`docker ${args.join(' ')} timed out after 60000 ms`);
    }
    return docker(args, limit);
  };
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  assert.notEqual(w.ocrRec().reason, 'reader_broken', `${w.ocrRec().phase}: ${w.ocrRec().words}`);
  assert.equal(w.ocrRec().phase, 'waiting');
  assert.equal(w.ocrRec().pulls, 1);
  // Its next turn (here a tap that finds it waiting): the self-test answers, and the film is read to the end.
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  assert.equal(w.ocrRec().phase, 'handed');
  await app.close();
  // Timed out every time: after three, "not available" (its sentence says to try later), never "broken".
  const v = world();
  const d2 = (v.parts.ocr as { docker: (a: string[], l: number) => Promise<string> }).docker;
  (v.parts.ocr as { docker: unknown }).docker = async (args: string[], limit: number) => {
    if (args[0] === 'run' && args.includes('--version')) throw new Error(`docker ${args.join(' ')} timed out after 60000 ms`);
    return d2(args, limit);
  };
  const app2 = await v.app();
  for (let i = 0; i < 4 && v.ocrRec()?.phase !== 'failed'; i++) {
    await app2.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
    await v.settle();
  }
  assert.equal(v.ocrRec().phase, 'failed');
  assert.equal(v.ocrRec().reason, 'reader_unavailable');
  assert.match(v.ocrRec().words!, /passed its limit/);
  await app2.close();
});

test('a translation made from the English file read from the film\'s own pictures owes no re-time to the sound, also when asked later by a tap; a file from a site still does', async () => {
  const w = world({ pictures: 120 });
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  assert.equal(w.ocrRec().phase, 'handed');
  const HE = EN.replace(/\.en\.srt$/, '.he.srt');
  const withHebrew = () => isle([{ code2: 'en', path: EN, file_size: Buffer.byteLength(w.films.get(EN)!) }, { code2: 'he', path: HE, file_size: 70_000 }]);
  // The translation the reading asked ends: the Hebrew file is listed.
  w.items.set('/movies?radarrid[]=50', withHebrew());
  await (w.parts as { tick?: () => Promise<void> }).tick?.();
  await w.settle();
  assert.equal(w.trRec().phase, 'done');
  assert.equal(w.trRec().retime, undefined, 'a re-time is owed after a translation from the film’s own subtitles');
  // The owner deletes the Hebrew file and taps Translate (30 November: the second translation was from the listed file,
  // not marked as made, and its re-time moved the Hebrew).
  w.items.set('/movies?radarrid[]=50', isle([{ code2: 'en', path: EN, file_size: Buffer.byteLength(w.films.get(EN)!) }]));
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  await w.settle();
  assert.deepEqual(w.calls.patches.at(-1)?.path, EN);
  assert.equal(w.trRec().made, undefined);
  w.items.set('/movies?radarrid[]=50', withHebrew());
  await (w.parts as { tick?: () => Promise<void> }).tick?.();
  await w.settle();
  assert.equal(w.trRec().phase, 'done');
  assert.equal(w.trRec().retime, undefined, 'the tap’s translation from the film’s own English file owes a re-time');
  // The same name, but another file (a site's download put in its place): a re-time is owed again.
  w.items.set('/movies?radarrid[]=50', isle([{ code2: 'en', path: EN, file_size: 99_999 }]));
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/translate' });
  await w.settle();
  w.items.set('/movies?radarrid[]=50', isle([{ code2: 'en', path: EN, file_size: 99_999 }, { code2: 'he', path: HE, file_size: 70_000 }]));
  await (w.parts as { tick?: () => Promise<void> }).tick?.();
  await w.settle();
  assert.equal(w.trRec().retime?.state === 'owed' || w.trRec().retime?.state === 'out', true);
  await app.close();
  fs.rmSync(w.root, { recursive: true, force: true });
});

test('the picture track is taken out with the film\'s own timestamps, and checked against ffprobe\'s own list before anything is written', async () => {
  const w = world();
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  const ff = w.calls.exec.find((a) => a.includes('ffmpeg'))!;
  assert.ok(ff.includes('-copyts'), 'ffmpeg moves the times by the film\'s start time without -copyts');
  assert.ok(w.calls.exec.some((a) => a.includes('packet=pts_time')));
  assert.equal(w.ocrRec().phase, 'handed');
  await app.close();
  // ffprobe sees other times than we read (here: a file 3 s later): stop, say so, write nothing beside the film.
  const v = world();
  v.probeSays(buildSup(Array.from({ length: 24 }, (_x, i) => ({ start: 13_000 + i * 3_000, end: 15_000 + i * 3_000, text: 'HI' }))));
  const app2 = await v.app();
  await app2.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await v.settle();
  assert.equal(v.ocrRec().phase, 'failed');
  assert.equal(v.ocrRec().reason, 'self_check');
  assert.match(v.ocrRec().words!, /first subtitle: ours 10\.000 s, ffprobe 13\.000 s/);
  assert.equal(v.films.size, 0);
  await app2.close();
  fs.rmSync(w.root, { recursive: true, force: true });
  fs.rmSync(v.root, { recursive: true, force: true });
});

test('the film\'s English picture tracks are kept with their titles and sizes, and the owner can read another one', async () => {
  const w = world();
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  const v = (await app.inject({ method: 'GET', url: '/api/subtitles/movie/50/ocr' })).json();
  assert.deepEqual(v.tracks.map((t: { index: number }) => t.index), [3, 2]);
  assert.equal(v.track, 3);
  assert.equal(v.tracks[1].deaf, true);
  // "Read this track": the other one; it replaces the English file we wrote (it is ours, unchanged).
  const first = w.films.get(EN)!;
  const r = await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr', payload: { track: 2 } });
  assert.equal(r.json().starting, true);
  await w.settle();
  assert.equal(w.ocrRec().track, 2);
  assert.equal(w.ocrRec().phase, 'handed');
  assert.ok(w.calls.exec.some((a) => a.includes('ffmpeg') && a.includes('0:2')));
  assert.ok(w.films.get(EN));
  assert.equal(typeof first, 'string');
  await app.close();
  fs.rmSync(w.root, { recursive: true, force: true });
});

test('"Read again" replaces only the English file we wrote, unchanged since; one changed since is never written over', async () => {
  const w = world();
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  // The engine lists our file now (a reading by a tap would otherwise be refused: an English file is there).
  w.items.set('/movies?radarrid[]=50', isle([{ code2: 'en', path: EN, file_size: Buffer.byteLength(w.films.get(EN)!) }]));
  const again = await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr', payload: { again: true } });
  assert.equal(again.json().starting, true);
  await w.settle();
  assert.equal(w.ocrRec().phase, 'handed');
  assert.notEqual(w.ocrRec().handed, 'file_there');
  // Changed by someone since (another file in its place): asked again, it is never written over.
  w.films.set(EN, 'somebody else’s English file');
  w.items.set('/movies?radarrid[]=50', isle([{ code2: 'en', path: EN, file_size: 40_000 }]));
  const third = await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr', payload: { again: true } });
  assert.equal(third.statusCode, 409);
  assert.equal(third.json().error, 'english_present');
  assert.equal(w.films.get(EN), 'somebody else’s English file');
  await app.close();
  fs.rmSync(w.root, { recursive: true, force: true });
});

test('read again: the Hebrew made from our English file is replaced by a new translation only while it is still ours; another Hebrew file stays', async () => {
  const w = world({ pictures: 120 });
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  const HE = EN.replace(/\.en\.srt$/, '.he.srt');
  const enListed = () => ({ code2: 'en', path: EN, file_size: Buffer.byteLength(w.films.get(EN)!) });
  w.items.set('/movies?radarrid[]=50', isle([enListed(), { code2: 'he', path: HE, file_size: 70_000 }]));
  await (w.parts as { tick?: () => Promise<void> }).tick?.();
  await w.settle();
  assert.equal(w.trRec().phase, 'done');
  const sent = w.calls.patches.length;
  // Read again: our Hebrew (the size recorded at its end) is deleted through the engine, and translated anew.
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr', payload: { again: true } });
  await w.settle();
  assert.deepEqual(w.calls.dels.map((d) => d.path), [HE]);
  assert.equal(w.calls.patches.length, sent + 1);
  assert.equal(w.ocrRec().handed, 'asked');
  // That translation ends (its Hebrew is ours again)...
  w.items.set('/movies?radarrid[]=50', isle([enListed(), { code2: 'he', path: HE, file_size: 70_001 }]));
  await (w.parts as { tick?: () => Promise<void> }).tick?.();
  await w.settle();
  assert.equal(w.trRec().phase, 'done');
  // ...then another Hebrew file is put in its place (a site's, another size): read again leaves it, and says so.
  w.items.set('/movies?radarrid[]=50', isle([enListed(), { code2: 'he', path: HE, file_size: 55_555 }]));
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr', payload: { again: true } });
  await w.settle();
  assert.equal(w.calls.dels.length, 1);
  assert.equal(w.ocrRec().handed, 'hebrew_kept');
  await app.close();
  fs.rmSync(w.root, { recursive: true, force: true });
});

test("read again never deletes a site's Hebrew file that was listed beside ours when our translation ended (review R)", async () => {
  const w = world({ pictures: 120 });
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  const HE = EN.replace(/\.en\.srt$/, '.he.srt');
  // A small Hebrew file from a site (signs and songs, not marked forced), listed first.
  const SITE = EN.replace(/\.en\.srt$/, '.he.hi.srt');
  const enListed = () => ({ code2: 'en', path: EN, file_size: Buffer.byteLength(w.films.get(EN)!) });
  w.items.set('/movies?radarrid[]=50', isle([enListed(), { code2: 'he', path: SITE, file_size: 900 }, { code2: 'he', path: HE, file_size: 70_000 }]));
  await (w.parts as { tick?: () => Promise<void> }).tick?.();
  await w.settle();
  assert.equal(w.trRec().phase, 'done');
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr', payload: { again: true } });
  await w.settle();
  assert.ok(!w.calls.dels.some((d) => d.path === SITE), `deleted: ${JSON.stringify(w.calls.dels.map((d) => d.path))}`);
  // Ours (the engine's own path for the translation, new since the request) is the one replaced.
  assert.deepEqual(w.calls.dels.map((d) => d.path), [HE]);
  await app.close();
  fs.rmSync(w.root, { recursive: true, force: true });
});

test('read again with a Hebrew file of the same size but other content than ours keeps it, and says so', async () => {
  const w = world({ pictures: 120 });
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  const HE = EN.replace(/\.en\.srt$/, '.he.srt');
  const enListed = () => ({ code2: 'en', path: EN, file_size: Buffer.byteLength(w.films.get(EN)!) });
  w.items.set('/movies?radarrid[]=50', isle([enListed(), { code2: 'he', path: HE, file_size: 70_000 }]));
  await (w.parts as { tick?: () => Promise<void> }).tick?.();
  await w.settle();
  // Another file of the very same size put in its place: only its content tells it apart.
  w.films.set(HE, 'a site’s Hebrew of the same size');
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr', payload: { again: true } });
  await w.settle();
  assert.equal(w.calls.dels.length, 0);
  assert.equal(w.ocrRec().handed, 'hebrew_kept');
  await app.close();
  fs.rmSync(w.root, { recursive: true, force: true });
});

test('every text goes with its own picture: a picture the reader finds nothing in, in the middle of a run, never moves the texts after it onto other pictures', async () => {
  const w = world({ pictures: 24 });
  // Picture 6 (index 5) gives no page; its neighbours keep their own texts and times.
  w.reader.skip = 5;
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  const srt = w.films.get(EN)!;
  assert.ok(srt, `no file: ${JSON.stringify(w.ocrRec())}`);
  const cues = srt.trim().split(/\n\n/).map((b) => b.split('\n'));
  // Picture i shows from 10 s + 3 s * i and reads READ[i % 4] (READ[2] is a sound note, left out).
  const at = (sec: number) => cues.find((c) => c[1].startsWith(`00:00:${String(sec).padStart(2, '0')},000`));
  assert.equal(at(25), undefined, 'the picture with no text has a subtitle');
  assert.equal(at(28), undefined, 'the sound note has a subtitle');
  assert.match(at(22)!.slice(2).join(' '), /know/);
  assert.match(at(31)!.slice(2).join(' '), /10 minutes/);
  assert.match(at(34)!.slice(2).join(' '), /know/);
  assert.match(at(37)!.slice(2).join(' '), /Where is the little/);
  await app.close();
  fs.rmSync(w.root, { recursive: true, force: true });
});

test('the reader\'s loop, run for real on real Blu-ray pictures and a blank one, gives each picture the text Tesseract reads in it alone', { skip: !fs.existsSync('/usr/bin/tesseract') && 'no Tesseract here' }, async () => {
  const { readPgs, toPgm } = await import('../src/engines/pgs.ts');
  const { execFileSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-loop-'));
  try {
    const pics = readPgs(new Uint8Array(fs.readFileSync(new URL('./fixtures/pgs/bluray-cut.sup', import.meta.url)))).pictures;
    const files = pics.map((p, i) => {
      const f = path.join(dir, `${String(i + 1).padStart(5, '0')}.pgm`);
      fs.writeFileSync(f, toPgm(p));
      return f;
    });
    // A blank picture in the middle (the reader finds nothing in it).
    const blank = path.join(dir, '00099.pgm');
    fs.writeFileSync(blank, toPgm({ width: 40, height: 20, grey: new Uint8Array(800).fill(255) }));
    const list = [...files.slice(0, 4), blank, ...files.slice(4)];
    fs.writeFileSync(path.join(dir, 'list'), `${list.join('\n')}\n`);
    const out = execFileSync('/bin/sh', ['-c', READER_LOOP, 'sh', path.join(dir, 'list'), 'eng'], { env: { ...process.env, OMP_THREAD_LIMIT: '1' }, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    const { pages, ended } = readPages(out);
    assert.equal(ended.size, list.length);
    assert.deepEqual(pages.get('00099.pgm'), []);
    for (const f of files) {
      const alone = readTsv(execFileSync('/usr/bin/tesseract', [f, 'stdout', '-l', 'eng', '--psm', '6', '-c', 'tessedit_create_tsv=1'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString()).get(1) ?? [];
      assert.deepEqual(pages.get(path.basename(f)), alone, path.basename(f));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the times read are checked against the film\'s own track, not only the copy: a copy out of step with the film is stopped, and nothing is written', async () => {
  const w = world();
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  assert.equal(w.ocrRec().phase, 'handed');
  const f = w.ocrRec().film!;
  assert.equal(f.videoStart, 0);
  assert.equal(f.subStart, 10_000);
  assert.ok(f.checked >= 10, JSON.stringify(f));
  assert.equal(f.medianMs, 0);
  assert.deepEqual(f.sample[0], [10_000, 10_000]);
  await app.close();
  // The film's track is 2.5 s later than the copy read: stopped, said, nothing beside the film.
  const v = world();
  v.filmSays(buildSup(Array.from({ length: 24 }, (_x, i) => ({ start: 12_500 + i * 3_000, end: 14_500 + i * 3_000, text: 'HI' }))));
  const app2 = await v.app();
  await app2.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await v.settle();
  assert.equal(v.ocrRec().phase, 'failed');
  assert.equal(v.ocrRec().reason, 'self_check');
  assert.match(v.ocrRec().words!, /film's own track/);
  assert.equal(v.films.size, 0);
  await app2.close();
  fs.rmSync(w.root, { recursive: true, force: true });
  fs.rmSync(v.root, { recursive: true, force: true });
});

test('a translation asked over a minute after the reading ended marks the reading as earlier; the one the reading handed does not', async () => {
  const w = world();
  const app = await w.app();
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr' });
  await w.settle();
  const ended = w.ocrRec().endedAt!;
  assert.ok(ended);
  const tr = (askedAt: number) => ({ 'movie:50': { kind: 'movie', id: 50, title: 'Glass Isle', page: null, askedAt, phase: 'done', phaseAt: askedAt + 1000, endedAt: askedAt + 1000 } });
  w.mem.set('subtitles.translations', tr(ended + 10));
  assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/movie/50/ocr' })).json().later, undefined);
  w.mem.set('subtitles.translations', tr(ended + 5 * 60_000));
  assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/movie/50/ocr' })).json().later, true);
  await app.close();
});

type FlightParts = {
  reading?: {
    ask: (a: { kind: 'movie' | 'episode'; id: number; title: string; page: string | null; file: string; since: number; lang?: 'he' | 'en' }) => Promise<import('../src/engines/subocr.ts').FlightAsk>;
    now: (kind: 'movie' | 'episode', id: number, askedAt: number) => import('../src/engines/subocr.ts').FlightReading | null;
  };
};

test('an offline copy whose film has only picture subtitles asks the reading once: asked again it joins the same reading, and never starts a second after it ended', async () => {
  const w = world();
  const app = await w.app();
  const reading = (w.parts as FlightParts).reading!;
  assert.ok(reading, 'the routes give the offline copies a way to ask');
  const since = Date.now();
  const a = await reading.ask({ kind: 'movie', id: 50, title: 'Glass Isle', page: '/movies/50', file: VIDEO, since });
  assert.equal(a.ok, true);
  assert.equal(w.ocrRec().by, 'flight');
  const askedAt = w.ocrRec().askedAt;
  assert.ok(['waiting', 'working'].includes(reading.now('movie', 50, askedAt)!.phase));
  // Asked again (a restart between the ask and its answer being saved): the same reading.
  const b = await reading.ask({ kind: 'movie', id: 50, title: 'Glass Isle', page: '/movies/50', file: VIDEO, since });
  assert.deepEqual(b, { ok: true, askedAt });
  await w.settle();
  const now = reading.now('movie', 50, askedAt)!;
  assert.equal(now.phase, 'read');
  assert.equal(now.handed, 'asked');
  assert.ok(now.translation, 'the Hebrew translation it handed over is followed');
  assert.ok(w.films.get(EN), 'the English file is beside the film, where the copies look for it');
  // Ended: asked again with the same intent, it is that reading (the English file it wrote is ours), never a second.
  const c = await reading.ask({ kind: 'movie', id: 50, title: 'Glass Isle', page: '/movies/50', file: VIDEO, since });
  assert.deepEqual(c, { ok: true, askedAt });
  assert.equal(w.ocrRec().askedAt, askedAt);
  await app.close();
});

test('an offline copy is refused a reading of another video than the one it was made of, or of a film with an English text file; a silent engine tells nothing', async () => {
  const w = world();
  const app = await w.app();
  const reading = (w.parts as FlightParts).reading!;
  const other = await reading.ask({ kind: 'movie', id: 50, title: 'Glass Isle', page: '/movies/50', file: '/data/Movies/Glass Isle (2031)/Glass Isle (old).mkv', since: Date.now() });
  assert.deepEqual(other, { ok: false, why: 'other_file' });
  w.items.set('/movies?radarrid[]=50', isle([{ code2: 'en', path: EN, file_size: 40_000 }]));
  const en = await reading.ask({ kind: 'movie', id: 50, title: 'Glass Isle', page: '/movies/50', file: VIDEO, since: Date.now() });
  assert.deepEqual(en, { ok: false, why: 'english_present' });
  w.items.delete('/movies?radarrid[]=50');
  const silent = await reading.ask({ kind: 'movie', id: 50, title: 'Glass Isle', page: '/movies/50', file: VIDEO, since: Date.now() });
  assert.equal(silent.ok, false);
  assert.equal(!silent.ok && silent.again, true);
  assert.equal(w.ocrRec(), undefined, 'nothing asked');
  await app.close();
});

test('the translation a reading handed over is followed for an offline copy until it ends; replaced by a later one it is said as no longer known, never followed for ever', async () => {
  const w = world();
  const app = await w.app();
  const reading = (w.parts as FlightParts).reading!;
  await reading.ask({ kind: 'movie', id: 50, title: 'Glass Isle', page: '/movies/50', file: VIDEO, since: Date.now() });
  const askedAt = w.ocrRec().askedAt;
  await w.settle();
  assert.equal(reading.now('movie', 50, askedAt)!.handed, 'asked');
  // A later translation of the title (a tap) takes the record's place.
  const tr = w.trRec();
  w.mem.set('subtitles.translations', { 'movie:50': { ...tr, askedAt: Date.now() + 60_000, fromOcr: undefined } });
  assert.equal(reading.now('movie', 50, askedAt)!.translation, 'gone');
  w.mem.set('subtitles.translations', {});
  assert.equal(reading.now('movie', 50, askedAt)!.translation, 'gone');
  await app.close();
});

test('a film whose Hebrew subtitles are only pictures is read in Hebrew for an offline copy: the Hebrew model reads it, the Hebrew file beside the film carries the direction marks, and nothing is translated', async () => {
  const w = world({ probe: probeHe });
  const app = await w.app();
  const reading = (w.parts as FlightParts).reading!;
  const a = await reading.ask({ kind: 'movie', id: 50, title: 'Glass Isle', page: '/movies/50', file: VIDEO, since: Date.now(), lang: 'he' });
  assert.equal(a.ok, true);
  assert.equal(w.ocrRec().lang, 'he');
  await w.settle();
  const askedAt = w.ocrRec().askedAt;
  const now = reading.now('movie', 50, askedAt)!;
  assert.equal(now.phase, 'read', `${w.ocrRec().phase}: ${w.ocrRec().reason} ${w.ocrRec().words}`);
  assert.equal(now.handed, 'hebrew_read');
  assert.equal(now.translation, undefined, 'nothing handed to a translation');
  assert.equal(w.trRec(), undefined, 'no translation asked');
  // The plain (not forced) Hebrew track, read with the Hebrew model; the reader's self-test read Hebrew too.
  const extract = w.calls.exec.find((x) => x.includes('ffmpeg'))!;
  assert.equal(extract[extract.indexOf('-map') + 1], '0:2');
  const runs = w.calls.docker.filter((x) => x[0] === 'run' && x.some((y) => y.startsWith('/work/batch-')));
  assert.ok(runs.length > 0 && runs.every((x) => x.at(-1) === 'heb'), 'every run reads with the Hebrew model');
  assert.ok(w.calls.docker.some((x) => x.includes('/work/shalom.pgm') && x.includes('heb')), 'the self-test read a Hebrew word');
  const text = w.films.get(HE)!;
  assert.ok(text, 'the Hebrew file is written beside the film');
  assert.equal(w.films.get(EN), undefined, 'no English file');
  // Each Hebrew line wrapped in the owner's marks (9.22), cleaned by the Hebrew rules: no English word rule, no note.
  assert.match(text, /\u202B- שלום, מה שלומך\?\u202C/);
  assert.match(text, /\u202Bאני בסדר\.\u202C\n\u202Bתודה\u202C/);
  assert.doesNotMatch(text, /מוזיקה/);
  assert.ok(w.calls.scans > 0, 'the subtitle engine is asked to look at the film\'s files again (it lists the new Hebrew file)');
  await app.close();
});

test('a Hebrew reading is refused while a Hebrew text file is beside the film, and a film with no Hebrew picture track is not read in Hebrew', async () => {
  const w = world({ probe: probeHe });
  const app = await w.app();
  const reading = (w.parts as FlightParts).reading!;
  w.items.set('/movies?radarrid[]=50', isle([{ code2: 'he', path: HE, file_size: 40_000 }]));
  assert.deepEqual(await reading.ask({ kind: 'movie', id: 50, title: 'Glass Isle', page: '/movies/50', file: VIDEO, since: Date.now(), lang: 'he' }), { ok: false, why: 'hebrew_present' });
  assert.equal(w.ocrRec(), undefined);
  await app.close();
  // English picture tracks only: nothing Hebrew to read.
  const v = world();
  const app2 = await v.app();
  await (v.parts as FlightParts).reading!.ask({ kind: 'movie', id: 50, title: 'Glass Isle', page: '/movies/50', file: VIDEO, since: Date.now(), lang: 'he' });
  await v.settle();
  assert.equal(v.ocrRec().phase, 'failed');
  assert.equal(v.ocrRec().reason, 'no_picture_track');
  assert.equal(v.films.get(HE), undefined);
  await app2.close();
});

test('a reader whose Hebrew model fails its self-test ends a Hebrew reading plainly, and English readings still go on', async () => {
  const w = world({ probe: probeHe });
  const docker = (w.parts.ocr as { docker: (a: string[], l: number) => Promise<string> }).docker;
  (w.parts.ocr as { docker: unknown }).docker = async (args: string[], limit: number) => {
    if (args[0] === 'run' && args.includes('/work/shalom.pgm')) throw new Error(`docker ${args.join(' ')} failed (1): Failed loading language 'heb'`);
    return docker(args, limit);
  };
  const app = await w.app();
  await (w.parts as FlightParts).reading!.ask({ kind: 'movie', id: 50, title: 'Glass Isle', page: '/movies/50', file: VIDEO, since: Date.now(), lang: 'he' });
  await w.settle();
  assert.equal(w.ocrRec().phase, 'failed');
  assert.equal(w.ocrRec().reason, 'reader_broken');
  assert.match(w.ocrRec().words!, /Hebrew.*Failed loading language 'heb'/);
  assert.equal(w.calls.runs.length, 0, 'no film read');
  // An English reading (the film's English pictures) is not held by it: the English model passed its own self-test.
  w.tracks(probe);
  await app.inject({ method: 'POST', url: '/api/subtitles/movie/50/ocr', payload: {} });
  await w.settle();
  assert.equal(w.ocrRec().lang, undefined);
  assert.equal(w.ocrRec().phase, 'handed', `${w.ocrRec().reason} ${w.ocrRec().words}`);
  await app.close();
});

test('the reader\'s image carries the Hebrew model, and a Hebrew word drawn here is read back by it (the self-test)', { skip: !fs.existsSync('/usr/bin/tesseract') && 'no Tesseract here' }, async () => {
  assert.match(READER_DOCKERFILE, /tesseract-ocr-data-heb=5\.3\.4-r0/);
  const t = selfTestArgs('/w');
  assert.deepEqual(t.hebrew.slice(t.hebrew.indexOf('--entrypoint')), ['--entrypoint', '/usr/bin/timeout', READER_IMAGE, '-s', 'KILL', '50', '/usr/bin/tesseract', '/work/shalom.pgm', 'stdout', '-l', 'heb', '--psm', '7']);
  assert.equal(readerArgs('/w', 'batch-0001.list', 'he').at(-1), 'heb');
  const { execFileSync } = await import('node:child_process');
  const langs = execFileSync('/usr/bin/tesseract', ['--list-langs'], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  if (!/^heb$/m.test(langs)) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-he-'));
  try {
    const f = path.join(dir, 'shalom.pgm');
    fs.writeFileSync(f, shalomPgm());
    assert.equal(execFileSync('/usr/bin/tesseract', [f, 'stdout', '-l', 'heb', '--psm', '7'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(), 'שלום');
    // The reader's own loop with the Hebrew model: the word in logical order.
    fs.writeFileSync(path.join(dir, 'list'), `${f}\n`);
    const out = execFileSync('/bin/sh', ['-c', READER_LOOP, 'sh', path.join(dir, 'list'), 'heb'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    assert.deepEqual(readPages(out).pages.get('shalom.pgm'), ['שלום']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
