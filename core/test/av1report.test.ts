// The report's section "AV1": figures and kinds only. Every name is made up.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { av1Report } from '../src/tv/av1report.ts';

const HOME = [10, 0, 0, 23].join('.');
const now = Date.parse('2026-11-15T20:00:00Z');
const ago = (min: number) => now - min * 60_000;
const world = (stored: Record<string, unknown>) => <T>(k: string) => (stored[k] as T) ?? null;

test('a home where nothing was learned or counted yet gets a section that says so', () => {
  const text = av1Report(world({}), now);
  assert.match(text, /nothing learned, nothing counted yet/);
  assert.match(text, /Preference for versions that are not AV1: off/);
  assert.match(text, /seen in the last 30 days: 0 \(the engines' history was not read yet\)/);
});
