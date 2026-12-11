import type { FastifyInstance } from 'fastify';
import type { DeviceList } from '../tv/devices.ts';

/**
 * Settings → Devices at home (devices-1): the list of every device CineHarbor could play to, read only. Answers at
 * once from memory; a search older than a minute starts behind it, and the page asks again while it runs. Nothing
 * of an address or an identifier is in the answer: a device is named by a mark that means something to this Mac alone.
 */
export async function deviceRoutes(app: FastifyInstance, opts: { devices: DeviceList }) {
  app.get('/api/devices', async () => opts.devices.view());
}
