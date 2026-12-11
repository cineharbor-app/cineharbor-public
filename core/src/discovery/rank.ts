/**
 * Orders search results so the title the user typed comes first: exact title, then titles that contain
 * every word typed (e.g. "Star Trek Academy" → "Star Trek: Starfleet Academy"), then by how many words
 * match. Ties keep the engine's own order.
 */
const words = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w && w !== 'the' && w !== 'a');

export function titleScore(query: string, title: string): number {
  const q = words(query);
  const t = words(title);
  if (!q.length || !t.length) return 0;
  if (q.join(' ') === t.join(' ')) return 100;
  const have = new Set(t);
  const hits = q.filter((w) => have.has(w)).length;
  if (hits === q.length) return 80 - Math.min(10, t.length - q.length) + (t.join(' ').startsWith(q.join(' ')) ? 5 : 0);
  // Partial: share of typed words found, a little for a matching prefix of a word ("starfl" → "starfleet").
  const partial = q.filter((w) => !have.has(w) && w.length >= 3 && t.some((x) => x.startsWith(w))).length;
  return Math.round(((hits + partial * 0.5) / q.length) * 60);
}

export function rankByTitle<T>(items: T[], query: string, titlesOf: (x: T) => (string | undefined | null)[]): T[] {
  return items
    .map((x, i) => ({ x, i, s: Math.max(0, ...titlesOf(x).filter((t): t is string => !!t).map((t) => titleScore(query, t))) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((r) => r.x);
}
