import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refreshItemsInFolder } from '../src/plex/refreshfolder.ts';

const part = (file: string) => ({ Media: [{ Part: [{ file }] }] });
function fakePlex() {
  const asked: string[] = [];
  const listed: string[] = [];
  const plex = {
    sections: async () => [
      { key: '1', title: 'Movies', type: 'movie', locations: ['/Volumes/Lib/Movies', '/Volumes/Other/Movies/'] },
      { key: '2', title: 'TV', type: 'show', locations: ['/Volumes/Lib/TV'] },
      { key: '3', title: 'Old films', type: 'movie', locations: ['/Volumes/Gone/Movies'] },
    ],
    libraryFiles: async (key: string, type: 1 | 4) => {
      listed.push(`${key}:${type}`);
      if (key === '1')
        return [
          { ratingKey: '10', ...part('/Volumes/Lib/Movies/Lumen Fall (2019)/Lumen Fall (2019).mkv') },
          { ratingKey: '11', ...part('/Volumes/Lib/Movies/Lumen Fall (2019)/Extras/Trailer.mkv') },
          { ratingKey: '12', ...part('/Volumes/Lib/Movies/Lumen Fall 2 (2021)/Lumen Fall 2 (2021).mkv') },
        ];
      return [{ ratingKey: '20', ...part('/Volumes/Lib/TV/Show/Season 01/Show - S01E01.mkv') }];
    },
    refreshItem: async (k: string) => void asked.push(k),
  };
  return { plex, asked, listed };
}

test('only the titles whose file is right in the folder are read again, from the library that holds it', async () => {
  const f = fakePlex();
  assert.equal(await refreshItemsInFolder(f.plex as never, 'movie', '/Volumes/Lib/Movies/Lumen Fall (2019)'), 1);
  assert.deepEqual(f.asked, ['10']);
  // The show library and a film library elsewhere are not listed.
  assert.deepEqual(f.listed, ['1:1']);
});

test('an episode’s folder reads its episodes again', async () => {
  const f = fakePlex();
  assert.equal(await refreshItemsInFolder(f.plex as never, 'tv', '/Volumes/Lib/TV/Show/Season 01/'), 1);
  assert.deepEqual(f.asked, ['20']);
  assert.deepEqual(f.listed, ['2:4']);
});

test('a Plex that does not answer is said to the caller, and nothing is asked', async () => {
  const f = fakePlex();
  f.plex.sections = async () => {
    throw new Error('ECONNREFUSED');
  };
  await assert.rejects(refreshItemsInFolder(f.plex as never, 'movie', '/Volumes/Lib/Movies/Lumen Fall (2019)'));
  assert.deepEqual(f.asked, []);
});
