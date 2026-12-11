// The mini player's quiet line about a conversion (web/src/converting.ts): which sentences it is made of.
// Nov 15: a film was converted with burned-in subtitles and the Mac kept up; nothing was said, and the owner
// asked where the message was. Now a line shows whenever Plex converts the video, in two strengths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertingLine } from '../../web/src/converting.ts';
import en from '../../web/src/i18n/en.ts';
import he from '../../web/src/i18n/he.ts';

test('a film whose video Plex converts while the Mac keeps up gets the quiet line, and with burned-in subtitles the sentence that the conversion is lighter without them', () => {
  assert.deepEqual(convertingLine({ video: true, slow: false }, 'movie', false), ['mini.convertingFilm']);
  assert.deepEqual(convertingLine({ video: true, slow: false, burn: true }, 'movie', false), ['mini.convertingFilm', 'mini.convertingSubs']);
});

test('for an episode the line says "this episode", in both strengths', () => {
  assert.deepEqual(convertingLine({ video: true, slow: false }, 'episode', false), ['mini.convertingEpisode']);
  assert.deepEqual(convertingLine({ video: true, slow: true, burn: true }, 'episode', false), ['mini.convertingSlowEpisode', 'mini.convertingSlowSubs']);
});

test('while the Mac barely keeps up the stronger sentences are said, as they were', () => {
  assert.deepEqual(convertingLine({ video: true, slow: true }, 'movie', false), ['mini.convertingSlowFilm']);
  assert.deepEqual(convertingLine({ video: true, slow: true, burn: true }, 'movie', false), ['mini.convertingSlowFilm', 'mini.convertingSlowSubs']);
});

test('only the sound is converted: one sentence that it is light work, the same for a film and an episode, and nothing of the sentences about the video', () => {
  assert.deepEqual(convertingLine({ video: false, sound: true, slow: false }, 'movie', false), ['mini.convertingSound']);
  assert.deepEqual(convertingLine({ video: false, sound: true, slow: false }, 'episode', false), ['mini.convertingSound']);
  // Whatever else an answer might carry beside it: a sound-only conversion is never slow and has no word on subtitles.
  assert.deepEqual(convertingLine({ video: false, sound: true, slow: true, burn: true }, 'movie', false), ['mini.convertingSound']);
  assert.equal(convertingLine({ video: false, sound: true, slow: false }, 'movie', true), null);
  assert.equal(en.mini.convertingSound, 'Plex is converting only the sound for the TV. That is light work for the Mac.');
  assert.equal(he.mini.convertingSound, 'Plex ממיר רק את השמע בשביל הטלוויזיה. זה קל ל-Mac.');
});

test('nothing is converted, an answer that does not say, or the connection to home is lost: no line', () => {
  assert.equal(convertingLine(null, 'movie', false), null);
  assert.equal(convertingLine(undefined, 'movie', false), null);
  // (An answer that says neither the video nor the sound is converted.)
  assert.equal(convertingLine({ video: false, slow: false }, 'movie', false), null);
  assert.equal(convertingLine({ video: false, slow: false, burn: true }, 'episode', false), null);
  assert.equal(convertingLine({ video: true, slow: false }, 'movie', true), null);
  assert.equal(convertingLine({ video: true, slow: true, burn: true }, 'movie', true), null);
});

test('the words of the line, in English and in Hebrew; the Mac is written "ה-Mac" in every Hebrew sentence added for AV1', () => {
  assert.equal(en.mini.convertingFilm, 'Plex is converting this film for the TV. That is heavy work for the Mac.');
  assert.equal(en.mini.convertingEpisode, 'Plex is converting this episode for the TV. That is heavy work for the Mac.');
  assert.equal(en.mini.convertingSubs, 'Without subtitles the conversion is much lighter.');
  assert.equal(he.mini.convertingFilm, 'Plex ממיר את הסרט בשביל הטלוויזיה. זה מעמיס על ה-Mac.');
  assert.equal(he.mini.convertingEpisode, 'Plex ממיר את הפרק בשביל הטלוויזיה. זה מעמיס על ה-Mac.');
  assert.equal(he.mini.convertingSubs, 'בלי כתוביות ההמרה קלה בהרבה.');
  // The stronger sentences stay as they were.
  assert.equal(en.mini.convertingSlowFilm, 'Plex is converting this film for the TV, and the Mac is barely keeping up. It may stop and start. A version in another format plays smoothly.');
  assert.equal(he.mini.convertingSlowSubs, 'בלי כתוביות זה יתנגן חלק יותר.');
  // Hebrew: "ה-Mac", never "המק"; CineHarbor in the masculine, as in the rest of the file.
  assert.ok(!/המק(?![א-ת])/.test(JSON.stringify(he)), 'a Hebrew sentence writes the Mac as "המק"');
  assert.equal(he.tvs.av1No, 'לא מנגנת AV1 כמו שהוא. ה-Mac ממיר אותו בזמן הצפייה.');
  assert.equal(he.tvs.av1Warn, 'צופים ב-{{name}}? הטלוויזיה הזו לא מנגנת את הפורמט הזה (AV1) כמו שהוא. ה-Mac ימיר אותו בזמן הצפייה; הניגון עלול להיעצר ולהמשיך.');
  assert.equal(he.tvs.av1Warn4k, 'צופים ב-{{name}}? הטלוויזיה הזו לא מנגנת את הפורמט הזה (AV1) כמו שהוא. ה-Mac ימיר אותו בזמן הצפייה; סרט 4K עלול להיעצר ולהמשיך.');
  // The line before a play speaks of a 4K film only in its own form, and of watching on that TV (a row of the watch sheet).
  assert.equal(en.tvs.av1Warn, 'Watching on {{name}}? That TV does not play this format (AV1) as it is. The Mac will convert it while it plays; playing may stop and start.');
  assert.equal(en.tvs.av1Warn4k, 'Watching on {{name}}? That TV does not play this format (AV1) as it is. The Mac will convert it while it plays; a 4K film may stop and start.');
  assert.equal(he.tvs.av1Prefer, 'כש-CineHarbor בוחר בעצמו חבילת עונה, הוא מעדיף חבילה שאינה AV1, כי יש כאן טלוויזיה שלא מנגנת אותו כמו שהוא.');
});

test("a conversion the Mac's video chip does from end to end has no line while it keeps up, and the stronger one when it falls behind (1 December 2026: \"heavy work\" was said of a quarter of one processor)", () => {
  assert.equal(convertingLine({ video: true, slow: false, burn: true, light: true }, 'movie', false), null);
  assert.equal(convertingLine({ video: true, slow: false, light: true }, 'episode', false), null);
  assert.deepEqual(convertingLine({ video: true, slow: true, burn: true, light: true }, 'movie', false), ['mini.convertingSlowFilm', 'mini.convertingSlowSubs']);
});
