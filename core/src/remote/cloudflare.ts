import { http, HttpError } from '../engines/http.ts';

const API = process.env.CINEHARBOR_CF_API ?? 'https://api.cloudflare.com/client/v4';

type CfResponse<T> = { success: boolean; result: T; errors?: { code: number; message: string }[] };

/** Minimal Cloudflare API client for setting up remote access. */
/** Fields of an Access app the API sets itself: never sent back when the app is written again. */
const ACCESS_APP_READ_ONLY = ['id', 'uid', 'aud', 'created_at', 'updated_at', 'scim_config'];

export class Cloudflare {
  /** `log`: where a step that is tried but may fail without stopping the setup says why. */
  constructor(
    private token: string,
    private log: (m: string) => void = () => {},
  ) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    try {
      const r = await http<CfResponse<T>>(`${API}${path}`, { method, json: body, headers: { Authorization: `Bearer ${this.token}` } });
      if (!r.success) throw new Error(r.errors?.map((e) => e.message).join('; ') || 'cloudflare_error');
      return r.result;
    } catch (err) {
      if (err instanceof HttpError) {
        try {
          const b = JSON.parse(err.body) as CfResponse<unknown>;
          throw new Error(b.errors?.map((e) => `${e.message} (${e.code})`).join('; ') || err.message);
        } catch (inner) {
          if (inner instanceof SyntaxError) throw err;
          throw inner;
        }
      }
      throw err;
    }
  }

  verify() {
    return this.call<{ status: string }>('GET', '/user/tokens/verify');
  }

  zone(name: string) {
    return this.call<{ id: string; name: string; account: { id: string } }[]>('GET', `/zones?name=${encodeURIComponent(name)}`).then((z) => z[0] ?? null);
  }

  findTunnel(account: string, name: string) {
    return this.call<{ id: string; name: string }[]>('GET', `/accounts/${account}/cfd_tunnel?name=${encodeURIComponent(name)}&is_deleted=false`).then((t) => t[0] ?? null);
  }

  createTunnel(account: string, name: string) {
    return this.call<{ id: string }>('POST', `/accounts/${account}/cfd_tunnel`, { name, config_src: 'cloudflare' });
  }

  tunnelToken(account: string, id: string) {
    return this.call<string>('GET', `/accounts/${account}/cfd_tunnel/${id}/token`);
  }

  setIngress(account: string, id: string, hostname: string, service: string) {
    return this.call('PUT', `/accounts/${account}/cfd_tunnel/${id}/configurations`, {
      config: { ingress: [{ hostname, service, originRequest: {} }, { service: 'http_status:404' }] },
    });
  }

  async upsertCname(zone: string, name: string, target: string) {
    const existing = await this.call<{ id: string }[]>('GET', `/zones/${zone}/dns_records?type=CNAME&name=${encodeURIComponent(name)}`);
    const record = { type: 'CNAME', name, content: target, proxied: true, comment: 'CineHarbor remote access' };
    return existing[0] ? this.call('PUT', `/zones/${zone}/dns_records/${existing[0].id}`, record) : this.call('POST', `/zones/${zone}/dns_records`, record);
  }

  /** Cloudflare Access: only the given email may open the hostname (one-time PIN by email). */
  async protect(account: string, hostname: string, email: string) {
    const apps = await this.call<{ id: string; domain: string }[]>('GET', `/accounts/${account}/access/apps`);
    // Access's login cookie is not sent with a request another site's page starts (SameSite=Lax), and no script can
    // read it (HttpOnly): a foreign page cannot send a change through the outside address with the owner's login
    // (system/hostguard.ts refuses one too).
    const cookie = { same_site_cookie_attribute: 'lax', http_only_cookie_attribute: true };
    let app = apps.find((a) => a.domain === hostname);
    if (!app) app = await this.call<{ id: string; domain: string }>('POST', `/accounts/${account}/access/apps`, { name: 'CineHarbor', domain: hostname, type: 'self_hosted', session_duration: '720h', app_launcher_visible: false, ...cookie });
    else await this.cookieOn(account, app.id, cookie);
    const policies = await this.call<{ id: string; name: string }[]>('GET', `/accounts/${account}/access/apps/${app.id}/policies`);
    const policy = { name: 'CineHarbor owner', decision: 'allow', include: [{ email: { email } }], precedence: 1 };
    const existing = policies.find((p) => p.name === policy.name);
    if (existing) await this.call('PUT', `/accounts/${account}/access/apps/${app.id}/policies/${existing.id}`, policy);
    else await this.call('POST', `/accounts/${account}/access/apps/${app.id}/policies`, policy);
  }

  /**
   * The cookie fields on an app an older setup made: the app as it is, written back with only those two changed, so
   * whatever the owner changed on it at Cloudflare (more names, the login ways, the session's length) stays. A failure
   * here is only logged: the tunnel and its login work without it.
   */
  private async cookieOn(account: string, id: string, cookie: Record<string, unknown>) {
    try {
      const now = await this.call<Record<string, unknown>>('GET', `/accounts/${account}/access/apps/${id}`);
      if (Object.entries(cookie).every(([k, v]) => now[k] === v)) return;
      const body: Record<string, unknown> = { ...now, ...cookie };
      for (const k of ACCESS_APP_READ_ONLY) delete body[k];
      // The policies as the API takes them back: by id, in their order.
      if (Array.isArray(body.policies)) body.policies = (body.policies as { id?: string; precedence?: number }[]).filter((p) => p?.id).map((p) => ({ id: p.id, precedence: p.precedence }));
      await this.call('PUT', `/accounts/${account}/access/apps/${id}`, body);
    } catch (err) {
      this.log(`Remote access: the login cookie of the Access app could not be set to stay on its own site (${err instanceof Error ? err.message : String(err)}); the tunnel works without it`);
    }
  }
}
