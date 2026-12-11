// The released versions' two VPN routes that write, as they are from fd28688 (0.9.232) to f2b221e (0.9.235), the
// same in all of them: the last versions before POST /api/vpn/use, and so whatever version a rolled-back update lands
// on. For the tests of an update that is rolled back: what the released page writes into the same database file. They
// know nothing of a tag, of whose key it is, or of a preshared key. The stores they use are this version's: their
// tables and their writes are the released ones (this version only adds a field).
import Fastify from 'fastify';
import type { Db } from '../src/db.ts';
import type { Settings } from '../src/settings.ts';
import { SettingsStore } from '../src/settings.ts';
import { SecretsStore } from '../src/secrets.ts';
import { nordlynxPrivateKey } from '../src/vpn/nordvpn.ts';

/** The released routes on this database: PATCH /api/settings with a `vpn`, and POST /api/vpn/credentials. */
export async function releasedVpnRoutes(db: Db) {
  const settings = new SettingsStore(db);
  const secrets = new SecretsStore(db);
  const app = Fastify();
  // core/src/routes/api.ts from fd28688 to f2b221e, the VPN's part of PATCH /api/settings: saved field by field; null
  // removes a field.
  app.patch<{ Body: { vpn?: Record<string, unknown> } }>('/api/settings', async (req) => {
    const body = req.body ?? {};
    const now = settings.get();
    if (body.vpn) {
      const vpn: Record<string, unknown> = { ...now.vpn, ...body.vpn };
      for (const k of Object.keys(vpn)) if (vpn[k] === null && k !== 'provider') delete vpn[k];
      return settings.update({ ...body, vpn: vpn as Settings['vpn'] });
    }
    return settings.update(body as never);
  });
  // core/src/routes/stack.ts from fd28688 to f2b221e, POST /api/vpn/credentials, as it is there.
  app.post<{ Body: { nordvpnToken?: string; wireguardPrivateKey?: string; wireguardAddresses?: string } }>('/api/vpn/credentials', async (req, reply) => {
    const { vpn } = settings.get();
    const body = req.body ?? {};
    if (vpn.provider === 'nordvpn') {
      if (!body.nordvpnToken) return reply.code(400).send({ error: 'token_required' });
      try {
        const key = await nordlynxPrivateKey(body.nordvpnToken);
        secrets.set({ nordvpnToken: body.nordvpnToken.trim(), wireguardPrivateKey: key, wireguardAddresses: '' });
      } catch {
        return reply.code(400).send({ error: 'nordvpn_token_invalid' });
      }
    } else if (vpn.provider === 'other') {
      if (!body.wireguardPrivateKey) return reply.code(400).send({ error: 'key_required' });
      secrets.set({ wireguardPrivateKey: body.wireguardPrivateKey.trim(), wireguardAddresses: body.wireguardAddresses?.trim() });
    }
    return { ok: true };
  });
  return {
    patch: (vpn: object) => app.inject({ method: 'PATCH', url: '/api/settings', payload: { vpn } }),
    cred: (payload: object) => app.inject({ method: 'POST', url: '/api/vpn/credentials', payload }),
    close: () => app.close(),
  };
}
