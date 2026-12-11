// Plex asked to scan ONE folder now (scanFolderNow, plex/refresher.ts): what the pass over every Hebrew subtitle file
// hands its folders to, one at a time. A made-up Plex with two libraries; a test never asks a real one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanFolderNow } from '../src/plex/refresher.ts';

const MOVIES = '/Volumes/Library Disk/CineHarbor/Movies';
const TV = '/Volumes/Library Disk/CineHarbor/TV';
function plex(over: { scanning?: string[]; failAt?: 'sections' | 'refresh' } = {}) {
  const asked: string[] = [];
  const client = {
    sections: async () => {
      if (over.failAt === 'sections') throw new Error('connect ECONNREFUSED');
      return [
        { key: '1', title: 'Movies', type: 'movie', locations: [MOVIES] },
        { key: '2', title: 'TV Shows', type: 'show', locations: [TV] },
        { key: '3', title: 'Home videos', type: 'movie', locations: ['/Volumes/Library Disk/Home'] },
      ];
    },
    scanning: async () => (over.scanning ?? []).map((title) => ({ title: `Scanning ${title}`, progress: 40 })),
    refreshSection: async (key: string, folder?: string) => {
      if (over.failAt === 'refresh') throw new Error('HTTP 500');
      asked.push(`${key} ${folder}`);
    },
  };
  const secrets = (token: string | null = 't') => ({ get: () => ({ plexToken: token, plexClientId: 'c' }) }) as never;
  const scan = (kind: 'movie' | 'tv', folder: string, o: { token?: string | null; mounted?: boolean } = {}) => scanFolderNow(secrets(o.token === undefined ? 't' : o.token), kind, folder, () => o.mounted ?? true, () => client as never);
  return { asked, scan };
}

test('one folder is asked of the one library that covers it, once, and nothing is written down anywhere', async () => {
  const p = plex();
  assert.equal(await p.scan('movie', `${MOVIES}/Lumen Fall (2026)`), 'ok');
  assert.equal(await p.scan('tv', `${TV}/Made Up Harbour/Season 01`), 'ok');
  assert.deepEqual(p.asked, [`1 ${MOVIES}/Lumen Fall (2026)`, `2 ${TV}/Made Up Harbour/Season 01`]);
});

test('a library Plex is scanning now is not asked (Plex drops a scan asked then): the answer is "busy", to ask again later', async () => {
  const p = plex({ scanning: ['Movies'] });
  assert.equal(await p.scan('movie', `${MOVIES}/Lumen Fall (2026)`), 'busy');
  assert.deepEqual(p.asked, []);
  // Another library being scanned does not hold this one.
  assert.equal(await p.scan('tv', `${TV}/Made Up Harbour/Season 01`), 'ok');
  assert.deepEqual(p.asked, [`2 ${TV}/Made Up Harbour/Season 01`]);
});

test('no Plex connected, or no library of the folder’s kind covers it: nobody to tell ("none"), and Plex is asked nothing', async () => {
  const p = plex();
  assert.equal(await p.scan('movie', `${MOVIES}/Lumen Fall (2026)`, { token: null }), 'none');
  assert.equal(await p.scan('movie', '/Volumes/Other Disk/CineHarbor/Movies/X'), 'none');
  // A film's folder is not scanned into a library of shows that happens to cover its path, nor the other way.
  assert.equal(await p.scan('tv', `${MOVIES}/Lumen Fall (2026)`), 'none');
  assert.deepEqual(p.asked, []);
});

test('Plex not answering, or the folder’s disk away, is "failed": the folder stays in its line', async () => {
  assert.equal(await plex({ failAt: 'sections' }).scan('movie', `${MOVIES}/x`), 'failed');
  assert.equal(await plex({ failAt: 'refresh' }).scan('movie', `${MOVIES}/x`), 'failed');
  const p = plex();
  assert.equal(await p.scan('movie', `${MOVIES}/x`, { mounted: false }), 'failed');
  assert.deepEqual(p.asked, []);
});
