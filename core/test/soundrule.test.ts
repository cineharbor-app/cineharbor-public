// English sound by default (plex/sound.ts, `chooseEnglishSound` and `PlexClient.preferSound` in plex/plex.ts):
// which track is chosen for one file, and how each file is judged only once. Plex is a small HTTP server on this
// machine that answers the item's metadata the way the subtitle picker's tests shape it. Made-up titles only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chooseEnglishSound, PlexClient, trackLanguage, type SoundStream } from '../src/plex/plex.ts';
import { CHANGES, JUDGED, JUDGED_MAX, noteSoundChanges, soundCandidate, soundMemory, type SoundChanges } from '../src/plex/sound.ts';

type S = SoundStream;
const t = (id: number, languageCode: string | undefined, o: Partial<S> = {}): S => ({ id, languageCode, ...o });
const pick = (audio: S[]) => chooseEnglishSound(audio)?.stream.id ?? null;

test('a file that would start in French with an English track gets the English one', () => {
  assert.equal(pick([t(1, 'fre', { selected: true, channels: 6 }), t(2, 'eng', { channels: 2 })]), 2);
  assert.equal(chooseEnglishSound([t(1, 'fre', { selected: true, language: 'Français' }), t(2, 'eng')])!.from.language, 'Français');
});

test('a file that already starts in English is left alone', () => {
  assert.equal(pick([t(1, 'fre'), t(2, 'eng', { selected: true })]), null);
});

test('a Hebrew track that is selected stays (a dubbed film stays dubbed)', () => {
  assert.equal(pick([t(1, 'heb', { selected: true }), t(2, 'eng', { channels: 6 })]), null);
  assert.equal(pick([t(1, undefined, { language: 'עברית', selected: true }), t(2, 'eng')]), null);
});

test('a selected track whose language is not known is left alone (it may be the English one)', () => {
  for (const unknown of [undefined, 'und', 'zxx', 'mis', 'mul', 'unknown', 'UND'])
    assert.equal(pick([t(1, unknown, { selected: true }), t(2, 'eng')]), null, String(unknown));
  assert.equal(pick([t(1, undefined, { languageTag: 'und', language: 'Unknown', selected: true }), t(2, 'eng')]), null);
});

test('nothing is chosen when no track is marked selected, or when there is one track only', () => {
  assert.equal(pick([t(1, 'fre'), t(2, 'eng')]), null);
  assert.equal(pick([t(1, 'fre', { selected: true })]), null);
  assert.equal(pick([]), null);
});

test('a commentary with more channels is not the English chosen; the most channels win, the first when equal', () => {
  assert.equal(pick([t(1, 'fre', { selected: true }), t(2, 'eng', { channels: 2 }), t(3, 'eng', { channels: 6, title: "Director's Commentary" })]), 2);
  assert.equal(pick([t(1, 'fre', { selected: true }), t(2, 'eng', { channels: 2 }), t(3, 'eng', { channels: 6 })]), 3);
  assert.equal(pick([t(1, 'fre', { selected: true }), t(2, 'eng', { channels: 6 }), t(3, 'eng', { channels: 6 })]), 2);
});

test('an English track that is only a description for the blind is not chosen', () => {
  for (const title of ['Audio Description', 'Descriptive Audio', 'Described Video', 'Visually Impaired', 'English AD', 'Commentary', 'Comments by the crew'])
    assert.equal(pick([t(1, 'fre', { selected: true }), t(2, 'eng', { displayTitle: title })]), null, title);
  // "AD" as a word only: a track named "Shadow" is the film.
  assert.equal(pick([t(1, 'fre', { selected: true }), t(2, 'eng', { title: 'Shadow mix' })]), 2);
});

test('languages are read the subtitle way: eng, en, English, en-US are English, fr-CA is another language', () => {
  for (const x of [{ languageCode: 'eng' }, { languageTag: 'en' }, { language: 'English' }, { languageTag: 'en-US' }]) assert.equal(trackLanguage(x), 'en', JSON.stringify(x));
  assert.equal(trackLanguage({ languageTag: 'fr-CA' }), 'other');
  assert.equal(trackLanguage({ languageCode: 'heb' }), 'he');
  assert.equal(trackLanguage({ languageCode: 'iw' }), 'he');
  assert.equal(trackLanguage({}), 'unknown');
  assert.equal(pick([t(1, undefined, { languageTag: 'fr-CA', selected: true }), t(2, undefined, { languageTag: 'en-US' })]), 2);
  assert.equal(pick([t(1, undefined, { languageTag: 'en-US', selected: true }), t(2, 'eng')]), null);
});

// --- E2: one file is judged once, against a Plex on this machine ---------------------------------------------

type St = { id: number; streamType: number; languageCode?: string; selected?: boolean; channels?: number };
/** Plex: `/library/metadata/1` answers `media()`; PUT /library/parts answers `put()` (200 by default). */
async function fakePlex(media: () => { Part: { id: number; Stream: St[] }[] }[], put: () => number = () => 200, putDelayMs = 0) {
  const puts: string[] = [];
  const srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'PUT') {
      puts.push(req.url!);
      res.statusCode = put();
      return void setTimeout(() => res.end('{}'), putDelayMs);
    }
    res.end(JSON.stringify({ MediaContainer: { Metadata: [{ type: 'movie', Media: media() }] } }));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const c = new PlexClient('t', 'c', `http://127.0.0.1:${(srv.address() as { port: number }).port}`);
  return { c, puts, close: () => srv.close() };
}

class MemState {
  m = new Map<string, unknown>();
  get<T>(k: string) {
    return (this.m.get(k) as T) ?? null;
  }
  set(k: string, v: unknown) {
    this.m.set(k, structuredClone(v));
  }
}

const french = (part: number): { Part: { id: number; Stream: St[] }[] } => ({
  Part: [{ id: part, Stream: [{ id: part * 10 + 1, streamType: 2, languageCode: 'fre', selected: true, channels: 6 }, { id: part * 10 + 2, streamType: 2, languageCode: 'eng', channels: 6 }, { id: part * 10 + 3, streamType: 3, languageCode: 'heb' }] }],
});

test('a file judged once is not judged again, although French is selected again later (the owner chose it)', async () => {
  const p = await fakePlex(() => [french(7)]);
  const state = new MemState();
  try {
    const r = await p.c.preferSound('1', soundMemory(state as never));
    assert.deepEqual(r.changed, [{ partId: 7, from: 'fre' }]);
    assert.deepEqual(p.puts, ['/library/parts/7?audioStreamID=72&allParts=1']);
    assert.equal(soundMemory(state as never).get(7), 72);
    // Plex still says French (the owner chose it again in the Plex app): left alone.
    const again = await p.c.preferSound('1', soundMemory(state as never));
    assert.deepEqual([again.changed, again.already, p.puts.length], [[], 1, 1]);
  } finally {
    p.close();
  }
});

test('a write Plex did not take records nothing, and the next occasion writes', async () => {
  let status = 500;
  const p = await fakePlex(() => [french(7)], () => status);
  const state = new MemState();
  try {
    const r = await p.c.preferSound('1', soundMemory(state as never));
    assert.equal(r.changed.length, 0);
    assert.match(r.failed ?? '', /HTTP 500/);
    assert.equal(soundMemory(state as never).get(7), null);
    status = 200;
    const next = await p.c.preferSound('1', soundMemory(state as never));
    assert.equal(next.changed.length, 1);
    assert.equal(p.puts.length, 2);
    assert.equal(soundMemory(state as never).get(7), 72);
  } finally {
    p.close();
  }
});

test('a file left alone is recorded as looked at (0); a file with one sound track is not recorded', async () => {
  const p = await fakePlex(() => [
    { Part: [{ id: 8, Stream: [{ id: 81, streamType: 2, languageCode: 'eng', selected: true }, { id: 82, streamType: 2, languageCode: 'fre' }] }] },
    { Part: [{ id: 9, Stream: [{ id: 91, streamType: 2, languageCode: 'fre', selected: true }, { id: 92, streamType: 3, languageCode: 'eng' }] }] },
  ]);
  const state = new MemState();
  try {
    const r = await p.c.preferSound('1', soundMemory(state as never));
    assert.deepEqual([r.left, r.oneTrack, r.changed.length, p.puts.length], [1, 1, 0, 0]);
    assert.deepEqual(state.get(JUDGED), { p8: 0 });
  } finally {
    p.close();
  }
});

test('an item with two versions has each file judged and recorded on its own', async () => {
  const p = await fakePlex(() => [french(11), french(12)]);
  const state = new MemState();
  try {
    const r = await p.c.preferSound('1', soundMemory(state as never));
    assert.deepEqual(r.changed.map((x) => x.partId).sort(), [11, 12]);
    assert.deepEqual(p.puts.sort(), ['/library/parts/11?audioStreamID=112&allParts=1', '/library/parts/12?audioStreamID=122&allParts=1']);
    assert.deepEqual([soundMemory(state as never).get(11), soundMemory(state as never).get(12)], [112, 122]);
  } finally {
    p.close();
  }
});

test('the memory keeps the newest 20,000 files, the oldest written first to go', () => {
  const state = new MemState();
  // Written newest-numbered first: the trim must follow the order of writing, not the part numbers.
  const all: Record<string, number> = {};
  for (let i = JUDGED_MAX; i >= 1; i--) all[`p${i}`] = 0;
  state.set(JUDGED, all);
  soundMemory(state as never).set(30_000, 301);
  const kept = state.get<Record<string, number>>(JUDGED)!;
  assert.equal(Object.keys(kept).length, JUDGED_MAX);
  assert.equal(kept[`p${JUDGED_MAX}`], undefined); // the first one written went
  assert.equal(kept.p1, 0);
  assert.equal(kept.p30000, 301);
});

// --- pass 2: the mark, the count, the versions, the language codes, what is kept of a failure -----------------

test('a file with several tracks and no selected mark is not recorded: what Plex would play is not known', async () => {
  const p = await fakePlex(() => [{ Part: [{ id: 7, Stream: [{ id: 71, streamType: 2, languageCode: 'fre' }, { id: 72, streamType: 2, languageCode: 'eng' }] }] }]);
  const state = new MemState();
  try {
    const r = await p.c.preferSound('1', soundMemory(state as never));
    assert.deepEqual([r.noMark, r.left, r.changed.length, p.puts.length], [1, 0, 0, 0]);
    assert.equal(state.get(JUDGED), null);
  } finally {
    p.close();
  }
});

test('two judgments of one file at the same moment count it once (both may write the same track)', async () => {
  // Plex takes its time with the write, so both judgments read the file as not judged before either records it.
  const p = await fakePlex(() => [french(7)], () => 200, 80);
  const state = new MemState();
  try {
    const [a, b] = await Promise.all([p.c.preferSound('1', soundMemory(state as never)), p.c.preferSound('1', soundMemory(state as never))]);
    for (const r of [a, b]) noteSoundChanges(state as never, r);
    assert.equal(a.changed.length + b.changed.length, 1);
    assert.equal(a.already + b.already, 1);
    assert.equal(state.get<SoundChanges>(CHANGES)!.count, 1);
    assert.equal(state.get<SoundChanges>(CHANGES)!.recent.length, 1);
    assert.equal(soundMemory(state as never).get(7), 72);
  } finally {
    p.close();
  }
});

const hebrew = (part: number) => ({ Part: [{ id: part, Stream: [{ id: part * 10 + 1, streamType: 2, languageCode: 'heb', selected: true }, { id: part * 10 + 2, streamType: 2, languageCode: 'eng' }] }] });
const undetermined = (part: number) => ({ Part: [{ id: part, Stream: [{ id: part * 10 + 1, streamType: 2, languageCode: 'und', selected: true }, { id: part * 10 + 2, streamType: 2, languageCode: 'eng' }] }] });

test('an item with two versions where another version starts in Hebrew, or in a language not known, is left alone as a whole', async () => {
  for (const other of [hebrew(12), undetermined(12), { Part: [{ id: 12, Stream: [{ id: 121, streamType: 2, languageCode: 'heb', selected: true }] }] }]) {
    const p = await fakePlex(() => [french(11), other]);
    const state = new MemState();
    try {
      const r = await p.c.preferSound('1', soundMemory(state as never));
      assert.deepEqual([r.changed.length, p.puts.length, r.versions], [0, 0, 2], JSON.stringify(other));
      // Recorded as left alone: the French version is never changed on a later occasion either.
      assert.equal(soundMemory(state as never).get(11), 0);
    } finally {
      p.close();
    }
  }
});

test('an item with two versions where another version has no mark yet is not changed and not recorded', async () => {
  const p = await fakePlex(() => [french(11), { Part: [{ id: 12, Stream: [{ id: 121, streamType: 2, languageCode: 'heb' }, { id: 122, streamType: 2, languageCode: 'eng' }] }] }]);
  const state = new MemState();
  try {
    const r = await p.c.preferSound('1', soundMemory(state as never));
    assert.deepEqual([r.changed.length, p.puts.length, r.noMark], [0, 0, 1]);
    assert.equal(state.get(JUDGED), null);
  } finally {
    p.close();
  }
});

test('the last changes say when a changed item had several versions', async () => {
  const p = await fakePlex(() => [french(11), french(12)]);
  const state = new MemState();
  try {
    const r = await p.c.preferSound('1', soundMemory(state as never));
    noteSoundChanges(state as never, r);
    assert.deepEqual(state.get<SoundChanges>(CHANGES)!.recent.map((x) => x.versions), [2, 2]);
    const one = await fakePlex(() => [french(13)]);
    try {
      noteSoundChanges(state as never, await one.c.preferSound('1', soundMemory(state as never)));
      assert.equal(state.get<SoundChanges>(CHANGES)!.recent[0].versions, undefined);
    } finally {
      one.close();
    }
  } finally {
    p.close();
  }
});

test('a language is read by its code first; a name is read only with no code, and its word edges know letters outside English', () => {
  // A name in French next to a code: the code decides.
  for (const [code, name] of [['kor', 'coréen'], ['fao', 'féroïen'], ['arc', 'araméen'], ['fre', 'English'], ['ger', 'Englisch']]) assert.equal(trackLanguage({ languageCode: code, language: name }), 'other', `${code} ${name}`);
  assert.equal(trackLanguage({ languageCode: 'eng', language: 'Hebrew' }), 'en');
  assert.equal(trackLanguage({ languageTag: 'he-IL', language: 'English' }), 'he');
  // No code: the name, with letters outside English counted as letters.
  assert.equal(trackLanguage({ language: 'coréen' }), 'unknown');
  assert.equal(trackLanguage({ language: 'English' }), 'en');
  assert.equal(trackLanguage({ language: 'עברית' }), 'he');
  // A code that names no language: the name may still say it.
  assert.equal(trackLanguage({ languageCode: 'und', language: 'English' }), 'en');
  assert.equal(trackLanguage({ languageCode: 'und', language: 'Unknown' }), 'unknown');
  // The French name of Korean next to a French track selected: Korean is not "the English one".
  assert.equal(pick([t(1, 'fre', { selected: true }), t(2, 'kor', { language: 'coréen' })]), null);
});

test('a write Plex did not take keeps only the kind of the failure, never an address', async () => {
  const p = await fakePlex(() => [french(7)], () => 503);
  try {
    const r = await p.c.preferSound('1', soundMemory(new MemState() as never));
    assert.equal(r.failed, 'HTTP 503');
  } finally {
    p.close();
  }
});

test('codes kept for local use (often "the original version"), "undetermined" and a code that begins with x- name no language: a file that would start in one is left alone', () => {
  for (const code of ['qaa', 'qab', 'qmz', 'qtz', 'QAA', 'undetermined', 'Undetermined', 'x-original', 'X-Unknown']) {
    assert.equal(trackLanguage({ languageCode: code }), 'unknown', code);
    assert.equal(trackLanguage({ languageTag: code }), 'unknown', `tag ${code}`);
    assert.equal(pick([t(1, code, { selected: true }), t(2, 'eng')]), null, code);
  }
  // A name may still say the language, and a code that names one decides, as with "und".
  assert.equal(trackLanguage({ languageCode: 'qaa', language: 'English' }), 'en');
  assert.equal(trackLanguage({ languageCode: 'x-original', languageTag: 'fr' }), 'other');
  // Codes just outside the range, and ones that only begin with x or q, are languages.
  for (const code of ['qua', 'que', 'xho', 'xh']) assert.equal(trackLanguage({ languageCode: code }), 'other', code);
  // The engine's list of a file's languages: a file of English and a code that names no language is not a candidate.
  for (const langs of ['eng/qaa', 'qaa/eng', 'eng/undetermined', 'English / Undetermined']) assert.equal(soundCandidate(langs), false, langs);
});

test('a name that names both Hebrew and English reads as Hebrew: a track that may be Hebrew is never changed', () => {
  assert.equal(trackLanguage({ language: 'English / Hebrew' }), 'he');
  assert.equal(trackLanguage({ language: 'Hebrew dub (English credits)' }), 'he');
});
