import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enginePathOf, insideTracks, phoneText, takeInside, INSIDE_EXTRACT_LIMIT_MS, type InsideParts } from '../src/offline/offsubs.ts';

/** ffprobe's answer for a made-up 4K film with many tracks inside (the shape of the owner's film of 2 December 2026). */
const PROBE = JSON.stringify({
  streams: [
    { index: 2, codec_name: 'hdmv_pgs_subtitle', tags: { language: 'heb' }, disposition: { forced: 0 } },
    { index: 3, codec_name: 'subrip', tags: { language: 'eng', title: 'English [SDH]' }, disposition: { forced: 0, hearing_impaired: 1 } },
    { index: 4, codec_name: 'subrip', tags: { language: 'eng', title: 'English [Forced]' }, disposition: { forced: 1 } },
    { index: 5, codec_name: 'subrip', tags: { language: 'eng', title: 'English' }, disposition: { forced: 0 } },
    { index: 6, codec_name: 'subrip', tags: { language: 'heb', title: 'Hebrew Forced' }, disposition: { forced: 0 } },
    { index: 7, codec_name: 'ass', tags: { language: 'heb' }, disposition: { forced: 0 } },
    { index: 8, codec_name: 'subrip', tags: { language: 'fre' }, disposition: { forced: 0 } },
    { index: 9, codec_name: 'subrip', tags: { language: 'he' }, disposition: { forced: 0, hearing_impaired: 0 } },
  ],
});
const SRT = (word: string, n = 40) => Array.from({ length: n }, (_, i) => `${i + 1}\n00:00:${String(i).padStart(2, '0')},000 --> 00:00:${String(i).padStart(2, '0')},900\n${word} ${i} and some more words of the line\n`).join('\n');

test('of a language, a normal text track comes first, then one for the hard of hearing, then a forced one; picture tracks are never taken', () => {
  assert.deepEqual(insideTracks(PROBE, 'en').text.map((t) => [t.index, t.kind]), [[5, 'normal'], [3, 'sdh'], [4, 'forced']]);
  assert.deepEqual(insideTracks(PROBE, 'he').text.map((t) => [t.index, t.codec, t.kind]), [[7, 'ass', 'normal'], [9, 'subrip', 'normal'], [6, 'subrip', 'forced']]);
  assert.equal(insideTracks(PROBE, 'he').pictures, 1);
  const pgsOnly = JSON.stringify({ streams: [{ index: 2, codec_name: 'hdmv_pgs_subtitle', tags: { language: 'heb' } }, { index: 3, codec_name: 'dvd_subtitle', tags: { language: 'eng' } }] });
  assert.deepEqual(insideTracks(pgsOnly, 'he'), { text: [], pictures: 1 });
  assert.throws(() => insideTracks('{"oops":1}', 'he'));
});

test("a library file's place inside the engines: the main library is /data, another library disk is /disks/<slug>; anything else is none", () => {
  const disks = [{ slug: 'fast', root: '/Volumes/Fast/CineHarbor' }, { slug: 'big2', root: '/Volumes/Big 2/CineHarbor' }];
  assert.equal(enginePathOf('/Volumes/Big/CineHarbor/Movies/A (2020)/A.mkv', '/Volumes/Big/CineHarbor', disks), '/data/Movies/A (2020)/A.mkv');
  assert.equal(enginePathOf('/Volumes/Big 2/CineHarbor/TV/S/E.mkv', '/Volumes/Big/CineHarbor', disks), '/disks/big2/TV/S/E.mkv');
  assert.equal(enginePathOf('/Volumes/Big/CineHarborOld/x.mkv', '/Volumes/Big/CineHarbor', disks), null, 'a folder that only begins with the same letters is not it');
  assert.equal(enginePathOf('/Users/someone/Movies/a.mkv', '/Volumes/Big/CineHarbor', disks), null);
});

function parts(o: { files: Record<string, string>; probe?: string; failExtract?: string } = { files: {} }) {
  const runs: string[][] = [];
  const removed: string[] = [];
  const p: InsideParts = {
    exec: async (args, limitMs) => {
      runs.push(args);
      if (args.includes('ffprobe')) return o.probe ?? PROBE;
      assert.equal(limitMs, INSIDE_EXTRACT_LIMIT_MS);
      if (o.failExtract) throw new Error(o.failExtract);
      return '';
    },
    work: { inside: '/config/cineharbor-offline', mac: '/mac/bazarr/cineharbor-offline' },
    read: async (f) => {
      const name = f.split('/').pop()!;
      if (!(name in o.files)) throw new Error('ENOENT');
      return o.files[name];
    },
    remove: async (f) => void removed.push(f),
  };
  return { p, runs, removed };
}

test('both languages come out of the film in one pass of ffmpeg, into the work folder, which is left empty', async () => {
  const { p, runs, removed } = parts({ files: { 'abcd.he.srt': SRT('שלום'), 'abcd.en.srt': SRT('hello') } });
  const got = await takeInside(p, '/data/Movies/A/A.mkv', ['he', 'en'], 'abcd');
  assert.equal(got.he?.ok && got.he.track, 7);
  assert.equal(got.en?.ok && got.en.track, 5);
  assert.equal(runs.length, 2, 'the look, then one pass');
  const pass = runs[1];
  assert.deepEqual(pass.slice(0, 4), ['timeout', '-s', 'KILL', String((INSIDE_EXTRACT_LIMIT_MS - 15_000) / 1000)], 'ended inside the container before Core stops waiting');
  assert.ok(pass.join(' ').includes('-map 0:7 -c:s srt -f srt /config/cineharbor-offline/abcd.he.srt -map 0:5 -c:s srt -f srt /config/cineharbor-offline/abcd.en.srt'));
  assert.ok(!pass.some((a) => a.startsWith('/data/') && a !== '/data/Movies/A/A.mkv'), 'nothing written beside the film');
  assert.deepEqual(removed.sort(), ['/mac/bazarr/cineharbor-offline/abcd.en.srt', '/mac/bazarr/cineharbor-offline/abcd.he.srt']);
});

test('a track whose result is too small to be a subtitle is not used: the next one of that language is tried', async () => {
  const files: Record<string, string> = { 'abcd.he.srt': SRT('x', 1) };
  const { p, runs } = parts({ files });
  const exec = p.exec;
  p.exec = async (args, ms) => {
    // The second Hebrew track (0:9) is a real subtitle.
    if (args.includes('0:9')) files['abcd.he.srt'] = SRT('שלום');
    return exec(args, ms);
  };
  const got = await takeInside(p, '/data/Movies/A/A.mkv', ['he'], 'abcd');
  assert.equal(got.he?.ok && got.he.track, 9);
  assert.equal(runs.length, 3, 'the look, the first track, the second');
});

test('nothing to take: a language with picture tracks only, or none at all, is said as such', async () => {
  const { p } = parts({ files: {}, probe: JSON.stringify({ streams: [{ index: 2, codec_name: 'hdmv_pgs_subtitle', tags: { language: 'heb' } }] }) });
  assert.deepEqual(await takeInside(p, '/data/x.mkv', ['he', 'en'], 'abcd'), { he: { ok: false, why: 'pictures_only' }, en: { ok: false, why: 'no_track' } });
});

test("a pass that fails says the step and its exit code, never the film's name or folder; one the container did not run, or that passed its limit, is worth another try", async () => {
  const name = "/data/Movies/Film's Name (2020)/Film's Name.mkv";
  const code = parts({ files: {}, failExtract: `docker exec cineharbor-bazarr ffmpeg failed (1): ${name}: Invalid data found` });
  const a = await takeInside(code.p, name, ['he'], 'abcd');
  assert.deepEqual(a.he, { ok: false, why: 'extract_failed', detail: 'taking the track 0:7 out of the film (ffmpeg): exit code 1' });
  const gone = parts({ files: {}, failExtract: 'docker exec failed (1): Error response from daemon: Container abc is restarting' });
  const g = (await takeInside(gone.p, name, ['he'], 'abcd')).he;
  assert.equal(g && !g.ok && g.again, true);
  const late = parts({ files: {}, failExtract: 'docker exec … timed out after 20 minutes' });
  const l = (await takeInside(late.p, name, ['he'], 'abcd')).he;
  assert.equal(l && !l.ok && l.again, true);
  assert.ok(!JSON.stringify([a, g, l]).includes('Film'));
  assert.deepEqual(code.removed, ['/mac/bazarr/cineharbor-offline/abcd.he.srt'], 'its own work file removed whatever happened');
});

test('Hebrew lines reach the phone with the direction marks the library uses; English as it came', () => {
  const he = '1\n00:00:01,000 --> 00:00:02,000\nשלום, עולם.\n';
  assert.equal(phoneText('he', he, 'wrap'), '1\n00:00:01,000 --> 00:00:02,000\n‫שלום, עולם.‬\n');
  assert.equal(phoneText('he', he, 'off'), he);
  assert.equal(phoneText('en', 'x', 'wrap'), 'x');
});
