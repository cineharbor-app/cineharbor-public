/**
 * The proofs of the disk placement stage (docs 6.25). First the disk-image probe (the plan's A4; design 3.9 step 1): what
 * Docker and macOS really do with a long-form bind whose disk goes away, measured on a small disk image of Core's own,
 * never on a real disk. A 200 MB image in Core's data folder is attached as `ch-probe-<nonce>-<fs>` (Core's disk lists
 * skip that name), once as Journaled HFS+ and once as APFS; a throwaway container binds it with `--mount` (the same
 * Mounts API as compose's long form with `create_host_path: false`). Each file system has a name, a mount point and a
 * container of its own: in 0.9.315 both shared one, and the second (APFS) ran seconds after the first on the very path
 * Docker had just bound and let go, so its answer could not be told from what Docker kept of the first. Four answers
 * per file system:
 *   1. a write inside the container is seen on the Mac;
 *   2. with a file held open inside, the image detached by force: a write inside fails, and no `/Volumes/ch-probe-…`
 *      is made in its place;
 *   3. reattached: the container sees the disk again (`seen`) or not (`stale`) — both are answers, neither a failure;
 *   4. the container stopped, the image detached, `docker start`: refused, and no folder made. The start is asked only
 *      once the Mac no longer sees the disk, and a few seconds later (a disk that dropped off is not started on in the
 *      same second); a container that starts anyway is asked what it finds inside.
 * A disk takes downloads only when the probe passed for its own file system (`probePassedFor`). A probe that did not
 * pass runs again once in a version that changes it (`PROBE_ROUND`), the record of the one before kept for the report.
 * Each step is saved before it is made; a probe cut by a restart is cleaned (container and image removed) and runs
 * again. It touches no engine and no library disk.
 */
import fs from 'node:fs';
import path from 'node:path';
import { IMAGES } from '../stack/versions.ts';

export const PROBE_KEY = 'placement.probe';
/** The record of a probe that did not pass and was asked again (`PROBE_ROUND`), kept for the report. */
export const PROBE_PREVIOUS_KEY = 'placement.probe.previous';
/**
 * The probe's version: a probe that did not pass under an older one runs again once (0.9.315's had no round: 1). Raise
 * it only in a version that changes what the probe does or how it is judged.
 */
export const PROBE_ROUND = 2;
export const PROBE_WAIT = 'placement:probe';
export const PROBE_STEP = 'placement-probe';
/** The image's size (the design's K48). */
export const PROBE_MB = 200;
export const PROBE_PREFIX = 'ch-probe-';
/** A name of the probe's own (a volume, a container): never a library disk. */
export const isProbeName = (name: string | null | undefined) => !!name && (name.startsWith(PROBE_PREFIX) || name.startsWith(`/Volumes/${PROBE_PREFIX}`));

export type FsKind = 'hfs' | 'apfs';
export const FS_KINDS: FsKind[] = ['hfs', 'apfs'];
const FS_NAME: Record<FsKind, string> = { hfs: 'Journaled HFS+', apfs: 'APFS' };
/** A file system as the Mac says it (`mount`, `diskutil`: hfs, apfs, exfat …) as one the probe measures; else null. */
export const fsKindOf = (fsType: string | null | undefined): FsKind | null => {
  const t = (fsType ?? '').toLowerCase();
  return t === 'hfs' || t === 'apfs' ? t : null;
};
export type ProbeStepName = 'image' | 'attach' | 'container' | 'write' | 'detach-held' | 'reattach' | 'start-gone' | 'clean';
export type FsAnswers = { write?: 'passed' | 'failed'; detached?: 'passed' | 'failed'; reattached?: 'seen' | 'stale'; startGone?: 'passed' | 'failed'; note?: string };
export type ProbeRecord = {
  phase: 'waiting for no viewing' | 'running' | 'done' | 'failed';
  nonce: string;
  since: number;
  /** The step about to be made (saved before it). */
  step?: { fs: FsKind; name: ProbeStepName; at: number };
  answers: Partial<Record<FsKind, FsAnswers>>;
  /** Times a probe was cut by a restart and cleaned. */
  cut?: number;
  /** The probe's version it ran under (`PROBE_ROUND`; missing: 1). */
  round?: number;
};

/** One file system's own name: its volume, its container (`ch-probe-<nonce>-<fs>`). */
export const volumeName = (nonce: string, kind: FsKind) => `${PROBE_PREFIX}${nonce}-${kind}`;
export const mountOf = (nonce: string, kind: FsKind) => `/Volumes/${volumeName(nonce, kind)}`;
export const imageOf = (dataDir: string, nonce: string, kind: FsKind) => path.join(dataDir, 'probe', `${volumeName(nonce, kind)}.dmg`);

/** The exact commands of the probe, by one file system's name (the test reads them: real argv, nothing run). */
export const probeArgv = {
  create: (image: string, name: string, kind: FsKind) => ['create', '-size', `${PROBE_MB}m`, '-fs', kind === 'hfs' ? 'HFS+J' : 'APFS', '-volname', name, '-type', 'UDIF', '-ov', image],
  attach: (image: string) => ['attach', '-nobrowse', '-noautoopen', image],
  detach: (name: string) => ['detach', `/Volumes/${name}`, '-force'],
  run: (name: string) => ['run', '-d', '--name', name, '--network', 'none', '--entrypoint', '/bin/sh', '--mount', `type=bind,source=/Volumes/${name},target=/probe`, IMAGES.qbittorrent, '-c', 'sleep 3600'],
  write: (name: string, n: number) => ['exec', name, '/bin/sh', '-c', `echo probe > /probe/answer-${n}`],
  hold: (name: string) => ['exec', '-d', name, '/bin/sh', '-c', 'exec 3>/probe/held; sleep 600'],
  seen: (name: string) => ['exec', name, 'test', '-e', '/probe/answer-1'],
  stop: (name: string) => ['stop', '-t', '5', name],
  start: (name: string) => ['start', name],
  remove: (name: string) => ['rm', '-f', name],
};

export interface ProbeDeps {
  state: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void };
  /** Runs `hdiutil` or `docker` with a time limit; rejects on a non-zero exit or the limit. */
  run: (cmd: 'hdiutil' | 'docker', args: string[], limitMs: number) => Promise<string>;
  /** Core's data folder (the image lives there, never on a library disk). */
  dataDir: string;
  exists?: (p: string) => boolean;
  read?: (p: string) => string | null;
  /** A pause between holding a file open and the detach, and between the disk gone and the start (a test makes it small). */
  settleMs?: number;
  log: (m: string) => void;
  now?: () => number;
  nonce?: () => string;
}

const LIMIT = { create: 120_000, attach: 60_000, detach: 60_000, docker: 60_000, exec: 30_000, gone: 15_000 };
/** How long after the disk is gone on the Mac the start is asked (a real disk is not started on in the same second). */
const START_SETTLE_MS = 5_000;

export class DiskImageProbe {
  constructor(private d: ProbeDeps) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }
  private get(): ProbeRecord | null {
    return this.d.state.get<ProbeRecord>(PROBE_KEY);
  }
  private save(r: ProbeRecord) {
    this.d.state.set(PROBE_KEY, r);
  }
  private exists(p: string) {
    return (this.d.exists ?? fs.existsSync)(p);
  }
  private read(p: string) {
    return (this.d.read ?? ((x: string) => (fs.existsSync(x) ? fs.readFileSync(x, 'utf8') : null)))(p);
  }
  private newNonce() {
    return (this.d.nonce ?? (() => Math.random().toString(36).slice(2, 10)))();
  }

  /**
   * The probe's intent, saved first (rule 1). An existing record is kept, except one that did not pass under an older
   * round: it is kept for the report and the probe is asked again, once, as a fresh phase under a new name.
   */
  ask(): 'saved' | 'already' {
    const r = this.get();
    if (r?.phase === 'failed' && (r.round ?? 1) < PROBE_ROUND) {
      this.d.state.set(PROBE_PREVIOUS_KEY, r);
      this.save({ phase: 'waiting for no viewing', nonce: this.newNonce(), since: this.now(), answers: {}, round: PROBE_ROUND });
      this.d.log('Disk placement: the disk-image probe that did not pass runs again once, under new names (its record kept for the report); it runs once nobody watches');
      return 'saved';
    }
    if (r) return 'already';
    this.save({ phase: 'waiting for no viewing', nonce: this.newNonce(), since: this.now(), answers: {}, round: PROBE_ROUND });
    this.d.log('Disk placement: the disk-image probe is saved; it runs once nobody watches');
    return 'saved';
  }

  /**
   * At Core's start: a probe found `running` was cut by the restart. Its container and images are removed, and it is
   * asked again under a new name (the answers it had are not trusted: the step it was in is not known to have ended).
   */
  async resumeAtStart(): Promise<void> {
    const r = this.get();
    if (r?.phase !== 'running') return;
    await this.clean(r.nonce);
    this.save({ phase: 'waiting for no viewing', nonce: this.newNonce(), since: this.now(), answers: {}, cut: (r.cut ?? 0) + 1, round: r.round });
    this.d.log(`Disk placement: the disk-image probe was cut by a restart (at ${r.step ? `${r.step.fs} ${r.step.name}` : 'its start'}); cleaned, it runs again`);
  }

  /** Removes the probe's container and image whatever state they are in (each removal may find nothing). */
  private async clean(nonce: string): Promise<void> {
    for (const kind of FS_KINDS) {
      const name = volumeName(nonce, kind);
      await this.d.run('docker', probeArgv.remove(name), LIMIT.docker).catch(() => '');
      if (this.exists(mountOf(nonce, kind))) await this.d.run('hdiutil', probeArgv.detach(name), LIMIT.detach).catch(() => '');
      try {
        fs.rmSync(imageOf(this.d.dataDir, nonce, kind), { force: true });
      } catch {
        /* the next start tries again */
      }
    }
  }

  /** The step the wait for no viewing runs: both file systems, one after the other, each step saved before. */
  async run(): Promise<void> {
    let r = this.get();
    if (r?.phase !== 'waiting for no viewing') return;
    r = { ...r, phase: 'running', since: this.now() };
    this.save(r);
    const nonce = r.nonce;
    for (const kind of FS_KINDS) {
      const a: FsAnswers = {};
      const step = (name: ProbeStepName) => {
        r = { ...r!, step: { fs: kind, name, at: this.now() }, answers: { ...r!.answers, [kind]: a } };
        this.save(r);
      };
      try {
        await this.oneKind(nonce, kind, a, step);
      } catch (err) {
        a.note = `${r.step?.name ?? 'start'}: ${err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160)}`;
      }
      step('clean');
      await this.clean(nonce);
    }
    const ok = FS_KINDS.every((k) => r!.answers[k]?.write === 'passed' && r!.answers[k]?.detached === 'passed' && r!.answers[k]?.startGone === 'passed');
    const { step: _s, ...rest } = r;
    this.save({ ...rest, phase: ok ? 'done' : 'failed', since: this.now() });
    this.d.log(`Disk placement: the disk-image probe ${ok ? 'passed' : 'did not pass'}: ${probeLines(this.get()).join('; ')}`);
  }

  /** Waits until the Mac no longer sees the disk (its detach ended), 15 s at most: true once it is gone. */
  private async goneOnMac(mount: string): Promise<boolean> {
    const until = Date.now() + LIMIT.gone;
    while (this.exists(mount)) {
      if (Date.now() >= until) return false;
      await new Promise((res) => setTimeout(res, 50));
    }
    return true;
  }

  private async oneKind(nonce: string, kind: FsKind, a: FsAnswers, step: (n: ProbeStepName) => void): Promise<void> {
    const image = imageOf(this.d.dataDir, nonce, kind);
    const mount = mountOf(nonce, kind);
    const name = volumeName(nonce, kind);
    step('image');
    // Core's own data folder, never a library disk.
    fs.mkdirSync(path.dirname(image), { recursive: true });
    await this.d.run('hdiutil', probeArgv.create(image, name, kind), LIMIT.create);
    step('attach');
    await this.d.run('hdiutil', probeArgv.attach(image), LIMIT.attach);
    if (!this.exists(mount)) throw new Error('the image was not mounted where it was asked');
    step('container');
    await this.d.run('docker', probeArgv.run(name), LIMIT.docker);
    // 1. A write inside is seen on the Mac.
    step('write');
    await this.d.run('docker', probeArgv.write(name, 1), LIMIT.exec);
    a.write = this.read(path.join(mount, 'answer-1'))?.trim() === 'probe' ? 'passed' : 'failed';
    // 2. A file held open inside; the image detached by force: a write fails, and nothing is made in its place.
    step('detach-held');
    await this.d.run('docker', probeArgv.hold(name), LIMIT.exec);
    await new Promise((res) => setTimeout(res, this.d.settleMs ?? 1000));
    await this.d.run('hdiutil', probeArgv.detach(name), LIMIT.detach);
    // Judged once the Mac's own detach has ended (a mount point still there for a moment is not a folder made).
    await this.goneOnMac(mount);
    const wrote = await this.d.run('docker', probeArgv.write(name, 2), LIMIT.exec).then(() => true, () => false);
    const made = this.exists(mount);
    a.detached = !wrote && !made ? 'passed' : 'failed';
    if (wrote || made) a.note = [wrote ? 'a write inside went through with the disk gone' : '', made ? `${mount} was there with the disk gone` : ''].filter(Boolean).join('; ');
    // 3. Reattached: seen or stale (both are answers).
    step('reattach');
    await this.d.run('hdiutil', probeArgv.attach(image), LIMIT.attach);
    a.reattached = (await this.d.run('docker', probeArgv.seen(name), LIMIT.exec).then(() => true, () => false)) ? 'seen' : 'stale';
    // 4. Stopped, detached, started: refused, and no folder made. The start waits for the Mac to see the disk gone and
    // a few seconds more: a start in the same second as the detach measures a race, not what a dropped disk does.
    step('start-gone');
    await this.d.run('docker', probeArgv.stop(name), LIMIT.docker);
    await this.d.run('hdiutil', probeArgv.detach(name), LIMIT.detach);
    if (!(await this.goneOnMac(mount))) {
      a.note = [a.note, `${mount} was still there ${LIMIT.gone / 1000} s after the detach`].filter(Boolean).join('; ');
      return; // answer 4 not known: the probe did not pass
    }
    await new Promise((res) => setTimeout(res, this.d.settleMs ?? START_SETTLE_MS));
    const started = await this.d.run('docker', probeArgv.start(name), LIMIT.docker).then(() => true, () => false);
    const madeAtStart = this.exists(mount);
    a.startGone = !started && !madeAtStart ? 'passed' : 'failed';
    // Started anyway: what it finds inside tells a stale view of the disk (its files) from an empty folder.
    const inside = started ? ((await this.d.run('docker', probeArgv.seen(name), LIMIT.exec).then(() => true, () => false)) ? "the disk's files were there inside" : "the disk's files were not there inside") : '';
    if (started || madeAtStart) a.note = [a.note, started ? `the container started with the disk gone (${inside})` : '', madeAtStart ? `${mount} was made at the start` : ''].filter(Boolean).join('; ');
  }
}

const answersLine = (head: string, k: FsKind, a: FsAnswers) =>
  `${head}${FS_NAME[k]}: 1 write seen on the Mac ${a.write ?? 'not known'}; 2 detached with a file open, writes fail and no folder made ${a.detached ?? 'not known'}; 3 reattached ${a.reattached ?? 'not known'}; 4 started with the disk gone, refused and no folder made ${a.startGone ?? 'not known'}${a.note ? ` (${a.note})` : ''}`;

/** The report's "Proof: …" lines, one per file system. */
export function probeLines(r: ProbeRecord | null): string[] {
  if (!r) return ['Proof: disk image: not asked yet'];
  if (r.phase === 'waiting for no viewing') return [`Proof: disk image: waiting for no viewing since ${new Date(r.since).toISOString()}`];
  if (r.phase === 'running') return [`Proof: disk image: running (${r.step ? `${r.step.fs} ${r.step.name}` : 'starting'})`];
  return FS_KINDS.map((k) => answersLine('Proof: disk image ', k, r.answers[k] ?? {}));
}

/** The report's lines of the probe before, asked again (`PROBE_PREVIOUS_KEY`). */
export function probePreviousLines(r: ProbeRecord | null): string[] {
  if (!r) return [];
  return FS_KINDS.map((k) => answersLine(`Proof: disk image, the run before (${new Date(r.since).toISOString()}), `, k, r.answers[k] ?? {}));
}

/** The probe passed (answers 1, 2 and 4 on both file systems). */
export const probePassed = (r: ProbeRecord | null) => r?.phase === 'done';

/** The probe ended and passed for this file system: its own answers 1, 2 and 4 (`done` is all of them on both). */
export function probePassedFor(r: ProbeRecord | null, kind: FsKind): boolean {
  if (r?.phase === 'done') return true;
  if (r?.phase !== 'failed') return false;
  const a = r.answers[kind];
  return a?.write === 'passed' && a.detached === 'passed' && a.startGone === 'passed';
}

/** Why one file system did not pass, in a few words (its first answer that did not). */
function refusedWhy(a: FsAnswers | undefined): string {
  if (a?.write !== 'passed') return a?.write === 'failed' ? 'a write inside is not seen on the Mac' : `the probe did not finish${a?.note ? `: ${a.note}` : ''}`;
  if (a.detached !== 'passed') return a.detached === 'failed' ? 'writes go through, or a folder is made, with the disk gone' : `the probe did not finish${a.note ? `: ${a.note}` : ''}`;
  if (a.startGone === 'failed') return (a.note ?? '').includes('the container started') ? 'a container starts with the disk gone' : 'a folder is made at a start with the disk gone';
  return `the probe did not finish${a.note ? `: ${a.note}` : ''}`;
}

/** State now's words for each file system that may not take downloads after a probe that ended ("APFS disks: …"). */
export function probeRefusedWords(r: ProbeRecord | null): string[] {
  if (r?.phase !== 'failed') return [];
  return FS_KINDS.filter((k) => !probePassedFor(r, k)).map((k) => `${FS_NAME[k]} disks: not allowed to take downloads (${refusedWhy(r.answers[k])})`);
}

/** The file systems whose disks may take downloads ("Journaled HFS+", "APFS"), by the probe's record. */
export const probeAllowedNames = (r: ProbeRecord | null) => FS_KINDS.filter((k) => probePassedFor(r, k)).map((k) => FS_NAME[k]);

/**
 * The link probe (the plan's A8; design 3.9 stage (a) step 5): an import is a hard link only when the engines, as their
 * own user (`PUID:PGID`), may link a file qBittorrent wrote. Core's other `docker exec` calls run as root, which passes
 * checks an import as `PUID` may not, and a failed link inside the engines turns into a copy said nowhere above their
 * debug log. So, inside qBittorrent's container as `PUID:PGID`, 1 MiB is written into `<mount>/.cineharbor/`, linked
 * from inside Sonarr's and Radarr's containers as the same user, and `stat`ed on the Mac: one inode, three links. Then
 * the three names are removed. Main first, as the control: if Main fails, today's imports are copies already, and the
 * stage stops there (the lead decides). Each disk's record is saved before each step; a probe cut by a restart has its
 * files removed and runs again under a new name.
 */
export const LINKS_KEY = 'placement.links';
export const LINK_WAIT = 'placement:links';
export const LINK_STEP = 'placement-links';
export const LINK_BYTES = 1024 * 1024;
export type LinkStep = 'folder' | 'write' | 'link-sonarr' | 'link-radarr' | 'stat' | 'clean';
export type LinkRecord = { phase: 'waiting for no viewing' | 'running' | 'passed' | 'failed'; nonce: string; since: number; step?: LinkStep; why?: string; cut?: number };
/** Per disk: `main` or a slug. */
export type LinkRecords = Record<string, LinkRecord>;

const mountIn = (disk: string) => (disk === 'main' ? '/data' : `/disks/${disk}`);
export const linkFile = (disk: string, nonce: string) => `${mountIn(disk)}/.cineharbor/link-probe-${nonce}`;
/** The exact commands (the test reads them): each one as the engines' own user. */
export const linkArgv = {
  write: (user: string, disk: string, nonce: string) => ['exec', '-u', user, 'cineharbor-qbittorrent', '/bin/sh', '-c', `head -c ${LINK_BYTES} /dev/zero > '${linkFile(disk, nonce)}'`],
  link: (user: string, engine: 'sonarr' | 'radarr', disk: string, nonce: string) => ['exec', '-u', user, `cineharbor-${engine}`, 'ln', linkFile(disk, nonce), `${linkFile(disk, nonce)}-${engine}`],
};

type StatLink = { ino: bigint; nlink: bigint; dev: bigint };
export interface LinkDeps {
  state: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void };
  docker: (args: string[], limitMs: number) => Promise<string>;
  /** The engines' own user as compose gives it (`PUID:PGID`). */
  user: () => string;
  /** A disk's library folder on the Mac (`main` or a slug), null: not a library disk now. */
  rootOf: (disk: string) => string | null;
  /** The folder made on the disk, the disk asked for first (`makeDirOnDisk`). */
  makeDir: (dir: string) => void;
  stat?: (p: string) => Promise<StatLink>;
  log: (m: string) => void;
  now?: () => number;
  nonce?: () => string;
}

export class LinkProbe {
  constructor(private d: LinkDeps) {}
  private now() {
    return (this.d.now ?? Date.now)();
  }
  all(): LinkRecords {
    return this.d.state.get<LinkRecords>(LINKS_KEY) ?? {};
  }
  of(disk: string): LinkRecord | null {
    return this.all()[disk] ?? null;
  }
  private save(disk: string, r: LinkRecord) {
    this.d.state.set(LINKS_KEY, { ...this.all(), [disk]: r });
  }
  private newNonce() {
    return (this.d.nonce ?? (() => Math.random().toString(36).slice(2, 10)))();
  }

  /** The probe of one disk, saved first (rule 1). An existing record is kept. */
  ask(disk: string): 'saved' | 'already' {
    if (this.of(disk)) return 'already';
    this.save(disk, { phase: 'waiting for no viewing', nonce: this.newNonce(), since: this.now() });
    this.d.log(`Disk placement: the link probe of ${disk} is saved; it runs once nobody watches`);
    return 'saved';
  }

  /** The three names on the Mac (`<root>/.cineharbor/link-probe-<nonce>[-sonarr|-radarr]`). */
  private hostFiles(disk: string, nonce: string): string[] {
    const root = this.d.rootOf(disk);
    if (!root) return [];
    const f = path.join(root, '.cineharbor', `link-probe-${nonce}`);
    return [f, `${f}-sonarr`, `${f}-radarr`];
  }
  private clean(disk: string, nonce: string) {
    for (const f of this.hostFiles(disk, nonce)) {
      try {
        fs.rmSync(f, { force: true });
      } catch {
        /* the next start tries again */
      }
    }
  }

  /** At Core's start: a probe found `running` was cut; its files are removed and it waits again under a new name. */
  resumeAtStart(): void {
    for (const [disk, r] of Object.entries(this.all())) {
      if (r.phase !== 'running') continue;
      this.clean(disk, r.nonce);
      this.save(disk, { phase: 'waiting for no viewing', nonce: this.newNonce(), since: this.now(), cut: (r.cut ?? 0) + 1 });
      this.d.log(`Disk placement: the link probe of ${disk} was cut by a restart (at ${r.step ?? 'its start'}); its files removed, it runs again`);
    }
  }

  /** One disk's probe, each step saved before it is made. Answers its outcome. */
  async run(disk: string): Promise<'passed' | 'failed' | 'not run'> {
    let r = this.of(disk);
    if (r?.phase !== 'waiting for no viewing') return 'not run';
    const nonce = r.nonce;
    const step = (s: LinkStep) => {
      r = { ...r!, phase: 'running', step: s, since: this.now() };
      this.save(disk, r);
    };
    const user = this.d.user();
    let why = '';
    try {
      step('folder');
      const root = this.d.rootOf(disk);
      if (!root) throw new Error('not a library disk now');
      this.d.makeDir(path.join(root, '.cineharbor'));
      step('write');
      await this.d.docker(linkArgv.write(user, disk, nonce), 30_000);
      step('link-sonarr');
      await this.d.docker(linkArgv.link(user, 'sonarr', disk, nonce), 30_000);
      step('link-radarr');
      await this.d.docker(linkArgv.link(user, 'radarr', disk, nonce), 30_000);
      step('stat');
      const stat = this.d.stat ?? ((p: string) => fs.promises.stat(p, { bigint: true }));
      const st = await Promise.all(this.hostFiles(disk, nonce).map((f) => stat(f)));
      const one = st.every((x) => x.ino === st[0].ino && x.dev === st[0].dev);
      if (!one || st[0].nlink !== 3n) why = `${one ? 'one inode' : 'not one inode'}, ${st[0].nlink} links`;
    } catch (err) {
      why = `${r!.step ?? 'start'}: ${(err instanceof Error ? err.message : String(err)).slice(0, 160)}`;
    }
    step('clean');
    this.clean(disk, nonce);
    const { step: _s, ...rest } = r!;
    const out = why ? 'failed' : 'passed';
    this.save(disk, { ...rest, phase: out, since: this.now(), ...(why ? { why } : {}) });
    this.d.log(`Disk placement: ${linkLine(disk, this.of(disk), (x) => x)}`);
    return out;
  }
}

/** The report's line of one disk's link probe ("Proof: hard link on Main … 3 links → passed"). */
export function linkLine(disk: string, r: LinkRecord | null, label: (disk: string) => string): string {
  const name = label(disk);
  if (!r) return `Proof: hard link on ${name}: not asked yet`;
  if (r.phase === 'passed') return `Proof: hard link on ${name}: written by the download program, linked by both engines as their own user, one inode, 3 links → passed`;
  if (r.phase === 'failed') return `Proof: hard link on ${name}: did not pass (${r.why ?? 'not said'})`;
  return `Proof: hard link on ${name}: ${r.phase}${r.step ? ` (${r.step})` : ''}${r.cut ? `, cut by a restart ${r.cut}×` : ''}`;
}
