/**
 * The report's section on video by AirPlay (step A): counts, how the last plays and the last pairing ended, and
 * their steps, in the fixed words the manager writes. Never a name, an address, an identifier, a key or a token:
 * boxes are "box 1", "box 2" by the order of their last play, and a step in any other shape is not printed.
 */
import { probeLines, type AirPlayVideo } from './manager.ts';

const plain = (line: string) => (/^[\w\s,.:;()'"\-/+]{1,200}$/.test(line) && !/\d+\.\d+\.\d+\.\d+|[0-9a-f]{12,}/i.test(line) ? line : '(a step in other words, not printed)');
/** What the firewall told about a device that never asked Core for its film. */
const FW_WORDS: Record<string, string> = { firewall_blocks: 'on and keeping Core out', firewall_allows: 'on, letting Core in', firewall_off: 'off', firewall_not_known: 'not known', way_skipped: 'not blamed (the ways the last test saw fail were tried too)' };
const word = (w: unknown) => (typeof w === 'string' && /^[a-z_ ]{1,30}$/.test(w) ? w.replace(/_/g, ' ') : 'not known');

export function airplayReport(v: Pick<AirPlayVideo, 'summary'> | null, now = Date.now()): string {
  if (!v) return '(not running)';
  const s = v.summary();
  const ago = (t: number) => `${Math.max(0, Math.round((now - t) / 60_000))} min ago`;
  const out: string[] = [];
  out.push(`paired: ${s.paired} box(es), ${s.keys} with keys in the secrets store; ${s.running ? `following ${s.running} play(s) now` : 'no play now'}; film addresses open: ${s.handles}`);
  const c = s.counts;
  out.push(`plays since counting: ${c.plays ?? 0}${Object.keys(c).filter((k) => k !== 'plays').length ? ` (${Object.entries(c).filter(([k]) => k !== 'plays').map(([k, n]) => `${word(k)} ${n}`).join(', ')})` : ''}`);
  if (s.pairing) out.push(`a pairing is going on${s.pairing.code ? ': the TV shows a code' : ''}, for ${ago(s.pairing.since).replace(' ago', '')}`);
  if (s.lastPair) {
    out.push(`the last pairing: ${word(s.lastPair.end)}, ${ago(s.lastPair.at)}`);
    for (const l of s.lastPair.steps.slice(-20)) out.push(`  ${plain(l)}`);
  }
  (s.following ?? []).forEach((f, n) => {
    out.push(`box ${n + 1}, playing now:`);
    for (const st of f.steps.slice(-50)) out.push(`  ${plain(st)}`);
  });
  s.lasts.slice(0, 3).forEach((l, n) => {
    out.push(`box ${n + 1}, its last play: ${word(l.end)}${l.how ? ` (${l.how === 'hls' ? "Plex's HLS" : 'the file as it is'})` : ''}${typeof l.code === 'number' ? (l.end === 'box_got_errors' ? `, Core answered it ${l.code}` : `, the box's error ${l.code}`) : ''}${l.why ? `, the firewall: ${FW_WORDS[l.why] ?? 'not known'}` : ''}${typeof l.playedSec === 'number' ? `, played ${Math.round(l.playedSec / 60)} min` : ''}, ${ago(l.at)}`);
    for (const st of l.steps.slice(-50)) out.push(`  ${plain(st)}`);
  });
  // "Test AirPlay": each test's result first, then its steps (the box's own words never: fixed words and numbers).
  (s.probes ?? []).slice(0, 2).forEach((p, n) => {
    out.push(`the AirPlay test ${n + 1} (newest first): ${word(p.end)}, ${ago(p.at)}`);
    for (const r of p.results) for (const l of probeLines(r)) out.push(`  ${plain(l.trim())}`);
    out.push('  its steps:');
    for (const st of p.steps.slice(-120)) out.push(`    ${plain(st)}`);
  });
  return out.join('\n');
}
