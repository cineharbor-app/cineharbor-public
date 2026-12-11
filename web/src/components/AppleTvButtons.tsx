import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import AppleTvRemote from './AppleTvRemote.tsx';
import { PathLine } from './ScreenPath.tsx';
import { offerUndo } from './UndoBar.tsx';
import { tapOrder, type TapFrom } from '../watch.ts';

/** A paired Apple TV as GET /api/appletvs lists it (only what the buttons need). */
export type Box = {
  id: string;
  name: string | null;
  paired: boolean;
  /** The box's power as last said, with when (Core's clock); the sheet says it only while fresh. */
  power?: { at: number; state: 'awake' | 'asleep' | 'unknown' } | null;
  acting?: string | null;
  act?: { at: number; what: string; code: string } | null;
};
/** `offer`: one tap that goes on from a busy box (atv-busy): stop what is on it and play this, or continue this. */
type Said = { tone: 'ok' | 'muted' | 'bad'; text: string; remote?: boolean; openRemote?: boolean; offer?: 'stop' | 'continue' };

/** The Apple TV mark beside a box's name: a small box with a screen above it, drawn in the text's colour. */
export const Mark = () => (
  <svg aria-hidden="true" viewBox="0 0 16 16" className="inline h-3.5 w-3.5 align-[-2px]" fill="none" stroke="currentColor" strokeWidth="1.4">
    <rect x="1.5" y="2" width="13" height="8" rx="1.2" />
    <rect x="4.5" y="11.5" width="7" height="2.5" rx="0.8" />
  </svg>
);

/**
 * "Play on the Apple TV" (A1 to A5), beside the TV buttons on a title's page: one button per paired Apple TV. A tap
 * asks Core to play the title there (waking the box and switching to the chosen profile first, as Open Plex does);
 * the line under the buttons follows the order until Core says how it ended, and never says more than it saw.
 */
export default function AppleTvButtons({ itemKey, q, cls, from }: { itemKey?: string; q?: unknown; cls: string; from: string }) {
  const { boxes, busy, play, lines } = useAppleTvPlay(itemKey, q, true);
  const { t } = useTranslation();
  return (
    <>
      {boxes.map((b, i) => (
        <button key={b.id} data-atv-play={b.id} className={`${cls} whitespace-nowrap border-sky-400/60 text-sky-300 disabled:opacity-50`} disabled={busy} onClick={() => void play(b, false, undefined, { from, row: i })} title={t('atv.play.mark')}>
          <Mark /> <bdi>{b.name ?? t('atv.play.mark')}</bdi>
        </button>
      ))}
      {lines}
    </>
  );
}

/**
 * The Apple TV part of a play, for the buttons above and the watch sheet: the paired boxes (read once `active` is
 * true: the sheet reads them when it opens, not for every row of a list), the play, and the line under the button
 * that follows the order until Core says how it ended, with the Remote where that helps.
 */
export function useAppleTvPlay(itemKey: string | undefined, q: unknown, active: boolean, title?: string, direct: (id: string) => boolean = () => false): { boxes: Box[]; loaded: boolean; now: number | null; busy: boolean; play: (b: Box, fromStart?: boolean, takeOver?: 'stop' | 'continue' | 'replace', tap?: TapFrom) => Promise<void>; lines: ReactNode } {
  const { t, i18n } = useTranslation();
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [coreNow, setCoreNow] = useState<number | null>(null);
  // Core's list was read (whatever it said); until then the boxes are not known.
  const [loaded, setLoaded] = useState(false);
  const [msg, setMsg] = useState<{ id: string; said: Said } | null>(null);
  const [remoteFor, setRemoteFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The play tapped here, for the path's line (screen-path-1).
  const [tapped, setTapped] = useState<{ id: string; at: number } | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (!active) return;
    void fetch('/api/appletvs')
      .then((r) => (r.ok ? (r.json() as Promise<{ boxes: Box[]; now?: number }>) : null))
      .then((l) => {
        if (!live.current) return;
        setLoaded(true);
        if (!l) return;
        const paired = l.boxes.filter((b) => b.paired);
        setBoxes(paired);
        setCoreNow(typeof l.now === 'number' ? l.now : null);
        // The page with Apple TV buttons is shown: Core reads their power once (the power question only).
        if (paired.length) void fetch('/api/appletvs/power', { method: 'POST' }).catch(() => {});
      })
      .catch(() => live.current && setLoaded(true));
  }, [active]);

  // The sheet's "From the start" of the last tap, kept for the tap that goes on from a busy box.
  const lastFromStart = useRef(false);
  /** How Core said the order ended, in the page's words. `direct`: playing directly was shown to work on that box. */
  const ended = (code: string, id: string): Said => {
    // Playing (seen in Plex's sessions on this box): the remote is shown at once.
    if (code === 'playing') return { tone: 'ok', text: title ? t('atv.play.playingTitle', { title: `⁨${title}⁩` }) : t('atv.play.playing'), remote: true, openRemote: true };
    // Play by Plex's Search (atv-search-1): each end says what happened and what to do; the remote where it helps.
    // "Play directly" is named only on a box where it was shown to work (atv-busy: it does not yet on every box).
    if (code === 'other_item_stopped') return { tone: 'bad', text: t(direct(id) ? 'atv.play.other_item_stopped_direct' : 'atv.play.other_item_stopped'), remote: true };
    // Something on the box: one tap goes on, stopping it (another title) or continuing it (this one).
    if (code === 'box_playing') return { tone: 'bad', text: t(direct(id) ? 'atv.play.box_playing_direct' : 'atv.play.box_playing'), remote: true, offer: 'stop' };
    if (code === 'box_paused_same') return { tone: 'muted', text: t('atv.play.box_paused_same'), remote: true, offer: 'continue' };
    if (code === 'search_not_open' || code === 'not_typed' || code === 'no_title' || code === 'not_stopped' || code === 'plex_not_reopened') return { tone: 'bad', text: t(`atv.play.${code}`), remote: code !== 'no_title' };
    if (code === 'search_none' || code === 'show_open') return { tone: 'muted', text: t(`atv.play.${code}`), remote: true, openRemote: code === 'show_open' };
    // A link Plex took but no play of this title seen: Plex did not start it (once it started another): the remote.
    if (code === 'sent_not_seen') return { tone: 'muted', text: t('atv.play.sent_not_seen'), remote: true };
    if (code === 'plex_open_choose') return { tone: 'muted', text: t('atv.play.plex_open_choose'), remote: true };
    // Another title started on the box (CineHarbor sends nothing to stop it: a key could start yet another).
    if (code === 'other_item') return { tone: 'bad', text: t('atv.play.other_item'), remote: true };
    if (code === 'plex_after_switch') return { tone: 'muted', text: t('atv.play.plex_after_switch'), remote: true };
    return { tone: 'bad', text: t(`atv.actFail.${code}`, { defaultValue: t('atv.actFail.x') }) };
  };

  /** Follows the box's order until it has ended: every 1.5 s, three minutes at most (Search takes up to two). `since`: the order's time by Core's clock. */
  const follow = async (id: string, since: number) => {
    const until = Date.now() + 180_000;
    while (live.current && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 1500));
      const l = await fetch('/api/appletvs')
        .then((r) => (r.ok ? (r.json() as Promise<{ boxes: Box[]; now?: number }>) : null))
        .catch(() => null);
      const b = l?.boxes.find((x) => x.id === id);
      if (!b) continue;
      // Ended: no order runs, and the last one is this play (an order's `at` is its start, by Core's clock).
      if (!b.acting && b.act?.what === 'play' && b.act.at >= since) {
        if (!live.current) return;
        const said = ended(b.act.code, id);
        setMsg({ id, said });
        if (said.openRemote) setRemoteFor(id);
        return;
      }
    }
    if (live.current) setMsg({ id, said: { tone: 'muted', text: t('atv.play.noAnswer') } });
  };

  const play = async (b: Box, fromStart = false, takeOver?: 'stop' | 'continue' | 'replace', tap?: TapFrom) => {
    if (busy) return;
    lastFromStart.current = fromStart;
    setBusy(true);
    setRemoteFor(null);
    setMsg({ id: b.id, said: { tone: 'muted', text: t('atv.play.sending') } });
    setTapped({ id: b.id, at: Date.now() });
    try {
      const r = await fetch(`/api/appletvs/${encodeURIComponent(b.id)}/play`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // The tap that asked (Core logs it, plays it once, and refuses one over a minute old); the offer's own tap
        // (take over) is a new tap.
        body: JSON.stringify({ ...(itemKey ? { key: itemKey } : {}), ...(q ? { q } : {}), ...(fromStart ? { fromStart: true } : {}), ...(takeOver ? { takeOver } : {}), order: tapOrder(tap ?? { from: takeOver ? 'offer' : 'unknown' }) }),
      }).catch(() => null);
      const body = (r ? await r.json().catch(() => ({})) : {}) as { error?: string; since?: number; undo?: unknown };
      if (r?.ok) offerUndo(body.undo, b.name ?? t('atv.play.mark'));
      if (!r || (r.status >= 500 && !body.error)) setMsg({ id: b.id, said: { tone: 'bad', text: t('atv.play.noAnswer') } });
      else if (!r.ok) {
        const e = body.error ?? 'x';
        setMsg({ id: b.id, said: { tone: 'bad', text: e === 'busy' || e === 'ask_first' ? t(`atv.play.${e}`) : t(`tvs.err.${e}`, { defaultValue: t('tvs.err.x') }) } });
      } else if (typeof body.since === 'number') await follow(b.id, body.since);
      else setMsg({ id: b.id, said: { tone: 'muted', text: t('atv.play.noAnswer') } });
    } finally {
      setBusy(false);
    }
  };

  const named = (id: string) => boxes.find((b) => b.id === id)?.name ?? t('atv.play.mark');
  const lines = (
    <>
      {/* On its own line under the buttons, as the TV buttons' line. */}
      {msg && boxes.some((b) => b.id === msg.id) && (
        <span data-atv-play-said={msg.id} role="status" className={`basis-full text-xs ${msg.said.tone === 'ok' ? 'text-green-400' : msg.said.tone === 'bad' ? 'text-red-400' : 'text-muted'}`}>
          {/* Both isolated: a sentence that starts with an English word ("Plex …") keeps the colon on its side in Hebrew. */}
          <Mark /> <bdi>{named(msg.id)}</bdi>: <bdi dir={i18n.dir()}>{msg.said.text}</bdi>
          {msg.said.offer && !busy && (
            <>
              {' '}
              <button
                data-atv-play-offer={msg.said.offer}
                className="text-accent underline"
                onClick={() => {
                  const b = boxes.find((x) => x.id === msg.id);
                  if (b) void play(b, lastFromStart.current, msg.said.offer);
                }}
              >
                {msg.said.offer === 'continue' ? t('atv.play.continue') : title ? t('atv.play.stopAndPlay', { title: `\u2068${title}\u2069` }) : t('atv.play.stopAndPlayThis')}
              </button>
            </>
          )}
          {msg.said.remote && remoteFor !== msg.id && (
            <>
              {' '}
              <button data-atv-play-remote className="text-accent underline" onClick={() => setRemoteFor(msg.id)}>
                {t('atv.play.remote')}
              </button>
            </>
          )}
        </span>
      )}
      {tapped && <PathLine device={`atv-${tapped.id}`} since={tapped.at} />}
      {remoteFor && (
        <span className="basis-full">
          <AppleTvRemote id={remoteFor} />
        </span>
      )}
    </>
  );
  return { boxes, loaded, now: coreNow, busy, play, lines };
}
