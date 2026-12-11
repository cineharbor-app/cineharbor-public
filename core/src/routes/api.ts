import path from 'node:path';
import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { eraseActive } from '../system/diskeraserules.ts';
import { VERSION } from '../config.ts';
import { listDisks, suggestLibraryDisk } from '../system/disks.ts';
import type { Settings, SettingsStore } from '../settings.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { copyTargetMount, type MigrateState } from '../system/migrate.ts';
import { newHomeTag } from '../vpn/stored.ts';
import { renameBusy } from '../system/diskrename.ts';

/**
 * Why the library's disks cannot be changed from the settings right now, or null. While a library copy
 * or switch runs, "Stop everything" is on, or a disk is disconnected on purpose, the engines are held or
 * about to be: a new main folder or disk list would be used at their next start (also after an update) —
 * maybe a half-copied disk, or one that is unplugged. The copy, the switch and the disk panel change these
 * values themselves, through the settings store, not through this request.
 * A copy that stopped on an error counts too, until it is closed: it waits for "Try again", and the new
 * disk still holds the half copy (the same rule the engines use to tell that disk from the library).
 */
export function libraryLocked(state: StateStore): string | null {
  // A library disk's rename (system/diskrename.ts), `failed` included: the roots are its to change until it ends.
  if (renameBusy(state)) return 'rename_running';
  const move = state.get<MigrateState>('migrate');
  if (move && (['copying', 'copied', 'switching'].includes(move.phase) || copyTargetMount(move))) return 'library_move_running';
  const quiet = state.get<{ phase?: string }>('quiet.all')?.phase;
  if (quiet && quiet !== 'idle') return 'stop_everything_on';
  if (state.get('disks.disconnected')) return 'disk_disconnected';
  // A disk being erased: nothing else changes which disks there are until it has ended (45 minutes at the most).
  if (eraseActive(state)) return 'disk_erase_running';
  return null;
}

export async function apiRoutes(app: FastifyInstance, opts: { settings: SettingsStore; state: StateStore; erasePending?: (mount: string) => Promise<boolean> }) {
  const { settings, state } = opts;

  app.get('/api/health', async () => ({ ok: true }));

  app.get('/api/version', async () => ({ version: VERSION }));

  app.get('/api/system/disks', async () => {
    const disks = await listDisks();
    const suggested = suggestLibraryDisk(disks);
    return {
      disks,
      suggestedMountPoint: suggested?.mountPoint ?? null,
      suggestedLibraryRoot: suggested?.libraryRoot ?? null,
    };
  });

  app.get('/api/settings', async () => settings.get());

  app.patch<{ Body: Partial<Settings> }>('/api/settings', async (req, reply) => {
    // The viewing settings are written only by POST /api/viewing, field by field: this route writes a nested
    // object whole, so a page loaded before another device changed the speeds would write the old ones back.
    const { viewing: _viewing, ...body } = req.body ?? {};
    const now = settings.get();
    const moves =
      (body.libraryRoot !== undefined && body.libraryRoot !== now.libraryRoot) ||
      (body.libraryDisks !== undefined && JSON.stringify(body.libraryDisks) !== JSON.stringify(now.libraryDisks ?? []));
    // Running setup again replaces the whole app with the wizard, which hides the buttons that start
    // everything again, and turns off the jobs that only run once setup is done (the private site's seeding guard).
    const rerun = body.setupComplete === false && now.setupComplete;
    const locked = moves || rerun ? libraryLocked(state) : null;
    if (locked) return reply.code(409).send({ error: locked });
    // A disk whose erase was begun and never seen to end does not become a library disk by a choice in Settings or
    // in the setup either (it may be half erased, or erased a minute from now).
    if (moves && opts.erasePending) {
      const had = [now.libraryRoot, ...(now.libraryDisks ?? []).map((d) => d.root)];
      const fresh = [body.libraryRoot, ...((body.libraryDisks as { root?: string }[] | undefined) ?? []).map((d) => d?.root)].filter((r): r is string => typeof r === 'string' && !had.includes(r));
      for (const m of new Set(fresh.map((r) => /^\/Volumes\/[^/]+/.exec(r)?.[0]).filter((m): m is string => !!m))) {
        if (await opts.erasePending(m).catch(() => true)) return reply.code(409).send({ error: 'erase_pending' });
      }
      // Asked again after the wait (rule 3).
      const again = libraryLocked(state);
      if (again) return reply.code(409).send({ error: again });
    }
    if (body.libraryRoot) {
      const parent = path.dirname(body.libraryRoot);
      if (!fs.existsSync(parent)) {
        return reply.code(400).send({ error: 'library_parent_missing', path: parent });
      }
    }
    // The VPN is saved field by field: a page that loaded a while ago (the provider was changed on another
    // device since) sends only what it changes, and must not write back the provider it still shows.
    // A field sent as null is removed (JSON has no "undefined").
    if (body.vpn) {
      const vpn: Record<string, unknown> = { ...now.vpn, ...body.vpn };
      for (const k of Object.keys(vpn)) if (vpn[k] === null && k !== 'provider') delete vpn[k];
      // A VPN change of a page loaded before POST /api/vpn/use: home's tag takes a new value in the same step, so a
      // request of the new page made before it is stale (src/vpn/stored.ts).
      newHomeTag(state);
      return settings.update({ ...body, vpn: vpn as Settings['vpn'] });
    }
    return settings.update(body);
  });
}
