import fs from 'node:fs';
import path from 'node:path';

/**
 * exFAT and NTFS (via third-party drivers) usually have no hardlinks. Then Sonarr/Radarr must copy
 * a finished download while it seeds — slow for 4K and it uses the space twice.
 */
export function supportsHardlinks(dir: string): boolean {
  const a = path.join(dir, `.cineharbor-link-test-${process.pid}`);
  const b = `${a}-2`;
  try {
    fs.writeFileSync(a, '');
    fs.linkSync(a, b);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(a, { force: true });
    fs.rmSync(b, { force: true });
  }
}
