/**
 * What the report says about the engines' host, the VPN's container and memory. Questions only: nothing here
 * starts, stops or changes anything. Each question has its own limit and costs one line when it fails; no line
 * holds a name of a person, a computer or a network, an address, or a path inside a home folder.
 *
 * Why (Nov 15): the VPN's container found its connection dead, began to start the VPN again, and its own log then
 * stood still for 8 minutes — found only by comparing each line's own clock with the time Docker stamped it. The
 * remote-access tunnel (not behind the VPN) dropped in the same minutes, and the Mac's helper of the engines' host
 * held up to 47% of the Mac's memory: so the whole host stalls, and memory is the first suspect. The report held
 * none of this.
 */
import { hostSilence } from './hostsilent.ts';
import { hostRestart } from '../stack/hostrestart.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { docker } from '../stack/docker.ts';
import { chosenHostId, HOSTS, type HostId } from '../stack/hosts.ts';

/** Runs one tool and gives its output. Rejects when it fails, is not on this machine (`code` 'ENOENT'), or passes its limit. */
export type Run = (cmd: string, args: string[], limitMs: number) => Promise<string>;

/** The real tools: `docker` through Core's own helper (it knows where docker is), the rest as programs of the Mac. */
export const runTool: Run = (cmd, args, limitMs) =>
  cmd === 'docker'
    ? docker(args, undefined, limitMs)
    : new Promise((resolve, reject) => {
        execFile(cmd, args, { timeout: limitMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
      });

const ASK_MS = 10_000;

/** One question: its answer, or the one line that says why there is none. */
async function ask(run: Run, cmd: string, args: string[], limitMs = ASK_MS): Promise<{ out: string } | { why: string; said?: string }> {
  let timer: NodeJS.Timeout | undefined;
  const asked = run(cmd, args, limitMs);
  // The tool's own limit should end it; this one makes sure the report goes on when it does not.
  asked.catch(() => {});
  try {
    const out = await Promise.race([asked, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('timed out')), limitMs + 500)))]);
    return { out };
  } catch (err) {
    const e = err as { code?: string; killed?: boolean; message?: string };
    if (e.code === 'ENOENT' || /docker_not_found/.test(e.message ?? '')) return { why: 'the tool is not on this machine' };
    if (e.killed || /timed out/.test(e.message ?? '')) return { why: `did not answer in ${Math.round(limitMs / 1000)} s` };
    return { why: 'failed', said: e.message ?? '' };
  } finally {
    clearTimeout(timer);
  }
}

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

// ---------- The VPN's container: what it did, and where its clock stood still ----------

/**
 * What the report's own redaction does not know and a host's log can hold: an IPv6 address, a hardware address, a
 * computer's name on the home network (`<name>.local`), a user's name in a path (under /Users, also with a space
 * in it, and under /home), a token after "Bearer", a serial number, a Wi-Fi network's name. Each becomes a word in
 * brackets. Times ("12:09:41") are left alone: an IPv6 address has "::" or at least five groups.
 */
export function maskPrivate(text: string, home = os.homedir()): string {
  let s = home.length > 1 ? text.split(home).join('~') : text;
  s = s.replace(/\/Users\/(?!Shared\b)[^/\n"']+/g, '/Users/[user]').replace(/\/home\/[^/\s"']+/g, '/home/[user]');
  s = s.replace(/\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi, '[hardware address]');
  s = s.replace(/(?<![\w:.])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?:%\w+)?(?![\w:])/gi, (m) => (m.includes('::') || m.split(':').length >= 5 ? '[ipv6]' : m));
  s = s.replace(/\b[\w-]+\.local\b/gi, '[name].local');
  s = s.replace(/\bBearer\s+\S+/gi, 'Bearer [secret]');
  s = s.replace(/(\bserial\w*["']?\s*[:=]?\s*["']?)[A-Z0-9]{8,}\b/gi, '$1[serial]');
  s = s.replace(/(\bssid["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1[network]');
  return s;
}

/**
 * What the host's own log can also hold (its warnings are looked for 512 KB back): the name of a disk, as a folder
 * under /Volumes (the owner's own name for it), and the name of a container that is not CineHarbor's (its owner's).
 * The disk's name is cut at the next "/", quote, comma or bracket (a name with a space is taken whole; with no such
 * end, what follows on the line goes too: the safe side). CineHarbor's own containers keep their names.
 */
export function maskHostLog(text: string): string {
  return text
    .replace(/\/Volumes\/[^/\n"',;)\]]+/g, '/Volumes/[disk]')
    .replace(/\b(container(?:[_-]?name|[_-]?id)?|ctr|name)(["']?\s*[=:]\s*["']?)\/?(?!cineharbor-|\[)[A-Za-z0-9][\w.-]*/gi, '$1$2[another container]');
}

/** A crash file of macOS as the report names it: what crashed and when, never the rest (it ends with the computer's name). */
export function crashName(name: string): string {
  const ext = /\.[A-Za-z0-9]+$/.exec(name)?.[0] ?? '';
  const dated = /^(.*?)[_-](\d{4}-\d\d-\d\d-\d{6})/.exec(name);
  return dated ? `${dated[1]}_${dated[2]}${ext}` : `${name.slice(0, name.length - ext.length).split(/[_]/)[0]}${ext}`;
}

/** The first 256 KB of a file, or '' (a crash report holds what ended the program near its top). */
function readHead(file: string): string {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(256 * 1024);
      return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/**
 * What ended a program, from its crash report (macOS's .ips JSON or the older text), in macOS's fixed words only: the
 * exception's type, the signal, and the kind of the termination's reason (for example CODESIGNING). Never a path, a
 * name or an address.
 */
export function crashWhy(text: string): string {
  const word = (re: RegExp) => re.exec(text)?.[1]?.replace(/[^A-Za-z0-9_ ]/g, '').slice(0, 40) || null;
  const parts = [
    word(/"type"\s*:\s*"(EXC_[A-Z_]+)"/) ?? word(/Exception Type:\s+(EXC_[A-Z_]+)/),
    word(/"signal"\s*:\s*"(SIG[A-Z]+)"/) ?? word(/\((SIG[A-Z]+)\)/),
    word(/"namespace"\s*:\s*"([A-Z_]+)"/) ?? word(/Termination Reason:\s+Namespace ([A-Z_]+)/),
    // macOS's own short reason ("Invalid Page", "Taskgated Invalid Signature", "Launch Constraint Violation").
    word(/"indicator"\s*:\s*"([A-Za-z ]{1,60})"/),
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'not said';
}

const VPN_WORDS = /healthcheck|restarting|stopping|starting|port forward/i;

/**
 * The VPN container's last 40 lines about its health checks, restarts and the forwarded port, from
 * `docker logs --timestamps` (each line: Docker's stamp, then the container's own line, which begins with its own
 * clock). When the two clocks differ by more than 10 seconds the line says by how much: a line written late is how
 * a stall inside the container shows. (Addresses are masked by the report's own redaction, like every section.)
 */
export function vpnLogLines(lines: string[]): string {
  const picked = lines.filter((l) => VPN_WORDS.test(l)).slice(-40);
  if (!picked.length) return '(no line about health checks, restarts or the forwarded port in the last lines of its log)';
  return picked
    .map((l) => {
      const m = /^(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d))\s+(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d))/.exec(l);
      if (!m) return maskPrivate(l);
      const gap = Math.round((Date.parse(m[1]) - Date.parse(m[2])) / 1000);
      // (An IPv6 address of the forwarded port's gateway is masked here; IPv4 by the report's own redaction.)
      const line = maskPrivate(l);
      return Number.isFinite(gap) && Math.abs(gap) > 10 ? `${line}   [!! stamped by Docker ${Math.abs(gap)} s ${gap > 0 ? 'after' : 'before'} the line's own clock]` : line;
    })
    .join('\n');
}

// ---------- Memory: the Mac's and the engines' host's ----------

/** `vm_stat` reduced to free / active / inactive / wired / compressed, in GB. */
export function vmStatLine(out: string): string | null {
  const page = Number(/page size of (\d+) bytes/.exec(out)?.[1] ?? 0);
  const pages = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(out)?.[1] ?? NaN);
  const parts = [
    ['free', pages('Pages free')],
    ['active', pages('Pages active')],
    ['inactive', pages('Pages inactive')],
    ['wired', pages('Pages wired down')],
    ['compressed', pages('Pages occupied by compressor')],
  ] as const;
  if (!page || parts.every(([, n]) => Number.isNaN(n))) return null;
  return parts.map(([name, n]) => `${name} ${Number.isNaN(n) ? 'not listed' : gb(n * page)}`).join(' · ');
}

/** `/proc/meminfo` reduced to five figures, in GB. */
export function memInfoLine(out: string): string | null {
  const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(out)?.[1] ?? NaN);
  const parts = ['MemTotal', 'MemAvailable', 'Cached', 'SwapTotal', 'SwapFree'].map((k) => [k, kb(k)] as const);
  if (parts.every(([, n]) => Number.isNaN(n))) return null;
  return parts.map(([k, n]) => `${k} ${Number.isNaN(n) ? 'not listed' : gb(n * 1024)}`).join(' · ');
}

/** `/proc/pressure/*` reduced to the share of time something waited, over 10 and 60 seconds. */
export function pressureLine(out: string): string | null {
  const rows = [...out.matchAll(/^(some|full) avg10=([\d.]+) avg60=([\d.]+)/gm)].map((m) => `${m[1]} ${m[2]}% (10 s) ${m[3]}% (60 s)`);
  return rows.length ? rows.join(' · ') : null;
}

const ENGINES = ['sonarr', 'radarr', 'prowlarr', 'bazarr', 'qbittorrent', 'gluetun'];

/** The memory of the Mac and of the engines' host. Every line is figures only. */
export async function memoryLines(run: Run = runTool, platform: string = process.platform): Promise<string[]> {
  // The Mac's own tools are asked only on a Mac (Linux has a `sysctl` too, with other names).
  const mac = (cmd: string, args: string[]) => (platform === 'darwin' ? ask(run, cmd, args) : Promise.resolve({ why: 'the tool is not on this machine' }));
  const line = (label: string, r: { out: string } | { why: string }, read: (out: string) => string | null) => `${label}: ${'why' in r ? r.why : (read(r.out) ?? 'the answer was not in the form expected')}`;
  const [size, swap, pressure, vm, info] = await Promise.all([
    mac('sysctl', ['-n', 'hw.memsize']),
    mac('sysctl', ['-n', 'vm.swapusage']),
    mac('memory_pressure', []),
    mac('vm_stat', []),
    ask(run, 'docker', ['info', '--format', '{{.MemTotal}} {{.NCPU}}']),
  ]);
  const out = [
    'The Mac:',
    line('  memory', size, (o) => (Number(o.trim()) > 0 ? gb(Number(o.trim())) : null)),
    // Only its three figures: "total = 2048.00M  used = 1034.75M  free = 1013.25M".
    line('  swap', swap, (o) => /total = \S+\s+used = \S+\s+free = \S+/.exec(o)?.[0].replace(/\s+/g, ' ') ?? null),
    line('  free (memory_pressure)', pressure, (o) => /free percentage:\s*(\d+%)/.exec(o)?.[1] ?? null),
    line('  pages (vm_stat)', vm, vmStatLine),
    "The engines' host:",
    line('  memory and processors given to it', info, (o) => {
      const [mem, cpus] = o.trim().split(/\s+/).map(Number);
      return mem > 0 ? `${gb(mem)} · ${cpus} processors` : null;
    }),
  ];
  // From inside one engine that runs (they share the host's memory): the first that answers.
  let inside: string | null = null;
  let why = 'no engine container answered';
  for (const c of ENGINES) {
    const r = await ask(run, 'docker', ['exec', `cineharbor-${c}`, 'cat', '/proc/meminfo']);
    if ('out' in r && memInfoLine(r.out)) {
      inside = c;
      out.push(`  as an engine sees it: ${memInfoLine(r.out)}`);
      break;
    }
    if ('why' in r) why = r.why;
    // A Docker that does not answer at all will not answer for the next container either.
    if ('why' in r && r.why !== 'failed') break;
  }
  if (!inside) out.push(`  as an engine sees it: ${why}`);
  else {
    const [mem, io] = await Promise.all([ask(run, 'docker', ['exec', `cineharbor-${inside}`, 'cat', '/proc/pressure/memory']), ask(run, 'docker', ['exec', `cineharbor-${inside}`, 'cat', '/proc/pressure/io'])]);
    // A host whose kernel does not keep these figures has no such file (or one that cannot be read): the two lines
    // used to say "failed", which reads as a fault. What the tool itself said tells the two apart.
    const pressure = (label: string, r: { out: string } | { why: string; said?: string }) => {
      const none = 'out' in r ? !r.out.trim() : r.why === 'failed' && /no such file|not supported|can't open|cannot open|not permitted/i.test(r.said ?? '');
      return none ? `${label}: not available on this host` : line(label, r, pressureLine);
    };
    out.push(pressure('  waiting for memory', mem), pressure('  waiting for the disk', io));
  }
  return out;
}

// ---------- The engines' host itself (the chosen one: OrbStack or Docker Desktop) ----------

/** A file's name without what can name a computer or a person (macOS ends a crash report's name with the computer's). */
export const safeFileName = (name: string) => name.replace(/(\d{4}-\d\d-\d\d-\d{6})[_-].*?(\.[A-Za-z0-9]+)?$/, '$1$2');

const WARN_LINES = 40;
const WARN_KB = 512;
/** A line the host's own log marks as a warning or an error (`level=warning`, `level="error"`, `"level":"warn"`). */
const WARN_LEVEL = /\blevel"?\s*[=:]\s*"?(warn(ing)?|error|fatal|panic)\b/i;

/**
 * `docker stats --no-stream` as lines of the report: each of CineHarbor's containers by its engine's name, with its
 * share of one processor and its memory, the busiest first. A container that is not CineHarbor's is counted and
 * never named (its name is its owner's).
 */
export function containerLines(out: string): string[] {
  const rows = out
    .split('\n')
    .map((l) => l.split('\t').map((x) => x.trim()))
    .filter((r) => r.length >= 4 && r[0]);
  if (!rows.length) return ['  no container listed'];
  const ours = rows.filter((r) => r[0].startsWith('cineharbor-')).sort((a, b) => (parseFloat(b[1]) || 0) - (parseFloat(a[1]) || 0));
  const figures = (x: string) => (/^[\d.]+\s*%$|^[\d.]+\s*[A-Za-z]+\s*\/\s*[\d.]+\s*[A-Za-z]+$/.test(x) ? x : 'not listed');
  const lines = ours.map((r) => `  ${r[0].slice('cineharbor-'.length).replace(/[^a-z0-9-]/gi, '')}  processor ${figures(r[1])}  memory ${figures(r[2])} (${figures(r[3])})`);
  const others = rows.length - ours.length;
  if (others) lines.push(`  and ${others} ${others === 1 ? 'container that is' : 'containers that are'} not CineHarbor's`);
  return lines;
}

/**
 * What the host itself says: first the host's silent stretches as Core kept them (the last 10: from, to, how long);
 * how long `docker info` took and its one line; the version of the chosen host's own program; each container's processor share and
 * memory now (`docker stats`, ten seconds at most); for each log file, its last 40 warnings and errors; the files of the chosen host's own log folder
 * (whatever is there: nothing is read by a fixed name) with the last 150 lines of up to four `.log` files, the
 * newest first, only the last 64 KB of each; and the names and dates, never the contents, of the ten newest crash
 * reports of macOS that name it. `clean` is the report's redaction for the log lines.
 */
export async function hostLines(o: { run?: Run; home?: string; clean?: (text: string) => string; silent?: () => string[]; restarts?: () => string[]; host?: HostId } = {}): Promise<string[]> {
  const run = o.run ?? runTool;
  const home = o.home ?? os.homedir();
  // The chosen host (stack/hosts.ts): its version, its log folder and its crash reports are the ones read.
  const host = HOSTS[o.host ?? chosenHostId()];
  const hostApp = host.apps[0];
  const logRel = path.relative(os.homedir(), host.logDir);
  const clean = (text: string) => (o.clean ?? ((x: string) => x))(maskHostLog(maskPrivate(text, home)));
  // First, when the host did not answer, as Core kept it ("the engines' host does not answer", system/hostsilent.ts:
  // times only). `silent`: for tests; else the one Core runs (none on a machine that is not a Mac: the watch does not run).
  const silent = o.silent ?? (hostSilence.instance ? () => hostSilence.instance!.lines() : null);
  const out: string[] = silent ? [...silent(), ''] : ["The host's silent stretches: not kept in this run of Core"];
  // Then Core's own restarts of the host (stack/hostrestart.ts): when, why, each step with its seconds, and the outcome.
  // The host's own lines kept with them go through the same redaction as its log below.
  const restarts = o.restarts ?? (hostRestart.instance ? () => hostRestart.instance!.lines() : null);
  if (restarts) out.push(...restarts().map((l) => (/the host's own log: /.test(l) ? clean(l) : l)), '');
  const t0 = Date.now();
  let infoMs = 0;
  // Side by side: a docker that hangs costs this section one wait of ten seconds, not one per question.
  const [info, stats, version] = await Promise.all([
    ask(run, 'docker', ['info', '--format', '{{.ServerVersion}} · {{.OperatingSystem}} · {{.NCPU}} processors · {{.ContainersRunning}} containers running']).finally(() => (infoMs = Date.now() - t0)),
    ask(run, 'docker', ['stats', '--no-stream', '--format', '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}']),
    // The program's own version, read by the Mac from the program's folder: it answers also when the host hangs,
    // which is when one wants to know whether a newer version of it exists.
    ask(run, 'defaults', ['read', `${hostApp}/Contents/Info`, 'CFBundleShortVersionString'], 3_000),
  ]);
  const said = 'why' in version ? '' : version.out.trim();
  out.push(`docker info: ${'why' in info ? info.why : clean(info.out.trim().split('\n')[0])} (${infoMs} ms)`);
  // Only what looks like a version is printed: whatever else the tool says is not.
  out.push(`${host.name}'s version: ${/^\d+(\.\d+){1,3}$/.test(said) ? said : 'not known'}`);
  out.push(`The chosen engines' host: ${host.name}`);
  out.push('', 'Each container now (its share of one processor, its memory), the busiest first:', ...('why' in stats ? [`  ${stats.why}`] : containerLines(stats.out)));

  const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  const list = (dir: string) => {
    try {
      return fs
        .readdirSync(dir)
        .map((name) => {
          try {
            const st = fs.statSync(path.join(dir, name));
            return st.isFile() ? { name, size: st.size, at: st.mtimeMs } : null;
          } catch {
            return null;
          }
        })
        .filter((x): x is { name: string; size: number; at: number } => !!x)
        .sort((a, b) => b.at - a.at);
    } catch {
      return null;
    }
  };

  const logDir = path.join(home, logRel);
  const logs = list(logDir);
  out.push('', `${host.name}'s own log folder (~/${logRel}):`);
  if (!logs) out.push('  not there');
  else if (!logs.length) out.push('  empty');
  else {
    for (const f of logs.slice(0, 30)) out.push(`  ${safeFileName(f.name)}  ${f.size} bytes  ${stamp(f.at)}`);
    /** The lines of the file's last `kb` KB (a first piece cut in the middle of a line is dropped). */
    const tail = (f: { name: string; size: number }, kb: number): string[] => {
      const len = Math.min(f.size, kb * 1024);
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(path.join(logDir, f.name), 'r');
      try {
        fs.readSync(fd, buf, 0, len, f.size - len);
      } finally {
        fs.closeSync(fd);
      }
      const lines = buf.toString('utf8').split('\n');
      return (f.size > len ? lines.slice(1) : lines).filter((l, i, all) => l || i < all.length - 1);
    };
    for (const f of logs.filter((x) => x.name.endsWith('.log')).slice(0, 4)) {
      // First what the host itself called a warning or an error (on Nov 16 its log said "stacks sampled": it had
      // noticed its own stall), looked for further back than the plain tail below reaches.
      out.push('', `--- ${safeFileName(f.name)} (its last ${WARN_LINES} lines that are warnings or errors)`);
      try {
        const warned = tail(f, WARN_KB).filter((l) => WARN_LEVEL.test(l)).slice(-WARN_LINES);
        out.push(warned.length ? clean(warned.join('\n')) : `(none in its last ${WARN_KB} KB)`);
      } catch {
        out.push('(not readable)');
      }
      out.push('', `--- ${safeFileName(f.name)} (its last 150 lines)`);
      try {
        out.push(clean(tail(f, 64).slice(-150).join('\n')));
      } catch {
        out.push('(not readable)');
      }
    }
  }

  const crashes = list(path.join(home, 'Library', 'Logs', 'DiagnosticReports'));
  out.push('', `Crash reports of macOS that name ${host.name} (names and dates only):`);
  const named = (crashes ?? []).filter((f) => (host.id === 'orbstack' ? /orbstack/i : /docker/i).test(f.name)).slice(0, 10);
  if (!crashes) out.push('  the folder is not there');
  else if (!named.length) out.push('  none');
  else for (const f of named) out.push(`  ${crashName(f.name)}  ${stamp(f.at)}`);
  // CineHarbor's own menu bar icon (1 December 2026: it died at once after every start, its own log empty): what
  // macOS says ended it, in its fixed words only (the exception, the signal, the reason's kind), never the rest.
  out.push('', "Crash reports of macOS that name CineHarbor's menu bar icon (what ended it):");
  const icon = (crashes ?? []).filter((f) => /cineharbor ?menu/i.test(f.name)).slice(0, 5);
  if (!crashes) out.push('  the folder is not there');
  else if (!icon.length) out.push('  none');
  else for (const f of icon) out.push(`  ${crashName(f.name)}  ${stamp(f.at)}  ${crashWhy(readHead(path.join(home, 'Library', 'Logs', 'DiagnosticReports', f.name)))}`);
  // macOS ended the icon for its signature (1 December 2026, "CODESIGNING" at every start): what codesign itself says
  // of the copy in place and of the copy in the version that runs, so the report shows which one is not whole.
  out.push('', "The menu bar icon's signature, as codesign checks it (the copy in place, then the version's own):");
  for (const [what, app] of [
    ['in place', path.join(home, 'Applications', 'CineHarbor Menu.app')],
    ["the version's", path.join(home, 'Library', 'Application Support', 'CineHarbor', 'app', 'current', 'menubar', 'CineHarbor Menu.app')],
  ] as const) {
    if (!fs.existsSync(app)) {
      out.push(`  ${what}: not there`);
      continue;
    }
    // codesign speaks on its error stream; a shell joins it, with the path as an argument (never in the command).
    const r = await ask(run, '/bin/sh', ['-c', '/usr/bin/codesign --verify --strict --deep --verbose=2 "$1" 2>&1; echo "exit $?"; /usr/bin/codesign -dv --verbose=2 "$1" 2>&1 | grep -E "^(Format|CodeDirectory|Signature|Info.plist|Sealed Resources|flags)" ', 'sh', app]);
    if ('why' in r) out.push(`  ${what}: ${r.why}`);
    else out.push(`  ${what}:`, ...clean(r.out.trim()).split('\n').slice(0, 20).map((l) => `    ${l}`));
  }
  return out;
}
