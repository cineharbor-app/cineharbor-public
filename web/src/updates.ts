// The plain decisions behind the update banner and the Updates card (no React, no page: tested in
// tools/shots/updates.test.mjs). Core says what an update waits for in `waitingFor`; an older Core sends
// nothing, and then the screens behave exactly as before.
import type { UpdateStatus } from './api.ts';

export type UpdateWait = 'viewing' | 'organize_running' | 'library_switch_running' | 'disk_erase_running' | 'selftest_running' | 'host_switch_running';
const WAITS: readonly string[] = ['viewing', 'organize_running', 'library_switch_running', 'disk_erase_running', 'selftest_running', 'host_switch_running'];

/** An install that was refused because something runs that a restart would break: it has a sentence of its own. */
export type UpdateBusy = 'library_switch_running' | 'organize_running' | 'disk_erase_running' | 'selftest_running' | 'host_switch_running';
export const updateBusy = (error: unknown): UpdateBusy | null => (error === 'library_switch_running' || error === 'organize_running' || error === 'disk_erase_running' || error === 'selftest_running' || error === 'host_switch_running' ? error : null);

/** A restart that is due and waits: what it waits for (said in place of "Restarting…"), or null. */
export function restartWaits(s: Pick<UpdateStatus, 'state'> & { waitingFor?: unknown }): UpdateWait | null {
  return s.state === 'restarting' && typeof s.waitingFor === 'string' && WAITS.includes(s.waitingFor) ? (s.waitingFor as UpdateWait) : null;
}

/** The version on offer installs by itself once the viewing is over (the line under the offer). */
export function installWaitsForViewing(s: Pick<UpdateStatus, 'state' | 'available'> & { waitingFor?: unknown }): boolean {
  return s.available && s.state !== 'restarting' && s.waitingFor === 'viewing';
}

/**
 * After Install, the version the page waits for before it reloads: the one Core says it installs (the version on
 * offer here may be the other channel's, or older than what an install already on its way puts in place). An
 * older Core names none: then the one on offer.
 */
export function versionToAwait(answer: { version?: string }, s: Pick<UpdateStatus, 'latest'>): string | null {
  return answer.version || s.latest;
}

/** The page reloads once Core runs the version it waits for (before that, the old version still answers). */
export function backOnVersion(running: string | undefined, awaited: string | null): boolean {
  return !!awaited && running === awaited;
}
