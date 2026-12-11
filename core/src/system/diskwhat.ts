/**
 * The report's section "Library disks — what they are" (the owner, Nov 23: nothing in the report said what his library
 * disks are, so a disk that keeps dropping off could not be told by its kind or its connection), and the one place in
 * Core that asks the Mac about a watched volume for disk health (step 1: "the facts reader").
 *
 * For each disk Core works with, by its role only (Main, disk 2, copy target, copy source, waiting for erase): the model
 * the Mac reports, the connection (USB, Thunderbolt…), whether the Mac can read its health (S.M.A.R.T.), its format and
 * its size; then the Mac's disk sleep setting. Asked by the volume's id (`diskutil info -plist <id>`), never by its
 * folder: nothing here looks at a path under /Volumes, so nothing touches a library disk's files. One question after
 * another, each with its own limit and the whole with one; one flight at a time (a second caller while one is out gets
 * the same answer). Never printed: a volume name, a mount path, a volume or disk id, a serial number. A disk's model
 * is not private.
 *
 * Besides the lines it gives the facts disk health needs (`DiskFacts` of the seam): each volume's own device, its
 * whole disk, its own name (diskutil's "Volume Name", not the folder it is mounted on, which can read "<name> 1"), its
 * file system, an APFS volume's physical store, the bus; and the Mac's disk sleep. Every answer, also the report's, is
 * handed to the counters (`noteFacts`) here. "Could not find out" is null, never "no such disk".
 */
import { execFile } from 'node:child_process';
import { parsePlist } from './disks.ts';
import { diskCounters } from './diskcounters.ts';
import type { DiskFact, DiskFacts, DiskRole } from './diskwatchseam.ts';

type Answer = { stdout: string; stderr: string; code: number };
export interface MacAsk {
  /** The answer, also when it ended with an exit code; throws when the command is not there (`ENOENT`) or was stopped by its limit. */
  run: (cmd: string, args: string[], limitMs: number) => Promise<Answer>;
}

/** The options handed to the child: a whole number of milliseconds (Node refuses a fraction), a kill nothing ignores, no shell. */
export const diskWhatOptions = (limitMs: number) => ({ timeout: Math.max(1, Math.round(limitMs)), killSignal: 'SIGKILL' as const, maxBuffer: 4 << 20, shell: false as const });

/** The real one: the limit also stops the command itself. */
export const macReadOnce: MacAsk = {
  run: (cmd, args, limitMs) =>
    new Promise((resolve, reject) =>
      execFile(cmd, args, diskWhatOptions(limitMs), (err, stdout, stderr) => {
        if (!err) resolve({ stdout, stderr, code: 0 });
        else if (typeof err.code === 'number') resolve({ stdout, stderr, code: err.code });
        else reject(err);
      }),
    ),
};

export const DISK_WHAT_LIMITS = { info: 15_000, other: 10_000 };

type Dict = Record<string, unknown>;
const dict = (v: unknown): Dict | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Dict) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, 80) : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
const dev = (v: unknown): string | null => (typeof v === 'string' && /^disk\d+(s\d+)*$/.test(v.trim()) ? v.trim() : null);
/** Decimal, as disks are sold and as Finder says them. */
const size = (b: number) => (b >= 1e12 ? `${(b / 1e12).toFixed(1)} TB` : `${Math.round(b / 1e9)} GB`);

/** What the Mac said of one volume: its dictionary and its whole disk's, or why there is none. */
type VolumeSaid = { why: '' | 'gone' | 'time' | 'failed' | 'missing'; vol: Dict | null; whole: Dict | null };
export interface DiskWhat {
  at: number;
  /** By volume id in capitals. */
  said: Map<string, VolumeSaid>;
  /** diskutil is not on this machine. */
  missing: boolean;
  sleep: { minutes: number | null; why: string };
  /** Null: could not find out (the tool is missing, or not one question was answered). */
  facts: DiskFacts | null;
}

/** Asks the Mac about each volume (by its id) and the disk sleep. Not one flight by itself: see `askDiskWhat`. */
export async function readDiskWhat(volumeIds: string[], o: { mac?: MacAsk; limits?: { info: number; other: number }; allMs?: number; now?: () => number } = {}): Promise<DiskWhat> {
  const mac = o.mac ?? macReadOnce;
  const limits = o.limits ?? DISK_WHAT_LIMITS;
  const allMs = o.allMs ?? 40_000;
  const at = (o.now ?? Date.now)();
  const t0 = Date.now();
  const missing = new Set<string>();
  /** One question (null: no answer, and why in `why`). */
  const ask = async (cmd: string, args: string[], ownMs: number): Promise<{ r: Answer | null; why: string }> => {
    if (missing.has(cmd)) return { r: null, why: 'missing' };
    const limit = Math.round(Math.min(ownMs, allMs - (Date.now() - t0)));
    if (limit <= 0) return { r: null, why: 'time' };
    let timer: NodeJS.Timeout | undefined;
    try {
      const r = await Promise.race([mac.run(cmd, args, limit), new Promise<null>((res) => (timer = setTimeout(() => res(null), limit)))]).finally(() => clearTimeout(timer));
      return r ? { r, why: '' } : { r: null, why: 'time' };
    } catch (err) {
      const e = err as { code?: unknown; killed?: boolean };
      if (e.code === 'ENOENT') {
        missing.add(cmd);
        return { r: null, why: 'missing' };
      }
      return { r: null, why: e.killed ? 'time' : 'failed' };
    }
  };
  const info = async (id: string): Promise<{ d: Dict | null; why: VolumeSaid['why'] }> => {
    const a = await ask('diskutil', ['info', '-plist', id], limits.info);
    if (!a.r) return { d: null, why: a.why as VolumeSaid['why'] };
    // The Mac does not know this volume now: it is not attached (said so, never read as "no such disk" elsewhere).
    if (a.r.code !== 0) return { d: null, why: /could not find/i.test(a.r.stderr + a.r.stdout) ? 'gone' : 'failed' };
    const d = dict(parsePlist(a.r.stdout));
    return { d, why: d ? '' : 'failed' };
  };

  const said = new Map<string, VolumeSaid>();
  for (const raw of volumeIds) {
    const id = raw.toUpperCase();
    if (said.has(id)) continue;
    if (missing.has('diskutil')) {
      said.set(id, { why: 'missing', vol: null, whole: null });
      continue;
    }
    const vol = await info(id);
    if (!vol.d) {
      said.set(id, { why: vol.why || 'failed', vol: null, whole: null });
      continue;
    }
    // The physical disk under the volume: an APFS volume's container disk is one the Mac makes up, so its store leads there.
    const store = str(dict(Array.isArray(vol.d.APFSPhysicalStores) ? vol.d.APFSPhysicalStores[0] : null)?.APFSPhysicalStore);
    const wholeId = (store ? /^disk\d+/.exec(store)?.[0] : null) ?? dev(vol.d.ParentWholeDisk);
    const whole = wholeId ? (await info(wholeId)).d : null;
    said.set(id, { why: '', vol: vol.d, whole });
  }

  const p = await ask('pmset', ['-g'], limits.other);
  const m = p.r ? /^\s*disksleep\s+(\d+)/m.exec(p.r.stdout)?.[1] : undefined;
  const sleep = { minutes: m !== undefined ? Number(m) : null, why: m !== undefined ? '' : p.why || 'not said' };

  const disks: DiskFact[] = [];
  for (const [volumeId, s] of said) {
    if (!s.vol) continue;
    const device = dev(s.vol.DeviceIdentifier);
    if (!device) continue;
    disks.push({
      volumeId,
      device,
      whole: dev(s.vol.ParentWholeDisk),
      // The volume's own name as the file system keeps it; the mount folder is never read.
      volumeName: typeof s.vol.VolumeName === 'string' && s.vol.VolumeName.trim() ? s.vol.VolumeName : null,
      fsType: str(s.vol.FilesystemType),
      stores: Array.isArray(s.vol.APFSPhysicalStores) ? s.vol.APFSPhysicalStores.map((x) => dev(dict(x)?.APFSPhysicalStore)).filter((x): x is string => !!x) : [],
      bus: str(s.whole?.BusProtocol) ?? str(s.vol.BusProtocol),
    });
  }
  const answered = [...said.values()].some((s) => s.why === '' || s.why === 'gone');
  const couldNot = missing.has('diskutil') || (said.size > 0 && !answered);
  return { at, said, missing: missing.has('diskutil'), sleep, facts: couldNot ? null : { at, disks, diskSleepMinutes: sleep.minutes } };
}

let flight: Promise<DiskWhat> | null = null;

/**
 * One flight: a second caller while one is out gets the same answer. Every answer reaches the counters here (its
 * volumes tie their attach rows, its disk sleep their wake-ups), whoever asked: the report, the counters or the log watch.
 */
export function askDiskWhat(roles: Map<string, DiskRole>, o: Parameters<typeof readDiskWhat>[1] = {}): Promise<DiskWhat> {
  if (flight) return flight;
  const t0 = Date.now();
  const run = readDiskWhat([...roles.keys()], o)
    .then((w) => {
      const c = diskCounters.instance;
      c?.noteFactsRun(w.facts ? 'whole' : w.missing ? 'missing' : 'failed', Date.now() - t0);
      if (w.facts) c?.noteFacts(w.facts);
      return w;
    })
    .finally(() => {
      if (flight === run) flight = null;
    });
  flight = run;
  return run;
}

/** The facts alone, for the counters and the log watch (`diskFactsReader.ask`). */
export const askDiskFacts = (roles: Map<string, DiskRole>, o?: Parameters<typeof readDiskWhat>[1]): Promise<DiskFacts | null> => askDiskWhat(roles, o).then((w) => w.facts);

/**
 * The report's lines: one per disk Core works with, by its role, in the roles' order; then the disk sleep.
 * `unfiled`: the roles of library disks with no volume id on file (they cannot be asked about by id).
 */
export async function diskWhatLines(roles: Map<string, DiskRole>, o: Parameters<typeof readDiskWhat>[1] & { unfiled?: string[] } = {}): Promise<string[]> {
  const w = await askDiskWhat(roles, o);
  const out: string[] = [];
  if (w.missing) out.push("the Mac's disk tool (diskutil) is not on this machine: nothing to say about the disks");
  else
    for (const [id, role] of roles) {
      const s = w.said.get(id);
      if (!s) out.push(`${role.label}: not asked (the disks changed while the Mac was asked)`);
      else if (s.why === 'gone') out.push(`${role.label}: not connected now`);
      else if (!s.vol) out.push(`${role.label}: ${s.why === 'time' ? 'the Mac did not answer within its limit' : 'the Mac did not say'}`);
      else {
        const whole = s.whole;
        const model = str(whole?.MediaName);
        const bus = str(whole?.BusProtocol);
        const smart = str(whole?.SMARTStatus);
        const bytes = num(whole?.TotalSize) ?? num(s.vol.TotalSize) ?? num(s.vol.Size);
        const kind = typeof whole?.SolidState === 'boolean' ? (whole.SolidState ? 'SSD' : 'hard disk') : null;
        out.push(
          [
            `${role.label}: model ${model ? `"${model}"` : 'not said'}`,
            `connection ${bus ?? 'not said'}`,
            `S.M.A.R.T.: ${!smart ? 'not said' : /not supported/i.test(smart) ? 'not supported (the Mac cannot read its health through this connection)' : `supported, the Mac says "${smart}"`}`,
            `format ${str(s.vol.FilesystemName) ?? str(s.vol.FilesystemType) ?? 'not said'}`,
            `size ${bytes ? size(bytes) : 'not said'}`,
            ...(kind ? [kind] : []),
            ...(str(s.vol.MountPoint) ? [] : ['not mounted now']),
          ].join('; '),
        );
      }
    }
  for (const r of o.unfiled ?? []) out.push(`${r}: no volume id on file: not asked`);
  if (!roles.size && !(o.unfiled ?? []).length) out.push('(no library disk is set)');
  out.push(
    `disk sleep (the Mac's setting): ${
      w.sleep.minutes !== null ? (w.sleep.minutes === 0 ? 'never' : `after ${w.sleep.minutes} minute${w.sleep.minutes === 1 ? '' : 's'}`)
      : w.sleep.why === 'missing' ? 'not known (pmset is not on this machine)'
      : w.sleep.why === 'time' ? 'not known (no answer within its limit)'
      : 'not said'
    }`,
  );
  return out;
}
