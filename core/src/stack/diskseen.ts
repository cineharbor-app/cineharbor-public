/**
 * Every start sees each disk from inside the download program (docs 6.25; the plan's A7, design 3.7.1). A disk whose
 * downloads are not off is mounted in qBittorrent at /disks/<slug>. After the container starts (the engines' start, a
 * restart of the download program, its revive), Core writes a file with a new name into the disk's `.cineharbor`
 * folder on the Mac (asked first whether the disk is there: never a folder made in a disk's place) and asks qBittorrent's
 * container whether it sees that very file. A container started before the disk came back, or left with a view of a
 * disk that went away and came back ("stale", the disk-image probe's answer 3), sees an old or empty folder: it would
 * write the disk's downloads into a folder nobody reads, or read "missing files" for every torrent there.
 * Not seen: qBittorrent is made again once (at most once per start) and asked again; still not: nothing is stopped
 * (Main holds every private-site torrent, and they must go on seeding), only that disk's torrents wait at the start gate,
 * the disk is marked, the owner is told once, and the look is made again every `SEEN_RETRY_MS` with nothing made again.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CORE_DISK_DIR, diskMount } from './layout.ts';
import { makeDirOnDiskAsync, volumeMounted, withLimit } from '../system/disks.ts';
import { escapeHtml } from '../notify/telegram.ts';

export const SEEN_KEY = 'placement.seen';
/** A disk not seen is looked at again after this long (nothing made again, nothing stopped). */
export const SEEN_RETRY_MS = 30 * 60_000;
/** The owner's message about a disk not seen: which disks were told (one message each, and one when it is back). */
export const SEEN_ALERT_KEY = 'alerts.diskNotSeen';

export type SeenWord = 'seen' | 'recreated first' | 'not seen' | 'disk away';
export type SeenRecord = {
  at: number;
  /** What the check did: at the engines' start, after a restart of the download program alone, or the 30-minute look. */
  by: 'start' | 'restart' | 'again';
  disks: Record<string, SeenWord>;
  /** Why a disk is not seen, when Core knows (a write on the disk that failed: full, read-only). */
  why?: Record<string, string>;
};

export const markerName = (nonce: string) => `mount-${nonce}`;
/** The exact command (the test reads it): does the container see the file Core has just written? */
export const seenArgv = (slug: string, nonce: string) => ['exec', 'cineharbor-qbittorrent', 'test', '-e', `${diskMount(slug)}/${CORE_DISK_DIR}/${markerName(nonce)}`];

export interface SeenDeps {
  docker: (args: string[]) => Promise<unknown>;
  /** qBittorrent made again (once), and waited for. */
  recreate: () => Promise<void>;
  /** The 30-minute look: nothing made again. */
  noRecreate?: boolean;
  log: (m: string) => void;
  nonce?: () => string;
  mounted?: (p: string) => boolean;
  now?: () => number;
  /** The marker's folder and file written on the disk (asynchronously; a test may give one that never ends). */
  write?: (dir: string, file: string) => Promise<void>;
  /** How long a write on the disk may take (a sleeping disk spins up in up to about 15 s). */
  limitMs?: number;
}

/** A disk's write: its folder (the disk asked for first), then the file; never a synchronous call on a library disk. */
const writeMarker = async (dir: string, file: string) => {
  await makeDirOnDiskAsync(dir);
  await fs.promises.writeFile(file, String(Date.now()));
};
export const WRITE_LIMIT_MS = 30_000;

type Look = { word: 'seen' | 'not seen' | 'disk away'; why?: string };

/**
 * One look at one disk: the file written on the Mac, asked of the container, removed. "Disk away" only when the Mac says
 * the disk is not mounted; a write that fails on a mounted disk (full, read-only, no right) is "not seen" with its reason.
 */
async function lookOnce(d: { slug: string; root: string }, o: SeenDeps): Promise<Look> {
  const nonce = (o.nonce ?? (() => Math.random().toString(36).slice(2, 10)))();
  const dir = path.join(d.root, CORE_DISK_DIR);
  const file = path.join(dir, markerName(nonce));
  if (!(o.mounted ?? volumeMounted)(d.root)) return { word: 'disk away' };
  try {
    // The disk is asked for right before (makeDirOnDiskAsync), and the file is written only into a folder of the disk itself.
    await withLimit((o.write ?? writeMarker)(dir, file), o.limitMs ?? WRITE_LIMIT_MS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // Gone in between (makeDirOnDiskAsync asks again): away after all.
    if (code === undefined && err instanceof Error && err.message === 'disk_missing') return { word: 'disk away' };
    if (code === undefined && err instanceof Error && /did not answer within/.test(err.message)) return { word: 'not seen', why: err.message };
    return { word: 'not seen', why: `could not write on the disk: ${code ?? (err instanceof Error ? err.message : String(err))}` };
  }
  try {
    // An answer that does not come (docker silent, the container not running) is not "seen" (rule 6).
    return (await o.docker(seenArgv(d.slug, nonce)).then(() => true, () => false)) ? { word: 'seen' } : { word: 'not seen' };
  } finally {
    // With the same limit: a marker left over harms nothing; the next look writes another name.
    await withLimit(fs.promises.rm(file, { force: true }), o.limitMs ?? WRITE_LIMIT_MS).catch(() => {});
  }
}

/**
 * Each disk qBittorrent mounts, looked at from inside; the ones not seen get one making-again of qBittorrent and one
 * more look. Answers the words per disk; `ok` is false when any is still not seen (the caller holds the engines).
 */
export async function seeDisksInside(disks: { slug: string; root: string }[], by: SeenRecord['by'], o: SeenDeps): Promise<{ ok: boolean; record: SeenRecord }> {
  const now = () => (o.now ?? Date.now)();
  const words: Record<string, SeenWord> = {};
  const why: Record<string, string> = {};
  const note = (slug: string, l: Look, again = false) => {
    words[slug] = again && l.word === 'seen' ? 'recreated first' : l.word;
    if (l.why) why[slug] = l.why;
    else delete why[slug];
  };
  for (const d of disks) note(d.slug, await lookOnce(d, o));
  // Made again only for a disk the container did not see: one the Mac could not even write on is not the container's.
  const notSeen = disks.filter((d) => words[d.slug] === 'not seen' && !why[d.slug]);
  if (notSeen.length && !o.noRecreate) {
    o.log(`Disks from inside the download program: ${notSeen.map((d) => d.slug).join(', ')} not seen — making the download program again once`);
    await o.recreate().catch((err) => o.log(`Making the download program again failed (${err instanceof Error ? err.message : String(err)})`));
    for (const d of notSeen) note(d.slug, await lookOnce(d, o), true);
  }
  const ok = Object.values(words).every((w) => w === 'seen' || w === 'recreated first');
  if (disks.length) o.log(`Disks from inside the download program: ${disks.map((d) => `${d.slug} ${words[d.slug]}`).join(', ')}`);
  return { ok, record: { at: now(), by, disks: words, ...(Object.keys(why).length ? { why } : {}) } };
}

/** Whether the gate may start a torrent of this disk: seen from inside since qBittorrent last started (Main always). */
export function seenSinceStart(rec: SeenRecord | null, disk: string): boolean {
  if (disk === 'main') return true;
  const w = rec?.disks[disk];
  return w === 'seen' || w === 'recreated first';
}

/** The words of the last look, for State now and the report ("seen from inside qBittorrent", "recreated first"). */
export function seenWords(rec: SeenRecord | null, label: (slug: string) => string): string {
  if (!rec || !Object.keys(rec.disks).length) return 'no disk but Main mounted in the download program';
  const say = (w: SeenWord) => (w === 'seen' ? 'seen from inside qBittorrent' : w === 'recreated first' ? 'seen from inside qBittorrent, recreated first' : w);
  return `${Object.entries(rec.disks).map(([s, w]) => `${label(s)} ${say(w)}${rec.why?.[s] ? ` (${rec.why[s]})` : ''}`).join('; ')} (at the ${rec.by === 'start' ? "engines' start" : "download program's restart"}, ${new Date(rec.at).toISOString()})`;
}

/** What State now marks: a disk not seen from inside. */
export function seenBroken(rec: SeenRecord | null, label: (slug: string) => string): string[] {
  return Object.entries(rec?.disks ?? {})
    .filter(([, w]) => w === 'not seen')
    .map(([s]) => `${label(s)} is not seen from inside the download program${rec?.why?.[s] ? ` (${rec.why[s]})` : ''}`);
}

const iso = (n: string) => `\u2068${escapeHtml(n)}\u2069`;
/** The owner's two messages, Hebrew and English: plain words, the disk by its name, no engine names. */
export function seenAlertText(kind: 'not seen' | 'back', name: string, lang: 'he' | 'en'): string {
  const n = `"${iso(name)}"`;
  if (lang === 'en')
    return kind === 'back'
      ? `✅ Downloads to the disk ${n} work again.`
      : `⚠️ The download program cannot reach the disk ${n} right now, although the Mac shows it. Downloads to that disk wait; everything else goes on, and nothing was deleted. CineHarbor tries again every 30 minutes. If it lasts, restart the Mac.`;
  return kind === 'back'
    ? `✅ ההורדות לדיסק ${n} עובדות שוב.`
    : `⚠️ תוכנת ההורדות לא מגיעה כרגע לדיסק ${n}, למרות שה-Mac מציג אותו. ההורדות לדיסק הזה ממתינות; כל השאר ממשיך, ושום דבר לא נמחק. CineHarbor מנסה שוב כל 30 דקות. אם זה נמשך, הפעל מחדש את ה-Mac.`;
}

/**
 * One run of the owner's message (every minute, as the disk-away alert): a disk not seen is told once, and once more when
 * it is seen again. The record is saved before the send, in the same synchronous step (rule 1). With "Problems" off
 * nothing is sent, but what would have been told is remembered.
 */
export function runSeenAlert(
  d: { state: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void }; settings: { get: () => { setupComplete?: boolean; language?: string; libraryDisks?: { slug: string; name: string }[] } } },
  send: (text: string) => void,
  problems: () => boolean,
  _now = Date.now(),
): void {
  const st = d.settings.get();
  if (!st.setupComplete) return;
  const rec = d.state.get<SeenRecord>(SEEN_KEY);
  const told = d.state.get<string[]>(SEEN_ALERT_KEY) ?? [];
  const notSeen = Object.entries(rec?.disks ?? {}).filter(([, w]) => w === 'not seen').map(([s]) => s);
  const fresh = notSeen.filter((s) => !told.includes(s));
  const back = told.filter((s) => rec?.disks[s] === 'seen' || rec?.disks[s] === 'recreated first');
  const next = [...told.filter((s) => notSeen.includes(s)), ...fresh];
  if (JSON.stringify(next) === JSON.stringify(told)) return;
  d.state.set(SEEN_ALERT_KEY, next);
  if (!problems()) return;
  const lang = st.language === 'en' ? 'en' : 'he';
  const name = (s: string) => st.libraryDisks?.find((x) => x.slug === s)?.name ?? s;
  for (const s of fresh) send(seenAlertText('not seen', name(s), lang));
  for (const s of back) send(seenAlertText('back', name(s), lang));
}
