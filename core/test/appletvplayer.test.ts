// The mini player's remote (P7-8): an item of GET /api/tvs/now carries `appleTv`, the id of the paired Apple TV it
// plays on, only when the Apple TV pairing matched its Plex player for certain (`boxForPlayer`); otherwise none, and
// the mini player shows no Remote button. Plex and the pairing are stand-ins; names and addresses are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-atvplayer-'));
const { nowPlaying } = await import('../src/tv/remote.ts');
const { appleTvPairing } = await import('../src/tv/appletv/pairing.ts');

class MemState {
  m = new Map<string, unknown>();
  get<T>(k: string) {
    return (this.m.get(k) as T) ?? null;
  }
  set(k: string, v: unknown) {
    this.m.set(k, v);
  }
}
const AT = [192, 168, 1, 40].join('.');
const BOX_ID = '3f9a12c07b55';
const PLAYER = { id: 'ATV-PLAYER', name: 'Den Apple TV', product: 'Plex for Apple TV', address: AT };
const plex = {
  players: async () => [PLAYER],
  raw: async (p: string) => {
    if (p === '/status/sessions') return { MediaContainer: { Metadata: [{ ratingKey: '501', viewOffset: 60_000, duration: 3_000_000, Player: { machineIdentifier: PLAYER.id, state: 'playing' } }] } };
    if (p === '/library/metadata/501') return { MediaContainer: { Metadata: [{ ratingKey: '501', type: 'movie', title: 'A Made-up Film', duration: 3_000_000 }] } };
    return { MediaContainer: {} };
  },
};

test('a title playing on a paired Apple TV carries the box, only when the pairing matched its Plex player', async () => {
  const asked: unknown[] = [];
  appleTvPairing.instance = { boxForPlayer: (p: { product?: string; address?: string }) => (asked.push(p), p.address === AT && p.product === 'Plex for Apple TV' ? { id: BOX_ID, name: 'Den Apple TV' } : null), notePlaying: () => {} } as never;
  const [item] = await nowPlaying(plex as never, new MemState() as never);
  assert.deepEqual([item.appleTv, item.appleTvName], [BOX_ID, 'Den Apple TV']);
  assert.deepEqual(asked, [{ product: 'Plex for Apple TV', address: AT }]);
  // Not matched for certain (or no pairing at all): no box, and so no Remote button.
  appleTvPairing.instance = { boxForPlayer: () => null, notePlaying: () => {} } as never;
  assert.equal((await nowPlaying(plex as never, new MemState() as never))[0].appleTv, undefined);
  appleTvPairing.instance = null;
  assert.equal((await nowPlaying(plex as never, new MemState() as never))[0].appleTv, undefined);
});
