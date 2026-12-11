import type { TFunction } from 'i18next';
import { siteById, sites } from './sites/index.ts';
import type { SiteWeb } from './sites/site.ts';

/**
 * What a page says when Core refused a private take for room on its disk (409 `no_room_private:<disk>`, with `code` and,
 * for too little room, `room` and `need` in GB). Always with why (7 Dec 2026: "too little room" with terabytes free, and
 * nothing said why): too little room is said as such; a disk whose room could not be checked is not called full, and the
 * owner is told to try again. The disk's name is isolated, so Hebrew punctuation stays in place. Null: another answer.
 */
export function noRoomText(t: TFunction, body: { error?: unknown; code?: unknown; room?: unknown; need?: unknown; site?: unknown } | null | undefined): string | null {
  const error = typeof body?.error === 'string' ? body.error : '';
  // Only a private site's take is refused for room; its words are the site's (none installed: no such refusal).
  const site = refusedBy(body?.site);
  if (!error.startsWith('no_room_private:') || !site) return null;
  const disk = `⁨${error.slice('no_room_private:'.length)}⁩`;
  const code = typeof body?.code === 'string' ? body.code : 'unknown';
  const whyKey = { too_little: 'tooLittle', not_connected: 'notConnected', space_unread: 'spaceUnread', list_unread: 'listUnread' }[code] ?? 'unknown';
  const why = t(`${site.keys.roomWhy}.${whyKey}`, { room: Number(body?.room) || 0, need: Number(body?.need) || 0 });
  return t(code === 'too_little' ? site.keys.noRoom : site.keys.roomUnknown, { disk, why });
}

/**
 * The site whose take was refused: the one Core names (`site`, its id), else the one site installed. Core names none yet:
 * a build with a second site must first add it to the refusal, or this says nothing (null: the caller's own failure text)
 * rather than another site's words.
 */
function refusedBy(id: unknown): SiteWeb | null {
  if (typeof id === 'string') return siteById(id);
  return sites.length === 1 ? sites[0] : null;
}
