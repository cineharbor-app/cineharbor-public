import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actionOnPage, askFor, EPISODE_CHOICES, episodeOf, failText, goneAfterStop, isolate, lineInControls, onlyEpisodeHelp, pageOf, playingHere, playingRefusal, requestFor, type Playing } from '../../web/src/stopremove.ts';
import { removeFailDetail, removeFailText } from '../../web/src/api.ts';
import en from '../../web/src/i18n/en.ts';
import he from '../../web/src/i18n/he.ts';

// "Stop and remove" on the page (web/src/stopremove.ts, used by the mini player's controls and the title's page):
// which action a title's page shows, which question is asked, and the sentence of each answer. No React, so they run
// here. The titles are made up.

const film: Playing = { player: 'p1', name: 'Study TV', kind: 'movie', title: 'Paper Lanterns', episode: null, href: '/movies/5' };
const episode: Playing = { player: 'p2', name: 'Den TV', kind: 'episode', title: 'Salt Marsh', episode: 'S01E02 · Low Water', href: '/tv/7?season=1&episode=2' };
const homeVideo: Playing = { ...film, player: 'p3', title: 'A Day at the Beach', href: null };

/** i18next's way with {{x}}, over the English words. */
const t = (key: string, o: Record<string, unknown> = {}) => {
  const v = key.split('.').reduce<unknown>((x, k) => (x as Record<string, unknown>)?.[k], en);
  return typeof v === 'string' ? v.replace(/{{(\w+)}}/g, (_, k) => String(o[k])) : key;
};

test('the page of what plays is read from its link: a film, a show at an episode, or nothing', () => {
  assert.deepEqual(pageOf('/movies/5'), { kind: 'movie', id: 5 });
  assert.deepEqual(pageOf('/tv/7?season=1&episode=2'), { kind: 'tv', id: 7, season: 1, episode: 2 });
  assert.equal(pageOf(null), null);
  assert.equal(pageOf('/watched'), null);
});

test("a title's page shows Stop and remove while that title plays, and Remove from library otherwise", () => {
  assert.deepEqual(actionOnPage([film], 'movie', 5), { action: 'stopRemove', playing: film });
  assert.deepEqual(actionOnPage([episode], 'tv', 7), { action: 'stopRemove', playing: episode });
  assert.deepEqual(actionOnPage([episode], 'movie', 7), { action: 'remove' });
  assert.deepEqual(actionOnPage([film, homeVideo], 'movie', 6), { action: 'remove' });
  assert.deepEqual(actionOnPage([], 'tv', 7), { action: 'remove' });
  assert.equal(playingHere([homeVideo, episode], 'tv', 7), episode);
});

test("the line in the TV's controls is shown only for what is in this app's library", () => {
  assert.equal(lineInControls(film), true);
  assert.equal(lineInControls(episode), true);
  assert.equal(lineInControls(homeVideo), false);
});

test('a film is asked about with one question; an episode with three choices', () => {
  assert.equal(askFor(film), 'film');
  assert.equal(askFor(episode), 'episode');
  assert.equal(askFor(homeVideo), null);
});

test("the episode asked about is found on the show's page by its season and number, a special too, with how many episodes its file holds", () => {
  const show = {
    seasons: [
      { number: 1, episodes: [{ id: 501, number: 1, fileId: 9001 }, { id: 502, number: 2, fileId: 9001 }, { id: 503, number: 3, fileId: 9003 }] },
      { number: 2, episodes: [{ id: 601, number: 2, fileId: 9601 }, { id: 602, number: 3, fileId: null }] },
    ],
    specials: [{ id: 401, number: 1, fileId: 9401 }],
  };
  assert.deepEqual(episodeOf(show, 1, 2), { id: 502, n: 2 });
  assert.deepEqual(episodeOf(show, 1, 3), { id: 503, n: 1 });
  assert.deepEqual(episodeOf(show, 2, 2), { id: 601, n: 1 });
  // Season 0 (the specials) is found like any other season.
  assert.deepEqual(episodeOf(show, 0, 1), { id: 401, n: 1 });
  // Not found, or no file known (how many it holds cannot be told): nothing.
  assert.equal(episodeOf(show, 3, 1), null);
  assert.equal(episodeOf(show, 2, 3), null);
  assert.equal(episodeOf({ seasons: [] }, 0, 1), null);
});

test('the second line under "Remove only this episode" says how many episodes the file holds when it holds more than one', () => {
  assert.equal(onlyEpisodeHelp(t, 1), en.stopRemove.onlyEpisodeHelp);
  assert.equal(onlyEpisodeHelp(t, 2), 'This file holds 2 episodes. It is deleted, and they are not downloaded again.');
});

test('"Remove only this episode" sends that episode, "Remove the whole show" sends the show, and only this episode with no episode known sends nothing', () => {
  const page = { kind: 'tv' as const, id: 7, season: 3, episode: 4 };
  const only = EPISODE_CHOICES.find((c) => c.key === 'onlyEpisode')!;
  const whole = EPISODE_CHOICES.find((c) => c.key === 'wholeShow')!;
  assert.deepEqual(requestFor(page, 'p1', only.one, { id: 3004, n: 1 }), { kind: 'tv', id: 7, player: 'p1', episodeId: 3004, fileEpisodes: 1 });
  assert.deepEqual(requestFor(page, 'p1', whole.one, { id: 3004, n: 1 }), { kind: 'tv', id: 7, player: 'p1' });
  // Never the whole show in the place of one episode.
  assert.equal(requestFor(page, 'p1', only.one, null), null);
  assert.deepEqual(requestFor({ kind: 'movie', id: 5 }, 'p1', false, null), { kind: 'movie', id: 5, player: 'p1' });
});

test("each refusal of stop and remove has its own sentence, with the TV's name isolated", () => {
  const why = (code: string) => (code === 'in_queue' ? en.remove.inQueue : `failed ${code}`);
  const tv = isolate('Study TV');
  assert.equal(failText(t, { status: 409, body: { error: 'not_stopped', tv: 'Den TV' } }, 'Study TV', why), t('stopRemove.notStopped', { tv: isolate('Den TV') }));
  assert.equal(failText(t, { status: 409, body: { error: 'changed', tv: '' } }, 'Study TV', why), t('stopRemove.changed', { tv }));
  assert.equal(failText(t, { status: 409, body: { error: 'busy' } }, 'Study TV', why), en.stopRemove.busy);
  assert.equal(failText(t, { status: 503, body: { error: 'playing_unknown' } }, 'Study TV', why), en.stopRemove.unknown);
  // Stopped, then the removal refused: said with the plain removal's own sentence.
  assert.equal(failText(t, { status: 409, body: { error: 'in_queue', stopped: true } }, 'Study TV', why), t('stopRemove.stoppedButFailed', { why: en.remove.inQueue }));
  // Refused before anything was stopped: the plain removal's sentence alone.
  assert.equal(failText(t, { status: 409, body: { error: 'in_queue' } }, 'Study TV', why), en.remove.inQueue);
  // No answer from home: not known whether it was removed.
  assert.equal(failText(t, { status: null, body: {} }, 'Study TV', why), en.stopRemove.noAnswer);
  assert.equal(failText(t, { status: 502, body: {} }, 'Study TV', why), en.stopRemove.noAnswer);
});

test('the answers added after the checks have their own sentences: the stop not checked, no file, the title not read, the delete not confirmed after the stop', () => {
  const why = (code: string) => `failed ${code}`;
  const tv = isolate('Study TV');
  assert.equal(failText(t, { status: 503, body: { error: 'stop_unknown', tv: 'Study TV' } }, 'Den TV', why), t('stopRemove.stopUnknown', { tv }));
  assert.equal(failText(t, { status: 503, body: { error: 'stop_unknown', tv: 'Study TV' } }, 'Den TV', why, true), t('stopRemove.stopUnknownEpisode', { tv }));
  assert.equal(failText(t, { status: 409, body: { error: 'no_file' } }, 'Study TV', why, true), en.stopRemove.noFile);
  assert.equal(failText(t, { status: 503, body: { error: 'not_read' } }, 'Study TV', why), en.stopRemove.notRead);
  // Stop and remove always deletes: never the plain removal's sentence about moving files.
  assert.equal(failText(t, { status: 503, body: { error: 'delete_unconfirmed', stopped: true } }, 'Study TV', why), en.stopRemove.deleteUnconfirmed);
  assert.equal(failText(t, { status: 503, body: { error: 'delete_unconfirmed', stopped: true } }, 'Study TV', why, true), en.stopRemove.deleteUnconfirmedEpisode);
  // Not said as the removal's "couldn't check the downloads".
  assert.notEqual(failText(t, { status: 503, body: { error: 'not_read' } }, 'Study TV', (c) => (c === 'queue_unavailable' ? en.remove.notChecked : c)), en.remove.notChecked);
});

test('a plain removal refused because the title plays offers "stop and remove" only for a TV the page lists playing this title', () => {
  const body = { error: 'playing', tv: 'Study TV', player: 'p1' };
  const tv = isolate('Study TV');
  assert.deepEqual(playingRefusal(t, body, [film], 'movie', 5), { sentence: t('stopRemove.playing', { tv }), offer: film });
  // A phone, a browser or another user's player: not among the TVs the page lists.
  assert.deepEqual(playingRefusal(t, { ...body, player: 'phone' }, [film], 'movie', 5), { sentence: t('stopRemove.playingElsewhere', { tv }), offer: null });
  // The listed TV plays something else now, or what plays could not be read.
  assert.deepEqual(playingRefusal(t, body, [{ ...film, href: '/movies/6' }], 'movie', 5), { sentence: t('stopRemove.playingElsewhere', { tv }), offer: null });
  assert.deepEqual(playingRefusal(t, body, null, 'movie', 5), { sentence: t('stopRemove.playingElsewhere', { tv }), offer: null });
});

test('the shared removal sentence says a "playing" refusal with the TV\'s name, and shows no code under Details (the Suspicious matches card, the removal window)', () => {
  const res = { status: 409 } as Response;
  assert.equal(removeFailText(t, res, 'playing', { tv: 'Den TV' }), t('stopRemove.playingElsewhere', { tv: isolate('Den TV') }));
  assert.equal(removeFailDetail({ error: 'playing' }), null);
});

test('the plain removal refused because the title plays says so, and names the TV', () => {
  assert.equal(failText(t, { status: 409, body: { error: 'playing', tv: 'Den TV' } }, '', () => 'x'), t('stopRemove.playing', { tv: isolate('Den TV') }));
});

test('the words of stop and remove are there in Hebrew and English, with the same keys and the same {{names}}', () => {
  const keys = Object.keys(en.stopRemove).sort();
  assert.deepEqual(Object.keys(he.stopRemove).sort(), keys);
  for (const k of keys) {
    const names = (s: string) => [...s.matchAll(/{{(\w+)}}/g)].map((m) => m[1]).sort();
    assert.deepEqual(names((he.stopRemove as Record<string, string>)[k]), names((en.stopRemove as Record<string, string>)[k]), k);
  }
});

test('"Remove only this episode" sends how many episodes the question showed for its file, so Core can tell that it was asked about that', () => {
  const page = { kind: 'tv' as const, id: 7, season: 1, episode: 1 };
  assert.deepEqual(requestFor(page, 'p1', true, { id: 501, n: 2 }), { kind: 'tv', id: 7, player: 'p1', episodeId: 501, fileEpisodes: 2 });
  assert.deepEqual(requestFor(page, 'p1', true, { id: 501, n: 1 }), { kind: 'tv', id: 7, player: 'p1', episodeId: 501, fileEpisodes: 1 });
});

test('after the stop, every answer says what is true now: the file kept after its episodes stopped being followed, the unfollow not taken, the queue not read for one episode', () => {
  const why = (code: string) => (code === 'queue_unavailable' ? en.remove.notChecked : `failed ${code}`);
  const one = true;
  for (const status of [409, 503]) assert.equal(failText(t, { status, body: { error: 'unfollowed_kept', stopped: true } }, 'Study TV', why, one), en.stopRemove.unfollowedKept);
  assert.equal(failText(t, { status: 502, body: { error: 'not_unfollowed', stopped: true } }, 'Study TV', why, one), en.stopRemove.notUnfollowed);
  assert.equal(failText(t, { status: 503, body: { error: 'queue_unavailable', stopped: true } }, 'Study TV', why, one), en.stopRemove.notCheckedEpisode);
  // A film or a whole show: its page still removes it, so "try again" stays true there.
  assert.equal(failText(t, { status: 503, body: { error: 'queue_unavailable', stopped: true } }, 'Study TV', why), t('stopRemove.stoppedButFailed', { why: en.remove.notChecked }));
  // `stopped` is looked at before the code: never "what plays changed… nothing was removed" once the viewing was stopped.
  assert.notEqual(failText(t, { status: 409, body: { error: 'changed', stopped: true } }, 'Study TV', why, one), t('stopRemove.changed', { tv: isolate('Study TV') }));
  assert.equal(failText(t, { status: 409, body: { error: 'changed', stopped: true } }, 'Study TV', why, one), en.stopRemove.unfollowedKept);
});

test("only this episode refused because another TV plays the other half of its file names that TV and that episode, isolated", () => {
  const said = failText(t, { status: 409, body: { error: 'file_playing', tv: 'Den TV', other: 'S01E02' } }, 'Study TV', () => 'x', true);
  assert.equal(said, t('stopRemove.filePlaying', { tv: isolate('Den TV'), other: isolate('S01E02') }));
  assert.equal(said, 'This file also holds episode \u2068S01E02\u2069, and it is playing now on \u2068Den TV\u2069. Stop it there first, then try again.');
});

test('the sentences of the third rulings are the ruled words, in Hebrew and English', () => {
  const ruled: Record<string, [string, string]> = {
    filePlaying: ['This file also holds episode {{other}}, and it is playing now on {{tv}}. Stop it there first, then try again.', 'הקובץ הזה מכיל גם את פרק {{other}}, והוא מתנגן עכשיו ב-{{tv}}. עצור שם קודם, ואז נסה שוב.'],
    unfollowedKept: [
      'The viewing was stopped, and the episodes of this file are not downloaded again, but the file itself was not deleted, because something changed meanwhile. It is still in the library.',
      'עצרתי את הצפייה, והפרקים של הקובץ הזה כבר לא יירדו שוב, אבל את הקובץ עצמו לא מחקתי, כי משהו השתנה בינתיים. הוא עדיין בספרייה.',
    ],
    notUnfollowed: [
      'The viewing was stopped, but I could not stop following every episode of this file, so it was not deleted. It is still in the library.',
      'עצרתי את הצפייה, אבל לא הצלחתי לבטל את המעקב אחרי כל הפרקים של הקובץ, ולכן לא מחקתי אותו. הוא עדיין בספרייה.',
    ],
    notCheckedEpisode: [
      'The viewing was stopped, but I could not check whether the episode is still downloading, so nothing was removed. To remove only the episode, play it again and choose "Stop and remove".',
      'עצרתי את הצפייה, אבל לא הצלחתי לבדוק אם הפרק עדיין יורד, ולכן לא הסרתי כלום. כדי להסיר רק את הפרק, הפעל אותו שוב ובחר "עצור והסר".',
    ],
  };
  for (const [k, [e, h]] of Object.entries(ruled)) {
    assert.equal((en.stopRemove as Record<string, string>)[k], e, k);
    assert.equal((he.stopRemove as Record<string, string>)[k], h, k);
  }
});

// ---------- pass 4 ----------

test('a TV where it began playing meanwhile, and that was never sent a stop, is said as such — for a film or a show by the TV, for one episode by the TV and the episode — and never as a TV that could not be stopped', () => {
  const why = () => 'x';
  const tv = isolate('Den TV');
  const whole = failText(t, { status: 409, body: { error: 'began_playing', tv: 'Den TV', stopped: true } }, 'Study TV', why);
  assert.equal(whole, t('stopRemove.beganPlaying', { tv }));
  const one = failText(t, { status: 409, body: { error: 'began_playing', tv: 'Den TV', other: 'S01E02', stopped: true } }, 'Study TV', why, true);
  assert.equal(one, t('stopRemove.beganPlayingFile', { tv, other: isolate('S01E02') }));
  for (const said of [whole, one]) {
    assert.ok(said.includes('Den TV') && !said.includes('Study TV'), said);
    assert.notEqual(said, t('stopRemove.notStopped', { tv }));
    assert.ok(!said.includes('x'), said);
  }
  // A TV that was sent a stop and still plays: as before, letter for letter.
  assert.equal(failText(t, { status: 409, body: { error: 'not_stopped', tv: 'Study TV' } }, 'Study TV', why), `I could not stop the viewing on ${isolate('Study TV')}, so nothing was removed. Stop it on the TV and try again.`);
});

test('the stop that could not be checked right before the files are taken is said as such after the stop too, never as a failed removal', () => {
  const why = () => 'x';
  const tv = isolate('Study TV');
  assert.equal(failText(t, { status: 503, body: { error: 'stop_unknown', tv: 'Study TV', stopped: true } }, 'Den TV', why), t('stopRemove.stopUnknown', { tv }));
  assert.equal(failText(t, { status: 503, body: { error: 'stop_unknown', tv: 'Study TV', stopped: true } }, 'Den TV', why, true), t('stopRemove.stopUnknownEpisode', { tv }));
});

test('the sentences of the fourth rulings are the ruled words, in Hebrew and English', () => {
  assert.equal(en.stopRemove.beganPlaying, 'The viewing was stopped, but meanwhile it began playing on {{tv}}, so nothing was removed. Stop it there, and then you can remove the title from its page.');
  assert.equal(he.stopRemove.beganPlaying, 'עצרתי את הצפייה, אבל בינתיים זה התחיל להתנגן ב-{{tv}}, ולכן לא הסרתי כלום. עצור שם, ואז אפשר להסיר את הכותר מהעמוד שלו.');
  assert.equal(
    en.stopRemove.beganPlayingFile,
    'The viewing was stopped, but meanwhile episode {{other}} of this file began playing on {{tv}}, so nothing was removed. Stop it there first. To remove only the episode, play it again and choose "Stop and remove".',
  );
  assert.equal(
    he.stopRemove.beganPlayingFile,
    'עצרתי את הצפייה, אבל בינתיים פרק {{other}} מהקובץ הזה התחיל להתנגן ב-{{tv}}, ולכן לא הסרתי כלום. עצור שם קודם. כדי להסיר רק את הפרק, הפעל אותו שוב ובחר "עצור והסר".',
  );
});

// ---------- pass 5 ----------

test('a title removed meanwhile from another device is said, after the stop, as no longer in the library — never as a removal that did not work — and the page treats it as gone', () => {
  const why = () => 'Removing failed: an unexpected error.';
  for (const one of [false, true]) {
    const said = failText(t, { status: 404, body: { error: 'not_found', stopped: true } }, 'Study TV', why, one);
    assert.equal(said, 'The viewing was stopped. The title is no longer in the library.');
  }
  assert.equal(he.stopRemove.goneAfterStop, 'הצפייה נעצרה. הכותר כבר לא בספרייה.');
  assert.equal(goneAfterStop({ error: 'not_found', stopped: true }), true);
  // Before the stop nothing was stopped, and any other answer after it is not "gone".
  assert.equal(goneAfterStop({ error: 'not_found' }), false);
  assert.equal(goneAfterStop({ error: 'in_queue', stopped: true }), false);
  assert.equal(goneAfterStop({}), false);
});
