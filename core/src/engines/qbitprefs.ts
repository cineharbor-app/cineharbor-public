/**
 * qBittorrent's settings that keep data where it is (docs 6.25; design 3.2, qBittorrent 5.3.0). A torrent moves its data
 * on a category change, or on its category's path change, only while it is in automatic management. So, at every start
 * of the engines while the disk placement stage is on, in this order, each read back (a read that fails is "not known",
 * never "right"):
 *   1. the three triggers off (`torrent_changed_tmm_enabled`, `category_changed_tmm_enabled`,
 *      `save_path_changed_tmm_enabled`; the web names are crossed in qBittorrent's source, so all three). First, because
 *      a category's path change turns its torrents manual first only when the save-path trigger is off. A read-back that
 *      fails or differs stops here: nothing else is changed;
 *   2. Main's categories `tv` and `movies` get the explicit path `/data/.downloads` (where their downloads land today)
 *      only when they have none (or do not exist); a path someone set stays, and is said;
 *   3. `auto_tmm_enabled` false (the engines' adds are manual) and `use_category_paths_in_manual_mode` true (a manual add
 *      with no path goes to its category's path), read back.
 * No torrent moves, nothing restarts, and Core never calls `setLocation`.
 */
import { LIBRARY } from '../stack/layout.ts';

export const TRIGGERS = { torrent_changed_tmm_enabled: false, category_changed_tmm_enabled: false, save_path_changed_tmm_enabled: false } as const;
export const MANUAL = { auto_tmm_enabled: false, use_category_paths_in_manual_mode: true } as const;
export const MAIN_PATH = `/data/${LIBRARY.downloads}`;

export type PrefsOutcome = {
  at: number;
  /** Step 1: set and read back, read back otherwise (`differs`, with the keys), or not read (`not known`). */
  triggers: 'set' | 'differs' | 'not known';
  /** Step 2, per Main category: given its path now, it had it, someone else's path kept, or not known. */
  categories?: Record<string, 'given' | 'had it' | 'kept another' | 'not known'>;
  /** Step 3. */
  manual?: 'set' | 'differs' | 'not known';
  /** The keys whose read-back differs. */
  wrong?: string[];
};

type Q = {
  setPreferences: (p: Record<string, unknown>) => Promise<unknown>;
  preferences: () => Promise<Record<string, unknown>>;
  categories: () => Promise<Record<string, { savePath?: string }>>;
  createCategory: (c: string, p: string) => Promise<void>;
  editCategory: (c: string, p: string) => Promise<unknown>;
};

const differs = (want: Record<string, unknown>, got: Record<string, unknown>) => Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k]) => k);

/** The three steps, in order. Never throws: what happened is in the outcome (and said in the log). */
export async function keepDataInPlace(q: Q, log: (m: string) => void, now = Date.now()): Promise<PrefsOutcome> {
  const read = () => q.preferences().then((p) => (p && typeof p === 'object' ? p : null)).catch(() => null);
  // 1. The triggers.
  await q.setPreferences({ ...TRIGGERS }).catch(() => null);
  const p1 = await read();
  if (!p1) {
    log('qBittorrent preferences: the triggers could not be read back — nothing else changed');
    return { at: now, triggers: 'not known' };
  }
  const w1 = differs(TRIGGERS, p1);
  if (w1.length) {
    log(`qBittorrent preferences: the triggers read back otherwise (${w1.join(', ')}) — nothing else changed`);
    return { at: now, triggers: 'differs', wrong: w1 };
  }
  // 2. Main's categories, only when they have no path.
  const categories: NonNullable<PrefsOutcome['categories']> = {};
  const all = await q.categories().catch(() => null);
  for (const name of ['tv', 'movies']) {
    if (!all) {
      categories[name] = 'not known';
      continue;
    }
    const has = all[name]?.savePath;
    if (!all[name]) {
      await q.createCategory(name, MAIN_PATH);
      categories[name] = 'given';
    } else if (!has) {
      categories[name] = await q.editCategory(name, MAIN_PATH).then(() => 'given' as const, () => 'not known' as const);
    } else if (has.replace(/\/+$/, '') === MAIN_PATH) categories[name] = 'had it';
    else {
      categories[name] = 'kept another';
      log(`qBittorrent preferences: the category "${name}" has the path ${has}, set by someone else — kept`);
    }
  }
  // 3. Manual adds that go to their category's path.
  await q.setPreferences({ ...MANUAL }).catch(() => null);
  const p3 = await read();
  const w3 = p3 ? differs(MANUAL, p3) : [];
  const out: PrefsOutcome = { at: now, triggers: 'set', categories, manual: !p3 ? 'not known' : w3.length ? 'differs' : 'set', ...(w3.length ? { wrong: w3 } : {}) };
  log(`qBittorrent preferences: ${prefsWords(out)}`);
  return out;
}

/** The outcome in words (the log and the report's "qBittorrent preferences: …"). */
export function prefsWords(o: PrefsOutcome | null): string {
  if (!o) return 'not set yet';
  if (o.triggers !== 'set') return `the three triggers ${o.triggers}${o.wrong ? ` (${o.wrong.join(', ')})` : ''}; nothing else changed`;
  const cats = Object.entries(o.categories ?? {}).map(([k, v]) => `${k} ${v}`).join(', ');
  return `the three triggers off; Main's categories: ${cats}; automatic management off and category paths for manual adds: ${o.manual}${o.wrong ? ` (${o.wrong.join(', ')})` : ''}`;
}

/** What State now marks: the preferences not as set (a read that failed included). */
export function prefsBroken(o: PrefsOutcome | null): string[] {
  if (!o) return [];
  const bad = o.triggers !== 'set' || o.manual !== 'set' || Object.values(o.categories ?? {}).includes('not known');
  return bad ? [`qBittorrent's preferences that keep data in place are not as set: ${prefsWords(o)}`] : [];
}
