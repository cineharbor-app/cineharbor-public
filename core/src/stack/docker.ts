import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { STACK_DIR } from './layout.ts';
import { VERSION } from '../config.ts';
import { noteExec } from './execcount.ts';
import { chosenHostId, hostDockerBin, hostDockerEnv, HOSTS, type HostId } from './hosts.ts';

const run = promisify(execFile);

/**
 * A docker program named by hand (tests name a stand-in that never reaches a real docker), else the chosen host's
 * own (stack/hosts.ts). Read once, when this loads.
 */
const NAMED_BIN = process.env.CINEHARBOR_DOCKER_BIN;

/** The docker program for a host (the chosen one unless named); null: none on this machine. */
export function findDocker(host: HostId = chosenHostId()): string | null {
  if (NAMED_BIN && fs.existsSync(NAMED_BIN)) return NAMED_BIN;
  return hostDockerBin(host);
}

/**
 * The environment of every docker program Core starts: `DOCKER_HOST` is the host's own socket, so a call reaches the
 * chosen host and no other, whatever docker "context" the Mac has as its default (each app makes itself the default
 * when it opens). Also for a program named by hand: its stand-in can see where it was sent.
 */
export function dockerEnv(host: HostId = chosenHostId(), bin: string | null = findDocker(host)): NodeJS.ProcessEnv {
  return bin ? hostDockerEnv(host, bin) : { ...process.env, DOCKER_HOST: `unix://${HOSTS[host].socket}` };
}

export async function dockerReady(host: HostId = chosenHostId()): Promise<boolean> {
  const bin = findDocker(host);
  if (!bin) return false;
  try {
    await run(bin, ['info', '--format', '{{.ServerVersion}}'], { timeout: 10_000, env: dockerEnv(host, bin) });
    return true;
  } catch {
    return false;
  }
}

/**
 * How long a docker command may take. One that never returns kept the engines' start "running" for ever,
 * and everything that first stops the engines (a disk switch, Stop everything, a disconnect) waited
 * behind it. Downloading images and starting the engines are given much longer than the rest.
 */
export const dockerLimitMs = (args: string[]) => (args.includes('pull') ? 60 : args.includes('up') ? 30 : 5) * 60_000;

/**
 * The docker commands running now, by the id of their process group. Each runs in a group of its own (below), so it
 * no longer ends with Core's group when Core ends, as it did under launchd: a `compose up` cut by an update would go
 * on beside the next Core's own start (rule 4 across a restart). So Core ends them all when it exits (`process.exit`
 * from an update, the end of a SIGTERM through `endCore`, an error that stops Core). A SIGKILL of Core runs no handler
 * and leaves them; each still ends by its own limit.
 */
const live = new Set<number>();
let exitHooked = false;
function endLiveDocker() {
  for (const pid of live) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  live.clear();
}

/**
 * "The engines that use the library disks are known stopped by Core's own stop": a file written after a `compose stop`
 * that ended well, taken back before any docker command that can start a container (`up`, `start`, `restart`, `run`),
 * whether it goes on to work or not. Their rule is "unless stopped", so a container stopped this way stays stopped when
 * OrbStack opens again: the host may then be opened with a library disk away (stack/hostrestart.ts, `doApply`), and
 * only what binds no library disk (the remote-access tunnel) comes back by itself.
 */
const stoppedFile = () => path.join(STACK_DIR, 'stopped-by-core.json');
/** Counts the take-backs: a stop writes the mark only if none came while it ran (a start asked meanwhile). */
let takeBacks = 0;
export function stopSeq(): number {
  return takeBacks;
}
/** `seq`: `stopSeq()` read before the stop was asked. */
export function noteStoppedByCore(seq = takeBacks): void {
  if (seq !== takeBacks) return;
  try {
    fs.mkdirSync(STACK_DIR, { recursive: true });
    // With the version: another Core (an update, a rollback) may start containers in ways this one does not know.
    fs.writeFileSync(stoppedFile(), JSON.stringify({ at: Date.now(), version: VERSION }));
  } catch {
    /* not noted: the host stays closed where it would have been opened */
  }
}
function readStopped(): { at?: number; version?: string } | null {
  try {
    return JSON.parse(fs.readFileSync(stoppedFile(), 'utf8')) as { at?: number; version?: string };
  } catch {
    return null;
  }
}
/** Not known (no mark, an unreadable one, one of another version) means "not known stopped": the host stays closed. */
export function stoppedByCore(): boolean {
  return readStopped()?.version === VERSION;
}
function dropStopped(): void {
  try {
    fs.rmSync(stoppedFile(), { force: true });
  } catch {
    /* (rmSync with force fails only on a folder in its place) */
  }
}
const STARTS = new Set(['up', 'start', 'restart', 'run', 'unpause', 'create']);

/**
 * Per host: when Core last sent it a command that can start a container (`startAt`), and when the switch or its watch
 * last found none of CineHarbor's containers there at all (`clearAt`). A host is "known clear" only from a clear until
 * the next start sent there: the host switch may then go back beside it although its docker does not answer (its
 * containers cannot come back at its next open, there are none). Anything not known (no file, a file not readable) is
 * not clear. Written before the command runs (rule 1); a start whose mark cannot be written drops the file.
 */
type HostMarks = Partial<Record<HostId, { startAt?: number; clearAt?: number }>>;
const marksFile = () => path.join(STACK_DIR, 'host-marks.json');
function readMarks(): HostMarks {
  try {
    return JSON.parse(fs.readFileSync(marksFile(), 'utf8')) as HostMarks;
  } catch {
    return {};
  }
}
function writeMark(host: HostId, mark: 'startAt' | 'clearAt'): void {
  const m = readMarks();
  m[host] = { ...(m[host] ?? {}), [mark]: Date.now() };
  try {
    fs.mkdirSync(STACK_DIR, { recursive: true });
    fs.writeFileSync(marksFile(), JSON.stringify(m));
  } catch {
    // Not written: a start must not leave an old "clear" standing.
    if (mark === 'startAt') fs.rmSync(marksFile(), { force: true });
  }
}
export const noteHostCleared = (host: HostId): void => writeMark(host, 'clearAt');
export function hostKnownClear(host: HostId): boolean {
  const x = readMarks()[host];
  return !!x?.clearAt && (!x.startAt || x.startAt < x.clearAt);
}
function takeBackStopped(args: string[]): void {
  if (!args.some((a) => STARTS.has(a))) return;
  takeBacks++;
  dropStopped();
}
/**
 * A list of the containers that shows an engine running (any but the tunnel) proves the mark wrong, however it came
 * to be (a start outside Core, a mark left by a crash). Only a list begun after the mark was written: one begun
 * before may show the engines that the stop was taking down.
 */
export function takeBackIfRunning(containers: ContainerState[], began: number): void {
  if (!containers.some((c) => c.state === 'running' && c.service !== 'cloudflared')) return;
  const mark = readStopped();
  if (mark && (mark.at ?? 0) <= began) dropStopped();
}

/**
 * Runs `docker <args>` and streams each output line to onLine. Rejects on non-zero exit, or when it takes too long.
 * `host`: the host it is sent to, the chosen one unless named (only the host switch names one: it stops the old).
 */
export function docker(args: string[], onLine?: (line: string) => void, limitMs = dockerLimitMs(args), host: HostId = chosenHostId()): Promise<string> {
  // Before anything is run: a start that is asked, even one that fails, may have started something.
  takeBackStopped(args);
  // Each program started inside a container is counted for the report (stack/execcount.ts).
  noteExec(args);
  if (args.some((a) => STARTS.has(a))) writeMark(host, 'startAt');
  const bin = findDocker(host);
  if (!bin) return Promise.reject(new Error('docker_not_found'));
  const env = dockerEnv(host, bin);
  return new Promise((resolve, reject) => {
    // In a process group of its own (`detached`), so that the limit ends the command and its children together:
    // `docker compose` runs as a child of the docker program, which a kill of the program alone does not reach
    // (Nov 19: a list of the containers given up at its 20 s left its compose running, one more at every view).
    const child = spawn(bin, args, { detached: true, env });
    // (Synchronous, so it runs in the 'exit' handler.)
    if (!exitHooked) {
      exitHooked = true;
      process.on('exit', endLiveDocker);
    }
    const pid = child.pid;
    if (pid) live.add(pid);
    const gone = () => {
      if (pid) live.delete(pid);
    };
    // Given up at once when the limit passes (not when its output closes: a child of the command may hold that open).
    // ("timed out" is read as "worth trying again" by the engines' start.)
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      reject(new Error(`docker ${args.filter((a) => !a.startsWith('/')).slice(0, 4).join(' ')} timed out after ${limitMs >= 60_000 ? `${Math.round(limitMs / 60_000)} minutes` : `${limitMs} ms`}`));
    }, limitMs);
    timer.unref?.();
    let out = '';
    let err = '';
    const feed = (chunk: Buffer, sink: 'out' | 'err') => {
      const text = chunk.toString();
      if (sink === 'out') out += text;
      else err += text;
      if (onLine) text.split(/\r?\n/).filter(Boolean).forEach(onLine);
    };
    child.stdout.on('data', (c) => feed(c, 'out'));
    child.stderr.on('data', (c) => feed(c, 'err'));
    child.on('error', (e) => {
      gone();
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      gone();
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`docker ${args.join(' ')} failed (${code}): ${err.trim().split('\n').slice(-3).join(' ')}`));
    });
  });
}

/**
 * The one file in a tar stream as `docker cp <container>:<file> -` writes it (ustar headers, ASCII text): its content,
 * or null when the stream is not that (no ustar header, a size past the end, no regular file in it).
 */
export function oneFileFromTar(tar: string): string | null {
  for (let at = 0; at + 512 <= tar.length; ) {
    const head = tar.slice(at, at + 512);
    if (!head.replace(/\0/g, '')) return null; // the two empty blocks at the end: no file came
    if (head.slice(257, 262) !== 'ustar') return null;
    const size = parseInt(head.slice(124, 136).replace(/\0/g, '').trim() || '0', 8);
    if (!Number.isFinite(size) || at + 512 + size > tar.length) return null;
    const type = head[156];
    if (type === '0' || type === '\0') return tar.slice(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512; // a header of another kind (pax, a folder): the next one
  }
  return null;
}

/**
 * A file inside a container, read with `docker cp` (rejects when docker fails or the answer is no file). The copy is
 * made by Docker from the container's files: no program is started inside the container, as `docker exec cat` does,
 * and starting one is what stalls the engines' host now and then (stack/execcount.ts).
 */
export async function readContainerFile(container: string, file: string, limitMs: number): Promise<string> {
  const text = oneFileFromTar(await docker(['cp', `${container}:${file}`, '-'], undefined, limitMs));
  if (text === null) throw new Error('not_a_file');
  return text;
}

export interface ContainerState {
  service: string;
  state: string; // running, exited, restarting…
  health: string; // healthy, unhealthy, starting, '' (no healthcheck)
}

export async function composePs(composeFile: string, limitMs?: number): Promise<ContainerState[]> {
  const began = Date.now();
  const out = await docker(['compose', '-f', composeFile, 'ps', '--all', '--format', 'json'], undefined, limitMs);
  // Compose prints either a JSON array or one JSON object per line depending on version.
  const trimmed = out.trim();
  if (!trimmed) return [];
  const items: Record<string, string>[] = trimmed.startsWith('[')
    ? JSON.parse(trimmed)
    : trimmed.split('\n').map((l) => JSON.parse(l));
  // While containers are being recreated the old and new one can both be listed; keep the running one.
  const byService = new Map<string, ContainerState>();
  for (const i of items) {
    const c = { service: i.Service, state: i.State, health: i.Health ?? '' };
    const prev = byService.get(c.service);
    if (!prev || (prev.state !== 'running' && c.state === 'running')) byService.set(c.service, c);
  }
  const list = [...byService.values()].sort((a, b) => a.service.localeCompare(b.service));
  // Every list (the pages' view, the start's own looks) checks "known stopped" against what docker shows.
  takeBackIfRunning(list, began);
  return list;
}
