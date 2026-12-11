import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';
import { showToast } from './Toast.tsx';
import { DismissButton, useOutcomes } from './Outcome.tsx';
import { WOKE_OFFER_MS } from '../outcomes.ts';

type Way = 'lg_plex' | 'cast' | 'airplay' | 'atv_plex';
type Step = { step: string; verdict: 'ok' | 'failed' | 'not_known' | 'not_offered'; why?: string };
/** `verdict`, `missing`, `unsure`: Core's own verdict of the way (`wayVerdict`), sent with each result. */
type Result = { device: string; way: Way; steps: Step[]; verdict?: 'works' | 'does_not_work' | 'not_known'; missing?: string[]; unsure?: string[] };
type LeftItem = { item: 'plex'; atSec: number } | { item: 'sound' | 'screen' | 'plays'; device: string; way: Way };
type WokeTv = { tv: string; device: string; apps: string[]; done?: 'off' | 'showing_other' | 'no_answer' };
type Last = { at: number; end: string; results: Result[]; plexBack: string; leftOver?: LeftItem[]; changedAfter?: string[]; stoppedBack?: boolean; woke?: WokeTv[]; ratingKey?: string; soundChecked?: boolean };
type Target = { device: string; way: Way; name: string };
type ScreenRow = { id: string; kind: string; name: string; noPath: boolean; ways: Target[] };
type Film = { key: string; title: string | null; minutes: number | null; fresh?: boolean };
/** GET /api/selftest (core/src/routes/selftest.ts). */
type View = {
  screens: ScreenRow[];
  films: Film[] | null;
  title: Film | null;
  chosen: boolean;
  running: { screen: string; at: number; total: number; way: Way | null; device: string | null; step: string | null; phase?: 'running' | 'putting_back' } | null;
  lasts: Record<string, Last>;
};

/** A name or a title (English, most often) held apart inside the sentence, so the punctuation of a Hebrew line stays put. */
const iso = (text: string | null | undefined) => `\u2068${text ?? ''}\u2069`;

/** A place in a film as the owner sees it in Plex: 41:00, or 1:05:00. */
const clock = (sec: number) => {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s).padStart(2, '0')}`;
};

/** What makes a way work (Core's `CORE_STEPS`): it played, paused, played again and stopped. */
const CORE = ['start', 'plays', 'pause', 'resume', 'stop'];

/**
 * Settings → "Test every way to watch" (core/src/tv/selftest.ts): the owner chooses a TV, and CineHarbor plays a short
 * part of the test film on it in every way it can, with the sound off, checks each step itself, and puts everything
 * back. One line per way, grouped by the TV. Asked every 3 s while a test runs, else every 20 s.
 */
export default function SelfTestPanel() {
  const { t, i18n } = useTranslation();
  const [fast, setFast] = useState(false);
  const { data: v, reload } = usePoll(() => fetch('/api/selftest').then((r) => (r.ok ? (r.json() as Promise<View>) : null)), fast ? 3000 : 20_000, [fast]);
  const [screen, setScreen] = useState<string>('');
  const [sending, setSending] = useState(false);
  // A way's name in the page's own direction ("Plex בטלוויזיה" reads from its first word in Hebrew), held apart.
  const wayIso = (text: string) => `${i18n.dir() === 'rtl' ? '\u2067' : '\u2066'}${text}\u2069`;
  // "Go on anyway": shown once the TV was found showing something else; the owner's own word, never kept.
  const [busyTv, setBusyTv] = useState(false);
  const [anyway, setAnyway] = useState(false);
  // Each TV's last test is shown for a day, or until the owner hides it (Core keeps that, for every device).
  const outcomes = useOutcomes();
  useEffect(() => setFast(!!v?.running), [v?.running]);
  useEffect(() => {
    if (v && !screen && v.screens[0]) setScreen(v.screens[0].id);
  }, [v, screen]);
  if (!v) return null;
  const chosen = v.screens.find((s) => s.id === screen) ?? null;
  const nameOf = (device: string, way: Way) => v.screens.flatMap((s) => s.ways).find((w) => w.device === device && w.way === way)?.name ?? '';
  const post = async (url: string, body: unknown) => {
    setSending(true);
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!j.ok && j.error === 'tv_busy') setBusyTv(true);
      if (!j.ok) showToast(t(`selftest.errors.${j.error ?? 'failed'}`, { defaultValue: t('selftest.errors.failed') }), { error: true });
      if (url.endsWith('/start') && j.ok) {
        setFast(true);
        // "Go on anyway" is for that one tap: the next run asks again.
        setAnyway(false);
        setBusyTv(false);
      }
    } catch {
      showToast(t('selftest.errors.failed'), { error: true });
    } finally {
      setSending(false);
      reload();
    }
  };
  const when = (ms: number) => new Date(ms).toLocaleString(i18n.language, { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  const line = (r: Result) => {
    const way = wayIso(t(`selftest.way.${r.way}`));
    const name = iso(nameOf(r.device, r.way));
    const list = (steps: string[]) => steps.map((s) => t(`selftest.step.${s}`)).join(', ');
    if (r.verdict === 'works') {
      if (r.missing?.length) return { ok: true, text: t('selftest.worksWithout', { way, name, list: list(r.missing) }) };
      if (r.unsure?.length) return { ok: true, text: t('selftest.worksUnsure', { way, name, list: list(r.unsure) }) };
      return { ok: true, text: t('selftest.works', { way, name }) };
    }
    // The step that decided it: a core step that failed; else the first core step not known (or never reached).
    const core = CORE.map((n) => r.steps.find((s) => s.step === n) ?? { step: n, verdict: 'not_known' as const, why: r.steps.find((s) => s.verdict !== 'ok')?.why });
    const failed = r.verdict === 'does_not_work';
    const bad = failed ? core.find((s) => s.verdict === 'failed') : core.find((s) => s.verdict === 'not_known');
    const step = bad ? t(`selftest.step.${bad.step}`) : '';
    const why = bad?.why ? t(`selftest.why.${bad.why}`, { defaultValue: '' }) : '';
    return { ok: false, text: t(failed ? 'selftest.failedAt' : 'selftest.notKnown', { way, name, step, why }) };
  };
  const lastRuns = Object.entries(v.lasts).sort((a, b) => b[1].at - a[1].at);
  return (
    <div data-selftest className="bg-panel border-line mt-3 space-y-3 rounded-xl border p-4 text-sm">
      <h3 className="font-medium">{t('selftest.title')}</h3>
      <p className="text-muted">{t('selftest.help')}</p>
      {!v.screens.length ? (
        <p className="text-muted">{t('selftest.noScreens')}</p>
      ) : (
        <label className="block space-y-1">
          <span className="text-muted text-xs">{t('selftest.screen')}</span>
          <select data-selftest-screen className="bg-bg border-line w-full rounded-lg border p-2" value={screen} disabled={!!v.running} onChange={(e) => {
              setScreen(e.target.value);
              // Another TV: what was said of the last one (and the owner's "go on anyway") is not for this one.
              setAnyway(false);
              setBusyTv(false);
            }}>
            {v.screens.map((s) => (
              <option key={s.id} value={s.id}>
                {s.noPath ? t('selftest.noPathName', { name: s.name }) : s.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {chosen?.noPath && <p data-selftest-nopath className="text-xs text-amber-300">{t('selftest.noPath')}</p>}
      {chosen && (
        <div data-selftest-ways className="text-muted text-xs">
          {chosen.ways.length ? (
            <>
              <p>{t('selftest.waysTitle')}</p>
              {/* One way per line: a name never breaks across lines between the way and the device. */}
              <ul className="list-inside list-disc">
                {chosen.ways.map((w) => (
                  <li key={`${w.device}-${w.way}`} data-selftest-way={w.way}>
                    <bdi>{t(`selftest.way.${w.way}`)}</bdi> · <bdi>{w.name}</bdi>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            t('selftest.noWays')
          )}
        </div>
      )}
      <label className="block space-y-1">
        <span className="text-muted text-xs">{t('selftest.film')}</span>
        {v.films?.length ? (
          <select data-selftest-film className="bg-bg border-line w-full rounded-lg border p-2" value={v.chosen ? (v.title?.key ?? '') : ''} disabled={!!v.running || sending} onChange={(e) => void post('/api/selftest/title', { key: e.target.value || null })}>
            <option value="">{t('selftest.filmDefault', { title: iso(v.films[0].title), minutes: v.films[0].minutes })}</option>
            {v.films.map((f) => (
              <option key={f.key} value={f.key}>
                {t(f.fresh === false ? 'selftest.filmLineStarted' : 'selftest.filmLine', { title: iso(f.title), minutes: f.minutes })}
              </option>
            ))}
          </select>
        ) : (
          <span className="text-muted block text-xs">{v.films === null ? t('selftest.filmsLoading') : t('selftest.noFilms')}</span>
        )}
        <span data-selftest-film-why className="text-muted block text-xs">
          {t('selftest.filmWhy')}
        </span>
      </label>
      {v.running?.phase === 'putting_back' ? (
        <div className="space-y-2">
          <p data-selftest-back className="text-amber-300">
            ⏳ {t('selftest.puttingBack')}
          </p>
          <button data-selftest-stop-back className="border-line rounded-lg border px-3 py-1.5" disabled={sending} onClick={() => void post('/api/selftest/stop-back', {})}>
            {t('selftest.stopBack')}
          </button>
        </div>
      ) : v.running ? (
        <div className="space-y-2">
          <p data-selftest-running>
            ⏳{' '}
            {t('selftest.running', {
              way: v.running.way ? wayIso(t(`selftest.way.${v.running.way}`)) : '',
              name: v.running.device && v.running.way ? iso(nameOf(v.running.device, v.running.way)) : '',
              at: v.running.at + 1,
              total: v.running.total,
              step: v.running.step ? t(`selftest.step.${v.running.step}`) : t('selftest.step.screen'),
            })}
          </p>
          <button data-selftest-cancel className="border-line rounded-lg border px-3 py-1.5" disabled={sending} onClick={() => void post('/api/selftest/cancel', {})}>
            {t('selftest.cancel')}
          </button>
        </div>
      ) : (
        <div className="space-y-2">
          {busyTv && (
            <label data-selftest-anyway className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={anyway} onChange={(e) => setAnyway(e.target.checked)} />
              {t('selftest.anyway')}
            </label>
          )}
          <button data-selftest-start className="bg-accent rounded-lg px-3 py-1.5 font-medium text-black disabled:opacity-50" disabled={sending || !chosen?.ways.length} onClick={() => void post('/api/selftest/start', { screen, anyway })}>
            {t('selftest.start')}
          </button>
        </div>
      )}
      {lastRuns.map(([id, last]) => {
        const s = v.screens.find((x) => x.id === id);
        const oid = `selftest:${id}`;
        // A sound the test may have left off holds the next test of this TV until the owner says he checked it: that
        // part stays, whatever its age, and the rest of the block goes after a day or when hidden.
        const soundOpen = !last.soundChecked && !!last.leftOver?.some((x) => x.item === 'sound');
        const full = outcomes.shown(oid, last.at);
        if (!full && !soundOpen) return null;
        // "Turn it off" for an hour after the test (Core refuses it later): by then the TV has been turned off or used.
        const offer = outcomes.now - last.at < WOKE_OFFER_MS;
        return (
          <section key={id} data-selftest-result={id} data-selftest-old={full ? undefined : ''} className="border-line space-y-1 rounded-lg border p-2">
            <div className="flex items-start justify-between gap-2">
              <h4 className="text-xs font-medium">{t('selftest.resultTitle', { name: s ? iso(s.name) : t('selftest.aScreen'), when: when(last.at) })}</h4>
              {full && !soundOpen && <DismissButton what={oid} onDismiss={() => outcomes.dismiss(oid, last.at)} />}
            </div>
            {full && last.end !== 'done' && <p className="text-xs text-amber-300">{t(`selftest.end.${last.end}`, { defaultValue: '' })}</p>}
            {full && (
              <ul className="space-y-0.5">
              {last.results.map((r) => {
                const l = line(r);
                return (
                  <li key={`${r.device}-${r.way}`} data-selftest-line={l.ok ? 'ok' : 'bad'} className={`text-xs ${l.ok ? 'text-green-400' : 'text-amber-300'}`}>
                    <bdi dir={i18n.dir()}>{l.text}</bdi>
                  </li>
                );
              })}
              </ul>
            )}
            {full && !!last.changedAfter?.length && (
              <p data-selftest-changed className="text-muted text-xs">
                {t('selftest.changedAfter', { list: last.changedAfter.map((x) => t(`selftest.left.${x}`, { defaultValue: '' })).filter(Boolean).join(', ') })}
              </p>
            )}
            {full && last.stoppedBack && <p className="text-muted text-xs">{t('selftest.stoppedBack')}</p>}
            {!!last.leftOver?.length && (
              <div data-selftest-leftover className="text-xs text-amber-300">
                <p>{t('selftest.leftOverTitle')}</p>
                <ul className="list-inside list-disc">
                  {last.leftOver.filter((x) => full || x.item === 'sound').map((x, i) => (
                    <li key={i}>
                      {x.item === 'plex'
                        ? x.atSec > 0
                          ? t('selftest.leftPlexAt', { at: `\u2066${clock(x.atSec)}\u2069` })
                          : t('selftest.leftPlexNone')
                        : t(`selftest.left_${x.item}`, { name: iso(nameOf(x.device, x.way) || t('selftest.aScreen')), film: iso(v.films?.find((f) => f.key === last.ratingKey)?.title ?? t('selftest.theFilm')) })}
                      {x.item === 'sound' && !last.soundChecked && (
                        <>
                          {' '}
                          <button data-selftest-checked-sound className="border-line rounded-lg border px-2 py-0.5" disabled={sending} onClick={() => void post('/api/selftest/checked-sound', { screen: id })}>
                            {t('selftest.checkedSound')}
                          </button>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {(full ? (last.woke ?? []) : []).filter((w) => w.done || offer).map((w) => {
              const name = iso(v.screens.find((x) => x.id === `lg-${w.tv}`)?.name ?? nameOf(w.device, 'lg_plex') ?? t('selftest.aScreen'));
              return (
                <div key={w.tv} data-selftest-woke={w.done ?? 'on'} className="flex flex-wrap items-center gap-2 text-xs">
                  <span>{w.done ? t(`selftest.woke_${w.done}`, { name }) : t('selftest.wokeOn', { name })}</span>
                  {w.done !== 'off' && offer && (
                    <button data-selftest-turn-off className="border-line rounded-lg border px-2 py-1" disabled={sending} onClick={() => void post('/api/selftest/turn-off', { tv: w.tv })}>
                      {t('selftest.turnOff')}
                    </button>
                  )}
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}
