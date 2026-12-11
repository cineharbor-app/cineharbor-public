import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';
import {
  comingLines, copyLine, episodeCode, flightBridge, flightFetch, iso, mobileAllowed, mobileOffer, newSubtitles, onPhone, onPhoneBytes, onTheWay, pageLink, phaseLine, phoneFree, phoneStatus, playOnPhone, readiness, sizeText, UNDO_MS, type FlightItem, type FlightList,
} from '../flight.ts';
import { usePlexOpen } from '../components/plexOpen.tsx';

const readList = async (): Promise<FlightList> => {
  const r = await flightFetch('/api/offline');
  if (!r.ok) throw new Error(String(r.status));
  return (await r.json()) as FlightList;
};

/** Deletes waiting for their Undo: sent once the ten seconds pass (or at once when the page is left). */
type Pending = { ids: string[]; until: number; key: number };

/**
 * "On the phone" (docs/STATE-MACHINES.md 12.27): what was taken on a flight, each with its way in plain words (being
 * prepared on the Mac, waiting for Wi-Fi, on the phone, watched), "Ready for the flight?", the room on the phone and
 * on the Mac's fast disk, and Delete, "Delete what was watched", "Delete all". No question before a delete (the owner
 * dislikes them): the items go from the screen at once, an Undo stays for ten seconds, and only then is Core told.
 */
export default function FlightPage() {
  const { t } = useTranslation();
  const bridge = flightBridge();
  const { data, error, reload } = usePoll(readList, 5_000);
  const [pending, setPending] = useState<Pending | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [plexSaid, setPlexSaid] = useState<Record<string, { text: string; ok: boolean }>>({});
  // The phone's copying now (app 1.9.1): asked of the app every 2 s, so "Copy now" shows what it does within seconds.
  const [status, setStatus] = useState(() => phoneStatus(bridge));
  // The items the owner allowed on mobile data (app 1.9.3), read with the status.
  const [allowed, setAllowed] = useState(() => mobileAllowed(bridge));
  const [tappedAt, setTappedAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!bridge) return;
    let wasRunning = false;
    const id = setInterval(() => {
      const st = phoneStatus(bridge);
      setStatus(st);
      setAllowed(mobileAllowed(bridge));
      setNow(Date.now());
      // A run just ended: Core's list is read now (a copy on the phone shows as such at once).
      if (wasRunning && !st?.running) reload();
      wasRunning = !!st?.running;
    }, 2_000);
    return () => clearInterval(id);
  }, [bridge]);
  const next = useRef(0);
  const pendingRef = useRef<Pending | null>(null);
  pendingRef.current = pending;

  const send = async (p: Pending, keepalive = false) => {
    const results = await Promise.all(p.ids.map((id) => flightFetch(`/api/offline/${id}`, { method: 'DELETE', keepalive }).then((r) => r.ok || r.status === 404, () => false)));
    if (results.some((ok) => !ok)) setSaid(t('flight.deleteFailed'));
    reload();
  };
  // Ten seconds of Undo, then the delete is sent.
  useEffect(() => {
    if (!pending) return;
    const id = setTimeout(() => {
      setPending((p) => (p?.key === pending.key ? null : p));
      void send(pending);
    }, Math.max(0, pending.until - Date.now()));
    return () => clearTimeout(id);
  }, [pending]);
  // Leaving the page within the ten seconds sends them at once (the owner did not undo).
  useEffect(
    () => () => {
      const p = pendingRef.current;
      if (p) void send(p, true);
    },
    [],
  );
  const remove = (ids: string[]) => {
    if (!ids.length) return;
    setSaid(null);
    // A delete before the last one's ten seconds ended: the last one is sent now, this one gets its own Undo.
    if (pending) void send(pending);
    setPending({ ids, until: Date.now() + UNDO_MS, key: ++next.current });
  };

  if (!bridge)
    return (
      <section className="max-w-3xl">
        <h1 className="mb-3 text-2xl font-semibold">{t('flight.page')}</h1>
        <p className="text-muted text-sm" data-flight-needs-app>
          {t('flight.needsApp')}
        </p>
      </section>
    );

  const hidden = new Set(pending?.ids ?? []);
  const items = (data?.items ?? []).filter((x) => !hidden.has(x.id));
  const ready = readiness(items);
  const free = phoneFree(bridge);
  const used = onPhoneBytes(items);

  const retry = async (it: FlightItem) => {
    const r = await flightFetch('/api/offline', { method: 'POST', body: JSON.stringify({ items: [{ kind: it.kind, ratingKey: it.ratingKey }] }) }).catch(() => null);
    if (!r?.ok) setSaid(t('flight.addFailed'));
    reload();
  };
  // Plex's own Downloads: the Mac can only ask Plex to make a small version; the phone's Plex app downloads it only when
  // the owner taps Download there (2 December 2026: nothing showed up in Plex's app). So the answer says that, and
  // offers to open the title in Plex's app.
  const askPlex = async (it: FlightItem) => {
    setPlexSaid((s) => ({ ...s, [it.id]: { text: t('flight.plexAsking'), ok: false } }));
    const r = await fetch('/api/offline/plex', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ratingKey: it.ratingKey }) }).catch(() => null);
    const b = (r?.ok ? await r.json().catch(() => null) : null) as { ok?: boolean; why?: string } | null;
    const text = b?.ok ? t('flight.plexAsked') : b?.why === 'no_pass' ? t('flight.plexNoPass') : b?.why === 'plex_not_connected' ? t('flight.plexNotConnected') : t('flight.plexRefused');
    setPlexSaid((s) => ({ ...s, [it.id]: { text, ok: b?.why !== 'plex_not_connected' } }));
  };
  const call = (f: 'offlineOpen' | 'offlineSync') => {
    try {
      bridge[f]();
      if (f === 'offlineSync') {
        setTappedAt(Date.now());
        setNow(Date.now());
      }
    } catch {
      /* an app that cannot: nothing to do */
    }
  };
  const line = copyLine(status, data?.phone?.lastRun, tappedAt, now);
  // "Copy on mobile data": one tap, the warning is the button's own words (the owner dislikes questions).
  const copyOnMobile = (it: FlightItem) => {
    try {
      if (bridge.offlineCopyOnMobile?.(it.id) === false) setSaid(t('flight.addFailed'));
    } catch {
      /* an app that cannot: the button is not shown there */
    }
    setAllowed(mobileAllowed(bridge));
  };
  const stopMobile = (it: FlightItem) => {
    try {
      bridge.offlineStopMobile?.(it.id);
    } catch {
      /* nothing to stop */
    }
    setAllowed(mobileAllowed(bridge));
  };
  const langs = (l: ('he' | 'en')[]) => l.map((x) => t(`flight.lang.${x}`)).join(', ');

  return (
    <section className="max-w-3xl">
      <h1 className="mb-1 text-2xl font-semibold">{t('flight.page')}</h1>
      <p className="text-muted mb-4 text-sm">{t('flight.pageNote')}</p>

      {error && !data ? <p className="mb-4 text-sm text-amber-300">{t('flight.loadFailed')}</p> : null}
      {data && items.length > 0 && (
        <div className="bg-panel border-line mb-4 space-y-2 rounded-xl border p-4" data-flight-summary>
          <p className={`font-medium ${ready.ready ? (ready.failed ? 'text-amber-300' : 'text-green-400') : ''}`}>{ready.ready ? (ready.failed ? t('flight.readyButFailed', { n: ready.failed }) : `✓ ${t('flight.ready')}`) : t('flight.left', { n: ready.left })}</p>
          {!ready.ready && (ready.preparing > 0 || ready.waitingForWifi > 0) && (
            <p className="text-sm text-sky-300">
              {[ready.preparing > 0 ? t('flight.leftPreparing', { n: ready.preparing }) : null, ready.waitingForWifi > 0 ? t('flight.leftWifi', { n: ready.waitingForWifi }) : null].filter(Boolean).join(' ')}
            </p>
          )}
          <p className="text-muted text-sm">
            {free !== null ? t('flight.phoneRoom', { free: iso(sizeText(free)), used: iso(sizeText(used)) }) : t('flight.phoneRoomUnknown', { used: iso(sizeText(used)) })}
          </p>
          {data.ssd && (data.ssd.connected ? data.ssd.freeBytes != null && <p className="text-muted text-sm">{t('flight.macRoom', { free: iso(sizeText(data.ssd.freeBytes)) })}</p> : <p className="text-sm text-amber-300">{t('flight.macAway')}</p>)}
          <p className="text-muted text-xs">{t('flight.wifiOnly')}</p>
          {line && (
            <p role="status" className="text-sm text-sky-300" data-flight-copy-line>
              {t(line.key, { ...line.values, ...(line.values?.why ? { why: t(String(line.values.why)), at: iso(String(line.values.at)) } : {}) })}
            </p>
          )}
          <div className="flex flex-wrap gap-2 pt-1">
            <button className="border-line rounded-lg border px-3 py-1.5 text-sm" onClick={() => call('offlineOpen')}>
              {t('flight.openApp')}
            </button>
            {ready.waitingForWifi > 0 && (
              <button className="border-line rounded-lg border px-3 py-1.5 text-sm" onClick={() => call('offlineSync')}>
                {t('flight.copyNow')}
              </button>
            )}
            {items.some((x) => x.phase === 'watched') && (
              <button className="border-line rounded-lg border px-3 py-1.5 text-sm" onClick={() => remove(items.filter((x) => x.phase === 'watched').map((x) => x.id))} data-flight-delete-watched>
                {t('flight.deleteWatched')}
              </button>
            )}
            <button className="rounded-lg border border-red-400/40 px-3 py-1.5 text-sm text-red-300" onClick={() => remove(items.map((x) => x.id))} data-flight-delete-all>
              {t('flight.deleteAll')}
            </button>
          </div>
        </div>
      )}
      {said && (
        <p role="status" className="mb-3 text-sm text-red-400">
          {said}
        </p>
      )}
      {data && !items.length && <p className="text-muted text-sm">{t('flight.empty')}</p>}

      <ul className="space-y-3">
        {items.map((it) => {
          const copying = status?.running && status.item === it.id && it.phase === 'prepared';
          const line = copying ? { key: 'flight.copyingItem', values: { p: Math.round((status?.share ?? 0) * 100) } } : phaseLine(it);
          const tone = it.phase === 'on_device' || it.phase === 'watched' ? 'text-green-400' : it.phase === 'failed' ? 'text-red-400' : 'text-sky-300';
          // The poster and the title lead to the title's own page (search subtitles there, and they reach the phone).
          const page = pageLink(it);
          const poster = <img src={it.posterUrl} alt="" loading="lazy" className="h-24 w-16 shrink-0 rounded bg-black/30 object-cover" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} />;
          const name =
            it.kind === 'episode' ? (
                    <>
                      <bdi dir="auto">{it.showTitle ?? ''}</bdi>{' '}
                      <bdi dir="ltr" className="text-muted text-sm font-normal">
                        {episodeCode(it.season, it.episode)}
                      </bdi>
                    </>
                  ) : (
                    <bdi dir="auto">{it.title || '…'}</bdi>
                  );
          return (
            <li key={it.id} className="bg-panel border-line flex gap-3 rounded-xl border p-3" data-flight-item={it.phase}>
              {page ? (
                <Link to={page} className="shrink-0" tabIndex={-1} aria-hidden data-flight-poster-link>
                  {poster}
                </Link>
              ) : (
                poster
              )}
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-medium">
                  {page ? (
                    <Link to={page} className="hover:underline" data-flight-title-link>
                      {name}
                    </Link>
                  ) : (
                    name
                  )}
                </p>
                {it.kind === 'episode' && it.title && (
                  <p className="text-muted text-sm">
                    {page ? (
                      <Link to={page} className="hover:underline">
                        <bdi dir="auto">{it.title}</bdi>
                      </Link>
                    ) : (
                      <bdi dir="auto">{it.title}</bdi>
                    )}
                  </p>
                )}
                <p className={`text-sm ${tone}`}>
                  {t(line.key, line.values)}
                  {it.sizeBytes && (it.phase === 'on_device' || it.phase === 'watched' || it.phase === 'prepared') ? <span className="text-muted"> · {iso(sizeText(it.sizeBytes))}</span> : null}
                </p>
                {it.phase === 'preparing' && (
                  <div className="h-1.5 overflow-hidden rounded bg-white/10" aria-hidden>
                    <div className="bg-accent h-full" style={{ width: `${Math.round(it.progress * 100)}%` }} />
                  </div>
                )}
                {(it.phase === 'asked' || it.phase === 'preparing') && it.held && <p className="text-xs text-amber-300">{t(`flight.held.${it.held}`)}</p>}
                {it.phase === 'prepared' && !allowed.has(it.id) && <p className="text-muted text-xs">{t('flight.wifiOnly')}</p>}
                {(onPhone(it) || it.phase === 'prepared') && (
                  <p className="text-muted text-xs" data-flight-subs>
                    {it.subtitles.length ? t('flight.subtitles', { langs: langs(it.subtitles.map((x) => x.lang)) }) : t('flight.noSubtitles')}
                  </p>
                )}
                {(onPhone(it) || it.phase === 'prepared') &&
                  comingLines(it).map((l) => (
                    <p key={l.key} className={`text-xs ${l.tone === 'warn' ? 'text-amber-300' : 'text-sky-300'}`} data-flight-subs-coming>
                      {t(l.key)}
                    </p>
                  ))}
                {newSubtitles(it, now).length > 0 && (
                  <p className="text-xs text-sky-300" data-flight-new-subs>
                    {t('flight.newSubtitles', { langs: langs(newSubtitles(it, now)) })}
                  </p>
                )}
                {it.phase === 'prepared' && allowed.has(it.id) && (
                  <p className="flex flex-wrap items-center gap-x-3 text-xs text-amber-300" data-flight-mobile-on>
                    {t('flight.copyingOnMobile')}
                    <button className="text-accent text-sm" onClick={() => stopMobile(it)}>
                      {t('flight.stopMobile')}
                    </button>
                  </p>
                )}
                {!allowed.has(it.id) && mobileOffer(it, status, bridge) && (
                  <button className="rounded-lg border border-amber-400/50 px-3 py-1.5 text-start text-sm text-amber-200" onClick={() => copyOnMobile(it)} data-flight-mobile>
                    {t('flight.copyOnMobile', { size: iso(sizeText(it.sizeBytes ?? 0)) })}
                  </button>
                )}
                <div className="flex flex-wrap gap-3 pt-1 text-sm">
                  {onPhone(it) && (
                    <button className="bg-accent rounded-lg px-3 py-1 font-medium text-black" onClick={() => playOnPhone(bridge, it.id)} data-flight-play>
                      ▶ {t('flight.play')}
                    </button>
                  )}
                  {it.phase === 'failed' && (
                    <button className="text-accent" onClick={() => void retry(it)}>
                      {t('flight.retry')}
                    </button>
                  )}
                  <button className="text-red-300" onClick={() => remove([it.id])} data-flight-delete>
                    {t('flight.delete')}
                  </button>
                  {it.phase !== 'watched' && (
                    <button className="text-muted" onClick={() => void askPlex(it)}>
                      {t('flight.plexAlso')}
                    </button>
                  )}
                </div>
                {plexSaid[it.id] && <PlexSaid it={it} said={plexSaid[it.id]} />}
              </div>
            </li>
          );
        })}
      </ul>

      {pending && (
        <div role="status" className="bg-panel border-line fixed inset-x-4 bottom-[calc(var(--bottom-used)+1rem)] z-40 mx-auto flex max-w-md items-center justify-between gap-3 rounded-xl border px-4 py-3 shadow-lg" data-flight-undo>
          <span className="text-sm">{t('flight.deleted', { n: pending.ids.length })}</span>
          <button className="text-accent text-sm font-medium" onClick={() => setPending(null)}>
            {t('flight.undo')}
          </button>
        </div>
      )}
    </section>
  );
}

/** What Plex's own Downloads answered, and a way to open the title in Plex's app (where Download is tapped). */
function PlexSaid({ it, said }: { it: FlightItem; said: { text: string; ok: boolean } }) {
  const { t } = useTranslation();
  const plex = usePlexOpen({ kind: it.kind, key: it.ratingKey });
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <p className="text-muted basis-full">{said.text}</p>
      {said.ok && (
        <button className="text-accent" disabled={plex.busy} onClick={() => void plex.open()}>
          {t('flight.plexOpen')}
        </button>
      )}
      {plex.lines}
    </div>
  );
}

/** Home's row while anything is on its way to the phone (inside the app only), to the "On the phone" page. */
export function FlightHomeRow() {
  const { t } = useTranslation();
  const bridge = flightBridge();
  const { data } = usePoll(() => (bridge ? readList() : Promise.resolve(null)), 30_000);
  const way = (data?.items ?? []).filter(onTheWay);
  if (!bridge || !way.length) return null;
  const preparing = way.find((x) => x.phase === 'preparing');
  const line = preparing ? phaseLine(preparing) : way.some((x) => x.phase === 'prepared') ? { key: 'flight.phase.prepared' } : { key: 'flight.phase.asked' };
  return (
    <Link to="/offline" className="bg-panel border-line mb-3 flex items-center gap-3 rounded-xl border px-4 py-3 text-sm" data-flight-home>
      <span aria-hidden>✈</span>
      <span className="min-w-0 flex-1">
        <span className="font-medium">{t('flight.homeRow', { n: way.length })}</span>
        <span className="text-muted"> · {t(line.key, (line as { values?: Record<string, unknown> }).values)}</span>
      </span>
      <span aria-hidden className="text-muted rtl:rotate-180">›</span>
    </Link>
  );
}
