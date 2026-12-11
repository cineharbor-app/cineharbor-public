import { test } from 'node:test';
import assert from 'node:assert/strict';
import { provisionBazarr } from '../src/engines/bazarr.ts';

const run = async (creds: Record<string, string>, proxy: string | null) => {
  let form: Record<string, unknown> = {};
  await provisionBazarr({ post: async (_p: string, f: Record<string, unknown>) => void (form = f) } as never, { sonarr: { host: '172.29.0.20', apiKey: 's' }, radarr: { host: '172.29.0.21', apiKey: 'r' }, creds, proxy });
  return form;
};

test('Bazarr: SubDL/SubSource when their keys are set; subtitle sites through the VPN proxy, engines direct', async () => {
  const on = await run({ subdlApiKey: 'k1', subsourceApiKey: 'k2' }, '172.29.0.10');
  assert.deepEqual(on['settings-general-enabled_providers'], ['embeddedsubtitles', 'wizdom', 'yifysubtitles', 'subdl', 'subsource']);
  assert.equal(on['settings-subdl-api_key'], 'k1');
  assert.equal(on['settings-subsource-apikey'], 'k2');
  assert.equal(on['settings-proxy-type'], 'http');
  assert.equal(on['settings-proxy-url'], '172.29.0.10');
  assert.equal(on['settings-proxy-port'], 8888);
  assert.ok((on['settings-proxy-exclude'] as string[]).includes('172.29.0.20'));
  assert.ok((on['settings-proxy-exclude'] as string[]).includes('172.29.0.21'));
  const off = await run({}, null);
  assert.deepEqual(off['settings-general-enabled_providers'], ['embeddedsubtitles', 'wizdom', 'yifysubtitles']);
  assert.equal(off['settings-proxy-type'], 'None');
});

test('Bazarr is told to list every subtitle track inside a video, not only the wanted languages', async () => {
  // Its default hides the tracks of every language outside the profile (Hebrew, English): the window showed two of eight.
  const form = await run({}, null);
  assert.equal(form['settings-general-embedded_subs_show_desired'], false);
  // Wanted stays Hebrew and English: nothing else is ever "missing" or looked for.
  assert.deepEqual(form['languages-enabled'], ['he', 'en']);
});

test('once an item has Hebrew, the subtitle engine no longer looks for English for it: Hebrew is the profile’s cutoff', async () => {
  const form = await run({}, null);
  const [profile] = JSON.parse(String(form['languages-profiles'])) as { cutoff: number | null; items: { id: number; language: string }[] }[];
  // Both languages stay wanted; nothing already on disk is deleted by a cutoff (it only changes what is missing).
  assert.deepEqual(profile.items.map((i) => i.language), ['he', 'en']);
  assert.equal(profile.cutoff, profile.items.find((i) => i.language === 'he')!.id);
});

test('an item not found is searched at every walk for one week, then weekly: the lowest repeat the engine accepts', async () => {
  const form = await run({}, null);
  // The engine refuses any other value than 1w–4w (and "3d" would fail the whole settings post): app/config.py's validators.
  assert.equal(form['settings-general-adaptive_searching_delay'], '1w');
  assert.equal(form['settings-general-adaptive_searching_delta'], '1w');
  assert.equal(form['settings-general-adaptive_searching'], true);
  // The walk stays every six hours: a new episode's Hebrew that appears a day after it airs is found within hours.
  assert.equal(form['settings-general-wanted_search_frequency'], 6);
});
