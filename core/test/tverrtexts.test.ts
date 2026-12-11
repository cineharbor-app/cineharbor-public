import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Every reason Core can give for a failed "Watch on TV" or remote command has a sentence on the page, in
// both languages: a code with no text reads "Something went wrong" (or blames the TV) with no next step.
const root = path.resolve(import.meta.dirname, '..', '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
const thrown = (p: string) => [...read(p).matchAll(/Error\(\s*[`'"]([a-z_]+)/g)].map((m) => m[1]);
const sent = (p: string, from: string, to: string) => {
  const s = read(p);
  const part = s.slice(s.indexOf(from), s.indexOf(to, s.indexOf(from)));
  return [...part.matchAll(/error: '([a-z_]+)'/g)].map((m) => m[1]);
};
/** The keys of `<section>: { … err: { … } }` in a dictionary (each err block is one line). */
function errKeys(dict: string, section: string): string[] {
  const s = read(`web/src/i18n/${dict}.ts`);
  const at = s.indexOf(`\n  ${section}: {`);
  const line = s.slice(s.indexOf('err: {', at), s.indexOf('\n', s.indexOf('err: {', at)));
  return [...line.matchAll(/[{,]\s*(\w+):/g)].map((m) => m[1]);
}

test('every reason a play on a TV can fail for has a text in both languages', () => {
  const codes = new Set([
    ...thrown('core/src/tv/play.ts'),
    ...thrown('core/src/tv/records.ts'),
    ...thrown('core/src/tv/lg.ts'),
    ...sent('core/src/routes/tv.ts', "'/api/tvs/play'", '\n  });'),
  ]);
  for (const dict of ['en', 'he']) {
    const keys = errKeys(dict, 'tvs');
    assert.deepEqual([...codes].filter((c) => !keys.includes(c)), [], `tvs.err in ${dict}.ts`);
  }
});

test('every reason a remote command can fail for has a text in both languages', () => {
  const codes = new Set([
    ...thrown('core/src/tv/remote.ts'),
    ...[...read('core/src/tv/remote.ts').matchAll(/'(no_(?:next|prev)_episode)'/g)].map((m) => m[1]),
    // What the remote reaches the TV with (pairing is not done from the remote).
    ...thrown('core/src/tv/lg.ts').filter((c) => !c.startsWith('tv_pairing') && c !== 'bad_mac'),
    ...sent('core/src/routes/tv.ts', "'/api/tvs/control'", '\n  });'),
  ]);
  for (const dict of ['en', 'he']) {
    const keys = errKeys(dict, 'mini');
    assert.deepEqual([...codes].filter((c) => !keys.includes(c)), [], `mini.err in ${dict}.ts`);
  }
});
