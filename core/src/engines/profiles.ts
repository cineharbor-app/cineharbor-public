/**
 * Quality rules shared by Sonarr and Radarr, derived from the user's playback devices.
 *
 * Policy (see docs/ARCHITECTURE.md):
 *  - Grab the best release available right away; never wait.
 *  - Keep upgrading until 2160p with HDR (1080p → 2160p happens automatically).
 *  - Never Remux, upscales, 3D or cam/screener (those qualities are simply not allowed).
 *  - Dolby Vision without an HDR10 fallback layer (Profile 5) is blocked when a device can't play it.
 */

/** Devices that cannot display Dolby Vision; DV Profile 5 files show wrong (green/purple) colors there. */
const NO_DOLBY_VISION = new Set(['lg_led', 'samsung']);
const DOLBY_VISION = new Set(['appletv', 'lg_oled', 'sony', 'chromecast', 'shield', 'firetv', 'iphone']);

const BLOCK = -10000;
/** Upscaled releases ("Upscale", "Upscaled", "Upscaling", "AI Enhanced", "AI Remastered"): blocked. */
// Also cut-off titles (some sites end the name at "…AI Upsca").
// And "AI" as an encoding tag ("x265 HEVC AI 10bit", "DVD … AI"), not a word of a title.
export const UPSCALE = String.raw`\b(Up[ ._-]?scal(e|ed|ing)|AI[ ._-]?(Enhanced|Remaster(ed)?|Up[ ._-]?sca\w*))\b|\bUp[ ._-]?sca$|\b(HEVC|x265|x264|10bit|DVD)[ ._-]+AI\b|\bAI[ ._-]+(10bit|HEVC|x265|x264)\b`;

const DV = String.raw`\b(DV|DoVi|Dolby[ ._-]?Vision)\b`;
const HDR = String.raw`\b(HDR(10)?(\+|P(lus)?)?|HDR10Plus|PQ)\b`;

interface Spec {
  name: string;
  implementation: 'ReleaseTitleSpecification';
  negate: boolean;
  required: boolean;
  fields: { name: 'value'; value: string }[];
}

export interface CustomFormatDef {
  name: string;
  includeCustomFormatWhenRenaming: boolean;
  specifications: Spec[];
}

const title = (name: string, regex: string, { negate = false, required = true } = {}): Spec => ({
  name,
  implementation: 'ReleaseTitleSpecification',
  negate,
  required,
  fields: [{ name: 'value', value: regex }],
});

const cf = (name: string, ...specifications: Spec[]): CustomFormatDef => ({ name, includeCustomFormatWhenRenaming: false, specifications });

export const CUSTOM_FORMATS: CustomFormatDef[] = [
  cf('CH: DV without HDR fallback', title('Dolby Vision', DV), title('No HDR layer', HDR, { negate: true })),
  cf('CH: DV with HDR fallback', title('Dolby Vision', DV), title('HDR layer', HDR)),
  cf('CH: HDR', title('HDR', HDR)),
  cf('CH: Atmos', title('Atmos', String.raw`\bATMOS\b`)),
  cf('CH: DD+', title('DD+', String.raw`\b(DDP|DD\+|E-?AC-?3)(?=[ ._-]?\d|\b)`)),
  cf('CH: Remux', title('Remux', String.raw`\bRemux\b`)),
  cf('CH: Upscaled', title('Upscaled', UPSCALE)),
  cf('CH: 3D', title('3D', String.raw`\b3D\b`)),
];

export function formatScores(devices: string[]): Record<string, number> {
  const blockDvOnly = devices.some((d) => NO_DOLBY_VISION.has(d));
  const anyDv = devices.some((d) => DOLBY_VISION.has(d));
  return {
    'CH: DV without HDR fallback': blockDvOnly ? BLOCK : anyDv ? 40 : 0,
    'CH: DV with HDR fallback': anyDv ? 10 : 0,
    'CH: HDR': 50,
    'CH: Atmos': 15,
    'CH: DD+': 10,
    'CH: Remux': BLOCK,
    'CH: Upscaled': BLOCK,
    'CH: 3D': BLOCK,
  };
}

/** Upgrades continue until the release is 2160p (cutoff group) with at least this format score (HDR). */
export const CUTOFF_FORMAT_SCORE = 50;

export const QUALITY_GROUPS: { id: number; name: string; qualities: string[] }[] = [
  { id: 1003, name: '720p', qualities: ['HDTV-720p', 'WEBRip-720p', 'WEBDL-720p', 'Bluray-720p'] },
  { id: 1002, name: '1080p', qualities: ['HDTV-1080p', 'WEBRip-1080p', 'WEBDL-1080p', 'Bluray-1080p'] },
  { id: 1001, name: '2160p', qualities: ['HDTV-2160p', 'WEBRip-2160p', 'WEBDL-2160p', 'Bluray-2160p'] },
];

/**
 * Standard-definition qualities, allowed only in the "with DVD" profile: for shows that were never made
 * in HD (e.g. Star Trek: Voyager and Deep Space Nine were finished on SD video). Lowest priority, so any
 * real 720p/1080p/2160p release still replaces them; upscales stay blocked by their custom format.
 */
export const SD_GROUP = { id: 1004, name: 'SD (DVD)', qualities: ['SDTV', 'WEBRip-480p', 'WEBDL-480p', 'DVD', 'Bluray-480p', 'Bluray-576p'] };

interface Quality {
  id: number;
  name: string;
  [k: string]: unknown;
}
export interface ProfileItem {
  id?: number;
  name?: string;
  quality?: Quality;
  items: ProfileItem[];
  allowed: boolean;
}

/** Flattens the engine's schema items (which may contain its own groups) into leaf qualities. */
function leaves(items: ProfileItem[]): ProfileItem[] {
  return items.flatMap((i) => (i.quality ? [{ quality: i.quality, items: [], allowed: false }] : leaves(i.items)));
}

/**
 * Builds profile items in the engine's expected order: lowest priority first, highest last.
 * Qualities not in our groups are kept but disallowed.
 */
export function buildProfileItems(schemaItems: ProfileItem[], { sd = false } = {}): ProfileItem[] {
  const all = leaves(schemaItems);
  const byName = new Map(all.map((l) => [l.quality!.name, l]));
  const wanted = sd ? [SD_GROUP, ...QUALITY_GROUPS] : QUALITY_GROUPS;
  const grouped = new Set(wanted.flatMap((g) => g.qualities));
  const rest = all.filter((l) => !grouped.has(l.quality!.name));
  const groups = wanted.map((g) => ({
    id: g.id,
    name: g.name,
    allowed: true,
    items: g.qualities.filter((q) => byName.has(q)).map((q) => ({ ...byName.get(q)!, allowed: true })),
  }));
  return [...rest, ...groups];
}
