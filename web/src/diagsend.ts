/** Sending the system log: started on the Mac, which keeps going on its own; the page only asks how it went. */
export type SendStatus = { state: 'idle' | 'sending' | 'sent' | 'failed'; folder?: string; error?: string; startedAt?: number };

const get = (init?: RequestInit) =>
  fetch('/api/diagnostics/send', { ...init, signal: AbortSignal.timeout(15_000) })
    .then((r) => r.json() as Promise<SendStatus>)
    .catch(() => null);

export const sendStatus = () => get();

/** Starts a send (or joins the one running) and waits for its end, reporting each state. */
export async function sendAndWait(on: (s: SendStatus) => void, { start = true } = {}): Promise<SendStatus> {
  let s = start ? await get({ method: 'POST' }) : await get();
  // Up to 7 minutes (the Mac gives up after 6); a phone that slept just asks again.
  const until = Date.now() + 7 * 60_000;
  while (Date.now() < until) {
    // "Idle" after a send was asked for: CineHarbor restarted (it keeps the send only in memory) or never
    // got the request. The send is over without a result, and Send must be usable again.
    if (s?.state === 'idle') s = { state: 'failed', error: 'interrupted' };
    if (s && s.state !== 'sending') {
      on(s);
      return s;
    }
    on(s ?? { state: 'sending' });
    await new Promise((r) => setTimeout(r, 3000));
    s = await get();
  }
  const timedOut: SendStatus = { state: 'failed', error: 'timeout' };
  on(timedOut);
  return timedOut;
}
