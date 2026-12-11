/**
 * macOS indexing (Spotlight, and the media analysis that follows it) of the external disks: it reads every
 * video file, competing with copying and downloads on a spinning disk (a library copy fell to 2 MB/s).
 * Without the Mac's password CineHarbor can leave a ".metadata_never_index" marker at the top of each
 * external disk (honoured by macOS when it starts indexing a disk, that is at its next mount) and ask
 * "mdutil -i off" as the user; where that is not enough, the same is asked as administrator, with the
 * password, on the Mac's own screen.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { listDisks, volumeMounted } from './disks.ts';

const run = promisify(execFile);
export const MARKER = '.metadata_never_index';
export const MDUTIL = '/usr/bin/mdutil';
export const STAT = '/usr/bin/stat';
/** A tool of the Mac that outlives its limit is ended for good (a plain ask to end can be ignored). */
const KILL = 'SIGKILL' as const;
/** A volume's device node, in the only shape the Mac gives it. */
const DEVICE = /^\/dev\/disk\d+(s\d+)*$/;

export interface IndexingState {
  name: string;
  mount: string;
  /** The volume's device node as the disks list has it ("/dev/disk4s1"). */
  device?: string;
  /** From "mdutil -s": on, off, or unknown (not answered). */
  indexing: 'on' | 'off' | 'unknown';
  marker: boolean;
  /** Since when the marker is there (the file's own time), when it could be read. */
  markerSince?: number;
  /** What "mdutil -s" printed (for the log). */
  raw?: string;
}

/** "mdutil -s" output → on/off. */
export function parseMdutil(out: string): 'on' | 'off' | 'unknown' {
  if (/Indexing (and searching )?disabled|Indexing disabled|Spotlight server is disabled/i.test(out)) return 'off';
  if (/Indexing enabled/i.test(out)) return 'on';
  return 'unknown';
}

const externals = async () => (await listDisks().catch(() => [])).filter((d) => d.external && !d.readOnly && d.mountPoint.startsWith('/Volumes/'));

/**
 * Leaves the marker at the top of one disk, when it is not there yet. The disk is asked for right before the
 * write, as `makeDirOnDisk` does: the path of a disk that is away is a folder on the Mac's own disk, and a file
 * written there is what brings the real disk back as "<name> 1". Never throws.
 *
 * Asynchronous on purpose (docs 11.30): on 10 Dec 2026 macOS held a write to an external disk until a window on the
 * Mac's screen was answered, for hours. A synchronous write there holds Core's own thread with it, and every page goes
 * silent; this one waits in a helper thread of its own, and Core goes on answering.
 */
export async function leaveMarker(mount: string): Promise<'added' | 'there' | 'not_mounted' | 'failed'> {
  try {
    if (!mac.mounted(mount)) return 'not_mounted';
    const f = path.join(mount, MARKER);
    if (await fs.promises.access(f).then(() => true, () => false)) return 'there';
    await fs.promises.writeFile(f, '');
    return 'added';
  } catch {
    return 'failed';
  }
}

/**
 * The marker on one disk right now (a disk just erased, a disk just added to the library): macOS honours it
 * when it starts indexing a disk, so the sooner the better. Never throws and never fails or holds its caller:
 * it runs on by itself, and what went wrong is logged; the 10-minute round tries again.
 */
export function markNow(mount: string, log: (m: string) => void): Promise<void> {
  return leaveMarker(mount)
    .then((r) => {
      if (r === 'added') log(`Asked macOS not to index: ${path.basename(mount)}`);
      else if (r !== 'there') log(`Indexing: the marker was not left on ${mount} (${r === 'not_mounted' ? 'the disk is not connected there' : 'it could not be written'}); the 10-minute round tries again`);
    })
    .catch(() => {
      /* a log that fails is not the caller's failure either */
    });
}

/**
 * Leaves the marker on every external disk (no password needed). Returns the disks it was added to. One round at a
 * time: a round still waiting on a disk that does not answer is not joined by another every ten minutes, each holding
 * one more of the few helper threads.
 */
let marking: Promise<string[]> | null = null;
export function markNoIndex(): Promise<string[]> {
  marking ??= (async () => {
    const added: string[] = [];
    for (const d of await externals()) if ((await leaveMarker(d.mountPoint)) === 'added') added.push(d.name);
    return added;
  })().finally(() => (marking = null));
  return marking;
}

/** Since when the marker is on this disk (its file's own time); undefined: no marker, or not read. */
export function markerSince(mount: string): number | undefined {
  try {
    const st = fs.statSync(path.join(mount, MARKER));
    return Math.round(st.birthtimeMs || st.mtimeMs) || undefined;
  } catch {
    return undefined;
  }
}

export async function indexingStates(): Promise<IndexingState[]> {
  const out: IndexingState[] = [];
  for (const d of await externals()) {
    const s = await run(MDUTIL, ['-s', d.mountPoint], { timeout: 10_000, killSignal: KILL }).then((r) => `${r.stdout}${r.stderr}`, (e: { stdout?: string; stderr?: string }) => `${e.stdout ?? ''}${e.stderr ?? ''}`);
    const since = markerSince(d.mountPoint);
    out.push({ name: d.name, mount: d.mountPoint, device: d.device, indexing: parseMdutil(s), marker: fs.existsSync(path.join(d.mountPoint, MARKER)), ...(since ? { markerSince: since } : {}), raw: s.replace(/\s+/g, ' ').trim().slice(0, 200) });
  }
  return out;
}

/** The report's line for one disk: its indexing, the marker and since when it is there, what mdutil printed. */
export function reportLine(x: IndexingState): string {
  const marker = x.marker ? ` (marker set${x.markerSince ? ` since ${new Date(x.markerSince).toISOString()}` : ''})` : '';
  return `macOS indexing on ${x.name}: ${x.indexing}${marker} — mdutil: ${x.raw ?? ''}`;
}

/** A word for the shell, in single quotes: nothing inside them means anything to the shell (an apostrophe closes, is written escaped, and opens again). */
const q = (m: string) => `'${m.replace(/'/g, `'\\''`)}'`;

/**
 * The shell command run as administrator: indexing off on these disks. Nothing else is run as administrator:
 * mdutil, stat, and (only when every way failed) ls and id; the rest is the shell's own words.
 *
 * Each disk has a block of its own. First it is asked whether the disk is still there, as `volumeMounted` asks:
 * the device number of its mount differs from that of /Volumes. The prompt may wait minutes for the password,
 * and the path of a disk that went away meanwhile is a folder on the Mac's own disk: for such a disk the block
 * prints "<path> gone: not mounted" and runs nothing ("could not find out" counts as gone).
 * Then the ways are tried in order, and the first that works ends the tries:
 *   A  mdutil -i off -d <path>            (indexing off, and Spotlight's activity on the volume off)
 *   B  mdutil -i off <macOS's own path for it under /System/Volumes/Data>
 *   C  mdutil -i off <path>
 *   D  mdutil -i off <the volume's device node>   (only when the disks list gave one)
 *   E  cd into the disk, then mdutil -i off .
 * When none worked: "ls -ldn <path>" and "id -u" (numbers only: never a login name), so the report shows what
 * the administrator's shell sees. Always "mdutil -s <path>" at the end (S). Each step prints its letter, what
 * the tool printed and its exit code.
 *
 * "Worked" is an exit code of 0 AND no line that starts with "Error" (straight, or after the one tab mdutil
 * indents its answers with): "/Volumes/X could not be resolved" came back twice from a run whose chain stopped
 * at the first form, so the exit code alone is not believed. A disk's own name does not count ("Mirror").
 * Each disk on its own (one that refuses must not stop the others), and always a success at the end: whether
 * it worked is read back with "mdutil -s" afterwards, as the user.
 * Everything is printed, and Core reads it from the prompt's own output: no file is written anywhere (a file
 * at a fixed place in /tmp, written as administrator, could be made to point at any file of the Mac).
 * Every path is in single quotes; the device node is taken only in the shape the Mac gives it.
 */
export function adminCommand(disks: { mount: string; device?: string }[]): string {
  const data = (m: string) => q(m.replace(/^\/Volumes\//, '/System/Volumes/Data/Volumes/'));
  const off = `${MDUTIL} -i off`;
  const one = (d: { mount: string; device?: string }) => {
    const m = q(d.mount);
    const tries = [`t A ${off} -d ${m}`, `t B ${off} ${data(d.mount)}`, `t C ${off} ${m}`, ...(d.device && DEVICE.test(d.device) ? [`t D ${off} ${q(d.device)}`] : []), `t E e ${m}`, `{ t ls /bin/ls -ldn ${m}; t id /usr/bin/id -u; }`];
    return `{ if m ${m}; then ${tries.join(' || ')}; t S ${MDUTIL} -s ${m}; else printf '%s gone: not mounted\\n' ${m}; fi; } 2>&1 || true`;
  };
  return [
    // A line break and a tab, for telling where a line of a tool's answer starts.
    `n=$(printf '\\nx'); n=\${n%x}; b=$(printf '\\t')`,
    // One step: its letter, what it printed, its exit code; it "worked" only with exit 0 and no line starting with "Error".
    `t() { l="$1"; shift; o=$("$@" 2>&1); r=$?; printf '%s: %s [exit %s]\\n' "$l" "$o" "$r"; [ "$r" -eq 0 ] || return 1; case "$o" in Error*|"$b"Error*|*"$n"Error*|*"$n$b"Error*) return 1;; esac; return 0; }`,
    // Way E. It runs inside t's "$( )", which is a shell of its own: the cd does not last.
    `e() { cd "$1" && ${MDUTIL} -i off .; }`,
    // Is the disk there? Both numbers read, and not the same.
    `m() { a=$(${STAT} -f %d "$1" 2>/dev/null) && v=$(${STAT} -f %d /Volumes 2>/dev/null) && [ -n "$a" ] && [ -n "$v" ] && [ "$a" != "$v" ]; }`,
    ...disks.map(one),
    'true',
  ].join('; ');
}

/** The command as an AppleScript text: inside its double quotes only the backslash and the double quote mean anything. */
export function appleScriptFor(cmd: string): string {
  return `do shell script "${cmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" with administrator privileges with prompt "CineHarbor wants to stop macOS indexing (Spotlight) on your library disks, so copying and downloads are not slowed down."`;
}

/** The Mac's side (replaced in tests): what each disk says, mdutil as the user, the password prompt, the disk being there. */
export const mac = {
  states: () => indexingStates(),
  /** mdutil as the user (no password). Never throws: what it printed, whatever its exit code. */
  asUser: (args: string[]): Promise<string> => run(MDUTIL, args, { timeout: 20_000, killSignal: KILL }).then((r) => `${r.stdout}${r.stderr}`, (e: { stdout?: string; stderr?: string; message?: string }) => `${e.stdout ?? ''}${e.stderr ?? ''}` || String(e.message ?? e)),
  /** The password prompt; what the script printed (AppleScript hands it back with its own line ends). */
  askAsAdmin: (script: string): Promise<string> => run('/usr/bin/osascript', ['-e', script], { timeout: 5 * 60_000, killSignal: KILL }).then((r) => String(r.stdout ?? '')),
  /** Is this the top of an external disk that is connected right now? */
  mounted: (mount: string): boolean => /^\/Volumes\/[^/]+$/.test(mount) && volumeMounted(mount),
};

/** `log`: lines for Core's log (what macOS answered, whole); they are not for the screen. */
export type StopResult = { ok: boolean; error?: string; disks: string[]; log?: string[] };
/** The password prompt on the Mac's screen right now, if any. */
let asking: Promise<StopResult> | null = null;

/**
 * Turns indexing off for good on every external disk where it is on. First as the user, with no password; only
 * for what is still on after that macOS asks for the password on the Mac's screen (someone must be there, or
 * connected by screen sharing); up to 5 minutes to answer.
 * One prompt at a time: a second tap (another device, or a retry after the connection was cut while
 * waiting) waits for the prompt already on the screen instead of opening another one.
 */
export function stopIndexingWithPassword(): Promise<StopResult> {
  asking ??= askToStopIndexing().finally(() => (asking = null));
  return asking;
}

/** One line for the log: everything macOS answered, up to 2,000 characters, paths kept. */
const oneLine = (head: string, text: string) => `${head} ${text.replace(/\s+/g, ' ').trim().slice(0, 2000) || '(nothing)'}`;

async function askToStopIndexing(): Promise<StopResult> {
  // Only disks that are there: the path of one that is away is a folder on the Mac's own disk.
  const on = (await mac.states()).filter((s) => s.indexing !== 'off' && mac.mounted(s.mount));
  if (!on.length) return { ok: true, disks: [] };
  const log: string[] = [];
  // As the user first: on some disks that is enough, and then nobody has to be at the Mac.
  const user: string[] = [];
  for (const s of on) {
    if (!mac.mounted(s.mount)) continue;
    user.push(await mac.asUser(['-i', 'off', s.mount]).catch((e) => String(e)));
    user.push(await mac.asUser(['-d', s.mount]).catch((e) => String(e)));
  }
  log.push(oneLine('Indexing: as the user, macOS said:', user.join(' | ')));
  // Read again (the tries took a while; a disk may have gone): only what is still not off, and still there, is
  // asked of the administrator. The script asks once more itself, right before each disk's tries.
  const now = await mac.states();
  const left = now.filter((s) => s.indexing !== 'off' && on.some((x) => x.mount === s.mount) && mac.mounted(s.mount));
  const offNow = (after: IndexingState[]) => on.filter((s) => after.some((x) => x.mount === s.mount && x.indexing === 'off')).map((s) => s.name);
  if (!left.length) return { ok: true, disks: offNow(now), log };
  let said: string;
  try {
    said = String((await mac.askAsAdmin(appleScriptFor(adminCommand(left)))) ?? '');
  } catch (err) {
    const e = err as { stderr?: string; killed?: boolean; signal?: string };
    const why = (e.stderr ?? '').trim() || (err instanceof Error ? err.message.split('\n').slice(-2).join(' ') : String(err));
    return { ok: false, error: /-128|User canceled|cancelled/i.test(why) ? 'cancelled' : e.killed || /timed out|ETIMEDOUT|SIGTERM|SIGKILL/i.test(why) ? 'no_answer' : why.slice(-300), disks: offNow(now), log };
  }
  const after = await mac.states();
  const still = after.filter((s) => s.indexing === 'on' && on.some((x) => x.mount === s.mount));
  log.push(oneLine('Indexing: macOS said:', said));
  if (still.length) return { ok: false, error: `still_on: ${still.map((s) => s.name).join(', ')}`, disks: on.filter((s) => !still.some((x) => x.mount === s.mount)).map((s) => s.name), log };
  return { ok: true, disks: on.map((s) => s.name), log };
}

/** Opens Spotlight's settings on the Mac (to add the disks to "Search Privacy" by hand). */
export async function openSpotlightSettings(): Promise<void> {
  await run('/usr/bin/open', ['x-apple.systempreferences:com.apple.Spotlight-Settings.extension'], { timeout: 10_000 }).catch(() => run('/usr/bin/open', ['-b', 'com.apple.systempreferences'], { timeout: 10_000 }));
}
