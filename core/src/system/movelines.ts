/**
 * The move to a new Mac in State now and in the report: one line for the preparation (the old Mac), one for the
 * checks after the move (the new Mac), and what should never be true about them.
 */
import { AFTER_KEY, MANIFEST_KEY, MOVE_HOLD, PREPARE_KEY, siteList, type MoveManifest, type PrepareState } from './movemac.ts';
import { sitesLabel } from '../sites/index.ts';
import { CHECK_IDS, ESSENTIAL, SLOW_EVERY_MS, STUCK_MS, type AfterState } from './movechecks.ts';
import type { StateLine } from './statenow.ts';

/** Ready but still the full Core this long after: the restart into the handed-over page did not happen. */
export const READY_RESTART_MS = 10 * 60_000;
/** The checks' round runs every minute: none for this long while checking is a round that stopped. */
export const ROUND_SILENT_MS = 15 * 60_000;

const iso = (t?: number | null) => (typeof t === 'number' ? new Date(t).toISOString() : undefined);
const mins = (ms: number) => Math.round(ms / 60_000);

export function moveMacLines(d: { get: <T>(k: string) => T | null; now: number; holds: string[]; enginesUp: boolean | null; handedOverPage?: boolean }): StateLine[] {
  const lines: StateLine[] = [];
  const p = d.get<PrepareState>(PREPARE_KEY) ?? { phase: 'idle' };
  const held = d.holds.includes(MOVE_HOLD);
  if (p.phase !== 'idle' || held) {
    const broken: string[] = [];
    if (p.phase === 'ready' && d.enginesUp === true) broken.push('handed over to a new Mac, yet the engines run on this Mac');
    if (p.phase === 'ready' && !d.handedOverPage && d.now - (p.phaseAt ?? d.now) > READY_RESTART_MS) broken.push(`handed over ${mins(d.now - (p.phaseAt ?? d.now))} minutes ago, yet Core did not restart into the handed-over page`);
    if (held && !['stopping', 'plex', 'ready', 'failed', 'undoing'].includes(p.phase)) broken.push(`the engines are held for the move to a new Mac, which is ${p.phase}`);
    const state =
      p.phase === 'ready'
        ? `handed over (this Mac's id ${p.handedOver?.uuid ? 'noted' : 'not noted'})${d.handedOverPage ? '; only the handed-over page is served' : ''}`
        : p.phase === 'failed'
          ? `failed in ${p.failed?.from} (${p.failed?.code})`
          : p.phase;
    const detail = [p.error ? `retrying since ${iso(p.errorSince)}: ${p.error.slice(0, 160)}` : '', p.pausedAt ? 'the downloads\' pause is its own' : p.wasPaused ? 'the downloads were paused before (not its own)' : '', p.held ? 'the engines\' hold is its own' : '', p.plexWasRunning ? 'Plex quit by it' : '']
      .filter(Boolean)
      .join('; ');
    lines.push({ machine: 'Move to a new Mac (preparing)', state, since: iso(p.phase === 'ready' ? p.handedOver?.at : p.phaseAt), ...(detail ? { detail } : {}), broken });
  }
  const a = d.get<AfterState>(AFTER_KEY);
  if (a) {
    const broken: string[] = [];
    const notPassed = CHECK_IDS.filter((id) => a.checks[id]?.status !== 'passed');
    const essentialOpen = ESSENTIAL.filter((id) => a.checks[id]?.status !== 'passed');
    if (a.phase === 'checking' && essentialOpen.length && d.now - a.arrivedAt > STUCK_MS) broken.push(`after-move checks stuck: ${essentialOpen.join(', ')} not passed ${mins(d.now - a.arrivedAt)} minutes after the move`);
    // Once the essential checks passed (or the pause was resumed) a round runs hourly (movechecks.ts SLOW_EVERY_MS): no
    // round for 42 minutes was marked "!!" then (30 November), though nothing was wrong.
    const slow = !essentialOpen.length || !!a.pauseResumed;
    const silentAfter = slow ? SLOW_EVERY_MS + ROUND_SILENT_MS : ROUND_SILENT_MS;
    if (a.phase === 'checking' && d.now - (a.lastRound ?? a.arrivedAt) > silentAfter) broken.push(`the after-move checks made no round for ${mins(d.now - (a.lastRound ?? a.arrivedAt))} minutes`);
    const counts = (s: string) => CHECK_IDS.filter((id) => a.checks[id]?.status === s).length;
    const state =
      a.phase === 'checking'
        ? `checking: ${counts('passed')} passed, ${counts('not_yet')} not yet, ${counts('failed')} failed`
        : a.phase === 'done'
          ? a.openAtEnd?.length
            ? `ended three days after the move, still open: ${a.openAtEnd.join(', ')}`
            : 'every check passed'
          : 'hidden by the owner';
    const detail = [notPassed.length && a.phase !== 'done' ? `open: ${notPassed.map((id) => `${id} (${a.checks[id]?.code ?? 'not run'})`).join(', ')}` : '', a.pauseResumed ? `the preparation's pause resumed ${iso(a.pauseResumed)}` : a.phase === 'checking' ? "the preparation's pause holds until disks and torrents pass" : '']
      .filter(Boolean)
      .join('; ');
    lines.push({ machine: 'After the move to a new Mac', state, since: iso(a.phase === 'checking' ? a.arrivedAt : a.doneAt), ...(detail ? { detail } : {}), broken });
  }
  return lines;
}

/** The report's section: the records as stored, the manifest's counts, and every check with what it found (torrent names included: the report is private). */
export function moveSection(get: <T>(k: string) => T | null): string {
  const p = get<PrepareState>(PREPARE_KEY);
  const m = get<MoveManifest>(MANIFEST_KEY);
  const a = get<AfterState>(AFTER_KEY);
  if (!p && !m && !a) return '(never prepared)';
  const out: string[] = [];
  out.push(`Preparation: ${JSON.stringify(p ?? { phase: 'idle' })}`);
  if (m) {
    out.push(
      `Manifest of ${iso(m.at)} (version ${m.version}): ${m.torrents.total} torrents (${Object.entries(m.torrents.byCategory).map(([k, v]) => `${k} ${v}`).join(', ')}), ${siteList(m).length} from ${sitesLabel()}; qBittorrent's saved torrents ${m.resumeFiles ?? 'not counted'}; shows ${m.sonarr ?? '?'}, movies ${m.radarr ?? '?'}; ` +
        `Plex ${m.plex ? `${m.plex.sections.map((s) => `${s.title} ${s.count}`).join(', ')}` : 'not counted'}${m.plexWasRunning ? ' (quit for the move)' : ''}; TVs and boxes ${m.tvs.length}; disks ${m.disks.map((x) => `${x.name} (id ${x.uuid ? 'noted' : 'not known'})`).join(', ')}; ` +
        `update channel ${m.settings.channel}; outside access ${m.settings.remote ? 'on' : 'off'}; home address ${m.lan ? 'noted' : 'not known'}; pause ${m.pausedAt ? 'made by the preparation' : m.wasPaused ? 'the owner\'s, from before' : 'none'}`,
    );
  }
  if (a) {
    if (a.openAtEnd?.length) out.push(`Ended three days after the move with these still open: ${a.openAtEnd.join(', ')}`);
    out.push(`After the move: ${a.phase}, arrived ${iso(a.arrivedAt)}, last round ${iso(a.lastRound) ?? 'none'}${a.pauseResumed ? `, pause resumed ${iso(a.pauseResumed)}` : ''}${a.plexStarted ? ', Plex started by it' : ''}`);
    for (const id of CHECK_IDS) {
      const c = a.checks[id];
      out.push(`  ${id}: ${c ? `${c.status} (${c.code})${c.n ? ` ${JSON.stringify(c.n)}` : ''}${c.names?.length ? ` · ${c.names.join(', ')}` : ''}` : 'not run yet'}`);
      if (c?.missing?.length) out.push(...c.missing.map((n) => `    missing: ${n}`));
    }
  }
  return out.join('\n');
}
