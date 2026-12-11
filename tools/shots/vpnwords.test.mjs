// The words of the VPN form (docs/STATE-MACHINES.md 13.3), as the lead gave them, letter for letter, in both languages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import en from '../../web/src/i18n/en.ts';
import he from '../../web/src/i18n/he.ts';

const at = (strings, key) => key.split('.').reduce((o, k) => o?.[k], strings);

const GIVEN = [
  ["setup.vpn.waiting", "בודק ושומר בבית. זה יכול לקחת עד חצי דקה.", "Checking and saving at home. This can take up to half a minute."],
  ["setup.vpn.conf.read", "✓ הקובץ נקרא. שום דבר עוד לא נשמר.", "✓ File read. Nothing is saved yet."],
  ["setup.vpn.conf.readCountry", "✓ הקובץ נקרא (מדינה: {{country}}). שום דבר עוד לא נשמר.", "✓ File read (country: {{country}}). Nothing is saved yet."],
  ["settings.vpnDraft", "שום דבר לא נשמר עד שתלחץ \"החל והתחבר מחדש\".", "Nothing is saved until you press \"Apply and reconnect\"."],
  ["setup.vpn.draft", "הבחירה נשמרת כשתלחץ \"הבא\".", "Your choice is saved when you press \"Next\"."],
  ["settings.vpnUnknown", "לא ידוע אם השינוי האחרון נשמר. בודק שוב כל כמה שניות.", "It is not known whether the last change was saved. Checking again every few seconds."],
  ["settings.vpnNotSaved", "השינוי לא נשמר. לחץ שוב על \"החל והתחבר מחדש\".", "The change was not saved. Press \"Apply and reconnect\" again."],
  ["setup.vpn.notSaved", "הבחירה לא נשמרה. לחץ שוב על \"הבא\".", "Your choice was not saved. Press \"Next\" again."],
  ["setup.vpn.notSavedChoose", "הבחירה לא נשמרה. בחר אותה שוב.", "Your choice was not saved. Choose it again."],
  ["setup.vpn.changedUnknown", "ההגדרות של ה-VPN השתנו בינתיים ממקום אחר. הטופס מציג עכשיו את מה ששמור. בדוק אותו.", "The VPN settings were changed from somewhere else meanwhile. The form now shows what is stored. Check it."],
  ["settings.vpnPlaceChangedUnknown", "ההגדרות של ה-VPN השתנו בינתיים ממקום אחר. בדוק את המיקום.", "The VPN settings were changed from somewhere else meanwhile. Check the location."],
  ["settings.vpnPlaceNotSaved", "המיקום לא נשמר. בחר שוב.", "The location was not saved. Pick it again."],
  ["settings.vpnLastNotSaved", "השינוי האחרון ב-VPN לא נשמר.", "The last VPN change was not saved."],
  ["settings.vpnLastChanged", "ההגדרות של ה-VPN השתנו בינתיים ממקום אחר. בדוק שזה ה-VPN שרצית.", "The VPN settings were changed from somewhere else meanwhile. Check that this is the VPN you want."],
  ["settings.vpnNoRead", "לא הצלחתי לקרוא את הגדרות ה-VPN מהבית. מנסה שוב כל כמה שניות.", "Could not read the VPN settings from home. Trying again every few seconds."],
  ["settings.vpnChangedElsewhere", "הגדרות ה-VPN השתנו בינתיים ממקום אחר, ולכן השינוי הזה לא נשמר. השורה מציגה עכשיו את מה ששמור.", "The VPN settings were changed from somewhere else meanwhile, so this change was not saved. The row now shows what is stored."],
  ["settings.vpnNoKey", "המפתח של הספק הזה לא שמור. לחץ \"החלף\" והזן אותו.", "This provider's key is not stored. Press \"Change\" and enter it."],
  ["setup.vpn.nordUnreachable", "NordVPN לא ענה, ולכן אי אפשר היה לבדוק את ה-Token. שום דבר לא שונה. נסה שוב בעוד רגע.", "NordVPN did not answer, so the token could not be checked. Nothing was changed. Try again in a moment."],
  ["setup.vpn.proton.s6", "לחץ **החל והתחבר מחדש** (בהגדרות) או **הבא** (בהתקנה).", "Press **Apply and reconnect** (in Settings) or **Next** (in setup)."],
];

test('the VPN form says what it does in the words given, in Hebrew and English', () => {
  for (const [key, hebrew, english] of GIVEN) {
    assert.equal(at(he, key), hebrew, `he: ${key}`);
    assert.equal(at(en, key), english, `en: ${key}`);
  }
});

test('a button named in the words is named as the button itself is', () => {
  for (const [strings, apply, next, change] of [[en, 'settings.vpnApply', 'common.next', 'settings.vpnChange'], [he, 'settings.vpnApply', 'common.next', 'settings.vpnChange']]) {
    assert.ok(at(strings, 'settings.vpnDraft').includes(`"${at(strings, apply)}"`));
    assert.ok(at(strings, 'settings.vpnNotSaved').includes(`"${at(strings, apply)}"`));
    assert.ok(at(strings, 'setup.vpn.draft').includes(`"${at(strings, next)}"`));
    assert.ok(at(strings, 'setup.vpn.notSaved').includes(`"${at(strings, next)}"`));
    assert.ok(at(strings, 'settings.vpnNoKey').includes(`"${at(strings, change)}"`));
  }
});

test('the words of the old flow are gone: the wait before Apply, the question after a saved key, Verify, the refusal of a check', () => {
  for (const strings of [en, he]) {
    for (const key of ['settings.vpnApplying', 'settings.vpnCloseKeySaved', 'setup.vpn.conf.notSaved', 'setup.vpn.verify', 'setup.vpn.refused']) {
      assert.equal(at(strings, key), undefined, key);
    }
    assert.ok(!/Verify|בדוק/.test(at(strings, 'setup.vpn.proton.s6')), 'the guide no longer asks for Verify');
  }
});
