import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { usePoll } from '../hooks.ts';
import { diskHealthKey, diskMissingWords, engineHealthKey } from '../diskguards.ts';
import { notKnownOf } from '../pollflight.ts';
import { sites } from '../sites/index.ts';
import HostMoveTap from './HostMoveTap.tsx';

type Item = { id: string; level: 'ok' | 'info' | 'warn' | 'error'; params?: Record<string, string | number> };
// A failed answer (Core restarting, the tunnel's error page) keeps the last one shown: hiding the card exactly
// when something is wrong said "all is well".
// "A part of this check got no answer" comes as a header (a page of an older version would print an item it does
// not know by its raw name): it is put into the list here, as the last line.
const fetchHealth = async (): Promise<Item[]> => {
  const r = await fetch('/api/health/summary');
  if (!r.ok) throw new Error(`health ${r.status}`);
  const items = (await r.json()) as Item[];
  return notKnownOf(r.headers.get('x-cineharbor-not-known')).includes('health') ? [...items, { id: 'notKnown', level: 'info' }] : items;
};

const ICON = { ok: '✓', info: 'ℹ︎', warn: '⚠︎', error: '✕' } as const;
const COLOR = { ok: 'text-green-400', info: 'text-muted', warn: 'text-amber-300', error: 'text-red-400' } as const;
/** Where to fix each problem. */
// Each installed private site's own items (its sign-in, its helpers) have their place too, in the site's own order.
const FIX: Record<string, string> = { vpn: '/settings', port: '/settings', ...Object.assign({}, ...sites.map((s) => s.healthFix ?? {})), engines: '/settings', indexers: '/settings', hostVpn: '/settings', hostMove: '/settings' };

/** Core's engines line while the engines' host does not answer. Nothing in Settings mends it: no "Fix" link. */
/** One of the two certain disk signs (core/src/system/disksigns.ts): its key is the volume's key and the class. */
const signKey = (i: Item) => (i.id === 'diskSign' ? String(i.params?.key ?? '') : '');
/** A disk's name, or a date, kept in one direction inside the other language's sentence. */
const isolate = (s: string) => `\u2068${s}\u2069`;
const hostSilent = (i: Item) => i.id === 'engines' && i.params?.host === 'silent';
/** The move of the engines waits for one tap of the owner (an approval, or one more try): its button stands in the line. */
const hostMoveTap = (i: Item): 'approve' | 'stopped' | null => (i.id === 'hostMove' && (i.params?.state === 'approve' || i.params?.state === 'stopped') ? i.params.state : null);

/** "Is everything working?" at a glance, with what to do about anything that is not. */
export default function HealthCard() {
  const { t, i18n } = useTranslation();
  const { data: all, reload } = usePoll(fetchHealth, 60_000);
  const [open, setOpen] = useState(false);
  // "I saw it": the line goes at once; when the answer says it was not saved, it comes back and says so.
  const [seen, setSeen] = useState<string[]>([]);
  const [notSaved, setNotSaved] = useState<string[]>([]);
  // A key is hidden only until Core's answer confirms it: an answer without it lets it go, so the same disk's line shown
  // anew by a later count (the row's `seen_at` back to null) comes back on a page that stays open for days.
  useEffect(() => {
    if (all) setSeen((s) => (s.some((k) => !all.some((i) => signKey(i) === k)) ? s.filter((k) => all.some((i) => signKey(i) === k)) : s));
  }, [all]);
  const data = all?.filter((i) => !seen.includes(signKey(i)));
  if (!data?.length) return null;
  const sawIt = async (key: string) => {
    setSeen((s) => [...s, key]);
    setNotSaved((s) => s.filter((k) => k !== key));
    const ok = await fetch('/api/health/disk-sign/seen', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key }) })
      .then((r) => r.ok)
      .catch(() => false);
    if (!ok) {
      setSeen((s) => s.filter((k) => k !== key));
      setNotSaved((s) => [...s, key]);
    }
    reload();
  };
  const problems = data.filter((i) => i.level === 'warn' || i.level === 'error');
  // Engines starting or kept stopped are "info", not a problem - but nothing downloads, so "Everything works" would be false.
  const engines = data.find((i) => i.id === 'engines' && i.level === 'info');
  // Not held by anything means on their way up: "idle" alone is only the first seconds after Core (re)starts.
  const stopped = engines ? (engines.params?.held ? String(engines.params.held) : 'starting') : null;
  // With other problems the header counts them; the reason nothing downloads then stays in the list.
  // A part of the check that got no answer just now: its line is always shown, and the header does not say "Everything works".
  const notKnown = data.find((i) => i.id === 'notKnown');
  // The engines' host restarted by CineHarbor: said also when all is well again ("restarted at 10:20, downloads came back").
  const restart = data.find((i) => i.id === 'hostRestart' && i.level === 'info');
  const shown = open ? data : [...(restart ? [restart] : []), ...(stopped && problems.length ? [engines!, ...problems] : problems), ...(notKnown ? [notKnown] : [])];
  const text = (i: Item) => {
    // A disk sign: what the Mac reported, in the owner's words, with the disk's name and the dates kept in one direction.
    if (i.id === 'diskSign') {
      const p = i.params ?? {};
      const day = (x?: string | number) => (x ? isolate(new Date(String(x)).toLocaleDateString(i18n.language, { day: 'numeric', month: 'long' })) : '');
      const n = Number(p.n ?? 1);
      return t(`health.diskSign.${String(p.sign)}${n > 1 ? 'More' : ''}`, { disk: isolate(String(p.disk ?? '')), other: isolate(String(p.other ?? '')), n, date: day(p.first), last: day(p.last), again: day(p.again), defaultValue: '' });
    }
    // Engines held: the same reason as the header ("idle - a few minutes" was false: they do not start by themselves).
    if (i === engines && stopped !== 'starting') return t(`health.notRunning.${stopped}`, { defaultValue: t('health.notRunning.other') });
    // The engines' host does not answer: that is the whole line (nothing is known of the engines themselves).
    // Said with whether CineHarbor restarts it by itself (and if not, why), when Core says so.
    // The program's own name (from Core) is kept in one direction inside the other language's sentence.
    const name = isolate(String(i.params?.name ?? ''));
    if (hostSilent(i)) return i.params?.restart ? `${t('health.engines.hostSilentNow')} ${t(`health.hostSilentWhy.${i.params.restart}`, { name, defaultValue: '' })}`.trim() : t('health.engines.hostSilent');
    // Its time in the reader's own clock.
    if (i.id === 'hostRestart' && i.params?.state)
      return t(`health.hostRestart.${i.params.state}`, { name, time: i.params.at ? new Date(String(i.params.at)).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' }) : '', defaultValue: '' });
    // A Mac whose engines still run in a program CineHarbor no longer supports: where their move stands.
    if (i.id === 'hostMove' && i.params?.state)
      return t(`health.hostMove.${String(i.params.state)}${i.params.back ? 'Back' : ''}`, { from: isolate(String(i.params.from ?? '')), to: isolate(String(i.params.to ?? '')), defaultValue: t(`health.hostMove.${String(i.params.state)}`, { from: isolate(String(i.params.from ?? '')), to: isolate(String(i.params.to ?? '')), defaultValue: '' }) });
    // The start waits for a library disk that is not connected: said by its name, and that nothing was deleted.
    const missing = i.id === 'engines' && i.level === 'error' && i.params?.disk === 'library_disk_missing' ? diskMissingWords(i.params?.name) : null;
    if (missing) return t(missing.key, { name: missing.name });
    // The start waits for a library disk: the card in Settings says what is there; a restart cannot help.
    const disk = engineHealthKey(i);
    if (disk) return t(disk);
    // A library on several disks: the figure is the main disk's, and the line says so.
    const main = diskHealthKey(i);
    if (main) return t(main, i.params);
    // How the Mac is connected: two different warnings share the level, so the line goes by its state.
    if (i.id === 'network' && i.params?.state) return t(`health.network.${i.params.state}`, { ...i.params, defaultValue: '' });
    const params = i.id === 'engines' && i.params?.phase ? { ...i.params, phase: t(`health.enginePhase.${i.params.phase}`, { defaultValue: t('health.enginePhase.other') }) } : i.params;
    return t(`health.${i.id}.${i.level}`, { ...params, defaultValue: t(`health.${i.id}.any`, { ...params, defaultValue: i.id }) });
  };
  return (
    <div className={`bg-panel mb-6 rounded-xl border p-3 text-sm ${problems.some((p) => p.level === 'error') ? 'border-red-500/40' : problems.length ? 'border-amber-400/40' : 'border-line'}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Red as soon as one of them is an error, like the card's border. */}
        <span className={problems.some((p) => p.level === 'error') ? 'text-red-400' : problems.length ? 'text-amber-300' : stopped || notKnown ? 'text-muted' : 'text-green-400'}>
          {problems.length
            ? t(problems.length === 1 ? 'health.problemsOne' : 'health.problems', { n: problems.length })
            : stopped
              ? `${stopped === 'starting' ? '⏳' : '⏸'} ${t(`health.notRunning.${stopped}`, { defaultValue: t('health.notRunning.other') })}`
              : notKnown
                ? t('offline.unknownNow')
                : `✓ ${t('health.allGood')}`}
        </span>
        <button className="text-muted text-xs underline" onClick={() => setOpen(!open)}>
          {open ? t('health.less') : t('health.details')}
        </button>
      </div>
      {shown.length > 0 && (
        <ul className="mt-2 space-y-1">
          {shown.map((i) => (
            <li key={i.id + String(i.params?.key ?? '')} className="flex items-start gap-2">
              <span className={`${COLOR[i.level]} w-4 shrink-0 text-center`}>{ICON[i.level]}</span>
              <span className="min-w-0 flex-1 break-words">
                {text(i)}
                {(() => {
                  const tap = hostMoveTap(i);
                  return tap ? <HostMoveTap state={tap} to={isolate(String(i.params?.to ?? ''))} done={reload} /> : null;
                })()}
                {(i.level === 'warn' || i.level === 'error') && FIX[i.id] && !hostSilent(i) && !hostMoveTap(i) && (
                  <>
                    {' '}
                    <Link className="text-accent underline" to={FIX[i.id]}>{t('health.fix')}</Link>
                  </>
                )}
                {i.id === 'diskSign' && (
                  <span className="mt-1 flex flex-wrap items-center gap-2">
                    <button className="text-accent text-xs underline" onClick={() => void sawIt(signKey(i))}>
                      {t('health.diskSign.seen')}
                    </button>
                    {notSaved.includes(signKey(i)) && <span className="text-xs text-red-400">{t('health.diskSign.seenFailed')}</span>}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
