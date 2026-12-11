/**
 * An address as it may be written into an error: without the keys some services want inside it (TMDB's
 * `api_key` and Google's bare `key` in the query, a Telegram bot's token in the path). An error's text
 * reaches Core's log, the page and Telegram, and a key must never be in any of them. A parameter is told by
 * its whole name: `ratingKey` or `keyword` is not one.
 */
export const withoutSecrets = (url: string) =>
  url
    .replace(/([?&](?:api[_-]?key|key|token|x-plex-token|access_token|passkey|torrent_pass|authkey|rsskey|password|passwd|secret|sid)=)[^&#\s]*/gi, '$1…')
    .replace(/\/bot\d+:[A-Za-z0-9_-]+/g, '/bot…');

export class HttpError extends Error {
  constructor(public status: number, public body: string, url: string) {
    super(`HTTP ${status} ${withoutSecrets(url)}: ${body.slice(0, 300)}`);
  }
}

export async function http<T = unknown>(url: string, init: RequestInit & { json?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const { json, timeoutMs = 30_000, ...rest } = init;
  const res = await fetch(url, {
    ...rest,
    headers: { ...(json !== undefined ? { 'content-type': 'application/json' } : {}), ...rest.headers },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new HttpError(res.status, text, url);
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as T;
  }
}

export async function waitFor(
  check: () => Promise<unknown>,
  { timeoutMs = 180_000, intervalMs = 2000, stopOn }: { timeoutMs?: number; intervalMs?: number; stopOn?: (err: unknown) => boolean } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      await check();
      return;
    } catch (err) {
      if (stopOn?.(err)) throw err;
      last = err;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
  throw new Error(`timeout waiting for service: ${last instanceof Error ? last.message : String(last)}`);
}
