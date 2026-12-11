// What counts as a problem in one shot, in words. Pure, so the report line, the summary and --strict all
// count the same things (report.test.mjs).

/**
 * The problems of one shot's result, as lines. A shot with none is "ok".
 * Counted: not taken, a failed step, page errors, an (almost) empty page, overrides the page never asked
 * for (the screen then does not show what the state says), anything cut at the side of the screen, a closed
 * select narrower than its chosen words, the selected tab out of sight in the menu (on a phone's width the bar at
 * the bottom, from 768 px the column), and anything of the page under the bar at the bottom of a phone or the mini
 * player (`covered`).
 */
export function problems(r) {
  const out = [];
  if (r.crashed) out.push(`NOT TAKEN: ${r.crashed}`);
  if (r.stepError) out.push(`step failed: ${r.stepError}`);
  if (r.pageErrors?.length) out.push(`page errors: ${r.pageErrors.join(' | ')}`);
  if (r.empty) out.push('the page is (almost) empty');
  if (r.unused?.length) out.push(`overrides nobody asked for (the screen is not the state it names): ${r.unused.join(', ')}`);
  if (r.wide) out.push(`wider than the screen (${r.scrollWidth} px): cut at the side, the page never scrolls sideways`);
  if (r.pastCount) out.push(`cut at the side (${r.pastCount}): ${r.past.join(', ')}`);
  if (r.cutTextCount) out.push(`text cut off (${r.cutTextCount}): ${r.cutText.join(', ')}`);
  if (r.cutSelects?.length) out.push(`a closed select cuts its chosen words (${r.cutSelects.length}): ${r.cutSelects.slice(0, 3).join(', ')}`);
  if (r.tabHidden) out.push(`the selected tab is out of sight in the menu ("${r.tabHidden}"): the menu must show the page one is on`);
  if (r.under?.length) out.push(`under the bar or the mini player (${r.under.length}): ${r.under.slice(0, 3).join(', ')}: the page must make room for them`);
  return out;
}

/**
 * What lies under the bar at the bottom of a phone or under the mini player, from what the page measured
 * (`endOfPage` in shoot.mjs, once where the state left the page and once scrolled to its end): a drawn part of
 * the page's own content (a line of text, a picture, a button, a box with its own background or border) that
 * overlaps one of them once the page is scrolled to its end, and a bar that sticks at the bottom of the page
 * (Organize's) overlapping one of them. Touching an edge is not overlapping. Each finding is named once.
 */
export function covered(found) {
  const meets = (a, c) => a.bottom > c.top + 1 && a.top < c.bottom - 1 && a.right > c.left + 1 && a.left < c.right - 1;
  const out = [];
  for (const f of found) {
    for (const x of f.content) {
      const c = f.covers.find((c) => meets(x, c));
      if (c) out.push(`${x.label} under ${c.name}`);
    }
    for (const x of f.stuck) {
      const c = f.covers.find((c) => meets(x, c));
      if (c) out.push(`${x.label} (stuck at the bottom) over ${c.name}`);
    }
  }
  return [...new Set(out)];
}
