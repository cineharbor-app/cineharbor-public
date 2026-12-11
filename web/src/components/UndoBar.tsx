import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { undoEndKeys, type UndoEnd } from '../watch.ts';
import { Named, NAME_MARK } from './Av1Note.tsx';

/**
 * "Playing on <TV> · Undo" for 10 seconds after a play was sent to a device (Core: tv/undo.ts). The play starts at once,
 * with no question before it (the owner's choice); a tap sent to the wrong room's TV is taken back here: the play
 * stopped, the TV turned off again if the play turned it on, and Plex's place for the title put back as it was.
 */
type Offer = { id: string; ms: number; name: string; key: number };
let push: ((o: Offer) => void) | null = null;
let next = 0;

/** Shows the bar for a play Core answered with `undo: { id, ms }`. */
export function offerUndo(u: unknown, name: string) {
  const o = u as { id?: unknown; ms?: unknown } | null | undefined;
  if (!o || typeof o.id !== 'string' || typeof o.ms !== 'number') return;
  push?.({ id: o.id, ms: Math.min(o.ms, 10_000), name, key: ++next });
}

type Said = { tone: 'busy' | 'done' | 'bad'; text: string };

/** Put once on the page (in the layout). */
export function UndoBar() {
  const { t } = useTranslation();
  const [offer, setOffer] = useState<Offer | null>(null);
  const [said, setSaid] = useState<Said | null>(null);
  const [left, setLeft] = useState(0);
  useEffect(() => {
    push = (o) => {
      setSaid(null);
      setOffer(o);
    };
    return () => {
      push = null;
    };
  }, []);
  // The offer lasts its 10 seconds by this device's clock; once Undo is tapped, the bar follows it to its end.
  useEffect(() => {
    if (!offer || said) return;
    const end = Date.now() + offer.ms;
    setLeft(Math.ceil(offer.ms / 1000));
    const id = setInterval(() => {
      const ms = end - Date.now();
      if (ms <= 0) setOffer((o) => (o?.key === offer.key ? null : o));
      else setLeft(Math.ceil(ms / 1000));
    }, 250);
    return () => clearInterval(id);
  }, [offer, said]);
  // An ended Undo is said for 8 seconds.
  useEffect(() => {
    if (!said || said.tone === 'busy') return;
    const id = setTimeout(() => {
      setSaid(null);
      setOffer(null);
    }, 8000);
    return () => clearTimeout(id);
  }, [said]);

  const undo = async () => {
    if (!offer || said) return;
    const mine = offer;
    setSaid({ tone: 'busy', text: t('undo.undoing') });
    const r = await fetch('/api/play/undo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: mine.id }) }).catch(() => null);
    const b = (r ? await r.json().catch(() => ({})) : {}) as { error?: string; phase?: string; end?: UndoEnd };
    if (!r?.ok) return setSaid({ tone: 'bad', text: b.error === 'too_late' ? t('undo.tooLate') : t('undo.failed') });
    // Stopping a TV still turning on waits for it: up to about three minutes, asked every 2 seconds.
    let end = b.end;
    const until = Date.now() + 240_000;
    while (!end && Date.now() < until) {
      await new Promise((res) => setTimeout(res, 2000));
      const v = await fetch(`/api/play/undo/${mine.id}`)
        .then((x) => (x.ok ? (x.json() as Promise<{ phase: string; end?: UndoEnd }>) : null))
        .catch(() => null);
      if (v?.end) end = v.end;
    }
    if (!end) return setSaid({ tone: 'bad', text: t('undo.failed') });
    const keys = undoEndKeys(end);
    setSaid({ tone: end.stopped === 'yes' || end.stopped === 'nothing_playing' || end.stopped === 'newer_play' ? 'done' : 'bad', text: keys.map((k) => t(k)).join(' ') });
  };

  if (!offer) return null;
  return (
    // Where the toasts are: above what is used at the bottom (the bar, the mini player), 16 px from each side.
    <div
      role="status"
      data-undo-bar
      style={{ bottom: 'max(6rem, calc(var(--bottom-used) + 1rem))' }}
      className={`fixed inset-x-4 z-50 mx-auto flex max-w-md items-center gap-3 rounded-xl border px-4 py-2 text-sm shadow-lg shadow-black/60 ${said?.tone === 'bad' ? 'border-red-500/60 bg-[#1a0f12] text-red-100' : 'border-line bg-panel text-white'}`}
    >
      <span className="min-w-0 flex-1">
        {said ? (
          said.text
        ) : (
          <>
            {/* The TV's own name kept apart from the words around it (a Latin name inside Hebrew). */}
            📺 <Named text={t('undo.playing', { tv: NAME_MARK })} name={offer.name} /> ·
          </>
        )}
      </span>
      {!said && (
        <>
          <span className="text-muted tabular-nums text-xs" dir="ltr">
            {left}
          </span>
          <button data-undo className="text-accent min-h-11 shrink-0 px-2 font-semibold" onClick={() => void undo()}>
            {t('undo.undo')}
          </button>
        </>
      )}
    </div>
  );
}
