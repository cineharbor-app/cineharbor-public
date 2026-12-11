// The words of a library disk's rename on its row (web/src/diskrename.ts): what the card says while Plex scans the
// disk under its new name and once the titles are checked. Core: core/src/system/diskrename.ts (phase plex_scan,
// `scanned`). docs/STATE-MACHINES.md 6.21.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import en from '../../web/src/i18n/en.ts';
import he from '../../web/src/i18n/he.ts';
import { renameLine, refusalText } from '../../web/src/diskrename.ts';

/** The app's `t` over one language file: the key's sentence with its values put in. */
const sayIn = (dict) => (key, vars = {}) => {
  const v = key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), dict);
  if (typeof v !== 'string') return 'defaultValue' in vars ? vars.defaultValue : key;
  return v.replace(/\{\{(\w+)\}\}/g, (_, k) => (k in vars ? String(vars[k]) : `{{${k}}}`));
};
const BOTH = [['en', sayIn(en)], ['he', sayIn(he)]];
const bare = (s) => s.replace(/[⁦-⁩]/g, '');
const time = () => '10:00';
const rec = (o) => ({ id: 'r1', which: 'main', fromName: 'Main', toName: 'Alder', phaseAt: 0, scanFrom: 0, ...o });

test('while Plex scans the renamed disk, its row says only how far the scan is, never a count of titles found', () => {
  // The owner's case: 0 titles counted (the check comes at the end) while Plex was at 87%.
  const r = rec({ phase: 'plex_scan', scanned: { done: 0, total: 4471, pct: 87, at: 0 } });
  for (const [lang, t] of BOTH) {
    const text = bare(renameLine(t, r, time).text);
    assert.match(text, /87%/, lang);
    assert.doesNotMatch(text, /4471|\b0\b/, `${lang}: ${text}`);
    assert.doesNotMatch(text, /\{\{/, lang);
  }
  assert.match(bare(renameLine(BOTH[0][1], r, time).text), /^The library is looking at the disk "Alder": 87%/);
  // A percent Plex did not give is not said as 0%.
  for (const [lang, t] of BOTH) assert.doesNotMatch(renameLine(t, rec({ phase: 'plex_scan', scanned: { done: 0, total: 4471, pct: null, at: 0 } }), time).text, /%|\{\{/, lang);
  // The refusal of another change meanwhile says the same.
  for (const [lang, t] of BOTH) {
    const text = bare(refusalText(t, 'rename_running', r, time));
    assert.match(text, /87%/, lang);
    assert.doesNotMatch(text, /4471|\{\{/, `${lang}: ${text}`);
  }
});

test('once the titles are checked, the row says how many were kept of how many', () => {
  const checked = { done: 4471, total: 4471, pct: 100, at: 0, checked: true };
  for (const phase of ['plex_old', 'done']) {
    const text = bare(renameLine(BOTH[0][1], rec({ phase, scanned: checked }), time).text);
    assert.match(text, /4471 of 4471 titles kept/, `${phase}: ${text}`);
    assert.match(bare(renameLine(BOTH[1][1], rec({ phase, scanned: checked }), time).text), /4471 מתוך 4471 כותרים נשמרו/, phase);
  }
  // Checked with some not found yet: Plex is asked again; the row says what was kept so far and that it looks again.
  const part = rec({ phase: 'plex_scan', scanned: { done: 4400, total: 4471, pct: 30, at: 0, checked: true } });
  for (const [lang, t] of BOTH) {
    const text = bare(renameLine(t, part, time).text);
    assert.match(text, /4400/, lang);
    assert.match(text, /4471/, lang);
    assert.doesNotMatch(text, /\{\{/, lang);
  }
  assert.match(bare(renameLine(BOTH[0][1], part, time).text), /4400 of 4471 titles kept so far/);
  // A rename with no title on the disk in the library (no scan at all) says no count.
  assert.doesNotMatch(renameLine(BOTH[0][1], rec({ phase: 'done' }), time).text, /titles kept/);
});
