/**
 * "Available versions": one card for one version. The same version found on several sites (the same name, its dots,
 * underscores, dashes and spaces counted as one space and its case ignored; a size that differs by less than one part
 * in a hundred; and the same verdict, chosen automatically or not with the same reasons) is one card, shown by the site
 * with the most sources. Tested alone in core/test/versiongroups.test.ts.
 */

export interface VersionLike {
  title: string;
  size: number;
  seeders: number | null;
  indexer: string;
  rejected: boolean;
  rejections: string[];
}

export interface VersionGroup<T extends VersionLike> {
  /** The one shown and asked for: the site with the most sources. */
  main: T;
  /** The other sites that have it, by name (the main one's left out). */
  also: string[];
  all: T[];
}

export const nameKey = (title: string) => title.toLowerCase().replace(/[._\-\s]+/g, ' ').trim();
const verdictKey = (r: VersionLike) => `${r.rejected ? 1 : 0}|${[...r.rejections].sort().join('|')}`;
const closeSize = (a: number, b: number) => Math.abs(a - b) < Math.max(a, b) / 100;

/** The list in its own order, each version once (its place: where it first appears). */
export function groupVersions<T extends VersionLike>(list: T[]): VersionGroup<T>[] {
  const groups: { first: T; all: T[] }[] = [];
  for (const r of list) {
    const g = groups.find((x) => nameKey(x.first.title) === nameKey(r.title) && verdictKey(x.first) === verdictKey(r) && closeSize(x.first.size, r.size));
    if (g) g.all.push(r);
    else groups.push({ first: r, all: [r] });
  }
  return groups.map(({ all }) => {
    const main = all.reduce((a, b) => ((b.seeders ?? -1) > (a.seeders ?? -1) ? b : a));
    const also = [...new Set(all.filter((x) => x !== main).map((x) => x.indexer))].filter((n) => n !== main.indexer);
    return { main, also, all };
  });
}

/** "1 seeder", "12 seeders" (the keys name the whole phrase: Hebrew says one differently). */
export const seedersKey = (n: number) => (n === 1 ? 'detail.oneSeeder' : 'detail.nSeeders');
