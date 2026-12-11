import changelog from '../../changelog.json' with { type: 'json' };

export interface ChangelogEntry {
  version: string;
  date: string;
  he: string[];
  en: string[];
}

/** Every released version, newest first (bundled into the app at build time). */
export const CHANGELOG = changelog as ChangelogEntry[];
