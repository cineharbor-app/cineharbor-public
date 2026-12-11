import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lookup, metadataDown } from '../src/engines/library.ts';

test('a metadata server that does not answer: marked down, and the next lookups fail at once', async () => {
  let calls = 0;
  const hang = () => (calls++, Promise.reject(new Error('The operation was aborted due to timeout')));
  await assert.rejects(lookup('radarr', hang), /metadata_unavailable/);
  assert.ok(metadataDown('radarr'));
  assert.ok(!metadataDown('sonarr'));
  await assert.rejects(lookup('radarr', hang), /metadata_unavailable/);
  assert.equal(calls, 1);
  assert.equal(await lookup('sonarr', async () => 'ok'), 'ok');
});
