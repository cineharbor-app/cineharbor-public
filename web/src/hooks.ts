import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { answerOrder } from './answerorder.ts';
import { PLACEHOLDER_MS, pollFlight } from './pollflight.ts';
import { askAgainSoon, STALE_ASK_MS } from './stale.ts';
import * as live from './liveread.ts';
import type { Snapshot, VpnPicture } from './vpnpicture.ts';

/** The page's picture of the VPN (kept by `App`), drawn again whenever it changes. */
export function useVpnPicture(p: VpnPicture): Snapshot {
  return useSyncExternalStore(p.subscribe, p.snapshot);
}

/**
 * Fetches on mount and every `intervalMs` (if given). Keeps the last good value on errors. `apply(d)` shows a
 * value the page got another way (a save's own answer); a poll sent before it cannot overwrite it.
 * One request at a time: a tick is skipped while the look before it is still out (pollflight.ts). `late`: nothing
 * came, neither an answer nor a failure, 8 seconds after the first look — the page then says so in words instead
 * of keeping a placeholder.
 */
export function usePoll<T>(fn: () => Promise<T>, intervalMs?: number, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [late, setLate] = useState(false);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const [tick, setTick] = useState(0);
  // Answers can come back out of order (a slow one overtaken by the next poll): one older than the last
  // applied is dropped, or it would bring back for a moment what was already gone (a cancelled download).
  // Kept across reloads, so `apply` also drops a poll a reload started before it.
  const order = useRef(answerOrder()).current;

  useEffect(() => {
    let alive = true;
    // Its own flight for each run of this effect: a new page (other deps) or a reload always asks at once.
    const flight = pollFlight();
    setLate(false);
    const lateTimer = setTimeout(() => alive && setLate(true), PLACEHOLDER_MS);
    const came = () => {
      clearTimeout(lateTimer);
      setLate(false);
    };
    // An answer Core gave from memory while it asks the engines again (stale.ts): asked again soon, once, so the
    // fresh one shows within seconds and not at the next ordinary look.
    let soon: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      const done = flight.start();
      if (!done) return;
      const fresh = order.send();
      return fnRef
        .current()
        .then(
          (d) => {
            if (!(alive && fresh())) return;
            came();
            setData(d);
            setError(null);
            if (askAgainSoon(d) && !soon) soon = setTimeout(() => ((soon = undefined), load()), STALE_ASK_MS);
          },
          (e) => alive && fresh() && (came(), setError(e)),
        )
        .finally(done);
    };
    load();
    const id = intervalMs ? setInterval(load, intervalMs) : undefined;
    return () => {
      alive = false;
      clearTimeout(lateTimer);
      clearTimeout(soon);
      if (id) clearInterval(id);
    };
  }, [intervalMs, tick, ...deps]);

  return {
    data,
    error,
    late,
    reload: () => setTick((t) => t + 1),
    apply: (d: T) => {
      order.applied();
      setData(d);
      setError(null);
    },
  };
}

/**
 * A read for a card the owner acts on (liveread.ts): at once, every 30 seconds while the page is visible, and after
 * `refresh()` (an action answered) at once and every few seconds for about a minute. Never two reads at once: one
 * asked while a read is out is made right after it. Keeps the last good value on errors. `fn` gets a signal for its
 * request: a read given up on after 30 seconds, or still out when the card leaves the screen, is aborted, not left on
 * its way.
 */
export function useLiveRead<T>(fn: (signal: AbortSignal) => Promise<T>, everyMs = live.LIVE.everyMs) {
  const o = { ...live.LIVE, everyMs };
  const [data, setData] = useState<T | null>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const st = useRef(live.liveStart());
  const alive = useRef(true);
  const out = useRef<{ abort: () => void } | null>(null);
  const read = useRef(() => {});
  read.current = () => {
    const s = st.current;
    if (live.ask(s, Date.now(), o) === 'later') return;
    const at = Date.now();
    live.began(s, at);
    const r = live.readOnce((signal) => fnRef.current(signal), o.giveUpMs);
    out.current = r;
    void r.done
      .then(
        (d) => alive.current && st.current.outAt === at && setData(d),
        () => {},
      )
      .finally(() => {
        if (out.current === r) out.current = null;
        if (live.ended(s, at) && alive.current) read.current();
      });
  };
  useEffect(() => {
    alive.current = true;
    read.current();
    const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
    const id = setInterval(() => live.due(st.current, Date.now(), visible(), o) && read.current(), 1000);
    const back = () => visible() && read.current();
    document.addEventListener('visibilitychange', back);
    return () => {
      alive.current = false;
      out.current?.abort();
      clearInterval(id);
      document.removeEventListener('visibilitychange', back);
    };
  }, []);
  return {
    data,
    refresh: () => {
      live.burst(st.current, Date.now(), o);
      read.current();
    },
  };
}

/**
 * Makes a whole card open its page on a tap anywhere inside it, except on its own buttons, links and fields
 * (they keep their own action) and when the user is selecting text.
 */
export function useCardClick(href: string | null | undefined) {
  const nav = useNavigate();
  if (!href) return {};
  return {
    onClick: (e: React.MouseEvent<HTMLElement>) => {
      const target = e.target as HTMLElement;
      if (target.closest('a,button,input,select,textarea,label,summary,dialog,[role="button"],[role="dialog"]') || e.defaultPrevented) return;
      if (window.getSelection()?.toString()) return;
      if (e.metaKey || e.ctrlKey) window.open(href, '_blank');
      else nav(href);
    },
    style: { cursor: 'pointer' } as const,
  };
}
