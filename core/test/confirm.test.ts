import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QuestionLine, buttonWords, keyAnswer, type Ask } from '../../web/src/confirmline.ts';

// The confirm dialog's own rules (web/src/confirmline.ts, used by ConfirmDialog.tsx): no React, so they run here.
const t = (key: string) => ({ 'common.ok': 'OK', 'common.cancel': 'Cancel' })[key] ?? key;

test('with a dangerous question a bare Enter presses nothing; Escape still says no, and Enter on the yes button the owner moved to still says yes', () => {
  assert.deepEqual(keyAnswer('Enter', true, false), { answer: null, block: true });
  assert.deepEqual(keyAnswer('Escape', true, false), { answer: false, block: false });
  assert.deepEqual(keyAnswer('Enter', true, true), { answer: null, block: false });
  // A question that is not dangerous: Enter is yes, as before.
  assert.deepEqual(keyAnswer('Enter', false, false), { answer: true, block: false });
  assert.deepEqual(keyAnswer('a', true, false), { answer: null, block: false });
});

test('a question given the words of its buttons shows them; one given none keeps OK and Cancel', () => {
  assert.deepEqual(buttonWords({ yes: 'Disconnect', no: 'Keep' }, t), { yes: 'Disconnect', no: 'Keep' });
  assert.deepEqual(buttonWords({}, t), { yes: 'OK', no: 'Cancel' });
});

test('a second question waits its turn: the answer goes to the question on the screen, and the next one cannot be said yes to in its first moment', () => {
  let clock = 1000;
  const shown: (string | null)[] = [];
  const line = new QuestionLine((a) => shown.push(a?.text ?? null), () => clock);
  const answers: Record<string, boolean> = {};
  const ask = (text: string): Ask => ({ text, resolve: (ok) => (answers[text] = ok) });
  const a = ask('A');
  const b = ask('B');
  line.push(a);
  line.push(b);
  assert.equal(line.current(), a);
  line.answer(b, true); // not on the screen: ignored
  assert.deepEqual(answers, {});
  line.answer(a, true);
  assert.deepEqual(answers, { A: true });
  assert.equal(line.current(), b);
  line.answer(a, false); // a double tap on A
  line.answer(b, true); // the same moment: not B's yes
  assert.equal(line.current(), b);
  clock += 400;
  line.answer(b, true);
  assert.deepEqual(answers, { A: true, B: true });
  assert.deepEqual(shown, ['A', 'B', null]);
  // The dialog taken off the page: what still waits is answered no.
  const c = ask('C');
  line.push(c);
  line.closeAll();
  assert.equal((answers as Record<string, boolean>).C, false);
});

// With Plex disconnected nobody is ever seen watching (`readViewing` in core/src/system/viewing.ts answers
// "nobody" when there is no Plex), so the whole of viewing mode stops, not only the quieting of Plex. The
// question before the disconnect has to say so, by the name the mode's card has in Settings.
test('the question before disconnecting Plex says that viewing mode stops with it, by the name of its card in Settings, in both languages', async () => {
  type Words = { plex: { disconnectConfirm: string }; viewing: { title: string } };
  const he = (await import('../../web/src/i18n/he.ts')).default as unknown as Words;
  const en = (await import('../../web/src/i18n/en.ts')).default as unknown as Words;
  for (const words of [he, en]) {
    assert.ok(words.viewing.title.length > 0);
    assert.ok(words.plex.disconnectConfirm.toLowerCase().includes(words.viewing.title.toLowerCase()), words.plex.disconnectConfirm);
  }
});
