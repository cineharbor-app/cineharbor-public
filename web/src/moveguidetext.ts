// How the page shows the guide to moving to a new Mac (docs/MOVE-MAC-HE.md; web/src/moveguide.ts loads it). Kept apart from
// the file that imports the guide, so a test can read it.

/**
 * The guide as the page shows it. A private site's lines are marked for the shared copy (`<!-- site -->` … `<!-- /site -->`,
 * each mark on a line of its own; the copy leaves them out): the marks themselves are never shown, and the lines between
 * them read as they always did. A line written for the public copy in their place sits in a hidden block (from a line
 * `<!-- public` to a line `public -->`; the copy shows it): here the whole block is left out.
 */
export function guideText(markdown: string): string {
  const out: string[] = [];
  let hidden = false;
  for (const line of markdown.split('\n')) {
    const t = line.trim();
    if (t === '<!-- public') hidden = true;
    else if (t === 'public -->') hidden = false;
    else if (!hidden && !/^<!-- \/?site -->$/.test(t)) out.push(line);
  }
  return out.join('\n');
}
