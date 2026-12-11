import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { http, HttpError } from '../engines/http.ts';
import { oneFolderWriter } from './folderwriter.ts';

/** Plex Media Server on this Mac (Plex runs natively, not in Docker). */
export const PLEX_LOCAL = process.env.CINEHARBOR_PLEX_URL ?? 'http://127.0.0.1:32400';
/** How the engine containers reach the Mac (OrbStack / Docker Desktop). */
export const PLEX_FROM_CONTAINERS = 'host.docker.internal';

const PRODUCT = 'CineHarbor';

/**
 * The report's probe of a subtitle asks Plex as a client of its own, whose id begins with this (one id per install,
 * kept by the report; a new session each time). Such a client is never a player: Plex's players and its sessions
 * are read without it (`players`, `raw`), so a probe can never be linked to a TV.
 */
export const PROBE_PREFIX = 'cineharbor-subcheck-';
/**
 * The offline copies (offline/offline.ts, and its measure offline/probe.ts) ask Plex for its conversion as a client
 * of this id. Plex lists such a conversion as a playing session: read as one, it would turn viewing mode on, which
 * holds the very preparation that started it (a copy would be begun again and again, never finished). It is no
 * player either, and is left out the same way.
 */
export const OFFLINE_CLIENT_PREFIX = 'cineharbor-offline-';
const isProbe = (id: unknown) => typeof id === 'string' && (id.startsWith(PROBE_PREFIX) || id.startsWith(OFFLINE_CLIENT_PREFIX));

/** What the report's probes of a subtitle get from Plex (see `PlexClient.sidecarText`). */
export type SubtitleAnswer = { text: string; type: string } | { tooBig: true } | { refused: true } | { late: true };
const SUBTITLE_MAX = 5 * 1024 * 1024;
/**
 * The LG TV's Plex app as the reports show it (Plex's own lists and log, 18 November 2026): its product, platform and
 * version, and the profile additions it sends with its questions, only those the log shows whole (no identifier).
 * Its device name is not in the reports and is not invented: the probe names itself.
 */
export const LG_LIKE: Record<string, string> = {
  'X-Plex-Product': 'Plex for LG',
  'X-Plex-Platform': 'webOS',
  'X-Plex-Version': '5.94.4',
  'X-Plex-Device-Name': 'CineHarbor subtitle check',
  'X-Plex-Client-Profile-Extra': [
    'add-transcode-target(type=videoProfile&context=all&protocol=hls&container=mpegts&videoCodec=h264,hevc,mpeg2video,mpeg4&audioCodec=aac,ac3,eac3,mp2,mp3)',
    'add-limitation(scope=videoAudioCodec&scopeName=mp2&type=upperBound&name=audio.bitrate&value=350)',
    'add-limitation(scope=videoAudioCodec&scopeName=mp3&type=upperBound&name=audio.bitrate&value=350)',
    'add-limitation(scope=videoCodec&scopeName=h264&type=upperBound&name=video.level&value=51)',
    'add-limitation(scope=videoCodec&scopeName=hevc&type=notMatch&name=video.DOVIProfile&value=5)',
    'add-transcode-target-settings(type=videoProfile&context=all&protocol=hls&ForceZeroByteEmptySegment=true)',
  ].join('+'),
};

/**
 * The question a TV's Plex app asks when it plays a file as it is and draws the subtitles itself (copied from the LG
 * app's own request in Plex's log, 18 November 2026): the chosen subtitle of the item converted for the player
 * ("sidecar"), from the start. Used only by the report, to see what that conversion makes of the marks.
 */
export function sidecarQuestion(ratingKey: string, session: string): string {
  const q = new URLSearchParams({
    directPlay: '1',
    directStream: '1',
    directStreamAudio: '1',
    protocol: 'http',
    fastSeek: '1',
    path: `/library/metadata/${ratingKey}`,
    session,
    mediaIndex: '0',
    partIndex: '0',
    mediaBufferSize: '50000',
    hasMDE: '1',
    subtitleSize: '100',
    videoQuality: '100',
    videoResolution: '3840x2160',
    audioBoost: '100',
    autoAdjustSubtitle: '1',
    subtitles: 'sidecar',
    location: 'lan',
    copyts: '1',
    offset: '0',
  });
  return `/subtitles/:/transcode/universal/start?${q}`;
}

const headers = (clientId: string, token?: string) => ({
  Accept: 'application/json',
  'X-Plex-Product': PRODUCT,
  'X-Plex-Client-Identifier': clientId,
  ...(token ? { 'X-Plex-Token': token } : {}),
});

export const newClientId = () => crypto.randomUUID();

/**
 * Plex sign-in with a PIN, like smart-TV apps: we create a PIN, the user approves it on
 * app.plex.tv in their browser, and we poll until Plex hands us a token.
 */
export async function createPin(clientId: string): Promise<{ id: number; code: string; url: string }> {
  const pin = await http<{ id: number; code: string }>('https://plex.tv/api/v2/pins?strong=true', { method: 'POST', headers: headers(clientId) });
  const q = new URLSearchParams({ clientID: clientId, code: pin.code, 'context[device][product]': PRODUCT });
  return { id: pin.id, code: pin.code, url: `https://app.plex.tv/auth#?${q}` };
}

export async function checkPin(clientId: string, id: number): Promise<string | null> {
  const pin = await http<{ authToken: string | null }>(`https://plex.tv/api/v2/pins/${id}`, { headers: headers(clientId) });
  return pin.authToken || null;
}

export interface PlexSection {
  key: string;
  title: string;
  type: 'movie' | 'show' | string;
  locations: string[];
  agent?: string;
  scanner?: string;
  language?: string;
}

/** A film or an episode as a library's list gives it: its versions and their files (paths on the Mac: Plex runs there). */
export type LibraryFile = {
  ratingKey?: string;
  grandparentRatingKey?: string;
  title?: string;
  year?: number;
  /** Episodes: the show, the season and the episode. */
  grandparentTitle?: string;
  parentIndex?: number;
  index?: number;
  Media?: { Part?: { file?: string }[] }[];
};

export interface PlexItem {
  ratingKey?: string;
  /** Legacy agents: one id like com.plexapp.agents.thetvdb://426606?lang=en */
  guid?: string;
  title: string;
  year?: number;
  viewCount?: number;
  lastViewedAt?: number; // unix seconds
  addedAt?: number;
  leafCount?: number; // shows: episodes
  index?: number; // seasons: season number
  viewedLeafCount?: number;
  Guid?: { id: string }[]; // imdb://tt…, tmdb://…, tvdb://…
}

/**
 * External ids of a Plex item as imdb://…, tmdb://…, tvdb://… — from the new agents' Guid list and
 * from the legacy agents' single guid (com.plexapp.agents.thetvdb://426606?lang=en, …imdb://tt…, …themoviedb://…).
 */
export function itemGuids(it: PlexItem): string[] {
  const out = (it.Guid ?? []).map((g) => g.id);
  const legacy = it.guid?.match(/^com\.plexapp\.agents\.([a-z]+):\/\/([^?/]+)/i);
  if (legacy) {
    const [, agent, id] = legacy;
    const scheme = /tvdb/i.test(agent) ? 'tvdb' : /imdb/i.test(agent) || /^tt\d+$/.test(id) ? 'imdb' : /moviedb|tmdb/i.test(agent) ? 'tmdb' : null;
    if (scheme) out.push(`${scheme}://${id}`);
  }
  return out;
}

export const plexId = (item: PlexItem, scheme: 'tmdb' | 'tvdb' | 'imdb') => item.Guid?.find((g) => g.id.startsWith(`${scheme}://`))?.id.slice(scheme.length + 3) ?? null;

export class PlexClient {
  constructor(
    private token: string,
    private clientId: string,
    private baseUrl = PLEX_LOCAL,
  ) {}

  private get<T>(p: string) {
    return http<T>(`${this.baseUrl}${p}`, { headers: headers(this.clientId, this.token), timeoutMs: 10_000 });
  }

  async identity(): Promise<{ name: string; version: string }> {
    const r = await this.get<{ MediaContainer: { friendlyName: string; version: string } }>('/');
    return { name: r.MediaContainer.friendlyName, version: r.MediaContainer.version };
  }

  /**
   * plex.tv's devices of this account (servers and players, with what each provides and its connections): for the
   * report's line on whether Plex for Apple TV is a player there. Read only.
   */
  async resources(): Promise<unknown[]> {
    return http<unknown[]>('https://plex.tv/api/v2/resources?includeHttps=1&includeRelay=1&includeIPv6=1', { headers: headers(this.clientId, this.token), timeoutMs: 10_000 });
  }

  /** The server's id (used in links that open an item in the Plex apps). */
  async machineId(): Promise<string> {
    const r = await this.get<{ MediaContainer: { machineIdentifier: string } }>('/');
    return r.MediaContainer.machineIdentifier;
  }

  /** What Plex is busy with (library scans with their progress). */
  async scanning(): Promise<{ title: string; subtitle?: string; progress: number }[]> {
    const r = await this.get<{ MediaContainer: { Activity?: { type: string; title: string; subtitle?: string; progress?: number }[] } }>('/activities').catch(() => null);
    return (r?.MediaContainer.Activity ?? []).filter((a) => /library|scan|refresh|media\.generate|update/i.test(`${a.type} ${a.title}`)).map((a) => ({ title: a.title, subtitle: a.subtitle, progress: Math.round(a.progress ?? 0) }));
  }

  /** Server settings (id → value). */
  async prefs(): Promise<Record<string, string>> {
    const r = await this.get<{ MediaContainer: { Setting?: { id: string; value: unknown }[] } }>('/:/prefs');
    return Object.fromEntries((r.MediaContainer.Setting ?? []).map((x) => [x.id, String(x.value)]));
  }

  async setPrefs(values: Record<string, string>): Promise<void> {
    if (!Object.keys(values).length) return;
    await http(`${this.baseUrl}/:/prefs?${new URLSearchParams(values)}`, { method: 'PUT', headers: headers(this.clientId, this.token), timeoutMs: 15_000 });
  }

  /** Background work Plex is doing (uuid, type, whether it can be cancelled). */
  async activities(): Promise<{ uuid: string; type: string; title: string; cancellable: boolean }[]> {
    const r = await this.get<{ MediaContainer: { Activity?: { uuid: string; type: string; title: string; cancellable?: boolean }[] } }>('/activities');
    return (r.MediaContainer.Activity ?? []).map((a) => ({ uuid: a.uuid, type: a.type, title: a.title, cancellable: !!a.cancellable }));
  }

  async cancelActivity(uuid: string): Promise<void> {
    await http(`${this.baseUrl}/activities/${encodeURIComponent(uuid)}`, { method: 'DELETE', headers: headers(this.clientId, this.token), timeoutMs: 10_000 });
  }

  /** Stops one nightly task by its name (running now, or waiting for its turn tonight). */
  async stopButlerTask(name: string): Promise<void> {
    await http(`${this.baseUrl}/butler/${encodeURIComponent(name)}`, { method: 'DELETE', headers: headers(this.clientId, this.token), timeoutMs: 10_000 });
  }

  /** Plex's nightly tasks as Plex lists them (for the system log: the names are Plex's own). */
  async butlerTasks(): Promise<{ name: string; enabled: boolean; interval?: number; title?: string }[]> {
    const r = await this.get<{ ButlerTasks?: { ButlerTask?: { name: string; enabled?: boolean; interval?: number; title?: string }[] } }>('/butler');
    return (r.ButlerTasks?.ButlerTask ?? []).map((t) => ({ name: t.name, enabled: !!t.enabled, interval: t.interval, title: t.title }));
  }

  /** Plex's own search (title words), movies and shows with their keys and ids. */
  async search(query: string): Promise<(PlexItem & { type: string; year?: number })[]> {
    const r = await this.get<{ MediaContainer: { Hub?: { type: string; Metadata?: (PlexItem & { type: string; year?: number })[] }[] } }>(
      `/hubs/search?query=${encodeURIComponent(query)}&limit=20&includeGuids=1`,
    );
    return (r.MediaContainer.Hub ?? []).flatMap((h) => h.Metadata ?? []);
  }

  /** All episodes of a show (season = parentIndex, episode = index). */
  /** A show's episodes, with where each was stopped (`viewOffset`) when Plex keeps that. */
  async episodes(showKey: string): Promise<{ ratingKey: string; parentIndex: number; index: number; viewOffset?: number; duration?: number }[]> {
    const r = await this.get<{ MediaContainer: { Metadata?: { ratingKey: string; parentIndex: number; index: number; viewOffset?: number; duration?: number }[] } }>(`/library/metadata/${showKey}/allLeaves`);
    return r.MediaContainer.Metadata ?? [];
  }

  /** A show's episodes with their titles and the sizes of their files (Plex's own numbering of the show). */
  async episodeFiles(showKey: string): Promise<{ season: number; index: number; title: string; sizes: number[] }[]> {
    const r = await this.get<{ MediaContainer: { Metadata?: { parentIndex?: number; index?: number; title?: string; Media?: { Part?: { size?: number }[] }[] }[] } }>(`/library/metadata/${showKey}/allLeaves`);
    return (r.MediaContainer.Metadata ?? [])
      .filter((e) => e.parentIndex != null && e.index != null)
      .map((e) => ({ season: e.parentIndex!, index: e.index!, title: e.title ?? '', sizes: (e.Media ?? []).flatMap((m) => m.Part ?? []).map((x) => x.size).filter((x): x is number => typeof x === 'number') }));
  }

  /**
   * A show's episodes as the episode-ordering change reads them (engines/showorder.ts): number, title, the sizes of its
   * files, and what the owner watched (`viewCount`, `viewOffset` in ms, `lastViewedAt` in unix seconds).
   */
  async showLeaves(showKey: string): Promise<{ ratingKey: string; season: number; index: number; title: string; files: string[]; sizes: number[]; viewCount: number; viewOffset: number; lastViewedAt: number }[]> {
    type M = { ratingKey?: string; parentIndex?: number; index?: number; title?: string; viewCount?: number; viewOffset?: number; lastViewedAt?: number; Media?: { Part?: { size?: number; file?: string }[] }[] };
    const r = await this.get<{ MediaContainer: { Metadata?: M[] } }>(`/library/metadata/${encodeURIComponent(showKey)}/allLeaves`);
    return (r.MediaContainer.Metadata ?? [])
      .filter((e) => e.ratingKey && e.parentIndex != null && e.index != null)
      .map((e) => ({ ratingKey: String(e.ratingKey), season: e.parentIndex!, index: e.index!, title: e.title ?? '', files: (e.Media ?? []).flatMap((m) => m.Part ?? []).map((x) => x.file).filter((x): x is string => typeof x === 'string' && x.length > 0), sizes: (e.Media ?? []).flatMap((m) => m.Part ?? []).map((x) => x.size).filter((x): x is number => typeof x === 'number'), viewCount: e.viewCount ?? 0, viewOffset: e.viewOffset ?? 0, lastViewedAt: e.lastViewedAt ?? 0 }));
  }

  /** A show's episode ordering, its allowed values and Plex's raw setting (see `parseShowOrdering`). */
  async showOrdering(showKey: string): Promise<ShowOrdering> {
    const r = await this.get<{ MediaContainer?: unknown }>(`/library/metadata/${encodeURIComponent(showKey)}?includePreferences=1`);
    return parseShowOrdering(r?.MediaContainer);
  }

  /** Sets a show's episode ordering: PUT /library/metadata/{key}/prefs?showOrdering=… (plexapi `editAdvanced`). '' is the library's default. */
  async setShowOrdering(showKey: string, value: string): Promise<void> {
    await http(`${this.baseUrl}/library/metadata/${encodeURIComponent(showKey)}/prefs?${new URLSearchParams({ showOrdering: value })}`, { method: 'PUT', headers: headers(this.clientId, this.token), timeoutMs: 15_000 });
  }

  /** Refreshes one item's metadata: PUT /library/metadata/{key}/refresh (plexapi `PlexPartialObject.refresh`). */
  async refreshItem(key: string): Promise<void> {
    await http(`${this.baseUrl}/library/metadata/${encodeURIComponent(key)}/refresh`, { method: 'PUT', headers: headers(this.clientId, this.token), timeoutMs: 15_000 });
  }

  /** Marks one item watched (`/:/scrobble`) or not watched (`/:/unscrobble`), as plexapi's `markPlayed` / `markUnplayed`. */
  async setWatched(key: string, watched: boolean): Promise<void> {
    await this.get(`/:/${watched ? 'scrobble' : 'unscrobble'}?${new URLSearchParams({ key, identifier: 'com.plexapp.plugins.library' })}`);
  }

  /** Where an item was stopped, in ms (`/:/progress`, plexapi `updateProgress`). */
  async setProgress(key: string, ms: number): Promise<void> {
    await this.get(`/:/progress?${new URLSearchParams({ key, identifier: 'com.plexapp.plugins.library', time: String(Math.round(ms)), state: 'stopped' })}`);
  }

  async sections(): Promise<PlexSection[]> {
    type Dir = { key: string; title: string; type: string; agent?: string; scanner?: string; language?: string; Location?: { path: string }[] };
    const r = await this.get<{ MediaContainer: { Directory?: Dir[] } }>('/library/sections');
    return (r.MediaContainer.Directory ?? []).map((d) => ({
      key: d.key,
      title: d.title,
      type: d.type,
      agent: d.agent,
      scanner: d.scanner,
      language: d.language,
      locations: (d.Location ?? []).map((l) => l.path),
    }));
  }

  /** How many items a library holds, by Plex's own total (no item is read): the move's count before and after. */
  async sectionCount(key: string): Promise<number> {
    const r = await this.get<{ MediaContainer: { totalSize?: number; size?: number } }>(`/library/sections/${encodeURIComponent(key)}/all?X-Plex-Container-Start=0&X-Plex-Container-Size=0`);
    return Number(r.MediaContainer.totalSize ?? r.MediaContainer.size ?? 0);
  }

  /** Creates a library with Plex's current agents (same as the "Add Library" dialog). */
  async createSection(kind: 'movie' | 'show', name: string, folder: string, language = 'en-US'): Promise<void> {
    const q = new URLSearchParams({
      name,
      type: kind,
      agent: kind === 'movie' ? 'tv.plex.agents.movie' : 'tv.plex.agents.series',
      scanner: kind === 'movie' ? 'Plex Movie' : 'Plex TV Series',
      language,
      location: folder,
    });
    await http(`${this.baseUrl}/library/sections?${q}`, { method: 'POST', headers: headers(this.clientId, this.token), timeoutMs: 30_000 });
  }

  /**
   * Adds a folder to an existing library. Plex replaces the whole folder list on update, so every existing folder is
   * sent again, and the result is verified (and restored if anything went missing). One writer of the folder lists at a
   * time (`folderwriter.ts`), and the library is read again inside that turn: `section` may have been read before
   * another writer changed it, and sending its old list would undo that change (rule 3).
   */
  async addFolder(section: PlexSection, folder: string): Promise<void> {
    await oneFolderWriter(async () => {
      const now = (await this.sections()).find((x) => x.key === section.key);
      if (!now) throw new Error('Plex no longer lists this library');
      if (now.locations.includes(folder)) return;
      const update = (locations: string[]) => this.setFolders(now, locations);
      await update([...now.locations, folder]);
      const after = (await this.sections()).find((x) => x.key === now.key);
      const lost = now.locations.filter((l) => !after?.locations.includes(l));
      if (lost.length) {
        await update(now.locations).catch(() => {});
        throw new Error(`Plex dropped existing folders (${lost.join(', ')}); restored`);
      }
      if (!after?.locations.includes(folder)) throw new Error(`Plex accepted the request but did not add ${folder}`);
    });
  }

  /**
   * Sets a library's whole folder list (Plex replaces it on every update): the same request python-plexapi's
   * LibrarySection.addLocations() and removeLocations() make, the agent and every folder. The caller checks the result.
   */
  async setFolders(section: PlexSection, locations: string[]): Promise<void> {
    const q = new URLSearchParams();
    if (section.agent) q.set('agent', section.agent);
    for (const l of locations) q.append('location', l);
    await http(`${this.baseUrl}/library/sections/${section.key}?${q}`, { method: 'PUT', headers: headers(this.clientId, this.token), timeoutMs: 30_000 });
  }

  async deleteSection(key: string): Promise<void> {
    await http(`${this.baseUrl}/library/sections/${key}`, { method: 'DELETE', headers: headers(this.clientId, this.token), timeoutMs: 30_000 });
  }

  /** Every movie (type 1) or show (type 2) in a library, with watch info and external ids. */
  async items(sectionKey: string, type: 1 | 2, timeoutMs = 300_000): Promise<PlexItem[]> {
    const r = await http<{ MediaContainer: { Metadata?: PlexItem[] } }>(
      `${this.baseUrl}/library/sections/${sectionKey}/all?type=${type}&includeGuids=1`,
      { headers: headers(this.clientId, this.token), timeoutMs },
    );
    return r.MediaContainer.Metadata ?? [];
  }

  /**
   * Every film (type 1) or episode (type 4) of a library with its versions and files, for the report's look at what is
   * not on the disk. Read only; `timeoutMs` because a big library takes long to list.
   */
  async libraryFiles(sectionKey: string, type: 1 | 4, timeoutMs: number): Promise<LibraryFile[]> {
    const r = await http<{ MediaContainer: { Metadata?: LibraryFile[] } }>(
      `${this.baseUrl}/library/sections/${sectionKey}/all?type=${type}`,
      { headers: headers(this.clientId, this.token), timeoutMs },
    );
    return r.MediaContainer.Metadata ?? [];
  }

  /** Raw GET for diagnostics (sessions, preferences, devices). */
  /**
   * Picks the subtitles Plex will show for an item, unless the viewer already chose: subtitles built into
   * the file first (external .srt files are more often out of sync) — Hebrew, else English — then
   * external Hebrew, else English. `memory` remembers what we set per file, so a choice the viewer made
   * later (another track, or subtitles off) is left alone. Plex keeps the choice on every device.
   * Returns the choice made, or null when nothing was changed.
   */
  async preferSubtitles(ratingKey: string, memory?: SubtitleMemory, item?: PlexMediaItem | null): Promise<{ lang: 'he' | 'en'; embedded: boolean } | null> {
    // `item`: the item already read for the sound's choice too (one read for both); not given, it is read here.
    const it = item === undefined ? await this.readItem(ratingKey) : item;
    const part = it?.Media?.[0]?.Part?.[0];
    if (!part) return null;
    const subs = (part.Stream ?? []).filter((x) => x.streamType === 3);
    const ours = memory?.get(part.id) ?? null;
    const selected = subs.find((x) => x.selected);
    // The viewer picked a track (not ours), or turned off the one we picked: theirs to keep.
    if (selected && selected.id !== ours) return null;
    if (!selected && ours != null) return null;
    if (selected) return null; // ours is still on
    const pick = choosePreferredSubtitle(subs);
    if (!pick) return null;
    await http(`${this.baseUrl}/library/parts/${part.id}?subtitleStreamID=${pick.stream.id}&allParts=1`, { method: 'PUT', headers: headers(this.clientId, this.token), timeoutMs: 10_000 });
    memory?.set(part.id, pick.stream.id);
    return { lang: pick.lang, embedded: pick.embedded };
  }

  /** An item with its versions, files and tracks (`/library/metadata/<key>`), or null when Plex lists none. */
  async readItem(ratingKey: string): Promise<PlexMediaItem | null> {
    const r = await this.get<{ MediaContainer: { Metadata?: PlexMediaItem[] } }>(`/library/metadata/${ratingKey}`);
    return r.MediaContainer.Metadata?.[0] ?? null;
  }

  /**
   * English sound for every file of an item (every Part of every Media: a film can have two versions) that would
   * start in another language (`chooseEnglishSound`). Each file is judged once: `memory` keeps, per part, the track
   * chosen here or 0 when the file was looked at and left alone, and a part it holds is never judged again — any
   * track selected there later is the viewer's own choice. Not recorded: a file with one sound track (nothing to
   * judge), none listed yet (Plex has not read the file) or none marked selected (what Plex would play is not
   * known): each is counted on its own and looked at again at the next occasion.
   * An item with more than one version: the write names one part but is sent the way the subtitle pick sends it,
   * and whether it reaches the other versions cannot be checked here. So when any version starts in Hebrew or in a
   * language not known, the whole item is left alone (and recorded so); when a version's start is not known yet (no
   * track listed, no mark), nothing is changed or recorded. Either way the answer says the item was `held`: the pass
   * then notes the engine's file as not ready instead of taking it as judged.
   * The memory is written only after Plex took the change, and read again first: a file another judgment recorded
   * meanwhile (two at the same moment, both writing the same track) is counted once. A write that failed is tried at
   * the next occasion; a restart between the write and the record finds English selected next time and records
   * "left alone" (never written twice). The files are judged side by side (one write each, the subtitle write's
   * 10 s limit). Plex keeps the choice for every device, from the next start of the file.
   */
  async preferSound(ratingKey: string, memory: SubtitleMemory, item?: PlexMediaItem | null): Promise<SoundResult> {
    const it = item === undefined ? await this.readItem(ratingKey) : item;
    const media = it?.Media ?? [];
    const parts = media.flatMap((m) => m.Part ?? []);
    const out: SoundResult = { kind: it?.type === 'movie' ? 'film' : it?.type === 'episode' ? 'episode' : null, parts: parts.length, versions: media.length, changed: [], left: 0, already: 0, oneTrack: 0, noTracks: 0, noMark: 0, held: false, failed: null };
    const audioOf = (part: { Stream?: (SoundStream & { streamType: number })[] }) => (part.Stream ?? []).filter((x) => x.streamType === 2);
    const open = parts.filter((part) => {
      const audio = audioOf(part);
      // No sound track listed yet (Plex has not read the file): nothing known, nothing recorded.
      if (!audio.length) return void out.noTracks++;
      if (audio.length < 2) return void out.oneTrack++;
      if (memory.get(part.id) != null) return void out.already++;
      // Nothing marked: what Plex would play is not known.
      if (!audio.some((x) => x.selected)) return void out.noMark++;
      return true;
    });
    if (media.length > 1 && open.length) {
      // What each version starts in: its selected track, or its only one.
      const starts = media.flatMap((m) => (m.Part ?? []).map((part) => {
        const audio = audioOf(part);
        const sel = audio.length === 1 ? audio[0] : audio.find((x) => x.selected);
        return sel ? trackLanguage(sel) : null;
      }));
      // Held because of another version: said (`held`), so the pass does not take the item as judged.
      if (starts.includes(null)) return { ...out, held: true };
      if (starts.includes('he') || starts.includes('unknown')) {
        for (const part of open) memory.set(part.id, 0);
        out.left += open.length;
        return { ...out, held: true };
      }
    }
    await Promise.all(
      open.map(async (part) => {
        const pick = chooseEnglishSound(audioOf(part));
        if (!pick) {
          memory.set(part.id, 0);
          return void out.left++;
        }
        try {
          await this.setPartStreams(part.id, { audioStreamID: pick.stream.id });
        } catch (err) {
          out.failed ??= failureKind(err);
          return;
        }
        // Another judgment recorded it while the write was out: it is counted there.
        if (memory.get(part.id) != null) return void out.already++;
        memory.set(part.id, pick.stream.id);
        out.changed.push({ partId: part.id, from: languageName(pick.from) });
      }),
    );
    return out;
  }

  /**
   * Where to continue watching: Plex's own "stopped at" position (ms), or 0 when it was not started or
   * was watched to the end.
   */
  /** Where Plex says this item was stopped, and its length (either missing when Plex keeps none). */
  async position(ratingKey: string): Promise<{ viewOffset?: number; duration?: number }> {
    const r = await this.get<{ MediaContainer: { Metadata?: { viewOffset?: number; duration?: number }[] } }>(`/library/metadata/${ratingKey}`);
    return r.MediaContainer.Metadata?.[0] ?? {};
  }

  async resumeOffset(ratingKey: string): Promise<number> {
    const r = await this.get<{ MediaContainer: { Metadata?: { viewOffset?: number; duration?: number }[] } }>(`/library/metadata/${ratingKey}`);
    const m = r.MediaContainer.Metadata?.[0];
    const off = m?.viewOffset ?? 0;
    // Almost at the end (credits): start over rather than resume into the credits.
    if (!off || (m?.duration && off > m.duration * 0.95)) return 0;
    return off;
  }

  /**
   * What a player we control is playing now (through the server): the video timeline it reports.
   * Null when it has nothing (stopped), or cannot be asked.
   */
  async playerTimeline(playerId: string): Promise<{ state: string; time: number; duration: number; ratingKey: string } | null> {
    const h = { ...headers(this.clientId, this.token), 'X-Plex-Target-Client-Identifier': playerId, 'X-Plex-Device-Name': 'CineHarbor' };
    const poll = () => http<unknown>(`${this.baseUrl}/player/timeline/poll?wait=0&commandID=${++this.commandId}`, { headers: h, timeoutMs: 8000 });
    let r: unknown;
    try {
      r = await poll();
    } catch (err) {
      // A player answers timeline requests only from a controller that subscribed: subscribe, then ask again.
      if (!(err instanceof HttpError) || err.status !== 400) throw err;
      await http(`${this.baseUrl}/player/timeline/subscribe?protocol=http&port=32400&commandID=${++this.commandId}`, { headers: h, timeoutMs: 8000 }).catch(() => {});
      r = await poll();
    }
    return parsePlayerTimeline(r);
  }
  private commandId = Math.floor(Date.now() / 1000) % 100000;

  /** Chooses the subtitle / audio track Plex plays for a file (0 = subtitles off). */
  async setPartStreams(partId: number, s: { subtitleStreamID?: number; audioStreamID?: number }): Promise<void> {
    const q = new URLSearchParams(Object.entries(s).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));
    await http(`${this.baseUrl}/library/parts/${partId}?${q}&allParts=1`, { method: 'PUT', headers: headers(this.clientId, this.token), timeoutMs: 10_000 });
  }

  /** Sends a remote-control command to a player through the server (e.g. /player/playback/seekTo?offset=…). */
  async playerCommand(playerId: string, path: string): Promise<void> {
    const h = { ...headers(this.clientId, this.token), 'X-Plex-Target-Client-Identifier': playerId, 'X-Plex-Device-Name': 'CineHarbor' };
    const sep = path.includes('?') ? '&' : '?';
    await http(`${this.baseUrl}${path}${sep}commandID=${++this.commandId}`, { headers: h, timeoutMs: 8000 });
  }

  /** Tells Plex where playback is (it saves the position for "continue" and marks watched near the end). */
  async reportTimeline(ratingKey: string, state: 'playing' | 'paused' | 'stopped', timeMs: number, durationMs: number, sessionId: string, deviceName = 'CineHarbor (TV)'): Promise<void> {
    const q = new URLSearchParams({ ratingKey, key: `/library/metadata/${ratingKey}`, state, time: String(Math.floor(timeMs)), duration: String(Math.floor(durationMs)) });
    await http(`${this.baseUrl}/:/timeline?${q}`, { headers: { ...headers(sessionId, this.token), 'X-Plex-Device-Name': deviceName }, timeoutMs: 8000 });
  }

  /** Plex players the server can control right now (an app that is open on a TV, phone, …). */
  async players(): Promise<{ id: string; name: string; product: string; address?: string }[]> {
    type C = { name?: string; product?: string; machineIdentifier?: string; protocolCapabilities?: string; address?: string };
    const r = await this.get<{ MediaContainer: { Server?: C[] } }>('/clients');
    // A player connected through two of this Mac's addresses is listed twice: once is enough.
    const seen = new Set<string>();
    return (r.MediaContainer.Server ?? [])
      .filter((c) => c.machineIdentifier && !isProbe(c.machineIdentifier) && /playback/.test(c.protocolCapabilities ?? '') && !seen.has(c.machineIdentifier) && !!seen.add(c.machineIdentifier))
      .map((c) => ({ id: c.machineIdentifier!, name: c.name ?? c.product ?? 'Plex', product: c.product ?? '', address: c.address }));
  }

  /**
   * Starts playing a library item on a player, through the server (it relays the command to the app):
   * makes a play queue, then tells the player to play it from this server at `address`.
   */
  async playOn(playerId: string, ratingKey: string, server: { id: string; address: string; port: number }, timeoutMs = 15_000, offsetMs = 0): Promise<void> {
    const h = { ...headers(this.clientId, this.token), 'X-Plex-Target-Client-Identifier': playerId };
    const uri = `server://${server.id}/com.plexapp.plugins.library/library/metadata/${ratingKey}`;
    const pq = await http<{ MediaContainer: { playQueueID: number } }>(
      `${this.baseUrl}/playQueues?type=video&uri=${encodeURIComponent(uri)}&shuffle=0&repeat=0&continuous=0&own=1`,
      { method: 'POST', headers: headers(this.clientId, this.token), timeoutMs: 15_000 },
    );
    const q = new URLSearchParams({
      key: `/library/metadata/${ratingKey}`,
      offset: String(Math.max(0, Math.floor(offsetMs))),
      machineIdentifier: server.id,
      address: server.address,
      port: String(server.port),
      protocol: 'http',
      token: this.token,
      containerKey: `/playQueues/${pq.MediaContainer.playQueueID}?own=1&window=200`,
      commandID: String(Date.now() % 100000),
      type: 'video',
    });
    await http(`${this.baseUrl}/player/playback/playMedia?${q}`, { headers: h, timeoutMs });
  }

  /**
   * A subtitle stream's text as Plex serves it (`/library/streams/<id>`), asked the way Plex's own conversion fetches
   * it before burning it into the picture (`autoAdjustSubtitle=1`). For the report's count of marks only. Null: no
   * answer within `limitMs`, or an error (not known, rule 6); `tooBig`: over 5 MB, not read.
   */
  async streamText(key: string, limitMs = 10_000): Promise<SubtitleAnswer> {
    if (!/^\/library\/streams\/\d+$/.test(key)) return { refused: true };
    return this.textOf(`${key}?autoAdjustSubtitle=1`, headers(this.clientId, this.token), limitMs);
  }

  /**
   * The chosen subtitle of an item as Plex converts it for a player that draws it itself (`sidecarQuestion`), asked
   * as close to the LG TV's Plex app as the reports show it (`LG_LIKE`), as the install's one probe client
   * (`probeClient`, kept by the report: one row in Plex's devices, not one per report) with a new session each time,
   * so no player's session is touched. The conversion is stopped afterwards whatever happened, by its session. What Plex answers such a client, not proof of what a TV got.
   */
  async sidecarText(ratingKey: string, probeClient: string, limitMs = 15_000): Promise<SubtitleAnswer> {
    if (!/^\d+$/.test(ratingKey) || !/^cineharbor-subcheck-[\w-]{8,64}$/.test(probeClient)) return { refused: true };
    const session = `${PROBE_PREFIX}${crypto.randomUUID()}`;
    const h = { ...headers(probeClient, this.token), ...LG_LIKE };
    try {
      return await this.textOf(sidecarQuestion(ratingKey, session), h, limitMs);
    } finally {
      // Its conversion ended, so that no list of Plex's running conversions (the report's next section, the TV
      // lessons) counts it as a player's. Best effort, a few seconds at most.
      await http(`${this.baseUrl}/video/:/transcode/universal/stop?session=${encodeURIComponent(session)}`, { headers: h, timeoutMs: 3000 }).catch(() => {});
    }
  }

  /**
   * A text answer of Plex (a subtitle) within `limitMs`, read while it streams in and cut past 5 MB. `late`: no whole
   * answer in time; `refused`: an error status or a failed connection.
   */
  private async textOf(p: string, h: Record<string, string>, limitMs: number): Promise<SubtitleAnswer> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), limitMs);
    // Cut on purpose (too big): an abort that ends the read is then not a late answer.
    let big = false;
    try {
      const res = await fetch(`${this.baseUrl}${p}`, { headers: { ...h, Accept: '*/*' }, signal: ctl.signal });
      if (!res.ok) {
        ctl.abort();
        return { refused: true };
      }
      if (Number(res.headers.get('content-length') ?? 0) > SUBTITLE_MAX) {
        ctl.abort();
        return { tooBig: true };
      }
      const parts: Buffer[] = [];
      let size = 0;
      if (res.body)
        for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
          size += chunk.length;
          if (size > SUBTITLE_MAX) {
            big = true;
            ctl.abort();
            return { tooBig: true };
          }
          parts.push(Buffer.from(chunk));
        }
      const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      return { text: Buffer.concat(parts).toString('utf8'), type: /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : '' };
    } catch {
      return big ? { tooBig: true } : ctl.signal.aborted ? { late: true } : { refused: true };
    } finally {
      clearTimeout(timer);
    }
  }

  /** A read that may take long (a whole library's items): its own limit, never the 10 s of `get`. */
  readLong<T>(p: string, timeoutMs: number): Promise<T> {
    return http<T>(`${this.baseUrl}${p}`, { headers: headers(this.clientId, this.token), timeoutMs });
  }

  raw<T>(p: string): Promise<T> {
    if (!/^\/status\/sessions(\?|$)/.test(p)) return this.get<T>(p);
    // What plays now, without the report's subtitle probe and the offline copies' conversions (no players: never linked
    // to a TV, never somebody watching).
    return this.get<T>(p).then((r) => {
      const mc = (r as { MediaContainer?: { Metadata?: unknown; size?: unknown } } | null)?.MediaContainer;
      if (mc && Array.isArray(mc.Metadata)) {
        mc.Metadata = mc.Metadata.filter((m: { Player?: { machineIdentifier?: unknown } } | null) => !isProbe(m?.Player?.machineIdentifier));
        if (typeof mc.size === 'number') mc.size = (mc.Metadata as unknown[]).length;
      }
      return r;
    });
  }

  /** Children of an item (a show's seasons), with watch counts. */
  async children(key: string): Promise<PlexItem[]> {
    const r = await this.get<{ MediaContainer: { Metadata?: PlexItem[] } }>(`/library/metadata/${key}/children`);
    return r.MediaContainer.Metadata ?? [];
  }

  /**
   * Whether Plex can still give a subtitle file beside a video (`/library/streams/<id>`, its converter's own fetch):
   * false only for 404 (the file is gone, docs 8.20); throws when not known. The body is not read.
   */
  async streamServed(stream: number, limitMs = 10_000): Promise<boolean> {
    const res = await fetch(`${this.baseUrl}/library/streams/${stream}`, { headers: headers(this.clientId, this.token), signal: AbortSignal.timeout(limitMs) });
    await res.body?.cancel().catch(() => {});
    if (res.status === 404) return false;
    if (!res.ok) throw new HttpError(res.status, '', `/library/streams/${stream}`);
    return true;
  }

  /** Partial scan of one folder (much faster than scanning a whole drive-sized library). */
  async refreshSection(key: string, folder?: string): Promise<void> {
    await this.get(`/library/sections/${key}/refresh${folder ? `?path=${encodeURIComponent(folder)}` : ''}`);
  }
}

/**
 * Links that open a movie or episode in Plex: `app` opens the installed Plex app on a phone/tablet
 * (Android and iOS), `web` opens Plex Web. Library indexes are cached for 30 minutes.
 */
let plexIndex: { at: number; mid: string; movies: Map<string, string>; shows: Map<string, string> } | null = null;

export async function plexLink(
  client: PlexClient,
  q: PlexQuery,
): Promise<{ app: string; android: string; web: string; key: string; server: string } | null> {
  const found = await plexItemKey(client, q);
  return found ? linksForKey(found.mid, found.key, q.kind) : null;
}

type PlexQuery = { kind: 'movie' | 'episode'; imdb?: string; tmdb?: string; tvdb?: string; season?: number; episode?: number; title?: string; year?: number };
/**
 * How the look-up may differ for a background job (the sound's pass): `limitMs` for reading a library's items
 * (the link waits up to 300 s), `strict` so that a search Plex did not answer fails instead of reading as "not
 * found", and `episodes` to read a show's episodes once for many of its files.
 */
export type FindOptions = {
  limitMs?: number;
  strict?: boolean;
  episodes?: Map<string, { ratingKey: string; parentIndex: number; index: number }[]>;
  /** Given: the index is built at most once for these look-ups (a pass), not again at each one not found. */
  index?: { built: boolean };
};

/** The Plex item of a movie or an episode, found the way the "Watch in Plex" link finds it (null: not in Plex). */
export async function plexItemKey(client: PlexClient, q: PlexQuery, o: FindOptions = {}): Promise<{ key: string; mid: string } | null> {
  const found = await plexLinkOnce(client, q, o);
  // Just arrived in Plex? Rebuild the index once (not more than once a minute) and look again.
  if (!found && plexIndex && Date.now() - plexIndex.at > 60_000 && !o.index?.built) {
    plexIndex = null;
    return plexLinkOnce(client, q, o);
  }
  return found;
}

/**
 * The same look-up for a question that must never cost Plex a read of its whole library (the check before a play,
 * tv/playcheck.ts): with no index built yet (after a restart) the answer is null, "not known", and nothing is asked;
 * with one, it is used as it is and never built again for this.
 */
export async function plexItemKeyIfIndexed(client: PlexClient, q: PlexQuery): Promise<string | null> {
  if (!plexIndex) return null;
  return (await plexItemKey(client, q, { index: { built: true } }))?.key ?? null;
}

/** For the tests: the index is built again at the next look-up. */
export const forgetPlexIndex = () => void (plexIndex = null);

/** The ids index of Plex's films and shows: built (a read of every library) when missing or 30 minutes old. */
async function indexOf(client: PlexClient, o: FindOptions) {
  if (!plexIndex || (Date.now() - plexIndex.at > 30 * 60_000 && !o.index?.built)) {
    if (o.index) o.index.built = true;
    const movies = new Map<string, string>();
    const shows = new Map<string, string>();
    for (const s of await client.sections()) {
      if (s.type !== 'movie' && s.type !== 'show') continue;
      for (const it of await client.items(s.key, s.type === 'movie' ? 1 : 2, o.limitMs)) {
        if (!it.ratingKey) continue;
        const m = s.type === 'movie' ? movies : shows;
        for (const g of itemGuids(it)) m.set(g, it.ratingKey);
      }
    }
    plexIndex = { at: Date.now(), mid: await client.machineId(), movies, shows };
  }
  return plexIndex;
}

async function plexLinkOnce(client: PlexClient, q: PlexQuery, o: FindOptions): Promise<{ key: string; mid: string } | null> {
  const idx = await indexOf(client, o);
  const find = (m: Map<string, string>) => (q.imdb && m.get(`imdb://${q.imdb}`)) || (q.tmdb && m.get(`tmdb://${q.tmdb}`)) || (q.tvdb && m.get(`tvdb://${q.tvdb}`)) || null;
  // Not found by id (a different match in Plex, or ids missing): Plex's own search by title + year.
  const byTitle = async (type: 'movie' | 'show') => {
    if (!q.title) return null;
    const hits = (await (o.strict ? client.search(q.title) : client.search(q.title).catch(() => []))).filter((h) => h.type === type && h.ratingKey);
    // Compare without year, {tvdb-…} hints, brackets and punctuation (an unmatched item keeps the
    // folder name, e.g. "VisionQuest (2026) {tvdb-426606}").
    const norm = (t: string) => t.toLowerCase().replace(/\{[^}]*\}|\[[^\]]*\]|\((19|20)\d{2}\)/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
    const same = hits.filter((h) => norm(h.title) === norm(q.title!));
    return (same.find((h) => !q.year || !h.year || Math.abs(h.year - q.year) <= 1) ?? null)?.ratingKey ?? null;
  };
  let key: string | null = null;
  if (q.kind === 'movie') key = find(idx.movies) || (await byTitle('movie'));
  else {
    const show = find(idx.shows) || (await byTitle('show'));
    if (show) {
      const list = o.episodes?.get(show) ?? (await client.episodes(show));
      o.episodes?.set(show, list);
      key = list.find((e) => e.parentIndex === q.season && e.index === q.episode)?.ratingKey ?? null;
    }
  }
  if (!key) return null;
  return { key, mid: idx.mid };
}

/** Links that open one Plex item (by its key) in the Plex apps and Plex Web. */
export function linksForKey(mid: string, key: string, kind: 'movie' | 'episode') {
  const meta = encodeURIComponent(`/library/metadata/${key}`);
  // The apps need the item type too (1 = movie, 4 = episode), otherwise they stop at their home screen.
  const type = kind === 'movie' ? 1 : 4;
  const web = `https://app.plex.tv/desktop/#!/server/${mid}/details?key=${meta}`;
  const path = `preplay/?metadataKey=${meta}&metadataType=${type}&server=${mid}`;
  // Current Plex Android builds ignore "preplay" links (they stop at Home) but open a title from
  // plex://libraries/<server>/unmatched/[tv/]<key> — the format other Plex-integrated apps switched to
  // in 2026. Wrapped in an intent so Chrome opens the app, or Plex Web if it is not installed.
  const androidPath = `libraries/${mid}/unmatched/${kind === 'movie' ? '' : 'tv/'}${meta}`;
  return {
    app: `plex://${path}`,
    android: `intent://${androidPath}#Intent;scheme=plex;package=com.plexapp.android;S.browser_fallback_url=${encodeURIComponent(web)};end`,
    web,
    key,
    server: mid,
  };
}

/** True if a library folder is the given folder or contains it (Plex scans subfolders). */
export const covers = (location: string, folder: string) => {
  const a = location.replace(/\/+$/, '');
  const b = folder.replace(/\/+$/, '');
  return b === a || b.startsWith(`${a}/`);
};

/**
 * TV needs the show folders directly inside a library folder (Plex reads "Show/Season 01/…" from
 * there). A TV library on a parent folder (e.g. the whole drive) sees CineHarbor/TV/Show/… as junk.
 * Returns the parent folders that cover `folder` without being it.
 */
export const ancestorsOnly = (locations: string[], folder: string) => locations.filter((l) => l !== folder && covers(l, folder));

/** Adds "relative/*" to <location>/.plexignore so a library on a parent folder skips our TV folder. */
export function ignoreInParent(location: string, folder: string): boolean {
  const rel = path.relative(location, folder).split(path.sep).join('/');
  if (!rel || rel.startsWith('..')) return false;
  const file = path.join(location, '.plexignore');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    /* none yet */
  }
  // One pattern per level (show / season / file), so nothing below our TV folder is picked up.
  const lines = [`${rel}/*`, `${rel}/*/*`, `${rel}/*/*/*`];
  const have = new Set(text.split(/\r?\n/));
  const missing = lines.filter((l) => !have.has(l));
  if (!missing.length) return false;
  fs.writeFileSync(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}# CineHarbor TV (has its own library folder)\n${missing.join('\n')}\n`);
  return true;
}

/** Which kind of Plex library a CineHarbor folder belongs to (TV folders must not go to movie libraries). */
export function kindOfFolder(folder: string, libraryRoot: string): 'movie' | 'show' | null {
  const rel = path.relative(libraryRoot, folder).split(path.sep)[0];
  return rel === 'TV' ? 'show' : rel === 'Movies' ? 'movie' : null;
}

type SubStream = { id: number; key?: string; index?: number; languageCode?: string; languageTag?: string; language?: string; forced?: boolean; title?: string; displayTitle?: string; selected?: boolean };

/** A sound track as Plex lists it (a stream of type 2). */
export type SoundStream = SubStream & { channels?: number };
/** An item as `/library/metadata/<key>` gives it: its versions (Media), their files (Part) and each file's tracks. */
export type PlexMediaItem = { type?: string; Media?: { Part?: { id: number; file?: string; Stream?: (SoundStream & { streamType: number })[] }[] }[] };
/** What `preferSound` did to the files of one item (counts, and the languages it moved away from). No title in it. */
export type SoundResult = {
  kind: 'film' | 'episode' | null;
  parts: number;
  changed: { partId: number; from: string }[];
  left: number;
  already: number;
  oneTrack: number;
  noTracks: number;
  /** Files with several sound tracks and none marked selected: not recorded. */
  noMark: number;
  /**
   * The item has several versions and the rule held it as a whole because of another version (its start is Hebrew,
   * not known, or has no mark yet): nothing was changed, so the pass does not take it as judged.
   */
  held: boolean;
  /** How many versions (Media) the item has. */
  versions: number;
  /** The kind of the first write Plex did not take ("HTTP 500", "timeout", "no answer"); that file is not recorded. */
  failed: string | null;
};

/**
 * Codes that name no language: no code at all is not known either. Also the codes kept for local use, `qaa` to `qtz`
 * (often "the original version", whatever language that is), and a private code that begins with `x-`.
 */
const NOT_KNOWN = new Set(['und', 'zxx', 'mis', 'mul', 'unknown', 'undetermined']);
const namesNoLanguage = (raw: string, first: string) => NOT_KNOWN.has(first) || /^q[a-t][a-z]$/.test(first) || raw.startsWith('x-');
const HEBREW = new Set(['heb', 'he', 'iw', 'hebrew']);
const ENGLISH = new Set(['eng', 'en', 'english']);
/** A whole word in a name, where letters outside English count as letters too ("coréen" holds no "en"). */
const word = (w: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${w})(?![\\p{L}\\p{N}])`, 'u');
const HEBREW_NAME = word('heb|he|iw|hebrew|עברית');
const ENGLISH_NAME = word('eng|en|english');

/**
 * The language of a track as Plex names it, read the same way for subtitles and sound: Hebrew, English, another
 * known language, or not known. A code (`languageCode`, then `languageTag`, its first part: "en-US" is "en")
 * decides; the name (`language`, which Plex may write in another language than English) is read only when there is
 * no code, or only codes that name no language (`und`…). Nothing at all: not known.
 */
export function trackLanguage(x: { languageCode?: string; languageTag?: string; language?: string }): 'he' | 'en' | 'other' | 'unknown' {
  const codes = [x.languageCode, x.languageTag].map((c) => (c ?? '').trim().toLowerCase()).filter(Boolean);
  const code = codes.map((raw) => ({ raw, first: raw.split(/[-_\s]/)[0] })).find((c) => c.first && !namesNoLanguage(c.raw, c.first))?.first;
  if (code) return HEBREW.has(code) ? 'he' : ENGLISH.has(code) ? 'en' : 'other';
  const name = (x.language ?? '').toLowerCase();
  if (HEBREW_NAME.test(name)) return 'he';
  if (ENGLISH_NAME.test(name)) return 'en';
  return 'unknown';
}

/**
 * What a failed request was, for a record, a log line or a report: a status number, "timeout" or "no answer" —
 * never the error's own text, which holds the address asked (a title in Plex's search) or a path.
 */
export function failureKind(err: unknown): string {
  if (err instanceof HttpError) return `HTTP ${err.status}`;
  const name = err instanceof Error ? err.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout';
  return 'no answer';
}

/** A language as the log names it: Plex's own name, else its code. */
const languageName = (x: { languageCode?: string; languageTag?: string; language?: string }) => x.language || x.languageTag || x.languageCode || 'another language';

/** A track made for something other than listening to the film: a commentary, or a description for the blind. */
const NOT_THE_FILM = /comment|director|description|descriptive|described|visually impaired|audio description|\bad\b/i;

/**
 * Which sound track to choose for one file, or null for "leave it". Only a file that would start in another
 * known language (not English, not Hebrew: a dubbed children's film stays dubbed; not a track whose language is
 * not known: it may be the English one) and that has an English track made for the film itself: the one with
 * the most channels, the first in the file's order when equal.
 */
export function chooseEnglishSound<T extends SoundStream>(audio: T[]): { stream: T; from: T } | null {
  if (audio.length < 2) return null;
  const selected = audio.find((x) => x.selected);
  // Nothing marked: what Plex would play is not known.
  if (!selected || trackLanguage(selected) !== 'other') return null;
  const english = audio.filter((x) => trackLanguage(x) === 'en' && !NOT_THE_FILM.test(`${x.title ?? ''} ${x.displayTitle ?? ''}`));
  if (!english.length) return null;
  const best = english.reduce((a, b) => ((b.channels ?? 0) > (a.channels ?? 0) ? b : a));
  return { stream: best, from: selected };
}

/** Remembers which subtitle track we picked per file (to tell it apart from the viewer's own choice). */
export interface SubtitleMemory {
  get(partId: number): number | null;
  set(partId: number, streamId: number): void;
}

/** External subtitle file (.srt next to the video) rather than a track inside the file. */
const isExternal = (x: SubStream) => !!x.key || /external/i.test(`${x.displayTitle ?? ''} ${x.title ?? ''}`);

/**
 * Built-in tracks first (Hebrew, else English), then external files (Hebrew, else English); within each,
 * full subtitles before forced-only ones.
 */
export function choosePreferredSubtitle<T extends SubStream>(subs: T[]): { stream: T; lang: 'he' | 'en'; embedded: boolean } | null {
  const langOf = (x: SubStream): 'he' | 'en' | null => {
    const l = trackLanguage(x);
    return l === 'he' || l === 'en' ? l : null;
  };
  const forced = (x: SubStream) => !!x.forced || /forced/i.test(`${x.title ?? ''} ${x.displayTitle ?? ''}`);
  for (const embedded of [true, false])
    for (const lang of ['he', 'en'] as const) {
      const list = subs.filter((x) => isExternal(x) !== embedded && langOf(x) === lang).sort((a, b) => Number(forced(a)) - Number(forced(b)));
      if (list.length) return { stream: list[0], lang, embedded };
    }
  return null;
}

/** The video entry of a player's timeline answer (JSON or XML). */
export function parsePlayerTimeline(r: unknown): { state: string; time: number; duration: number; ratingKey: string } | null {
  type T = { type?: string; state?: string; time?: number | string; duration?: number | string; ratingKey?: string | number };
  let list: T[] = [];
  if (typeof r === 'string') {
    for (const m of r.matchAll(/<Timeline\b([^>]*)\/?>/g)) {
      const attrs: Record<string, string> = {};
      for (const a of m[1].matchAll(/(\w+)="([^"]*)"/g)) attrs[a[1]] = a[2];
      list.push(attrs as T);
    }
  } else list = (r as { MediaContainer?: { Timeline?: T[] } })?.MediaContainer?.Timeline ?? [];
  const v = list.find((x) => x.type === 'video');
  if (!v || !v.state || v.state === 'stopped' || v.ratingKey == null) return null;
  return { state: v.state, time: Number(v.time ?? 0), duration: Number(v.duration ?? 0), ratingKey: String(v.ratingKey) };
}

/** Where Plex says it was stopped, when it counts: two minutes or more, and not in the credits (`resumeOffset`'s rule). */
const counts = (offset?: number, duration?: number) => !!offset && offset >= 120_000 && !(duration && offset > duration * 0.95);

export type Positions =
  | { known: false }
  | {
      known: true;
      movie?: { offsetMs: number; durationMs: number | null } | null;
      episodes?: { season: number; episode: number; offsetMs: number; durationMs: number | null }[];
      /**
       * What Plex can play: the film (true), or every episode of the show it lists, whatever the engines say of it
       * (missing, downloading, waiting for import, being moved). A page shows a Watch button for each.
       */
      playable?: true | { season: number; episode: number }[];
    };

/**
 * Where a film, or each episode of a show, was stopped, as Plex keeps it: for the watch button's "Continue from
 * 41:15" and the sheet's "From 41:15 / From the start". A play on a TV goes on from the same position, with the same
 * rule (two minutes or more, not in the credits). `build`: the index of every library may be read when there is none
 * (the sheet's open, as the link does); without it (a page open) no index means "not known", never a library read.
 * Found by the title's ids, or (with `build`) by Plex's search for its title. Not in Plex: not known.
 */
export async function plexPositions(client: PlexClient, q: { kind: 'movie' | 'show'; imdb?: string; tmdb?: string; tvdb?: string; title?: string; year?: number }, build: boolean): Promise<Positions> {
  if (!build && !plexIndex) return { known: false };
  const idx = build ? await indexOf(client, {}) : plexIndex!;
  const m = q.kind === 'movie' ? idx.movies : idx.shows;
  let key = (q.imdb && m.get(`imdb://${q.imdb}`)) || (q.tmdb && m.get(`tmdb://${q.tmdb}`)) || (q.tvdb && m.get(`tvdb://${q.tvdb}`)) || null;
  if (!key && build && q.title) {
    const norm = (t: string) => t.toLowerCase().replace(/\{[^}]*\}|\[[^\]]*\]|\((19|20)\d{2}\)/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
    const hits = (await client.search(q.title).catch(() => [])).filter((h) => h.type === q.kind && h.ratingKey && norm(h.title) === norm(q.title!));
    key = hits.find((h) => !q.year || !h.year || Math.abs(h.year - q.year) <= 1)?.ratingKey ?? null;
  }
  if (!key) return { known: false };
  if (q.kind === 'movie') {
    const it = await client.position(key);
    return { known: true, movie: it && counts(it.viewOffset, it.duration) ? { offsetMs: it.viewOffset!, durationMs: it.duration ?? null } : null, playable: true };
  }
  const eps = await client.episodes(key);
  return {
    known: true,
    episodes: eps.filter((e) => counts(e.viewOffset, e.duration)).map((e) => ({ season: e.parentIndex, episode: e.index, offsetMs: e.viewOffset!, durationMs: e.duration ?? null })),
    playable: eps.map((e) => ({ season: e.parentIndex, episode: e.index })),
  };
}

/**
 * Plex's own numbering of a show, each episode with its title and the sizes of its files ("Put each file in its own
 * episode" asks it before moving files: engines/placebytitle.ts). Found by the show's TVDB id, else by Plex's search
 * for its title and year. Not in Plex: null.
 */
export async function plexShowEpisodes(client: PlexClient, q: { tvdbId: number | null; title: string | null; year: number | null }): Promise<({ season: number; index: number; title: string; sizes: number[] }[] & { ordering?: string | null }) | null> {
  const key = await plexShowKey(client, q);
  if (!key) return null;
  const eps: { season: number; index: number; title: string; sizes: number[] }[] & { ordering?: string | null } = await client.episodeFiles(key);
  // How Plex numbers the show now (engines/numbering.ts: a Plex that counts like the shows engine is compared otherwise).
  // Not read: not known (null), never "the default".
  eps.ordering = await client.showOrdering(key).then((o) => o.value, () => null);
  return eps;
}

/** The Plex key of a show: by its TVDB id, else by Plex's search for its title and year. Not in Plex: null. */
/** A show's episode ordering as Plex answers it. */
export interface ShowOrdering {
  /** The show's own value; '' when it follows the library's default. */
  value: string;
  /** The values Plex allows for this show ('' among them when listed); empty when Plex listed none. */
  options: string[];
  /** Plex's raw setting, word for word, for the log and the report (null: the show has no such setting). */
  raw: { id: string; value: string; default: string; enumValues: string } | null;
  /** Which agent the show is matched with, by its guid: `legacy` (com.plexapp.agents.*), `new` (plex://), null not told. */
  agent: 'legacy' | 'new' | null;
}

/** One Plex child that JSON may give as a list, as one object, or not at all. */
const many = (x: unknown): Record<string, unknown>[] => (Array.isArray(x) ? x : x && typeof x === 'object' ? [x] : []).filter((y): y is Record<string, unknown> => !!y && typeof y === 'object');
const said = (x: unknown) => (x == null ? '' : String(x));

/**
 * Plex's answer to GET /library/metadata/{key}?includePreferences=1, read for the show's episode ordering (Nov 29).
 * The setting is the `Setting` of id `showOrdering` under the item's `Preferences` (python-plexapi `preferences()`:
 * `Preferences/Setting`). In XML that is `<Directory><Preferences><Setting …/></Preferences></Directory>`; Plex's JSON
 * gives `Metadata[0].Preferences` as one object or as a list, its `Setting` as a list or one object, and some servers put
 * `Setting` straight under the item: all are read. Its allowed values are ONE string, "value:Label|value:Label", with an
 * empty value for the library's default (":Library default|tmdbAiring:The Movie Database (Aired)|tvdbAiring:TheTVDB
 * (Aired)|…"); python-plexapi (`Setting._getEnumValues`) reads `enumValues`, else `values`, splits on '|', then on ':'.
 * Here only the first ':' splits, so a label with a ':' in it keeps its value.
 */
export function parseShowOrdering(container: unknown): ShowOrdering {
  const mc = (container && typeof container === 'object' ? container : {}) as Record<string, unknown>;
  const item = many(mc.Metadata)[0] ?? many(mc.Directory)[0];
  if (!item) throw new Error('the show is not in Plex');
  const settings = [...many(item.Preferences).flatMap((p) => many(p.Setting)), ...many(item.Setting), ...many(mc.Preferences).flatMap((p) => many(p.Setting))];
  const setting = settings.find((x) => x.id === 'showOrdering') ?? null;
  const enumStr = setting ? said(setting.enumValues) || said(setting.values) : '';
  const options = enumStr ? [...new Set(enumStr.split('|').map((kv) => (kv.includes(':') ? kv.slice(0, kv.indexOf(':')) : kv).trim()))] : [];
  const own = item.showOrdering;
  const value = typeof own === 'string' ? own : setting?.value != null ? said(setting.value) : '';
  const guid = said(item.guid);
  return {
    value,
    options,
    raw: setting ? { id: said(setting.id), value: said(setting.value), default: said(setting.default), enumValues: enumStr } : null,
    agent: guid.startsWith('com.plexapp.agents.') ? 'legacy' : guid.startsWith('plex://') ? 'new' : null,
  };
}

export async function plexShowKey(client: PlexClient, q: { tvdbId: number | null; title: string | null; year: number | null }): Promise<string | null> {
  const idx = await indexOf(client, {});
  let key = (q.tvdbId && idx.shows.get(`tvdb://${q.tvdbId}`)) || null;
  if (!key && q.title) {
    const norm = (t: string) => t.toLowerCase().replace(/\{[^}]*\}|\[[^\]]*\]|\((19|20)\d{2}\)/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
    const hits = (await client.search(q.title)).filter((h) => h.type === 'show' && h.ratingKey && norm(h.title) === norm(q.title!));
    key = hits.find((h) => !q.year || !h.year || Math.abs(h.year - q.year) <= 1)?.ratingKey ?? null;
  }
  return key;
}
