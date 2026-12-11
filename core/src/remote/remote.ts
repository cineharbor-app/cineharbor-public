import type { SecretsStore } from '../secrets.ts';
import type { StateStore } from '../discovery/candidates.ts';
import type { StackManager } from '../stack/manager.ts';
import { Cloudflare } from './cloudflare.ts';
import { PORT } from '../config.ts';

/** Hostname for a domain the user owns on Cloudflare: home.<domain>. */
export const remoteHost = (domain: string) => `home.${domain}`;
/** The user's domain: the one stored at setup, or CINEHARBOR_DOMAIN. Also read by the address check (system/hostguard.ts). */
export const storedDomain = (get: <T>(key: string) => T | null): string | null => get<string>('remote.domain') ?? process.env.CINEHARBOR_DOMAIN ?? null;
const cleanDomain = (d: string) => d.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^home\./, '').replace(/\/.*$/, '');
const TUNNEL_NAME = 'cineharbor-home';

export interface RemoteStatus {
  configured: boolean;
  /** The user's domain (on Cloudflare), or null until they enter it. */
  domain: string | null;
  hostname: string | null;
  email: string | null;
  error: string | null;
}

/**
 * Remote access with one Cloudflare API token: creates a tunnel (run by a cloudflared container),
 * points home.<domain> at it, and protects it with Cloudflare Access so only the owner's email can
 * log in (one-time code by email). Nothing is opened on the home router.
 */
export class RemoteAccess {
  private error: string | null = null;

  constructor(
    private secrets: SecretsStore,
    private state: StateStore,
    private stack: StackManager,
    private log: (m: string) => void = () => {},
  ) {}

  private domain(): string | null {
    return storedDomain((k) => this.state.get(k));
  }

  status(): RemoteStatus {
    const domain = this.domain();
    return { configured: !!this.secrets.get().tunnelToken, domain, hostname: domain ? remoteHost(domain) : null, email: this.state.get('remote.email'), error: this.error };
  }

  /** Remembers the domain (also for installs set up before it was asked for, to show the address). */
  setDomain(domain: string): RemoteStatus {
    const d = cleanDomain(domain);
    if (d) this.state.set('remote.domain', d);
    return this.status();
  }

  async setup(apiToken: string, email: string, domainInput: string): Promise<RemoteStatus> {
    this.error = null;
    const domain = cleanDomain(domainInput);
    const REMOTE_HOST = remoteHost(domain);
    try {
      if (!domain.includes('.')) throw new Error('domain_required');
      const cf = new Cloudflare(apiToken.trim(), this.log);
      await cf.verify();
      const zone = await cf.zone(domain);
      if (!zone) throw new Error(`zone_not_found: ${domain} is not in this Cloudflare account (or the token cannot see it)`);
      const account = zone.account.id;
      const tunnel = (await cf.findTunnel(account, TUNNEL_NAME)) ?? (await cf.createTunnel(account, TUNNEL_NAME));
      // cloudflared runs in Docker; CineHarbor's UI runs on the Mac.
      await cf.setIngress(account, tunnel.id, REMOTE_HOST, `http://host.docker.internal:${PORT}`);
      await cf.upsertCname(zone.id, REMOTE_HOST, `${tunnel.id}.cfargotunnel.com`);
      await cf.protect(account, REMOTE_HOST, email.trim());
      const token = await cf.tunnelToken(account, tunnel.id);
      this.secrets.set({ tunnelToken: token });
      this.state.set('remote.email', email.trim());
      this.state.set('remote.domain', domain);
      this.stack.apply(); // adds the cloudflared container
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    }
    return this.status();
  }

  disable(): RemoteStatus {
    this.secrets.set({ tunnelToken: undefined });
    this.stack.apply(); // removes the cloudflared container
    return this.status();
  }
}
