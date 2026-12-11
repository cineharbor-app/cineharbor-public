/**
 * The video files of the titles Plex plays now, as the Mac names them, read by each title's key (every part of a title
 * in parts). Null when it cannot be told: a key Plex did not answer for, an answer with no file, a key that is not a
 * plain number. The marks hold only the folder of what plays during a viewing (routes/submarks.ts): "could not find
 * out" holds every folder.
 */
export async function playingFiles(raw: <T>(path: string) => Promise<T>, keys: string[]): Promise<string[] | null> {
  type Meta = { MediaContainer?: { Metadata?: { Media?: { Part?: { file?: unknown }[] }[] }[] } };
  const out: string[] = [];
  for (const key of [...new Set(keys)]) {
    if (!/^\d+$/.test(key)) return null;
    const m = await raw<Meta>(`/library/metadata/${key}`).catch(() => null);
    const files = (m?.MediaContainer?.Metadata?.[0]?.Media ?? []).flatMap((x) => x.Part ?? []).map((p) => p.file).filter((f): f is string => typeof f === 'string' && f.startsWith('/'));
    if (!files.length) return null;
    out.push(...files);
  }
  return out;
}
