/**
 * How macOS ranks the service. Installations made before 0.9.228 registered it with launchd as a
 * "Background" job. macOS then holds back the service and every program it starts: a child keeps the type
 * for its whole life, with the lowest claim on the processor and on the disks. A library copy (rsync) was
 * left with almost nothing whenever another program read the same disk — Plex's nightly tasks stopped a
 * copy for hours, night after night.
 *
 * The installer writes "Interactive" now, but an update never runs the installer again, so here the one
 * word is changed in the file of an installation that still says "Background". Nothing is reloaded or
 * restarted: launchd reads the file the next time it loads the service (a login, a restart of the Mac),
 * and a copy that is running keeps the type it started with.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/** The service's launchd file, as scripts/install.sh writes it. */
export const SERVICE_FILE = path.join(os.homedir(), 'Library', 'LaunchAgents', 'app.cineharbor.core.plist');

/** The service's type in its launchd file: what macOS uses from the next time it loads the service. */
export function serviceTypeInFile(text: string): string {
  if (text.startsWith('bplist')) return 'not readable here (the file is in macOS\'s binary form)';
  return /<key>ProcessType<\/key>\s*<string>([^<]*)<\/string>/.exec(text)?.[1] ?? 'not set (standard)';
}

/** macOS's own check that a file is a whole property list. No plutil (not a Mac): not known, so "no". */
function wholePlist(file: string): boolean {
  try {
    execFileSync('/usr/bin/plutil', ['-lint', file], { timeout: 5_000, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * "Background" → "Interactive" in the service file. `changed`: done; `unchanged`: nothing to do (no such
 * file, or it says something else); `refused`: the file would not have come out whole, so it was left alone.
 */
export function makeServiceInteractive(file = SERVICE_FILE, whole: (f: string) => boolean = wholePlist): 'changed' | 'unchanged' | 'refused' {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return 'unchanged'; // not installed as a service (a developer's run)
  }
  // Rewritten by hand into macOS's binary form: not ours to edit as text (its words are still readable in it).
  if (text.startsWith('bplist')) return text.includes('Background') ? 'refused' : 'unchanged';
  const next = text.replace(/(<key>ProcessType<\/key>\s*<string>)Background(<\/string>)/, '$1Interactive$2');
  if (next === text) return 'unchanged';
  // Only that one word may differ, in a file that still has everything launchd needs.
  const sound = next.length === text.length + 1 && ['<key>Label</key>', '<key>ProgramArguments</key>'].every((k) => next.includes(k)) && next.trimEnd().endsWith('</plist>');
  if (!sound) return 'refused';
  // Written beside the file and moved over it in one step: the service file is never half-written.
  const draft = `${file}.new`;
  try {
    // A draft of our own making: a leftover one would keep its old permissions, and launchd skips a
    // service file that others may write to. Flushed to the disk before the move, so that a power cut
    // right after cannot leave an empty file in its place.
    fs.rmSync(draft, { force: true });
    const mode = fs.statSync(file).mode & 0o755;
    const fd = fs.openSync(draft, 'wx', mode);
    try {
      fs.writeSync(fd, next);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(draft, mode);
    if (!whole(draft)) {
      fs.rmSync(draft, { force: true });
      return 'refused';
    }
    fs.renameSync(draft, file);
    return 'changed';
  } catch {
    fs.rmSync(draft, { force: true });
    return 'refused';
  }
}
