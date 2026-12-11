/**
 * The report's section on video by Google Cast (step A): counts, and how the last plays ended with their steps, in the
 * fixed words the manager writes. Never a name, an address, a mark, a handle or a token: devices are "device 1",
 * "device 2" by the order of their last play, and a step in any other shape is not printed.
 */
import type { CastVideo } from './manager.ts';

const plain = (line: string) => (/^[\w\s,.:;()'"\-/+]{1,200}$/.test(line) && !/\d+\.\d+\.\d+\.\d+|[0-9a-f]{12,}/i.test(line) ? line : '(a step in other words, not printed)');
/** What the firewall told about a device that never asked Core for its film. */
const FW_WORDS: Record<string, string> = { firewall_blocks: 'on and keeping Core out', firewall_allows: 'on, letting Core in', firewall_off: 'off', firewall_not_known: 'not known' };
const word = (w: unknown) => (typeof w === 'string' && /^[a-z_ ]{1,30}$/.test(w) ? w.replace(/_/g, ' ') : 'not known');

export function castReport(v: Pick<CastVideo, 'summary'> | null, now = Date.now()): string {
  if (!v) return '(not running)';
  const s = v.summary();
  const ago = (t: number) => `${Math.max(0, Math.round((now - t) / 60_000))} min ago`;
  const out: string[] = [];
  out.push(`${s.running ? `following ${s.running} play(s) now` : 'no play now'}; film addresses open: ${s.handles}`);
  const c = s.counts;
  const ends = Object.entries(c).filter(([k]) => k !== 'plays');
  out.push(`plays since counting: ${c.plays ?? 0}${ends.length ? ` (${ends.map(([k, n]) => `${word(k)} ${n}`).join(', ')})` : ''}`);
  if (s.copyRefused) out.push(`devices given a picture Plex makes, after two copied pictures they did not play: ${s.copyRefused}${typeof s.copyRefusedUntil === 'number' ? `, until ${new Date(s.copyRefusedUntil).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}`);
  (s.following ?? []).forEach((f, n) => {
    out.push(`device ${n + 1}, playing now:`);
    for (const st of f.steps.slice(-50)) out.push(`  ${plain(st)}`);
  });
  s.lasts.slice(0, 3).forEach((l, n) => {
    const how = l.how ? [l.how === 'hls' ? "Plex's HLS" : 'the file as it is', ...(l.subtitles ? ['with the Hebrew subtitles'] : [])].join(', ') : '';
    out.push(`device ${n + 1}, its last play: ${word(l.end)}${how ? ` (${how})` : ''}${typeof l.code === 'number' ? `, Core answered it ${l.code}` : ''}${l.why === 'copy_refused' ? ', the copied picture not played (its next film gets a picture Plex makes)' : l.why ? `, the firewall: ${FW_WORDS[l.why] ?? 'not known'}` : ''}${typeof l.playedSec === 'number' ? `, played ${Math.round(l.playedSec / 60)} min` : ''}, ${ago(l.at)}`);
    for (const st of l.steps.slice(-50)) out.push(`  ${plain(st)}`);
  });
  return out.join('\n');
}
