/**
 * A private site, as the shared screens see it. The screens never name a site: what they show
 * of one comes from the site installed in this build. Two parts, each with its own registry, because the screens' plain
 * helpers and the words are also read outside a browser (Core's tests and the screenshots' steps import them), where a
 * React component cannot be loaded:
 *  - `SiteWeb` (`sites/index.ts`): its words and plain helpers;
 *  - `SiteUi` (`sites/ui.ts`, its interface in `siteui.ts`): its screens' parts.
 * A build has a list of each: none in the public copy (`none.ts`), one in the owner's today, maybe more later. Each
 * interface grows as the site's parts move behind it.
 */
export interface SiteWeb {
  /** Its folder's name (`sites/<id>/`), the same as Core's: how shared screens ask for one site in particular. */
  id: string;
  /** The site's name (never shown by shared code: its own words name it). */
  label: string;
  /**
   * Its words, laid over the shared ones by web/src/i18n/{en,he}.ts: the keys only its screens use, and its own text for
   * shared keys whose shared text is neutral. No two installed sites may give the same key (a test checks it).
   */
  words: SiteWords;
  /** A release's or a download's indexer is the site's (a download from it is never offered to share, 2.5). */
  indexer(name: string): boolean;
  /** Keys of its words that shared screens show for it: a pack's part taken alone, and a take refused for room on its disk. */
  keys: { partCost: string; noRoom: string; roomUnknown: string; roomWhy: string };
  /**
   * The disk erase's refusal for its downloads saved on the disk, as Core sends it: the code and its count's key in the
   * data (Core's stored names `eraseCode` and `eraseCount`, the same bytes; a test keeps the two sides equal).
   */
  eraseRefusal?: { code: string; count: string };
  /** Where Home's health card sends the owner to put right one of its own items, by the item's id (Core's `health`). */
  healthFix?: Record<string, string>;
}

/** A site's words in each language (the same keys in both). */
export type SiteWords = { en: object; he: object };
