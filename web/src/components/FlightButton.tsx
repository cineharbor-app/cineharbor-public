import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Sheet, { SheetRow } from './Sheet.tsx';
import {
  ASK_MAX, episodeCode, fits, flightBridge, flightFetch, iso, NEXT_DEFAULT, NEXT_MAX, nextUnwatched, phoneFree, playableFor, playOnPhone, takeOffer, sizeOf, sizeText, type FlightChoice, type FlightItem, type FlightList,
} from '../flight.ts';

type Q = { imdb?: string | null; tmdb?: number | null; tvdb?: number | null; title: string; year?: number | null };
type Mode = 'next' | 'season' | 'pick';

/**
 * "Take on a flight" on a film's or a show's page (docs/STATE-MACHINES.md 12.27). Inside the Android app that can keep
 * copies (`offlineSupported`) it opens a sheet: the film, or for a show the next N not watched (5 to start, + and −), a
 * whole season, or episodes ticked one by one; each with its size (about 0.8 GB an hour) and the phone's free room
 * below. Anywhere else, one quiet line that it needs the app. The sheet asks nothing more: one tap adds, and the
 * "On the phone" page shows the way of each.
 */
/** `beside`: shown in a row next to the Watch button (the film's page): no top margin of its own, the row spaces it. */
export default function FlightButton({ kind, q, beside }: { kind: 'movie' | 'show'; q: Q; beside?: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(0);
  const bridge = flightBridge();
  // The copy of this title on the phone, if any (the owner: play it from here, not through the app's list).
  const [onPhone, setOnPhone] = useState<FlightItem | null>(null);
  const [offer, setOffer] = useState<'take' | 'more' | 'onWay' | 'none'>('take');
  useEffect(() => {
    if (!bridge) return;
    let live = true;
    void flightFetch('/api/offline')
      .then((r) => (r.ok ? (r.json() as Promise<FlightList>) : null))
      .then(
        (l) => {
          if (!live || !l) return;
          setOnPhone(playableFor(l.items, kind, q));
          setOffer(takeOffer(l.items, kind, q));
        },
        () => {},
      );
    return () => {
      live = false;
    };
  }, [kind, q.tmdb, q.title, open]);
  if (!bridge) return <p className={`text-muted text-xs ${beside ? 'basis-full' : 'mt-2'}`} data-flight-needs-app>{t('flight.needsApp')}</p>;
  return (
    <>
      <span className={`${beside ? '' : 'mt-2 '}inline-flex flex-wrap gap-2`}>
        {onPhone && (
          <button className="bg-accent inline-flex items-center gap-2 rounded-lg px-4 py-1.5 text-sm font-medium text-black" data-flight-play-title onClick={() => playOnPhone(bridge, onPhone.id)}>
            <span aria-hidden>▶</span>
            {t('flight.playOnPhone')}
            {onPhone.kind === 'episode' && (
              <bdi dir="ltr" className="text-xs font-normal">
                {episodeCode(onPhone.season, onPhone.episode)}
              </bdi>
            )}
          </button>
        )}
        {offer === 'onWay' && (
          <span className="text-muted self-center text-sm" data-flight-on-way>
            {t('flight.onWay')}
          </span>
        )}
        {(offer === 'take' || offer === 'more') && (
          <button className="border-line inline-flex items-center gap-2 rounded-lg border px-4 py-1.5 text-sm" data-flight-take onClick={() => setOpen((n) => n + 1)}>
            <span aria-hidden>✈</span>
            {t(offer === 'more' ? 'flight.takeMore' : 'flight.take')}
          </button>
        )}
      </span>
      {open > 0 && <FlightSheet key={open} kind={kind} q={q} onClose={() => setOpen(0)} />}
    </>
  );
}

function FlightSheet({ kind, q, onClose }: { kind: 'movie' | 'show'; q: Q; onClose: () => void }) {
  const { t } = useTranslation();
  const [choices, setChoices] = useState<FlightChoice[] | 'loading' | 'none' | 'silent'>('loading');
  const [taken, setTaken] = useState<Set<string>>(new Set());
  const [mode, setMode] = useState<Mode>('next');
  const [n, setN] = useState(NEXT_DEFAULT);
  const [season, setSeason] = useState<number | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [sending, setSending] = useState(false);
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  // What was just added: the sheet keeps showing it as added (not the next ones), and offers no second take.
  const [added, setAdded] = useState<FlightChoice[] | null>(null);
  const [plex, setPlex] = useState<string | null>(null);
  const free = phoneFree(flightBridge());

  useEffect(() => {
    let live = true;
    const qs = new URLSearchParams(Object.entries({ kind, imdb: q.imdb, tmdb: q.tmdb, tvdb: q.tvdb, title: q.title, year: q.year }).filter((e): e is [string, string | number] => e[1] != null && e[1] !== '').map(([k, v]) => [k, String(v)]));
    void fetch(`/api/offline/choices?${qs}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ known: boolean; items?: FlightChoice[] }>) : Promise.reject(new Error(String(r.status)))))
      .then(
        (c) => {
          if (!live) return;
          setChoices(c.known && c.items?.length ? c.items : 'none');
          const seasons = [...new Set((c.items ?? []).map((e) => e.season ?? 0))];
          const firstOpen = (c.items ?? []).find((e) => !e.watched)?.season;
          setSeason(firstOpen ?? seasons[0] ?? null);
        },
        () => live && setChoices('silent'),
      );
    // What this phone has asked already: not counted again.
    void flightFetch('/api/offline')
      .then((r) => (r.ok ? (r.json() as Promise<FlightList>) : null))
      .then((l) => live && l && setTaken(new Set(l.items.map((x) => x.ratingKey))), () => {});
    return () => {
      live = false;
    };
  }, []);

  const all = Array.isArray(choices) ? choices : [];
  const seasons = [...new Set(all.map((e) => e.season ?? 0))].sort((a, b) => a - b);
  const chosen = added ?? (kind === 'movie' ? all : mode === 'next' ? nextUnwatched(all, n, taken) : mode === 'season' ? all.filter((e) => e.season === season) : all.filter((e) => picked.has(e.ratingKey)));
  const fresh = chosen.filter((e) => !taken.has(e.ratingKey));
  const bytes = fresh.reduce((a, e) => a + sizeOf(e.durationSec), 0);
  const room = fits(free, bytes);
  // More than one ask takes (Core refuses it): said plainly, with the number, before anything is sent.
  const tooMany = fresh.length > ASK_MAX;

  const add = async () => {
    if (!fresh.length || sending || tooMany) return;
    setSending(true);
    setSaid(null);
    const r = await flightFetch('/api/offline', { method: 'POST', body: JSON.stringify({ items: fresh.map((e) => ({ kind: e.kind, ratingKey: e.ratingKey })) }) }).catch(() => null);
    setSending(false);
    if (!r?.ok) return setSaid({ ok: false, text: t('flight.addFailed') });
    setAdded(chosen);
    setTaken((s) => new Set([...s, ...fresh.map((e) => e.ratingKey)]));
    setSaid({ ok: true, text: t('flight.added') });
    // On Wi-Fi the app looks at once for what it can copy (nothing yet, but it starts its watch).
    try {
      flightBridge()?.offlineSync();
    } catch {
      /* an app that cannot: it looks by itself */
    }
  };

  const askPlex = async () => {
    const film = all[0];
    if (!film) return;
    setPlex(t('flight.plexAsking'));
    const r = await fetch('/api/offline/plex', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ratingKey: film.ratingKey }) }).catch(() => null);
    const b = (r?.ok ? await r.json().catch(() => null) : null) as { ok?: boolean; pass?: boolean; why?: string } | null;
    setPlex(b?.ok ? t('flight.plexAsked') : b?.why === 'no_pass' ? t('flight.plexNoPass') : b?.why === 'plex_not_connected' ? t('flight.plexNotConnected') : t('flight.plexRefused'));
  };

  const line = (e: FlightChoice, control?: ReactNode) => (
    <div key={e.ratingKey} className="flex items-center gap-2 py-1 text-sm" data-flight-choice>
      {control}
      <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
        {e.kind === 'episode' && (
          <bdi dir="ltr" className="text-muted text-xs">
            {episodeCode(e.season, e.episode)}
          </bdi>
        )}
        <bdi dir="auto">{e.kind === 'movie' ? t('flight.thisFilm') : e.title}</bdi>
        {taken.has(e.ratingKey) && <span className="text-muted text-xs">· {t('flight.already')}</span>}
      </span>
      <span className="text-muted shrink-0 text-xs">{t('flight.about', { size: iso(sizeText(sizeOf(e.durationSec))) })}</span>
    </div>
  );
  const tab = (m: Mode, label: string) => (
    <button key={m} role="radio" aria-checked={mode === m} className={`rounded-full border px-3 py-1 text-xs ${mode === m ? 'border-accent text-accent' : 'border-line text-muted'}`} onClick={() => setMode(m)}>
      {label}
    </button>
  );

  return (
    <Sheet id="flight" title={t('flight.sheetTitle')} onClose={onClose}>
      <li className="space-y-3 px-4 py-3">
        {choices === 'loading' && <p className="text-muted text-sm">{t('flight.loading')}</p>}
        {choices === 'none' && <p className="text-sm">{t('flight.notInPlex')}</p>}
        {choices === 'silent' && <p className="text-sm text-amber-300">{t('flight.plexSilent')}</p>}
        {kind === 'show' && all.length > 0 && (
          <div role="radiogroup" className="flex flex-wrap gap-2">
            {tab('next', t('flight.nextTab'))}
            {tab('season', t('flight.season'))}
            {tab('pick', t('flight.pick'))}
          </div>
        )}
        {kind === 'show' && mode === 'next' && all.length > 0 && (
          <div className="flex items-center gap-3">
            <button className="border-line h-9 w-9 rounded-full border text-lg disabled:opacity-40" aria-label={t('flight.fewer')} disabled={n <= 1} onClick={() => setN((x) => Math.max(1, x - 1))}>
              −
            </button>
            <span className="text-sm">{t('flight.nextN', { n })}</span>
            <button className="border-line h-9 w-9 rounded-full border text-lg disabled:opacity-40" aria-label={t('flight.more')} disabled={n >= NEXT_MAX} onClick={() => setN((x) => Math.min(NEXT_MAX, x + 1))}>
              +
            </button>
          </div>
        )}
        {kind === 'show' && mode === 'next' && all.length > 0 && !chosen.length && <p className="text-muted text-sm">{t('flight.allWatched')}</p>}
        {kind === 'show' && mode === 'season' && (
          <div className="flex flex-wrap gap-2">
            {seasons.map((s) => (
              <button key={s} aria-pressed={season === s} className={`rounded border px-2 py-1 text-xs ${season === s ? 'border-accent text-accent' : 'border-line'}`} onClick={() => setSeason(s)}>
                {t('flight.seasonN', { n: s })}
              </button>
            ))}
          </div>
        )}
        {all.length > 0 && (
          <div className="max-h-[40dvh] overflow-y-auto" data-flight-list>
            {kind === 'show' && mode === 'pick'
              ? seasons.map((s) => (
                  <div key={s}>
                    <p className="text-muted mt-2 text-xs font-medium">{t('flight.seasonN', { n: s })}</p>
                    {all
                      .filter((e) => (e.season ?? 0) === s)
                      .map((e) =>
                        line(
                          e,
                          <input
                            type="checkbox"
                            aria-label={episodeCode(e.season, e.episode)}
                            checked={picked.has(e.ratingKey)}
                            onChange={(ev) =>
                              setPicked((p) => {
                                const x = new Set(p);
                                if (ev.target.checked) x.add(e.ratingKey);
                                else x.delete(e.ratingKey);
                                return x;
                              })
                            }
                          />,
                        ),
                      )}
                  </div>
                ))
              : chosen.map((e) => line(e))}
          </div>
        )}
        {all.length > 0 && !added && fresh.length > 0 && (
          <p className={`text-sm ${room === false ? 'text-amber-300' : 'text-muted'}`} data-flight-room>
            {room === false
              ? t('flight.noRoom', { free: iso(sizeText(free ?? 0)), size: iso(sizeText(bytes)) })
              : free !== null
                ? t('flight.phoneFree', { free: iso(sizeText(free)), size: iso(sizeText(bytes)) })
                : t('flight.phoneFreeUnknown', { size: iso(sizeText(bytes)) })}
          </p>
        )}
        {all.length > 0 && tooMany && (
          <p className="text-sm text-amber-300" data-flight-too-many>
            {t('flight.tooMany', { n: fresh.length, max: ASK_MAX })}
          </p>
        )}
        {all.length > 0 && <p className="text-muted text-xs">{t('flight.wifiOnly')}</p>}
        {all.length > 0 && !added && !fresh.length && (
          <p className="text-muted text-sm" data-flight-all-taken>
            {t('flight.allTaken')}
          </p>
        )}
        {all.length > 0 && !added && fresh.length > 0 && (
          <button className="bg-accent w-full rounded-lg px-4 py-2 text-sm font-medium text-black disabled:opacity-50" disabled={sending || room === false || tooMany} onClick={() => void add()} data-flight-add>
            {sending ? t('flight.adding') : t('flight.add', { n: fresh.length })}
          </button>
        )}
        {said && (
          <p role="status" className={`text-sm ${said.ok ? 'text-green-400' : 'text-red-400'}`}>
            {said.text}
          </p>
        )}
      </li>
      {said?.ok && <SheetRow to="/offline">{t('flight.seeList')}</SheetRow>}
      {kind === 'movie' && all.length > 0 && (
        <li className="border-line border-t px-4 py-3">
          <button className="text-accent text-sm underline-offset-2 hover:underline" onClick={() => void askPlex()} data-flight-plex>
            {t('flight.plexAlso')}
          </button>
          {plex && <p className="text-muted mt-1 text-xs">{plex}</p>}
        </li>
      )}
    </Sheet>
  );
}
