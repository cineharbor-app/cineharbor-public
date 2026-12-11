/**
 * Gemini (Google AI Studio key) for translating subtitles into Hebrew through Bazarr, on demand only.
 * The key is checked by listing the models it can use, and the newest plain "flash" model is chosen
 * (fast and cheap; Google retires old ones, so it is not fixed in the code).
 */
import { http, HttpError } from './http.ts';

type Model = { name: string; supportedGenerationMethods?: string[] };

/** The newest "gemini-X-flash" (then any non-preview flash, then any Gemini) that can generate text. */
export function pickModel(models: Model[]): string | null {
  const usable = models.filter((m) => m.supportedGenerationMethods?.includes('generateContent')).map((m) => m.name.replace(/^models\//, ''));
  const ver = (n: string) => Number(/^gemini-(\d+(?:\.\d+)?)/.exec(n)?.[1] ?? 0);
  const newest = (list: string[]) => list.sort((a, b) => ver(b) - ver(a))[0] ?? null;
  return (
    newest(usable.filter((n) => /^gemini-\d+(\.\d+)?-flash$/.test(n))) ??
    newest(usable.filter((n) => /^gemini-.*flash/.test(n) && !/lite|preview|exp|image|tts|live|audio|thinking/.test(n))) ??
    newest(usable.filter((n) => n.startsWith('gemini-')))
  );
}

/**
 * The model to use: the one in use for as long as Google still offers it, else the newest (pickModel).
 * A newer model has other limits and another quality, so it is never swapped in behind the owner's back;
 * saving the key again picks the newest.
 */
export function modelToUse(models: Model[], inUse?: string | null): string | null {
  if (inUse && models.some((m) => m.name.replace(/^models\//, '') === inUse && m.supportedGenerationMethods?.includes('generateContent'))) return inUse;
  return pickModel(models);
}

/**
 * Checks the key; returns the model to use (`inUse` is kept while Google still offers it). Throws
 * Error('gemini_key_invalid') for a wrong key.
 */
export async function checkGeminiKey(key: string, inUse?: string | null): Promise<string> {
  try {
    const r = await http<{ models?: Model[] }>(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=${encodeURIComponent(key)}`, { timeoutMs: 20_000 });
    const model = modelToUse(r.models ?? [], inUse);
    if (!model) throw new Error('gemini_no_model');
    return model;
  } catch (err) {
    if (err instanceof HttpError && [400, 401, 403].includes(err.status)) throw Object.assign(new Error('gemini_key_invalid'), { statusCode: 400 });
    throw err;
  }
}

export interface BazarrSubEntry {
  id?: number;
  code2: string;
  path: string | null;
  forced?: boolean;
  hi?: boolean;
  embedded_track_id?: number | null;
  file_size?: number;
}

export type TranslationSource = { path: string } | { subtitlesId: number };

/** A subtitle file smaller than this has a few lines at most (a real one is tens of KB). */
export const MIN_SUB_BYTES = 2000;

/**
 * What to translate from, best first: English files, then each English track inside the video (one may be
 * an image — unusable — and the next one text), then files in other languages. Never forced (signs-only)
 * subtitles, never Hebrew.
 */
export function translationSources(subs: BazarrSubEntry[]): TranslationSource[] {
  const full = subs.filter((s) => !s.forced && s.code2 !== 'he');
  const file = (s: BazarrSubEntry) => !!s.path && /\.srt$/i.test(s.path);
  const embedded = (s: BazarrSubEntry) => !s.path && s.embedded_track_id != null && s.id != null;
  const en = full.filter((s) => s.code2 === 'en');
  // English files with the most text first; a nearly empty one (signs only, a stray line) is no source.
  const enFiles = en.filter(file).filter((s) => (s.file_size ?? MIN_SUB_BYTES) >= MIN_SUB_BYTES).sort((a, b) => (b.file_size ?? 0) - (a.file_size ?? 0));
  return [
    ...enFiles.map((s) => ({ path: s.path! })),
    ...en.filter(embedded).map((s) => ({ subtitlesId: s.id! })),
    ...full.filter((s) => s.code2 !== 'en' && file(s)).map((s) => ({ path: s.path! })),
  ];
}

/** The first of them (or null). */
export const translationSource = (subs: BazarrSubEntry[]): TranslationSource | null => translationSources(subs)[0] ?? null;

/** Bazarr's job failed because the subtitle inside the video is an image (cannot be read as text). */
export const imageFailure = (text: string) => /image[- ]based|bitmap|dvd_subtitle|hdmv_pgs|pgs/i.test(text);

/**
 * A job's text names this title's own video or one of its subtitle files. `stem`: the video's path up to its
 * extension's dot ("…/Tarn."). What follows it must be a file's ending: a video's extension, or the parts a subtitle
 * file's name may hold (a language, hi/sdh/cc/forced, a number) and a subtitle's extension. So another video of the
 * same folder whose name begins alike ("Tarn.II.mkv", "Tarn.II.en.srt") is not this title's.
 */
export function namesOwnFile(text: string, stem: string): boolean {
  // (A language is two or three small letters, with a region at most: "II" and "Part" are not.)
  const after = /^((?:(?:[a-z]{2,3}(?:-[A-Za-z]{2,4})?|hebrew|english|forced|default|\d+)\.){0,4})([A-Za-z0-9]{2,4})(?![\w.])/;
  for (let i = text.indexOf(stem); i >= 0; i = text.indexOf(stem, i + 1)) {
    const m = after.exec(text.slice(i + stem.length));
    if (!m) continue;
    const ext = m[2].toLowerCase();
    if (m[1] ? SUB_ENDS.has(ext) : SUB_ENDS.has(ext) || VIDEO_ENDS.has(ext)) return true;
  }
  return false;
}
const SUB_ENDS = new Set(['srt', 'ass', 'ssa', 'sub', 'sup', 'vtt', 'idx']);
const VIDEO_ENDS = new Set(['mkv', 'mp4', 'm4v', 'avi', 'ts', 'mov', 'wmv']);

/**
 * Bazarr's running translation job for a movie/episode, found by its file being in the item's folder (`folder`), or,
 * given the video's path up to its extension's dot (as the routes give it), by naming one of the title's own files
 * (Bazarr's job names do not say which title). Never another title's job: null when none matches.
 */
export function translationJobFor<J extends { job_id: number; job_name: string; status: string; progress_message?: string }>(jobs: J[], folder: string | undefined): J | null {
  if (!folder) return null;
  return (
    jobs
      .filter((x) => /translat/i.test(x.job_name) && (x.status === 'pending' || x.status === 'running') && (folder.endsWith('.') ? namesOwnFile(`${x.job_name} ${x.progress_message ?? ''}`, folder) : `${x.job_name} ${x.progress_message ?? ''}`.includes(folder)))
      .sort((x, y) => y.job_id - x.job_id)[0] ?? null
  );
}

/**
 * The model is chosen when the key is saved, and Google retires old ones: then every translation fails
 * until the key is saved again. Checked again now and then (the caller's timer): the model in use stays
 * while Google still offers it, and a retired one is replaced by the newest. Any failure (no network,
 * Google down) changes nothing and never throws. The new model, or null.
 */
export async function renewGeminiModel(
  secrets: { get(): { geminiApiKey?: string; geminiModel?: string }; set(patch: { geminiModel?: string }): void },
  check: (key: string, inUse?: string | null) => Promise<string> = checkGeminiKey,
): Promise<string | null> {
  const key = secrets.get().geminiApiKey;
  if (!key) return null;
  const model = await check(key, secrets.get().geminiModel).catch(() => null);
  // Looked at again after the wait: the key may have been changed or removed meanwhile.
  const now = secrets.get();
  if (!model || now.geminiApiKey !== key || now.geminiModel === model) return null;
  secrets.set({ geminiModel: model });
  return model;
}

/**
 * renewGeminiModel once a day. The day is counted in the stored state: CineHarbor restarts several times
 * a day, and a timer of its own would start over each time and never get there. The time is written
 * before Google is asked, so a check that fails is tried again tomorrow, not every round.
 */
export async function renewGeminiModelDaily(
  secrets: { get(): { geminiApiKey?: string; geminiModel?: string }; set(patch: { geminiModel?: string }): void },
  state: { get<T>(key: string): T | null; set(key: string, value: unknown): void },
  now = Date.now(),
  check: (key: string, inUse?: string | null) => Promise<string> = checkGeminiKey,
): Promise<string | null> {
  if (!secrets.get().geminiApiKey) return null;
  if (now - (state.get<number>('gemini.modelChecked') ?? 0) < 24 * 3_600_000) return null;
  state.set('gemini.modelChecked', now);
  return renewGeminiModel(secrets, check);
}
