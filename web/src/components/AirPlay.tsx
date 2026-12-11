import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { askConfirm } from './ConfirmDialog.tsx';
import { Mark } from './AppleTvButtons.tsx';
import { clock, endKey, tapOrder, type TapFrom } from '../watch.ts';
import { offerUndo } from './UndoBar.tsx';
import { PathLine } from './ScreenPath.tsx';
import { DismissButton, useOutcomes } from './Outcome.tsx';

/** One Apple TV as GET /api/airplay says it (core/src/tv/airplay/manager.ts `AirPlayView`). */
export interface AirView {
  /** Plex fixing the title's subtitles before the play (docs 8.20); `off`: this play went with none. */
  subtitles?: 'fixing' | 'done' | 'off' | null;
  /** The box's name as it says it now; null: not answering. */
  name: string | null;
  paired: 'pin' | 'transient' | null;
  phase: 'pairing' | 'sending' | 'playing' | 'probing' | null;
  since: number | null;
  code: boolean;
  until: number | null;
  how: 'direct' | 'hls' | null;
  positionSec: number | null;
  durationSec: number | null;
  paused: boolean;
  last: { at: number; end: string; code?: number; why?: string } | null;
  lastPair: { at: number; end: string } | null;
  /** The way a film starts with on this box (kept by a film or a test); null: the usual order. */
  way?: 'v2' | 'v1' | 'queue' | null;
  /** A film was seen playing on this box directly and ended there: the way is known to work on it. */
  proven?: boolean;
  /** The last "Test AirPlay": its end and each test's outcome (core: manager.ts `probe`). */
  probe?: { at: number; end: string; known?: true; results: { test: string; outcome: string; play?: number; asked: number; errorCode?: number; infoStatus?: number }[] } | null;
}
type Views = Record<string, AirView>;
const post = (path: string, body?: unknown) =>
  fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })
    .then(async (r) => ({ ok: r.ok, status: r.status, b: (await r.json().catch(() => ({}))) as { error?: string; since?: number; undo?: unknown } }))
    .catch(() => null);
const readViews = () =>
  fetch('/api/airplay')
    .then((r) => (r.ok ? (r.json() as Promise<{ boxes: Views }>) : null))
    .then((x) => x?.boxes ?? null)
    .catch(() => null);

/**
 * Settings → TVs → Apple TV, on a box's card: playing directly on it (AirPlay, step A). "Set up" asks the box: one
 * that lets anyone at home play needs no code; else its TV shows four digits, typed here. Then the watch sheet
 * offers "Play on <box> directly". `views` is the card's one read of GET /api/airplay.
 */
export function AirPlayPart({ id, name, found, view, refresh }: { id: string; name: string; found: boolean; view: AirView | undefined; refresh: () => void }) {
  const { t } = useTranslation();
  const [digits, setDigits] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [tapped, setTapped] = useState(0);
  const sending = useRef(false);
  const v = view;
  const pairing = v?.phase === 'pairing';
  // The last test and the last setup: shown for a day, or until the owner hides them (kept by Core, for every device).
  const outcomes = useOutcomes();
  const start = async () => {
    setMsg(null);
    setDigits('');
    const r = await post(`/api/airplay/${id}/pair`);
    if (!r?.ok) setMsg(t(`air.err.${r?.b.error ?? 'x'}`, { defaultValue: t('air.err.x') }));
    else setTapped(Date.now());
    refresh();
  };
  const send = async () => {
    if (digits.length !== 4 || sending.current) return;
    sending.current = true;
    setMsg(null);
    const r = await post(`/api/airplay/${id}/code`, { code: digits });
    sending.current = false;
    if (!r?.ok) setMsg(t(`air.err.${r?.b.error ?? 'x'}`, { defaultValue: t('air.err.x') }));
    refresh();
  };
  // "Test AirPlay": a few short test plays on the TV, about two minutes in all; the card shows each one's result.
  const probe = async (all = false) => {
    setMsg(null);
    const r = await post(`/api/airplay/${id}/probe`, all ? { all: true } : {});
    if (!r?.ok) setMsg(t(`air.err.${r?.b.error ?? 'x'}`, { defaultValue: t('air.err.x') }));
    refresh();
  };
  const forget = async () => {
    if (!(await askConfirm(t('air.forgetConfirm', { name: `⁨${name}⁩` }), { danger: true, yes: t('air.forgetYes') }))) return;
    const r = await post(`/api/airplay/${id}/forget`);
    if (!r?.ok) setMsg(t(`air.err.${r?.b.error ?? 'x'}`, { defaultValue: t('air.err.x') }));
    refresh();
  };
  // The end of a setup is said once it is newer than this page's tap (or the last one, when nothing was tapped here).
  // Tapped here: said as the answer to the tap. Not tapped here: a past outcome, for a day or until hidden.
  const ended = !pairing && v?.lastPair && (tapped ? v.lastPair.at >= tapped - 5000 : outcomes.shown(`air-pair:${id}`, v.lastPair.at)) ? v.lastPair.end : null;
  const probeShown = v?.phase !== 'probing' && !!v?.probe && outcomes.shown(`air-probe:${id}`, v.probe.at);
  return (
    <span data-air-part={v?.paired ? 'paired' : pairing ? 'pairing' : 'not-paired'} className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <span className="font-medium">
        <bdi>{t('air.title')}</bdi>
      </span>
      {v?.paired ? <span className="text-green-400">{v.paired === 'transient' ? t('air.pairedOpen') : t('air.paired')}</span> : <span className="text-muted">{t('air.notPaired')}</span>}
      {!pairing && found && (
        <button data-air-pair className={v?.paired ? 'text-muted underline' : 'border-line rounded-lg border px-2 py-0.5'} onClick={() => void start()}>
          {v?.paired ? t('air.pairAgain') : t('air.pair')}
        </button>
      )}
      {!pairing && found && v?.paired && v.phase !== 'probing' && !v.phase && (
        <button data-air-probe className="text-muted underline" onClick={() => void probe()}>
          {t('air.probe.button')}
        </button>
      )}
      {!pairing && v?.paired && (
        <button data-air-forget className="text-muted underline" onClick={() => void forget()}>
          {t('air.forget')}
        </button>
      )}
      {pairing && !v?.code && <span className="text-muted w-full">⏳ {t('air.asking')}</span>}
      {pairing && v?.code && (
        <span className="flex w-full flex-wrap items-center gap-2" data-air-code>
          <label className="flex items-center gap-2">
            <span>{t('air.code')}</span>
            <input
              data-air-digits
              dir="ltr"
              inputMode="numeric"
              autoComplete="one-time-code"
              className="bg-bg border-line w-20 rounded-lg border px-2 py-1 text-center tracking-widest"
              value={digits}
              onChange={(e) => setDigits(e.target.value.replace(/\D/g, '').slice(0, 4))}
              onKeyDown={(e) => e.key === 'Enter' && void send()}
            />
          </label>
          <button data-air-send className="bg-accent rounded-lg px-3 py-1 font-medium text-black disabled:opacity-50" disabled={digits.length !== 4} onClick={() => void send()}>
            {t('air.send')}
          </button>
          <button className="text-muted underline" onClick={() => void post(`/api/airplay/${id}/cancel`).then(refresh)}>
            {t('air.cancel')}
          </button>
        </span>
      )}
      {v?.phase === 'probing' && (
        <span data-air-probing role="status" className="w-full text-sky-300">
          ⏳ {t('air.probe.running')}{' '}
          <button className="text-accent underline" onClick={() => void post(`/api/airplay/${id}/stop`).then(refresh)}>
            {t('air.stop')}
          </button>
        </span>
      )}
      {probeShown && v?.probe && (
        <span data-air-probe-end={v.probe.end} role="status" className="flex w-full flex-col gap-0.5">
          <span className="flex items-start gap-1">
            <span className="text-muted min-w-0 flex-1">{t(`air.probe.end.${v.probe.end}`, { defaultValue: t('air.err.x') })}</span>
            <DismissButton what={`air-probe:${id}`} onDismiss={() => outcomes.dismiss(`air-probe:${id}`, v.probe!.at)} />
          </span>
          {v.probe.results.map((r) => (
            <span key={r.test} data-air-probe-test={r.test} className={r.outcome === 'played' ? 'text-green-400' : r.outcome === 'skipped' || r.outcome === 'stopped' ? 'text-muted' : 'text-amber-300'}>
              {t(`air.probe.test.${r.test}`, { defaultValue: r.test })}: {t(`air.probe.outcome.${r.outcome}`, { defaultValue: r.outcome })}
            </span>
          ))}
          {v.probe.known && <span data-air-probe-known className="text-muted">{t('air.probe.known')}</span>}
          {v.probe.end === 'done' && (
            // What Core will really do first on this box (the way kept), once a film of the Mac played by address or by
            // the play queue; else, a report helps find why.
            <span data-air-probe-works={!v.probe.results.some((r) => (r.test === 'address' || r.test === 'queue') && r.outcome === 'played') ? 'none' : v.way === 'queue' ? 'queue' : 'usual'} className={v.probe.results.some((r) => (r.test === 'address' || r.test === 'queue') && r.outcome === 'played') ? 'text-green-400' : 'text-muted'}>
              {!v.probe.results.some((r) => (r.test === 'address' || r.test === 'queue') && r.outcome === 'played') ? t('air.probe.report') : v.way === 'queue' ? t('air.probe.worksQueue') : t('air.probe.worksUsual')}
            </span>
          )}
        </span>
      )}
      {/* A box whose way is known is tested by that way only: the full test stays one tap away, also once its result is hidden. */}
      {v?.probe && v.way && found && !v.phase && (
        <button data-air-probe-all className="text-muted self-start underline" onClick={() => void probe(true)}>
          {t('air.probe.again')}
        </button>
      )}
      {ended && (
        <span data-air-pair-end={ended} role="status" className={`flex w-full items-start gap-1 ${ended === 'paired' || ended === 'paired_open' ? 'text-green-400' : 'text-amber-300'}`}>
          <span className="min-w-0 flex-1">{t(`air.pairEnd.${ended}`, { defaultValue: t('air.err.x') })}</span>
          {!tapped && v?.lastPair && <DismissButton what={`air-pair:${id}`} onDismiss={() => outcomes.dismiss(`air-pair:${id}`, v.lastPair!.at)} />}
        </span>
      )}
      {msg && (
        <span role="status" className="w-full text-red-400">
          {msg}
        </span>
      )}
    </span>
  );
}

/** The card's read of GET /api/airplay, again whenever `tick` changes (the card polls). */
export function useAirViews(tick: unknown): Views {
  const [views, setViews] = useState<Views>({});
  useEffect(() => {
    let live = true;
    void readViews().then((v) => live && v && setViews(v));
    return () => {
      live = false;
    };
  }, [tick]);
  return views;
}

/**
 * The sheet's "Play on <box> directly" (AirPlay): the Apple TVs set up for it (read when the sheet opens), the play
 * from Plex's kept position or from the start, and the line under the button that follows it (every 3 s while it
 * sends or plays) with Stop, until Core says how it ended.
 */
export function useAirPlay(itemKey: string | undefined, q: unknown, active: boolean): { boxes: { id: string; name: string | null; proven: boolean }[]; loaded: boolean; play: (id: string, fromStart: boolean, tap?: TapFrom) => Promise<void>; busy: boolean; lines: ReactNode } {
  const { t, i18n } = useTranslation();
  const [views, setViews] = useState<Views | null>(null);
  const [mine, setMine] = useState<{ id: string; since: number | null; said?: string; tone?: 'bad' | 'muted' | 'ok' } | null>(null);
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
        const b = v[mine.id];
        if (b && !b.phase && b.last && b.last.at >= mine.since! - 2000) {
          const end = b.last.end;
          setMine((m) => (m && m.id === mine.id ? { ...m, said: t(`air.end.${endKey(end, b.last!.why)}`, { code: b.last!.code ?? '', defaultValue: t('air.err.x') }), tone: end === 'ended' || end === 'stopped' || end === 'paused_too_long' ? 'muted' : 'bad' } : m));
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
    setMine({ id, since: null, said: undefined });
    try {
      // The tap that asked (Core logs it, plays it once, and refuses one over a minute old).
      const r = await post(`/api/airplay/${encodeURIComponent(id)}/play`, { ...(itemKey ? { key: itemKey } : {}), ...(q ? { q } : {}), from: fromStart ? 'start' : 'kept', order: tapOrder(tap ?? { from: 'unknown' }) });
      if (r?.ok) offerUndo(r.b.undo, views?.[id]?.name ?? t('atv.play.mark'));
      if (!r) setMine({ id, since: null, said: t('air.err.x'), tone: 'bad' });
      else if (!r.ok) setMine({ id, since: null, said: t(`air.err.${r.b.error ?? 'x'}`, { defaultValue: t('air.err.x') }), tone: r.b.error === 'already_playing' ? 'muted' : 'bad' });
      else {
        setMine({ id, since: r.b.since ?? Date.now() });
        setViews((v) => ({ ...(v ?? {}), [id]: { ...(v?.[id] as AirView), phase: 'sending' } }));
      }
    } finally {
      setBusy(false);
    }
  };
  const stop = async (id: string) => {
    const r = await post(`/api/airplay/${encodeURIComponent(id)}/stop`);
    if (!r?.ok && r?.b.error !== 'not_playing') setMine((m) => (m ? { ...m, said: t('air.err.x'), tone: 'bad' } : m));
  };

  const names = (id: string) => views?.[id]?.name ?? null;
  const boxes = Object.entries(views ?? {})
    .filter(([, v]) => v.paired)
    .map(([id, v]) => ({ id, name: v.name, proven: !!v.proven }));
  const v = mine ? views?.[mine.id] : undefined;
  const name = mine ? (names(mine.id) ?? 'Apple TV') : '';
  const nameIso = `⁨${name}⁩`;
  const running = mine && !mine.said && v?.phase && v.phase !== 'pairing';
  const status = !mine
    ? null
    : mine.said
      ? mine.said
      : !running || v?.phase === 'sending'
        ? running && v?.subtitles === 'fixing'
          ? t('watch.fixingSubs')
          : t('air.sending', { name: nameIso })
        : v?.positionSec != null && v.durationSec
          ? t(v.paused ? 'air.pausedAt' : 'air.playingAt', { name: nameIso, at: clock(v.positionSec * 1000), len: clock(v.durationSec * 1000) })
          : t('air.playing', { name: nameIso });
  // Played with no subtitle this time (Plex did not fix a gone subtitle file in time): said under the play.
  const shown = status && running && v?.phase === 'playing' && v?.subtitles === 'off' ? `${status} · ${t('watch.noSubsThisTime')}` : status;
  const lines = mine && status && (
    <>
      {mine.since !== null && <PathLine device={`atv-${mine.id}`} since={mine.since} />}
    <span data-air-said={mine.said ? 'end' : (v?.phase ?? 'sending')} role="status" className={`basis-full text-xs ${mine.tone === 'bad' ? 'text-red-400' : mine.said ? 'text-muted' : 'text-sky-300'}`}>
      <Mark /> <bdi dir={i18n.dir()}>{shown}</bdi>
      {running && (
        <>
          {' '}
          <button data-air-stop className="text-accent underline" onClick={() => void stop(mine.id)}>
            {t('air.stop')}
          </button>
        </>
      )}
    </span>
    </>
  );
  return { boxes, loaded: views !== null, play, busy, lines };
}
