import { MoveAllLine } from '../components/MoveAllCard.tsx';
import { groupCancel } from '../homegroup.ts';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ApiError, api, formatBytes, formatSpeed, type ActivityItem } from '../api.ts';
import { heldPauseKey, pausedRefusalKey, type Paused } from '../paused.ts';
import { readNewOnly, readPaused, readStuck } from '../homereads.ts';
import StuckLine, { stuckCardLine } from '../components/StuckLine.tsx';
import { useCardClick, usePoll } from '../hooks.ts';
import HealthCard from '../components/HealthCard.tsx';
import LibrarySpaceCard from '../components/LibrarySpaceCard.tsx';
import { MoveMacHome } from '../components/MoveMac.tsx';
import StaleNote from '../components/StaleNote.tsx';
import { LibraryMoveLine } from '../components/LibraryMovePanel.tsx';
import { StopEverythingCard, useQuietAll } from '../components/StopEverything.tsx';
import ViewingLine from '../components/ViewingLine.tsx';
import { FlightHomeRow } from './FlightPage.tsx';
import TranslationsLine from '../components/TranslationsLine.tsx';
import { useViewing } from '../components/WaitingForViewing.tsx';
import { addOffered, cardButtons, cardLine, downloadNowButton, groupEndSaid, lineClass, lineParts, lineWords, listView, packWords, moveReadAgainMs, percentOf, placeOffered, showGroupLine, showReplaceOffered, slowBecauseOfSources, speedLine, statusClass, statusWord, type CardLine } from '../homecard.ts';
import { timeLeftWords } from '../timeleft.ts';
import { siteUis } from '../sites/ui.ts';
import { Fragment, useState } from 'react';
import { askConfirm } from '../components/ConfirmDialog.tsx';
import AddToLibrary from '../components/AddToLibrary.tsx';
import PlaceByTitle from '../components/PlaceByTitle.tsx';
import QueueControls, { downloadName, hnrQuestion } from '../components/QueueControls.tsx';
import { showToast } from '../components/Toast.tsx';
import { diskMissingOf } from '../diskguards.ts';

export default function HomePage() {
  const { t } = useTranslation();
  const { data, error, reload, late } = usePoll(api.activity, 5000);
  const all = groupPacks(data?.items ?? [], t);
  // Hundreds of downloads (a whole old show): find one by name, episode (S01E01) or release.
  const [find, setFind] = useState('');
  const needle = find.trim().toLowerCase();
  // Who answered (homecard.ts): a line for a queue that did not, today's sentence when nothing is known at all.
  const view = listView({ engines: data?.engines, sources: data?.sources, items: data?.items.length ?? 0 });
  const speeds = speedLine(data?.downloadSpeed, data?.uploadSpeed);
  const items = needle ? all.filter((i) => `${i.title} ${i.subtitle ?? ''} ${i.release}`.toLowerCase().includes(needle)) : all;
  // A read that fails keeps the last good answer (an error's body is not "not paused").
  const paused = usePoll(() => readPaused(), 15_000);
  // "Stop everything" under way: its card at the top, and no pause button or mode picker (a tap on "resume
  // downloads" in the middle of a stop is what the card is there to prevent).
  const quiet = useQuietAll(true);
  const stopping = !!quiet.data?.phase && quiet.data.phase !== 'idle';
  // While somebody watches, downloads are slowed on purpose: the line above the list, and rows that only look stuck.
  const viewing = useViewing();
  // What the card says (homecard.ts): Core's verdict as its line, and a status word that never says the opposite.
  const statusOf = (i: ActivityItem) => statusWord(i, { held: !!i.hash && held.has(i.hash.toLowerCase()), downloadsPaused: !!paused.data?.paused });
  const newOnly = usePoll(() => readNewOnly(), 10_000);
  // Downloads nobody shares right now (core/src/engines/stuck.ts): Home's group, the cards' line and the speed line's why.
  const stuck = usePoll(() => readStuck(), 30_000);
  const held = new Set(newOnly.data?.held ?? []);
  // "Download now" on a held download: off while its request is on its way (`allowing`, outside the card).
  const [, redraw] = useState(0);
  const allow = async (hash: string) => {
    const h = hash.toLowerCase();
    if (allowing.has(h)) return;
    allowing.add(h);
    redraw((n) => n + 1);
    try {
      const ok = await fetch('/api/downloads/new-only/allow', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hash }) }).then((r) => r.ok, () => false);
      if (!ok) showToast(t('actionFailed.allow'));
    } finally {
      allowing.delete(h);
      redraw((n) => n + 1);
    }
    newOnly.reload();
    reload();
  };
  // Many episodes of one show (catching up on an old one): one card for the show, opened on a tap.
  const [open, setOpen] = useState<Set<string>>(new Set());
  // A row of the stuck list takes the owner to the download's own card: the search cleared, its show's card opened.
  const jump = (hash: string) => {
    const h = hash.toLowerCase();
    setFind('');
    const show = groupShows(all).find((e) => e.type === 'show' && e.items.some((i) => i.hash?.toLowerCase() === h));
    if (show?.type === 'show') setOpen((o) => new Set(o).add(show.key));
    setTimeout(() => document.querySelector(`[data-hash="${h}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
  };
  const toggle = (key: string) => setOpen((o) => (o.has(key) ? new Set([...o].filter((x) => x !== key)) : new Set([...o, key])));
  const entries = needle ? items.map((item) => ({ type: 'item' as const, item })) : groupShows(items);
  // A show's group card says how many, and how many are downloading now only when that is known (homecard.ts).
  const groupWords = (g: ReturnType<typeof showGroupLine>) => t(g.key, { n: g.n, active: g.active });
  const card = (i: ActivityItem) => (
              <CardRow key={i.id} href={hrefOf(i)} hash={i.hash}>
                {i.libraryId ? (
                  <Link to={hrefOf(i)!} className="shrink-0">
                    {i.poster ? <img src={i.poster} alt="" className="h-20 w-14 rounded object-cover" /> : <div className="bg-line h-20 w-14 rounded" />}
                  </Link>
                ) : i.poster ? (
                  <img src={i.poster} alt="" className="h-20 w-14 shrink-0 rounded object-cover" />
                ) : (
                  <div className="bg-line h-20 w-14 shrink-0 rounded" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-2">
                    {i.libraryId ? (
                      // dir="auto": an English title in the Hebrew page is cut at its end, not its beginning.
                      <Link to={hrefOf(i)!} dir="auto" className="truncate font-medium hover:underline">
                        {i.title}
                      </Link>
                    ) : (
                      <span dir="auto" className="truncate font-medium">{i.title}</span>
                    )}
                    <span className="text-muted shrink-0 text-xs">
                      <span className={statusClass(statusOf(i).tone)}>{t(statusOf(i).key, { defaultValue: t('status.unknown') })}</span>
                    </span>
                  </div>
                  {i.subtitle && <Subtitle text={i.subtitle} />}
                  {i.seriesPack && (
                    // Which seasons first ("Season 2 pack · …"): a line cut at its end still tells two packs of one show apart.
                    <div className="text-muted truncate text-sm">📦 {packWords(i, t)}</div>
                  )}
                  <div className="text-muted truncate text-xs" dir="ltr" title={i.release}>
                    {[i.quality, i.size != null ? formatBytes(i.size) : null].filter(Boolean).join(' · ')}
                  </div>
                  <div className="bg-line mt-2 h-1.5 overflow-hidden rounded">
                    <div className="bg-accent h-full transition-all" style={{ width: `${percentOf(i.progress) ?? 0}%` }} />
                  </div>
                  {/* Each figure kept whole ("#1 in queue", "00:40:00 left"): on a phone the line breaks between them. */}
                  <div className="text-muted mt-1 flex flex-wrap justify-between gap-x-3 text-xs">
                    {/* A pack Core sends from its job while qBittorrent's list is not read has no figures at all. */}
                    <span>
                      {[
                        percentOf(i.progress) != null && <bdi key="p" dir="ltr" className="whitespace-nowrap">{percentOf(i.progress)}%</bdi>,
                        (i.speed ?? 0) > 0 && <bdi key="s" dir="ltr" className="whitespace-nowrap">{formatSpeed(i.speed)}</bdi>,
                        i.seeds != null && <span key="n" className="whitespace-nowrap">{t('queue.seeds', { n: i.seeds })}</span>,
                        i.position != null && <span key="q" className="whitespace-nowrap">{t('queue.position', { n: i.position })}</span>,
                      ]
                        .filter(Boolean)
                        .map((x, n) => (
                          <Fragment key={n}>
                            {n > 0 && ' · '}
                            {x}
                          </Fragment>
                        ))}
                    </span>
                    {i.timeleft && <span className="whitespace-nowrap">{t('home.left', { time: timeLeftWords(i.timeleft, t) })}</span>}
                  </div>
                  <VerdictLine line={cardLine(i, { viewing: viewing.data })} details={i.error} />
                  {/* The owner's decision itself: the engine's match per file, then one OK (never a move of a seeding torrent's files). */}
                  {addOffered(i) && <AddToLibrary kind={i.kind} hash={i.hash!} name={downloadName({ title: i.title })} onDone={reload} />}
                  {placeOffered(i) && <PlaceByTitle hash={i.hash!} name={downloadName({ title: i.title })} onDone={reload} />}
                  {stuckCardLine(stuck.data, i.hash, t) && <p className="text-muted mt-1 text-xs" data-stuck-card>{stuckCardLine(stuck.data, i.hash, t)}</p>}
                  {downloadNowButton(i.hash, held, allowing) && (
                    <button className="bg-accent mt-2 rounded px-2 py-0.5 text-xs text-black disabled:opacity-50" disabled={downloadNowButton(i.hash, held, allowing)!.disabled} onClick={() => allow(i.hash!)}>
                      ⬇ {t('newOnly.downloadNow')}
                    </button>
                  )}
                  <QueueControls item={i} moves={cardButtons(i, { torrents: data?.sources?.torrents !== false }).moves} onChange={reload} />
                </div>
              </CardRow>
  );

  return (
    <section>
      <StopEverythingCard s={quiet.data} reload={() => (quiet.reload(), paused.reload())} home />
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">{t('home.title')}</h1>
        {!stopping && (
          <div className="flex flex-wrap items-center gap-2">
            {/* While Stop everything or the switch holds the pause, a mode picked here would end it. */}
            {!paused.data?.owner && <ModePicker mode={newOnly.data?.mode ?? 'all'} onChange={() => (newOnly.reload(), reload(), paused.reload())} />}
            <PauseButton data={paused.data} reload={paused.reload} />
          </div>
        )}
      </div>
      {newOnly.data?.on && <p className="mb-2 text-xs text-sky-300">{t(newOnly.data.mode === 'finish' ? 'newOnly.noteFinish' : 'newOnly.note', { n: held.size })}</p>}
      {/* A direction qBittorrent did not give is left out ("0 KB/s" would be a claim); neither: no line. */}
      {data && speeds.length > 0 && (
        <p className="text-muted mb-6 text-sm">
          {speeds.map((x, n) => (
            <Fragment key={x.dir}>
              {n > 0 && ' · '}
              {x.dir === 'down' ? '↓' : '↑'} <bdi dir="ltr">{formatSpeed(x.speed)}</bdi>
            </Fragment>
          ))}
          {/* Slow, with no limit and nobody watching, because most downloads have no source: Core's verdict, said only
              beside a speed on this very line that is under Core's limit, and not from a read that failed since. */}
          {slowBecauseOfSources(data.downloadSpeed, stuck.error ? null : stuck.data?.slowUnder) && <span data-stuck-slow>{` · ${t('stuck.speedSlow')}`}</span>}
        </p>
      )}
      <HealthCard />
      <LibrarySpaceCard />
      <MoveMacHome />
      <LibraryMoveLine />
      <MoveAllLine />
      <ViewingLine viewing={viewing.data} downloadsPaused={!!paused.data?.paused} />
      <FlightHomeRow />
      <TranslationsLine />
      {siteUis.map((u) => (
        <u.HomeExtras key={u.id} />
      ))}
      {/* Only Core's own "engines unavailable" is about the engines; anything else is the connection to home. */}
      {/* The engines stopped because a library disk is not connected: the health card above already says so, by its name. */}
      {error && !diskMissingOf(error) ? <p className="mb-4 text-red-400">{t(error instanceof ApiError && error.code === 'engines_unavailable' ? 'media.enginesDown' : 'offline.later')}</p> : null}
      {/* A queue that did not answer: one line in place of its downloads, which are not known (and not removed). */}
      {view.lines.map((q) => (
        <p key={q} className="text-muted mb-3 text-sm">
          {t(q === 'movies' ? 'home.unknownMovies' : 'home.unknownTv')}
        </p>
      ))}
      {/* The queues answered and the download program did not: the cards stay, without speeds or places in line. */}
      {data && !view.unknown && data.sources?.torrents === false && (
        <p className="text-muted mb-3 text-sm" data-not-known="downloads">
          {t('media.downloadsUnknown')}
        </p>
      )}
      {all.length > 8 && (
        <input
          value={find}
          onChange={(e) => setFind(e.target.value)}
          // Counted as cards (a show's episodes are one card), so the number matches what is on screen.
          placeholder={t('home.find', { n: groupShows(all).length })}
          className="bg-panel border-line focus:border-accent mb-3 w-full rounded-xl border px-4 py-2 text-sm outline-none"
        />
      )}
      {/* Downloads nobody shares (the owner, Nov 26: under the search, right before "Downloading", each one listed). */}
      <StuckLine data={stuck.data} items={data?.items ?? []} reload={() => (stuck.reload(), reload())} paused={!!paused.data?.paused} onJump={jump} />
      {!data && !error && late ? (
        // Eight seconds and no answer: words, not grey cards for ever. The page goes on asking.
        <div className="border-line text-muted rounded-xl border border-dashed p-10 text-center" data-slow>{t('common.slow')}</div>
      ) : !data && !error ? (
        // First answer not here yet: grey cards, not "nothing downloading".
        <ul className="space-y-3" aria-busy="true">
          {[0, 1, 2].map((n) => (
            <li key={n} className="bg-panel border-line flex animate-pulse gap-4 rounded-xl border p-3">
              <div className="bg-line h-20 w-14 shrink-0 rounded" />
              <div className="min-w-0 flex-1 space-y-2 pt-1">
                <div className="bg-line h-3 w-2/3 rounded" />
                <div className="bg-line h-3 w-1/3 rounded" />
                <div className="bg-line mt-4 h-1.5 rounded" />
              </div>
            </li>
          ))}
        </ul>
      ) : all.length > 0 && items.length === 0 ? (
        <p className="text-muted mb-4 text-sm">{t('home.findNone')}</p>
      ) : items.length === 0 && (data ? view.unknown : error instanceof ApiError && error.code === 'engines_unavailable') ? (
        // The engines did not answer: the queue is unknown, and nothing was removed from it.
        <div className="border-line text-muted rounded-xl border border-dashed p-10 text-center">{t('home.unknown')}</div>
      ) : !data ? (
        // Home itself did not answer (no internet, the Mac is off): not the engines' fault, and nothing was removed.
        <div className="border-line text-muted rounded-xl border border-dashed p-10 text-center">{t('home.offline')}</div>
      ) : items.length === 0 ? (
        // "Nothing downloading" only when every queue answered; a queue's own line above says the rest.
        view.empty ? (
          <>
            <StaleNote of={data} className="mb-2 block" />
            <div className="border-line text-muted rounded-xl border border-dashed p-10 text-center">{t('home.empty')}</div>
          </>
        ) : null
      ) : (
        <>
          {/* What Core knew a moment ago, while it asks again: said beside the heading, so no card moves for it. */}
          <div className="mb-3 flex items-baseline justify-between gap-2">
            <h2 className="text-lg font-medium">{t('home.downloading')}</h2>
            <StaleNote of={data} className="text-end" />
          </div>
          <ul className="space-y-3">
            {entries.map((en) =>
              en.type === 'item' ? (
                card(en.item)
              ) : (
                <li key={en.key} className="bg-panel border-line rounded-xl border">
                  <button className="flex w-full items-center gap-3 p-3 text-start" onClick={() => toggle(en.key)}>
                    {en.items[0].poster ? <img src={en.items[0].poster} alt="" className="h-20 w-14 shrink-0 rounded object-cover" /> : <div className="bg-line h-20 w-14 shrink-0 rounded" />}
                    <div className="min-w-0 flex-1">
                      {/* In a flex row, so the title keeps the page's side while its own direction places the "…" */}
                      <div className="flex font-medium">
                        <span dir="auto" className="truncate">{en.items[0].title}</span>
                      </div>
                      <div className="text-muted text-sm">{groupWords(showGroupLine(en.items, data?.sources?.torrents !== false))}</div>
                      <div className="bg-line mt-2 h-1.5 overflow-hidden rounded">
                        <div className="bg-accent h-full" style={{ width: `${Math.round((en.items.reduce((a, x) => a + (x.progress ?? 0), 0) / en.items.length) * 100)}%` }} />
                      </div>
                    </div>
                    <span className="text-muted text-sm">{open.has(en.key) ? '▲' : '▼'}</span>
                  </button>
                  <GroupMove items={en.items} onChange={reload} />
                  {open.has(en.key) && <ul className="space-y-3 p-3 pt-0">{en.items.map((i) => card(i))}</ul>}
                </li>
              ),
            )}
          </ul>
        </>
      )}
    </section>
  );
}

/**
 * "S02E03 · Who Is Alive?": each part in its own direction, so in Hebrew the "?" stays at the end of the English
 * title (it used to jump to the front), and only the last part is cut, at its own end.
 */
function Subtitle({ text }: { text: string }) {
  const parts = text.split(' · ');
  return (
    <div className="text-muted flex min-w-0 text-sm">
      {parts.map((p, n) => (
        <Fragment key={n}>
          {n > 0 && <span className="shrink-0 whitespace-pre"> · </span>}
          <span dir="auto" className={n === parts.length - 1 ? 'truncate' : 'shrink-0 whitespace-nowrap'}>
            {p}
          </span>
        </Fragment>
      ))}
    </div>
  );
}

/**
 * Core's verdict on a card: a need in amber where the old red error line was, a note in one calm grey line. The
 * engine's own English text stays one tap away under "Details", wherever the engine gave one.
 */
function VerdictLine({ line, details }: { line: CardLine; details: string | null }) {
  const { t, i18n } = useTranslation();
  if (!line && !details) return null;
  return (
    <div className={`mt-1 text-xs ${lineClass(line)}`}>
      {line && !line.names?.length && lineWords(line, t, i18n.language, new Date())}
      {/* File names: each on its own line, left to right, broken anywhere (a name has no spaces). */}
      {line && !!line.names?.length && <NamedLine line={line} />}
      {/* The engine's own reason, as it gave it: English, kept left to right inside the Hebrew page. */}
      {line?.says && <div data-engine-says dir="ltr" className="border-line text-muted mt-1 rounded border px-2 py-1 text-start break-words">{line.says}</div>}
      {details && (
        <details className="text-muted mt-0.5">
          <summary className="cursor-pointer">{t('verdict.details')}</summary>
          <div dir="ltr" className="mt-0.5 break-words text-start">{details}</div>
        </details>
      )}
    </div>
  );
}

/** A line about files, by name: its sentence, the names, then what to do. */
function NamedLine({ line }: { line: NonNullable<CardLine> }) {
  const { t, i18n } = useTranslation();
  const { first, then } = lineParts(line, t, i18n.language, new Date());
  return (
    <>
      {first}
      <div data-line-names dir="ltr" className="border-line my-1 rounded border px-2 py-1 text-start break-all">
        {line.names!.map((n) => <div key={n}>{n}</div>)}
      </div>
      {then}
    </>
  );
}

/** A season pack is one torrent but one queue entry per episode: show it as one card. */
function groupPacks(list: ActivityItem[], t: (k: string, o?: Record<string, unknown>) => string): ActivityItem[] {
  const out: ActivityItem[] = [];
  const byHash = new Map<string, ActivityItem[]>();
  for (const i of list) {
    if (i.kind !== 'tv' || !i.hash) {
      out.push(i);
      continue;
    }
    const key = i.hash.toLowerCase();
    if (!byHash.has(key)) {
      byHash.set(key, []);
      out.push(i); // keeps the first one's place in the queue order
    }
    byHash.get(key)!.push(i);
  }
  return out.map((i) => {
    const group = i.kind === 'tv' && i.hash ? byHash.get(i.hash.toLowerCase()) : undefined;
    if (!group || group.length < 2) return i;
    const eps = group.map((g) => g.subtitle?.match(/^S(\d+)E(\d+)/)).filter((m): m is RegExpMatchArray => !!m).map((m) => ({ s: m[1], e: Number(m[2]) }));
    eps.sort((a, b) => a.e - b.e);
    const range = eps.length ? `S${eps[0].s}E${String(eps[0].e).padStart(2, '0')}–E${String(eps[eps.length - 1].e).padStart(2, '0')}` : '';
    // The card speaks for the whole pack: an episode that is not in the library yet (and why) wins.
    const notDone = group.find((g) => g.status !== 'inLibrary' && g.error) ?? group.find((g) => g.status !== 'inLibrary');
    return { ...i, ...(notDone ? { status: notDone.status, error: notDone.error } : {}), subtitle: `${range} · ${t('home.packEpisodes', { n: group.length })}`, episodeIds: group.map((g) => g.episodeId).filter((x): x is number => x != null) };
  });
}

/** What may download: everything, only new things, or only what already started (+ a private site and its own takes). */
function ModePicker({ mode, onChange }: { mode: 'all' | 'new' | 'finish'; onChange: () => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const pick = async (next: 'all' | 'new' | 'finish') => {
    if (next === mode) return;
    if (next !== 'all' && !(await askConfirm(t(next === 'finish' ? 'newOnly.confirmFinish' : 'newOnly.confirm')))) return;
    setBusy(true);
    const res = await fetch('/api/downloads/new-only', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: next }) }).catch(() => null);
    if (!res?.ok) showToast(t((await pausedBy(res)) ?? 'actionFailed.mode'));
    setBusy(false);
    onChange();
  };
  return (
    <select
      className={`rounded-lg border px-2 py-1.5 text-sm disabled:opacity-50 ${mode === 'all' ? 'bg-bg border-line' : 'border-transparent bg-sky-300 text-black'}`}
      value={mode}
      disabled={busy}
      onChange={(e) => pick(e.target.value as 'all' | 'new' | 'finish')}
      title={t('newOnly.help')}
    >
      <option value="all">{t('newOnly.all')}</option>
      <option value="new">{t('newOnly.off')}</option>
      <option value="finish">{t('newOnly.finish')}</option>
    </select>
  );
}

/** Paused, and by whom besides the owner: Stop everything or the library switch end their pause themselves. */
/** Core refused because Stop everything or the switch holds the pause (the page was a moment behind): what to say. */
async function pausedBy(res: Response | null): Promise<string | null> {
  if (res?.status !== 409) return null;
  const b = (await res.json().catch(() => null)) as { error?: string; endsItself?: boolean } | null;
  const owner = b?.error === 'paused_by_stop_everything' ? 'stop_everything' : b?.error === 'paused_by_switch' ? 'switch' : b?.error === 'paused_by_move' ? 'move' : null;
  // The same words as the line under the button (read again, so that the stage of Stop everything is the one of now).
  return owner ? pausedRefusalKey(heldPauseKey({ owner, endsItself: b?.endsItself }) ?? 'actionFailed.resume') : null;
}

/** Pause / resume all downloading; seeding keeps going. */
function PauseButton({ data, reload }: { data: Paused | null; reload: () => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  if (!data) return null;
  // Not ours to resume: one plain line on why, and where it ends.
  if (data.paused && data.owner) return <span className="text-xs text-amber-300">{t(heldPauseKey(data) ?? 'home.pausedByStopEverything')}</span>;
  const toggle = async () => {
    if (!data.paused && !(await askConfirm(t('home.pauseConfirm')))) return;
    setBusy(true);
    const res = await fetch('/api/downloads/paused', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paused: !data.paused }) }).catch(() => null);
    if (!res?.ok) showToast(t((await pausedBy(res)) ?? (data.paused ? 'actionFailed.resume' : 'actionFailed.pause')));
    setBusy(false);
    reload();
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      {data.paused && <span className="text-xs text-amber-300">{t('home.pausedNote')}</span>}
      <button
        className={`rounded-lg border px-3 py-1.5 text-sm disabled:opacity-50 ${data.paused ? 'bg-accent border-transparent text-black' : 'border-line'}`}
        disabled={busy}
        onClick={toggle}
      >
        {data.paused ? `▶ ${t('home.resume')}` : `⏸ ${t('home.pause')}`}
      </button>
    </div>
  );
}

function CardRow({ href, hash, children }: { href: string | null; hash: string | null; children: React.ReactNode }) {
  const card = useCardClick(href);
  return (
    <li {...card} data-hash={hash?.toLowerCase()} className="bg-panel border-line flex gap-4 scroll-mt-4 rounded-xl border p-3">
      {children}
    </li>
  );
}

type Entry = { type: 'item'; item: ActivityItem } | { type: 'show'; key: string; items: ActivityItem[] };

/** Four or more downloads of one show become one show card (in the place of its first one). */
export function groupShows(list: ActivityItem[]): Entry[] {
  const byShow = new Map<string, ActivityItem[]>();
  for (const i of list) if (i.kind === 'tv' && i.libraryId != null) byShow.set(String(i.libraryId), [...(byShow.get(String(i.libraryId)) ?? []), i]);
  const out: Entry[] = [];
  const placed = new Set<string>();
  for (const i of list) {
    const key = i.kind === 'tv' && i.libraryId != null ? String(i.libraryId) : null;
    const group = key ? byShow.get(key)! : null;
    if (!key || !group || group.length < 4) {
      out.push({ type: 'item', item: i });
      continue;
    }
    if (placed.has(key)) continue;
    placed.add(key);
    out.push({ type: 'show', key: `show-${key}`, items: group });
  }
  return out;
}

/** Where a download card leads: the movie, or the show opened at that episode (a pack: at its season). */
export function hrefOf(i: ActivityItem): string | null {
  if (!i.libraryId) return null;
  if (i.kind === 'movie') return `/movies/${i.libraryId}`;
  const m = i.subtitle?.match(/^S(\d+)E(\d+)/);
  if (!m) return `/tv/${i.libraryId}`;
  const pack = /–E\d+/.test(i.subtitle ?? '');
  return `/tv/${i.libraryId}?season=${Number(m[1])}${pack ? '' : `&episode=${Number(m[2])}`}`;
}

/** Held downloads whose "Download now" request is on its way (by hash, lower case): the card can be redrawn meanwhile. */
const allowing = new Set<string>();

/**
 * Shows whose "Cancel show" is running. Kept outside the card: the card can leave the page and come back (the
 * list shrinks, a search is typed) while its loop goes on, and a tap on the new card would start a second one.
 */
const cancelling = new Set<number | null>();

/** The whole show in the queue at once: to the top, one place up or down, to the bottom. */
function GroupMove({ items, onChange }: { items: ActivityItem[]; onChange: () => void }) {
  const { t, i18n } = useTranslation();
  const hashes = [...new Set(items.filter((i) => i.hash && i.position != null).map((i) => i.hash!.toLowerCase()))];
  // While a move's request is out its four arrows are off, as a single download's are: a second tap sends no second move.
  const [moving, setMoving] = useState(false);
  const move = async (where: 'top' | 'up' | 'down' | 'bottom') => {
    setMoving(true);
    const answer = await api.moveInQueue(hashes, where).catch(() => (showToast(t('actionFailed.move')), null));
    setMoving(false);
    onChange();
    // The list can show the old places for a moment after a move: read once more when Core did not see it.
    const again = moveReadAgainMs(answer);
    if (again != null) setTimeout(onChange, again);
  };
  const [busy, setBusy] = useState<string | null>(null);
  // Cancel every download of the show (one per torrent), like the button on a single download.
  const removeAll = async (blocklist: boolean) => {
    // The queue's downloads and the show's whole-show packs (homegroup.ts): a show of packs only was a button that did nothing.
    const parts = groupCancel(items);
    const packItems = parts.packs.map((h) => items.find((i) => i.hash?.toLowerCase() === h)!);
    const one = [...(parts.queue as ActivityItem[]), ...(blocklist ? [] : packItems)];
    const show = items[0]?.libraryId ?? null;
    if (cancelling.has(show)) return;
    // What a cancel really does (routes/library.ts: the engine deletes each torrent with its files), as the
    // question of a single download says; "Look for another version for all" names its buttons, as a single one does.
    const ask = () =>
      blocklist
        ? askConfirm(t('home.replaceShowConfirm', { n: one.length }), { danger: true, yes: t('home.replaceShow'), no: t('common.keep') })
        : askConfirm(t('home.cancelShowConfirm', { n: one.length }), { danger: true, yes: t('home.cancelShowYes'), no: t('common.keep') });
    if (!one.length || !(await ask())) return;
    if (cancelling.has(show)) return; // started meanwhile, on the other card
    cancelling.add(show);
    try {
      await cancelEach(one, blocklist);
    } finally {
      cancelling.delete(show);
    }
  };
  const cancelEach = async (one: ActivityItem[], blocklist: boolean) => {
    let done = 0;
    let failed = 0;
    let unchecked = 0;
    let pausedNow = false;
    // Deleted, but Core started no search for another version (said once, at the end). A download already gone: done.
    let notSearching = 0;
    const counted = (a: { gone?: true; searching?: boolean }) => {
      if (blocklist && !a.gone && a.searching === false) notSearching++;
    };
    // From a private site, and still owing its sharing. Core says so for each one (never removed on the first
    // try); they are asked about once, together and by name, and a yes covers exactly those.
    const risky: ActivityItem[] = [];
    // Core's answer for each: the hours the site asks (a season pack: more than a single download), or
    // "until ratio 1:1" for a download taken only in part.
    const answers = new Map<ActivityItem, unknown>();
    for (const i of one) {
      setBusy(`${done}/${one.length}`);
      try {
        // A whole-show pack is CineHarbor's own torrent: cancelled by its hash, with the same hit-and-run question.
        if (i.queueId < 0 && i.source === 'pack' && i.hash) await api.cancelSeriesPack(i.hash, false);
        else counted(await api.removeFromQueue(i, blocklist));
      } catch (err) {
        if (err instanceof ApiError && err.code === 'hnr_risk') (risky.push(i), answers.set(i, err.info));
        else if (err instanceof ApiError && err.code === 'queue_unavailable') unchecked++;
        else if (err instanceof ApiError && err.code === 'downloads_paused') pausedNow = true;
        else failed++;
      }
      done++;
    }
    if (risky.length) {
      // A pack by its release name: four packs of one show were four identical lines (6 Dec 2026).
      const named = (i: ActivityItem) => (i.source === 'pack' && i.release ? `\u2068${i.release}\u2069` : downloadName(i));
      const text = risky.length === 1 ? hnrQuestion(t, named(risky[0]), answers.get(risky[0]), i18n.language) : t('queue.hnrWarningMany', { n: risky.length, names: risky.map((i) => `• ${named(i)}`).join('\n') });
      if (await askConfirm(text, { danger: true }))
        for (const i of risky) {
          if (i.queueId < 0 && i.source === 'pack' && i.hash) await api.cancelSeriesPack(i.hash, true).then(() => undefined, () => failed++);
          else await api.removeFromQueue(i, blocklist, true).then(counted, () => failed++);
        }
    }
    setBusy(null);
    const end = groupEndSaid({ failed, unchecked, pausedNow, notSearching, blocklist });
    if (end) showToast(t(end.key === 'actionFailed.pausedReplace' ? await pausedRefusalKey(end.key) : end.key, { n: end.n }));
    onChange();
  };
  const btn = 'border-line hover:border-muted rounded border px-2 py-0.5 text-xs';
  return (
    <div className="space-y-1 px-3 pb-3 ps-20">
      {hashes.length > 0 && (
        <div className="flex items-center gap-1">
          <span className="text-muted me-1 text-xs">{t('home.moveShow')}</span>
          <button className={`${btn} disabled:opacity-50`} disabled={moving} title={t('queue.top')} onClick={() => move('top')}>⏫</button>
          <button className={`${btn} disabled:opacity-50`} disabled={moving} title={t('queue.up')} onClick={() => move('up')}>▲</button>
          <button className={`${btn} disabled:opacity-50`} disabled={moving} title={t('queue.down')} onClick={() => move('down')}>▼</button>
          <button className={`${btn} disabled:opacity-50`} disabled={moving} title={t('queue.bottom')} onClick={() => move('bottom')}>⏬</button>
        </div>
      )}
      <div className="flex flex-wrap gap-1">
        {(groupCancel(items).queue.length > 0 || groupCancel(items).packs.length > 0) && (
          <button className={`${btn} text-red-300 disabled:opacity-50`} disabled={!!busy || cancelling.has(items[0]?.libraryId ?? null)} onClick={() => removeAll(false)}>
            {busy ? `${t('home.cancelling')} ${busy}` : t('home.cancelShow')}
          </button>
        )}
        {showReplaceOffered(items) && (
          <button className={`${btn} disabled:opacity-50`} disabled={!!busy || cancelling.has(items[0]?.libraryId ?? null)} onClick={() => removeAll(true)}>
            {t('home.replaceShow')}
          </button>
        )}
      </div>
    </div>
  );
}
