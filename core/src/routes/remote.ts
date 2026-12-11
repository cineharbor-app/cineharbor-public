import type { FastifyInstance } from 'fastify';
import type { RemoteAccess } from '../remote/remote.ts';

export async function remoteRoutes(app: FastifyInstance, opts: { remote: RemoteAccess }) {
  const { remote } = opts;
  app.get('/api/remote/status', async () => remote.status());
  /** The API token is used once to set things up and is not stored. */
  app.post<{ Body: { apiToken: string; email: string; domain: string } }>('/api/remote/setup', async (req, reply) => {
    const { apiToken, email, domain } = req.body ?? ({} as { apiToken: string; email: string; domain: string });
    if (!apiToken?.trim() || !/^\S+@\S+\.\S+$/.test(email ?? '') || !domain?.includes('.')) return reply.code(400).send({ error: 'token_email_domain_required' });
    return remote.setup(apiToken, email, domain);
  });
  app.post<{ Body: { domain: string } }>('/api/remote/domain', async (req) => remote.setDomain(req.body?.domain ?? ''));
  app.post('/api/remote/disable', async () => remote.disable());
}
