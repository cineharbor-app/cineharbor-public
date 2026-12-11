import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Sheet, { SheetRow } from './Sheet.tsx';
import { useTvPlay, type PlayQuery } from './TvButtons.tsx';
import { Mark, useAppleTvPlay } from './AppleTvButtons.tsx';
import { useAirPlay } from './AirPlay.tsx';
import { CastMark, useCast } from './Cast.tsx';
import { infuseLink, usePlexOpen, type PlexQ } from './plexOpen.tsx';
import { openPlayer, useNowPlaying } from '../nowplaying.ts';
import { clock, lastPlace, orderPlaces, rememberPlace, watchLabel, type Place } from '../watch.ts';

/** The ways a title is played from the sheet, each with its own line under the button. */
type Way = 'plex' | 'tv' | 'atv' | 'air' | 'cast';
const wayOf = (p: Place): Way => (p === 'plex' || p === 'infuse' ? 'plex' : p.startsWith('tv:') ? 'tv' : p.startsWith('air:') ? 'air' : p.startsWith('cast:') ? 'cast' : 'atv');
/** A line of an attempt is said this long at most. */
const LINE_MS = 10 * 60_000;

/** How fresh an Apple TV's power must be (by Core's clock) for the sheet to say it: the Apple TV card's own rule. */
const POWER_FRESH_MS = 5 * 60_000;

/**
 * The one watch button of a title (a film's page, an episode row, a "Recently watched" card), in place of a row of
 * buttons per place (docs/STATE-MACHINES.md 12.x "Watch button"). Its words say what a tap does: "▶ Watch", "▶ Continue
 * from 41:15" where Plex has a position, or "Playing now on <TV> — remote" for a title that plays (the tap then opens
 * the mini player's controls for that TV, not a new play). Otherwise the tap opens the sheet "Where to watch?": Plex
 * on this device first, then each TV and each paired Apple TV, in a fixed order (the place used last only marked
 * "· last", never moved up); with a position, one switch at
 * the top, "From 41:15 / From the start". Each place does exactly what its own button did (the same requests, lines
 * and Remote offer, which stay under this button).
 */
export default function WatchButton({
  q,
  offsetMs = null,
  positionKnown = true,
  refreshPosition,
  playing = null,
  check = false,
  from,
}: {
  /** The title: by its Plex key ("Recently watched"), or by its details. */
  q: PlexQ;
  /** Where Plex says it was stopped (null: from the start, or not known yet). */
  offsetMs?: number | null;
  /** False: the page could not tell yet (no index of Plex built); the sheet's open asks with the read allowed. */
  positionKnown?: boolean;
  refreshPosition?: () => Promise<number | null>;
  /** It plays now on this TV (`player`: the mini player's id for it, null when not known). */
  playing?: { player: string | null; name: string } | null;
  /** On a title's own page: the quiet AV1 line before any tap. */
  check?: boolean;
  /** The page the button is on, for the log of play orders (Core: tv/playorders.ts): `recentlyWatched`, `moviePage`, `episodeRow`. */
  from: string;
}) {
  const { t, i18n } = useTranslation();
  const itemKey = q.key;
  const playQ: PlayQuery | undefined = q.key ? undefined : { kind: q.kind, imdb: q.imdb, tmdb: q.tmdb, tvdb: q.tvdb, season: q.season, episode: q.episode, title: q.title, year: q.year };
  const [open, setOpen] = useState(0);
  // When the sheet opened: a play order says how long after it the row was tapped.
  const [openedAt, setOpenedAt] = useState(0);
  const [opened, setOpened] = useState(false);
  const [fromStart, setFromStart] = useState(false);
  const [asked, setAsked] = useState<number | null>(null);
  // The order of the rows as the sheet was shown: a row that arrives later (an Apple TV read at the opening) goes
  // below them, so nothing moves under the finger (the place used last included).
  const [frozen, setFrozen] = useState<Place[] | null>(null);
  const tv = useTvPlay(itemKey, playQ, check);
  const atv = useAppleTvPlay(itemKey, playQ ? { ...playQ, tmdb: playQ.tmdb ? String(playQ.tmdb) : undefined, tvdb: playQ.tvdb ? String(playQ.tvdb) : undefined, imdb: playQ.imdb ?? undefined } : undefined, opened, q.title, /* "Play directly" named only where it worked */ (id) => air.boxes.some((a) => a.id === id && a.proven));
  // The same title for "Play on <box> directly" (AirPlay): Core finds it in Plex as for the Apple TV's Plex way.
  const air = useAirPlay(itemKey, playQ ? { ...playQ, tmdb: playQ.tmdb ? String(playQ.tmdb) : undefined, tvdb: playQ.tvdb ? String(playQ.tvdb) : undefined, imdb: playQ.imdb ?? undefined } : undefined, opened);
  // "Play on <TV> (Google Cast)": the TVs with Google Cast at home, the same title.
  const cast = useCast(itemKey, playQ ? { ...playQ, tmdb: playQ.tmdb ? String(playQ.tmdb) : undefined, tvdb: playQ.tvdb ? String(playQ.tvdb) : undefined, imdb: playQ.imdb ?? undefined } : undefined, opened);
  const plex = usePlexOpen(q);
  const at = offsetMs ?? asked;
  // One place, one story (the owner saw three lines at once under one button, 0.9.283): the latest attempt's line
  // only, for 10 minutes at most; and while the title plays somewhere, only the block that says where, with its
  // position and Stop (its play's own line would say the same again).
  const [attempt, setAttempt] = useState<{ way: Way; at: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const live = useNowPlaying().find((x) => playing && x.player === playing.player) ?? null;
  useEffect(() => {
    if (!attempt && !live) return;
    const id = setInterval(() => setNow(Date.now()), live ? 1000 : 30_000);
    return () => clearInterval(id);
  }, [attempt, live]);
  const [stopping, setStopping] = useState<'sending' | string | null>(null);
  const stopIt = async () => {
    if (!playing) return;
    setStopping('sending');
    const r = await fetch('/api/tvs/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ player: playing.player, action: 'stop', key: live?.ratingKey, ...(live?.via === 'atv' && live.appleTv ? { box: live.appleTv } : {}) }) }).catch(() => null);
    const b = (r ? await r.json().catch(() => ({})) : {}) as { error?: string };
    setStopping(r?.ok ? null : (b.error ?? 'noAnswer'));
  };
  const label = watchLabel({ playingOn: playing?.name ?? null, offsetMs: at });
  const busy = tv.busy || atv.busy || plex.busy || air.busy || cast.busy;
  const infuse = infuseLink(q);

  const show = () => {
    if (playing) return openPlayer(playing.player);
    setFrozen(offered);
    setOpenedAt(Date.now());
    setFromStart(false);
    setOpened(true);
    setOpen((n) => n + 1);
    // The page could not tell where it was stopped (no index of Plex yet): asked now, with the read allowed.
    if (!positionKnown && refreshPosition) void refreshPosition().then((x) => setAsked(x), () => {});
  };

  // Each Apple TV set up to play directly (AirPlay) has that row right under its Plex row ("beside the Plex way").
  // The order is fixed: Plex on this device first, the place used last only marked (watch.ts orderPlaces).
  const offered: Place[] = orderPlaces([...(['plex'] as Place[]), ...(infuse ? (['infuse'] as Place[]) : []), ...tv.usable.map((x) => `tv:${x.id}` as Place), ...atv.boxes.flatMap((b) => [`atv:${b.id}` as Place, ...(air.boxes.some((a) => a.id === b.id) ? [`air:${b.id}` as Place] : [])]), ...air.boxes.filter((a) => !atv.boxes.some((b) => b.id === a.id)).map((a) => `air:${a.id}` as Place), ...cast.devices.map((c) => `cast:${c.id}` as Place)]);
  const places: Place[] = frozen ? [...frozen.filter((p) => offered.includes(p)), ...offered.filter((p) => !frozen.includes(p))] : offered;
  const last = lastPlace();
  const fresh = (b: (typeof atv.boxes)[number]) => !!b.power && atv.now != null && atv.now - b.power.at < POWER_FRESH_MS;
  /** Who asked, for the play order: this page, the row's place in the sheet, whether it is the place used last. */
  const tapOf = (p: Place) => ({ from, row: places.indexOf(p), last: p === last, openedAt });
  const go = (p: Place, act: () => unknown) => (sheet: { close(): void }) => {
    sheet.close();
    rememberPlace(p);
    // A new attempt: only its own line is said from now on (an earlier attempt's failure goes).
    setAttempt({ way: wayOf(p), at: Date.now() });
    void act();
  };

  // The second line of every row: what kind of place it is, then the way it plays there ("Apple TV · opens Plex on
  // it"), and any word of the moment after it. A device's own model is kept apart from the words around it.
  const way = (kind: ReactNode, how: string, more?: string | null) => (
    <span className="text-muted block text-xs" data-watch-way>
      <bdi>{kind}</bdi> · {how}
      {more ? ` · ${more}` : ''}
    </span>
  );
  const row = (p: Place) => {
    const used = p === last ? <span className="text-muted ms-2 text-xs">· {t('watch.last')}</span> : null;
    if (p === 'plex')
      return (
        <SheetRow key={p} icon="▶" onPress={go(p, plex.open)}>
          <span data-watch-place="plex">{t('watch.plexHere')}</span>
          {used}
          {way(t('watch.kind.here'), t('watch.way.plex'), fromStart && at ? t('watch.plexAsks') : null)}
        </SheetRow>
      );
    if (p === 'infuse')
      return (
        <SheetRow key={p} icon="▶" onPress={go(p, () => (window.location.href = infuse!))}>
          <span data-watch-place="infuse">{t('plex.infuse')}</span>
          {used}
          {way(t('watch.kind.here'), t('watch.way.infuse'))}
        </SheetRow>
      );
    if (p.startsWith('tv:')) {
      const x = tv.usable.find((y) => `tv:${y.id}` === p)!;
      return (
        <SheetRow key={p} icon="📺" onPress={go(p, () => tv.play(x, fromStart && !!at, tapOf(p)))}>
          <span data-watch-place={p}>
            <bdi>{x.name}</bdi>
            {!x.open && ' 💤'}
          </span>
          {used}
          {x.kind === 'plex' ? way(t('watch.kind.player'), t('watch.way.player')) : way(t('watch.kind.lg'), x.open ? t('watch.way.lgOpen') : t('watch.way.lgOn'))}
        </SheetRow>
      );
    }
    if (p.startsWith('cast:') && !cast.devices.some((y) => `cast:${y.id}` === p))
      return (
        <SheetRow key={p} icon={<CastMark />} disabled>
          <span data-watch-place={p}>…</span>
          {used}
          {way(t('watch.kind.cast'), t('watch.way.cast'))}
        </SheetRow>
      );
    if (p.startsWith('air:') && !air.boxes.some((y) => `air:${y.id}` === p))
      return (
        <SheetRow key={p} icon={<Mark />} disabled>
          <span data-watch-place={p}>…</span>
          {used}
          {way(t('watch.kind.atv'), t('watch.way.air'))}
        </SheetRow>
      );
    if (p.startsWith('cast:')) {
      const c = cast.devices.find((y) => `cast:${y.id}` === p)!;
      return (
        <SheetRow key={p} icon={<CastMark />} onPress={go(p, () => cast.play(c.id, fromStart && !!at, tapOf(p)))}>
          <span data-watch-place={p} data-cast-play={c.id}>
            {t('cast.row', { name: `\u2068${c.name ?? 'Google Cast'}\u2069` })}
          </span>
          {used}
          {way(c.model ?? t('watch.kind.cast'), t('watch.way.cast'))}
        </SheetRow>
      );
    }
    if (p.startsWith('air:')) {
      const a = air.boxes.find((y) => `air:${y.id}` === p)!;
      return (
        <SheetRow key={p} icon={<Mark />} onPress={go(p, () => air.play(a.id, fromStart && !!at, tapOf(p)))}>
          <span data-watch-place={p} data-air-play={a.id}>
            {t('air.row', { name: `⁨${a.name ?? t('atv.play.mark')}⁩` })}
          </span>
          {used}
          {way(t('watch.kind.atv'), t('watch.way.air'))}
        </SheetRow>
      );
    }
    const b = atv.boxes.find((y) => `atv:${y.id}` === p);
    if (!b)
      return (
        <SheetRow key={p} icon={<Mark />} disabled>
          <span data-watch-place={p}>…</span>
          {used}
          {way(t('watch.kind.atv'), t('watch.way.atvPlex'))}
        </SheetRow>
      );
    return (
      // A new title chosen ends what plays on the box by itself (item 1): another title is stopped, this one paused goes on.
      <SheetRow key={p} icon={<Mark />} onPress={go(p, () => atv.play(b, fromStart && !!at, 'replace', tapOf(p)))}>
        <span data-watch-place={p} data-atv-play={b.id}>
          <bdi>{b.name ?? t('atv.play.mark')}</bdi>
        </span>
        {used}
        {/* Play by Plex's Search follows the switch itself (Resume, or from the beginning): only the box's power is said. */}
        {way(t('watch.kind.atv'), t('watch.way.atvPlex'), fresh(b) ? (b.power!.state === 'awake' ? t('watch.atvAwake') : b.power!.state === 'asleep' ? t('watch.atvAsleep') : null) : null)}
      </SheetRow>
    );
  };

  // The lines under the button: none while the title plays somewhere (its block says it); else the latest attempt's,
  // for 10 minutes; before any attempt from here, what the ways say on their own (the AV1 line of the TVs).
  const linesOf: Record<Way, ReactNode> = { plex: plex.lines, tv: tv.lines, atv: atv.lines, air: air.lines, cast: cast.lines };
  const shownLines = playing ? null : attempt ? (now - attempt.at < LINE_MS ? linesOf[attempt.way] : null) : (
    <>
      {plex.lines}
      {tv.lines}
      {atv.lines}
      {air.lines}
      {cast.lines}
    </>
  );

  // Small headings by kind, as in Devices at home: a heading wherever the kind changes from the row above. The place
  // used last keeps its place, marked "· last". The rows read at the opening (Apple TVs,
  // Google Cast) come below the others in that order, so they get their headings there and nothing moves.
  const groupOf = (p: Place): string => (p === 'plex' || p === 'infuse' ? 'here' : p.startsWith('tv:') ? (tv.usable.find((y) => `tv:${y.id}` === p)?.kind === 'plex' ? 'players' : 'lg') : p.startsWith('cast:') ? 'cast' : 'apple_tv');
  const heading = (g: string) => (g === 'here' || g === 'players' ? t(`watch.group.${g}`) : t(`devices.group.${g}`));
  const grouped = (list: Place[]) => {
    let prev: string | null = null;
    return list.map((p, i) => {
      const g = groupOf(p);
      const head = g !== prev;
      prev = g;
      return (
        <Fragment key={p}>
          {head && (
            <li data-watch-group={g} className="text-muted px-4 pt-3 pb-1 text-xs font-medium tracking-wide uppercase">
              <bdi dir={i18n.dir()}>{heading(g)}</bdi>
            </li>
          )}
          {row(p)}
        </Fragment>
      );
    });
  };

  return (
    <span className="inline-flex flex-wrap items-center gap-2" data-watch-for={q.key ?? `${q.kind}:${q.tmdb ?? q.tvdb ?? q.imdb ?? q.title}:${q.season ?? ''}:${q.episode ?? ''}`}>
      {playing ? (
        // The title plays somewhere: one block says where, how far, and offers Stop (the remote is a tap on its name).
        <span data-watch-playing className="inline-flex flex-col gap-1 rounded-lg border border-sky-400/60 p-1">
        <button
          data-watch
          className="inline-flex min-h-11 items-center rounded-lg px-3 py-1 text-start text-sm text-sky-300"
          disabled={busy && !playing}
          // A long TV name with its way ("Made-Up Den TV · Google Cast") wraps, never cut at the side of a phone.
          aria-haspopup={playing ? undefined : 'dialog'}
          onClick={show}
        >
          {label.vars?.tv ? (
            // The TV's own name kept apart from the words around it (a Latin name inside Hebrew).
            <>
              {t(label.key, { tv: '⁨' + label.vars.tv + '⁩' })}
            </>
          ) : (
            t(label.key, label.vars)
          )}
        </button>
          {live && typeof live.time === 'number' && live.duration ? (
            <span className="flex flex-wrap items-center gap-2 px-3 pb-1 text-xs text-sky-300">
              <span dir={i18n.dir()}>{t('watch.position', { at: clock(live.time + (live.state === 'playing' && live.at ? Math.max(0, now - live.at) : 0)), len: clock(live.duration) })}</span>
              <button className="rounded border border-current px-2 py-0.5" disabled={stopping === 'sending'} onClick={() => void stopIt()}>
                {t('watch.stop')}
              </button>
              {/* The device's own remote (item 13: an Apple TV playing a film sent straight to it, or its Plex). */}
              {live.appleTv && (
                <button data-watch-remote className="rounded border border-current px-2 py-0.5" onClick={() => openPlayer(playing!.player, { remote: true })}>
                  {t('mini.remote')}
                </button>
              )}
              {stopping && stopping !== 'sending' ? <span className="basis-full text-red-400">{t(`mini.err.${stopping}`, { defaultValue: t('mini.err.generic') })}</span> : null}
            </span>
          ) : null}
        </span>
      ) : (
      <button
        data-watch
        className="inline-flex min-h-11 items-center rounded-lg border border-amber-400/60 px-4 text-sm whitespace-nowrap text-amber-300 disabled:opacity-50"
        disabled={busy && !playing}
        // A long TV name with its way ("Made-Up Den TV · Google Cast") wraps, never cut at the side of a phone.
        aria-haspopup={playing ? undefined : 'dialog'}
        onClick={show}
      >
        {label.vars?.tv ? (
          // The TV's own name kept apart from the words around it (a Latin name inside Hebrew).
          <>
            {t(label.key, { tv: '⁨' + label.vars.tv + '⁩' })}
          </>
        ) : (
          t(label.key, label.vars)
        )}
      </button>
      )}
      {open > 0 && (
        <Sheet key={open} id="watch" title={t('watch.sheetTitle')} onClose={() => setOpen(0)}>
          {at ? (
            // One switch for whichever place is chosen: from where Plex says it was stopped, or from the start.
            <li className="px-4 pt-2 pb-1">
              <div role="group" aria-label={t('watch.sheetTitle')} className="border-line flex overflow-hidden rounded-lg border" data-watch-from>
                {[false, true].map((start) => (
                  <button
                    key={String(start)}
                    className={`min-h-11 flex-1 px-3 text-sm ${fromStart === start ? 'bg-accent font-medium text-black' : 'text-muted'}`}
                    aria-pressed={fromStart === start}
                    onClick={() => setFromStart(start)}
                  >
                    {start ? t('watch.fromStart') : <span dir={i18n.dir()}>{t('watch.fromAt', { at: clock(at) })}</span>}
                  </button>
                ))}
              </div>
            </li>
          ) : null}
          {grouped(places)}
        </Sheet>
      )}
      {shownLines}
    </span>
  );
}

/** The title as GET /api/plex/positions finds it (the same ids as the link). */
export type PositionQ = { kind: 'movie' | 'show'; imdb?: string | null; tmdb?: number | string | null; tvdb?: number | string | null; title?: string; year?: number };
type Positions = { known: boolean; movie?: { offsetMs: number } | null; episodes?: { season: number; episode: number; offsetMs: number }[]; playable?: true | { season: number; episode: number }[] };

/**
 * Where Plex says the page's title was stopped (a film), or each of its episodes (a show), for the watch buttons'
 * words. Asked once per page, never with a read of every library (Core says "not known" when it has no index yet);
 * `refresh` asks with that read allowed, from a sheet's open, as the link does.
 */
export function usePlexPositions(q: PositionQ | null) {
  const [p, setP] = useState<Positions>({ known: false });
  const qs = q
    ? new URLSearchParams(Object.entries({ kind: q.kind, imdb: q.imdb, tmdb: q.tmdb, tvdb: q.tvdb, title: q.title, year: q.year }).filter((e): e is [string, string | number] => e[1] != null && e[1] !== '').map(([k, v]) => [k, String(v)])).toString()
    : null;
  const ask = (build: boolean): Promise<Positions> =>
    fetch(`/api/plex/positions?${qs}${build ? '&build=1' : ''}`)
      .then((r) => (r.ok ? (r.json() as Promise<Positions>) : ({ known: false } as Positions)))
      .catch(() => ({ known: false }) as Positions);
  useEffect(() => {
    if (!qs) return;
    let live = true;
    void ask(false).then((x) => live && setP(x));
    return () => {
      live = false;
    };
  }, [qs]);
  const refresh = async () => {
    const x = await ask(true);
    if (x.known) setP(x);
    return x;
  };
  return {
    known: p.known,
    movie: p.movie?.offsetMs ?? null,
    episode: (season: number, episode: number) => p.episodes?.find((e) => e.season === season && e.episode === episode)?.offsetMs ?? null,
    /** Plex has a playable item for the film / this episode (an older Core does not say: false). */
    movieInPlex: p.playable === true,
    inPlex: (season: number, episode: number) => Array.isArray(p.playable) && p.playable.some((e) => e.season === season && e.episode === episode),
    refresh,
  };
}
