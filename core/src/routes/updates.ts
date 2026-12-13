import type { FastifyInstance } from 'fastify';
import type { Updater } from '../updater/updater.ts';
import { CHANGELOG } from '../changelog.ts';

export async function updateRoutes(app: FastifyInstance, opts: { updater: Updater }) {
  const { updater } = opts;

  app.get('/api/update/status', async () => updater.status());

  // The owner's own install command (Settings → Updates): its own route, so that the address under his root is in no
  // report and no State now (they print the status).
  app.get('/api/update/own-installer', async () => ({ command: updater.ownInstaller() }));

  app.get('/api/changelog', async () => CHANGELOG);

  app.post('/api/update/check', async () => {
    await updater.check();
    return updater.status();
  });

  // The owner's own tap: installs and restarts whatever is being watched. A restart that is already due needs
  // no check (the update site may be out of reach) and no second download: the tap ends its wait.
  app.post('/api/update/install', async (req, reply) => {
    // An install is already running (the 6-hourly timer, or a tap on another screen): the tap joins it as the
    // owner's own (its restart does not wait for a viewing), and the page is told to wait for that version, not
    // for what a check finds now. No check either: it would hide "Downloading" on the screen.
    const running = updater.installingWhat();
    if (running) {
      updater.install(running, { owner: true }).catch(() => {});
      return { ok: true, version: running.version };
    }
    const m = updater.restartWaiting() ?? (await updater.check());
    if (!m) return reply.code(400).send({ error: 'no_update' });
    updater.install(m, { owner: true }).catch(() => {});
    // The page waits for the version that comes back up (not for the one it last saw on offer, which may have
    // come from the other channel). Read again after the check: an install begun meanwhile is what the tap joined.
    return { ok: true, version: updater.installingNow ?? updater.restartWaiting()?.version ?? m.version };
  });

  // Changes only the fields sent: a body with only the channel must not switch automatic installs off.
  app.put<{ Body: { autoUpdate?: unknown; channel?: unknown } | undefined }>('/api/update/settings', async (req, reply) => {
    const b = typeof req.body === 'object' && req.body !== null ? req.body : {};
    // Everything is checked before anything is saved.
    if ('channel' in b && b.channel !== 'stable' && b.channel !== 'beta') return reply.code(400).send({ error: 'bad_channel' });
    if ('autoUpdate' in b && typeof b.autoUpdate !== 'boolean') return reply.code(400).send({ error: 'bad_auto_update' });
    const changed = 'channel' in b && b.channel !== updater.channel;
    if (changed) {
      try {
        updater.setChannel(b.channel as string);
      } catch (err) {
        if ((err as Error).message === 'install_running') return reply.code(409).send({ error: 'install_running' });
        throw err;
      }
    }
    if (typeof b.autoUpdate === 'boolean') updater.autoUpdate = b.autoUpdate;
    // The answer is the status after a check on the new channel (bounded by the check's own 20 s limit, as
    // for "Check for updates"), so the card knows what the new channel offers. Not while Core restarts into a
    // new version: the check would hide "Restarting", and the new version checks by itself.
    if (changed && updater.status().state !== 'restarting') await updater.check();
    return updater.status();
  });
}
