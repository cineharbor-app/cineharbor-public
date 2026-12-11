/**
 * Plays CineHarbor follows itself, by Google Cast (tv/cast) and straight on an Apple TV by AirPlay (tv/airplay), in the
 * mini player's list (GET /api/tvs/now) and under its controls (POST /api/tvs/control): read from Core's own state of
 * each play, so any page, after a reload or on another device, shows the play and can stop it (the owner had no way
 * to stop a film playing by Google Cast but the page that started it). Never asked of the device by a page.
 *
 * The device by its own name and the way it plays ("Den TV · Google Cast"), never the player name Plex shows for
 * Core's own reports ("CineHarbor (Google Cast)"). Only the controls that work: Pause, Play, a jump, Stop.
 */
import type { DirectAction, DirectNow } from './cast/manager.ts';

export interface DirectSource {
  via: 'cast' | 'airplay';
  list: () => DirectNow[];
  /** The device's name as Devices at home or the Apple TV card says it; null: not known. */
  name: (device: string) => string | null;
  /**
   * The paired Apple TV whose remote the mini player offers for this play (item 13: a film straight on an Apple TV by
   * AirPlay is on that very box, known for certain); null: none.
   */
  remote?: (device: string) => { id: string; name: string | null } | null;
  /** `ratingKey`: the title the page shows; another title playing there now is refused (`other_title`). */
  command: (device: string, action: DirectAction, value?: unknown, ratingKey?: string) => Promise<{ ok: boolean; error?: string; note?: string; volume?: { level: number; muted: boolean } }>;
  /** Google Cast: whether the device is paired with the Google TV remote of Settings (then the mini player offers it). */
  googleTvRemote?: (device: string) => boolean;
}
/** What the mini player needs of the title (from Plex, as for a TV's play): null when Plex does not know it. */
export interface DirectMeta {
  kind: 'movie' | 'episode';
  title: string;
  episode: string | null;
  thumb: string | null;
  duration: number;
  href: string | null;
}

const PREFIX = { cast: 'cast:', airplay: 'air:' } as const;
const WAY = { cast: 'Google Cast', airplay: 'AirPlay' } as const;
const FALLBACK = { cast: 'TV', airplay: 'Apple TV' } as const;
const label = (src: Pick<DirectSource, 'via' | 'name'>, device: string) => `${src.name(device) ?? FALLBACK[src.via]} · ${WAY[src.via]}`;

/** The mini player's items for these plays, in the shape of a TV's (tv/remote.ts `NowPlaying`). */
export async function directPlays(sources: DirectSource[], meta: (ratingKey: string) => Promise<DirectMeta | null>) {
  const out = [];
  for (const src of sources) {
    for (const p of src.list()) {
      const m = await meta(p.ratingKey).catch(() => null);
      // Not known to Plex (a title removed meanwhile, Plex not answering): not shown with no title.
      if (!m) continue;
      const remote = src.remote?.(p.device) ?? null;
      // A film straight on an Apple TV paired for its remote, with no LG TV on its path (airplay-off, the owner on 6 Dec
      // 2026): "Turn off the TV" is the box's own sleep. The page stops the play, then asks the box's order route
      // (routes/appletv.ts: an Apple TV's orders start there alone); HDMI-CEC may then turn the TV off with it.
      const sleep = src.via === 'airplay' && !!remote && !p.canPower;
      out.push({
        ...(remote ? { appleTv: remote.id, ...(remote.name ? { appleTvName: remote.name } : {}) } : {}),
        player: `${PREFIX[src.via]}${p.device}`,
        tv: `${PREFIX[src.via]}${p.device}`,
        via: src.via,
        name: label(src, p.device),
        ratingKey: p.ratingKey,
        kind: m.kind,
        title: m.title,
        episode: m.episode,
        thumb: m.thumb ? `/api/plex/thumb?path=${encodeURIComponent(m.thumb)}` : null,
        state: p.state,
        time: Math.round((p.positionSec ?? 0) * 1000),
        duration: p.durationSec ? Math.round(p.durationSec * 1000) : m.duration,
        at: p.at,
        subtitles: p.subtitles ?? [],
        audio: p.audio ?? [],
        ...(p.volume ? { volume: p.volume } : {}),
        canVolume: p.canVolume ?? false,
        volumeFixed: p.volumeFixed === true,
        canPower: (p.canPower ?? false) || sleep,
        ...(sleep ? { powerSleep: true } : {}),
        hasNext: false,
        hasPrev: false,
        autoNext: false,
        resumingTo: null,
        converting: null as { video: boolean; slow: boolean; burn?: true; sound?: true; light?: true } | null,
        href: m.href,
        // The device's own remote (a Google TV Streamer paired in Settings): the mini player's Remote button opens it.
        ...(src.googleTvRemote?.(p.device) ? { googleTv: p.device } : {}),
      });
    }
  }
  return out;
}

/** Each followed play's device in the same words, by the title it plays: Recently watched's "Playing now on …". */
export function directNames(sources: DirectSource[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const src of sources) for (const p of src.list()) out.set(p.ratingKey, label(src, p.device));
  return out;
}

/** A control of the mini player for one of these plays; null when the player is not one of them (a TV's own way). */
export async function directControl(sources: DirectSource[], player: string, action: string, value?: unknown, ratingKey?: string): Promise<{ ok: boolean; error?: string; note?: string; volume?: { level: number; muted: boolean } } | null> {
  const src = sources.find((s) => player.startsWith(PREFIX[s.via]));
  if (!src) return null;
  const device = player.slice(PREFIX[src.via].length);
  if (!/^[0-9a-f]{12}$/.test(device)) return { ok: false, error: 'not_playing' };
  if (!['play', 'pause', 'seek', 'skip', 'stop', 'subtitle', 'audio', 'volume', 'mute', 'power'].includes(action)) return { ok: false, error: 'not_here' };
  return src.command(device, action as DirectAction, value, typeof ratingKey === 'string' && /^\d{1,12}$/.test(ratingKey) ? ratingKey : undefined);
}

/**
 * The Plex player ids of Core's own reports of these plays (`sessionOf` in cast/manager.ts and airplay/manager.ts):
 * the device is in the id, so a play Plex lists afterwards (its history) is told by it, never by Plex's name for it.
 */
const SESSION = { cast: 'cineharbor-cast-', airplay: 'cineharbor-airplay-' } as const;

/**
 * The device of a play Core sent itself, by the Plex player id of its reports, in the words of "Playing now on …"
 * ("Den TV · Google Cast"); null for any other player. The names as Devices at home and the Apple TV card know them
 * now, whether a play runs or not.
 */
export async function directPlayerName(clientId: string): Promise<string | null> {
  const via = (Object.keys(SESSION) as (keyof typeof SESSION)[]).find((v) => clientId.startsWith(SESSION[v]));
  if (!via) return null;
  const device = clientId.slice(SESSION[via].length);
  const name =
    via === 'cast'
      ? ((await import('./devices.ts')).deviceList.instance?.castTvs().find((x) => x.key === device)?.name ?? null)
      : ((await import('./appletv/pairing.ts')).appleTvPairing.instance?.list().boxes.find((b) => b.id === device)?.name ?? null);
  return label({ via, name: () => name }, device);
}

/** The two machines as they run in this Core (none before they start). */
export async function liveSources(): Promise<DirectSource[]> {
  const { castVideo } = await import('./cast/manager.ts');
  const { airplayVideo } = await import('./airplay/manager.ts');
  const { deviceList } = await import('./devices.ts');
  const { appleTvPairing } = await import('./appletv/pairing.ts');
  const { googleTvRemote } = await import('./googletv/remote.ts');
  const out: DirectSource[] = [];
  const cast = castVideo.instance;
  if (cast)
    out.push({
      via: 'cast',
      list: () => cast.nowList(),
      name: (d) => deviceList.instance?.castTvs().find((x) => x.key === d)?.name ?? null,
      command: (d, a, v, k) => cast.command(d, a, v, k),
      googleTvRemote: (d) => !!googleTvRemote.instance?.paired(d),
    });
  const air = airplayVideo.instance;
  if (air)
    out.push({
      via: 'airplay',
      list: () => air.nowList(),
      name: (d) => appleTvPairing.instance?.list().boxes.find((b) => b.id === d)?.name ?? null,
      // The box's remote (its Companion pairing), when it is paired for it: the same box the film was sent to.
      remote: (d) => {
        const b = appleTvPairing.instance?.list().boxes.find((x) => x.id === d && x.paired);
        return b ? { id: b.id, name: b.name } : null;
      },
      command: (d, a, v, k) => air.command(d, a, v, k),
    });
  return out;
}
