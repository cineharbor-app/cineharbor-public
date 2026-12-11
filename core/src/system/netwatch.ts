/**
 * The home-network watch: every 30 seconds one small look at the router, at the internet and at the engines' host,
 * side by side, each with a limit of three seconds. The last hour is kept in memory only (nothing is stored, and
 * a restart begins an empty hour); the report prints it as "network in the last hour". It changes nothing and
 * starts nothing, and it writes no log line: its only words are the report's, which hold times and milliseconds,
 * never an address or a name. One more reader since 0.9.255: "the engines' host does not answer"
 * (system/hostsilent.ts) reads the looks at the host after each round (`afterRound`, `hostRun`).
 *
 * Why (Nov 15): three times the app looked dead for minutes, and the report could not tell whether the home
 * network, the internet or the engines' host had stopped answering in those minutes.
 *
 * The looks: the router by one `ping` of the system (its address is what the Mac's default route names, from
 * system/macnetwork.ts, in memory only); the internet by opening a connection to a well-known name, which also
 * asks the home's name server; the engines' host by a small page of one engine that is not behind the VPN. No
 * look needs root or a dependency.
 */
import net from 'node:net';
import { HOST_PORTS } from '../stack/layout.ts';
import { runTool } from './hostreport.ts';
import { macNetwork } from './macnetwork.ts';

/** Milliseconds to the answer; 'refused': the place answered that nothing listens there; null: no answer. */
type Look = number | 'refused' | null;
type Name = 'router' | 'internet' | 'host';
type Round = { at: number } & Partial<Record<Name, Look>>;

const EVERY_MS = 30_000;
const KEEP = 120;
const KEEP_MS = 60 * 60_000;
/** A name every Mac asks for anyway; only a connection is opened, nothing is sent. */
const INTERNET = { host: 'www.apple.com', port: 443 };
const LABEL: Record<Name, string> = { router: 'the router', internet: 'the internet', host: "the engines' host" };

export class HomeNetworkWatch {
  /** The Mac's side, replaced by tests. Each gives the milliseconds its answer took, or rejects. */
  private ping = async (address: string, limitMs: number): Promise<number> => {
    const t0 = Date.now();
    // macOS: one packet, and at most two seconds of waiting for it.
    const out = await runTool('ping', ['-c', '1', '-t', '2', address], limitMs);
    return Number(/time[=<]([\d.]+) ?ms/.exec(out)?.[1] ?? Date.now() - t0);
  };
  private connect = (host: string, port: number, limitMs: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const t0 = Date.now();
      const sock = net.connect({ host, port, timeout: limitMs });
      const end = (err?: Error) => {
        sock.destroy();
        if (err) reject(err);
        else resolve(Date.now() - t0);
      };
      sock.once('connect', () => end());
      sock.once('timeout', () => end(new Error('timed out')));
      sock.once('error', end);
    });
  private http = async (url: string, limitMs: number): Promise<number> => {
    const t0 = Date.now();
    // Any answer counts, also an error page: the host carried a request and an answer.
    const res = await fetch(url, { signal: AbortSignal.timeout(limitMs) });
    await res.body?.cancel().catch(() => {});
    return Date.now() - t0;
  };
  private router = (): string | null => {
    // Also keeps the Mac's reading fresh (it asks again by itself once in five minutes).
    macNetwork.look();
    return macNetwork.router();
  };
  private now: () => number = Date.now;
  private limitMs = 3_000;

  private rounds: Round[] = [];
  /** Looks that have not ended yet: not asked again until they do. */
  private out = new Set<Name>();
  private flight: Promise<void> | null = null;

  /** One round; a second call while one runs joins it. Never throws. */
  round(): Promise<void> {
    this.flight ??= this.run()
      .catch(() => {})
      .finally(() => (this.flight = null));
    return this.flight;
  }

  private async run(): Promise<void> {
    const at = this.now();
    const address = this.router();
    const [router, internet, host] = await Promise.all([
      address ? this.look('router', () => this.ping(address, this.limitMs)) : undefined,
      this.look('internet', () => this.connect(INTERNET.host, INTERNET.port, this.limitMs)),
      this.look('host', () => this.http(`http://127.0.0.1:${HOST_PORTS.sonarr}/ping`, this.limitMs)),
    ]);
    this.rounds.push({ at, ...(router !== undefined ? { router } : {}), internet, host });
    this.rounds = this.lastHour();
    // What reads the looks right after them ("the engines' host does not answer", system/hostsilent.ts): it rides on
    // this round instead of a timer of its own. Its failure is its own.
    try {
      this.afterRound?.();
    } catch {}
  }

  /** Run after each round (set where Core starts). */
  afterRound: (() => void) | null = null;

  /**
   * Since when the looks at the engines' host got no answer, one after another until the last one (null: the last
   * look got an answer, or "nothing listens there", or there is no look yet), and when the last look was. Looks more
   * than 90 seconds apart are not one row (a Mac that slept). From memory: asks nobody.
   */
  hostRun(): { silentSince: number | null; lastAt: number | null } {
    const looks = this.rounds.filter((r) => r.host !== undefined);
    const last = looks[looks.length - 1];
    if (!last) return { silentSince: null, lastAt: null };
    let since: number | null = null;
    for (let i = looks.length - 1; i >= 0 && looks[i].host === null; i--) {
      if (since != null && since - looks[i].at > 90_000) break;
      since = looks[i].at;
    }
    return { silentSince: since, lastAt: last.at };
  }

  /** One look with its limit. One that is still out from an earlier round is not asked again: it counts as no answer. */
  private async look(name: Name, ask: () => Promise<number>): Promise<Look> {
    if (this.out.has(name)) return null;
    this.out.add(name);
    let timer: NodeJS.Timeout | undefined;
    const asked = Promise.resolve()
      .then(ask)
      .finally(() => this.out.delete(name));
    // The look's own limit should end it; the timer below makes sure the round goes on when it does not. (A look
    // that fails after that is still nobody's unhandled rejection: the race below has taken its failure.)
    try {
      const ms = await Promise.race([asked, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('timed out')), this.limitMs + 500)))]);
      return Number.isFinite(ms) ? Math.round(ms) : null;
    } catch (err) {
      return (err as { code?: string; cause?: { code?: string } }).code === 'ECONNREFUSED' || (err as { cause?: { code?: string } }).cause?.code === 'ECONNREFUSED' ? 'refused' : null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The rounds of the last hour: by their number and by their time (a Mac that slept leaves old rounds behind). */
  private lastHour(): Round[] {
    const from = this.now() - KEEP_MS;
    return this.rounds.filter((r) => r.at >= from).slice(-KEEP);
  }

  /** Starts the timer (the first look a minute after Core starts); gives the stop. */
  start(everyMs = EVERY_MS, firstMs = 60_000): () => void {
    let id: NodeJS.Timeout | undefined;
    const first = setTimeout(() => {
      void this.round().catch(() => {});
      id = setInterval(() => void this.round().catch(() => {}), everyMs);
      id.unref?.();
    }, firstMs);
    first.unref?.();
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }

  /** The report's "network in the last hour": per look how often it was asked and answered, how fast, and when it was not. */
  lines(): string[] {
    const rounds = this.lastHour();
    if (!rounds.length) return ['(no look yet: the watch looks every 30 seconds from a minute after Core starts, and keeps the last hour in memory only)'];
    const clock = (ms: number) => new Date(ms).toISOString().slice(11, 19);
    const out = [`${rounds.length} looks, one every 30 seconds, ${clock(rounds[0].at)}–${clock(rounds[rounds.length - 1].at)} UTC (kept in memory only: a restart of Core begins again)`];
    for (const name of ['router', 'internet', 'host'] as const) {
      const asked = rounds.filter((r) => r[name] !== undefined).map((r) => ({ at: r.at, v: r[name] as Look }));
      if (!asked.length) {
        out.push(`  ${LABEL[name]}: not asked (${name === 'router' ? 'the Mac did not say where its router is' : 'no look yet'})`);
        continue;
      }
      const ms = asked.map((a) => a.v).filter((v): v is number => typeof v === 'number').sort((a, b) => a - b);
      const refused = asked.filter((a) => a.v === 'refused').length;
      out.push(
        [
          `  ${LABEL[name]}: asked ${asked.length}`,
          `no answer ${asked.filter((a) => a.v === null).length}`,
          ...(refused ? [`${name === 'host' ? 'nothing listening' : 'refused'} ${refused}`] : []),
          ...(ms.length ? [`usually ${ms[Math.floor(ms.length / 2)]} ms`, `slowest ${ms[ms.length - 1]} ms`] : []),
        ].join(' · '),
      );
      // Each stretch of looks in a row that got no answer (or a refusal): from when until when.
      const stretches: { what: null | 'refused'; from: number; to: number; n: number }[] = [];
      let open: (typeof stretches)[number] | null = null;
      for (const a of asked) {
        const what = typeof a.v === 'number' ? undefined : a.v;
        if (what === undefined) open = null;
        else if (open && open.what === what) (open.to = a.at), open.n++;
        else stretches.push((open = { what, from: a.at, to: a.at, n: 1 }));
      }
      for (const s of stretches.slice(-20))
        out.push(`    ${s.what === null ? 'no answer' : name === 'host' ? 'nothing listening (the engines were stopped or starting)' : 'refused'} ${s.n === 1 ? clock(s.from) : `${clock(s.from)}–${clock(s.to)}`} UTC (${s.n} ${s.n === 1 ? 'look' : 'looks'})`);
    }
    return out;
  }
}

/** The one Core runs and the report reads. */
export const homeNetworkWatch = new HomeNetworkWatch();
