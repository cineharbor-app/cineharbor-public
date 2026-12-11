// Play on an Apple TV (the first real tries, Nov 17, 14:04): Plex for Apple TV opened another film once and its home
// once from our link. What the link carries is checked here: the item's key and the server's id are this Mac's own
// Plex server's (never a key of another server or of plex.tv), and the report says so per try, as yes or no with a
// length, never a value. And the report's lines on plex.tv's resources: is Plex for Apple TV a player Core could
// command there? Plex is a stand-in; ids are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePlayItem, resourceLines } from '../src/tv/appletv/playitem.ts';

const MID = 'abcdef0123456789abcdef0123456789abcdef01';
function fakePlex(o: { mid?: string | null; items?: Record<string, string>; link?: { key: string; server: string } | null } = {}) {
  const asked: string[] = [];
  return {
    asked,
    machineId: async () => {
      if (o.mid === null) throw new Error('no answer');
      return o.mid ?? MID;
    },
    raw: async (p: string) => {
      asked.push(p);
      const m = /^\/library\/metadata\/(\d+)$/.exec(p);
      const type = m ? (o.items ?? { '4242': 'movie' })[m[1]] : undefined;
      return { MediaContainer: { Metadata: type ? [{ type }] : [] } };
    },
    link: async () => o.link ?? null,
  };
}

test("the item sent to an Apple TV is checked against this server: its key is an item here, and the server id is this server's", async () => {
  const p = fakePlex();
  const r = await resolvePlayItem(p as never, { key: '4242' }, async () => null);
  assert.deepEqual(r, { ratingKey: '4242', server: MID, kind: 'movie', checks: { keyHere: true, keyLength: 4, serverHere: true, serverLength: 40 } });
  // By the title's details: the key and server of the library index (this server's).
  const byQ = await resolvePlayItem(fakePlex({ items: { '77': 'episode' } }) as never, { q: { kind: 'episode', tvdb: '1' } }, async () => ({ key: '77', server: MID }));
  assert.deepEqual(byQ, { ratingKey: '77', server: MID, kind: 'episode', checks: { keyHere: true, keyLength: 2, serverHere: true, serverLength: 40 } });
});

test('a key that is not an item of this server, or a server id that is not this one, is said as no; a server that did not answer is not known', async () => {
  const notHere = await resolvePlayItem(fakePlex({ items: {} }) as never, { q: { kind: 'movie', tmdb: '9' } }, async () => ({ key: '555', server: MID }));
  assert.deepEqual(notHere, { error: 'not_in_plex' });
  const otherServer = await resolvePlayItem(fakePlex() as never, { q: { kind: 'movie', tmdb: '9' } }, async () => ({ key: '4242', server: 'f'.repeat(40) }));
  assert.ok(!('error' in otherServer));
  assert.deepEqual((otherServer as { checks: unknown }).checks, { keyHere: true, keyLength: 4, serverHere: false, serverLength: 40 });
  assert.deepEqual(await resolvePlayItem(fakePlex({ mid: null }) as never, { key: '4242' }, async () => null), { error: 'plex_unreachable' });
  assert.deepEqual(await resolvePlayItem(fakePlex() as never, { key: 'x' }, async () => null), { error: 'bad_item' });
});

test("plex.tv's resources are said by product, what each provides and its connections by kind and form, never a name or an address", () => {
  const lines = resourceLines([
    { name: 'Den Apple TV', product: 'Plex for Apple TV', platform: 'tvOS', provides: 'client,player,pubsub-player', presence: true, owned: true, clientIdentifier: 'secret-id', connections: [{ address: [192, 168, 1, 40].join('.'), local: true, relay: false, uri: 'http://x' }, { address: ['fd00', '', '5'].join(':'), local: true, relay: false, uri: 'http://y' }] },
    { name: 'The Mac', product: 'Plex Media Server', platform: 'MacOSX', provides: 'server', presence: true, owned: true, connections: [{ address: [10, 0, 0, 2].join('.'), local: true, relay: false }, { address: 'a-relay.plex.direct', local: false, relay: true }] },
    { name: 'Phone', product: 'Plex for iOS', platform: 'iOS', provides: 'client,player', presence: false, owned: true, connections: [] },
  ]);
  assert.deepEqual(lines, [
    "plex.tv's devices of this account: 3",
    '  Plex for Apple TV / tvOS · provides client,player,pubsub-player · online: yes · connections: local IPv4 private, local IPv6',
    '  Plex Media Server / MacOSX · provides server · online: yes · connections: local IPv4 private, relay a name',
    '  Plex for iOS / iOS · provides client,player · online: no · connections: none',
  ]);
  for (const l of lines) assert.ok(!/Den|Mac\b|Phone|secret|192\.168|10\.0|fd00|plex\.direct/.test(l), l);
  assert.deepEqual(resourceLines(null), ["plex.tv's devices of this account: not known (plex.tv did not answer)"]);
});

test("the key in the link is the item's own key in this Plex server, never the engine's id or the title's TMDB or IMDb id", async () => {
  const asked: unknown[] = [];
  const p = fakePlex({ items: { '4242': 'movie' } });
  const r = await resolvePlayItem(p as never, { q: { kind: 'movie', tmdb: '550', imdb: 'tt0137523', title: 'A Made-up Film', year: 1999 } }, async (q) => (asked.push(q), { key: '4242', server: MID }));
  assert.equal((r as { ratingKey: string }).ratingKey, '4242');
  assert.deepEqual(p.asked, ['/library/metadata/4242']);
  assert.deepEqual(asked, [{ kind: 'movie', tmdb: '550', imdb: 'tt0137523', title: 'A Made-up Film', year: 1999 }]);
  // The details win over a key sent beside them (as the TV buttons' play): the key is always the one found here.
  const both = await resolvePlayItem(fakePlex({ items: { '4242': 'movie', '550': 'movie' } }) as never, { key: '550', q: { kind: 'movie', tmdb: '550' } }, async () => ({ key: '4242', server: MID }));
  assert.equal((both as { ratingKey: string }).ratingKey, '4242');
});
