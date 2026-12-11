import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OfflineProbe, PROBE_KEY, PROBE_VERSION, firstPlaylist, pieces, probeLine, probePath, type ProbeDeps, type ProbeRecord } from '../src/offline/probe.ts';

const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1920x1080\nsession/abc/base/index.m3u8\n';
const VARIANT = (n: number) => `#EXTM3U\n#EXT-X-TARGETDURATION:4\n${Array.from({ length: n }, (_, i) => `#EXTINF:4.000000,\n${String(i).padStart(5, '0')}.ts`).join('\n')}\n#EXT-X-ENDLIST\n`;

function world(o: { pieces?: number; free?: () => boolean; film?: boolean } = {}) {
  const mem = new Map<string, unknown>();
  const w = { now: 1_000_000, asked: [] as string[], stopped: [] as string[], logs: [] as string[] };
  const d: ProbeDeps = {
    get: <T,>(k: string) => (mem.has(k) ? (mem.get(k) as T) : null),
    set: (k, v) => void mem.set(k, v),
    free: o.free ?? (() => true),
    film: async () => (o.film === false ? null : { ratingKey: '42', resolution: '4k', codec: 'hevc', durationSec: 7200 }),
    text: async (p) => (w.asked.push(p), p.includes('start.m3u8') ? MASTER : VARIANT(o.pieces ?? 300)),
    bytes: async (p) => {
      w.asked.push(p);
      w.now += 1000; // a 4-second piece made in one second: four times the film's speed
      return 2_000_000;
    },
    cpu: async () => 30,
    hwFull: async () => true,
    stop: async (s) => void w.stopped.push(s),
    log: (m) => w.logs.push(m),
    now: () => w.now,
  };
  return { d, w, mem, rec: () => mem.get(PROBE_KEY) as ProbeRecord };
}

test("the measure asks Plex for 1080p H.264 at 4 Mb/s with two channels and no subtitles, as a phone, and reads Plex's playlists", () => {
  const p = probePath('42', 'cineharbor-offline-probe-x', '0.9.358');
  const q = new URLSearchParams(p.split('?')[1]);
  assert.equal(q.get('videoResolution'), '1920x1080');
  assert.equal(q.get('maxVideoBitrate'), '4000');
  assert.equal(q.get('audioChannelCount'), '2');
  assert.equal(q.get('subtitles'), 'none');
  assert.equal(q.get('directStream'), '0');
  assert.equal(firstPlaylist(MASTER, '/video/:/transcode/universal/start.m3u8?x=1'), '/video/:/transcode/universal/session/abc/base/index.m3u8');
  const list = pieces(VARIANT(3), '/video/:/transcode/universal/session/abc/base/index.m3u8');
  assert.deepEqual(list.map((x) => x.path), ['00000', '00001', '00002'].map((n) => `/video/:/transcode/universal/session/abc/base/${n}.ts`));
  assert.equal(list[0].sec, 4);
});

test('one measure of ten minutes of film, saved before Plex is asked and once at its end; Plex\'s conversion ended; never made again', async () => {
  const { d, w, rec } = world();
  const probe = new OfflineProbe(d, '0.9.358');
  assert.equal(await probe.maybeRun(), 'done');
  const r = rec();
  assert.equal(r.version, PROBE_VERSION);
  assert.equal(r.contentSec, 600, 'ten minutes of film');
  assert.equal(r.wallSec, 150, 'at four times its speed');
  assert.equal(r.bytes, 150 * 2_000_000);
  assert.equal(r.cpuAvg, 30);
  assert.equal(r.hwFull, true);
  assert.equal(w.stopped.length, 1, "Plex's conversion is ended");
  assert.match(probeLine(r), /4\.0x the film's own speed/);
  assert.match(probeLine(r), /1\.8 GB per hour of film/);
  assert.ok(!/42/.test(probeLine(r)), 'no title nor key in the line');
  // Measured: never again by itself.
  w.asked.length = 0;
  assert.equal(await probe.maybeRun(), null);
  assert.equal(w.asked.length, 0);
});

test('a viewing that begins ends the measure at once, and the Mac busy at the start starts nothing', async () => {
  let pieceCount = 0;
  const { d, rec } = world({ free: () => pieceCount < 5 });
  const bytes = d.bytes;
  d.bytes = async (p, c, l) => (pieceCount++, bytes(p, c, l));
  assert.equal(await new OfflineProbe(d, 'x').maybeRun(), 'viewing');
  assert.equal(rec().end, 'viewing');
  assert.equal(rec().contentSec, 20);

  const busy = world({ free: () => false });
  assert.equal(await new OfflineProbe(busy.d, 'x').maybeRun(), null);
  assert.equal(busy.rec(), undefined, 'nothing saved, nothing asked');
  assert.equal(busy.w.asked.length, 0);
});

test('a measure a restart cut is said as such and not run again by itself; Plex refusing and no film are said', async () => {
  const { d, mem, rec, w } = world();
  mem.set(PROBE_KEY, { version: PROBE_VERSION, startedAt: 5 } satisfies ProbeRecord);
  assert.equal(await new OfflineProbe(d, 'x').maybeRun(), null);
  assert.equal(rec().end, 'cut_by_restart');
  assert.equal(await new OfflineProbe(d, 'x').maybeRun(), null);
  assert.equal(w.asked.length, 0);

  const refused = world();
  refused.d.text = async () => {
    throw new Error('400');
  };
  assert.equal(await new OfflineProbe(refused.d, 'x').maybeRun(), 'refused');
  assert.equal(refused.w.stopped.length, 1);

  const none = world({ film: false });
  assert.equal(await new OfflineProbe(none.d, 'x').maybeRun(), 'no_film');
  assert.match(probeLine(none.rec()), /no film/);
});

test('two asks at once are one measure', async () => {
  const { d, w } = world();
  const p = new OfflineProbe(d, 'x');
  const [a, b] = await Promise.all([p.maybeRun(), p.maybeRun()]);
  assert.equal(a, 'done');
  assert.equal(b, 'done');
  assert.equal(w.asked.filter((x) => x.includes('start.m3u8')).length, 1);
});
