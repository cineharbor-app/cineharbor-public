const isWords = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/**
 * Words laid over words: every key of `over` replaces the same key of `base`, inside objects key
 * by key, and adds the keys `base` does not have; `base` itself is not changed. No `over` (no private site): `base`.
 */
export function mergeWords<T extends object>(base: T, over?: object | null): T {
  if (!over) return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over)) out[k] = isWords(out[k]) && isWords(v) ? mergeWords(out[k] as object, v) : v;
  return out as T;
}
