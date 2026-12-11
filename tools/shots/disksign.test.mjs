// The words of the two certain disk signs (web/src/i18n/en.ts and he.ts, `health.diskSign`; core/src/system/disksigns.ts
// gives the line's `sign`, `disk`, `other`, `n` and dates). Both languages hold the same keys with the same placeholders;
// no sentence says that a disk is failing, dying or healthy; a disk's name inside the Hebrew sentence is kept in one
// direction (the card wraps it in U+2068 … U+2069; the one English word of the Hebrew text, Disk Utility, is wrapped too).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import en from '../../web/src/i18n/en.ts';
import he from '../../web/src/i18n/he.ts';

const E = en.health.diskSign;
const H = he.health.diskSign;
const holes = (s) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();

test('the two language files hold the same disk-sign keys with the same placeholders', () => {
  assert.deepEqual(Object.keys(H).sort(), Object.keys(E).sort());
  assert.deepEqual(Object.keys(E).sort(), ['damage', 'damageBack', 'damageBackMore', 'damageEither', 'damageEitherMore', 'damageMore', 'media', 'mediaMore', 'seen', 'seenFailed']);
  for (const k of Object.keys(E)) assert.deepEqual(holes(H[k]), holes(E[k]), k);
  for (const k of ['media', 'damage', 'damageBack', 'damageEither']) {
    assert.ok(holes(E[k]).includes('date') && holes(E[k]).includes('disk'), k);
    assert.ok(holes(E[`${k}More`]).includes('n') && holes(E[`${k}More`]).includes('last'), `${k}More`);
  }
  assert.ok(holes(E.damageBack).includes('again'));
  assert.ok(holes(E.damageEither).includes('other'));
});

test('no sentence says that a disk is failing, dying or healthy, in either language; each says CineHarbor changed nothing', () => {
  for (const k of Object.keys(E)) {
    assert.ok(!/fail(ing|s)? disk|is failing|dying|healthy/i.test(E[k]), E[k]);
    assert.ok(!/מתקלקל|גוסס|תקין/.test(H[k]), H[k]);
  }
  for (const k of ['media', 'mediaMore', 'damage', 'damageMore', 'damageBack', 'damageBackMore', 'damageEither', 'damageEitherMore']) {
    assert.match(E[k], /CineHarbor changed nothing/);
    assert.match(H[k], /CineHarbor לא שינה דבר/);
  }
});

test('the English name of the Mac\'s tool inside the Hebrew sentence is isolated, and the disk\'s name sits between quotes the card isolates', () => {
  for (const k of ['damage', 'damageMore', 'damageBack', 'damageBackMore', 'damageEither', 'damageEitherMore']) assert.ok(H[k].includes('(⁦Disk Utility⁩)'), k);
  for (const k of Object.keys(H).filter((x) => x !== 'seen' && x !== 'seenFailed')) {
    assert.ok(H[k].includes('"{{disk}}"'), k);
    // No English word of its own other than the app's name, the Mac and its tool.
    const latin = H[k].replace(/\{\{\w+\}\}/g, '').replace(/CineHarbor|Mac|Disk Utility/g, '').match(/[A-Za-z]+/g);
    assert.equal(latin, null, `${k}: ${latin}`);
  }
});

test('the Telegram switch for problems names a fault the Mac reported on a disk, in both languages', () => {
  assert.match(en.telegram.prefs.problems, /a fault the Mac reported on a disk\)$/);
  assert.match(he.telegram.prefs.problems, /תקלה שה-Mac דיווח עליה בדיסק\)$/);
});
