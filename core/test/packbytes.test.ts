import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-packbytes-')) + '/data';
const { packBytes } = await import('../src/system/diagnostics.ts');

test('a pack line in the report says which disk the pack is saved on', async () => {
  const { registerLibraryDisks } = await import('../src/notify/imports.ts');
  registerLibraryDisks(() => [{ slug: 'three', root: '/Volumes/Three/CineHarbor', downloads: 'on' }]);
  try {
    assert.equal(packBytes({ category: 'cineharbor-packs', downloaded: 1, uploaded: 0, size: 2, total_size: 2, save_path: '/disks/three/.disk-downloads' }), ' bytes: down 1, up 0, wanted 2 of 2, on disk three');
    assert.equal(packBytes({ category: 'cineharbor-packs', downloaded: 1, uploaded: 0, size: 2, total_size: 2, save_path: '/data/.downloads/packs' }), ' bytes: down 1, up 0, wanted 2 of 2, on disk main');
  } finally {
    registerLibraryDisks(() => []);
  }
});
