import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ASK_MAX, fits, nextUnwatched, phaseLine, readiness, sizeOf, sizeText, type FlightChoice, type FlightItem } from '../../web/src/flight.ts';

const ep = (season: number, episode: number, watched = false): FlightChoice => ({ kind: 'episode', ratingKey: `${season}${episode}`, title: `Episode ${episode}`, season, episode, durationSec: 2700, watched });

test('"the next five not watched" start after the last episode watched, and from the first not watched when the end was watched', () => {
  const eps = [ep(1, 1, true), ep(1, 2), ep(1, 3, true), ep(1, 4), ep(2, 1), ep(2, 2), ep(2, 3), ep(2, 4), ep(2, 5)];
  assert.deepEqual(nextUnwatched(eps, 5).map((e) => `${e.season}x${e.episode}`), ['1x4', '2x1', '2x2', '2x3', '2x4'], 'episode 2 skipped: watched past it');
  const ended = [ep(1, 1), ep(1, 2), ep(1, 3, true)];
  assert.deepEqual(nextUnwatched(ended, 5).map((e) => e.episode), [1, 2]);
  assert.deepEqual(nextUnwatched([ep(1, 1, true)], 5), []);
});

test('each episode is counted at 0.8 GB an hour, and the phone keeps 2 GB to spare', () => {
  assert.equal(Math.round(sizeOf(3600) / 1e6), 800);
  assert.equal(fits(10e9, 8e9), true);
  assert.equal(fits(10e9, 8.5e9), false);
  assert.equal(fits(null, 1), null, 'not said by the phone: not known');
  assert.equal(sizeText(0), '0 MB', 'nothing on the phone is not "1 MB"');
  assert.equal(sizeText(690e6), '690 MB');
  assert.equal(sizeText(3.4e9), '3.4 GB');
});

const item = (phase: FlightItem['phase'], more: Partial<FlightItem> = {}): FlightItem => ({ id: phase, kind: 'episode', ratingKey: '1', title: 'x', durationSec: 60, posterUrl: '', phase, progress: 0.4, deviceId: 'd', askedAt: 0, subtitles: [], ...more });

test('"Ready for the flight?" is ready only when everything asked is on the phone, and says what is still on its way', () => {
  assert.deepEqual(readiness([item('on_device'), item('watched')]), { ready: true, left: 0, waitingForWifi: 0, preparing: 0, failed: 0 });
  assert.deepEqual(readiness([item('on_device'), item('prepared'), item('preparing'), item('failed')]), { ready: false, left: 2, waitingForWifi: 1, preparing: 1, failed: 1 });
  // 4 December 2026, the owner's screen: "Ready for the flight: everything is on the phone" above a film that could not
  // be prepared. The rest on the phone and one failed is not "everything".
  assert.deepEqual(readiness([item('on_device'), item('failed')]), { ready: true, left: 0, waitingForWifi: 0, preparing: 0, failed: 1 });
  assert.equal(readiness([]).ready, false);
  assert.deepEqual(phaseLine(item('preparing')), { key: 'flight.phase.preparing', values: { p: 40 } });
  assert.deepEqual(phaseLine(item('failed', { why: 'plex_failed' })), { key: 'flight.why.plex_failed' });
  assert.deepEqual(phaseLine(item('failed', { why: 'something new' })), { key: 'flight.why.other' });
});

test('the sheet takes as many titles at once as Core does, so a whole long season is one ask and more is said before sending', async () => {
  const core = await import('../src/routes/offline.ts');
  assert.equal(ASK_MAX, core.ASK_MAX);
  assert.ok(ASK_MAX >= 200, 'a whole season of a long daily show');
});

test('"Copy now" says what came of it: starting, copying, copied just now, or the last try and why it stopped', async () => {
  const { copyLine, phoneStatus } = await import('../../web/src/flight.ts');
  const now = Date.parse('2026-12-02T03:42:20Z');
  const tapped = now - 10_000;
  const bridge = (json: string) => ({ offlineStatus: () => json }) as never;
  // App 1.9.0 says nothing; a broken answer is nothing.
  assert.equal(phoneStatus({} as never), null);
  assert.equal(phoneStatus(bridge('nonsense')), null);
  const idle = phoneStatus(bridge('{"running":false,"item":null,"share":null,"last":{"at":1796182500000,"end":"nothing_to_copy","copied":0}}'))!;
  assert.equal(idle.last?.end, 'nothing_to_copy');
  // Tapped, the phone has not begun: "Starting the copy…", not silence.
  assert.deepEqual(copyLine(idle, undefined, tapped, now), { key: 'flight.copyStarting' });
  assert.deepEqual(copyLine({ ...idle, running: true, item: 'a1', share: 0.4 }, undefined, tapped, now), { key: 'flight.copyingNow' });
  assert.deepEqual(copyLine({ ...idle, last: { at: now - 30_000, end: 'copied', copied: 4 } }, undefined, null, now), { key: 'flight.copiedNow', values: { count: 4 } });
  // Long after the tap, a failed try says when and why; Core's copy of the last run is used with an app that says none.
  const failed = copyLine(null, { at: now - 600_000, end: 'list_failed', copied: 0 }, null, now)!;
  assert.equal(failed.key, 'flight.lastTry');
  assert.equal(failed.values?.why, 'flight.end.list_failed');
  assert.equal(copyLine(null, { at: now, end: 'made up', copied: 0 }, null, now)!.values?.why, 'flight.end.error');
  assert.equal(copyLine(null, undefined, null, now), null);
});

test('"Play" plays the copy in the app\'s offline player by its id; an older app, or one that does not have it, opens its list instead', async () => {
  const { playOnPhone } = await import('../../web/src/flight.ts');
  const calls: string[] = [];
  const base = { offlineSupported: () => true, offlineDeviceId: () => 'd', offlineFreeBytes: () => 1, offlineOpen: () => void calls.push('open'), offlineSync: () => {} };
  const app193 = { ...base, offlinePlay: (id: string) => (calls.push(`play ${id}`), id === 'abc') } as never;
  assert.equal(playOnPhone(app193, 'abc'), 'played');
  assert.equal(playOnPhone(app193, 'gone'), 'opened', 'not on this phone after all: its list');
  assert.equal(playOnPhone(base as never, 'abc'), 'opened', 'app 1.9.2: no offlinePlay');
  assert.deepEqual(calls, ['play abc', 'play gone', 'open', 'open']);
  assert.equal(playOnPhone(null, 'abc'), 'none');
});

test("a title's page finds its copy on the phone: the film by its TMDB id, a show's first episode on the phone not watched", async () => {
  const { playableFor } = await import('../../web/src/flight.ts');
  const film = item('on_device', { id: 'f', kind: 'movie', title: 'Film', tmdbId: 55 });
  const e1 = item('watched', { id: 'e1', showTitle: 'Show', season: 1, episode: 1 });
  const e2 = item('on_device', { id: 'e2', showTitle: 'Show', season: 1, episode: 2 });
  const e3 = item('prepared', { id: 'e3', showTitle: 'Show', season: 1, episode: 3 });
  assert.equal(playableFor([film, e1, e2, e3], 'movie', { tmdb: 55, title: 'x' })?.id, 'f');
  assert.equal(playableFor([film], 'movie', { tmdb: 56, title: 'Film' }), null, 'another film of the same name is not it');
  assert.equal(playableFor([e3, e2, e1, film], 'show', { title: 'Show' })?.id, 'e2');
  assert.equal(playableFor([e1, e3], 'show', { title: 'Show' })?.id, 'e1', 'all watched: the first on the phone');
  assert.equal(playableFor([e3], 'show', { title: 'Show' }), null, 'not on the phone yet: nothing to play');
});

test('"Copy on mobile data" is offered only for a copy ready on the Mac, with the phone on mobile data (never roaming), in an app that can', async () => {
  const { mobileOffer, mobileAllowed } = await import('../../web/src/flight.ts');
  const app = { offlineCopyOnMobile: () => true, offlineMobileAllowed: () => '["a1"]' } as never;
  const st = (net: string) => ({ running: false, item: null, share: null, last: null, net });
  assert.equal(mobileOffer(item('prepared'), st('cellular'), app), true);
  assert.equal(mobileOffer(item('prepared'), st('roaming'), app), false);
  assert.equal(mobileOffer(item('prepared'), st('wifi'), app), false, 'on Wi-Fi it copies by itself');
  assert.equal(mobileOffer(item('preparing'), st('cellular'), app), false);
  assert.equal(mobileOffer(item('prepared'), st('cellular'), {} as never), false, 'app 1.9.2: not shown');
  assert.deepEqual([...mobileAllowed(app)], ['a1']);
  assert.deepEqual([...mobileAllowed({} as never)], []);
});

test('subtitles that came after the copy reached the phone are said as new for two days', async () => {
  const { newSubtitles } = await import('../../web/src/flight.ts');
  const it = item('on_device', { onDeviceAt: 1000, subtitles: [{ lang: 'en', url: '', at: 500 }, { lang: 'he', url: '', at: 5000 }] });
  assert.deepEqual(newSubtitles(it, 6000), ['he']);
  assert.deepEqual(newSubtitles(it, 5000 + 3 * 86_400_000), []);
  assert.deepEqual(newSubtitles(item('prepared', { subtitles: [{ lang: 'he', url: '', at: 5000 }] }), 6000), []);
});

test("an item's poster and title lead to the title's own page only when Core gave one, and only to a film's or a show's page", async () => {
  const { pageLink } = await import('../../web/src/flight.ts');
  const it = (page?: string) => ({ page }) as FlightItem;
  assert.equal(pageLink(it('/movies/12')), '/movies/12');
  assert.equal(pageLink(it('/tv/7?season=1&episode=2')), '/tv/7?season=1&episode=2');
  assert.equal(pageLink(it('/tv/7')), '/tv/7');
  assert.equal(pageLink(it()), null, 'not known: plain text');
  assert.equal(pageLink(it('https://example.com/movies/1')), null);
  assert.equal(pageLink(it('/settings')), null);
});

test("the row says the subtitles being read from the film's pictures: English then Hebrew from it in one line, the translation, and what failed", async () => {
  const { comingLines } = await import('../../web/src/flight.ts');
  const keys = (c: NonNullable<Parameters<typeof comingLines>[0]['subsComing']>) => comingLines({ subsComing: c }).map((l) => `${l.key}:${l.tone}`);
  assert.deepEqual(keys([]), []);
  assert.deepEqual(keys([{ lang: 'he', state: 'reading' }, { lang: 'en', state: 'reading' }]), ['flight.coming.readingBoth:info']);
  assert.deepEqual(keys([{ lang: 'en', state: 'reading' }]), ['flight.coming.readingEn:info']);
  assert.deepEqual(keys([{ lang: 'he', state: 'translating' }]), ['flight.coming.translating:info']);
  assert.deepEqual(keys([{ lang: 'he', state: 'failed', why: 'no_key' }]), ['flight.coming.noKey:warn']);
  assert.deepEqual(keys([{ lang: 'he', state: 'failed', why: 'x' }, { lang: 'en', state: 'failed', why: 'x' }]), ['flight.coming.failed:warn']);
  assert.deepEqual(keys([{ lang: 'he', state: 'failed', why: 'translation_failed' }]), ['flight.coming.translationFailed:warn']);
});

test("the row says Hebrew subtitles are being read from the film's pictures when the Hebrew itself is read (no English pictures), and a failure of that reading as the reading's", async () => {
  const { comingLines } = await import('../../web/src/flight.ts');
  const keys = (c: NonNullable<Parameters<typeof comingLines>[0]['subsComing']>) => comingLines({ subsComing: c }).map((l) => `${l.key}:${l.tone}`);
  assert.deepEqual(keys([{ lang: 'he', state: 'reading', from: 'pictures' }]), ['flight.coming.readingHe:info']);
  assert.deepEqual(keys([{ lang: 'he', state: 'failed', why: 'reader_broken', from: 'pictures' }]), ['flight.coming.failed:warn']);
  const en = (await import('../../web/src/i18n/en.ts')).default;
  const he = (await import('../../web/src/i18n/he.ts')).default;
  assert.match(en.flight.coming.readingHe, /^Hebrew subtitles are being read from the film's pictures\./);
  assert.ok(he.flight.coming.readingHe.length > 10);
});

test('new subtitles the phone already took are no longer said as coming (2 December: the blue line stayed after the phone had them)', async () => {
  const { newSubtitles } = await import('../../web/src/flight.ts');
  const subs = [{ lang: 'en' as const, url: '', at: 5000, version: 'v1' }, { lang: 'he' as const, url: '', at: 5000, version: 'v2' }];
  assert.deepEqual(newSubtitles(item('on_device', { onDeviceAt: 1000, subtitles: subs, subsGot: { en: 'v1' } }), 6000), ['he']);
  assert.deepEqual(newSubtitles(item('on_device', { onDeviceAt: 1000, subtitles: subs, subsGot: { en: 'v1', he: 'v2' } }), 6000), []);
  assert.deepEqual(newSubtitles(item('on_device', { onDeviceAt: 1000, subtitles: subs, subsGot: { en: 'v0', he: 'v2' } }), 6000), ['en'], 'an older version taken: the new one is still coming');
});

// 5 December 2026, the owner: "if it can already be played on the phone, why take it again?"
test('a film already on the phone (or on its way) offers no second "Take on the phone"; a show still does, as "Take more"', async () => {
  const { takeOffer } = await import('../../web/src/flight.ts');
  const film = (phase: FlightItem['phase']) => item(phase, { kind: 'movie', title: 'The Paper Lighthouse', tmdbId: 55 });
  const q = { tmdb: 55, title: 'The Paper Lighthouse' };
  assert.equal(takeOffer([], 'movie', q), 'take');
  assert.equal(takeOffer([film('on_device')], 'movie', q), 'none');
  assert.equal(takeOffer([film('watched')], 'movie', q), 'none');
  assert.equal(takeOffer([film('preparing')], 'movie', q), 'onWay');
  assert.equal(takeOffer([film('prepared')], 'movie', q), 'onWay');
  // Failed or another film: it can be taken (again).
  assert.equal(takeOffer([film('failed')], 'movie', q), 'take');
  assert.equal(takeOffer([item('on_device', { kind: 'movie', title: 'Other', tmdbId: 9 })], 'movie', q), 'take');
  const ep = item('on_device', { kind: 'episode', showTitle: 'Harbor Lights', season: 1, episode: 1 });
  assert.equal(takeOffer([], 'show', { title: 'Harbor Lights' }), 'take');
  assert.equal(takeOffer([ep], 'show', { title: 'Harbor Lights' }), 'more');
});

// 5 December 2026, the owner's screen: after taking the next 5, the sheet showed the same 5 "already on the phone list"
// with "these take 0 MB" and "Take 0 on the phone".
test('"the next N not watched" skips the episodes already on the phone list', async () => {
  const { nextUnwatched } = await import('../../web/src/flight.ts');
  const eps = [ep(1, 1), ep(1, 2), ep(1, 3), ep(1, 4), ep(1, 5), ep(1, 6), ep(1, 7)];
  const taken = new Set(['11', '12', '13']);
  assert.deepEqual(nextUnwatched(eps, 3, taken).map((e) => e.episode), [4, 5, 6]);
  assert.deepEqual(nextUnwatched(eps, 3).map((e) => e.episode), [1, 2, 3], 'without a list, as before');
  assert.deepEqual(nextUnwatched(eps, 9, new Set(eps.map((e) => e.ratingKey))), [], 'all taken: nothing left to take');
});

// 6 December 2026, the owner's Home: "Cancel all" on a show whose downloads are all whole-show packs did nothing
// (it took only the shows engine's queue items).
test('"Cancel all" of a show takes its whole-show packs too, and is not offered when nothing can be cancelled', async () => {
  const { groupCancel } = await import('../../web/src/homegroup.ts');
  const q = { queueId: 7, hash: 'AA', source: 'queue' };
  const p = { queueId: -1, hash: 'BB', source: 'pack' };
  const p2 = { queueId: -1, hash: 'bb', source: 'pack' };
  assert.deepEqual(groupCancel([q, p, p2] as never), { queue: [q], packs: ['bb'] });
  assert.deepEqual(groupCancel([{ queueId: -1, hash: null, source: 'pack' }] as never), { queue: [], packs: [] });
});
