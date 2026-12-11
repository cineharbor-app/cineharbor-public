import crypto from 'node:crypto';
import { sites } from '../sites/index.ts';
import { readSites, sitesSection } from '../engines/subsites.ts';
import { siteCountSection } from '../engines/sitecount.ts';
import { lineSection } from '../engines/subline.ts';
import { wizdomLine, WIZDOM_KEY, type WizdomRecord } from '../engines/wizdomname.ts';
import fs from 'node:fs';
import { storedOtherMounts, storedPathCounts } from './renamepaths.ts';
import { MARKS_FIRST_KEY, MARKS_MODE_KEY, MARKS_SCANS_KEY, readMarks, type MarksCounts } from '../engines/submarks.ts';
import { countMarks, countServedMarks } from '../engines/rtl.ts';
import type { SubtitleAnswer } from '../plex/plex.ts';
import { hostInLibrary, libraryPlace } from '../engines/subplace.ts';
import { diskOfContainerPath, folderThereOnMac, toHostPath } from '../notify/imports.ts';
import os from 'node:os';
import path from 'node:path';
import type { SettingsStore } from '../settings.ts';
import type { SecretsStore } from '../secrets.ts';
import type { StackManager } from '../stack/manager.ts';
import type { Updater } from '../updater/updater.ts';
import type { Organizer } from '../organize/organizer.ts';
import { docker, dockerEnv, findDocker } from '../stack/docker.ts';
import { VERSION } from '../config.ts';
import { freeBytes, diskGrowth, diskSamples } from './space.ts';
import { countsLine, type PassCounts } from '../plex/sound.ts';
import { parsePlist } from './disks.ts';

/**
 * Every stored secret, and the secrets inside one that is JSON: the VPN endpoint holds the server's key, and the
 * pairings of the Apple TVs hold each box's keys one level deeper (`{box: {seed, …}}`). Every text of 20 letters or
 * more anywhere inside counts (to a depth of 6, and 2000 pieces at most); shorter words are not secrets.
 */
export function secretPieces(values: string[]): string[] {
  const out = [...values];
  const walk = (x: unknown, depth: number): void => {
    if (out.length >= 2000 || depth > 6) return;
    if (typeof x === 'string') {
      if (x.length >= 20) out.push(x);
    } else if (x && typeof x === 'object') for (const y of Object.values(x)) walk(y, depth + 1);
  };
  for (const v of values) {
    if (!v.startsWith('{') && !v.startsWith('[')) continue;
    try {
      walk(JSON.parse(v), 0);
    } catch {
      /* not JSON */
    }
  }
  return out;
}

/**
 * One text file describing the whole system — for the user to send for analysis.
 * Everything goes through `redact` at the end: no secret, token, password, e-mail or home IP leaves the Mac.
 */

export const LOG_DIR = process.env.CINEHARBOR_LOG_DIR ?? path.join(os.homedir(), 'Library', 'Logs', 'CineHarbor');
const CONTAINERS = ['gluetun', 'qbittorrent', 'prowlarr', 'flaresolverr', 'sonarr', 'radarr', 'bazarr', 'cloudflared'];

const isPrivateIp = (ip: string) => /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.)/.test(ip);

export function redact(text: string, secretValues: string[]): string {
  let s = text;
  for (const v of secretValues.filter((x) => x && x.length >= 6).sort((a, b) => b.length - a.length)) s = s.split(v).join('[secret]');
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]');
  s = s.replace(
    /((?:api[_-]?key|apikey|token|password|passwd|secret|private[_-]?key|preshared[_-]?key|authorization|x-api-key|x-plex-token|cookie|sid|passkey|authkey|torrent_pass|rsskey)["']?\s*[:=]\s*["']?(?:bearer\s+)?)([^"'\s,&}\]]{4,})/gi,
    '$1[secret]',
  );
  // The VPN engine's settings tree shows a few characters of each WireGuard key ("Pre-shared key: abc...xy="):
  // the whole value goes.
  s = s.replace(/((?:pre-shared|private) key:\s*)\S+/gi, '$1[secret]');
  // qBittorrent prints a password for the session into its own log when none is set yet.
  s = s.replace(/(temporary password is provided for this session:\s*)\S+/gi, '$1[secret]');
  s = s.replace(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g, (ip, a, b) => (isPrivateIp(ip) ? ip : `${a}.${b}.x.x`));
  return s;
}

/** A private site's figures for the report (its own stats record): never the account's user name. */
export function statsForReport<T extends object>(stats: T | null | undefined): Omit<T, 'username'> | null {
  if (!stats || typeof stats !== 'object') return null;
  const { username: _name, ...rest } = stats as T & { username?: unknown };
  return rest;
}

/**
 * A private site's account name and id (the site's own record of them, `Site.accountUser`), masked wherever a section printed them (an engine's log that
 * dumped the site's page, an address with the user's id). A name under 3 letters or an id under 4 digits cannot be told
 * from any other word or number, and is left.
 */
export function maskSiteUser(text: string, user: { name?: string | null; id?: string | number | null } | null | undefined): string {
  let s = text;
  const name = user?.name?.trim();
  if (name && name.length >= 3) s = s.replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[user]');
  const id = user?.id != null ? String(user.id).trim() : '';
  if (/^\d{4,}$/.test(id)) s = s.replace(new RegExp(`(?<!\\d)${id}(?!\\d)`, 'g'), '[user id]');
  return s;
}

const PAGE_START = /<!DOCTYPE\s+html|<html[\s>]/i;
const PAGE_END = /<\/html\s*>/i;
/** An engine's own log line (after docker's time): its level in brackets, or a level word at its start. */
const OWN_LINE = /^(?:\S+\s+)?(?:\[(?:Info|Warn|Error|Debug|Trace|Fatal)\]|(?:INFO|WARN|WARNING|ERROR|DEBUG)\b)/i;
const TAGS = /<\/?(?:div|span|a|li|ul|ol|td|tr|th|table|tbody|body|head|script|style|meta|link|form|input|select|option|p|br|img|h[1-6]|title|strong|b|i|em|nav|header|footer)\b[^>]*>/i;

/**
 * An engine's log without the web pages it dumped into it (the indexer engine writes a site's whole answer when a
 * request fails: the account's name, id and figures were in the report). A page from its `<html` to its `</html>`, or
 * to the engine's next own line, becomes one line saying how many lines were left out; a single line holding a piece
 * of a page keeps what comes before the piece.
 */
export function withoutPages(lines: string[]): string[] {
  const out: string[] = [];
  let inPage = 0;
  const close = () => {
    if (inPage) out.push(`(a web page of ${inPage} lines, left out)`);
    inPage = 0;
  };
  for (const line of lines) {
    if (inPage) {
      if (OWN_LINE.test(line) && !PAGE_START.test(line)) close();
      else {
        inPage++;
        if (PAGE_END.test(line)) close();
        continue;
      }
    }
    if (PAGE_START.test(line) && !OWN_LINE.test(line)) {
      inPage = 1;
      if (PAGE_END.test(line)) close();
      continue;
    }
    const tag = TAGS.exec(line) ?? PAGE_START.exec(line);
    out.push(tag ? `${line.slice(0, tag.index).trimEnd()} … (a piece of a web page, left out)` : line);
  }
  close();
  return out;
}

/** Successful web-page requests: thousands of lines that hide the messages that matter. */
const NOISE = /"msg":"incoming request"|"statusCode":[23]\d\d\},"responseTime":[\d.]+,"msg":"request completed"/;

function tailFile(file: string, lines: number): string {
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    const len = Math.min(st.size, 16 * 1024 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    return buf.toString('utf8').split('\n').filter((l) => !NOISE.test(l)).slice(-lines).join('\n');
  } catch (err) {
    return `(not readable: ${err})`;
  }
}

/** From `top` run for two rounds: the first rows of the last round (top lists the busiest first). */
export function busiestInTop(lines: string[], rows = 5): string[] {
  const head = lines.map((l, i) => (/^\s*PID\s/.test(l) ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
  return lines.slice(head + 1).filter((l) => /^\s*\d+/.test(l)).slice(0, rows);
}

/**
 * One engine's busiest programs (`top`, two rounds) and, with `reads`, what its biggest programs read so far, asked in
 * ONE program inside its container: they were two (and three when extended rights were refused), and every program
 * started inside a container is a chance for the engines' host to stall (stack/execcount.ts). With extended rights
 * first (without them only the container's own start-up programs can be read, not the engine itself).
 */
export async function engineLook(c: string, run: (args: string[]) => Promise<string>, { reads = true }: { reads?: boolean } = {}): Promise<{ top: string[]; reads: string[] }> {
  const readsScript = 'for p in /proc/[0-9]*; do r=$(awk \'/^rchar/{print $2}\' $p/io 2>/dev/null); [ -n "$r" ] && echo "$r $(cat $p/comm 2>/dev/null)"; done | sort -n | tail -3';
  const script = `top -b -n 2 -d 1${reads ? `; echo @@reads@@; ${readsScript}` : ''}`;
  const out = await run(['exec', '--privileged', `cineharbor-${c}`, 'sh', '-c', script]).catch(() => run(['exec', `cineharbor-${c}`, 'sh', '-c', script]).catch(() => ''));
  const [topPart, readPart = ''] = reads ? out.split('@@reads@@') : [out];
  const rows = readPart.trim().split('\n').filter(Boolean).map((l) => {
    const [n, ...name] = l.trim().split(/\s+/);
    return `${name.join(' ')} ${(Number(n) / 1024 ** 3).toFixed(1)} GB`;
  });
  return { top: busiestInTop(topPart.split('\n')), reads: rows.reverse() };
}

/**
 * From `ps -Ao pmem,rss,comm`: the programs that hold the most memory, biggest first, as "%mem, resident MB, name".
 * The name is the program's file name alone, 60 letters at most: no folder (one can name a user's home folder), and
 * nothing a program wrote over its own title (what follows the first ": " or " -" is dropped: it can hold a user, a
 * database, an address or arguments). (Nov 16: the Mac had 0.3 GB free and a nearly full swap, and the report
 * could not say who held the memory.)
 */
export function memoryHolders(ps: string, rows = 10): string[] {
  return ps
    .split('\n')
    .map((l) => l.match(/^\s*(\d+(?:\.\d+)?)\s+(\d+)\s+(\S.*)$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => ({ mem: m[1], kb: Number(m[2]), name: m[3].trim().split(/: | -/)[0].replace(/^.*\//, '').trim().slice(0, 60) || '?' }))
    .sort((a, b) => b.kb - a.kb)
    .slice(0, rows)
    .map((x) => `${x.mem.padStart(4)}  ${String(Math.round(x.kb / 1024)).padStart(4)} MB  ${x.name}`);
}
/** The memory list as the report prints it: its heading, what it does not count, and the rows or "(not readable)". */
export function memoryHoldersLines(ps: string): string[] {
  const rows = memoryHolders(ps);
  return [
    'Mac — the processes that hold the most memory (%mem, resident MB, command):',
    // `ps` has no column for it: on a Mac short of memory the true holder can be far down this list.
    '(resident memory only: what was pushed to the swap or compressed is not counted here)',
    ...(rows.length ? rows : ['(not readable)']),
  ];
}

const json = (v: unknown) => JSON.stringify(v, null, 2);
const mb = (n: number) => `${(n / 1024 ** 2).toFixed(1)} MB`;
const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;

/**
 * The Mac's USB tree (system_profiler) cut to what tells a connection apart: each device's name line, its
 * speed, ids, maker, the host controller's driver (which chip, so which port), its firmware version and its
 * power. Never a serial number.
 */
export function usbLines(text: string): string {
  const keep = /^(Speed|Link Speed|Product ID|Vendor ID|Vendor Name|Manufacturer|Host Controller Driver|Version|Current Available \(mA\)|Current Required \(mA\)):/;
  return text
    .split('\n')
    .filter((l) => !/serial/i.test(l) && ((/^\s{2,}\S.*:\s*$/.test(l)) || keep.test(l.trim())))
    .map((l) => l.trimEnd())
    .slice(0, 160)
    .join('\n');
}

/** The lines of `pmset -g` that decide disk sleep, sleep, a start after a power cut, low power and Power Nap. */
export function pmsetLines(text: string): string {
  return text
    .split('\n')
    .filter((l) => /^\s*(disksleep|sleep|autorestart|lowpowermode|powernap)\s/.test(l))
    .map((l) => l.trim())
    .join('\n');
}

/** Whether the Mac logs in by itself after a start: from `defaults read … autoLoginUser`, never the account's name. */
export function autoLoginWord(r: { stdout?: string; stderr?: string }): 'yes' | 'no' | 'unknown' {
  if ((r.stdout ?? '').trim()) return 'yes';
  return /does not exist/.test(r.stderr ?? '') ? 'no' : 'unknown';
}

/**
 * FileVault in the report's own words, from `fdesetup status`. Nothing else of the tool's answer is printed: it can
 * name a user ("Deferred enablement appears to be active for user '…'").
 */
export function fileVaultWord(text: string): string {
  if (/in progress|will be (enabled|disabled)|Deferred enablement/i.test(text)) return 'FileVault: being turned on or off';
  if (/FileVault is On/.test(text)) return 'FileVault: on';
  if (/FileVault is Off/.test(text)) return 'FileVault: off';
  return 'FileVault: could not be read';
}

/** Keys of the Mac's disk lists the report keeps: names, ids, sizes, mount points, formats and roles. */
const DISK_KEYS = /^(AllDisks|AllDisksAndPartitions|WholeDisks|VolumesFromDisks|Partitions|APFSVolumes|Containers|Volumes|PhysicalStores|Roles?|DeviceIdentifier|[A-Za-z]*Identifier|[A-Za-z]*Name|[A-Za-z]*Size|Capacity[A-Za-z]*|MountPoint|Content|Filesystem[A-Za-z]*|[A-Za-z]*UUID|[A-Za-z]*Reference|DesignatedPhysicalStore|OSInternal|Internal|Encryption|FileVault|Locked|Sealed)$/;

/**
 * A property list of the Mac's disk tools (`diskutil list -plist …`, `diskutil apfs list -plist`), one key per
 * line, reduced to `DISK_KEYS`: so the next round can see the real shape the Connect list reads. Never a serial
 * number, never a user's or owner's name.
 */
/** The Mac's lists of disks the report carries reduced, each in a section of its own. */
export const MAC_DISK_LISTS: string[][] = [
  ['list', '-plist', 'external'],
  ['list', '-plist', 'external', 'physical'],
  ['apfs', 'list', '-plist'],
];

/**
 * One line per external partition with the keys the Connect list reads. When `limitMs` is up, the lines gathered so
 * far, and a line saying the rest did not answer (a slow `diskutil info` cannot take them all with it).
 */
/**
 * The report's lines on what tells each library disk apart (`StackManager.lookReport`): the parts of `devOf` now, the
 * last good look and how many looks were kept since Core started. A part that changes while the disk stays the same
 * shows here (State now marks it after more than three looks in an hour). No volume id, no name beyond the path.
 */
export function identityLines(rows: { root: string; now: { dev: number; ino: number; birthtimeMs: number } | null; kept: { dev: string; uuid?: string; at: number } | null; keptTimes: number }[]): string[] {
  const iso = (ms: number) => (Number.isFinite(ms) ? new Date(ms).toISOString() : String(ms));
  return rows.map(
    (r) =>
      `What tells the library disk at ${r.root} apart: ${r.now ? `device number ${r.now.dev}, library folder number ${r.now.ino}, made ${iso(r.now.birthtimeMs)}` : 'nothing now (no library folder, or the disk is not there)'}; the last good look: ${r.kept ? `${r.kept.dev} at ${iso(r.kept.at)}` : 'none'}; looks kept since CineHarbor started: ${r.keptTimes}`,
  );
}

export async function partitionLines(tool?: (args: string[]) => Promise<string>, limitMs = 30_000): Promise<string[]> {
  const { externalPartitions, connectable } = await import('./disks.ts');
  const parts: import('./disks.ts').PartitionInfo[] = [];
  let timer: NodeJS.Timeout | undefined;
  const done = await Promise.race([
    externalPartitions(tool, parts).then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((r) => (timer = setTimeout(() => r(false), limitMs))),
  ]).finally(() => clearTimeout(timer));
  return [
    ...[...parts].map((p) => `${p.device}: name=${p.name ?? '-'} uuid=${p.uuid ?? '-'} mount=${p.mountPoint ?? '-'} size=${gb(p.sizeBytes)} fs=${p.fsType ?? '-'} (${p.fsName ?? '-'}) content=${p.content ?? '-'}${p.apfsStore ? ' apfs-store' : ''}${connectable(p) ? ' offered-by-connect' : ''}`),
    ...(done ? [] : [`(the Mac did not answer for every partition within ${Math.round(limitMs / 1000)} s: the lines above are the ones gathered)`]),
  ];
}

export function reducedPlist(xml: string, keep: RegExp = DISK_KEYS): string {
  const top = parsePlist(xml);
  if (top === null) return '(not a property list)';
  const out: string[] = [];
  const leaf = (v: unknown): string | null => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : Array.isArray(v) && v.every((x) => typeof x === 'string') ? v.join(', ') : null);
  const walk = (v: unknown, pad: string) => {
    if (Array.isArray(v)) {
      v.forEach((x, i) => {
        const l = leaf(x);
        if (l !== null) out.push(`${pad}- ${l}`);
        else {
          out.push(`${pad}[${i}]`);
          walk(x, `${pad}  `);
        }
      });
      return;
    }
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (!keep.test(k) || /serial|user|owner/i.test(k)) continue;
      const l = leaf(x);
      if (l !== null) out.push(`${pad}${k}: ${l}`);
      else {
        out.push(`${pad}${k}:`);
        walk(x, `${pad}  `);
      }
    }
  };
  walk(top, '');
  // A list cut short says so: a disk that is not in the lines must not read as a disk the Mac did not list.
  return [...out.slice(0, 400), ...(out.length > 400 ? [`(cut: ${out.length - 400} more lines)`] : [])].join('\n');
}

/** One read-only question to the Mac, and the device number of a folder: what the erase section asks through. */
export interface MacRead {
  /** The command's answer, also when it ended with an exit code; throws when it is not on this machine (`ENOENT`) or did not end within `limitMs`. */
  run: (cmd: string, args: string[], limitMs: number) => Promise<{ stdout: string; stderr: string; code: number }>;
  /** `fs.statSync(p).dev`. */
  dev: (p: string) => number;
  /** Where the docker program is (null: not on this machine); `findDocker` when not given. */
  docker?: () => string | null;
}

const macRead: MacRead = {
  run: async (cmd, args, limitMs) => {
    const { execFile } = await import('node:child_process');
    return new Promise((resolve, reject) =>
      // The limit also stops the command itself, so a hung one is not left running on the Mac. The environment sends a
      // docker program to the chosen host's socket (the Mac's other programs ignore it).
      execFile(cmd, args, { timeout: limitMs, maxBuffer: 4 << 20, env: dockerEnv() }, (err, stdout, stderr) => {
        if (!err) resolve({ stdout, stderr, code: 0 });
        else if (typeof err.code === 'number') resolve({ stdout, stderr, code: err.code });
        else reject(err);
      }),
    );
  },
  dev: (p) => fs.statSync(p).dev,
};

/**
 * The limits of the erase section's questions: the Mac's lists as the report's other sections limit them (the
 * externals' list took 16 s on the owner's Mac), one disk's `info` as the Connect list does, 10 s for the rest.
 */
export const ERASE_READ_LIMITS = { list: 20_000, info: 15_000, other: 10_000 };

/**
 * The report's section "Disk erase": the record of the last erase, the ten before it and the notes still standing,
 * with one line for each thing only a real erase can show (does the Mac take a volume's id, does it give a new one,
 * how long it takes, whether the tool's end is seen, where the new volume is mounted, that nothing else changed).
 * Read from what is stored: nothing is asked of any disk. Never a volume id in full (its form, and "the same as" or
 * "another than" only), never a path in a home folder; the Mac's own words are cut to their first 400 letters.
 */
export function diskEraseLines(get: <T>(k: string) => T | null, bootNow: number | null, running: boolean): string[] {
  type Rec = {
    id: string; phase: string; mode?: string; code?: string; newName: string; format?: string; argv?: string[]; startedAt: number; actAt?: number; lookAt?: number; endedAt?: number;
    target: { uuid?: string; name: string | null; size: number; fsType?: string | null; device?: string; partUuid?: string | null; disk?: { solid?: boolean | null; content?: string | null } };
    toolEnd?: { seen: boolean; code?: number | null; at?: number }; said?: string; census?: unknown[]; missing?: string[]; boot?: number | null;
    result?: { uuid?: string; mount?: string; fsType?: string | null; partKept?: string; device?: string }; notes?: string[]; times?: Record<string, number>;
  };
  const home = os.homedir();
  const safe = (v: string, max: number) => {
    let s = v.replace(/\/Users\/(?!Shared(\/|$))\S*/g, '(a path in a home folder: not printed)');
    if (home.length > 1) s = s.split(home).join('(a path in a home folder: not printed)');
    // An id in full never leaves the Mac in a report: the Mac's words may hold one.
    s = s.replace(/[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}/g, '<an id>');
    return s.replace(/\s+/g, ' ').trim().slice(0, max);
  };
  const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toUpperCase() === b.toUpperCase();
  const when = (t?: number | null) => (t ? new Date(t).toISOString() : 'never');
  const disk = (t: { name: string | null; size: number }) => (t.name ? `"${safe(t.name, 60)}"` : `the disk with no name (${Math.round(t.size / 1e9)} GB)`);
  const form = (id?: string | null) => (!id ? 'not said' : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? 'the usual form' : 'another form');
  const said = (r: Rec) => {
    const t = r.said ?? '';
    return /in use|busy|could ?n[o']t unmount|unable to unmount|failed to unmount/i.test(t) ? 'in use' : /not permitted|permission|not allowed|privilege|denied|not authori[sz]ed/i.test(t) ? 'not allowed' : /could ?n[o']t find|unable to find|not found|no such|does not exist/i.test(t) ? 'not found' : 'not known';
  };
  const out: string[] = [];
  const rec = get<Rec>('disks.erase');
  const one = (r: Rec) => `${r.phase}${r.code ? ` (${r.code})` : ''}: ${disk(r.target)} as "${safe(r.newName, 40)}", ${r.format ?? 'no format noted'}, ${r.mode === 'stopped' ? 'under Stop everything' : 'with everything running'}; asked ${when(r.startedAt)}, the act ${when(r.actAt)}, ended ${when(r.endedAt)}`;
  if (!rec) out.push('the record: none (no erase is running, and the last one was closed)');
  else {
    const t = rec.target;
    out.push(`the record: ${one(rec)}${['checking', 'erasing', 'looking'].includes(rec.phase) ? `; this run of Core is working on it: ${running ? 'yes' : 'no'}` : ''}`);
    out.push(`the target: format before ${t.fsType ?? 'not said'}; solid state: ${t.disk?.solid === true ? 'yes' : t.disk?.solid === false ? 'no' : 'not said'}; the map: ${t.disk?.content ?? 'not said'}; its id: ${form(t.uuid)}; its partition's id: ${t.partUuid ? 'said' : 'not said'}`);
    if (rec.argv) {
      out.push(`the arguments as given: ${rec.argv.map((a, i) => (i === rec.argv!.length - 1 ? "<the target's id>" : i === 2 ? `"${safe(a, 40)}"` : a)).join(' ')}`);
      out.push(`the id given is the id the owner was asked about: ${same(rec.argv[rec.argv.length - 1], t.uuid) ? 'yes' : 'no'} (${form(rec.argv[rec.argv.length - 1])})`);
      out.push(`the format's name as given: ${rec.argv[1]}; in the Mac's list at the check: yes`);
    } else out.push('the arguments as given: none (the Mac was never asked to erase)');
    const end = rec.toolEnd;
    const after = end?.at && rec.actAt ? `${Math.round((end.at - rec.actAt) / 1000)} s after the act` : 'time not noted';
    // An end with a time and no "seen": this process saw the tool end, with no exit code (it told nothing of the disk).
    out.push(`the tool's end: ${!end ? 'the tool was not started' : end.seen ? `seen, exit code ${end.code ?? 'not known'}, ${after}` : end.at ? `ended with no exit code, ${after}` : 'not seen'}`);
    if (rec.said !== undefined) out.push(`the Mac's words (${said(rec)}): ${safe(rec.said, 400) || '(none)'}`);
    const r = rec.result;
    out.push(`the volume's id after: ${!r?.uuid ? 'not said' : same(r.uuid, t.uuid) ? 'the same as before' : 'another one'}${r?.uuid ? ` (${form(r.uuid)})` : ''}; the partition's id kept: ${r?.partKept ?? 'not said'}`);
    out.push(`mounted at /Volumes/<the asked name>: ${!r?.mount ? 'not known' : r.mount === `/Volumes/${rec.newName}` ? 'yes' : 'no'}; the device number the same after: ${!r?.device || !t.device ? 'not known' : r.device === t.device ? 'yes' : 'no'}; the format after: ${r?.fsType ?? 'not known'}`);
    out.push(`the census: ${rec.census ? `${rec.census.length} ids before the act` : 'not taken'}; missing after: ${rec.missing?.length ? rec.missing.map((n) => `"${safe(n, 40)}"`).join(', ') : 'none'}`);
    out.push(`the Mac's start time at the act: ${rec.boot ?? 'not noted'}; now: ${bootNow ?? 'not read'}; the same: ${rec.boot && bootNow ? (rec.boot === bootNow ? 'yes' : 'no') : 'not known'}`);
    out.push(`how long (milliseconds): ${Object.entries(rec.times ?? {}).map(([k, v]) => `${k} ${v}`).join(', ') || 'nothing noted'}`);
    for (const n of rec.notes ?? []) out.push(`note: ${safe(n, 200)}`);
  }
  const log = get<Rec[]>('disks.eraseLog') ?? [];
  out.push(`the last ${log.length} ended before it:${log.length ? '' : ' none'}`);
  for (const r of log) out.push(`  ${one(r)}; the tool's end ${r.toolEnd ? (r.toolEnd.seen ? `seen (${r.toolEnd.code ?? 'code not known'})` : r.toolEnd.at ? 'ended with no exit code' : 'not seen') : 'no tool'}; the id after ${!r.result?.uuid ? 'not said' : same(r.result.uuid, r.target.uuid) ? 'the same' : 'another one'}`);
  const notes = get<{ name: string | null; size: number; newName: string; at: number; boot: number | null }[]>('disks.erasePending') ?? [];
  out.push(`erases pending (begun, and the Mac never said how they ended):${notes.length ? '' : ' none'}`);
  for (const n of notes) out.push(`  ${disk(n)} as "${safe(n.newName, 40)}", since ${when(n.at)}; the Mac's start time then ${n.boot ?? 'not noted'}, now ${bootNow ?? 'not read'}`);
  return out;
}

/**
 * The report's section "What an erase would rest on": nine groups of questions to the Mac, numbered as in the
 * erase's design, and a tenth with what the attack on that design found still unseen (each volume found by its id
 * also when it is not mounted, the form of the ids, who Core is, the Mac's boot time, the engines' containers,
 * Plex's process), so its answers can be read on the owner's real disks before any erase is written. Questions
 * only: no command here erases, renames, mounts, unmounts or writes. One command after another (the Mac's disk
 * tool is slow, and two at once make it slower), each with its own limit and the milliseconds it took; one that
 * fails or never answers costs its own line. After `allMs` in all, the questions left say they were not asked.
 * Only the keys named here are printed: never a serial number, a user's or a backup's name, a network address, or a
 * path inside a home folder. Volume names, ids and device identifiers are printed, as in the sections next to it.
 */
export async function eraseRestsOnLines(roots: string[], mac: MacRead = macRead, allMs = 60_000, limits = ERASE_READ_LIMITS): Promise<string[]> {
  const { parseDf } = await import('./disks.ts');
  const t0 = Date.now();
  const home = os.homedir();
  const secs = (ms: number) => `${Math.round(ms / 100) / 10} s`;
  /** A value fit to print: on one line, not too long, and without a path inside a home folder (it names a user). */
  const safe = (v: string) => {
    let s = v.replace(/\/Users\/(?!Shared(\/|$)).*/, '(a path in a home folder: not printed)');
    if (home.length > 1 && s.includes(home)) s = `${s.slice(0, s.indexOf(home))}(a path in a home folder: not printed)`;
    return s.replace(/\s+/g, ' ').trim().slice(0, 200);
  };
  const missing = new Set<string>();
  type Answer = { stdout: string; stderr: string; code: number };
  /** Asks one command. `r` null: `head` is the whole line saying why there is no answer. */
  /** How long each answer of the Mac's disk tool took (the last group adds them up). */
  const took: number[] = [];
  /** `as`: the command's name as printed, when its path must not be (docker's can be in a home folder). */
  const ask = async (cmd: string, args: string[], ownMs: number, as = cmd): Promise<{ head: string; r: Answer | null }> => {
    const label = [as, ...args].join(' ');
    if (missing.has(cmd)) return { head: `${label}: ${as} is not on this machine`, r: null };
    const limit = Math.min(ownMs, allMs - (Date.now() - t0));
    if (limit <= 0) return { head: `${label}: not asked (the section's ${secs(allMs)} were up)`, r: null };
    const at = Date.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      const r = await Promise.race([mac.run(cmd, args, limit), new Promise<null>((res) => (timer = setTimeout(() => res(null), limit)))]).finally(() => clearTimeout(timer));
      if (!r) return { head: `${label}: no answer within its limit of ${secs(limit)}`, r: null };
      if (cmd === 'diskutil') took.push(Date.now() - at);
      return { head: `${label} [limit ${secs(limit)}, took ${Date.now() - at} ms]`, r };
    } catch (err) {
      const e = err as { code?: unknown; killed?: boolean; message?: string };
      if (e.code === 'ENOENT') {
        missing.add(cmd);
        return { head: `${label}: ${as} is not on this machine`, r: null };
      }
      if (e.killed) return { head: `${label}: no answer within its limit of ${secs(limit)}`, r: null };
      return { head: `${label}: failed after ${Date.now() - at} ms (limit ${secs(limit)}): ${safe(String(e.message ?? err).split('\n')[0])}`, r: null };
    }
  };
  /** The Mac's own first words of an answer that is not what was asked for. */
  const words = (r: Answer) => safe(`${r.stderr}\n${r.stdout}`.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' / ')) || '(no words)';
  type Dict = Record<string, unknown>;
  const dict = (v: unknown): Dict | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Dict) : null);
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  /** The answer as a dict of a property list, or the one line that says why not. */
  const dictOf = (a: { head: string; r: Answer | null }): { d: Dict | null; line: string } => {
    if (!a.r) return { d: null, line: a.head };
    if (a.r.code !== 0) return { d: null, line: `${a.head}: failed, exit code ${a.r.code}: ${words(a.r)}` };
    const d = dict(parsePlist(a.r.stdout));
    return d ? { d, line: a.head } : { d: null, line: `${a.head}: not a property list: ${words(a.r)}` };
  };
  const pairs = (d: Dict, keys: string[]) => keys.map((k) => (d[k] === undefined || typeof d[k] === 'object' ? `${k} not said` : `${k}=${safe(String(d[k]))}`)).join(' ');
  /** A list of the Mac, reduced to `keep`: its timed line, then the kept keys under it. */
  const reduced = async (args: string[], keep: RegExp): Promise<{ lines: string[]; xml: string | null }> => {
    const a = await ask('diskutil', args, limits.list);
    if (!a.r) return { lines: [`  ${a.head}`], xml: null };
    if (a.r.code !== 0) return { lines: [`  ${a.head}: failed, exit code ${a.r.code}: ${words(a.r)}`], xml: null };
    return { lines: [`  ${a.head}:`, ...reducedPlist(a.r.stdout, keep).split('\n').map((l) => `    ${' '.repeat(l.length - l.trimStart().length)}${safe(l)}`)], xml: a.r.stdout };
  };
  const out: string[] = [];
  /** A group's title; when its tool is known to be missing, the one line that says so (and true: nothing to ask). */
  const group = (title: string, cmd: string): boolean => {
    if (missing.has(cmd)) out.push(`${title}: ${cmd} is not on this machine`);
    else out.push(`${title}:`);
    return missing.has(cmd);
  };
  /** A group whose first question found the tool missing: its title and that answer on one line. */
  const fold = (from: number) => {
    if (out.length === from + 2 && / is not on this machine$/.test(out[from + 1])) out.splice(from, 2, `${out[from]} ${out[from + 1].trim().replace(/^.*: /, '')}`);
  };

  // First, where each disk is mounted (group 9 prints it): groups 4, 5 and 9 ask about mount points.
  const df = await ask('df', ['-kP'], limits.other);
  const mounts = df.r && df.r.code === 0 ? parseDf(df.r.stdout) : null;
  const { volumeMounted } = await import('./disks.ts');
  /** The mount point a library root is on, or null when its disk is not mounted (the folder in its place is the Mac's own). */
  const mountOf = (root: string): string | null => {
    const vol = /^\/Volumes\/[^/]+/.exec(root)?.[0];
    if (!mounts) return vol ? (volumeMounted(root) ? vol : null) : root;
    const m = mounts.map((x) => x.mountPoint).filter((p) => p === '/' || root === p || root.startsWith(`${p}/`)).sort((x, y) => y.length - x.length)[0];
    return vol && m !== vol ? null : (m ?? null);
  };
  const others = (mounts ?? []).filter((x) => x.external && !roots.some((r) => mountOf(r) === x.mountPoint)).map((x) => x.mountPoint);

  // 1. Is the library disk's own partition in the list of every disk, with its name and id, without any `info`?
  let from = out.length;
  group('1. Every disk the Mac lists', 'diskutil');
  const plain = await reduced(['list', '-plist'], /^(AllDisksAndPartitions|Partitions|APFSVolumes|DeviceIdentifier|Content|Size|VolumeName|VolumeUUID|DiskUUID|MountPoint)$/);
  out.push(...plain.lines);
  fold(from);

  const treePaths: { id: string; path: string | null }[] = [];
  // 2. Is each disk's whole disk among the external physical ones?
  const wholes: string[] = [];
  let outsideXml: string | null = null;
  if (!group('2. The whole disks that are external and physical', 'diskutil')) {
    const r = await reduced(['list', '-plist', 'external', 'physical'], /^WholeDisks$/);
    out.push(...r.lines);
    outsideXml = r.xml;
    if (r.xml) wholes.push(...list(dict(parsePlist(r.xml))?.WholeDisks).filter((x): x is string => typeof x === 'string'));
  }

  // 4 (asked before 3, which needs its answers). Does the Mac say the library disk's id by its mount point, and how fast?
  const g4: string[] = [];
  if (!missing.has('diskutil')) {
    for (const root of roots.slice(0, 6)) {
      const m = mountOf(root);
      if (!m) {
        g4.push(`  library root ${safe(root)}: its disk is not mounted now: not asked`);
        continue;
      }
      const { d, line } = dictOf(await ask('diskutil', ['info', '-plist', m], limits.info));
      g4.push(d ? `  ${line}: ${pairs(d, ['VolumeUUID', 'DeviceIdentifier', 'ParentWholeDisk'])}` : `  ${line}`);
      if (d && typeof d.ParentWholeDisk === 'string' && d.ParentWholeDisk) wholes.push(d.ParentWholeDisk);
    }
    if (!roots.length) g4.push('  (no library disk is set)');
  }

  // 3. What tells an external disk from the Mac's own, a real disk from a made one, an SSD from a spinning disk.
  if (!group('3. Each whole disk: those of 2, and the one under each library disk', 'diskutil')) {
    const ids = [...new Set(wholes)];
    for (const id of ids.slice(0, 8)) {
      const { d, line } = dictOf(await ask('diskutil', ['info', '-plist', id], limits.info));
      out.push(d ? `  ${line}: ${pairs(d, ['WholeDisk', 'Internal', 'RemovableMediaOrExternalDevice', 'Ejectable', 'VirtualOrPhysical', 'BusProtocol', 'SolidState', 'MediaName', 'TotalSize', 'Content', 'DeviceBlockSize'])}` : `  ${line}`);
      // Where the disk hangs on the Mac, kept only to say which disks say the same (group 10): never printed.
      if (d) treePaths.push({ id, path: typeof d.DeviceTreePath === 'string' && d.DeviceTreePath ? d.DeviceTreePath : null });
    }
    if (!ids.length) out.push('  (no whole disk is known: neither 2 nor 4 named one)');
    if (ids.length > 8) out.push(`  (${ids.length - 8} more whole disks were not asked about)`);
  }

  if (!group('4. Each library disk, asked by its mount point', 'diskutil')) out.push(...g4);

  // 5. Does the Mac find a volume by its id? The same device by the id as by the mount point proves it.
  if (!group('5. A mounted disk that is not a library disk, asked by its mount point and then by its volume id', 'diskutil')) {
    if (!others.length) out.push(mounts ? '  (no mounted disk that is not a library disk)' : '  (not asked: the list of mounted disks did not come)');
    else {
      const { d, line } = dictOf(await ask('diskutil', ['info', '-plist', others[0]], limits.info));
      out.push(d ? `  ${line}: ${pairs(d, ['VolumeUUID', 'DeviceIdentifier'])}` : `  ${line}`);
      const id = d && typeof d.VolumeUUID === 'string' ? d.VolumeUUID : '';
      if (d && !id) out.push('  (it says no volume id: not asked by one)');
      if (d && id) {
        const by = dictOf(await ask('diskutil', ['info', '-plist', id], limits.info));
        out.push(by.d ? `  ${by.line}: ${pairs(by.d, ['DeviceIdentifier'])} (the same device as by its mount point: ${by.d.DeviceIdentifier !== undefined && by.d.DeviceIdentifier === d.DeviceIdentifier ? 'yes' : 'no'})` : `  ${by.line}`);
      }
    }
  }

  // 6. The way from an APFS volume to the disk it is really on.
  if (!group('6. The APFS containers', 'diskutil')) out.push(...(await reduced(['apfs', 'list', '-plist'], /^(Containers|ContainerReference|APFSContainerUUID|PhysicalStores|Volumes|DeviceIdentifier|DiskUUID|APFSVolumeUUID|Name|Roles)$/)).lines);

  // 7. The names of the formats an erase would ask for.
  if (!group('7. The formats the Mac can make', 'diskutil')) {
    const a = await ask('diskutil', ['listFilesystems', '-plist'], limits.other);
    const top = a.r && a.r.code === 0 ? parsePlist(a.r.stdout) : null;
    const names: string[] = [];
    const walk = (v: unknown) => {
      if (Array.isArray(v)) v.forEach(walk);
      else for (const [k, x] of Object.entries(dict(v) ?? {})) k === 'Personality' && typeof x === 'string' ? names.push(safe(x)) : walk(x);
    };
    walk(top);
    if (!a.r) out.push(`  ${a.head}`);
    else if (top === null) out.push(`  ${a.head}: ${a.r.code !== 0 ? `failed, exit code ${a.r.code}` : 'not a property list'}: ${words(a.r)}`);
    else out.push(`  ${a.head}: Personality names: ${names.join(', ') || '(none)'} (JHFS+: ${names.includes('JHFS+') ? 'yes' : 'no'}, APFS: ${names.includes('APFS') ? 'yes' : 'no'})`);
  }

  // 8. Can a backup disk be told apart? Only each one's kind and whether it says a mount point: its name, id and
  // address (a network backup's holds a user and a host) are never printed.
  from = out.length;
  group('8. The backup disks (Time Machine)', 'tmutil');
  const tm = await ask('tmutil', ['destinationinfo', '-X'], limits.other);
  if (!tm.r) out.push(`  ${tm.head}`);
  else {
    const top = dict(parsePlist(tm.r.stdout));
    if (!top) out.push(`  ${tm.head}: not a property list, exit code ${tm.r.code}, its words: ${words(tm.r)}`);
    else {
      const dests = list(top.Destinations);
      out.push(`  ${tm.head}: a property list, exit code ${tm.r.code}, Destinations: ${'Destinations' in top ? dests.length : 'not said'}`);
      dests.slice(0, 10).forEach((x, i) => {
        const kind = dict(x)?.Kind;
        out.push(`    [${i}] Kind=${typeof kind === 'string' && /^[A-Za-z ]{1,20}$/.test(kind) ? kind : '(not said)'}, MountPoint said: ${typeof dict(x)?.MountPoint === 'string' && dict(x)?.MountPoint ? 'yes' : 'no'}`);
      });
    }
  }
  fold(from);

  // 9. The two other ways the code knows a disk: the folder's device number, and the device df names for its mount.
  from = out.length;
  group('9. The device number and df\'s device of each library disk and each other mounted disk', 'df');
  if (!missing.has('df')) {
    out.push(df.r && !mounts ? `  ${df.head}: failed, exit code ${df.r.code}: ${words(df.r)}` : `  ${df.head}`);
    const row = (what: string, m: string) => {
      const at = Date.now();
      let dev: string;
      try {
        dev = `device number ${mac.dev(m)}`;
      } catch (err) {
        dev = `device number could not be read (${String((err as NodeJS.ErrnoException).code ?? 'error')})`;
      }
      const d = mounts?.find((x) => x.mountPoint === m)?.device;
      out.push(`  ${what}: mount ${safe(m)}, ${dev} (took ${Date.now() - at} ms), df's device ${d ?? 'not said'}`);
    };
    for (const root of roots.slice(0, 6)) {
      const m = mountOf(root);
      if (m) row(`library root ${safe(root)}`, m);
      else out.push(`  library root ${safe(root)}: its disk is not mounted now: not asked`);
    }
    for (const m of others.slice(0, 12)) row('another disk', m);
  }
  fold(from);

  // 10. What the first nine do not show, and the erase by a volume's id must rest on (the attack's M12). Questions only.
  out.push('10. What an erase still needs to see:');
  const sub = (title: string, lines: string[]) => out.push(`  ${title}`, ...lines.map((l) => `    ${l}`));
  const { plainListOf } = await import('./disks.ts');
  const read = plain.xml === null ? null : plainListOf(plain.xml, outsideXml);
  const vols = read?.volumes ?? [];
  /** A volume id's form: never more of it than how long it is and how its groups are cut. */
  const form = (id: string) => `${id.length} characters, groups ${id.split('-').map((g) => g.length).join('-')}`;
  if (missing.has('diskutil')) out.push('  a to d: diskutil is not on this machine');
  else {
    out.push(`  The list of 1 as the Library disks card reads it: ${!read ? 'not read' : read.fault ? `no list (${safe(read.fault)}); ${vols.length} entries could be read` : `a whole list, ${vols.length} entries${read.note ? ` (${safe(read.note)}: no name is called free on it)` : ''}`}; which whole disks are external: ${vols.some((v) => v.external !== null) ? 'said' : 'not said'}`);
    // a. Is a volume found by its id, mounted or not, whatever its format? (The old library disk is exFAT and not mounted.)
    const outside = vols.filter((v) => v.external);
    const times = (id: string) => vols.filter((v) => v.uuid === id).length;
    const a: string[] = [];
    const askedIds = new Set<string>();
    for (const v of outside.slice(0, 12)) {
      const what = `${v.device} (${safe(v.content ?? 'Content not said')}, ${v.mountPoint ? 'mounted' : 'not mounted'}): name ${v.name ? 'said' : 'not said'}, VolumeUUID ${v.uuid ? `said (${form(v.uuid)})` : 'not said'}`;
      if (!v.uuid) a.push(`${what}: not asked by one`);
      else if (times(v.uuid) > 1 && askedIds.has(v.uuid)) a.push(`${what}: the same id as an entry above, asked there`);
      else {
        askedIds.add(v.uuid);
        const by = dictOf(await ask('diskutil', ['info', '-plist', v.uuid], limits.info));
        a.push(by.d ? `${what}: ${by.line}: ${pairs(by.d, ['DeviceIdentifier'])} (the same device as in the list: ${by.d.DeviceIdentifier === v.device ? 'yes' : 'no'}${times(v.uuid) > 1 ? `; ${times(v.uuid)} entries of the list bear this id` : ''})` : `${what}: ${by.line}`);
      }
    }
    if (!outside.length) a.push(vols.some((v) => v.external !== null) ? '(the list names no volume on an external disk)' : '(not asked: which disks are external is not known)');
    if (outside.length > 12) a.push(`(${outside.length - 12} more volumes were not asked about)`);
    sub('a. Each volume on an external disk that the list of 1 names, mounted or not, asked by its volume id:', a);
    // b. The same by a partition's id, which the erase falls back on.
    const p = outside.find((v) => v.partUuid && v.content !== 'EFI') ?? outside.find((v) => v.partUuid);
    if (!p) sub('b. One partition asked by its partition id (DiskUUID):', ['(no partition of an external disk says one)']);
    else {
      const by = dictOf(await ask('diskutil', ['info', '-plist', p.partUuid!], limits.info));
      sub('b. One partition asked by its partition id (DiskUUID):', [by.d ? `${p.device} (DiskUUID: ${form(p.partUuid!)}): ${by.line}: ${pairs(by.d, ['DeviceIdentifier'])} (the same device as in the list: ${by.d.DeviceIdentifier === p.device ? 'yes' : 'no'})` : `${p.device}: ${by.line}`]);
    }
    // c. Can two volumes bear one id? (FAT-family ids are made from a short serial; the Mac's helper partitions may share one.)
    const twice = [...new Set(vols.flatMap((v) => (v.uuid && times(v.uuid) > 1 ? [v.uuid] : [])))];
    sub(
      'c. Volume ids that more than one entry of the list bears:',
      twice.length ? twice.slice(0, 10).map((id) => `an id of ${form(id)}: ${times(id)} entries, Content: ${vols.filter((v) => v.uuid === id).map((v) => safe(v.content ?? 'not said')).join(', ')}`) : [read ? 'none' : '(the list was not read)'],
    );
    // d. What does the Mac say of a path that is a plain folder and no mount? (This changes nothing.)
    const folder = await ask('diskutil', ['info', '-plist', '/Volumes'], limits.info);
    const fd = folder.r && folder.r.code === 0 ? dict(parsePlist(folder.r.stdout)) : null;
    sub('d. A path that is a plain folder and no mount:', [fd ? `${folder.head}: answers a disk: ${pairs(fd, ['DeviceIdentifier', 'MountPoint'])}` : !folder.r ? folder.head : `${folder.head}: no disk, exit code ${folder.r.code}: ${words(folder.r)}`]);
  }
  // e. Who Core is, and whether it may ask the backup tool. Only yes and no: a launcher's answer holds paths of a home folder.
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const job = async (domain: string) => {
    const a = await ask('launchctl', ['print', `${domain}/app.cineharbor.core`], limits.other);
    return a.r ? `${a.head}: ${a.r.code === 0 ? 'yes' : `no (exit code ${a.r.code})`}` : a.head;
  };
  sub('e. Who CineHarbor runs as:', [
    `root: ${uid === null ? 'not known' : uid === 0 ? 'yes' : 'no'}; started by the Mac's launcher (its parent is process 1): ${process.ppid === 1 ? 'yes' : 'no'}`,
    `a job of the logged-in user: ${await job(`gui/${uid ?? 0}`)}`,
    `a job of the Mac itself: ${await job('system')}`,
    `may CineHarbor ask the backup tool (8): ${!tm.r ? 'not known (no answer)' : tm.r.code === 0 && dict(parsePlist(tm.r.stdout)) ? 'yes' : `no (exit code ${tm.r.code})`}`,
    'whether an erase needs a permission of the Mac cannot be asked without erasing: not asked',
  ]);
  // f. How long the disk tool takes, against the erase's own limits; and whether the Mac is checking a disk now.
  const ps = await ask('ps', ['-axo', 'comm='], limits.other);
  const procs = ps.r && ps.r.code === 0 ? ps.r.stdout.split('\n').map((l) => l.trim()) : null;
  const runs = (is: (name: string) => boolean) => (procs ? `${procs.some((l) => is(l.split('/').pop() ?? '')) ? 'yes' : 'no'} (${ps.head})` : `not known (${ps.r ? `exit code ${ps.r.code}` : ps.head})`);
  sub('f. The disk tool\'s answers in this section, as the disks were at this moment (asleep or awake is not known):', [
    `${took.length} answers, ${took.reduce((x, y) => x + y, 0)} ms in all, the slowest ${took.length ? Math.max(...took) : 0} ms (the erase's look has 90 s in all, its last check 4 minutes)${Date.now() - t0 >= allMs ? '; some questions were not asked: this sum is not the whole' : ''}`,
    `a check of a disk by the Mac (a process named fsck…) runs now: ${runs((x) => x.startsWith('fsck'))}`,
  ]);
  // g. Which outside disks hang on one bridge or hub (the block size of each is on its line in 3).
  const said = treePaths.filter((x) => x.path);
  const same = said.filter((x) => said.some((y) => y.id !== x.id && y.path === x.path));
  sub('g. Whole disks of 3 that say the same place on the Mac (DeviceTreePath; its value is not printed):', [
    !treePaths.length ? '(no whole disk answered in 3)' : !said.length ? 'not said by any of them' : same.length ? [...new Set(same.map((x) => x.path))].map((pth) => same.filter((x) => x.path === pth).map((x) => x.id).join(' and ')).join('; ') : `no two of them (said by ${said.length} of ${treePaths.length})`,
  ]);
  // h, i. The kernel's device beside the list's, and the volume's name beside its folder's, for each mounted volume.
  const mountedVols = vols.filter((v) => v.mountPoint && /^\/Volumes\/[^/]+$/.test(v.mountPoint));
  sub(
    'h. Each volume mounted under /Volumes: df\'s device beside the list\'s, and the volume\'s name beside its folder\'s:',
    mountedVols.length
      ? mountedVols.slice(0, 12).map((v) => {
          const dev = mounts?.find((x) => x.mountPoint === v.mountPoint)?.device ?? null;
          const folderName = v.mountPoint!.slice('/Volumes/'.length);
          return `${v.device}: df's device ${dev ?? 'not said'} (the same: ${dev === null ? 'not known' : dev === `/dev/${v.device}` ? 'yes' : 'no'}); name in the list ${v.name ? `"${safe(v.name)}"` : 'not said'}, folder "${safe(folderName)}" (the same: ${v.name === folderName ? 'yes' : 'no'})`;
        })
      : [read ? '(the list names no volume mounted under /Volumes)' : '(the list was not read)'],
  );
  // i. When the Mac started: an erase that was cut off is looked for again only until the Mac itself restarts.
  const boot = await ask('sysctl', ['-n', 'kern.boottime'], limits.other);
  const sec = boot.r && boot.r.code === 0 ? /sec = (\d+)/.exec(boot.r.stdout)?.[1] : null;
  sub('i. When the Mac started:', [!boot.r ? boot.head : sec ? `${boot.head}: sec = ${sec}` : `${boot.head}: ${boot.r.code !== 0 ? `failed, exit code ${boot.r.code}` : 'not in the form "sec = <number>"'}`]);
  // j. What docker lists for the engines' containers (an erase during Stop everything rests on "every one exited"): names and states only.
  const bin = (mac.docker ?? findDocker)();
  const ctrs: string[] = [];
  if (!bin) ctrs.push('docker is not on this machine');
  else {
    const dk = await ask(bin, ['ps', '-a', '--format', '{{.Names}} {{.State}}'], limits.other, 'docker');
    if (!dk.r) ctrs.push(dk.head);
    else if (dk.r.code !== 0) ctrs.push(`${dk.head}: failed, exit code ${dk.r.code}`);
    else {
      const rows = dk.r.stdout.split('\n').map((l) => /^(cineharbor-[a-z0-9-]{1,30}) ([a-z]{1,12})$/.exec(l.trim())).filter((m): m is RegExpExecArray => !!m);
      ctrs.push(`${dk.head}: ${rows.length ? rows.map((m) => `${m[1]} ${m[2]}`).join(', ') : 'no container of the engines'}`);
    }
  }
  sub('j. The engines\' containers as docker lists them:', ctrs);
  // k. Plex, by its process (an erase during Stop everything rests on "it does not run").
  sub('k. A process named "Plex Media Server" runs:', [runs((x) => x === 'Plex Media Server')]);
  out.push('  l. Only the first erase can show the rest (an erase asked by a volume\'s id, the new id after it, the partition\'s id kept, the Mac\'s words when it cannot unmount): its own report is read before a second disk is erased.');
  return out;
}

export interface DiagnosticsDeps {
  settings: SettingsStore;
  secrets: SecretsStore;
  stack: StackManager;
  updater: Updater;
  organizer: Organizer;
  state?: import('../discovery/candidates.ts').StateStore;
  /** The database itself: the disk rename's count of stored paths per library disk reads every table (counts only). */
  db?: import('node:sqlite').DatabaseSync;
  /** The disk erase: whether this run works on its record, and the Mac's own start time (see `DiskErase`). */
  erase?: { running: () => boolean; bootNow: () => Promise<number | null> };
  /** Which engines the page-loading routes count as not answering (their own memory): for State now's line. */
  silent?: () => { engine: string; since: number }[];
  /** The kept answers' counts of the last hour (engines/kept.ts): for State now's line. */
  kept?: () => { route: string; stale: number; failed: number }[];
  /** The kept answers on disk (engines/keptdisk.ts): for State now's line. */
  keptDisk?: () => string | null;
  /**
   * The owner asked for this report (the download, or the send button): only then does the report ask Plex for the
   * playing title's subtitle as Plex hands it on (`sidecarSection`'s probes). An automatic report asks nothing.
   */
  asked?: boolean;
  /** For tests: the report's whole time, and the lines of the engines' host section. */
  budgetMs?: number;
  host?: () => Promise<string[]>;
  /**
   * For tests: the Apple TVs' section. EVERY test that builds the report passes it: without it, on a Mac, the
   * section would send real Bonjour questions on the developer's network and wait 3 s for the answers.
   */
  appleTvs?: () => Promise<string>;
  /**
   * For tests: what `ps` says of the programs' memory. Every test that builds the report passes it too, so the
   * report of a test never lists the programs of the machine the tests run on.
   */
  memoryPs?: () => Promise<string>;
  /**
   * For tests: the line of the old two-hour search of the log (system/disklog.ts `oldSearch`), so that a test on a
   * developer's Mac never runs the real search.
   */
  diskLogOld?: () => Promise<string>;
}

/**
 * The words the engines' manager and docker use in the manager's own lines (`StackManager.startLines`). The report's
 * section prints a word of a line only when it is one of these (or an engine's name, or a small number): whatever
 * else a line holds (a disk's name, a server, an address, a path, an id, a port) is left out as "…".
 */
const START_WORDS = new Set(
  `ready error errors trying again by itself in minutes minute seconds s waiting for the library disk to be connected checking every at its place
  vpn server could not get a nordvpn recommendation using built-in list downloading engines engine first time only image registry reachable right now
  already on this mac starting start started starts before all of running exited created restarting paused dead removing healthy unhealthy docker did
  list no is there yet definition same as last changed since none was compare with left every it made say what docker's try failed fail retrying once
  container containers got stuck and has hard links hardlinks exfat downloads download stop seeding when complete so imports are instant finished keep
  sharing until ratio or hours an import second name file extra space still busy trying configuring subtitles settings applied they outdated keys
  them restarting network connectivity come back from its restart were stopped meanwhile stopping qbittorrent open port set engines' library's folders
  but another not renamed may which for now renaming back known id path changed while asked nothing kept look made on stay stopped asked noted
  disconnected held dependency failed to start timed out after timeout context deadline exceeded canceled cancelled response daemon cannot kill
  such service services pull up down compose manifest unknown denied unauthorized access connection refused reset eof bad gateway http https
  driver programming external connectivity endpoint bind allocated mounts shared conflict use removal progress oci runtime create exec process
  permission device resource temporarily unavailable i/o input output tls handshake host lookup dial tcp unix socket connect cannot wait condition
  met exit code status restart health check healthcheck vpn_connect_failed vpn_missing_key library_not_set library_disk_missing library_disk_changed
  library_disk_unknown docker_not_found owner said mac tool answer answered orbstack installer opening dragged into applications indexer indexers
  unavailable will retry later available this version skipping removed kept failing sonarr radarr prowlarr bazarr configured seeds reaches
  internet through proxy add season pack preference language rule minimum seeders public sites need least fewer usually never finish can't cannot
  tell packs apart original keeping except too taken copy holds move new old volume switched does did have been be was were that with of a an the
  to from if then than more less one two three other others each any some only also just even how why who whom their his your our we you he she
  they these those here where over under off out into onto about above below between both few many much most own such very will would should
  vpn's any ended making-again broke behind listed second third making use uses without removed remove found unhealthy cineharbor's whose named asked last marked removal event receive tried`
    .toLowerCase()
    .split(/\s+/)
    // An installed private site's words (its indexer's name in "<site> configured").
    .concat(sites().flatMap((site) => site.maskWords ?? [])),
);
const ENGINE_NAME = /^(cineharbor-)?(gluetun|qbittorrent|prowlarr|flaresolverr|sonarr|radarr|bazarr|directproxy|cloudflared)$/;
/** Why the engines are held, as the manager writes it: the reason's own word, without the disk it names. */
const HOLD_WORD = /\b(library_switch|disk_disconnected|stop_everything)\b/;

/** One of the manager's lines for the report: its time, and of its words only the fixed ones (see `START_WORDS`). */
function startLine(line: string): string {
  const time = /^\d\d:\d\d:\d\d /.exec(line)?.[0] ?? '';
  let m = line.slice(time.length);
  // The lines whose changing part is a name or a place and nothing else: said without it.
  if (/^VPN server:/.test(m)) return `${time}VPN server: …${/load \d+%\)$/.test(m) ? ' (a new one was chosen)' : ' (the one kept from before)'}`;
  if (/^(Engines stopped \(|Not starting the engines:)/.test(m)) return `${time}${m.replace(/[(:].*$/, '').trim()} (${HOLD_WORD.exec(m)?.[1] ?? '…'})`;
  m = m.replace(/^(Error: library_disk_[a-z]+): .*$/, '$1: …').replace(/^(Library disk disconnected) \([^)]*\)/, '$1 (…)');
  // A name is written between double quotes.
  m = m.replace(/"[^"]*"/g, '…');
  // After the word "port" or "ports" a number is a port, whatever its length ("port 80 and 443"): left out, with the
  // numbers that follow it in the same list. Counts ("7 of 8", "(1/3)") and the line's own time stay.
  let ports = false;
  const kept = m.split(/\s+/).map((token) => {
    const core = token.replace(/^[("'\[]+|[)"'\].,;:…%!?]+$/g, '');
    const number = /^\d{1,3}(\/\d{1,3})?$/.test(core);
    if (/^ports?$/i.test(core)) ports = true;
    else if (ports && !number && !/^(and|or)$/i.test(core)) ports = false;
    if (number) return ports ? '…' : token;
    return !core || /^[—–-]$/.test(core) || START_WORDS.has(core.toLowerCase()) || ENGINE_NAME.test(core) ? token : '…';
  });
  return time + kept.join(' ').replace(/…( …)+/g, '…');
}

/**
 * The report's section "Engines' start": the manager's own last lines (what the start found, what docker did to the
 * engines, why a try failed). They are in memory only, so the lines are those since Core last started.
 */
/**
 * The "Stack" section: the manager's status with its lines and its error masked as in "Engines' start" (the same lines
 * were printed here as written, disk names and all).
 */
export function stackForReport<T extends { log?: string[]; error?: string | null }>(st: T): T {
  return {
    ...st,
    ...(Array.isArray(st.log) ? { log: st.log.map(startLine) } : {}),
    ...(typeof st.error === 'string' ? { error: st.error.replace(/^(library_disk_[a-z]+): .*$/, '$1: …') } : {}),
  };
}

export function startLinesSection(lines: string[]): string {
  if (!lines.length) return '(no line yet: the engines were not started since CineHarbor itself last started)';
  return lines.slice(-50).map(startLine).join('\n');
}

/**
 * The last ten moves and re-times of subtitle files (routes/subtiming.ts keeps them): when, a step or a re-time, by hand
 * or by itself, how far in ms, and its end. No path and no title are kept, so none can be said.
 */
export function timingSection(state: { get: <T>(key: string) => T | null }): string {
  type L = { at?: number; how?: string; by?: string; ms?: number | null; end?: string };
  const log = state.get<L[]>('subtitles.timing.log') ?? [];
  const rows = log
    .filter((l) => l && typeof l === 'object')
    .map((l) => `${l.at ? new Date(l.at).toISOString() : '?'} ${l.how === 'retime' ? 're-time' : 'step'} ${l.by === 'auto' ? 'by itself' : 'by hand'}: ${l.ms != null ? `${l.ms} ms` : 'how far not known'}, ${l.end ?? '?'}`);
  return rows.length ? rows.join('\n') : 'none';
}

/**
 * The punctuation trial (routes/rtltrial.ts), in counts only: when it was written, how many files, and for each way
 * how many Hebrew lines came out different from the title's own file and how many the same. No path and no title.
 */
export function trialSection(state: { get: <T>(key: string) => T | null }): string {
  type C = { changed?: number; left?: number; mixed?: number };
  const r = state.get<{ at?: number; state?: string; files?: unknown[]; counts?: Record<string, C> }>('subtitles.rtlTrial');
  if (!r || typeof r !== 'object') return 'none';
  const ways: [string, string][] = [['A', 'wrap'], ['B', 'isolate'], ['C', 'moved'], ['D', 'plain']];
  const n = (x: unknown) => (typeof x === 'number' ? x : 0);
  return [
    `${r.state === 'written' ? 'written' : 'cut in the middle of its writing'} ${r.at ? new Date(r.at).toISOString() : '?'}, ${Array.isArray(r.files) ? r.files.length : 0} files`,
    ...ways.map(([letter, way]) => {
      const c = r.counts?.[letter];
      if (!c) return `${letter} (${way}): not counted`;
      return `${letter} (${way}): ${n(c.changed)} Hebrew lines changed, ${n(c.left)} left alone${n(c.mixed) ? ` (${n(c.mixed)} of them because the line begins or ends in another script or a number)` : ''}`;
    }),
  ].join('\n');
}

/**
 * The direction marks of Hebrew subtitle files (routes/submarks.ts), in counts only: the mode, the pass, the first and
 * the last whole pass, and for the last five files a pass wrote or found right, read as they are NOW (the subtitle
 * engine may have put another file there since): how many lines hold a Hebrew letter, how many of them carry exactly
 * one pair of marks, how many an older mark. No path and no title: a file is named by its place in the list.
 */
export function marksSection(state: { get: <T>(key: string) => T | null }, parts: { hostPath: (containerPath: string) => string | null; there: (containerFolder: string) => boolean | null }): string {
  const mode = state.get<string>(MARKS_MODE_KEY) === 'off' ? 'off' : 'wrap';
  const r = readMarks(state);
  if (!r) return `mode: ${mode}; no pass yet`;
  const said = (c: MarksCounts) =>
    `${c.changed} written, ${c.alreadyRight} already right, ${c.noHebrew} with no Hebrew line, ${c.skippedOdd} unusual, ${c.skippedNotUtf8} in an encoding that could not be told, ${c.diskAway} on a disk that was away, ${c.failed} failed, ${c.later} left for later, ${c.gone} gone meanwhile, ${c.missing} not on the disk, ${c.outside} outside the library`;
  const at = (t: number) => new Date(t).toISOString();
  const first = state.get<{ at?: number; mode?: string; total?: number }>(MARKS_FIRST_KEY);
  const out = [`mode: ${mode}; ${r.phase === 'running' ? `a whole pass is running (${r.why}, for "${r.mode}") since ${at(r.started)}: ${r.done} of ${r.total ?? '?'} files; so far ${said(r.counts)}${r.waiting ? `; waiting (${r.waiting.why}) since ${at(r.waiting.since)}, last seen so ${at(r.waiting.seenAt)}` : ''}` : 'no pass running'}`];
  if (first && typeof first.at === 'number') out.push(`the first whole pass began ${at(first.at)} (${first.mode}, ${first.total} files listed)`);
  if (r.lastWhole) out.push(`the last whole pass ended ${at(r.lastWhole.at)} (${r.lastWhole.mode}, ${r.lastWhole.total} files listed${r.lastWhole.films != null && r.lastWhole.shows != null ? ` in ${r.lastWhole.films} films and ${r.lastWhole.shows} shows` : ''}): ${said(r.lastWhole.counts)}`);
  // Files made for players that lay lines out left to right (end punctuation at the start of each line, engines/unflip.ts).
  const flipSaid = (m: string, c: MarksCounts) => (m === 'wrap' ? `${c.flipped} file(s) found with the end punctuation at the start of the lines, moved to the end in ${c.moved} line(s)` : `the end punctuation put back at the start of ${c.moved} line(s) in ${c.flipped} file(s)`);
  if (r.phase === 'running' && r.counts.flipped) out.push(`so far ${flipSaid(r.mode, r.counts)}`);
  if (r.lastWhole?.counts.flipped) out.push(`the last whole pass: ${flipSaid(r.lastWhole.mode, r.lastWhole.counts)}`);
  if (r.moves && (r.moves.files || r.moves.backFiles)) out.push(`end punctuation moved since the record began: to the end in ${r.moves.files} file(s) (${r.moves.lines} lines), put back in ${r.moves.backFiles} file(s) (${r.moves.backLines} lines)`);
  if (r.lastWhole?.counts.converted) out.push(`the last whole pass: ${r.lastWhole.counts.converted} file(s) converted from an older encoding to UTF-8, each original kept beside its file`);
  if (r.converted) out.push(`files converted from an older encoding since the record began: ${r.converted}`);
  if (r.waiting?.short?.length) out.push(`the subtitle engine's lists are out of step with the library: ${r.waiting.short.map((x) => `${x.listed} ${x.kind} listed of ${x.held}`).join(', ')}`);
  if (r.owed.length) out.push(`${r.owed.length} folder(s) owed a tidy`);
  if (r.marked && Object.keys(r.marked).length) out.push(`files marked by each trigger: ${Object.entries(r.marked).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ')}`);
  // When: by the hour (UTC), newest first, each hour's triggers together.
  const hours = (r.markedHours ?? []).filter((x) => Array.isArray(x) && x.length === 3 && typeof x[0] === 'string');
  if (hours.length) {
    const by = new Map<string, string[]>();
    for (const [h, why, n] of hours) by.set(h, [...(by.get(h) ?? []), `${why} ${n}`]);
    out.push(`files marked by the hour (UTC) and trigger, newest first: ${[...by].map(([h, w]) => `${h.slice(11, 13)}:00 on ${h.slice(0, 10)} ${w.join(', ')}`).join(' · ')}`);
  }
  const line = state.get<{ at?: number }[]>(MARKS_SCANS_KEY);
  const waiting = Array.isArray(line) ? line.filter((x) => x && typeof x === 'object') : [];
  if (waiting.length) out.push(`${waiting.length} folder(s) still to be told to Plex, the oldest since ${at(Math.min(...waiting.map((x) => (typeof x.at === 'number' ? x.at : Date.now()))))}`);
  if (r.scansDropped) out.push(`${r.scansDropped.n} folder(s) told to nobody (no Plex connected, or no Plex library covers them), last ${at(r.scansDropped.at)}`);
  if (r.lastWhole?.byName) out.push(`${r.lastWhole.byName} file(s) taken by their Hebrew names: the lists gave none the Hebrew language code`);
  if (r.touched.length) {
    out.push('the last files a pass wrote or found right, as they are now:');
    // One line a file, also when two passes touched the same file.
    [...new Set(r.touched)].slice(0, 5).forEach((p, i) => {
      let line: string;
      const host = parts.hostPath(p);
      if (!host || parts.there(p.replace(/\/[^/]*$/, '')) !== true) line = 'its disk is not there now (or its place is not in the library)';
      else
        try {
          const c = countMarks(fs.readFileSync(host, 'utf8'));
          line = `${c.hebrew} Hebrew lines, ${c.onePair} with exactly one pair of marks, ${c.older} with an older mark${c.startPunct ? `, ${c.startPunct} with the end punctuation at the start` : ''}`;
        } catch {
          line = 'cannot be read now';
        }
      out.push(`  ${i + 1}: ${line}`);
    });
  }
  return out.join('\n');
}

/** The parts of a subtitle file's name Core knows, after the video's name: languages, what kind of subtitle, the ending. */
const NAME_LANGS = new Set('he heb hebrew iw en eng english und ar ara ru rus fr fre fra es spa de ger deu it ita pt por nl dut nld pl pol tr tur ro rum ron el gre ell hu hun cs cze ces sv swe da dan fi fin no nor zh chi zho ja jpn ko kor uk ukr bg bul hr hrv sr srp yi yid'.split(' '));
const NAME_KINDS = new Set(['sdh', 'hi', 'cc', 'forced', 'default']);
const SUB_FILE = /\.(srt|ass|ssa|vtt|sub|idx|sup)$/i;
/**
 * What follows the video's name in a subtitle file's name, with only the parts Core knows shown: a language's code,
 * sdh/hi/cc/forced/default, the ending, a number as `<n>`; anything else (a release group, a site, a person's name)
 * is `<other>`.
 */
const nameParts = (rest: string) =>
  rest
    .split('.')
    .map((x, i, all) => {
      const w = x.toLowerCase();
      if (i === 0 && x === '') return '';
      if (i === all.length - 1) return w;
      return NAME_LANGS.has(w) || NAME_KINDS.has(w) ? w : /^\d+$/.test(w) ? '<n>' : '<other>';
    })
    .join('.');

/**
 * For one title: the subtitle files beside its video, each by the part of its name AFTER the video's name (".he.srt",
 * ".und.srt", ".en.hi.srt": Plex reads a file's language from that part alone), and the subtitle streams Plex lists
 * for the title. So a case of "CineHarbor's window says Hebrew, the TV says Unknown" is answered by a report. Nothing
 * of a name is printed as it is: a file's name only by the parts Core knows, a stream's language only when it looks
 * like a code, its format only when it is short letters and digits, and of Plex's names for a stream (its own title,
 * the name Plex shows) only whether there is one.
 */
export function sidecarLines(
  videoFile: string,
  folderNames: string[],
  streams: { streamType?: number; languageCode?: string; languageTag?: string; codec?: string; displayTitle?: string; title?: string; key?: string; selected?: boolean }[],
): string[] {
  const base = path.basename(videoFile, path.extname(videoFile));
  const subs = folderNames.filter((n) => SUB_FILE.test(n));
  const mine = subs.filter((n) => n.startsWith(`${base}.`)).map((n) => nameParts(n.slice(base.length))).sort();
  const out = [`subtitle files beside the video, by what follows the video’s name: ${mine.length ? mine.map((m) => `"${m}"`).join(' · ') : 'none'}`];
  if (subs.length > mine.length) out.push(`other subtitle files in the folder: ${subs.length - mine.length} (another video’s, or a name that does not begin with this video’s)`);
  const listed = streams.filter((x) => x.streamType === 3);
  out.push(listed.length ? 'subtitle streams as Plex lists them:' : 'subtitle streams as Plex lists them: none');
  const code = (c: unknown) => (typeof c === 'string' && /^[a-z]{2,3}(-[A-Za-z0-9]{2,4})?$/.test(c) ? c : null);
  for (const x of listed) {
    const lang = code(x.languageCode) ?? code(x.languageTag) ?? (x.languageCode || x.languageTag ? '(not a code, not shown)' : '(none)');
    const codec = typeof x.codec === 'string' && /^[a-z0-9]{1,8}$/i.test(x.codec) ? x.codec.toLowerCase() : x.codec ? '(a format not shown)' : '?';
    out.push(`  language ${lang} · ${codec} · ${x.key ? 'a file' : 'inside the video'}${x.title ? ' · has a title of its own' : ''}${x.selected ? ' · chosen' : ''}`);
  }
  return out;
}

/**
 * The report's section: what plays now and the two titles watched last, each with `sidecarLines`. Only a folder in
 * the library, on a disk that is there, is listed (`roots`: the library's folders; `mounted` and `list` are the
 * Mac's side, which a test replaces).
 */
/** A subtitle's format, by what its text begins with and the type Plex says: srt, vtt, ass, ttml, or other. */
export function subtitleFormat(text: string, type: string): string {
  const t = text.replace(/^\uFEFF/, '').trimStart();
  if (/^WEBVTT/.test(t) || /vtt/.test(type)) return 'vtt';
  if (/^\[Script Info\]/i.test(t) || /ass|ssa/.test(type)) return 'ass';
  if (/^<\?xml|^<tt[\s>]/i.test(t) || /ttml|xml/.test(type)) return 'ttml';
  if (/^\d+\s*\r?\n\d{2}:\d{2}:\d{2},\d{3} -->/.test(t) || /srt|subrip/.test(type)) return 'srt';
  return 'other';
}

/**
 * The install's one client id for the subtitle probe: made once and kept (`plex.subcheckClient`), so Plex's list of
 * devices gets one row for it, not one per report. A kept value that is not one of ours is replaced.
 */
export function probeClientId(state: { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void }): string {
  const kept = state.get<string>('plex.subcheckClient');
  if (typeof kept === 'string' && /^cineharbor-subcheck-[0-9a-f-]{36}$/.test(kept)) return kept;
  const id = `cineharbor-subcheck-${crypto.randomUUID()}`;
  state.set('plex.subcheckClient', id);
  return id;
}

/** The report's two questions to Plex about a subtitle (`PlexClient.streamText`, `PlexClient.sidecarText`). */
export type SubtitleProbes = { served: (key: string) => Promise<SubtitleAnswer>; sidecar: (ratingKey: string) => Promise<SubtitleAnswer> };
/** One report probes at a time: a second one (a double tap, the download beside a send) asks Plex nothing. */
let probing = false;

/** A subtitle answer of Plex in counts: its Hebrew lines and their marks, or why it is not known. */
function answerCounts(got: SubtitleAnswer | { text: string } | null | undefined, withFormat: boolean): string {
  if (!got || 'refused' in got) return 'not known (Plex refused or did not answer)';
  if ('late' in got) return 'not known (Plex did not answer in time)';
  if ('tooBig' in got) return 'not read (over 5 MB)';
  // Lines of one cue may come joined (`\N` in ASS, `<br>` in TTML or WebVTT): each is counted as a line.
  const text = got.text.replace(/\\N|<br\s*\/?>/gi, '\n');
  if (!/-->|^Dialogue:|<p[\s>]/m.test(text)) return 'not known (Plex’s answer holds no subtitle lines)';
  const c = countServedMarks(text);
  return `${withFormat ? `format ${subtitleFormat(got.text, 'type' in got ? got.type : '')} · ` : ''}${c.hebrew} Hebrew lines · ${c.wrapped} with U+202B … U+202C · ${c.rlm} with U+200F · ${c.none} with no mark`;
}

/**
 * For what plays now, its chosen Hebrew subtitle file as Plex hands it on: as Plex's burning reads it, and as Plex
 * answers a client like the LG TV's Plex app that draws the subtitles itself (18 November 2026: the punctuation at
 * the wrong end, burned, then drawn by the TV itself). Only in a report the owner asks for (`probes`), one report
 * at a time. Counts only.
 */
async function probeLines(streamKey: string, ratingKey: string, probes: SubtitleProbes | null): Promise<string[]> {
  if (!probes) return ['   the chosen Hebrew subtitle as Plex hands it on: not asked (only in a report the owner asks for)'];
  if (probing) return ['   the chosen Hebrew subtitle as Plex hands it on: not asked (another report is asking Plex right now)'];
  probing = true;
  try {
    const served = await probes.served(streamKey).catch(() => null);
    const sidecar = await probes.sidecar(ratingKey).catch(() => null);
    return [
      `   the chosen Hebrew subtitle as Plex serves it (for burning): ${answerCounts(served, false)}`,
      `   the chosen Hebrew subtitle as Plex answers a client like the TV’s Plex app (sidecar; not proof of what the TV got): ${answerCounts(sidecar, true)}`,
    ];
  } finally {
    probing = false;
  }
}

export async function sidecarSection(
  raw: <T>(p: string) => Promise<T>,
  roots: string[],
  mounted: (dir: string) => boolean,
  list: (dir: string) => string[] = (dir) => fs.readdirSync(dir),
  read: (file: string) => string | null = (file) => (fs.statSync(file).size > 5 * 1024 * 1024 ? null : fs.readFileSync(file, 'utf8')),
  probes: SubtitleProbes | null = null,
): Promise<string> {
  type K = { ratingKey?: string | number };
  const [now, hist] = await Promise.all([
    raw<{ MediaContainer?: { Metadata?: K[] } }>('/status/sessions').catch(() => null),
    raw<{ MediaContainer?: { Metadata?: K[] } }>('/status/sessions/history/all?sort=viewedAt:desc&X-Plex-Container-Start=0&X-Plex-Container-Size=6').catch(() => null),
  ]);
  const keys = [...new Set([...(now?.MediaContainer?.Metadata ?? []), ...(hist?.MediaContainer?.Metadata ?? [])].map((x) => String(x.ratingKey ?? '')).filter((k) => /^\d+$/.test(k)))].slice(0, 3);
  // What plays now, by its key: Plex can list one title twice (Core's own entry for a TV it follows, and the TV's).
  const playing = new Set((now?.MediaContainer?.Metadata ?? []).map((x) => String(x.ratingKey ?? '')));
  if (!keys.length) return 'nothing plays, and Plex lists nothing watched lately';
  const out: string[] = [];
  for (const [i, key] of keys.entries()) {
    type Part = { file?: string; Stream?: Parameters<typeof sidecarLines>[2] };
    const m = await raw<{ MediaContainer?: { Metadata?: { type?: string; Media?: { Part?: Part[] }[] }[] } }>(`/library/metadata/${key}`).catch(() => null);
    const item = m?.MediaContainer?.Metadata?.[0];
    const part = item?.Media?.[0]?.Part?.[0];
    out.push(`${i + 1}. ${item?.type === 'episode' ? 'an episode' : item?.type === 'movie' ? 'a film' : 'a title'}${playing.has(key) ? ' (playing now)' : ''}`);
    if (!part?.file) {
      out.push('   Plex gave no file for it');
      continue;
    }
    // Only a folder in the library, on a disk that is there, is listed.
    let names: string[] | null = null;
    if (hostInLibrary(part.file, roots) && mounted(path.dirname(part.file)))
      try {
        names = list(path.dirname(part.file));
      } catch {
        names = null;
      }
    if (!names) out.push('   its folder was not listed (not in the library, its disk away, or unreadable)');
    for (const l of sidecarLines(part.file, names ?? [], part.Stream ?? [])) if (names || !l.startsWith('subtitle files')) out.push(`   ${l}`);
    // What plays now: does each Hebrew subtitle file beside it carry the marks (17 November 2026: the TV showed the
    // punctuation on the wrong side, and no report could say whether the file it read was marked)? Counts only.
    if (names && playing.has(key)) {
      const base = path.basename(part.file, path.extname(part.file));
      for (const n of names.filter((x) => x.startsWith(`${base}.`) && /\.srt$/i.test(x) && /\.(he|heb|hebrew|iw)\./i.test(`.${x.slice(base.length + 1)}`)).sort()) {
        let said: string;
        try {
          const text = read(path.join(path.dirname(part.file), n));
          if (text == null) said = 'not read (over 5 MB)';
          else {
            const c = countMarks(text);
            said = c.hebrew === 0 ? 'no Hebrew line' : `marked ${c.onePair === c.hebrew ? 'yes' : c.onePair === 0 ? 'no' : 'in part'} (${c.onePair} of ${c.hebrew} Hebrew lines${c.older ? `, ${c.older} with an older mark` : ''}${c.startPunct ? `, ${c.startPunct} with the end punctuation at the start` : ''})`;
          }
        } catch {
          said = 'could not be read';
        }
        out.push(`   its Hebrew subtitle "${nameParts(n.slice(base.length))}": ${said}`);
      }
    }
    // What plays now: the chosen Hebrew subtitle as Plex itself serves it, the way its conversion fetches it before
    // drawing it into the picture (18 November 2026: a marked file, burned by Plex, showed the punctuation at the wrong
    // end; are the marks still in what Plex reads?). Counts only; a stream of Plex's own address shape only.
    if (playing.has(key)) {
      const heb = (c: unknown) => typeof c === 'string' && /^(he|heb|iw)(-|$)/i.test(c);
      // Only a subtitle FILE (a stream of Plex's own address shape): for a track inside the video, Plex would read
      // through the very file that plays, on its disk.
      const chosen = (part.Stream ?? []).find((x) => x.streamType === 3 && x.selected && (heb(x.languageCode) || heb(x.languageTag)) && typeof x.key === 'string' && /^\/library\/streams\/\d+$/.test(x.key));
      if (chosen?.key) out.push(...(await probeLines(chosen.key, key, probes)));
    }
  }
  return out.join('\n');
}

// A path starts at a "/" that follows the start, a space, a quote, a bracket, "=", ":", ",", ";", "|", "<" or ">" (not
// the "//" of a web address), or at a "file://" address in any letter case, and runs to the end of its line, whatever
// it holds (a folder's name can have an apostrophe or a quote): it is replaced by `<path>`.
const noPath = (w: string) => w.replace(/(^|[\s'"([{=:,;|<>])\/(?!\/)[^\n]*|file:\/\/[^\n]*/gim, '$1<path>');

/**
 * The subtitle engine's jobs, one line each (the last 30). The engine names some jobs by a file's path (`Syncing <path>`
 * and `Synced <path>` for a re-time, subtitles/sync.py; `Extracted <path>` and the failures of an extraction,
 * subtitles/embedded.py): the path is replaced in EVERY job's name as the translations' section replaces one. Titles in
 * names (`Downloaded missing subtitles for <title>`) are kept as before.
 */
export function bazarrJobLines(jobs: { job_id: number; job_name: string; status: string; last_run_time?: string | null; progress_value?: number | null; progress_max?: number | null; progress_message?: string | null }[]): string {
  return jobs
    .slice(-30)
    .map((j) => {
      const name = noPath(j.job_name);
      return `#${j.job_id} ${j.status} ${j.last_run_time ?? ''} ${j.progress_value ?? 0}/${j.progress_max ?? 0} ${name}${j.progress_message ? ` — ${j.progress_message.slice(0, 200)}` : ''}`;
    })
    .join('\n');
}

/**
 * The translations into Hebrew asked from here (the record routes/subtitles.ts keeps: CineHarbor's own line), by item
 * kind and id: the phase (queued, extracting, sending, started, done, failed), what the engine said last, how many times
 * the request was sent, the reason of a failure with the engine's own words, and the times. It holds no title and no
 * page; the engine's words can name the film's files, so from a "/" that begins a path (after the start, a space, a
 * quote, a bracket, "=" or ":", and not a web address's "//") to the end of that line is replaced by `<path>`. What it
 * can still hold: a title the engine names without a path. Core's own words for a failed extraction hold no path (9.14).
 */
export function translationsSection(state: { get: <T>(key: string) => T | null }, now = Date.now()): string {
  type T = {
    phase?: string; seen?: string; progress?: number | null; jobId?: number | null; sends?: number; reason?: string; codec?: string | null; words?: string; askedAt?: number; phaseAt?: number; waitFrom?: number; endedAt?: number;
    lost?: number; failedUnder?: number;
    tracks?: { image?: number; text?: number; other?: number; codecs?: string[]; failed?: boolean };
    enSearch?: { state?: string; at?: number; tries?: number; provider?: string; found?: number; words?: string };
  };
  // Format and site names are short plain words; anything else stored there is not printed.
  const plainName = (x: unknown) => (typeof x === 'string' && /^[a-z0-9_.-]{1,40}$/i.test(x) ? x : '?');
  /** The real cause, under the row: the English tracks inside the video, the search of the sites for English, the losses. */
  const causes = (e: T) => {
    const out: string[] = [];
    const t = e.tracks;
    if (t?.failed) out.push('the English tracks inside the video could not be looked at');
    else if (t) out.push(t.image && !t.text && !t.other ? `all ${t.image} English tracks inside the video are pictures (${(t.codecs ?? []).map(plainName).join(', ')}), not text` : `English tracks inside the video: ${t.image ?? 0} picture(s), ${t.text ?? 0} text, ${t.other ?? 0} other (${(t.codecs ?? []).map(plainName).join(', ') || 'none'})`);
    const s = e.enSearch;
    if (s) {
      const what = s.state === 'got' ? `downloaded from ${plainName(s.provider)}` : s.state === 'none' ? `none found (${s.found ?? 0} result(s) in other languages)` : s.state === 'resting' ? 'every site rests (its daily limit, or its own trouble)' : s.state === 'out' ? 'begun, no end written' : `failed${s.words ? `: ${noPath(s.words).slice(0, 200)}` : ''}`;
      out.push(`English searched on the sites: ${what}, at ${at(s.at)}${s.tries && s.tries > 1 ? `, begun ${s.tries} times` : ''}`);
    }
    if (e.lost) out.push(`counted lost by the engine ${e.lost} time(s)${e.failedUnder ? `, ${e.failedUnder} of them with a failed job under its number` : ''}`);
    return out.map((l) => `\n   ${l}`).join('');
  };
  const rec = state.get<Record<string, T>>('subtitles.translations') ?? {};
  const at = (t?: number) => (t ? new Date(t).toISOString() : '?');
  const rows = Object.entries(rec)
    .filter(([, e]) => e && typeof e === 'object')
    .sort(([, a], [, b]) => (b.askedAt ?? 0) - (a.askedAt ?? 0))
    .map(([k, e]) => {
      const sent = e.sends && e.sends > 1 ? `sent ${e.sends} times` : null;
      const what =
        e.phase === 'failed'
          ? ` (${[e.reason, e.codec].filter(Boolean).join(', ')})`
          : e.phase === 'started'
            ? ` (${[e.seen ?? 'not seen yet', e.progress != null ? `${e.progress}%` : null, e.jobId != null ? `job ${e.jobId}` : null, sent].filter(Boolean).join(', ')})`
            : e.phase === 'queued'
              ? ` (waiting in the line since ${at(e.waitFrom ?? e.phaseAt)})`
              : e.phase === 'sending' && sent
                ? ` (${sent})`
                : '';
      const ended = e.endedAt ? `, ended ${at(e.endedAt)}` : `, ${e.phase} for ${Math.round((now - (e.phaseAt ?? now)) / 60_000)} min`;
      return `${k} ${e.phase}${what} asked ${at(e.askedAt)}${ended}${causes(e)}${e.words ? `\n   ${noPath(e.words).slice(0, 300)}` : ''}`;
    });
  return rows.length ? rows.join('\n') : 'none';
}

/**
 * The readings of films' built-in English picture subtitles (routes/subocr.ts, docs 9.27): per reading its phase, who
 * asked, the track, the counts (pictures, lines read, words mended, words in no list), the reader's time and its end.
 * Counts and codes only: no path; Core's own words, with any path left out.
 */
export function ocrSection(state: { get: <T>(key: string) => T | null }, now = Date.now()): string {
  type O = import('../engines/subocr.ts').OcrEntry;
  const rec = state.get<Record<string, O>>('subtitles.ocr') ?? {};
  const at = (t?: number) => (t ? new Date(t).toISOString() : '?');
  const rows = Object.entries(rec)
    .filter(([, e]) => e && typeof e === 'object')
    .sort(([, a], [, b]) => (b.askedAt ?? 0) - (a.askedAt ?? 0))
    .map(([k, e]) => {
      const c = e.counts;
      const what = [
        `asked ${at(e.askedAt)} ${e.by === 'hand' ? 'by a tap' : e.by === 'flight' ? 'for an offline copy' : 'by a translation'}`,
        e.lang === 'he' ? 'Hebrew pictures' : null,
        e.track != null ? `track 0:${e.track}` : null,
        e.images ? `${e.read ?? 0}/${e.images} pictures read` : null,
        e.ranMs ? `the reader ${Math.round(e.ranMs / 1000)} s` : null,
        e.cuts ? `cut ${e.cuts} time(s) by a restart` : null,
        e.held ? `waits: ${e.held}` : null,
        e.endedAt ? `ended ${at(e.endedAt)}` : `${e.phase} for ${Math.round((now - (e.phaseAt ?? now)) / 60_000)} min`,
      ].filter(Boolean);
      const counts = c ? `\n   ${c.images} pictures (${c.empty} with no text), ${c.cues} subtitles, ${c.lines} lines read; ${c.words} words, ${c.fixed} mended by the clean-up, ${c.unknown} in no word list; ${c.dropped} sound notes or marks left out` : '';
      const end = e.phase === 'handed' ? (e.lang === 'he' ? `\n   the Hebrew file: ${e.handed === 'hebrew_read' ? 'written beside the film (nothing to translate)' : (e.handed ?? '?')}` : `\n   handed to the translation: ${e.handed ?? '?'}`) : e.phase === 'failed' ? `\n   failed: ${e.reason ?? '?'}${e.words ? ` — ${noPath(e.words).slice(0, 300)}` : ''}` : '';
      return `${k} ${e.phase} (${what.join(', ')})${counts}${end}`;
    });
  // The reader's last self-test (its image, its version and "Hello" read back), or why it failed.
  const r = state.get<{ at?: number; image?: string; ok?: boolean; words?: string }>('subtitles.ocrReader');
  const reader = r ? `reader self-test: ${r.ok ? 'passed' : 'failed'} ${at(r.at)} (${r.image ?? '?'}): ${noPath(r.words ?? '').slice(0, 500)}` : 'reader self-test: not run yet';
  return [reader, ...rows].join('\n');
}

/**
 * English sound by default (plex/sound.ts), for the system log: the switch, what the last pass found (each count on
 * its own), the files noted not ready, the last ten changes. Counts and languages only: no title and no path. A
 * failure is printed only as the pass keeps it, a step and a kind ("the finding in Plex: HTTP 500"); any other text
 * stored there (a record from before) is not printed.
 */
export function soundSection(state: { get: <T>(key: string) => T | null }, enabled: boolean, now = Date.now(), plexConnected = true): string {
  type P = { running?: { since: number; kind: string } | null; wholeEndedAt?: number; wholeTriedAt?: number; last?: { kind: string; startedAt: number; endedAt: number; ended: string; error?: string } & Partial<PassCounts> };
  const p = state.get<P>('plex.soundPass') ?? {};
  const c = state.get<{ count?: number; recent?: { at: number; from: string; kind: string | null; versions?: number }[] }>('plex.soundChanges') ?? {};
  const parts = Object.values(state.get<Record<string, number>>('plex.soundJudged') ?? {});
  const files = Object.values(state.get<Record<string, number>>('plex.soundFiles') ?? {});
  const notes = Object.values(state.get<Record<string, { why?: string }>>('plex.soundNotReady') ?? {});
  const at = (t?: number) => (t ? new Date(t).toISOString() : 'never');
  const said = (e: string) => (/^[A-Za-z' ]+: (HTTP \d{3}|timeout|no answer|not a list|not saved)$/.test(e) ? e : '(not said)');
  const l = p.last;
  const why = (w: string) => notes.filter((n) => n?.why === w).length;
  return [
    `Setting: ${enabled ? 'on' : 'off'}${enabled && !plexConnected ? ' (Plex is not connected: nothing is looked at)' : ''}`,
    `Pass now: ${p.running ? `looking at ${p.running.kind === 'whole' ? 'the whole library' : 'new files'} since ${at(p.running.since)} (${Math.round((now - p.running.since) / 60_000)} min)` : 'idle'}`,
    `The last whole look ended: ${at(p.wholeEndedAt)}; the last one tried: ${at(p.wholeTriedAt)}`,
    l ? `The last look (${l.kind === 'whole' ? 'the whole library' : 'new files'}, ${at(l.startedAt)} to ${at(l.endedAt)}, ended: ${l.ended}${l.error ? ` — ${said(l.error)}` : ''}): ${countsLine(l)}` : 'The last look: none yet',
    `Judged so far: ${files.length} engine file(s); ${parts.length} Plex file(s), of them ${parts.filter((x) => x !== 0).length} set to English and ${parts.filter((x) => x === 0).length} left alone`,
    `Noted not ready (looked at again once a day): ${notes.length} — ${why('notFound')} not found in Plex, ${why('noTracks')} with tracks not read, ${why('noMark')} with no selected mark, ${why('held')} held by another version`,
    `Set to English in all: ${c.count ?? 0}`,
    'The last changes:',
    ...((c.recent ?? []).length
      ? (c.recent ?? []).map((r) => `  ${at(r.at)} from ${r.from}, ${r.kind === 'film' ? 'a film' : r.kind === 'episode' ? 'an episode' : 'kind not known'}${(r.versions ?? 1) > 1 ? ` (an item with ${r.versions} versions)` : ''}`)
      : ['  none']),
  ].join('\n');
}

/**
 * Viewing mode, for the system log: its State now line, its stored records (no names in them), qBittorrent's
 * slow mode and values read live (whether they are the owner's or viewing's), and what the Plex step stopped.
 */
export async function viewingSection(d: {
  state: Pick<import('../discovery/candidates.ts').StateStore, 'get'>;
  settings: SettingsStore;
  qbit: () => Pick<import('../engines/qbittorrent.ts').QbitClient, 'preferences' | 'speedLimitsMode'>;
  stopped: { jobs: number; tasks: number };
  engines?: { phase: string };
  holds?: string[];
}): Promise<string> {
  const { stateNow, formatStateNow } = await import('./statenow.ts');
  const { viewingSettings } = await import('../settings.ts');
  const view = viewingSettings(d.settings);
  const line = stateNow({ now: Date.now(), get: (k) => d.state.get(k), holds: d.holds ?? [], engines: d.engines ?? { phase: 'unknown' }, viewingEnabled: view.enabled, uptimeS: process.uptime() }).filter((l) => l.machine === 'Viewing mode');
  // The plays watched for freezing are keyed by a player's id and the item it plays: only how many.
  const v = d.state.get<{ frozen?: Record<string, unknown> }>('viewing.state');
  let live: string;
  try {
    const q = d.qbit();
    const [mode, p] = await Promise.all([q.speedLimitsMode(), q.preferences()]);
    live = `${mode} · ${['alt_up_limit', 'alt_dl_limit', 'scheduler_enabled', 'up_limit', 'dl_limit'].map((k) => `${k}=${p[k]}`).join(' · ')}`;
  } catch (err) {
    live = `(not readable: ${err instanceof Error ? err.message : String(err)})`;
  }
  return [
    formatStateNow(line).split('\n').slice(0, -2).join('\n'),
    '',
    `Settings: ${JSON.stringify(view)}`,
    `qBittorrent's slow mode now: ${live}`,
    `Stopped during viewings since CineHarbor started: ${d.stopped.jobs} Plex job(s), ${d.stopped.tasks} nightly task(s)`,
    `viewing.slow = ${json(d.state.get('viewing.slow'))}`,
    `viewing.state = ${json(v ? { ...v, frozen: Object.keys(v.frozen ?? {}).length } : v)}`,
    // Ids, kinds and counts only: a waiting move keeps its items by number, never by title.
    `viewing.after = ${json(d.state.get('viewing.after'))}`,
    `viewing.afterDone = ${json(d.state.get('viewing.afterDone'))}`,
  ].join('\n');
}

/**
 * The one-episode jobs of season packs, for the system log: their State now line, then one line a job — the episode,
 * how old the job is, what it waits for, whether its pack downloads whole, marked (being let go) or replaced, and the
 * release's name. Never the torrent's hash or tracker.
 */
export async function seasonPacksSection(d: { state: Pick<import('../discovery/candidates.ts').StateStore, 'get'>; engines?: { phase: string }; holds?: string[] }): Promise<string> {
  const { stateNow, formatStateNow } = await import('./statenow.ts');
  const jobs = d.state.get<import('../engines/partialpack.ts').PartialJob[]>('packs.partial') ?? [];
  if (!jobs.length) return '(no one-episode job)';
  const line = stateNow({ now: Date.now(), get: (k) => d.state.get(k), holds: d.holds ?? [], engines: d.engines ?? { phase: 'unknown' }, uptimeS: process.uptime() }).filter((l) => l.machine === 'Season packs');
  const ep = (n: number) => String(n).padStart(2, '0');
  const rows = jobs.map((j) => {
    const waits = j.releasing ? 'being let go' : !j.hash ? 'waits for the torrent' : !j.selected ? 'waits for the files' : j.imported ? 'in the library' : 'waits for the import';
    return [
      `S${ep(j.season)}E${ep(j.episode)}`,
      `${((Date.now() - j.at) / 86_400_000).toFixed(1)} days`,
      waits,
      `downloads whole: ${j.whole === true ? 'yes' : j.whole === false ? 'no' : 'not known yet'}`,
      ...(j.releasing ? ['marked'] : []),
      ...(j.replacedBy ? ['replaced'] : []),
      j.title,
    ].join(' · ');
  });
  return [formatStateNow(line).split('\n').slice(0, -2).join('\n'), '', ...rows].join('\n');
}

export async function buildDiagnostics(d: DiagnosticsDeps): Promise<string> {
  const out: string[] = [];
  const section = (title: string) => out.push('', `==================== ${title} ====================`);
  // Each section gets at most 45 seconds (one that limits its own questions says its own): one stuck engine must
  // not stop the whole report from being sent.
  // And the whole report at most 4 minutes: once over, the remaining sections are skipped (a busy disk
  // could otherwise make dozens of sections each wait their 45 seconds).
  const started = Date.now();
  const BUDGET_MS = d.budgetMs ?? 4 * 60_000;
  /** The sections left out because the report's time was up: named at the top, so nobody has to look for them. */
  const skipped: string[] = [];
  const step = async (title: string, fn: () => Promise<unknown> | unknown, limitMs = 45_000) => {
    section(title);
    const t0 = Date.now();
    const left = BUDGET_MS - (t0 - started);
    if (left <= 0) {
      out.push('(skipped: the report took too long)');
      skipped.push(title.replace(/ \(.*$/, ''));
      return;
    }
    try {
      let timer: NodeJS.Timeout | undefined;
      const r = await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(left < limitMs ? 'report_time_budget' : `section_timeout_${limitMs / 1000}s`)), Math.min(limitMs, left)))),
      ]).finally(() => clearTimeout(timer));
      if (Date.now() - t0 > 15_000) out.push(`(slow: ${Math.round((Date.now() - t0) / 1000)}s)`);
      if (r !== undefined) out.push(typeof r === 'string' ? r : json(r));
    } catch (err) {
      out.push(`(failed: ${err instanceof Error ? err.message : String(err)})`);
    }
  };

  out.push(`CineHarbor diagnostics — version ${VERSION} — ${new Date().toISOString()}`);

  // What the engines' host says of itself is asked before anything else, with its own limits (each question ten
  // seconds, the whole 25), and printed as the second section. When the host is the trouble every later section is
  // slow, and on Nov 16 the report's time was up before this one: the one section that says what is busy inside it.
  // Asked first, it is never among the skipped.
  const HOST_MS = 25_000;
  let hostTimer: NodeJS.Timeout | undefined;
  const hostSaid: string = await Promise.race([
    Promise.resolve()
      .then(
        () =>
          (d.host ??
            (async () => (await import('./hostreport.ts')).hostLines({ clean: (t) => redact(t, []) })))(),
      )
      .then((l) => l.join('\n')),
    new Promise<string>((resolve) => (hostTimer = setTimeout(() => resolve(`(failed: section_timeout_${HOST_MS / 1000}s)`), HOST_MS))),
  ])
    .catch((err) => `(failed: ${err instanceof Error ? err.message : String(err)})`)
    .finally(() => clearTimeout(hostTimer));

  // First, what every state machine says right now: most questions about a report start here.
  await step('State now (one line per state machine; "!!" marks what should never be true)', async () => {
    if (!d.state) return '(no state store)';
    const { readStateNow, formatStateNow } = await import('./statenow.ts');
    return formatStateNow(await readStateNow({ state: d.state, stack: d.stack, updater: d.updater, organizer: d.organizer, settings: d.settings, secrets: d.secrets, erase: d.erase, silent: d.silent, kept: d.kept, keptDisk: d.keptDisk, storedUnderOther: () => {
      const r = d.state?.get<{ phase?: string; fromMount?: string; toMount?: string }>('disks.rename');
      const other = r?.phase === 'done' ? r.fromMount : r?.phase === 'undone' ? r.toMount : null;
      return other && d.db ? storedPathCounts(d.db, other).reduce((n, x) => n + x.starts, 0) : null;
    } }));
  });

  section(`Engines' host (${(await import('../stack/hosts.ts')).HOSTS[(await import('../stack/hosts.ts')).chosenHostId()].name})`);
  out.push(hostSaid);

  await step('System', () => ({
    os: `${os.type()} ${os.release()} ${os.arch()}`,
    node: process.version,
    cpus: os.cpus().length,
    memory: `${gb(os.freemem())} free of ${gb(os.totalmem())}`,
    coreUptime: `${Math.round(process.uptime() / 60)} min`,
    systemUptime: `${Math.round(os.uptime() / 3600)} h`,
    coreMemory: mb(process.memoryUsage().rss),
  }));

  await step('Settings', () => d.settings.get());
  await step('Secrets (set / not set only)', () =>
    Object.fromEntries(Object.entries(d.secrets.get()).map(([k, v]) => [k, v ? 'set' : 'not set'])),
  );
  await step('Disk', () => {
    const root = d.settings.get().libraryRoot;
    if (!root) return 'library not set';
    const free = freeBytes(root);
    const samples = d.state ? diskSamples(d.state) : [];
    const g = diskGrowth(samples);
    return {
      libraryRoot: root,
      exists: fs.existsSync(root),
      free: free == null ? 'unknown' : gb(free),
      growth: g ? { perDay: gb(g.perDay), overDays: +g.spanDays.toFixed(1), daysLeft: g.daysLeft == null ? null : Math.round(g.daysLeft) } : 'not enough data yet',
      samples: samples.filter((_, i, a) => i % 6 === 0 || i === a.length - 1).slice(-40).map((x) => `${new Date(x.at).toISOString().slice(0, 16)} ${gb(x.free)}`),
    };
  });
  // All disks the Mac sees (library disks among them): format, size, free, whether really connected.
  await step('Disks', async () => {
    const { listDisks, volumeMounted } = await import('./disks.ts');
    const st = d.settings.get();
    const roots = [st.libraryRoot, ...(st.libraryDisks ?? []).map((x) => x.root)].filter((x): x is string => !!x);
    const disks = await listDisks();
    return [
      ...disks.map((x) => {
        const lib = roots.find((r) => r === x.mountPoint || r.startsWith(`${x.mountPoint}/`));
        return `${x.name} (${x.mountPoint}) ${x.fsType ?? '?'}${x.readOnly ? ' read-only' : ''} · ${gb(x.sizeBytes)} total · ${gb(x.usedBytes)} used · ${gb(x.availableBytes)} free${lib ? ` · LIBRARY ${lib === st.libraryRoot ? 'main' : 'extra'}: ${lib}` : ''}`;
      }),
      ...roots.filter((r) => !volumeMounted(r)).map((r) => `NOT CONNECTED: ${r}`),
      // Whether what tells each library disk apart holds still on the owner's disks (StackManager.devOf); a failure here
      // does not take the disks' lines with it.
      ...(() => {
        try {
          return identityLines(d.stack.lookReport());
        } catch (err) {
          return [`What tells the library disks apart: could not be read (${String(err instanceof Error ? err.message : err).split('\n')[0]})`];
        }
      })(),
      ...(await (async () => {
        const { indexingStates, reportLine } = await import('./spotlight.ts');
        return (await indexingStates().catch(() => [])).map(reportLine);
      })()),
    ].join('\n');
  });
  // How each disk is connected, in every report (a cable changed, or a disk fallen back to USB 2 = 480 Mb/s,
  // which caps it at ~40 MB/s): the chip each port is on, speeds, power, firmware; never a serial number.
  await step('USB connections', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const sh = promisify(execFile);
    const tree = async (type: string) => (await sh('system_profiler', [type], { timeout: 20_000, maxBuffer: 8 << 20 }).catch((e: { stdout?: string }) => ({ stdout: e.stdout ?? '' }))).stdout;
    return usbLines([await tree('SPUSBHostDataType'), await tree('SPUSBDataType')].join('\n')) || '(none found)';
  });
  // Disk health, step 1: what the kernel's counters say of each disk, and when each was attached, by role only
  // (system/diskcounters.ts; from memory and Core's own tables, nothing is asked here).
  await step('Disk health — the kernel\'s counters as read (figures and device numbers only)', async () => (await import('./diskcounters.ts')).diskCounters.instance?.countersSection() ?? '(not running: not a Mac)');
  await step('Disk health — attach history and hourly sums (per disk by role; figures only)', async () => (await import('./diskcounters.ts')).diskCounters.instance?.historySection() ?? '(not running: not a Mac)');
  // What decides whether the Mac comes back by itself after a power cut, and whether it puts disks to sleep.
  const shOut = async (cmd: string, args: string[]) => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    return promisify(execFile)(cmd, args, { timeout: 10_000 });
  };
  await step('Mac model', async () => (await shOut('sysctl', ['-n', 'hw.model'])).stdout.trim());
  await step('Power settings (pmset)', async () => pmsetLines((await shOut('pmset', ['-g'])).stdout) || '(none of disksleep, sleep, autorestart, lowpowermode, powernap listed)');
  // What each disk Core works with is, by its role only (the library's, a copy's two ends, a disk waiting for its erase):
  // model, connection, S.M.A.R.T., format, size; and the Mac's disk sleep (system/diskwhat.ts). Asked by volume id,
  // never by a path. Never a name, a path or a serial.
  await step('Library disks — what they are', async () => {
    const st = d.settings.get();
    const { rolesNow } = await import('./diskwatchseam.ts');
    const filed = d.stack.rememberedDisks();
    const roles = rolesNow({ stack: { rememberedDisks: () => filed }, settings: d.settings, state: d.state ?? { get: () => null } });
    const unfiled = [
      ...(st.libraryRoot && !filed.some((x) => !x.extra) ? ['Main'] : []),
      ...(st.libraryDisks ?? []).flatMap((x, i) => (filed.some((f) => f.extra && f.root === x.root) ? [] : [`disk ${i + 2}`])),
    ];
    return (await (await import('./diskwhat.ts')).diskWhatLines(roles, { unfiled })).join('\n');
  });
  await step('Automatic login and FileVault', async () => {
    const login = autoLoginWord(await shOut('defaults', ['read', '/Library/Preferences/com.apple.loginwindow', 'autoLoginUser']).catch((e: { stdout?: string; stderr?: string }) => ({ stdout: e.stdout ?? '', stderr: e.stderr ?? '' })));
    // Only one of four words: the tool's own answer can name a user.
    const vault = fileVaultWord(await shOut('fdesetup', ['status']).then((r) => r.stdout, () => ''));
    return [`automatic login: ${login}`, vault].join('\n');
  });
  // The external disks as the Mac lists them (mounted or not), and per partition the keys the "Connect" list
  // reads (system/disks.ts): so the real shape can be compared with what the code expects. The partition lines
  // print what was gathered after 30 seconds, within the section's 45.
  await step('External disks as the Mac lists them', async () => {
    const text = await shOut('diskutil', ['list', 'external']).then((r) => r.stdout.trim(), () => '(diskutil list external: no answer)');
    return [text, '', ...(await partitionLines(undefined, 30_000))].join('\n');
  });
  // The three lists the Connect list could be read from, reduced, so the next round can rule on real answers: each
  // a section of its own (20 seconds at most), so that one slow list cannot take the others with it.
  for (const args of MAC_DISK_LISTS) {
    await step(`External disks: diskutil ${args.join(' ')} (reduced)`, async () => {
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const out = await promisify(execFile)('diskutil', args, { timeout: 20_000, maxBuffer: 4 << 20 }).then((r) => r.stdout, () => null);
      return out === null ? '(did not answer)' : reducedPlist(out);
    });
  }
  // What the erase of a disk from the app will rest on, read on the owner's real disks before any erase is written
  // (`eraseRestsOnLines`). Its questions come one after another, each with its own limit, 60 seconds in all and
  // never past the report's own time: so the section's limit is a little above the 45 seconds of the others.
  await step(
    'What an erase would rest on (questions only: nothing on any disk is changed)',
    async () => {
      const st = d.settings.get();
      const roots = [st.libraryRoot, ...(st.libraryDisks ?? []).map((x) => x.root)].filter((x): x is string => !!x);
      return (await eraseRestsOnLines(roots, undefined, Math.min(60_000, BUDGET_MS - (Date.now() - started) - 5_000))).join('\n');
    },
    65_000,
  );
  // The disk erase: its record, the ten before it and the notes — what only a real erase can show (`diskEraseLines`).
  await step('Disk erase (the last erase, as stored; nothing is asked of any disk)', async () =>
    diskEraseLines((k) => d.state?.get(k) ?? null, d.erase ? await d.erase.bootNow().catch(() => null) : null, d.erase?.running() ?? false).join('\n'),
  );
  // What uses the CPU: the Mac's busiest processes, each engine container, and inside the busy ones.
  // A disk that stops answering (USB trouble, a failing disk) shows up in the kernel's log.
  // The log watch's two sections (system/disklog.ts): what it read, by sender and by kind, and the two certain signs.
  // Never a line of the log, never a name: roles, device numbers, counts and times. The old two-hour search runs once,
  // count only, through the watch's own lane at background priority, never while somebody watches; a cut or failed
  // search says "not known", never "none".
  let diskLogSigns = '';
  await step('Disk errors (macOS log)', async () => {
    const { diskLog, diskLogStart } = await import('./disklog.ts');
    const w = diskLog.instance;
    if (!w) {
      diskLogSigns = `(not running: ${process.platform !== 'darwin' ? 'not a Mac' : (diskLogStart.error ?? 'not started')})`;
      return diskLogSigns;
    }
    const r = await w.report(d.diskLogOld ? { oldSearch: d.diskLogOld } : {});
    diskLogSigns = r.signs;
    return r.errors;
  });
  await step('Disk health — signs (the two certain signs; roles only)', () => diskLogSigns || '(not built: the section above did not end)');
  await step('Library disk move', () => d.state?.get('migrate') ?? { phase: 'idle' });
  // The move to a new Mac: the preparation, the manifest's counts and the checks after it (missing private site torrents by name).
  await step('Move to a new Mac', async () => (d.state ? (await import('./movelines.ts')).moveSection((k) => d.state!.get(k)) : '(no state store)'));
  // Core's own move-all (and its cancel): one title at a time, copied on the Mac (system/moveall.ts).
  await step('Plex folders on a disk that is gone (counts only)', async () => {
    const g = await import('../plex/gonefolders.ts');
    return g.goneFoldersSection(g.goneFolders.instance, () => d.state?.get<import('../plex/gonefolders.ts').GoneRecord>(g.KEY) ?? null);
  });
  await step('Library disks — move-all (one title at a time)', async () => (await import('./moveall.ts')).moveAllSection(d.state?.get('disks.moveAll') ?? null));
  // Where new titles go: the setting and the last ten automatic choices, by disk slug only (system/placement.ts).
  await step('Library disks — where new titles go', async () => {
    const p = await import('./placement.ts');
    const { diskLabel } = await import('./playstarts.ts');
    const extra = (d.settings.get().libraryDisks ?? []).map((x) => ({ slug: x.slug, root: x.root }));
    // Stage (b)'s choices (docs 6.25), last 50, each disk by the report's own label (L6).
    const log = d.state?.get<import('./placement.ts').PlaceLogEntry[]>(p.PLACE_LOG_KEY) ?? [];
    const b = log.slice(-50).map((e) => `Placement: ${p.placeLogLine(e, (slug) => diskLabel(slug, { extra }))}`);
    return [p.placementSection(d.settings.get().newItemsDisk ?? 'main', d.state?.get<import('./placement.ts').PlacementRecord>(p.PLACEMENT_KEY) ?? null), ...b].join('\n');
  });
  // A running copy: which rsync, what it is doing (building the file list or copying, which file), and
  // how fast each disk reads/writes right now.
  // Its own section (one slow command elsewhere must not lose it): every disk's speed right now.
  await step('Disk speed now (all disks: KB per transfer, transfers/s, MB/s)', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const names = (await run('diskutil', ['list'], { timeout: 8_000 }).then((r) => r.stdout, () => ''))
      .split('\n')
      .filter((l) => /^\/dev\/disk\d+ \(external|^\/dev\/disk\d+ \(internal, physical/.test(l))
      .join('\n');
    const { IOSTAT_NOW } = await import('./diskcounters.ts');
    const io = await run('iostat', IOSTAT_NOW.args, IOSTAT_NOW.options).then((r) => r.stdout, (e: { stdout?: string }) => e.stdout ?? '');
    return [io.trim(), '', names].join('\n');
  });
  await step('Library disk move — copy now', async () => {
    const m = d.state?.get<{ phase?: string; pid?: number; sourceDevice?: string; targetDevice?: string; source?: string; target?: string }>('migrate');
    if (!m?.pid) {
      // Core's own move-all copies one file at a time with rsync: which title, and the rsync running now.
      const q = d.state?.get<{ stage?: string; titles?: { kind: string; title: string; phase: string }[] }>('disks.moveAll');
      const cur = q && q.stage !== 'done' ? q.titles?.find((t) => t.phase === 'copying') : undefined;
      if (!cur) return 'no copy running';
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const ps = await promisify(execFile)('ps', ['-A', '-o', 'pid,stat,pcpu,etime,command'], { timeout: 8_000 }).then((r) => r.stdout, () => '');
      const procs = ps.split('\n').filter((l) => /rsync/.test(l) && !/ps -A/.test(l)).map((l) => l.slice(0, 300));
      return [`move-all copying ${cur.kind} "${cur.title}"`, ...(procs.length ? procs : ['(no rsync seen just now: between two files)'])].join('\n');
    }
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const sh = promisify(execFile);
    const out = async (cmd: string, args: string[]) => (await sh(cmd, args, { timeout: 8_000 }).catch((e: { stdout?: string; stderr?: string }) => ({ stdout: `${e.stdout ?? ''}${e.stderr ?? ''}` }))).stdout.trim();
    const disk = (dev?: string) => dev?.replace('/dev/', '').replace(/s\d+$/, '');
    // First (it never waits on a busy disk): how fast every disk reads/writes right now.
    const io = await out('iostat', ['-d', '-c', '3', '-w', '1']);
    const version = (await out('rsync', ['--version'])).split('\n')[0];
    const procs = (await out('ps', ['-A', '-o', 'pid,ppid,stat,pcpu,etime,command'])).split('\n').filter((l) => /rsync/.test(l) && !/ps -A/.test(l)).join('\n');
    const pids = procs.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((x) => /^\d+$/.test(x));
    const files: string[] = [];
    for (const pid of pids) {
      const names = (await out('lsof', ['-p', pid, '-Fn'])).split('\n').filter((l) => l.startsWith('n') && (l.includes(m.source ?? '@') || l.includes(m.target ?? '@'))).map((l) => l.slice(1));
      files.push(...names.slice(-3));
    }
    // Who else has files open on the two disks (something reading the old disk competes with the copy).
    const others: string[] = [];
    for (const vol of [m.source, m.target].filter((x): x is string => !!x)) {
      const rows = (await sh('lsof', ['-n', '-w', '-b', '-P', vol], { timeout: 8_000 }).then((r) => r.stdout, (e: { stdout?: string }) => e.stdout ?? '')).split('\n').slice(1);
      const by = new Map<string, { n: number; file: string }>();
      for (const r of rows) {
        const cols = r.trim().split(/\s+/);
        const key = `${cols[0]} (pid ${cols[1]})`;
        if (!cols[1] || pids.includes(cols[1])) continue;
        const e = by.get(key) ?? { n: 0, file: '' };
        e.n++;
        e.file = cols.slice(8).join(' ') || e.file;
        by.set(key, e);
      }
      others.push(`${vol}:`, ...([...by].sort((a, b) => b[1].n - a[1].n).slice(0, 12).map(([k, e]) => `  ${k}: ${e.n} open, e.g. ${e.file.slice(0, 140)}`)));
      if (!by.size) others.push('  (nothing else)');
      // The system's own programs (Spotlight, a disk check) cannot be seen from here.
      others.push("  (only this Mac user's programs can be seen)");
    }
    return [`rsync: ${version}`, '', '(USB connections: in their own section)', '', 'processes:', procs, '', 'open files:', ...(files.length ? files : ['(none — still listing files, or between files)']), '', 'other programs using the disks:', ...others, '', 'disk speed now (KB/t, transfers/s, MB/s):', io].join('\n');
  });
  // Programs started inside the engines' containers, and the VPN container's own health checks: each start is a chance
  // for the engines' host to stall (about once a day on the owner's Mac). Before the processor section, which starts
  // its own (one per engine). Counted since Core started, in memory.
  await step('Programs started inside the engines (docker exec), and health checks', async () => {
    const { execLines, healthChecksLine } = await import('../stack/execcount.ts');
    const { COMPOSE_FILE } = await import('../stack/layout.ts');
    const fs = await import('node:fs');
    let compose: unknown = null;
    try {
      compose = JSON.parse(fs.readFileSync(COMPOSE_FILE, 'utf8'));
    } catch {
      /* no definition written yet */
    }
    return [...execLines(), compose ? healthChecksLine(compose) : "The VPN container's own health check: no engines' definition written yet"].join('\n');
  });
  await step('CPU', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const sh = promisify(execFile);
    const out = async (cmd: string, args: string[]) => (await sh(cmd, args, { timeout: 15_000 }).catch((e: { stdout?: string }) => ({ stdout: e.stdout ?? '' }))).stdout.trim();
    const { docker } = await import('../stack/docker.ts');
    const load = (await out('sysctl', ['-n', 'vm.loadavg'])).replace(/[{}]/g, '').trim();
    const cpus = await out('sysctl', ['-n', 'hw.ncpu']);
    const top = (await out('ps', ['-Ao', 'pcpu,pmem,comm', '-r'])).split('\n').slice(0, 16).map((l) => l.replace(/\/.*\//, '…/')).join('\n');
    // Who holds the memory: one more question to `ps`, with ten seconds of its own (see `memoryHolders`).
    const holders = memoryHoldersLines(await (d.memoryPs ?? (async () => (await sh('ps', ['-Ao', 'pmem,rss,comm'], { timeout: 10_000 }).catch((e: { stdout?: string }) => ({ stdout: e.stdout ?? '' }))).stdout))().catch(() => ''));
    // Every question to Docker here gets 10 seconds (the docker helper's own limit is minutes) and they are
    // asked side by side: a Docker that hangs must not cost this section the Mac's own figures above.
    const EXEC_MS = 10_000;
    const statsAsked = docker(['stats', '--no-stream', '--format', '{{.Name}}  cpu {{.CPUPerc}}  mem {{.MemUsage}}  net {{.NetIO}}  disk {{.BlockIO}}'], undefined, EXEC_MS).catch((e) => `docker stats failed: ${e}`);
    // Two rounds of top: the first one's numbers are averages since each program started, and say nothing about now.
    // And how much each engine's programs have read in total (files on the library disks included): compare two
    // reports to see which engine keeps the disks busy. One program inside each container for both (`engineLook`).
    const looks = await Promise.all(
      ['qbittorrent', 'sonarr', 'radarr', 'bazarr', 'gluetun', 'prowlarr'].map(async (c) => ({ c, ...(await engineLook(c, (args) => docker(args, undefined, EXEC_MS), { reads: c !== 'gluetun' })) })),
    );
    const inside = looks.filter((l) => l.top.length).map((l) => `--- ${l.c}\n${l.top.join('\n')}`);
    const reads = looks.filter((l) => l.reads.length).map((l) => `${l.c}: ${l.reads.join(' · ')}`);
    const stats = await statsAsked;
    return [`load average (1/5/15 min): ${load} on ${cpus} cores`, '', 'Mac — busiest processes (%cpu %mem command):', top, '', ...holders, '', 'Engines:', stats.trim(), '', 'Read so far by each engine (biggest programs):', ...reads, '', 'Inside the engines (top):', ...inside].join('\n');
  });
  // Memory, right after the processors (Nov 15: the host's helper held up to 47% of the Mac's memory while the whole
  // host's network stalled). Each question has its own 10 seconds and costs one line (system/hostreport.ts).
  await step("Memory (the Mac, and the engines' host)", async () => (await (await import('./hostreport.ts')).memoryLines()).join('\n'));
  // How the Mac itself is connected (Nov 15: plugged in by cable, it worked over its Wi-Fi), asked now, and what the
  // home-network watch saw in the last hour. Kinds, speeds, times and milliseconds: never an address or a name.
  await step("Network (how the Mac is connected; the router, the internet and the engines' host in the last hour)", async () => {
    const { macNetwork, networkLines } = await import('./macnetwork.ts');
    const { homeNetworkWatch } = await import('./netwatch.ts');
    return ['The Mac:', ...networkLines(await macNetwork.read()).map((l) => `  ${l}`), '', 'Network in the last hour:', ...homeNetworkWatch.lines()].join('\n');
  }, 20_000);
  // How macOS ranks our own programs, and what Plex does by itself: together they decide how fast a
  // library copy really runs (a copy held back as "background" gets almost nothing while another program
  // reads the same disk; Plex's nightly tasks read whole files). Two sections: a Plex that is slow to
  // answer must not cost the report the priorities.
  await step("How macOS ranks CineHarbor's programs and Plex's", async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { SERVICE_FILE, serviceTypeInFile } = await import('./servicefile.ts');
    const sh = promisify(execFile);
    const run = async (cmd: string, args: string[]) => (await sh(cmd, args, { timeout: 8_000, maxBuffer: 4 << 20 }).catch((e: { stdout?: string }) => ({ stdout: e.stdout ?? '' }))).stdout.trim();
    const [psOut, launchd] = await Promise.all([run('ps', ['-Ao', 'pid,ppid,pri,nice,pcpu,etime,command']), run('launchctl', ['print', `gui/${process.getuid?.() ?? 0}/app.cineharbor.core`])]);
    const ps = psOut.split('\n');
    // A scanner's arguments say what it is doing. Long runs of letters and digits (tokens, session ids) are cut out.
    const pick = (re: RegExp) => {
      const rows = ps.filter((l) => re.test(l) && !/ps -Ao/.test(l)).map((l) => `  ${l.trim().replace(/[A-Za-z0-9_-]{20,}/g, '…').slice(0, 300)}`);
      return rows.length ? rows : ['  (none running)'];
    };
    const live = launchd
      .split('\n')
      .filter((l) => /spawn type|^\s*state = /.test(l))
      .map((l) => l.trim())
      .join(' · ');
    return [
      'PRI is the processor priority, the highest among a program\'s threads right now: 31 = normal (20 to 30: a busy or "utility" program), 4 = held back by macOS as "background".',
      '',
      'Plex programs (pid, parent, PRI, nice, %cpu, running for, command):',
      ...pick(/Plex (Media (Server|Scanner)|Transcoder|Tuner|Script Host|Commercial Skipper)/),
      '',
      'CineHarbor and its copy (same columns):',
      ...pick(/bin\/cineharbor|\/CineHarbor\/app\/|\brsync /),
      '',
      `The service as macOS runs it now: ${live || '(not readable)'}`,
      `In the service file (used the next time macOS loads the service: a login or a restart of the Mac; a copy that is running keeps its type): ${fs.existsSync(SERVICE_FILE) ? serviceTypeInFile(fs.readFileSync(SERVICE_FILE, 'utf8')) : 'no service file'}`,
    ].join('\n');
  });
  await step("Plex's own background work (activities, nightly tasks)", async () => {
    const sec = d.secrets.get();
    if (!sec.plexToken) return '(Plex not connected)';
    const { PlexClient } = await import('../plex/plex.ts');
    const { QUIET_PREFS, NIGHT_PREFS } = await import('../plex/quiet.ts');
    const { RENAME_PREFS } = await import('../plex/renameplex.ts');
    const plex = new PlexClient(sec.plexToken, sec.plexClientId ?? 'cineharbor');
    const [acts, prefs, tasks] = await Promise.all([plex.activities().catch(() => null), plex.prefs().catch(() => null), plex.butlerTasks().catch(() => null)]);
    const show = (keys: string[]) => (prefs ? keys.map((k) => `${k}=${prefs[k] ?? '(none)'}`).join(' · ') : '(not readable)');
    return [
      acts ? `Plex activities now: ${acts.length}` : 'Plex activities: (not readable)',
      ...(acts ?? []).map((a) => `  ${a.type} — ${a.title}${a.cancellable ? ' (can be cancelled)' : ''}`),
      '',
      `Nightly hours and tasks: ${show(['ButlerStartHour', 'ButlerEndHour', ...NIGHT_PREFS])}`,
      `Media work: ${show(QUIET_PREFS)}`,
      // The four a disk rename owns for its length (system/diskrename.ts); a name Plex does not list refuses a rename.
      `Scans by itself and the trash (a disk rename owns these): ${show(RENAME_PREFS)}`,
      `Nightly tasks as Plex lists them: ${tasks ? tasks.map((t) => `${t.name}${t.enabled ? '' : ' (off)'}`).join(', ') || '(none)' : '(not readable)'}`,
      `Saved for the length of a library move: plex.quiet=${JSON.stringify(d.state?.get('plex.quiet') ?? null)} · plex.quietNight=${JSON.stringify(d.state?.get('plex.quietNight') ?? null)}`,
    ].join('\n');
  });
  // A library disk's rename moves every stored path that begins with the disk's mount (system/renamepaths.ts). Here,
  // per library disk: per table and column (and per state key), the values that begin with its mount (what a rename
  // would move) and those that only contain it (a log line, a URL, a file:// link: what it would not), and the
  // rename's own record. Counts only: no path, no name (the disks are "disk 1", "disk 2").
  await step('Stored paths under each library disk (counts only)', () => {
    if (!d.db) return '(not available)';
    const st = d.settings.get();
    const roots = [st.libraryRoot, ...(st.libraryDisks ?? []).map((x) => x.root)].filter((r): r is string => !!r);
    const out: string[] = [];
    roots.forEach((root, i) => {
      const mount = /^\/Volumes\/[^/]+/.exec(root)?.[0];
      out.push(`disk ${i + 1}${i === 0 ? ' (main)' : ''}:`);
      if (!mount) return void out.push('  not under /Volumes');
      const rows = storedPathCounts(d.db!, mount);
      if (!rows.length) out.push('  none');
      for (const r of rows) out.push(`  ${r.where}: begins with ${r.starts}, only contains ${r.contains}`);
    });
    // What a rename to a name no disk bears now would find "already there" (the owner's refused name, Nov 26).
    const mounts = roots.map((r) => /^\/Volumes\/[^/]+/.exec(r)?.[0]).filter((m): m is string => !!m);
    const other = storedOtherMounts(d.db!, mounts);
    out.push('', `Stored values under a /Volumes name that no library disk has now: ${other.length ? '' : 'none'}`);
    for (const o of other) out.push(`  "${o.name}" in ${o.where}: ${o.n}`);
    const rec = d.state?.get<Record<string, unknown>>('disks.rename');
    if (rec) {
      const { fromName: _a, toName: _b, fromMount: _c, toMount: _d, plexPrefs, ...rest } = rec;
      out.push('', `Disk rename record (names left out): ${JSON.stringify({ ...rest, plexPrefs: plexPrefs ? 'saved' : undefined })}`);
    }
    return out.join('\n');
  });
  // What Plex holds that is not on the disk (plex/missing.ts): the libraries read side by side (25 s in all), then
  // the disk 15 s in all, inside the usual 45 s of a section. Counts only, nothing in Plex changed.
  await step(
    'Plex files not on the disk (counts only)',
    async () => {
      const sec = d.secrets.get();
      if (!sec.plexToken) return '(Plex not connected)';
      const { PlexClient } = await import('../plex/plex.ts');
      const { PlexMissing } = await import('../plex/missing.ts');
      const { LIBRARY } = await import('../stack/layout.ts');
      const st = d.settings.get();
      const roots = [st.libraryRoot, ...(st.libraryDisks ?? []).map((x) => x.root)].filter((x): x is string => !!x);
      return new PlexMissing(new PlexClient(sec.plexToken, sec.plexClientId ?? 'cineharbor'), roots.map((r) => ({ movie: path.join(r, LIBRARY.movies), show: path.join(r, LIBRARY.tv) }))).section();
    },
  );
  // Plex files not on the disk (plex/missingparts.ts): per library, the items with no other copy, and up to 30 examples
  // with their titles (the report is private). The report starts a look (or joins the one running) in the background and
  // waits for it 35 s; else the last look stored is shown. While Core runs this is the timer's own watch (one look at a
  // time); in a report built without it (the tests), a watch of its own.
  await step('Plex files not on the disk', async () => {
    const sec = d.secrets.get();
    if (!sec.plexToken) return '(Plex not connected)';
    const { PlexClient } = await import('../plex/plex.ts');
    const { PlexGoneWatch, PlexMissingParts, plexGone } = await import('../plex/missingparts.ts');
    const roots = () => ({ main: d.settings.get().libraryRoot ?? null, extra: (d.settings.get().libraryDisks ?? []).map((x) => ({ slug: x.slug, root: x.root })) });
    const mem = new Map<string, unknown>();
    const watch =
      plexGone.instance ??
      new PlexGoneWatch({
        look: () => new PlexMissingParts(new PlexClient(sec.plexToken!, sec.plexClientId ?? 'cineharbor'), roots),
        state: d.state ?? { get: <T,>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) },
        roots,
        nobody: () => true,
        busy: () => null,
        mayBeAsleep: () => false,
        log: () => {},
      });
    return watch.forReport();
  });
  await step('Offline copies for a flight (each copy and each phone\'s item; no titles)', async () => {
    const { OFFLINE_KEY, PHONE_RUNS_KEY, PLEX_ASKS_KEY, offlineSection } = await import('../offline/offline.ts');
    return offlineSection(d.state?.get(OFFLINE_KEY) ?? null, d.state?.get(PHONE_RUNS_KEY) ?? null, d.state?.get(PLEX_ASKS_KEY) ?? null);
  });
  await step('Viewing mode', async () => {
    if (!d.state) return '(no state store)';
    const { plexWorkStopped } = await import('./viewing.ts');
    const st = await d.stack.status().catch(() => ({ phase: 'unknown' }));
    return viewingSection({ state: d.state, settings: d.settings, qbit: () => d.stack.engines().qbit, stopped: plexWorkStopped(), engines: st, holds: d.stack.holds() });
  });
  // Play starts per disk, by the report's own labels, and Main's baseline (system/playstarts.ts).
  await step('Play starts (7 d)', async () => {
    const p = await import('./playstarts.ts');
    return p.playStartsSection(p.playStarts.instance?.summary(), Date.now());
  });
  // Every order to play on a device, with the tap that asked (tv/playorders.ts), and the Undos of the last half hour
  // (tv/undo.ts): who asked, from which page and row, so "I did not tap it" can be answered. Rating keys only.
  await step('Play orders (7 d) and Undo', async () => {
    const { PlayOrders } = await import('../tv/playorders.ts');
    const { PlayUndo } = await import('../tv/undo.ts');
    const undos = PlayUndo.instance?.lines() ?? [];
    return [PlayOrders.instance?.section() ?? '(not running)', '', 'Undo (half an hour):', ...(undos.length ? undos : ['(none)'])].join('\n');
  });
  // Each import of 7 days: linked or copied, by stat, by the report's own disk labels (notify/importlinks.ts).
  await step('Imports (linked or copied, 7 d)', async () => {
    const i = await import('../notify/importlinks.ts');
    return i.importsSection(i.importLinks.instance?.summary());
  });
  // The disk placement stage and its steps (system/placementstage.ts): the binds, the proofs, each disk's downloads.
  await step('Download placement', async () => {
    if (!d.state) return '(no state store)';
    const p = await import('./placementstage.ts');
    const st = d.state;
    return p.placementStageSection((k) => st.get(k), d.settings.get());
  });
  // Plex's subtitle choices pointing at a file that is gone (plex/stalesubs.ts, docs 8.20): from the store only.
  await step('Plex subtitle choices pointing at a gone file (rating keys only)', async () => {
    const { STALE_KEY, staleSection } = await import('../plex/stalesubs.ts');
    return staleSection(d.state?.get(STALE_KEY) ?? null, Date.now());
  });
  await step('English sound (a file that would start in another language gets its English track in Plex)', async () => {
    if (!d.state) return '(no state store)';
    const { soundSettings } = await import('../settings.ts');
    return soundSection(d.state, soundSettings(d.settings).english, Date.now(), !!d.secrets.get().plexToken);
  });
  await step('Remote access (home address used by the Watch in Plex button)', () => ({
    domain: d.state?.get<string>('remote.domain') ?? null,
    envDomain: process.env.CINEHARBOR_DOMAIN ? 'set' : 'not set',
    tunnelToken: d.secrets.get().tunnelToken ? 'set' : 'not set',
  }));
  await step('Updates', () => d.updater.status());
  // Read from the manager's memory (nobody is asked): the times are UTC, the words are the manager's and docker's own
  // fixed ones (`startLine`). The "Stack" section below masks its lines the same way (`stackForReport`).
  await step("Engines' start (the manager's own lines: times in UTC, its last 50, since CineHarbor last started)", () => startLinesSection(d.stack.startLines?.() ?? []));
  await step('Stack', async () => stackForReport(await d.stack.status()));
  // With the Mac's own VPN look (kept, asked in the background at most once a minute): how long its last answer took,
  // and how many looks in a row hung or failed (on the owner's Mac `scutil --nc list` hung until its 5 s limit).
  await step('VPN', async () => ({ ...(await d.stack.vpnStatus()), macVpnLook: (await import('./hostvpn.ts')).hostVpnWatch.state() }));
  // What the VPN's container did, and where its own clock stood still (system/hostreport.ts): on Nov 15 its restart
  // took 8 minutes, seen only in the gap between a line's own clock and the time Docker stamped it.
  await step("VPN container — health checks, restarts and the forwarded port (its last 40 such lines; a gap between a line's own clock and Docker's stamp is marked)", async () => {
    const { vpnLogLines } = await import('./hostreport.ts');
    const lines: string[] = [];
    await docker(['logs', '--tail', '3000', '--timestamps', 'cineharbor-gluetun'], (l) => lines.push(l), 10_000);
    return vpnLogLines(lines);
  });
  const e = d.stack.engines();
  await step('qBittorrent — transfer', async () => {
    const t = await e.qbit.transferInfo();
    return { ...t, dl_speed: `${mb(t.dl_info_speed)}/s`, up_speed: `${mb(t.up_info_speed)}/s`, version: await e.qbit.version().catch(() => '?'), listen_port: await e.qbit.preferences().then((p) => p.listen_port).catch(() => '?') };
  });
  await step('qBittorrent — torrents', async () => {
    type T = { name?: string; state: string; progress: number; dlspeed: number; upspeed?: number; uploaded?: number; num_seeds: number; num_leechs?: number; num_complete?: number; availability?: number; size?: number; priority: number; category?: string; added_on?: number; eta: number; save_path?: string };
    const list = (await e.qbit.torrents()) as T[];
    const byState = new Map<string, number>();
    for (const t of list) byState.set(t.state, (byState.get(t.state) ?? 0) + 1);
    return [
      `total ${list.length}; by state: ${[...byState].map(([k, v]) => `${k}=${v}`).join(', ')}`,
      ...list
        .sort((a, b) => (a.priority || 1e9) - (b.priority || 1e9))
        .slice(0, 150)
        .map((t) => `#${t.priority} ${t.state} ${(t.progress * 100).toFixed(1)}% ${mb(t.dlspeed)}/s ↑${mb(t.upspeed ?? 0)}/s up=${t.uploaded != null ? gb(t.uploaded) : '?'} seeds=${t.num_seeds} peers=${t.num_leechs ?? '?'}${t.progress < 1 ? ` swarm=${t.num_complete ?? '?'} avail=${t.availability != null && t.availability >= 0 ? t.availability.toFixed(2) : '?'}` : ''} ${t.category ?? ''} ${t.size ? gb(t.size) : ''}${packBytes(t)} eta=${t.eta}s  ${t.name ?? ''}`),
    ].join('\n');
  });

  // Downloads with no source (engines/stuck.ts): the clocks, the searches for another version and their outcomes.
  await step('Downloads with no source (another version looked for)', async () => {
    if (!d.state) return '(no state store)';
    const { readStuck, stuckReport } = await import('../engines/stuck.ts');
    const { readLimit, limitReport } = await import('../engines/stucklimit.ts');
    return `${stuckReport(readStuck(d.state))}\n${limitReport(readLimit(d.state), { now: Date.now(), on: d.settings.get().stuckLimit !== false })}`;
  });

  // Each installed private site's seeding guard: what it follows, here where the guard's step was before the split.
  for (const site of sites()) await site.seedReport?.(step, { secrets: d.secrets, state: d.state, stack: d.stack });

  await step('Season packs (one episode from a pack)', async () => {
    if (!d.state) return '(no state store)';
    const st = await d.stack.status().catch(() => ({ phase: 'unknown' }));
    return seasonPacksSection({ state: d.state, engines: st, holds: d.stack.holds() });
  });
  await step('Problem downloads — what is really on disk', async () => {
    type T = { hash: string; name: string; state: string; content_path?: string; save_path?: string };
    const root = d.settings.get().libraryRoot ?? '';
    const { toHostPath } = await import('../notify/imports.ts');
    const list = (await e.qbit.torrents()) as unknown as T[];
    const stuck = new Set<string>();
    for (const c of [e.sonarr, e.radarr]) {
      const q = await c.get<{ records: { downloadId?: string; trackedDownloadStatus?: string }[] }>('/queue?pageSize=1000').catch(() => null);
      for (const r of q?.records ?? []) if (r.downloadId && r.trackedDownloadStatus && r.trackedDownloadStatus !== 'ok') stuck.add(r.downloadId.toLowerCase());
    }
    const bad = list.filter((t) => ['error', 'missingFiles'].includes(t.state) || stuck.has(t.hash.toLowerCase())).slice(0, 10);
    if (!bad.length) return '(none)';
    const out: string[] = [];
    for (const t of bad) {
      out.push(`${t.state}  ${t.name}`, `  qBittorrent path: ${t.content_path ?? '?'}`);
      if (t.content_path && root) {
        const host = toHostPath(t.content_path, root);
        let st: fs.Stats | null = null;
        try {
          st = fs.statSync(host);
        } catch {}
        out.push(`  on the Mac: ${host} → ${st ? (st.isDirectory() ? 'folder' : `file ${gb(st.size)}`) : 'MISSING'}`);
        // Similar names in the same folder (a rename, a different spelling).
        const dir = path.dirname(host);
        const stem = path.basename(host).slice(0, 12).toLowerCase();
        try {
          const near = fs.readdirSync(dir).filter((n) => n.toLowerCase().startsWith(stem)).slice(0, 8);
          for (const n of near) {
            const s2 = fs.statSync(path.join(dir, n));
            out.push(`    nearby: ${n} (${s2.isDirectory() ? 'folder' : gb(s2.size)})`);
          }
        } catch {}
      }
      const files = await e.qbit.files(t.hash).catch(() => [] as { name: string }[]);
      out.push(`  files in torrent: ${files.slice(0, 5).map((f) => f.name).join(' | ')}${files.length > 5 ? ` (+${files.length - 5})` : ''}`);
    }
    return out.join('\n');
  });

  for (const [name, client] of [['Sonarr', e.sonarr], ['Radarr', e.radarr], ['Prowlarr', e.prowlarr]] as const) {
    await step(`${name} — status & health`, async () => ({ status: await client.status(), health: await client.get('/health') }));
  }
  // Radarr/Sonarr add titles through their own metadata servers: can this Mac reach them, and can the
  // engines (inside Docker) reach them? A lookup through the engine shows the second.
  await step('Metadata servers (Radarr / Sonarr)', async () => {
    const probe = async (url: string) => {
      const t0 = Date.now();
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        return `${r.status} in ${Date.now() - t0} ms`;
      } catch (err) {
        return `failed after ${Date.now() - t0} ms (${err instanceof Error ? err.message : err})`;
      }
    };
    const viaEngine = async (c: typeof e.radarr, path: string) => {
      const t0 = Date.now();
      try {
        await c.get(path, 30_000);
        return `ok in ${Date.now() - t0} ms`;
      } catch (err) {
        return `failed after ${Date.now() - t0} ms (${err instanceof Error ? err.message : err})`;
      }
    };
    const [a, b, c, d] = await Promise.all([
      probe('https://api.radarr.video/v1/movie/603'),
      probe('https://skyhook.sonarr.tv/v1/tvdb/shows/en/81189'),
      viaEngine(e.radarr, '/movie/lookup/tmdb?tmdbId=603'),
      viaEngine(e.sonarr, '/series/lookup?term=tvdb:81189'),
    ]);
    return [`from this Mac — api.radarr.video: ${a}`, `from this Mac — skyhook.sonarr.tv: ${b}`, `through Radarr (Docker): ${c}`, `through Sonarr (Docker): ${d}`].join('\n');
  });
  // Subtitle sites as Bazarr reaches them (inside its container): directly, and through the VPN proxy.
  await step('Subtitle sites from Bazarr', async () => {
    const { docker } = await import('../stack/docker.ts');
    const script = [
      'import os, sys; sys.path[:0] = ["/app/bazarr/bin/custom_libs", "/app/bazarr/bin/libs"]',
      'import requests',
      'p = os.environ.get("CH_PROXY")',
      'for u in ["https://wizdom.xyz/api/releases/tt0133093", "https://yifysubtitles.ch/", "https://api.subdl.com/api/v1/subtitles", "https://api.subsource.net/api/v1/", "https://generativelanguage.googleapis.com/v1beta/models"]:',
      '  for name, prox in [("direct", {"http": None, "https": None}), ("via VPN", {"http": p, "https": p} if p else None)]:',
      '    if prox is None: continue',
      '    try:',
      '      s = requests.Session(); s.trust_env = False',
      '      r = s.get(u, timeout=4, proxies=prox); print(u, name, r.status_code)',
      '    except Exception as e:',
      '      print(u, name, "failed:", type(e).__name__, str(e)[:120])',
    ].join('\n');
    const vpn = ['nordvpn', 'other'].includes(d.settings.get().vpn.provider ?? '');
    const proxy = vpn ? `http://${(await import('../stack/layout.ts')).addresses(true).gluetun}:${(await import('../stack/layout.ts')).GLUETUN_PROXY_PORT}` : '';
    // Bazarr ships its libraries (requests among them) in its own folders: the script adds them to the path.
    const run = 'for P in /lsiopy/bin/python3 python3; do if command -v "$P" >/dev/null 2>&1; then exec "$P" -c "$CH_SCRIPT"; fi; done; echo "no Python found"';
    return (await docker(['exec', '-e', `CH_PROXY=${proxy}`, '-e', `CH_SCRIPT=${script}`, 'cineharbor-bazarr', 'sh', '-c', run])).trim();
  });
  // Subtitles translated lately (Bazarr history "translated"): is the file really there and full? Bazarr
  // creates it empty when the translation starts and fills it only at the end.
  await step('Translated subtitles (latest)', async () => {
    const fs = await import('node:fs');
    const root = d.settings.get().libraryRoot;
    const { toHostPath } = await import('../notify/imports.ts');
    type H = { action: number; title?: string; timestamp?: string; subtitles_path?: string; description?: string };
    const b = d.stack.bazarr();
    const [m, e] = await Promise.all([
      b.get<{ data: H[] }>('/movies/history?start=0&length=200').catch(() => ({ data: [] as H[] })),
      b.get<{ data: H[] }>('/episodes/history?start=0&length=200').catch(() => ({ data: [] as H[] })),
    ]);
    const done = [...m.data, ...e.data].filter((h) => h.action === 6 && h.subtitles_path).slice(0, 5);
    if (!done.length) return 'none';
    return done
      .map((h) => {
        const file = root ? toHostPath(h.subtitles_path!, root) : h.subtitles_path!;
        let info: string;
        try {
          const text = fs.readFileSync(file, 'utf8');
          const cues = text.split(/\r?\n\r?\n/).filter((c) => /-->/.test(c));
          const withText = cues.filter((c) => c.split(/\r?\n/).slice(2).join('').trim().length > 0);
          const sample = cues.slice(10, 13).map((c) => JSON.stringify(c)).join(' | ');
          info = `${text.length} chars, ${cues.length} cues, ${withText.length} with text; sample: ${sample.slice(0, 600)}`;
        } catch (err) {
          info = `cannot read (${err instanceof Error ? err.message : err})`;
        }
        // Every subtitle file next to it (which English one was there to translate from, and how big).
        let siblings = '';
        try {
          const dir = path.dirname(file);
          siblings = fs.readdirSync(dir).filter((n) => /\.(srt|ass|ssa|vtt|sub)$/i.test(n)).map((n) => `${n} (${fs.statSync(path.join(dir, n)).size} B)`).join(' · ');
        } catch {
          /* folder unreadable */
        }
        return `${h.timestamp ?? ''} ${h.title ?? ''}: ${h.subtitles_path}\n   ${info}${siblings ? `\n   files here: ${siblings}` : ''}`;
      })
      .join('\n');
  });
  // The translations asked from here, as CineHarbor's record has them (what the owner was told).
  if (d.state) {
    const st = d.state;
    await step('Translations asked from here', async () => translationsSection(st));
    await step('Picture subtitles read as text (counts only)', async () => ocrSection(st));
    await step('Subtitle timing: the last moves and re-times', async () => timingSection(st));
    await step('Hebrew punctuation marks (counts only)', async () => {
      const root = d.settings.get().libraryRoot;
      // Only a place in the library is read (the guard of every path the subtitle engine names).
      const roots = [root, ...(d.settings.get().libraryDisks ?? []).map((x) => x.root)].filter((x): x is string => !!x);
      return marksSection(st, { hostPath: (p) => libraryPlace(p, { hostPath: (x) => (root ? toHostPath(x, root) : null), roots: () => roots }), there: (folder) => folderThereOnMac(folder, root) });
    });
    await step('Subtitle trial: punctuation on the TV (counts only)', async () => trialSection(st));
  }
  // The subtitle sites now: which the engine asks, which rest, why and until (exact only), with the engine's own words.
  // With the engine's name on Wizdom first (engines/wizdomname.ts), from Core's own record: said also when the engine is silent.
  await step('Subtitle sites now', async () => {
    const name = wizdomLine(d.state?.get<WizdomRecord>(WIZDOM_KEY)) ?? 'Wizdom: the name was not looked at yet (after the next start of the engines)';
    const sites = await readSites(d.stack.bazarr()).then(sitesSection, (err) => `the subtitle engine did not answer (${err instanceof Error ? err.message : err})`);
    return `${name}\n${sites}`;
  });
  // What each site gave a day, and when one ran out (engines/sitecount.ts): from Core's own record, asks no engine.
  if (d.state) {
    const st = d.state;
    await step('Subtitle downloads per site (last 14 days)', async () => siteCountSection(st, Date.now()));
    // What CineHarbor's own line of subtitles would ask, in its trial (engines/subline.ts): from Core's own record, asks no engine.
    await step('Subtitle line — what it would do (trial)', async () => lineSection(st, Date.now()));
  }
  // Bazarr's jobs (translations among them): a job "running" for long without progress is stuck.
  await step('Bazarr — jobs', async () => {
    const r = await d.stack.bazarr().get<{ data: Parameters<typeof bazarrJobLines>[0] }>('/system/jobs');
    return bazarrJobLines(r.data);
  });
  for (const [name, client] of [['Sonarr', e.sonarr], ['Radarr', e.radarr]] as const) {
    await step(`${name} — queue`, async () => {
      type Q = { title?: string; status?: string; trackedDownloadStatus?: string; trackedDownloadState?: string; statusMessages?: { title?: string; messages?: string[] }[]; errorMessage?: string; timeleft?: string; size?: number; sizeleft?: number };
      const q = await client.get<{ totalRecords: number; records: Q[] }>('/queue?pageSize=200&includeUnknownSeriesItems=true&includeUnknownMovieItems=true');
      return [
        `total ${q.totalRecords}`,
        ...q.records.map((r) => {
          const msgs = [r.errorMessage, ...(r.statusMessages ?? []).flatMap((m) => [m.title, ...(m.messages ?? [])])].filter(Boolean).join(' | ');
          return `${r.status}/${r.trackedDownloadState}/${r.trackedDownloadStatus} left=${r.sizeleft != null ? gb(r.sizeleft) : '?'} ${r.timeleft ?? ''}  ${r.title ?? ''}${msgs ? `  !! ${msgs}` : ''}`;
        }),
      ].join('\n');
    });
    await step(`${name} — recent history`, async () => {
      type H = { date: string; eventType: string; sourceTitle?: string; data?: Record<string, string> };
      const h = await client.get<{ records: H[] }>('/history?pageSize=60&sortKey=date&sortDirection=descending');
      return h.records.map((r) => `${r.date} ${r.eventType}  ${r.sourceTitle ?? ''}${r.data?.message ? `  — ${r.data.message}` : ''}${r.data?.reason ? `  — ${r.data.reason}` : ''}`).join('\n');
    });
    await step(`${name} — wanted (missing count)`, async () => {
      const m = await client.get<{ totalRecords: number }>('/wanted/missing?pageSize=1');
      return `missing: ${m.totalRecords}`;
    });
  }
  // Which episodes those are (engines/missingeps.ts): every aired episode with no file, followed or not, by show and
  // season. Its own limit of ~20 s inside; the section's limit is only a backstop.
  await step('Missing episodes by show', async () => {
    const { missingEpisodesSection } = await import('../engines/missingeps.ts');
    return missingEpisodesSection(<T,>(p: string, ms?: number) => e.sonarr.get<T>(p, ms));
  }, 30_000);
  // Seasons whose files may sit in the wrong episodes (engines/shiftedseasons.ts): read-only, ~25 s inside; the count is
  // kept for State now's plain line.
  await step('Seasons whose files may sit in the wrong episodes', async () => {
    const { shiftedSeasonsSection, SHIFTED_KEY } = await import('../engines/shiftedseasons.ts');
    const sec = d.secrets.get();
    const plex = sec.plexToken
      ? async (show: { tvdbId: number | null; title: string | null; year: number | null }) => {
          const { PlexClient, plexShowEpisodes } = await import('../plex/plex.ts');
          return plexShowEpisodes(new PlexClient(sec.plexToken!, sec.plexClientId ?? 'cineharbor'), show);
        }
      : null;
    // A file with no name that carries a title is told by its size among the show's torrents' files (engines/placebytitle.ts).
    const { torrentFilesOf } = await import('../engines/placebytitle.ts');
    const r = await shiftedSeasonsSection(<T,>(p: string, ms?: number) => e.sonarr.get<T>(p, ms), plex, { torrents: (show) => torrentFilesOf(e.qbit as never, show, 8_000) });
    if (r.kept) d.state?.set(SHIFTED_KEY, r.kept);
    return r.text;
  }, 35_000);
  // How Plex numbers each show against the shows engine (engines/numbering.ts): read-only, ~25 s inside; the count is kept
  // for State now's plain line.
  const plexShows = d.secrets.get().plexToken
    ? async (show: { tvdbId: number | null; title: string | null; year: number | null }) => {
        const sec = d.secrets.get();
        const { PlexClient, plexShowEpisodes } = await import('../plex/plex.ts');
        return plexShowEpisodes(new PlexClient(sec.plexToken!, sec.plexClientId ?? 'cineharbor'), show);
      }
    : null;
  await step("Shows whose Plex numbering differs from the download program's", async () => {
    const { numberingSection, NUMBERING_KEY } = await import('../engines/numbering.ts');
    const r = await numberingSection(<T,>(p: string, ms?: number) => e.sonarr.get<T>(p, ms), plexShows);
    if (r.kept) d.state?.set(NUMBERING_KEY, r.kept);
    return r.text;
  }, 35_000);
  // Changes of a show's episode ordering made by CineHarbor (engines/showorder.ts): stored records only.
  await step('Plex numbering changed by CineHarbor', async () => {
    const { orderReport } = await import('../engines/showorder.ts');
    return orderReport(<T,>(k: string) => d.state?.get<T>(k) ?? null);
  }, 5_000);
  // Every episode checked (engines/episodecheck.ts): the shows CineHarbor changed in the last 30 days are checked again
  // now (read-only, ~30 s at most), then every season not all right of every show the sweep has checked.
  await step('Episodes checked', async () => {
    const { recheckChanged, checkReport } = await import('../engines/episodecheck.ts');
    const st = d.state;
    if (!st) return 'not known (no stored state)';
    // The sizes of the show's torrents' files too (Nov 29: without them the report's check kept "cannot tell" over a
    // season a seeding pack tells, and the show's page showed that).
    const { torrentFilesOf } = await import('../engines/placebytitle.ts');
    const fresh = await recheckChanged(st as never, <T,>(p: string, ms?: number) => e.sonarr.get<T>(p, ms), plexShows, (show) => torrentFilesOf(e.qbit as never, show, 8_000));
    return [...fresh, checkReport(st as never, Date.now())].filter(Boolean).join('\n');
  }, 40_000);
  // Runs of "Put each file in its own episode" from the show's page (engines/placeseason.ts): stored records only.
  await step('Seasons put in their own episodes (from the library)', async () => {
    const { seasonPlaceReport, bringRefusedReport } = await import('../engines/placeseason.ts');
    const { seasonWaitReport } = await import('../engines/seasonwait.ts');
    const get = <T,>(k: string) => d.state?.get<T>(k) ?? null;
    // And each file of a download that names a missing episode but is not offered to bring it, with why; and the owner's
    // OKs that waited for the shows engine (engines/seasonwait.ts), with what they waited for and how they ended.
    return `${seasonPlaceReport(get)}\n--- OKs waiting for the shows engine:\n${seasonWaitReport(get)}\n--- files of a download not offered to bring (why):\n${bringRefusedReport(get)}`;
  }, 5_000);
  // Whole-show packs (engines/seriespacks.ts): each job, what its import brought that can be told, the shows engine's own
  // answer and its reasons file by file, and its bring from the download (Dec 3: a pack that imported nothing said why nowhere).
  await step('Whole-show packs: what each import brought, and why not', async () => {
    const { packImportReport } = await import('../engines/seriespacks.ts');
    return packImportReport(<T,>(k: string) => d.state?.get<T>(k) ?? null);
  }, 5_000);
  await step('Download all missing: bring first, then search', async () => {
    const { bringSearchReport } = await import('../engines/bringfrom.ts');
    return bringSearchReport(<T,>(k: string) => d.state?.get<T>(k) ?? null);
  }, 5_000);
  // Packs first (engines/packsfirst.ts): each job's whole-show pack decision (found or not, and why: seeds, quality, AV1…)
  // and the season packs tried right away.
  await step('Packs first: whole show, then season by season', async () => {
    const { packsFirstReport } = await import('../engines/packsfirst.ts');
    return packsFirstReport(<T,>(k: string) => d.state?.get<T>(k) ?? null);
  }, 5_000);
  // Season packs let go before their import (engines/packhold.ts): which, why, and what became of each.
  await step('Season packs held from import (numbered otherwise than the library)', async () => {
    const { packHoldReport } = await import('../engines/packhold.ts');
    return packHoldReport(<T,>(k: string) => d.state?.get<T>(k) ?? null);
  }, 5_000);
  await step('Prowlarr — indexers', async () => {
    type I = { id: number; name: string; enable: boolean; protocol?: string };
    const list = await e.prowlarr.get<I[]>('/indexer');
    const st = await e.prowlarr.get<{ indexerId: number; disabledTill?: string; mostRecentFailure?: string }[]>('/indexerstatus').catch(() => []);
    return list.map((i) => {
      const s = st.find((x) => x.indexerId === i.id);
      return `${i.enable ? 'on ' : 'off'} ${i.name}${s ? `  — failing, disabled till ${s.disabledTill ?? '?'} (last failure ${s.mostRecentFailure ?? '?'})` : ''}`;
    }).concat(
      (await e.prowlarr.get<{ name: string; enableRss: boolean; enableAutomaticSearch: boolean }[]>('/appprofile').catch(() => [])).map((p) => `app profile "${p.name}": RSS ${p.enableRss ? 'on' : 'off'}, automatic search ${p.enableAutomaticSearch ? 'on' : 'off'}`),
    ).join('\n');
  });
  // Each installed private site's own steps (whatever the site reports of itself), here
  // where the site's were before the split.
  for (const site of sites()) await site.report?.(step, { secrets: d.secrets, state: d.state, stack: d.stack });
  await step('Plex — libraries and recent arrivals', async () => {
    const sec = d.secrets.get();
    if (!sec.plexToken) return 'not connected';
    const { PlexClient, covers, plexLink } = await import('../plex/plex.ts');
    const plex = new PlexClient(sec.plexToken, sec.plexClientId ?? 'cineharbor');
    const sections = await plex.sections();
    const root = d.settings.get().libraryRoot ?? '';
    const out: string[] = sections.map((s) => `section ${s.key} "${s.title}" ${s.type} agent=${s.agent} scanner=${s.scanner} folders=${s.locations.join(' | ')}${root && s.locations.some((l) => covers(l, root) || covers(root, l)) ? ' (covers CineHarbor)' : ''}`);
    const e = d.stack.engines();
    const since = new Date(Date.now() - 3 * 86_400_000).toISOString();
    type HM = { date: string; movie?: { title: string; year: number; tmdbId?: number; imdbId?: string }; data?: { importedPath?: string } };
    type HS = { date: string; series?: { title: string; year: number; tvdbId?: number; imdbId?: string; tmdbId?: number }; episode?: { seasonNumber: number; episodeNumber: number }; data?: { importedPath?: string } };
    const [mv, tv] = await Promise.all([
      e.radarr.get<HM[]>(`/history/since?date=${encodeURIComponent(since)}&eventType=downloadFolderImported&includeMovie=true`).catch(() => [] as HM[]),
      e.sonarr.get<HS[]>(`/history/since?date=${encodeURIComponent(since)}&eventType=downloadFolderImported&includeSeries=true&includeEpisode=true`).catch(() => [] as HS[]),
    ]);
    out.push('', 'Recent arrivals (last 3 days) — found in Plex?');
    for (const h of mv.slice(-8)) {
      const m = h.movie;
      if (!m) continue;
      const link = await plexLink(plex, { kind: 'movie', imdb: m.imdbId, tmdb: m.tmdbId ? String(m.tmdbId) : undefined, title: m.title, year: m.year }).catch((err) => `error ${err}`);
      out.push(`${h.date} movie "${m.title}" (${m.year}) → ${link && typeof link === 'object' ? 'in Plex' : link || 'NOT in Plex'}  file=${h.data?.importedPath ?? '?'}`);
    }
    for (const h of tv.slice(-8)) {
      const s = h.series;
      if (!s || !h.episode) continue;
      const link = await plexLink(plex, { kind: 'episode', tvdb: s.tvdbId ? String(s.tvdbId) : undefined, imdb: s.imdbId, tmdb: s.tmdbId ? String(s.tmdbId) : undefined, title: s.title, year: s.year, season: h.episode.seasonNumber, episode: h.episode.episodeNumber }).catch((err) => `error ${err}`);
      out.push(`${h.date} episode "${s.title}" S${h.episode.seasonNumber}E${h.episode.episodeNumber} → ${link && typeof link === 'object' ? 'in Plex' : link || 'NOT in Plex'}  file=${h.data?.importedPath ?? '?'}`);
      if (!link || typeof link !== 'object') {
        // What Plex itself knows under that name (title, year, ids) — to see why it was not matched.
        const hits = await plex.search(s.title).catch(() => []);
        for (const x of hits.slice(0, 6)) out.push(`    plex search "${s.title}": ${x.type} "${x.title}" (${x.year ?? '?'}) key=${x.ratingKey} guid=${x.guid ?? ''} ids=${(x.Guid ?? []).map((g) => g.id).join(',')}`);
        if (!hits.length) out.push(`    plex search "${s.title}": nothing`);
      }
    }
    const busy = await plex.scanning().catch(() => []);
    out.push('', busy.length ? `Plex is busy: ${busy.map((b) => `${b.title}${b.subtitle ? ` (${b.subtitle})` : ''} ${b.progress >= 0 ? `${b.progress}%` : '(starting)'}`).join('; ')}` : 'Plex is not scanning right now');
    // Shows that have files in Sonarr but no match in Plex's TV libraries.
    try {
      const shows = (await d.stack.engines().sonarr.get<{ title: string; year?: number; tvdbId?: number; path?: string; statistics?: { episodeFileCount?: number } }[]>('/series', 120_000)).filter((x) => (x.statistics?.episodeFileCount ?? 0) > 0);
      const { itemGuids } = await import('../plex/plex.ts');
      const inPlex = new Set<string>();
      for (const s of (await plex.sections()).filter((x) => x.type === 'show')) for (const it of await plex.items(s.key, 2)) for (const g of itemGuids(it)) inPlex.add(g);
      const missing = shows.filter((x) => x.tvdbId && !inPlex.has(`tvdb://${x.tvdbId}`));
      out.push('', `Shows with files that Plex does not have (by TVDB id): ${missing.length} of ${shows.length}`);
      for (const m of missing.slice(0, 25)) {
        const hits = await plex.search(m.title).catch(() => []);
        const near = hits.filter((h) => h.type === 'show').slice(0, 2).map((h) => `"${h.title}" (${h.year ?? '?'}) ids=${itemGuids(h).join(',')}`);
        out.push(`  ${m.title} (${m.year ?? '?'}) tvdb=${m.tvdbId} files=${m.statistics?.episodeFileCount} path=${m.path}${near.length ? `\n    plex search: ${near.join(' | ')}` : '\n    plex search: nothing'}`);
      }
    } catch (err) {
      out.push('', `(shows missing from Plex: check failed — ${err instanceof Error ? err.message : err})`);
    }
    const { recentScans: scans, waitingScans } = await import('../plex/refresher.ts');
    if (waitingScans().length) out.push('', `Waiting for Plex's current scan to end: ${waitingScans().join(' | ')}`);
    if (scans.length) out.push('', 'Last scan requests:', ...scans);
    return out.join('\n');
  });
  await step('Library size analysis (what could go to fit a smaller disk)', async () => {
    const r = d.state?.get<import('./shrink.ts').ShrinkAnalysis>('shrink.analysis');
    return r ? (await import('./shrink.ts')).summarize(r, 40) : '(not run yet — Settings → Move library → Analyze)';
  });
  await step('Download mode (new only / finish only)', () => d.state?.get('downloads.newOnly') ?? 'off');
  await step('Backup', () => d.state?.get('backup.last') ?? '(none yet)');
  await step('qBittorrent — warnings and errors (last 25)', async () => {
    const list = await d.stack.engines().qbit.warnings();
    return list.slice(-25).map((l) => `${new Date(l.timestamp * 1000).toISOString()} ${l.type === 8 ? 'CRITICAL' : 'warning'} ${l.message}`).join('\n') || '(none)';
  });
  await step('Android app (per phone)', () => {
    const logs = d.state?.get<Record<string, import('../routes/app.ts').AppDevice>>('app.logs') ?? {};
    const list = Object.values(logs);
    if (!list.length) return '(no phone has the app yet)';
    return list.map((x) => [`${x.device} · app ${x.version} · last seen ${x.at}`, ...x.entries.slice(-40).map((e) => `  ${e.at} ${e.kind}: ${e.msg}`)].join('\n')).join('\n\n');
  });
  await step('TVs (Watch on TV)', async () => {
    if (!d.state) return '(no state)';
    const { tvRecords } = await import('../tv/tvs.ts');
    // Pairing keys stay out of the report.
    // Which Plex player answers from which address (how players are tied to TVs); ids shortened.
    const { discoverPlexPlayers } = await import('../tv/lg.ts');
    const gdm = await discoverPlexPlayers(2000).catch(() => new Map<string, string>());
    const short = (id?: string) => (id ? id.slice(0, 8) : null);
    // Each paired TV's own word on how it is connected (tv/connection.ts): one of three words, never its answer.
    const { tvConnections } = await import('../tv/connection.ts');
    const connected = await tvConnections(tvRecords(d.state));
    // Whether Plex's device list knows each TV's player by its id (how Recently watched names the TV of a play in
    // Plex's history): the number of the device in that list, or "not listed"; "not asked" without Plex.
    const sec = d.secrets.get();
    const { PlexClient } = await import('../plex/plex.ts');
    const devs = sec.plexToken
      ? await new PlexClient(sec.plexToken, sec.plexClientId ?? 'cineharbor')
          .raw<{ MediaContainer: { Device?: { id: number; clientIdentifier?: string }[] } }>('/devices')
          .then((r) => r.MediaContainer.Device ?? [])
          .catch(() => null)
      : null;
    const inPlex = (id?: string) => (!devs ? 'not asked' : !id ? 'no player' : devs.filter((x) => x.clientIdentifier === id || x.clientIdentifier === `cineharbor-tv-${id}`).map((x) => `device ${x.id}`).join(', ') || 'not listed');
    return {
      tvs: tvRecords(d.state).map((t) => ({ name: t.name ?? null, friendlyName: t.friendlyName ?? null, model: t.model ?? null, ip: t.ip, paired: !!t.clientKey, wake: (t.macs ?? []).length > 0, player: short(t.playerId), inPlexDevices: inPlex(t.playerId), connected: connected.get(t.id) ?? 'not said' })),
      plexPlayersOnNetwork: [...gdm].map(([id, ip]) => ({ player: short(id), ip })),
    };
  });
  // ---- Apple TVs (tv/appletv/): the look is a reader only; the pairing's records are printed with it ----
  // One Bonjour question, 3 s at most, asked here and nowhere else; what Plex says about a player at each box is
  // asked side by side under the same limit. The section's own limit is a little above that, so a look that
  // somehow hangs costs the report 5 s and no more.
  await step(
    'Apple TVs on the network (found without pairing; nothing was shown on their screens)',
    async () => {
      if (d.appleTvs) return d.appleTvs();
      const { appleTvSection, plexSaid } = await import('../tv/appletv/report.ts');
      const { appleTvLook } = await import('../tv/appletv/mdns.ts');
      const sec = d.secrets.get();
      const { PlexClient } = await import('../plex/plex.ts');
      const plex = sec.plexToken ? new PlexClient(sec.plexToken, sec.plexClientId ?? 'cineharbor') : null;
      // The pairing's own words (tv/appletv/pairing.ts): which boxes are paired here, the last try and the last check.
      const { appleTvPairing } = await import('../tv/appletv/pairing.ts');
      return appleTvSection({ look: () => appleTvLook.look(), plex: plex ? () => plexSaid(plex) : null, pairing: ((p) => (p ? (found) => p.said(found) : null))(appleTvPairing.instance) });
    },
    5000,
  );
  // ---- end of Apple TVs ----
  // Devices at home (tv/devices.ts): every device CineHarbor could play to, by kind and model, and the names of the
  // fields each service sent; never a name, an identifier or an address. The search is the one the page makes (it
  // reuses the Apple TVs' look above when that is a moment old).
  await step(
    'Devices at home (every device CineHarbor could play to; nothing was played, nothing was shown on any screen)',
    async () => {
      const { deviceList, deviceLines } = await import('../tv/devices.ts');
      const dl = deviceList.instance;
      if (!dl) return '(the list is not running)';
      await dl.search();
      return deviceLines(dl.view(), dl.fieldNames(), dl.computers()).join('\n');
    },
    8000,
  );
  // Video by AirPlay (tv/airplay/, step A): from memory and the state store only; nothing is asked of any box here.
  await step('AirPlay video (playing on an Apple TV directly; counts, the last plays and pairing, in fixed words)', async () => {
    const { airplayVideo } = await import('../tv/airplay/manager.ts');
    const { airplayReport } = await import('../tv/airplay/report.ts');
    return airplayReport(airplayVideo.instance);
  });
  await step('Google Cast video (playing on a TV by Google Cast; counts and the last plays, in fixed words)', async () => {
    const { castVideo } = await import('../tv/cast/manager.ts');
    const { castReport } = await import('../tv/cast/report.ts');
    return castReport(castVideo.instance);
  });
  // The remotes of Settings (tv/googletv/remote.ts, tv/lgremote.ts): from memory and the state store; nothing is asked of
  // any device here. No device's name, mark, address or key: the Google TV's by counts and steps, the LG TVs' by place.
  await step("Remotes in Settings (the Google TV Streamer's and the LG TVs'; pairing and taps, in fixed words)", async () => {
    const { googleTvRemote } = await import('../tv/googletv/remote.ts');
    const { lgRemote } = await import('../tv/lgremote.ts');
    const { tvRecords } = await import('../tv/records.ts');
    const g = googleTvRemote.instance;
    const l = lgRemote.instance;
    const order = d.state ? tvRecords(d.state as never).map((t) => t.id) : [];
    return [
      'Google TV Streamer:',
      ...(g ? g.reportLines() : ['(not running)']).map((x) => `  ${x}`),
      'LG TVs:',
      ...(l ? l.reportLines(order) : ['(not running)']).map((x) => `  ${x}`),
    ].join('\n');
  });
  // Sound on the phone (tv/phonesound.ts): from memory and the state store only; nothing is asked of any device here.
  await step('Sound on the phone (the picture on the TV, the sound on the phone; in fixed words)', async () => {
    const { phoneSound, phoneSoundReport, findFfmpeg } = await import('../tv/phonesound.ts');
    return phoneSoundReport(phoneSound.instance, findFfmpeg());
  });
  // The self-test of the ways to watch (tv/selftest.ts): the run now and the last run of each screen, in fixed words.
  await step('Self-test of the ways to watch (each way on each device: every step ok, failed or not known, in fixed words)', async () => {
    const { selfTest, selfTestReport } = await import('../tv/selftest.ts');
    return selfTestReport(selfTest.instance);
  });
  // The Mac's application firewall (system/firewall.ts), read as a normal user and never changed: an Apple TV or a
  // Cast TV that never asks Core for its film is most often kept out by it. Core's program is never named by its path.
  await step(
    "The Mac's firewall (read, never changed; whether an Apple TV or a TV can reach CineHarbor)",
    async () => {
      const { firewall, describeFirewall } = await import('./firewall.ts');
      return describeFirewall(await firewall.read());
    },
    5000,
  );
  // The path to the screen (tv/screenpath.ts): counts and the last walk, in fixed words; nothing is asked of any TV.
  await step('The path to the screen (which TV input and switcher port each player goes through)', async () => {
    const { screenPaths, pathReport } = await import('../tv/screenpath.ts');
    return screenPaths.instance ? pathReport(screenPaths.instance).join('\n') : '(not running)';
  });
  await step('AV1 (what each TV plays, and AV1 downloads counted)', async () => {
    if (!d.state) return '(no state)';
    const { av1Report } = await import('../tv/av1report.ts');
    return av1Report((k) => d.state!.get(k));
  });
  await step('Plex — recently watched (newest first)', async () => {
    const sec = d.secrets.get();
    if (!sec.plexToken) return '(Plex not connected)';
    const { PlexClient } = await import('../plex/plex.ts');
    const plex = new PlexClient(sec.plexToken, sec.plexClientId ?? 'cineharbor');
    type H = { title?: string; grandparentTitle?: string; parentIndex?: number; index?: number; type?: string; viewedAt?: number; accountID?: number; deviceID?: number };
    const [h, dev, acc] = await Promise.all([
      plex.raw<{ MediaContainer: { Metadata?: H[] } }>(`/status/sessions/history/all?sort=viewedAt:desc&viewedAt%3E%3E=${Math.floor(Date.now() / 1000) - 30 * 86_400}&X-Plex-Container-Start=0&X-Plex-Container-Size=300`).catch(() => null),
      plex.raw<{ MediaContainer: { Device?: { id: number; name?: string; platform?: string }[] } }>('/devices').catch(() => null),
      plex.raw<{ MediaContainer: { Account?: { id: number; name?: string }[] } }>('/accounts').catch(() => null),
    ]);
    if (!h) return '(history not available)';
    const devices = new Map((dev?.MediaContainer.Device ?? []).map((x) => [x.id, x.name || x.platform || `device ${x.id}`]));
    const accounts = new Map((acc?.MediaContainer.Account ?? []).map((x) => [x.id, x.name || `account ${x.id}`]));
    const rows = (h.MediaContainer.Metadata ?? []).sort((a, b) => (b.viewedAt ?? 0) - (a.viewedAt ?? 0)).slice(0, 40);
    if (!rows.length) return '(nothing watched yet)';
    return rows
      .map((x) => {
        const when = x.viewedAt ? new Date(x.viewedAt * 1000).toISOString().slice(0, 16).replace('T', ' ') : '?';
        const what = x.type === 'episode' ? `${x.grandparentTitle ?? '?'} S${String(x.parentIndex ?? 0).padStart(2, '0')}E${String(x.index ?? 0).padStart(2, '0')} ${x.title ?? ''}` : (x.title ?? '?');
        const who = [x.deviceID != null ? devices.get(x.deviceID) : null, x.accountID != null && accounts.size > 1 ? accounts.get(x.accountID) : null].filter(Boolean).join(' · ');
        return `${when}  ${what}${who ? `  [${who}]` : ''}`;
      })
      .join('\n');
  });
  await step('Recently watched page (what the app shows)', async () => {
    const sec = d.secrets.get();
    const { recentlyWatched, removedSummary } = await import('../plex/history.ts');
    // How many titles removed through CineHarbor the list leaves out (no title, no id), and since when.
    const removed = d.state ? removedSummary(d.state) : 'Removed through CineHarbor: (no stored state)';
    if (!sec.plexToken) return `${removed}\n(Plex not connected)`;
    const { PlexClient } = await import('../plex/plex.ts');
    // The player id each card was named by (first letters) and how it was found: ids only, in the cards' order.
    const trace: string[] = [];
    const list = await recentlyWatched(new PlexClient(sec.plexToken, sec.plexClientId ?? 'cineharbor'), d.stack.engines(), d.state, 25, undefined, trace);
    const rows = list.map((w) => `${w.at.slice(0, 16).replace('T', ' ')}  ${w.title}${w.episode ? ` ${w.episode}` : ''}  ${w.finished ? '✓' : w.progress != null ? `${w.progress}%` : 'opened'}${w.device ? `  [${w.device}]` : ''}${w.href ? '' : '  (not linked)'}`).join('\n');
    const players = trace.length ? `\nPlayers of the cards, in order (Plex's id, first letters; how it was found): ${trace.map((x, i) => `${i + 1} ${x}`).join(' · ')}` : '';
    return `${removed}\n${rows || '(empty)'}${players}`;
  });
  // Plex reads a subtitle file's language from its name alone; the subtitle engine reads the text. When the two
  // disagree the window says "Hebrew" and the TV "Unknown": here, for what plays now and the two titles watched last.
  await step('Subtitle files beside the titles played last, and what Plex lists for them (no names)', async () => {
    const sec = d.secrets.get();
    if (!sec.plexToken) return '(Plex not connected)';
    const { PlexClient } = await import('../plex/plex.ts');
    const { volumeMounted } = await import('./disks.ts');
    const plex = new PlexClient(sec.plexToken, sec.plexClientId ?? 'cineharbor');
    const root = d.settings.get().libraryRoot;
    const roots = [root, ...(d.settings.get().libraryDisks ?? []).map((x) => x.root)].filter((x): x is string => !!x);
    return sidecarSection((p) => plex.raw(p), roots, volumeMounted, undefined, undefined, d.asked && d.state ? { served: (key) => plex.streamText(key), sidecar: (key) => plex.sidecarText(key, probeClientId(d.state!)) } : null);
  });
  await step('Plex — playback (sessions, server settings, recent errors)', async () => {
    const sec = d.secrets.get();
    if (!sec.plexToken) return '(Plex not connected)';
    const { PlexClient } = await import('../plex/plex.ts');
    const plex = new PlexClient(sec.plexToken, sec.plexClientId ?? 'cineharbor');
    const out: string[] = [];
    // Who is playing what, from where, and how (direct / transcode).
    type S = { title?: string; grandparentTitle?: string; duration?: number; viewOffset?: number; Player?: { machineIdentifier?: string; product?: string; platform?: string; title?: string; state?: string; local?: boolean; relayed?: boolean; secure?: boolean; address?: string }; Session?: { location?: string; bandwidth?: number }; TranscodeSession?: Record<string, unknown>; Media?: { videoResolution?: string; audioCodec?: string; videoCodec?: string; Part?: { decision?: string; Stream?: { streamType?: number; selected?: boolean; decision?: string }[] }[] }[] };
    // Players that could be told to play something ("Watch on TV"): what the server sees right now.
    const cl = await plex.raw<{ MediaContainer: { Server?: { name?: string; product?: string; platform?: string; machineIdentifier?: string; protocolCapabilities?: string; address?: string; port?: number }[] } }>('/clients').catch(() => null);
    const players = cl?.MediaContainer.Server ?? [];
    out.push(`Players the server can control: ${players.length}`);
    // The same question to plex.tv: is Plex for Apple TV a player of the account there (it is not among the server's
    // players above)? By product, what each provides and its connections' forms only: never a name or an address.
    const { resourceLines } = await import('../tv/appletv/playitem.ts');
    const res = await plex.resources().catch(() => null);
    out.push(...resourceLines(Array.isArray(res) ? (res as never) : null));
    for (const p of players) out.push(`  ${p.name ?? '?'} · ${p.product ?? '?'} / ${p.platform ?? '?'} · capabilities=${p.protocolCapabilities ?? '?'} · ${p.address ?? '?'}:${p.port ?? '?'}`);
    // Everything Plex says about each player (ids shortened): tells same-model TVs apart, or shows they share an id.
    for (const p of players) {
      const raw = Object.entries(p as Record<string, unknown>)
        .filter(([, v]) => typeof v !== 'object')
        .map(([k, v]) => `${k}=${/identifier|token/i.test(k) ? String(v).slice(0, 8) : String(v)}`)
        .join(' ');
      out.push(`    ${raw}`);
    }
    const ses = await plex.raw<{ MediaContainer: { Metadata?: S[] } }>('/status/sessions').catch(() => null);
    const list = ses?.MediaContainer.Metadata ?? [];
    out.push(`Playing now: ${list.length}`);
    // Whether Plex converts what plays, and how fast (tv/converting.ts). A TV that CineHarbor follows is listed by
    // Core's own progress reports, an entry that carries no conversion: Plex's list of running conversions tells.
    const { conversionOf, conversionLines, readConversion, plexReasons, subtitleWay } = await import('../tv/converting.ts');
    const tcs = await plex.raw<{ MediaContainer?: { TranscodeSession?: unknown } }>('/transcode/sessions').catch(() => null);
    const tcEl = tcs?.MediaContainer?.TranscodeSession;
    const running: unknown[] | null = tcs?.MediaContainer ? (Array.isArray(tcEl) ? tcEl : tcEl ? [tcEl] : []) : null;
    // Whether each player is a paired Apple TV (the mini player's remote), and if not why: the address by its form only.
    const { appleTvPairing, addressForm } = await import('../tv/appletv/pairing.ts');
    const atv = appleTvPairing.instance;
    for (const m of list) {
      const match = atv ? atv.matchOf({ product: m.Player?.product, address: m.Player?.address }) : null;
      out.push(`  a player's address: ${addressForm(m.Player?.address)} · a paired Apple TV: ${!match ? 'not known (no pairing running)' : 'id' in match ? 'yes' : `no (${match.why})`}`);
      const conv = conversionOf(ses, (m.Player?.machineIdentifier ?? '').replace(/^cineharbor-tv-/, ''), running, m.duration);
      out.push(
        `  ${m.grandparentTitle ? `${m.grandparentTitle} — ` : ''}${m.title} on ${m.Player?.product ?? '?'} / ${m.Player?.platform ?? '?'} (${m.Player?.title ?? ''}) state=${m.Player?.state} ${m.Session?.location ?? ''} local=${m.Player?.local} relayed=${m.Player?.relayed} secure=${m.Player?.secure} bandwidth=${m.Session?.bandwidth ?? '?'}` +
          `\n    media: ${m.Media?.[0]?.videoResolution ?? '?'} ${m.Media?.[0]?.videoCodec ?? ''} ${m.Media?.[0]?.audioCodec ?? ''} decision=${m.Media?.[0]?.Part?.[0]?.decision ?? '?'}` +
          conversionLines(conv, typeof m.viewOffset === 'number' ? m.viewOffset : null).map((l) => `\n    ${l}`).join('') +
          `\n    ${subtitleWay(m, conv, running)}`,
      );
    }
    out.push(`Conversions Plex runs now: ${running ? running.length : 'not known (Plex did not answer)'}`);
    for (const t of running ?? []) out.push(conversionLines(readConversion(t)).map((l) => `  ${l}`).join('\n'), '');
    // Server settings that decide whether a device can play.
    const prefs = await plex.raw<{ MediaContainer: { Setting?: { id: string; value: unknown }[] } }>('/:/prefs').catch(() => null);
    const want = ['secureConnections', 'allowedNetworks', 'LanNetworksBandwidth', 'customConnections', 'RelayEnabled', 'PublishServerOnPlexOnlineKey', 'ManualPortMappingMode', 'TranscoderQuality', 'HardwareAcceleratedCodecs', 'TranscoderTempDirectory', 'WanPerStreamMaxUploadRate', 'enableIPv6'];
    const set = (prefs?.MediaContainer.Setting ?? []).filter((x) => want.includes(x.id)).map((x) => `${x.id}=${JSON.stringify(x.value)}`);
    out.push('', `Server settings: ${set.join(' · ') || '(not readable)'}`);
    // Recent errors and playback lines from Plex's own log on the Mac.
    const logFile = path.join(os.homedir(), 'Library', 'Logs', 'Plex Media Server', 'Plex Media Server.log');
    if (fs.existsSync(logFile)) {
      const tail = tailFile(logFile, 20000).split('\n');
      // Why Plex converts, in its own words (what follows the title on its lines about choosing how to play).
      const reasons = plexReasons(tail);
      out.push('', `Plex's own reasons for converting (from its log, the newest last): ${reasons.length ? '' : '(none in the last lines)'}`, ...reasons.map((r) => `  ${r}`));
      const lines = tail
        .filter((l) => !/Error replying to broadcast packet|PhotoTranscoder|GET \/photo\/|progress\/stream/.test(l))
        .filter((l) => /ERROR|WARN|Transcode|transcoder|Streaming Brain|MDE:|decision|Apple ?TV|tvOS|\/library\/parts|\/video\/:\/transcode|timeline|Completed: \[[^\]]*\] [45]\d\d /i.test(l))
        .slice(-250)
        .map((l) => l.replace(/X-Plex-Token=[^&\s]+/g, 'X-Plex-Token=…').replace(/[A-Za-z0-9_-]{20,}(?=["&\s])/g, '…'));
      out.push('', `Plex Media Server.log (errors / playback, last ${lines.length} lines):`, ...lines);
    } else out.push('', '(Plex Media Server.log not found)');
    return out.join('\n');
  });
  await step('Bazarr — status', () => d.stack.bazarr().status());
  await step('Organize', () => {
    const items = d.organizer.items();
    const count = (f: (i: (typeof items)[number]) => boolean) => items.filter(f).length;
    return { ...d.organizer.status(), items: items.length, unidentified: count((i) => i.reason === 'unidentified' && (i.kind === 'movie' || i.kind === 'tv')), done: count((i) => i.status === 'done'), errors: count((i) => i.status === 'error') };
  });

  section(`CineHarbor logs (${LOG_DIR})`);
  try {
    for (const f of fs.readdirSync(LOG_DIR).filter((x) => x.endsWith('.log'))) {
      out.push(`--- ${f} (last 1500 lines) ---`, tailFile(path.join(LOG_DIR, f), 1500));
    }
  } catch (err) {
    out.push(`(no log folder: ${err})`);
  }

  for (const c of CONTAINERS) {
    await step(`Engine log — ${c} (last 300 lines)`, async () => {
      const lines: string[] = []; // container logs come on both stdout and stderr
      await docker(['logs', '--tail', '300', '--timestamps', `cineharbor-${c}`], (l) => lines.push(l));
      // Never a site's page an engine dumped into its log (the account's name, id and figures are on it).
      return withoutPages(lines).join('\n');
    });
  }

  const secrets = secretPieces(Object.values(d.secrets.get()).filter((v): v is string => typeof v === 'string'));
  if (skipped.length) out.splice(1, 0, `(the report took too long: ${skipped.length} sections were skipped, each says so in its place: ${skipped.join('; ')})`);
  let text = redact(out.join('\n'), secrets);
  // Each installed private site's account name and id, wherever a section printed them.
  for (const site of sites()) if (d.state) text = maskSiteUser(text, site.accountUser?.(d.state));
  return text + '\n';
}

/**
 * Reports sent with "Send for analysis" go to the user's own private GitHub repo, through a
 * fine-grained token that can write to that repo only. The repo is detected from the token.
 */
const GH = { Accept: 'application/vnd.github+json', 'User-Agent': 'CineHarbor', 'X-GitHub-Api-Version': '2022-11-28' };

export async function detectDiagnosticsRepo(token: string): Promise<string | null> {
  const res = await fetch('https://api.github.com/user/repos?per_page=100', { headers: { ...GH, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(res.status === 401 ? 'token_rejected' : `github_${res.status}`);
  const repos = ((await res.json()) as { full_name: string; permissions?: { push?: boolean } }[]).filter((r) => r.permissions?.push !== false);
  return (repos.find((r) => /diagnostic/i.test(r.full_name)) ?? (repos.length === 1 ? repos[0] : undefined))?.full_name ?? null;
}

/** Uploads report files to the diagnostics repo. Returns the folder they were written to. */
export async function sendDiagnostics(token: string, repo: string, files: Record<string, string>): Promise<string> {
  const folder = `reports/${new Date().toISOString().replace(/[:.]/g, '-')}`;
  for (const [name, text] of Object.entries(files)) {
    const put = () =>
      fetch(`https://api.github.com/repos/${repo}/contents/${folder}/${name}`, {
        method: 'PUT',
        headers: { ...GH, Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: `Diagnostics ${VERSION} ${folder}`, content: Buffer.from(text, 'utf8').toString('base64') }),
        signal: AbortSignal.timeout(60_000),
      });
    let res = await put();
    // 409: another report was written to the repository at the same moment (e.g. a manual send and the
    // one after an update) — try again a few times.
    for (let i = 0; i < 3 && res.status === 409; i++) {
      await new Promise((r) => setTimeout(r, 2000 + i * 2000));
      res = await put();
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      throw new Error(res.status === 401 || res.status === 403 || res.status === 404 ? 'token_rejected' : `upload_failed: ${res.status} ${body.message ?? ''}`);
    }
  }
  return folder;
}

/**
 * A pack's own byte counters in the torrent list (6 Dec 2026: two the private site packs that took nothing were not removed, and
 * the report could not say whether a byte had been downloaded or uploaded): exact bytes for the packs category only.
 */
export function packBytes(t: { category?: string; downloaded?: number; uploaded?: number; size?: number; total_size?: number; save_path?: string }): string {
  if (t.category !== 'cineharbor-packs') return '';
  const n = (v?: number) => (v == null ? '?' : String(v));
  // Which disk it is saved on (7 Dec 2026: packs go to their show's own disk when it takes downloads, `packHome`).
  const disk = t.save_path ? `, on disk ${diskOfContainerPath(t.save_path) ?? 'not known'}` : '';
  return ` bytes: down ${n(t.downloaded)}, up ${n(t.uploaded)}, wanted ${n(t.size)} of ${n(t.total_size)}${disk}`;
}
