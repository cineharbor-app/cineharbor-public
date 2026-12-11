/**
 * Waits for work a request started, but only for a while. Away from home a request is cut after 100 seconds,
 * and some taps wait their turn behind a background round (a slow qBittorrent): cut, they looked like a
 * failure although the work went on. After `ms` the request answers "on its way" and the screen follows the
 * saved state; the work goes on in the background, and what it throws later is not left unhandled.
 * Throws what the work throws when it fails in time.
 * `long`: resolves when the work itself knows it will take long (a TV being turned on): "on its way" is then
 * answered at once, instead of keeping the request open for the rest of `ms` to say the same.
 */
export async function answerSoon<T>(work: Promise<T>, ms = 20_000, long?: Promise<unknown>): Promise<{ done: true; value: T } | { done: false }> {
  work.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ done: false }>((resolve) => {
    timer = setTimeout(() => resolve({ done: false }), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work.then((value) => ({ done: true as const, value })), late, ...(long ? [long.then(() => ({ done: false as const }))] : [])]);
  } finally {
    clearTimeout(timer);
  }
}
