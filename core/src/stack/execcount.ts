/**
 * How many programs Core starts inside the engines' containers (`docker exec`), and the VPN container's own health
 * checks. Each one starts a process in a container, and on the owner's Mac (OrbStack) that is when the engines' host
 * stalls, about once a day (a processor stops answering while the new process is set up). The report shows these
 * counts so a change that cuts them can be seen working. Memory only: a restart starts the count again.
 */

/** One `docker exec` Core ran: when, and what it was (the container and the program). */
type Seen = { at: number; what: string };

const DAY_MS = 24 * 3_600_000;
const HOUR_MS = 3_600_000;
/** Enough for a day of the busiest hour seen before this count (about 200 an hour); older ones are dropped first. */
const MAX_KEPT = 10_000;

const seen: Seen[] = [];
let since = Date.now();

/** The options of `docker exec` that take a value: the word after them is not the container. */
const WITH_VALUE = new Set(['-e', '--env', '-u', '--user', '-w', '--workdir', '--env-file', '--detach-keys']);

/**
 * "qbittorrent test", "gluetun wget": the container (without the project's prefix) and the program, which together
 * name the caller (the open port, the address lookup, a disk seen from inside, a subtitle taken from a video...).
 * Never a path, a cookie or a script: only these two words.
 */
export function execLabel(args: string[]): string {
  let i = 1;
  while (i < args.length && args[i].startsWith('-')) i += WITH_VALUE.has(args[i]) ? 2 : 1;
  const container = (args[i] ?? '?').replace(/^cineharbor-/, '');
  const program = (args[i + 1] ?? '?').split('/').pop() || '?';
  return `${container} ${program}`;
}

/** Called by `docker()` for every command: only an `exec` is counted. */
export function noteExec(args: string[], now = Date.now()): void {
  if (args[0] !== 'exec') return;
  seen.push({ at: now, what: execLabel(args) });
  while (seen.length > MAX_KEPT || (seen.length && now - seen[0].at > DAY_MS)) seen.shift();
}

/** For tests: the count starts again from `at`. */
export function resetExecCount(at = Date.now()): void {
  seen.length = 0;
  since = at;
}

const byWhat = (list: Seen[]) => {
  const n = new Map<string, number>();
  for (const s of list) n.set(s.what, (n.get(s.what) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([w, c]) => `${w} ${c}`).join(' · ');
};

/**
 * How often the VPN container's own health check runs, from the definition Core wrote (`stack/compose.json`): its
 * `healthcheck.interval` when there is one, else the image's own (gluetun: every 5 seconds). Null: no VPN container.
 */
export function healthChecksLine(compose: unknown): string {
  const gluetun = (compose as { services?: Record<string, { healthcheck?: { interval?: string } }> } | null)?.services?.gluetun;
  if (!gluetun) return "The VPN container's own health check: no VPN container";
  const interval = gluetun.healthcheck?.interval;
  const s = interval ? seconds(interval) : 5;
  if (!s) return `The VPN container's own health check: every ${interval} (not read)`;
  return `The VPN container's own health check: every ${s < 60 ? `${s} s` : `${s / 60} min`} (about ${Math.round(3600 / s)} an hour)${interval ? '' : ", the image's own"}`;
}
/** "2m" → 120, "90s" → 90, "1m30s" → 90; anything else → 0. */
function seconds(d: string): number {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(d.trim());
  return m && d.trim() ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
}

/** The report's lines: the last hour by caller, the last day (or since Core started) with its hourly average. */
export function execLines(now = Date.now()): string[] {
  const hour = seen.filter((s) => now - s.at <= HOUR_MS);
  const day = seen.filter((s) => now - s.at <= DAY_MS);
  const span = Math.min(DAY_MS, Math.max(now - since, 1));
  const hours = span / HOUR_MS;
  const spanSaid = now - since < DAY_MS ? `since Core started (${hours < 1 ? `${Math.round(span / 60_000)} min` : `${hours.toFixed(1)} h`} ago)` : 'in the last 24 hours';
  return [
    `Programs started inside the engines (docker exec), by container and program — last hour: ${hour.length}${hour.length ? ` (${byWhat(hour)})` : ''}`,
    `  ${spanSaid}: ${day.length}, about ${hours < 1 ? day.length : Math.round(day.length / hours)} an hour${day.length ? ` (${byWhat(day)})` : ''}`,
  ];
}
