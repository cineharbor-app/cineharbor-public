import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plexOpenPage, plexOpenUrl } from '../src/plex/openpage.ts';

const links = {
  app: 'plex://preplay/?metadataKey=%2Flibrary%2Fmetadata%2F1&metadataType=1&server=abc',
  android: 'intent://libraries/abc/unmatched/%2Flibrary%2Fmetadata%2F1#Intent;scheme=plex;package=com.plexapp.android;S.browser_fallback_url=x;end',
  web: 'https://app.plex.tv/desktop/#!/server/abc/details?key=%2Flibrary%2Fmetadata%2F1',
};

test('plexOpenUrl builds the page address with the three links', () => {
  const u = new URL(plexOpenUrl('https://home.example.app/', links));
  assert.equal(u.pathname, '/open/plex');
  assert.equal(u.searchParams.get('a'), links.app);
  assert.equal(u.searchParams.get('i'), links.android);
  assert.equal(u.searchParams.get('w'), links.web);
});

test('plexOpenPage accepts only plex://, Plex intents and app.plex.tv links', () => {
  const page = plexOpenPage({ a: links.app, i: links.android, w: links.web })!;
  assert.ok(page.includes('location.replace(L.i)'));
  assert.equal(plexOpenPage({ w: 'https://evil.example/phish' }), null);
  assert.equal(plexOpenPage({ i: 'intent://x#Intent;package=com.evil;end' }), null);
  assert.equal(plexOpenPage({ a: 'https://evil.example' }), null);
  assert.equal(plexOpenPage({}), null);
});

test('plexOpenPage escapes script-breaking text', () => {
  const page = plexOpenPage({ w: links.web, a: links.app + '"</script><script>alert(1)' })!;
  assert.ok(page, 'a plex:// link is accepted');
  assert.equal(page.includes('</script><script>alert'), false);
});
