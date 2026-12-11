import type { VpnRead } from './vpnpicture.ts';

/**
 * Home's VPN read, or no answer (docs/STATE-MACHINES.md 13.3 I7): the answer of `GET /api/vpn/credentials`, and the
 * answer of `POST /api/vpn/use` that the picture writes as its read, as `vpnRead` in core/src/vpn/stored.ts builds them.
 * Anything else throws, and so is no answer where the page asks: a read that failed (the row says it could not read,
 * and reads again in 10 seconds), a request that got no answer ("not known": home may have stored it, the reads
 * decide). The case it is for: an update rolled back while a page of the newer version is open. The released
 * version's read is `{ hasKey, hasNordToken }` only; written into the picture, the page's copy of the choice, the
 * menu's VPN badge, the Settings row and the form would read a provider of nothing, and the whole page would go blank
 * (the version watcher that reloads it too). A plain module, so its plain tests can call it
 * (tools/shots/vpnanswer.test.mjs).
 */
export function vpnAnswer(raw: unknown): VpnRead {
  const r = raw as Record<string, unknown> | null;
  const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
  const textOrNull = (x: unknown) => x === null || typeof x === 'string';
  const read =
    isObject(r) &&
    isObject(r.vpn) &&
    textOrNull(r.vpn.provider) &&
    typeof r.hasKey === 'boolean' &&
    typeof r.hasPresharedKey === 'boolean' &&
    typeof r.hasNordToken === 'boolean' &&
    textOrNull(r.keyFor) &&
    textOrNull(r.tag) &&
    Array.isArray(r.held) &&
    r.held.every((h) => typeof h === 'string');
  if (!read) throw new Error('not_a_vpn_read');
  return raw as VpnRead;
}
