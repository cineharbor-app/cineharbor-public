/**
 * The words of a library disk's rename (Core: core/src/system/diskrename.ts). Plain functions, so that what each state
 * says is decided in one place (the card, the sheet and the shots read the same).
 */
import { isolate } from './diskguards.ts';

/** What Core sends for the rename (no paths: only the two names). */
export interface RenameView {
  phase: 'idle' | 'stopping' | 'renaming' | 'restarting' | 'starting' | 'plex_try' | 'plex_scan' | 'plex_old' | 'done' | 'undone' | 'undoing' | 'failed';
  id: string;
  which: string;
  fromName: string;
  toName: string;
  phaseAt: number;
  endedAt?: number;
  why?: string;
  refusal?: string;
  blockedBy?: string;
  engineHold?: boolean;
  waitDisk?: { since: number };
  /** `pct`: Plex's own progress while it scans. `done`: titles kept, known only once they were checked (`checked`). */
  scanned?: { done: number; total: number; pct?: number | null; at: number; checked?: boolean };
  scanFrom?: number;
  askedAt?: number;
  /** The way back: since when the old folders are waited for, and how many titles Plex did not list there yet. */
  backScanAt?: number;
  backMissing?: number;
  notRecovered?: number;
}
export interface RenameRow {
  slug: string;
  uuid: string | null;
  canRename: boolean;
  why: string | null;
}

type T = (key: string, vars?: Record<string, unknown>) => string;

export const NAME_MAX = 40;
const ALLOWED = /^[\p{L}\p{N} ._()-]+$/u;

/** The rules of the name's own letters (Core checks the same, and decides). */
export function nameRule(raw: string): 'name_empty' | 'name_chars' | 'name_marks' | 'name_long' | 'name_numbered' | null {
  if (!raw) return 'name_empty';
  const name = raw.normalize('NFC');
  if (name.normalize('NFD') !== name || /\p{M}/u.test(name)) return 'name_marks';
  if (!ALLOWED.test(name) || name.trim() !== name || name.startsWith('.')) return 'name_chars';
  if ([...name].length > NAME_MAX) return 'name_long';
  if (/ \d+$/.test(name)) return 'name_numbered';
  return null;
}

/** A refusal's words (Core's code); a rule of the name is said with which rule. Unknown codes: a plain "try again". */
export function refusalText(t: T, code: string | undefined, rename?: RenameView | null, time?: (ms: number) => string): string {
  const c = code ?? 'other';
  if (['name_chars', 'name_marks', 'name_long', 'name_numbered'].includes(c)) return t('libraryDisks.rename.err.name_rule', { rule: t(`libraryDisks.rename.rule.${c}`) });
  if (c === 'rename_running' && rename?.phase === 'failed') return t('libraryDisks.rename.err.rename_running_failed');
  if (c === 'rename_running' && rename?.phase === 'plex_scan') {
    const s = rename.scanned;
    const at = time?.(rename.scanFrom ?? rename.phaseAt) ?? '';
    if (s?.checked) return t('libraryDisks.rename.err.rename_running_plex_kept', { done: s.done, total: s.total, time: at });
    return t(s?.pct != null ? 'libraryDisks.rename.err.rename_running_plex' : 'libraryDisks.rename.err.rename_running_plex_nopct', { pct: s?.pct ?? 0, time: at });
  }
  const key = `libraryDisks.rename.err.${c}`;
  const said = t(key, { defaultValue: '' });
  return said && said !== key ? said : t('libraryDisks.rename.err.other');
}

/** "4471 of 4471 titles kept." once the titles were checked (a rename with no title in Plex has no count). */
function kept(t: T, r: RenameView, after = false): string {
  if (!r.scanned?.total) return '';
  const s = t('libraryDisks.rename.kept', { done: r.scanned.done, total: r.scanned.total });
  return after ? ` ${s}` : `${s} `;
}

/** The line a running or ended rename shows on its disk's row, and which buttons go with it. */
export function renameLine(t: T, r: RenameView, time: (ms: number) => string): { text: string; tone: 'wait' | 'ok' | 'bad'; retry?: boolean; ask?: boolean } {
  const to = isolate(r.toName);
  const from = isolate(r.fromName);
  const why = r.why ? (r.why === 'refused_later' && r.refusal ? `${t('libraryDisks.rename.why.refused_later')} ${refusalText(t, r.refusal, r, time)}` : t(`libraryDisks.rename.why.${r.why}`)) : '';
  if (r.waitDisk) return { text: t('libraryDisks.rename.phase.away'), tone: 'bad' };
  if (r.askedAt) {
    // The hours the wait has really lasted (from the scan's start, or the last "Keep waiting").
    const since = r.phase === 'undoing' ? r.backScanAt : r.scanFrom ?? r.phaseAt;
    const hours = Math.max(1, Math.round((r.askedAt - (since ?? r.askedAt)) / 3_600_000));
    if (r.phase === 'undoing') return { text: t('libraryDisks.rename.askedBack', { n: r.backMissing ?? 0, hours, from }), tone: 'bad', ask: true };
    // A count of titles not found only once they were checked; before that, only that the scan has not ended.
    if (!r.scanned?.checked) return { text: t('libraryDisks.rename.askedScan', { hours }), tone: 'bad', ask: true };
    const n = Math.max(0, r.scanned.total - r.scanned.done);
    return { text: t('libraryDisks.rename.asked', { n, hours }), tone: 'bad', ask: true };
  }
  switch (r.phase) {
    case 'plex_scan': {
      // What is true at each moment: while Plex scans, only how far it is (titles are counted only by the check that
      // follows); after a check that left some not found, how many were kept so far.
      const s = r.scanned;
      const at = time(r.scanFrom ?? r.phaseAt);
      if (s?.checked) return { text: t('libraryDisks.rename.phase.plex_scan_kept', { to, done: s.done, total: s.total, time: at }), tone: 'wait' };
      return { text: t(s?.pct != null ? 'libraryDisks.rename.phase.plex_scan' : 'libraryDisks.rename.phase.plex_scan_nopct', { to, pct: s?.pct ?? 0, time: at }), tone: 'wait' };
    }
    case 'plex_old':
      return { text: `${kept(t, r)}${t('libraryDisks.rename.phase.plex_old')}`, tone: 'wait' };
    case 'done':
      return { text: `${t('libraryDisks.rename.phase.done', { to })}${kept(t, r, true)}`, tone: 'ok' };
    case 'undoing':
      return { text: t('libraryDisks.rename.phase.undoing', { why, from }).trim(), tone: 'wait' };
    case 'undone':
      return { text: t('libraryDisks.rename.phase.undone', { from, why, next: r.why ? t(`libraryDisks.rename.next.${r.why}`) : '' }).replace(/\s+/g, ' ').trim(), tone: 'bad' };
    case 'failed':
      return {
        text: t('libraryDisks.rename.phase.failed', { blocked: t(`libraryDisks.rename.blocked.${r.blockedBy ?? 'paths_failed'}`, { from }), engines: t(r.engineHold ? 'libraryDisks.rename.phase.enginesStopped' : 'libraryDisks.rename.phase.enginesRunning') }),
        tone: 'bad',
        retry: true,
      };
    case 'idle':
      return { text: '', tone: 'ok' };
    default:
      return { text: t(`libraryDisks.rename.phase.${r.phase}`), tone: 'wait' };
  }
}
