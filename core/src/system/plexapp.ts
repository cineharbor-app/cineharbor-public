/** Starting and stopping the Plex Media Server app on the Mac (for disk switches and disconnects). */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const PLEX_APP = 'Plex Media Server';
/** Matched on the full command line: macOS keeps only 16 characters of the process name. */
export const PLEX_PROC = 'Plex Media Server.app/Contents/MacOS/Plex Media Server';

export const plexRunning = () => run('pgrep', ['-f', PLEX_PROC]).then(() => true, () => false);

/** Quits Plex (a plain TERM: clean shutdown, no Automation permission needed). True if it was running. */
export async function quitPlex(): Promise<boolean> {
  if (!(await plexRunning())) return false;
  await run('pkill', ['-TERM', '-f', PLEX_PROC]).catch(() => {});
  for (let i = 0; i < 30 && (await plexRunning()); i++) await new Promise((r) => setTimeout(r, 2000));
  return true;
}

export async function startPlex(): Promise<void> {
  await run('open', ['-a', PLEX_APP]).catch(() => {});
}
