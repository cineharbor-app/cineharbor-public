// What plays now, as files: the marks hold only the folder of what plays (routes/submarks.ts, docs 9.22).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { playingFiles } from '../src/plex/playingfiles.ts';

const root = ['', 'Volumes', 'Library Disk', 'CineHarbor'].join('/');

test('the files of what plays are read from Plex by each title’s key, every part of a title; a key Plex does not answer for, or answers without a file, makes it unknown', async () => {
  const meta: Record<string, unknown> = {
    '21': { MediaContainer: { Metadata: [{ Media: [{ Part: [{ file: `${root}/Movies/Tarn (2012)/Tarn (2012).mkv` }, { file: `${root}/Movies/Tarn (2012)/Tarn (2012) - pt2.mkv` }] }] }] } },
    '22': { MediaContainer: { Metadata: [{ Media: [{ Part: [{ file: `${root}/TV/Show/Season 01/Show - S01E01.mkv` }] }] }] } },
    '23': { MediaContainer: { Metadata: [{ Media: [] }] } },
  };
  const raw = async <T>(p: string): Promise<T> => {
    const key = p.replace('/library/metadata/', '');
    if (!(key in meta)) throw new Error('no answer');
    return meta[key] as T;
  };
  assert.deepEqual(await playingFiles(raw, ['21', '22', '21']), [`${root}/Movies/Tarn (2012)/Tarn (2012).mkv`, `${root}/Movies/Tarn (2012)/Tarn (2012) - pt2.mkv`, `${root}/TV/Show/Season 01/Show - S01E01.mkv`]);
  assert.deepEqual(await playingFiles(raw, []), []);
  assert.equal(await playingFiles(raw, ['21', '99']), null);
  assert.equal(await playingFiles(raw, ['23']), null);
  assert.equal(await playingFiles(raw, ['../identity']), null);
});
