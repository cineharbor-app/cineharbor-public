/**
 * What CineHarbor fixed by itself (replaced dead/fake downloads, cleaned leftovers, restarted the
 * engines…), so the morning summary can say so. Kept for 3 days.
 */

interface Store {
  get<T>(k: string): T | null;
  set(k: string, v: unknown): void;
}

export type FixKind = 'fake' | 'dead' | 'leftover' | 'notBetter' | 'fileName' | 'engines' | 'room';

const RULES: [FixKind, RegExp][] = [
  ['fake', /Fake release removed/],
  ['dead', /Dead download replaced|kept failing in qBittorrent — replaced/],
  ['leftover', /Leftover download removed|Stuck download that is already in the library/],
  ['notBetter', /not better than what you have/],
  ['fileName', /Unfinished-file name fixed|Download error fixed|asked qBittorrent to check it again/],
  ['engines', /Engines working again after|The engines' host was restarted and answers again/],
  ['room', /made room for in-demand/],
];

export function classifyFix(message: string): FixKind | null {
  return RULES.find(([, re]) => re.test(message))?.[0] ?? null;
}

export function recordFix(state: Store, message: string, now = Date.now()) {
  const kind = classifyFix(message);
  if (!kind) return;
  const list = (state.get<{ at: number; kind: FixKind; text: string }[]>('autofix.log') ?? []).filter((x) => now - x.at < 3 * 86_400_000);
  list.push({ at: now, kind, text: message.slice(0, 300) });
  state.set('autofix.log', list.slice(-300));
}

export function fixesSince(state: Store, since: number): Record<FixKind, number> {
  const out = {} as Record<FixKind, number>;
  for (const x of state.get<{ at: number; kind: FixKind }[]>('autofix.log') ?? []) if (x.at >= since) out[x.kind] = (out[x.kind] ?? 0) + 1;
  return out;
}
