import { http } from './http.ts';

/** Shared "provider" shape used by Sonarr/Radarr/Prowlarr for download clients, indexers, apps, etc. */
export interface Provider {
  id?: number;
  name: string;
  implementation: string;
  configContract: string;
  fields: { name: string; value?: unknown }[];
  tags?: number[];
  enable?: boolean;
  [key: string]: unknown;
}

/** Minimal client for the *arr family. Sonarr/Radarr use /api/v3, Prowlarr uses /api/v1. */
export class ArrClient {
  constructor(
    public baseUrl: string,
    private apiKey: string,
    private apiVersion: 'v1' | 'v3' = 'v3',
  ) {}

  private url(path: string) {
    return `${this.baseUrl}/api/${this.apiVersion}${path}`;
  }

  get<T>(path: string, timeoutMs?: number) {
    return http<T>(this.url(path), { headers: { 'X-Api-Key': this.apiKey }, timeoutMs });
  }
  post<T>(path: string, json: unknown, timeoutMs?: number) {
    return http<T>(this.url(path), { method: 'POST', json, timeoutMs, headers: { 'X-Api-Key': this.apiKey } });
  }
  put<T>(path: string, json: unknown, timeoutMs?: number) {
    return http<T>(this.url(path), { method: 'PUT', json, timeoutMs, headers: { 'X-Api-Key': this.apiKey } });
  }
  delete(path: string) {
    return http(this.url(path), { method: 'DELETE', headers: { 'X-Api-Key': this.apiKey } });
  }

  status() {
    return this.get<{ version: string; appName: string }>('/system/status');
  }

  /**
   * Creates or updates a provider (download client, indexer, application, …) identified by name,
   * starting from the engine's own schema so we only set the fields we care about.
   * `forceSave` skips the engine's connection test (e.g. an indexer site that is briefly down).
   */
  async upsertProvider(
    resource: string,
    spec: { name: string; implementation: string; fields: Record<string, unknown>; extra?: Record<string, unknown>; match?: (p: Provider) => boolean },
    { forceSave = false, timeoutMs }: { forceSave?: boolean; timeoutMs?: number } = {},
  ): Promise<Provider> {
    const existing = (await this.get<Provider[]>(`/${resource}`)).find(spec.match ?? ((p) => p.name === spec.name));
    let base: Provider;
    if (existing) {
      base = existing;
    } else {
      const schema = await this.get<Provider[]>(`/${resource}/schema`);
      // Indexers are identified by definition name; their implementation varies (Cardigann YAML
      // definitions vs. native ones like Knaben), so match on the definition alone when given.
      const def = spec.extra?.definitionName;
      const found = schema.find((s) => (def !== undefined ? s.definitionName === def : s.implementation === spec.implementation));
      if (!found) throw new Error(`${resource} schema has no ${String(def ?? spec.implementation)}`);
      base = found;
    }
    const body: Provider = {
      ...base,
      ...spec.extra,
      implementation: base.implementation,
      configContract: base.configContract,
      name: spec.name,
      fields: base.fields.map((f) => (f.name in spec.fields ? { ...f, value: spec.fields[f.name] } : f)),
    };
    const q = forceSave ? '?forceSave=true' : '';
    return existing
      ? this.put<Provider>(`/${resource}/${existing.id}${q}`, body, timeoutMs)
      : this.post<Provider>(`/${resource}${q}`, body, timeoutMs);
  }
}
