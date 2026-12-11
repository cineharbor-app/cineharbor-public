import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../../web/src/api.ts';

// What reaches the page's picture of the VPN as home's read goes through one door (web/src/vpnanswer.ts,
// docs/STATE-MACHINES.md 13.3 I7). The door has its own tests (tools/shots/vpnanswer.test.mjs); these go through the
// page's own two calls (web/src/api.ts) with the browser's fetch replaced, so the door cannot be taken out of
// either of them unnoticed. Plain node cannot load api.ts, which is why they live here.
const answers = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
const read = { vpn: { provider: null }, hasKey: false, hasPresharedKey: false, hasNordToken: false, keyFor: null, tag: null, held: [] };

test("the page's VPN read goes through the door: the answer of a version from before, which has no choice in it, is no answer", async () => {
  const real = globalThis.fetch;
  try {
    // An update rolled back while a page of the newer version is open: this is all the older version answers.
    globalThis.fetch = answers({ hasKey: true, hasNordToken: true });
    await assert.rejects(api.vpnRead(), /not_a_vpn_read/);
    // A true read comes through as it is.
    globalThis.fetch = answers(read);
    assert.deepEqual(await api.vpnRead(), read);
  } finally {
    globalThis.fetch = real;
  }
});

test("the answer of the page's VPN request goes through the door: an ok that is not the read is no answer", async () => {
  const real = globalThis.fetch;
  const body = { tag: 'tag-page-0001', on: null, vpn: { provider: 'none' as const } };
  try {
    globalThis.fetch = answers({ ok: true });
    await assert.rejects(api.useVpn(body), /not_a_vpn_read/);
    globalThis.fetch = answers({ ok: true, ...read });
    assert.deepEqual(await api.useVpn(body), { ok: true, ...read });
  } finally {
    globalThis.fetch = real;
  }
});
