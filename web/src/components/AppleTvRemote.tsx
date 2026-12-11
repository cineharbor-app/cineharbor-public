import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

/** The remote's keys, as Core names them (core/src/tv/appletv/session.ts `REMOTE_KEYS`). */
type Key = 'up' | 'down' | 'left' | 'right' | 'select' | 'menu' | 'home' | 'play_pause';

const base = (id: string) => `/api/appletvs/${encodeURIComponent(id)}/remote`;
const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/**
 * A remote for one paired Apple TV, on its card and in the mini player's sheet. Shown, it asks Core to connect at
 * once (so that the first tap is quick); hidden, put in the background or left, it asks Core to let the box go.
 * One tap is one key: the taps are sent one at a time, in the order tapped, never repeated or held. Core also lets
 * go after a minute without a key, and the next tap connects again.
 *
 * `player`: opened from the mini player, the Plex player that plays. Core then connects only when it is sure this
 * box is that player (W-1), and the remote says so when it is not.
 */
export default function AppleTvRemote({ id, player }: { id: string; player?: string }) {
  const { t } = useTranslation();
  const [msg, setMsg] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(0);
  const [connecting, setConnecting] = useState(false);
  /** The keys not yet answered, one request at a time: a quick second tap cannot overtake the first. */
  const queue = useRef<Promise<void>>(Promise.resolve());
  const failText = (error?: string) => t(`atv.remote.fail.${error ?? 'x'}`, { defaultValue: t('atv.remote.fail.x') });

  useEffect(() => {
    let live = true;
    const open = async () => {
      if (!player) return void fetch(`${base(id)}/open`, { method: 'POST' }).catch(() => {});
      // From the mini player Core answers once it knows the box is the player's (15 s at most).
      setConnecting(true);
      try {
        const r = await fetch(`${base(id)}/open`, json({ player }));
        const b = (await r.json().catch(() => ({}))) as { error?: string };
        if (live) setMsg(r.ok ? null : failText(b.error));
      } catch {
        if (live) setMsg(failText('offline'));
      } finally {
        if (live) setConnecting(false);
      }
    };
    const close = () => navigator.sendBeacon?.(`${base(id)}/close`);
    // A phone that switches to another app often sends no `pagehide`: hidden is let go too, and shown connects again.
    const seen = () => (document.visibilityState === 'hidden' ? close() : void open());
    void open();
    window.addEventListener('pagehide', close);
    document.addEventListener('visibilitychange', seen);
    return () => {
      live = false;
      window.removeEventListener('pagehide', close);
      document.removeEventListener('visibilitychange', seen);
      void fetch(`${base(id)}/close`, { method: 'POST', keepalive: true }).catch(() => {});
    };
  }, [id, player]);

  const send = async (key: Key) => {
    try {
      const r = await fetch(`${base(id)}/key`, json(player ? { key, player } : { key }));
      if (!r.ok) {
        const b = (await r.json().catch(() => ({}))) as { error?: string };
        setMsg(failText(b.error));
      }
    } catch {
      setMsg(failText('offline'));
    } finally {
      setWaiting((n) => n - 1);
    }
  };
  const press = (key: Key) => {
    setMsg(null);
    setWaiting((n) => n + 1);
    queue.current = queue.current.then(() => send(key));
  };

  // 44 px at least for every key: easy to hit on a phone.
  const key = (k: Key, label: string, cls = 'h-12 w-12 text-lg') => (
    <button type="button" data-atv-key={k} aria-label={t(`atv.remote.${k}`)} className={`border-line bg-bg active:bg-line rounded-xl border ${cls}`} onClick={() => press(k)}>
      {label}
    </button>
  );

  return (
    <div data-atv-remote={id} className="flex w-full flex-col items-center gap-3 py-1">
      {/* The arrows keep their sides in Hebrew too: left is the remote's left. */}
      <div dir="ltr" className="grid grid-cols-3 gap-2">
        <span />
        {key('up', '▲')}
        <span />
        {key('left', '◀')}
        {key('select', t('atv.remote.ok'), 'h-12 w-12 text-sm font-semibold')}
        {key('right', '▶')}
        <span />
        {key('down', '▼')}
        <span />
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        {key('menu', t('atv.remote.back'), 'h-11 min-w-[5.5rem] px-3 text-sm')}
        {key('home', t('atv.remote.homeLabel'), 'h-11 min-w-[5.5rem] px-3 text-sm')}
        {key('play_pause', t('atv.remote.playPause'), 'h-11 min-w-[5.5rem] px-3 text-sm')}
      </div>
      {/* One slot of a fixed height under the keys for whatever is said now (a failure, "Sending…", or the note): the
          sheet stands on the bottom of the screen, so a line that came and went moved every key up and back at each tap. */}
      <div data-atv-remote-slot className="flex min-h-[4rem] w-full items-start justify-center text-center text-xs leading-4">
        {msg ? (
          <p data-atv-remote-msg role="status" className="text-amber-300">
            {msg}
          </p>
        ) : connecting || waiting > 0 ? (
          <p className="text-muted">⏳ {t(connecting ? 'atv.remote.connecting' : 'atv.remote.sending')}</p>
        ) : (
          <p className="text-muted">{t('atv.remote.note')}</p>
        )}
      </div>
    </div>
  );
}
