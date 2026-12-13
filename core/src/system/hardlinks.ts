import fs from 'node:fs';
import path from 'node:path';

/**
 * exFAT and NTFS (via third-party drivers) usually have no hardlinks. Then Sonarr/Radarr must copy
 * a finished download while it seeds — slow for 4K and it uses the space twice.
 *
 * Asynchronous, with a limit (docs 11.30): on 10 Dec 2026 macOS held a write at an external disk's top until a window on
 * the Mac's screen was answered, for hours; a synchronous write there holds Core's own thread, and every page goes
 * silent. Here the write waits in a helper thread, and after `limitMs` the answer is null ("could not tell"): each caller
 * says what that means for it (rule 5).
 */
export async function hardlinksWork(dir: string, limitMs = 20_000): Promise<boolean | null> {
  const a = path.join(dir, `.cineharbor-link-test-${process.pid}`);
  const b = `${a}-2`;
  const look = (async () => {
    try {
      await fs.promises.writeFile(a, '');
      await fs.promises.link(a, b);
      return true;
    } catch {
      return false;
    } finally {
      await fs.promises.rm(a, { force: true }).catch(() => {});
      await fs.promises.rm(b, { force: true }).catch(() => {});
    }
  })();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), limitMs)));
  try {
    return await Promise.race([look, late]);
  } finally {
    clearTimeout(timer);
  }
}
