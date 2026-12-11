import { test } from 'node:test';
import assert from 'node:assert/strict';
import { imageFailure, pickModel, translationJobFor, translationSource, translationSources } from '../src/engines/gemini.ts';

const m = (name: string, gen = true) => ({ name: `models/${name}`, supportedGenerationMethods: gen ? ['generateContent'] : ['embedContent'] });

test('Gemini model: the newest plain flash; else a stable flash variant; never embeddings', () => {
  assert.equal(pickModel([m('gemini-2.0-flash'), m('gemini-2.5-flash'), m('gemini-2.5-pro'), m('gemini-3.0-flash-preview'), m('text-embedding-004', false)]), 'gemini-2.5-flash');
  assert.equal(pickModel([m('gemini-3-flash'), m('gemini-2.5-flash')]), 'gemini-3-flash');
  assert.equal(pickModel([m('gemini-2.5-flash-lite'), m('gemini-2.5-flash-001')]), 'gemini-2.5-flash-001');
  assert.equal(pickModel([m('gemini-2.5-pro')]), 'gemini-2.5-pro');
  assert.equal(pickModel([m('text-embedding-004', false)]), null);
});

test('translation source: English file, else English track in the video, else another file; never forced or Hebrew', () => {
  assert.deepEqual(translationSource([{ code2: 'en', path: null, embedded_track_id: 2, id: 7 }, { code2: 'en', path: '/m/a.en.srt' }]), { path: '/m/a.en.srt' });
  assert.deepEqual(translationSource([{ code2: 'en', path: '/m/a.en.forced.srt', forced: true }, { code2: 'en', path: null, embedded_track_id: 2, id: 7 }]), { subtitlesId: 7 });
  assert.deepEqual(translationSource([{ code2: 'he', path: '/m/a.he.srt' }, { code2: 'fr', path: '/m/a.fr.srt' }]), { path: '/m/a.fr.srt' });
  assert.equal(translationSource([{ code2: 'he', path: '/m/a.he.srt' }]), null);
});

test('translation sources in order (each English track inside the video, so an image one is skipped for the next); image failures recognised', () => {
  assert.deepEqual(
    translationSources([{ code2: 'en', path: null, embedded_track_id: 2, id: 7 }, { code2: 'en', path: null, embedded_track_id: 3, id: 8 }, { code2: 'fr', path: '/m/a.fr.srt' }, { code2: 'en', path: '/m/a.en.srt' }]),
    [{ path: '/m/a.en.srt' }, { subtitlesId: 7 }, { subtitlesId: 8 }, { path: '/m/a.fr.srt' }],
  );
  assert.ok(imageFailure('Failed to extract an image-based embedded subtitles track dvd_subtitle in /data/x.mkv'));
  assert.ok(!imageFailure('Translation request failed: 429'));
});

test('a running translation is matched to a title only by its own folder — never another title’s', () => {
  const jobs = [
    { job_id: 5, job_name: 'Translating from EN to HE using Gemini', status: 'running', progress_message: '/data/Movies/Tarn (2026)/Tarn.en.srt' },
    { job_id: 6, job_name: 'Translating from EN to HE using Gemini', status: 'completed', progress_message: '/data/Movies/The Odyssey (2026)/x.en.srt' },
  ];
  assert.equal(translationJobFor(jobs, '/data/Movies/Tarn (2026)')?.job_id, 5);
  assert.equal(translationJobFor(jobs, '/data/Movies/The Odyssey (2026)'), null); // finished, not running
  assert.equal(translationJobFor(jobs, '/data/Movies/De Gaulle (2026)'), null);
  assert.equal(translationJobFor(jobs, undefined), null);
});

test('translation sources: the fullest English file first; a nearly empty one is never a source', () => {
  const src = translationSources([
    { code2: 'en', path: '/m/a.en.signs.srt', file_size: 81 },
    { code2: 'en', path: '/m/a.en.srt', file_size: 60_000 },
    { code2: 'en', path: '/m/a.en.sdh.srt', file_size: 90_000 },
    { code2: 'en', path: null, embedded_track_id: 2, id: 7 },
  ]);
  assert.deepEqual(src, [{ path: '/m/a.en.sdh.srt' }, { path: '/m/a.en.srt' }, { subtitlesId: 7 }]);
});

test('a Gemini model Google retired is replaced by the newest one when checked again; a failed check changes nothing', async () => {
  const { renewGeminiModel } = await import('../src/engines/gemini.ts');
  let s: { geminiApiKey?: string; geminiModel?: string } = { geminiApiKey: 'k', geminiModel: 'gemini-1.5-flash' };
  const secrets = { get: () => s, set: (p: { geminiModel?: string }) => void (s = { ...s, ...p }) };
  assert.equal(await renewGeminiModel(secrets, async () => 'gemini-3.0-flash'), 'gemini-3.0-flash');
  assert.equal(s.geminiModel, 'gemini-3.0-flash');
  assert.equal(await renewGeminiModel(secrets, async () => 'gemini-3.0-flash'), null);
  assert.equal(await renewGeminiModel(secrets, async () => Promise.reject(new Error('fetch failed'))), null);
  assert.equal(s.geminiModel, 'gemini-3.0-flash');
  // The key was removed while Google was being asked: nothing stored.
  assert.equal(await renewGeminiModel(secrets, async () => ((s = {}), 'gemini-4.0-flash')), null);
  assert.equal(s.geminiModel, undefined);
});

test('the Gemini model is checked again once a day, and the day is counted across restarts of CineHarbor', async () => {
  const { renewGeminiModelDaily } = await import('../src/engines/gemini.ts');
  let s: { geminiApiKey?: string; geminiModel?: string } = { geminiApiKey: 'k', geminiModel: 'gemini-1.5-flash' };
  const secrets = { get: () => s, set: (p: { geminiModel?: string }) => void (s = { ...s, ...p }) };
  // The stored state outlives a restart; only what is in memory is lost.
  const stored = new Map<string, unknown>();
  const state = { get: <T,>(k: string) => (stored.get(k) as T) ?? null, set: (k: string, v: unknown) => void stored.set(k, v) };
  let asked = 0;
  const check = async () => (asked++, 'gemini-3.0-flash');
  const t0 = Date.parse('2026-11-10T08:00:00Z');
  const HOUR = 3_600_000;
  assert.equal(await renewGeminiModelDaily(secrets, state, t0, check), 'gemini-3.0-flash');
  // CineHarbor restarted three times since (each restart starts a fresh timer): Google is not asked again.
  for (const h of [1, 5, 23]) assert.equal(await renewGeminiModelDaily(secrets, state, t0 + h * HOUR, check), null);
  assert.equal(asked, 1);
  // A day later it is asked again; the same model changes nothing.
  assert.equal(await renewGeminiModelDaily(secrets, state, t0 + 25 * HOUR, check), null);
  assert.equal(asked, 2);
  // No key: Google is not asked, and the day is not used up.
  s = {};
  assert.equal(await renewGeminiModelDaily(secrets, state, t0 + 60 * HOUR, check), null);
  assert.equal(asked, 2);
});

test('the daily check keeps the translation model in use while Google still offers it, also when a newer one exists; only a retired one is replaced', async () => {
  const { modelToUse, renewGeminiModel } = await import('../src/engines/gemini.ts');
  const m = (name: string, gen = true) => ({ name: `models/${name}`, supportedGenerationMethods: gen ? ['generateContent'] : [] });
  // A newer model means other limits and another quality: never changed behind the owner's back.
  assert.equal(modelToUse([m('gemini-2.5-flash'), m('gemini-3-flash')], 'gemini-2.5-flash'), 'gemini-2.5-flash');
  // Retired (no longer listed, or listed but no longer able to write text): the newest takes over.
  assert.equal(modelToUse([m('gemini-3-flash')], 'gemini-2.5-flash'), 'gemini-3-flash');
  assert.equal(modelToUse([m('gemini-2.5-flash', false), m('gemini-3-flash')], 'gemini-2.5-flash'), 'gemini-3-flash');
  // No model in use yet (the key was just saved): the newest.
  assert.equal(modelToUse([m('gemini-2.5-flash'), m('gemini-3-flash')]), 'gemini-3-flash');
  // The renewal hands the model in use to the check.
  let s: { geminiApiKey?: string; geminiModel?: string } = { geminiApiKey: 'k', geminiModel: 'gemini-2.5-flash' };
  const secrets = { get: () => s, set: (p: { geminiModel?: string }) => void (s = { ...s, ...p }) };
  const seen: (string | null | undefined)[] = [];
  assert.equal(await renewGeminiModel(secrets, async (_key, inUse) => (seen.push(inUse), inUse ?? 'gemini-3-flash')), null);
  assert.deepEqual(seen, ['gemini-2.5-flash']);
  assert.equal(s.geminiModel, 'gemini-2.5-flash');
});
