import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heldReason } from '../src/routes/stack.ts';

test('heldReason names why the engines are kept stopped, Stop everything first', () => {
  assert.equal(heldReason([]), null);
  assert.equal(heldReason(['disk_disconnected:library']), 'disk');
  assert.equal(heldReason(['disk_disconnected:library', 'stop_everything']), 'stop_everything');
  assert.equal(heldReason(['library_switch']), 'switch');
  assert.equal(heldReason(['something_new']), 'other');
});
