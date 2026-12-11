import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export const APP_NAME = 'CineHarbor';
export const VERSION = process.env.CINEHARBOR_VERSION ?? '0.1.0-dev';
export const PORT = Number(process.env.CINEHARBOR_PORT ?? 8480);
export const HOST = process.env.CINEHARBOR_HOST ?? '0.0.0.0';

export const DATA_DIR = path.resolve(
  process.env.CINEHARBOR_DATA_DIR ??
    path.join(os.homedir(), 'Library', 'Application Support', APP_NAME, 'data'),
);

/** Directory with the built web UI. Set by the launcher in release builds. */
export const PUBLIC_DIR = path.resolve(
  process.env.CINEHARBOR_PUBLIC_DIR ?? path.join(import.meta.dirname, '..', 'public'),
);

export function ensureDirs(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
