/**
 * HDMI switchers between a player and a TV (screen-path-1). A switcher that passes no HDMI-CEC leaves the TV on the
 * wrong source, so the path to the screen has a step for it: the switcher's driver is asked to switch to a port.
 *
 *  - `manual`: no wire to it. The step only says "Set the switcher to port N" under the watch button.
 *  - `aten_vs`: an ATEN VS-series switcher (VS0801HB and its kin) on its RS-232 port, through a network-serial
 *    adapter that CineHarbor reaches by TCP (host and port typed in Settings; the adapter does the serial side:
 *    19200 baud, 8N1, no flow control, as ATEN's manual says). The command is `sw i0N` and a carriage return, ports
 *    01 to 08; the switcher answers "Command OK" or "Command incorrect". (A note once here, that the Auto switch must be
 *    on, came from ATEN's FAQ for another model, the VS0801A, not this one.) On the owner's switcher, through a straight
 *    serial cable, nothing answered (Nov 21): a null-modem adapter between the switcher and the network adapter is the
 *    next step. Prepared, not yet tried on hardware.
 *
 * A driver never throws: it answers how the step went, within its limit.
 */
import net from 'node:net';

export type SwitchEnd = 'switched' | 'manual' | 'refused' | 'no_answer' | 'unreachable';
export interface SwitcherDriver {
  kind: 'manual' | 'aten_vs';
  switchTo(port: number, limitMs: number): Promise<SwitchEnd>;
  /** What the switcher says of itself (a read), when the driver can ask: its answer's words only. */
  read?(limitMs: number): Promise<string | null>;
  /** The port it is on now, when the driver can ask (null: could not tell). A switcher set by hand has none. */
  port?(limitMs: number): Promise<number | null>;
}
/** A switcher as Settings keeps it (`screen.switchers`). The adapter's address is kept here and never printed. */
export interface SwitcherRecord {
  id: string;
  name: string;
  kind: 'manual' | 'aten_vs';
  ports: number;
  host?: string;
  tcpPort?: number;
  /** The TV and its input the switcher feeds (its remote turns the TV there before the port). */
  tv?: string;
  input?: string;
  inputLabel?: string;
  /** The input was chosen by hand (HDMI 1 to 4) when the TV could not be read. */
  inputByHand?: true;
  /** Each port's name (the device on it), and the known player it is, when it is one. By port number. */
  portNames?: Record<string, { name: string; device?: string }>;
}

export const manualDriver: SwitcherDriver = { kind: 'manual', switchTo: async () => 'manual' };

/** One command to the adapter and its first line of answer (a carriage return or a newline ends it), within the limit. */
function exchange(host: string, port: number, command: string, limitMs: number, ends: (line: string) => boolean = (l) => /command/i.test(l)): Promise<{ ok: true; said: string } | { ok: false; why: 'no_answer' | 'unreachable' }> {
  return new Promise((resolve) => {
    let said = '';
    let connected = false;
    let done = false;
    const s = net.connect({ host, port });
    const finish = (r: { ok: true; said: string } | { ok: false; why: 'no_answer' | 'unreachable' }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      s.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish(connected ? { ok: false, why: 'no_answer' } : { ok: false, why: 'unreachable' }), limitMs);
    s.on('error', () => finish(connected ? { ok: false, why: 'no_answer' } : { ok: false, why: 'unreachable' }));
    s.on('connect', () => {
      connected = true;
      s.write(command);
    });
    s.on('data', (d) => {
      said += d.toString('latin1');
      if (said.length > 400) return finish({ ok: true, said: said.slice(0, 400) });
      // The switcher echoes the command first on some firmware: the answer is the line that says "Command".
      const line = said.split(/[\r\n]+/).find(ends);
      if (line) finish({ ok: true, said: line.trim() });
    });
    s.on('close', () => finish(said ? { ok: true, said: said.trim() } : connected ? { ok: false, why: 'no_answer' } : { ok: false, why: 'unreachable' }));
  });
}

/** The ATEN VS-series driver over a network-serial adapter (`host`, `port` of the adapter). */
export function atenVsDriver(host: string, port: number, ports = 8): SwitcherDriver {
  return {
    kind: 'aten_vs',
    async switchTo(n, limitMs) {
      if (!Number.isInteger(n) || n < 1 || n > Math.min(ports, 8)) return 'refused';
      const r = await exchange(host, port, `sw i${String(n).padStart(2, '0')}\r`, limitMs);
      if (!r.ok) return r.why;
      return /command ok/i.test(r.said) ? 'switched' : 'refused';
    },
    async read(limitMs) {
      // "read" asks the switcher its state; only its words are kept (letters, digits and spaces).
      const r = await exchange(host, port, 'read\r', limitMs);
      return r.ok ? r.said.replace(/[^A-Za-z0-9 :]/g, '').slice(0, 80) : null;
    },
    async port(limitMs) {
      // Its answer to "read" has a line "Input: port 03" (after a "Command OK" line on some firmware); "Command
      // incorrect" ends it with no port.
      const r = await exchange(host, port, 'read\r', limitMs, (l) => /input\s*:?\s*port\s*\d/i.test(l) || /incorrect/i.test(l));
      const m = r.ok ? /input\s*:?\s*port\s*0*(\d{1,2})\b/i.exec(r.said) : null;
      const n = m ? Number(m[1]) : NaN;
      return Number.isInteger(n) && n >= 1 && n <= Math.min(ports, 8) ? n : null;
    },
  };
}

/** The driver of a kept switcher; a record with no adapter address is driven by hand. */
export function driverOf(rec: SwitcherRecord): SwitcherDriver {
  return rec.kind === 'aten_vs' && rec.host && rec.tcpPort ? atenVsDriver(rec.host, rec.tcpPort, rec.ports) : manualDriver;
}
