import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { clock, endKey, tapOrder, type TapFrom } from '../watch.ts';
import { offerUndo } from './UndoBar.tsx';
import { PathLine } from './ScreenPath.tsx';

/** One Cast TV as GET /api/cast says it (core/src/tv/cast/manager.ts `CastView`, and its name from Devices at home). */
export interface CastView {
  /** Plex fixing the title's subtitles before the play (docs 8.20); `off`: this play went with none. */
  subtitles?: 'fixing' | 'done' | 'off' | null;
  name: string | null;
  phase: 'connecting' | 'launching' | 'loading' | 'playing' | null;
  since: number | null;
  how: 'direct' | 'hls' | null;
  positionSec: number | null;
  durationSec: number | null;
  paused: boolean;
  last: { at: number; end: string; code?: number; why?: string } | null;
  /** The model as the TV says it ("Google TV Streamer"), for the sheet's second line. */
  model?: string | null;
  /** What it is (core/src/tv/devices.ts castForm): a tablet, a hub or a phone is named so, not "the TV". */
  form?: string;
}
/** The words that name a device that is its own screen, or null for a TV (or a player plugged into one). */
export const ownForm = (form: string | undefined) => (form === 'tablet' || form === 'display' || form === 'phone' ? form : null);
type Views = Record<string, CastView>;
const post = (path: string, body?: unknown) =>
  fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })
    .then(async (r) => ({ ok: r.ok, b: (await r.json().catch(() => ({}))) as { error?: string; since?: number; undo?: unknown } }))
    .catch(() => null);
const readViews = () =>
  fetch('/api/cast')
    .then((r) => (r.ok ? (r.json() as Promise<{ devices: Views }>) : null))
    .then((x) => x?.devices ?? null)
    .catch(() => null);

/** The Google Cast mark: a screen with the three arcs, drawn in the text's colour. */
export const CastMark = () => (
  <svg aria-hidden="true" viewBox="0 0 16 16" className="inline h-3.5 w-3.5 align-[-2px]" fill="none" stroke="currentColor" strokeWidth="1.4">
    <path d="M2 4.5V3.5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H9" />
    <path d="M2 13.5h.01M2 11a2.5 2.5 0 0 1 2.5 2.5M2 8.5a5 5 0 0 1 5 5" />
  </svg>
);

/**
 * The sheet's "Play on <TV> (Google Cast)": the TVs with Google Cast that Devices at home found (read when the sheet
 * opens), the play from Plex's kept position or from the start, and the line under the button that follows it (every
 * 3 s while it sends or plays) with Stop, until Core says how it ended. No setting up: a Cast TV takes a film from
 * anyone at home.
 */
export function useCast(itemKey: string | undefined, q: unknown, active: boolean): { devices: { id: string; name: string | null; model: string | null }[]; loaded: boolean; play: (id: string, fromStart: boolean, tap?: TapFrom) => Promise<void>; busy: boolean; lines: ReactNode } {
  const { t, i18n } = useTranslation();
  const [views, setViews] = useState<Views | null>(null);
  const [mine, setMine] = useState<{ id: string; since: number | null; said?: string; tone?: 'bad' | 'muted' } | null>(null);
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (!active) return;
    void readViews().then((v) => live.current && setViews(v ?? {}));
  }, [active]);
  // Following the play: while it sends or plays, every 3 s; its end said once.
  useEffect(() => {
    if (!mine || mine.said || mine.since === null) return;
    let stop = false;
    const tick = async () => {
      while (!stop && live.current) {
        await new Promise((r) => setTimeout(r, 3000));
        const v = await readViews();
        if (stop || !live.current || !v) continue;
        setViews(v);
        const d = v[mine.id];
        if (d && !d.phase && d.last && d.last.at >= mine.since! - 2000) {
          const end = d.last.end;
          // A tablet or a hub is named by its kind (backlog item 9): "The tablet could not play the film", not "The TV".
          const k = endKey(end, d.last!.why);
          const own = ownForm(d.form);
          const plain = t(`cast.end.${k}`, { code: d.last!.code ?? '', defaultValue: t('cast.err.x') });
          const said = own ? t(`cast.endOwn.${k}`, { code: d.last!.code ?? '', The: t(`cast.form.${own}.The`), the: t(`cast.form.${own}.the`), on: t(`cast.form.${own}.on`), to: t(`cast.form.${own}.to`), defaultValue: plain }) : plain;
          setMine((m) => (m && m.id === mine.id ? { ...m, said, tone: end === 'ended' || end === 'stopped' || end === 'stopped_on_device' || end === 'paused_too_long' ? 'muted' : 'bad' } : m));
          return;
        }
      }
    };
    void tick();
    return () => {
      stop = true;
    };
  }, [mine?.id, mine?.since, mine?.said]);

  const play = async (id: string, fromStart: boolean, tap?: TapFrom) => {
    if (busy) return;
    setBusy(true);
    setMine({ id, since: null });
    try {
      // The tap that asked (Core logs it, plays it once, and refuses one over a minute old).
      const r = await post(`/api/cast/${encodeURIComponent(id)}/play`, { ...(itemKey ? { key: itemKey } : {}), ...(q ? { q } : {}), from: fromStart ? 'start' : 'kept', order: tapOrder(tap ?? { from: 'unknown' }) });
      if (r?.ok) offerUndo(r.b.undo, views?.[id]?.name ?? 'Google Cast');
      if (!r) setMine({ id, since: null, said: t('cast.err.x'), tone: 'bad' });
      else if (!r.ok) setMine({ id, since: null, said: t(`cast.err.${r.b.error ?? 'x'}`, { defaultValue: t('cast.err.x') }), tone: r.b.error === 'already_playing' ? 'muted' : 'bad' });
      else {
        setMine({ id, since: r.b.since ?? Date.now() });
        setViews((v) => ({ ...(v ?? {}), [id]: { ...(v?.[id] as CastView), phase: 'connecting' } }));
      }
    } finally {
      setBusy(false);
    }
  };
  const stop = async (id: string) => {
    const r = await post(`/api/cast/${encodeURIComponent(id)}/stop`);
    if (!r?.ok && r?.b.error !== 'not_playing') setMine((m) => (m ? { ...m, said: t('cast.err.x'), tone: 'bad' } : m));
  };

  const devices = Object.entries(views ?? {}).map(([id, v]) => ({ id, name: v.name, model: v.model ?? null }));
  const v = mine ? views?.[mine.id] : undefined;
  const nameIso = mine ? `⁨${v?.name ?? 'Google Cast'}⁩` : '';
  const running = mine && !mine.said && !!v?.phase;
  const status = !mine
    ? null
    : mine.said
      ? mine.said
      : !running || v?.phase !== 'playing'
        ? running && v?.subtitles === 'fixing'
          ? t('watch.fixingSubs')
          : t('cast.sending', { name: nameIso })
        : v.positionSec != null && v.durationSec
          ? t(v.paused ? 'cast.pausedAt' : 'cast.playingAt', { name: nameIso, at: clock(v.positionSec * 1000), len: clock(v.durationSec * 1000) })
          : t('cast.playing', { name: nameIso });
  // Played with no subtitle this time (Plex did not fix a gone subtitle file in time): said under the play.
  const shown = status && running && v?.phase === 'playing' && v?.subtitles === 'off' ? `${status} · ${t('watch.noSubsThisTime')}` : status;
  const lines = mine && status && (
    <>
      {mine.since !== null && <PathLine device={`cast-${mine.id}`} since={mine.since} />}
    <span data-cast-said={mine.said ? 'end' : (v?.phase ?? 'connecting')} role="status" className={`basis-full text-xs ${mine.tone === 'bad' ? 'text-red-400' : mine.said ? 'text-muted' : 'text-sky-300'}`}>
      <CastMark /> <bdi dir={i18n.dir()}>{shown}</bdi>
      {running && (
        <>
          {' '}
          <button data-cast-stop className="text-accent underline" onClick={() => void stop(mine.id)}>
            {t('cast.stop')}
          </button>
        </>
      )}
    </span>
    </>
  );
  return { devices, loaded: views !== null, play, busy, lines };
}
