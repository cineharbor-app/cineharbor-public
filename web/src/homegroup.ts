import type { ActivityItem } from './api.ts';

/**
 * What a show's "Cancel all" cancels on Home: the shows engine's queue items (one per torrent) and CineHarbor's own
 * whole-show packs (by their torrent). 6 Dec 2026: a show whose downloads were all packs had a "Cancel all" that did
 * nothing. Nothing in either list: the button is not offered.
 */
export function groupCancel(items: Pick<ActivityItem, 'queueId' | 'hash' | 'source'>[]): { queue: typeof items; packs: string[] } {
  const queue = [...new Map(items.filter((i) => i.queueId >= 0).map((i) => [i.hash?.toLowerCase() ?? `q${i.queueId}`, i])).values()];
  const packs = [...new Set(items.filter((i) => i.queueId < 0 && i.source === 'pack' && i.hash).map((i) => i.hash!.toLowerCase()))];
  return { queue, packs };
}
