import type { FastifyInstance } from 'fastify';
import type { LibraryDisk } from '../settings.ts';

/**
 * Stopping a disk's downloads (docs 6.25), with no button yet: `POST /api/disks/:slug/downloads/stop` drains the disk.
 * Its clients are parked at once (no new grab goes there); what is on it keeps downloading and sharing from it until it
 * is done (draining never stops or moves a torrent, so a private-site duty is kept), and the disk then turns off by
 * itself. Answered at once (rule 8): the parking reaches the engines at their next set-up, in the background.
 */
export async function diskDownloadsRoutes(app: FastifyInstance, opts: { disks: () => Pick<LibraryDisk, 'slug' | 'downloads'>[]; drain: (slug: string) => Promise<void>; log?: (m: string) => void }) {
  app.post<{ Params: { slug: string } }>('/api/disks/:slug/downloads/stop', async (req, reply) => {
    const d = opts.disks().find((x) => x.slug === req.params.slug);
    if (!d) return reply.code(404).send({ error: 'disk_not_found' });
    if ((d.downloads ?? 'off') === 'off') return reply.code(409).send({ error: 'downloads_off' });
    if (d.downloads !== 'draining') {
      // The state is saved inside `drain` before its first await; the rest runs in the background.
      void opts.drain(d.slug).catch((err) => opts.log?.(`Downloads per disk: parking ${d.slug}'s clients waits for the next start (${err instanceof Error ? err.message : String(err)})`));
    }
    return {
      ok: true,
      downloads: 'draining',
      note: 'No new download goes to this disk. What is on it keeps downloading and keeps sharing from this disk until they are done (nothing owed to the private site is cut); then downloads to this disk turn off by themselves.',
    };
  });
}
