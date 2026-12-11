/**
 * The programs that run the engines' containers on the Mac, and which one is chosen.
 *
 * Docker Desktop is the one (the owner's decision, 10 December 2026: "remove OrbStack entirely"). OrbStack ran them
 * before (1 December 2026 a second host was added for a one-tap switch, as OrbStack's virtual network card froze under
 * heavy downloads; the owner moved to Docker Desktop and kept it). OrbStack stays in this table for one reason only: a
 * Mac that still runs its engines there (an install from before, nothing saved or `orbstack` saved) is moved to Docker
 * Desktop by Core itself (stack/hostswitch.ts, `leaveTick`), and until then its engines keep running where they are.
 * Nothing installs OrbStack, chooses it, or switches to it any more.
 *
 * Both run the very same containers over the very same folders (every engine's settings are binds under the stack
 * folder, the library is on the disks): nothing is copied when the host changes. What differs is only where the app
 * is, which docker program and socket reach it, how it is opened and quit, and where its own log is. That is this
 * table. Which one is chosen is a setting (`host.engine`), read at every docker call: every call goes to the chosen
 * host's own socket (`DOCKER_HOST`), never to whatever docker "context" the Mac happens to have as its default.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export type HostId = 'orbstack' | 'docker-desktop';
export const HOST_IDS: readonly HostId[] = ['orbstack', 'docker-desktop'];
export const isHostId = (x: unknown): x is HostId => x === 'orbstack' || x === 'docker-desktop';
export const otherHost = (id: HostId): HostId => (id === 'orbstack' ? 'docker-desktop' : 'orbstack');

export interface HostInfo {
  id: HostId;
  /** As said in the report and the log (the screen has its own words). */
  name: string;
  /** The name the Mac's "quit app" and `open -a` know it by. */
  appName: string;
  /** The places the app can be, the first one complete wins. */
  apps: string[];
  /** Docker programs that can talk to it, the first one there wins (any docker program works: the socket decides). */
  clis: string[];
  /** The host's own docker socket. */
  socket: string;
  /** Its own log folder (the report lists it) and the file whose kernel lines tell of a network freeze. */
  logDir: string;
  logFile: string;
  /** The installer for a Mac with Apple's processor, and the name it is saved under in Downloads (Docker Desktop only: nothing installs OrbStack). */
  dmgUrl?: string;
  dmgName?: string;
}

const home = os.homedir();
const inApps = (bundle: string) => ['/Applications/' + bundle, path.join(home, 'Applications', bundle)];

export const HOSTS: Record<HostId, HostInfo> = {
  orbstack: {
    id: 'orbstack',
    name: 'OrbStack',
    appName: 'OrbStack',
    apps: inApps('OrbStack.app'),
    // The list Core always used (launchd gives services a minimal PATH, so the places are named).
    clis: [
      path.join(home, '.orbstack', 'bin', 'docker'),
      '/usr/local/bin/docker',
      '/opt/homebrew/bin/docker',
      '/Applications/OrbStack.app/Contents/MacOS/xbin/docker',
      '/Applications/Docker.app/Contents/Resources/bin/docker',
      '/usr/bin/docker',
    ],
    socket: path.join(home, '.orbstack', 'run', 'docker.sock'),
    logDir: path.join(home, '.orbstack', 'log'),
    logFile: path.join(home, '.orbstack', 'log', 'vmgr.log'),
  },
  'docker-desktop': {
    id: 'docker-desktop',
    name: 'Docker Desktop',
    appName: 'Docker',
    apps: inApps('Docker.app'),
    // Its own program first: next to it lie the helpers it reads keys with ("docker-credential-desktop"), which its
    // settings name for every image pull.
    clis: [
      '/Applications/Docker.app/Contents/Resources/bin/docker',
      path.join(home, 'Applications', 'Docker.app', 'Contents', 'Resources', 'bin', 'docker'),
      '/usr/local/bin/docker',
      '/opt/homebrew/bin/docker',
      path.join(home, '.orbstack', 'bin', 'docker'),
      '/usr/bin/docker',
    ],
    socket: path.join(home, '.docker', 'run', 'docker.sock'),
    logDir: path.join(home, 'Library', 'Containers', 'com.docker.docker', 'Data', 'log', 'vm'),
    // The virtual machine's kernel console (where Linux writes "NETDEV WATCHDOG"). Not seen on a real Mac by whoever
    // wrote this: a missing file is read as "no log", never as "no freeze".
    logFile: path.join(home, 'Library', 'Containers', 'com.docker.docker', 'Data', 'log', 'vm', 'console.log'),
    dmgUrl: 'https://desktop.docker.com/mac/main/arm64/Docker.dmg',
    dmgName: 'Docker.dmg',
  },
};

/** The key of the setting. */
export const CHOICE_KEY = 'host.engine';

type Store = { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
/** The store the choice is kept in (set where the server is built). None: read as nothing saved (below). */
export const hostChoice: { store: Store | null } = { store: null };

/**
 * The chosen host, read from the store each time. Nothing saved (or a value that is not a host's id) is OrbStack: that
 * is what every version before the choice ran on, and an install set up then has nothing saved. A new install has
 * Docker Desktop saved at its first start (`settleHostChoice`), and the move off OrbStack saves it too.
 */
export function chosenHostId(): HostId {
  try {
    const v = hostChoice.store?.get<string>(CHOICE_KEY);
    return isHostId(v) ? v : 'orbstack';
  } catch {
    return 'orbstack';
  }
}

/**
 * The host of a new install, saved at its first start: Docker Desktop, always (the installer asks for it, and nothing
 * installs OrbStack any more). Called once at every start, before any docker call:
 * - a saved choice is never changed by it (any value, even one that is no host): the move off OrbStack is the host
 *   switch's own (stack/hostswitch.ts), with the engines stopped and cleared first;
 * - an install that was set up before (`set`: a library or a finished setup) writes nothing: with nothing saved it ran
 *   on OrbStack, and it is read so until its move;
 * - a new one saves Docker Desktop.
 * Returns what was saved, or null when nothing was.
 */
export function settleHostChoice(store: Store, install: { set: boolean }): HostId | null {
  if (store.get<unknown>(CHOICE_KEY) != null || install.set) return null;
  store.set(CHOICE_KEY, 'docker-desktop');
  return 'docker-desktop';
}

/** Whether the engines still run on OrbStack (chosen, or nothing saved on an install from before): its move is due. */
export const onOrbstack = (): boolean => chosenHostId() === 'orbstack';

/** Only the host switch (stack/hostswitch.ts) and a new install's first start (settleHostChoice) write it. */
export function setChosenHost(id: HostId): void {
  if (!hostChoice.store) throw new Error('host_choice_not_stored');
  hostChoice.store.set(CHOICE_KEY, id);
}

/** A complete bundle has its executable; a half-copied one (failed install) does not. */
const complete = (app: string) => fs.existsSync(path.join(app, 'Contents', 'MacOS')) && fs.existsSync(path.join(app, 'Contents', 'Info.plist'));

export const hostApp = (id: HostId): string | null => HOSTS[id].apps.find(complete) ?? null;
export const hostInstalled = (id: HostId): boolean => hostApp(id) !== null;

/** A docker program that can reach this host (null: none on this Mac). */
export function hostDockerBin(id: HostId): string | null {
  return HOSTS[id].clis.find((p) => fs.existsSync(p)) ?? null;
}

/**
 * The environment of a docker program sent to this host: its socket, and the folders of both apps' programs on the
 * PATH (the chosen first). Both: the shared docker settings (`~/.docker/config.json`) may name Docker Desktop's key
 * helper once it was installed, and a pull through OrbStack's program then needs that helper too.
 */
export function hostDockerEnv(id: HostId, bin: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const dirs = [path.dirname(bin), ...HOST_IDS.map((h) => hostDockerBin(h)).filter((b): b is string => !!b).map((b) => path.dirname(b))];
  return { ...base, DOCKER_HOST: `unix://${HOSTS[id].socket}`, PATH: [...new Set(dirs), base.PATH ?? ''].join(':') };
}

/** Which host a docker daemon is, from `docker info`'s "OperatingSystem" (null: neither name is in it). */
export function hostOfDaemon(operatingSystem: string): HostId | null {
  if (/orbstack/i.test(operatingSystem)) return 'orbstack';
  if (/docker desktop/i.test(operatingSystem)) return 'docker-desktop';
  return null;
}

/**
 * macOS does not let a background service (launchd agent) copy an app into /Applications ("Operation not permitted"
 * once the bundle is recognised as an app). So the service never copies the app itself: it downloads the DMG and
 * opens it in Finder for a one-time drag & drop by the owner. Docker Desktop only.
 */
export async function openHostInstaller(log: (msg: string) => void): Promise<void> {
  const h = HOSTS['docker-desktop'];
  if (process.platform !== 'darwin') throw new Error('host_requires_macos');
  const dmg = path.join(home, 'Downloads', h.dmgName!);
  if (!fs.existsSync(dmg)) {
    log(`Downloading ${h.name}…`);
    await run('curl', ['-fsSL', h.dmgUrl!, '-o', `${dmg}.part`], { timeout: 15 * 60_000 });
    fs.renameSync(`${dmg}.part`, dmg);
  }
  log(`Opening ${h.name} installer…`);
  await run('open', [dmg]);
}

/** Waits for the owner to drag Docker Desktop into Applications. */
export async function waitForHostInstall(timeoutMs = 30 * 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hostInstalled('docker-desktop')) return;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error('host_install_timeout');
}

/**
 * Opens the host and waits until its docker answers. Docker Desktop: `open` (its first run waits for the owner to
 * accept its terms on the Mac's screen). OrbStack, while a Mac still runs on it until its move: `orb start` and `open`.
 * `opening` is said while it is being opened (not while docker is waited for): Core's own restart of the host does not
 * quit it in the middle of this (stack/hostrestart.ts).
 */
export async function startHost(id: HostId, log: (msg: string) => void, timeoutMs = 15 * 60_000, opening?: (on: boolean) => void): Promise<void> {
  const { dockerReady } = await import('./docker.ts');
  const h = HOSTS[id];
  log(`Starting ${h.name}…`);
  const app = hostApp(id);
  opening?.(true);
  try {
    if (id === 'orbstack') {
      const orb = app ? path.join(app, 'Contents', 'MacOS', 'bin', 'orb') : null;
      if (orb && fs.existsSync(orb)) await run(orb, ['start'], { timeout: 120_000 }).catch(() => {});
    }
    await run('open', app ? [app] : ['-a', h.appName], { timeout: 120_000 }).catch(() => {});
  } finally {
    opening?.(false);
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await dockerReady(id)) return;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error('docker_start_timeout');
}
