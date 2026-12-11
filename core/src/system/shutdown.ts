/**
 * How Core ends when it is asked to stop (SIGTERM from launchd at an update or a restart, SIGINT by hand): its
 * shutdown steps, then `process.exit`, always. The exit is what ends every docker command still running
 * (stack/docker.ts, `process.on('exit')`): a step that never ends must not keep Core from it, or launchd's SIGKILL
 * comes first and those commands go on beside the next Core.
 */
export function endCore(steps: () => Promise<void>, limitMs = 10_000): void {
  const guard = setTimeout(() => process.exit(0), limitMs);
  guard.unref?.();
  void (async () => steps())()
    .catch(() => {})
    .finally(() => process.exit(0));
}
