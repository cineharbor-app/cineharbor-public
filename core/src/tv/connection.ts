/**
 * Each LG TV's own word on how it is connected to the home network, for the report: a TV on Wi-Fi is the first
 * suspect when a heavy film stops and starts. A question only, to a paired TV (one that was never paired would
 * show "allow?" on its screen: it is not asked). The answer also holds addresses and the network's name: only one
 * of three words leaves this file.
 */
import { LgTv } from './lg.ts';
import type { TvRecord } from './records.ts';

export type TvConnection = 'by cable' | 'by Wi-Fi' | 'not said';

/** The TV's answer to `connectionmanager/getStatus`, reduced to one word. */
export function connectionWord(r: unknown): TvConnection {
  const state = (part: unknown) => (part && typeof part === 'object' ? (part as { state?: unknown }).state : undefined);
  const a = r && typeof r === 'object' ? (r as { wired?: unknown; wifi?: unknown }) : {};
  return state(a.wired) === 'connected' ? 'by cable' : state(a.wifi) === 'connected' ? 'by Wi-Fi' : 'not said';
}

/** Asks one TV (a connection of its own, closed at the end). */
async function askTv(tv: TvRecord): Promise<unknown> {
  // Its saved address is another TV's now (tv/lgaddress.ts): its key never goes there.
  if (tv.ipStale) throw new Error('tv_unreachable: stale address');
  const c = new LgTv(tv.ip);
  try {
    await c.connect(3000);
    await c.register(tv.clientKey, 4000);
    return await c.request('ssap://com.webos.service.connectionmanager/getStatus', {}, 3000);
  } finally {
    c.close();
  }
}

/** Every TV's word, by its id. A TV that is off, fails or does not answer within the limit is "not said" (rule 6). */
export async function tvConnections(tvs: TvRecord[], ask: (tv: TvRecord) => Promise<unknown> = askTv, limitMs = 10_000): Promise<Map<string, TvConnection>> {
  const words = await Promise.all(
    tvs.map(async (tv): Promise<TvConnection> => {
      if (!tv.clientKey) return 'not said';
      let timer: NodeJS.Timeout | undefined;
      const asked = Promise.resolve().then(() => ask(tv));
      asked.catch(() => {});
      try {
        return connectionWord(await Promise.race([asked, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('timed out')), limitMs)))]));
      } catch {
        return 'not said';
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return new Map(tvs.map((tv, i) => [tv.id, words[i]]));
}
