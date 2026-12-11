import { useEffect, useRef, useState } from 'react';
import AppleTvRemote from './AppleTvRemote.tsx';
import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';
import { askConfirm } from './ConfirmDialog.tsx';
import Sheet, { useSheetClose } from './Sheet.tsx';
import { PathLine, ScreenPathRow, useScreen } from './ScreenPath.tsx';
import { AirPlayPart, useAirViews } from './AirPlay.tsx';
import { DismissButton, useOutcomes } from './Outcome.tsx';

type TryState = 'asking' | 'code' | 'verifying';
type Order = 'wake' | 'sleep' | 'plex' | 'play';
interface Box {
  id: string;
  name: string | null;
  model: string | null;
  kind: { name: string; year: number } | null;
  found: boolean;
  canPair: 'yes' | 'off' | 'not_offered' | 'not_said';
  paired: boolean;
  pairedAt?: number | null;
  check: { at: number; result: 'good' | 'refused' | 'no_answer' | 'unclear' } | null;
  checking?: boolean;
  asking?: boolean;
  asked?: { at: number; power: 'awake' | 'asleep' | 'unknown'; woke?: boolean; plex: 'yes' | 'no' | 'unknown'; plexAt?: number | null } | null;
  askFailed?: string;
  /** Slice 2: the order running now, the last order and how it ended, the last power state said, and whether Plex's id is kept. */
  acting?: Order | null;
  act?: { at: number; what: Order; code: string; after: 'awake' | 'asleep' | 'unknown' | null; profile?: string; wokeFirst?: boolean } | null;
  power?: { at: number; state: 'awake' | 'asleep' | 'unknown'; source?: 'asking' | 'order' | 'plex' | 'read' } | null;
  plexKept?: boolean;
  /** Slice 3: the box's profiles (a handle and the name, for this screen only), and the one chosen for Plex. */
  accounts?: { key: string; name: string }[] | null;
  profile?: string | null;
  /** When a chosen profile was let go because the box no longer lists it; null once the owner chooses again. */
  profileLost?: number | null;
  pairing: { try: string; state: TryState; since: number; until: number } | null;
  last: { try: string; end: 'paired' | 'failed' | 'cancelled'; error?: string; seconds?: number; at: number } | null;
}
interface List {
  looking: boolean;
  lookedAt: number | null;
  look: 'never' | 'ok' | 'none' | 'failed' | 'not_a_mac';
  boxes: Box[];
  pairing: { box: string; state: TryState } | null;
  now: number;
}
const post = (path: string, body?: unknown) =>
  fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }).then(async (r) => ({ ok: r.ok, b: (await r.json().catch(() => ({}))) as { error?: string; try?: string; seconds?: number } }));

/**
 * Settings → TVs → Apple TV: the Apple TVs found on the home network, and pairing one with the code its TV shows.
 * Opening the card looks for them (a question on the network: nothing shows on any TV). A TV shows a code only
 * after a tap on "Pair" here.
 */
export default function AppleTvPanel() {
  const { t, i18n } = useTranslation();
  const [tick, setTick] = useState(0);
  const [fast, setFast] = useState(true);
  // Which box's pairing dialog is open, with the try this page started or joined (null until Core named it).
  const [open, setOpen] = useState<{ id: string; try: string | null; n: number; error?: string; seconds?: number } | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const [msg, setMsg] = useState<{ id: string; text: string } | null>(null);
  /** The box whose remote is shown on its card (one at a time); closing it, or leaving the page, lets the box go. */
  const [remoteFor, setRemoteFor] = useState<string | null>(null);
  // The box whose connection the owner asked to check here, and when: its result is said once the check has ended.
  const [asked, setAsked] = useState<{ id: string; at: number } | null>(null);
  // "The check contacts the Apple TV" stands under the action until it was used once on this device.
  const [told, setTold] = useState(() => {
    try {
      return localStorage.getItem('cineharbor.atvCheckTold') === '1';
    } catch {
      return false;
    }
  });
  // The same for "Ask the Apple TV": what asking does to a box stands under the rows until it was used once here.
  const [askTold, setAskTold] = useState(() => {
    try {
      return localStorage.getItem('cineharbor.atvAskTold') === '1';
    } catch {
      return false;
    }
  });
  // Every second while something is going on (a look, a pairing, the dialog), else quietly.
  const { data: list } = usePoll(() => fetch('/api/appletvs').then((r) => r.json() as Promise<List>), fast ? 1000 : 15_000, [tick]);
  // How far this device's clock is from Core's, so the countdown is the same on every device.
  const skew = useRef(0);
  // Playing directly (AirPlay): read again with every read of the list.
  const air = useAirViews(list);
  const airPairing = Object.values(air).some((v) => v.phase === 'pairing');
  useEffect(() => {
    if (list) skew.current = Date.now() - list.now;
    setFast(!!open || !!list?.looking || !!list?.pairing || !list || airPairing || !!list.boxes.some((b) => b.checking || b.asking || b.acting));
  }, [list, open, airPairing]);
  const refresh = () => setTick((x) => x + 1);
  // The path to the screen of each box (screen-path-1), and the time of the last Wake or Open Plex tapped here.
  const { screen, reload: reloadScreen } = useScreen(tick);
  const [orderAt, setOrderAt] = useState<{ id: string; at: number } | null>(null);
  // What came of the last order, asking or check: shown for a day, or until the owner hides it (kept by Core).
  const outcomes = useOutcomes();
  /** A past outcome's line with its "×" at the end. */
  const pastLine = (id: string, at: number, text: string, attrs: Record<string, string>, className: string) => (
    <span {...attrs} role="status" className={`flex w-full items-start gap-1 text-xs ${className}`}>
      <span className="min-w-0 flex-1">{text}</span>
      <DismissButton what={id} onDismiss={() => outcomes.dismiss(id, at)} />
    </span>
  );
  const look = () => {
    setFast(true);
    void post('/api/appletvs/look').catch(() => null).then(refresh);
  };
  // One look when the card is opened.
  useEffect(look, []);

  const errText = (e?: string, seconds?: number) => {
    if (e === 'wait') {
      const n = Math.max(1, Math.ceil((seconds ?? 60) / 60));
      return n === 1 ? t('atv.err.waitOne') : t('atv.err.wait', { n });
    }
    return t(`atv.err.${e === 'gone' ? 'restarted' : e === 'pairing_off' ? 'not_allowed' : (e ?? 'x')}`, { defaultValue: t('atv.err.x') });
  };
  const nameOf = (b: Box) => b.name ?? t('atv.asleep');
  /** The owner's tap on Pair: the only thing that makes a TV show a code. */
  const pair = async (b: Box) => {
    setMsg(null);
    setFast(true);
    const r = await post(`/api/appletvs/${b.id}/pair`).catch(() => null);
    // The dialog that is already open for this box stays the same dialog (a "try again" inside it).
    const here = openRef.current?.id === b.id;
    if (r?.ok) setOpen((o) => ({ id: b.id, try: r.b.try ?? null, n: o?.id === b.id ? o.n : Date.now() }));
    else if (here) setOpen((o) => (o ? { ...o, error: r?.b.error ?? 'x', seconds: r?.b.seconds } : o));
    else setMsg({ id: b.id, text: errText(r?.b.error ?? 'x', r?.b.seconds) });
    refresh();
  };
  /** The owner's tap on "Check the connection": Core contacts the box only now. */
  const check = async (b: Box) => {
    setMsg(null);
    setFast(true);
    const r = await post(`/api/appletvs/${b.id}/check`).catch(() => null);
    if (r?.ok) setAsked({ id: b.id, at: Date.now() - skew.current });
    else setMsg({ id: b.id, text: r?.b.error === 'busy' ? t('atv.checkBusy') : errText(r?.b.error ?? 'x') });
    try {
      localStorage.setItem('cineharbor.atvCheckTold', '1');
    } catch {
      /* said again next time */
    }
    setTold(true);
    refresh();
  };
  /** The owner's tap on "Ask the Apple TV": is it awake, is Plex on it. Core contacts the box only now, and changes nothing on it. */
  const ask = async (b: Box) => {
    setMsg(null);
    setFast(true);
    const r = await post(`/api/appletvs/${b.id}/ask`).catch(() => null);
    if (!r?.ok) setMsg({ id: b.id, text: r?.b.error === 'busy' ? t('atv.askBusy') : errText(r?.b.error ?? 'x') });
    try {
      localStorage.setItem('cineharbor.atvAskTold', '1');
    } catch {
      /* said again next time */
    }
    setAskTold(true);
    refresh();
  };
  /** A time of Core's as the owner reads it: the hour and minute for today, with the date before it for an earlier day. */
  const when = (at: number) => {
    const d = new Date(at + skew.current);
    const time = d.toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString(i18n.language, { day: 'numeric', month: 'short' })}, ${time}`;
  };
  /** Is this time of Core's on an earlier day than today? Then the sentence says "on <date>", not "at <hour>". */
  const otherDay = (at: number) => new Date(at + skew.current).toDateString() !== new Date().toDateString();
  /** What a box said when asked, in the past and with its time: it was true then. `older`: said before an asking that failed since. */
  const askedText = (a: NonNullable<Box['asked']>, older: boolean) => {
    const plex = t(`atv.askPlex.${a.plex}`);
    return t(older ? 'atv.askedOlder' : otherDay(a.at) ? 'atv.askedDay' : 'atv.asked', {
      time: when(a.at),
      power: t(`atv.askPower.${a.woke ? 'woke' : a.power}`),
      plex: a.plexAt ? t(otherDay(a.plexAt) ? 'atv.askPlexOlderDay' : 'atv.askPlexOlder', { plex, time: when(a.plexAt) }) : plex,
    });
  };
  /** The owner's tap on Wake, Put to sleep or Open Plex: Core sends the order only now, once. */
  const order = async (b: Box, what: Order) => {
    setMsg(null);
    setFast(true);
    if (what === 'wake' || what === 'plex') setOrderAt({ id: b.id, at: Date.now() });
    const r = await post(`/api/appletvs/${b.id}/order`, { what }).catch(() => null);
    if (!r?.ok) setMsg({ id: b.id, text: r?.b.error === 'busy' ? t('atv.askBusy') : errText(r?.b.error ?? 'x') });
    refresh();
  };
  /** How the last order ended, in the past and with its time. */
  const actText = (a: NonNullable<Box['act']>) => {
    // Open Plex on a box that was not awake: it was woken first, in the same tap; said after what came of it.
    const woke = (a.what === 'plex' || a.what === 'play') && a.wokeFirst && a.code !== 'cut' ? ` ${t('atv.actWokeFirst')}` : '';
    return actWords(a) + woke;
  };
  const actWords = (a: NonNullable<Box['act']>) => {
    const at = t(otherDay(a.at) ? 'atv.actOn' : 'atv.actAt', { time: when(a.at) });
    // After a switch tvOS may bring Plex back by itself and not take our request to open it: not a failure.
    if (a.code === 'plex_after_switch') return t('atv.actPlexAfterSwitch', { when: at });
    // Play from a title's page: playing (seen in Plex), sent and not seen, or Plex opened for the remote.
    if (['playing', 'sent_not_seen', 'plex_open_choose', 'other_item', 'other_item_stopped', 'search_not_open', 'not_typed', 'search_none', 'show_open', 'no_title', 'box_playing', 'box_paused_same', 'not_stopped', 'plex_not_reopened'].includes(a.code)) return t(`atv.actPlay.${a.code}`, { when: at });
    // A failure carries its time like every other line of the row.
    if (a.code !== 'done') return t('atv.actFailed', { when: at, what: t(`atv.actFail.${a.code}`, { defaultValue: t('atv.actFail.x') }) });
    // Open Plex: what came of the switch to the chosen profile, when one was chosen.
    if (a.what === 'plex') return t(a.profile === 'switched' ? 'atv.actPlexSwitched' : a.profile === 'not_listed' ? 'atv.actPlexGone' : a.profile && a.profile !== 'none' ? 'atv.actPlexNoSwitch' : 'atv.actPlex', { when: at });
    return t(a.what === 'wake' ? 'atv.actWake' : 'atv.actSleep', { when: at, after: t(`atv.after.${a.what}.${a.after ?? 'unknown'}`) });
  };
  /**
   * The box's power when it is known and under five minutes old (by Core's clock): then only the button that changes
   * it is offered. Not known, or older: both Wake and Put to sleep (P4).
   */
  const freshPower = (b: Box) => (b.power && b.power.state !== 'unknown' && list && list.now - b.power.at < 5 * 60_000 ? b.power.state : null);
  // The card is shown: Core reads each paired box's power once (the power question only, once a minute at most).
  const readAsked = useRef(false);
  useEffect(() => {
    if (readAsked.current || !list?.boxes.some((b) => b.paired)) return;
    readAsked.current = true;
    void post('/api/appletvs/power').catch(() => {});
  }, [list]);
  /** The owner's choice of the profile for Plex: saved at once; nothing is sent to the box. */
  const chooseProfile = async (b: Box, account: string | null) => {
    setMsg(null);
    const r = await post(`/api/appletvs/${b.id}/profile`, { account }).catch(() => null);
    if (!r?.ok) setMsg({ id: b.id, text: errText(r?.b.error ?? 'x') });
    refresh();
  };
  const forget = async (b: Box) => {
    // A device's name stands on its own in the sentence, whichever way the sentence runs.
    if (!(await askConfirm(t('atv.forgetConfirm', { name: `⁨${nameOf(b)}⁩` }), { danger: true, yes: t('atv.forgetYes') }))) return;
    const r = await post(`/api/appletvs/${b.id}/forget`).catch(() => null);
    if (!r?.ok) setMsg({ id: b.id, text: errText(r?.b.error ?? 'x') });
    refresh();
  };

  const boxes = list?.boxes ?? [];
  const openBox = open ? boxes.find((b) => b.id === open.id) : undefined;
  return (
    <div className="bg-panel border-line mt-3 space-y-3 rounded-xl border p-4 text-sm" data-atv-panel>
      <h3 className="font-medium">
        <bdi dir="ltr">{t('atv.title')}</bdi>
      </h3>
      <p className="text-muted">{t('atv.help')}</p>
      <div className="space-y-2">
        {boxes.map((b) => (
          <div key={b.id} data-atv-box={b.paired ? 'paired' : b.found && b.canPair === 'off' ? 'cannot' : 'not-paired'} className="border-line flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border p-2">
            <span className="font-medium">{b.name ? <bdi dir="ltr">{b.name}</bdi> : t('atv.asleep')}</span>
            <span className="text-muted text-xs">
              {b.kind ? <bdi dir="ltr">{`${b.kind.name}, ${b.kind.year}`}</bdi> : b.model ? t('atv.kindUnknown', { model: `⁦${b.model}⁩` }) : ''}
            </span>
            {b.paired ? (
              // A box that no longer accepts the pairing is not called "paired" in green: its red line says what it is.
              b.check?.result !== 'refused' && <span className="text-xs text-green-400">{t('atv.paired')}</span>
            ) : b.found && b.canPair === 'off' ? (
              <span className="text-xs text-amber-300">{t('atv.cannot')}</span>
            ) : (
              <span className="text-muted text-xs">{t('atv.notPaired')}</span>
            )}
            <span className="ms-auto flex flex-wrap items-center gap-2">
              {b.pairing && open?.id !== b.id ? (
                <button className="border-line rounded-lg border px-2 py-0.5 text-xs" onClick={() => setOpen({ id: b.id, try: b.pairing!.try, n: Date.now() })}>
                  {t('atv.typeCode')}
                </button>
              ) : (
                !(b.found && b.canPair === 'off') &&
                !b.paired &&
                b.found && (
                  <button data-atv-pair className="border-line rounded-lg border px-2 py-0.5 text-xs disabled:opacity-50" disabled={!b.found} onClick={() => void pair(b)}>
                    {b.paired ? t('atv.pairAgain') : t('atv.pair')}
                  </button>
                )
              )}
            </span>
            {/* A paired box: what the owner may tell it, as buttons; then what is about the pairing itself, as quiet links. */}
            {b.paired && (
              <span data-atv-orders className="flex w-full flex-wrap items-center gap-2">
                {/* Wake or Put to sleep by what the box said less than a minute ago; both when that is not known. */}
                {freshPower(b) !== 'awake' && (
                  <button data-atv-order="wake" className="border-line rounded-lg border px-2 py-0.5 text-xs disabled:opacity-50" disabled={!!b.acting || !!b.asking} onClick={() => void order(b, 'wake')}>
                    {t('atv.wake')}
                  </button>
                )}
                {freshPower(b) !== 'asleep' && (
                  <button data-atv-order="sleep" className="border-line rounded-lg border px-2 py-0.5 text-xs disabled:opacity-50" disabled={!!b.acting || !!b.asking} onClick={() => void order(b, 'sleep')}>
                    {t('atv.sleep')}
                  </button>
                )}
                {/* Open Plex only by the id the box itself listed: with none kept, the button says to ask first. */}
                <button data-atv-order="plex" className="border-line rounded-lg border px-2 py-0.5 text-xs disabled:opacity-50" disabled={!b.plexKept || !!b.acting || !!b.asking} onClick={() => void order(b, 'plex')}>
                  {b.plexKept ? t('atv.openPlex') : b.asked?.plex === 'no' ? t('atv.openPlexNotFound') : t('atv.openPlexAskFirst')}
                </button>
                <button data-atv-ask className="border-line rounded-lg border px-2 py-0.5 text-xs disabled:opacity-50" disabled={!!b.asking || !!b.acting} onClick={() => void ask(b)}>
                  {t('atv.ask')}
                </button>
                <button
                  data-atv-remote-open
                  aria-pressed={remoteFor === b.id}
                  className={`rounded-lg border px-2 py-0.5 text-xs ${remoteFor === b.id ? 'bg-accent border-transparent text-black' : 'border-line'}`}
                  onClick={() => setRemoteFor(remoteFor === b.id ? null : b.id)}
                >
                  {t('atv.remoteOpen')}
                </button>
              </span>
            )}
            {b.paired && remoteFor === b.id && <AppleTvRemote id={b.id} />}
            {/* The profile to switch to before Plex opens: the box's own profiles, by name, on this screen only. */}
            {b.paired &&
              (b.accounts ? (
                <>
                  <label data-atv-profile className="text-muted flex w-full flex-wrap items-center gap-2 text-xs">
                    <span>{t('atv.profileLabel')}</span>
                    <select
                      className="bg-bg border-line max-w-full rounded-lg border px-2 py-0.5 text-xs"
                      value={b.profile ?? ''}
                      onChange={(e) => void chooseProfile(b, e.target.value || null)}
                    >
                      <option value="">{t('atv.profileNone')}</option>
                      {b.accounts.map((a) => (
                        <option key={a.key} value={a.key} dir="auto">
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {b.profileLost != null && !b.profile && (
                    <span data-atv-profile-lost className="w-full text-xs text-amber-300">
                      {t('atv.profileLost')}
                    </span>
                  )}
                </>
              ) : (
                <span data-atv-profile="unknown" className="text-muted w-full text-xs">
                  {t('atv.profileAskFirst')}
                </span>
              ))}
            {b.paired && (
              <span className="flex w-full flex-wrap items-center gap-x-3 gap-y-1">
                <button data-atv-check className="text-muted text-xs underline disabled:opacity-50" disabled={!!b.checking} onClick={() => void check(b)}>
                  {t('atv.check')}
                </button>
                <button data-atv-pair className="text-muted text-xs underline disabled:opacity-50" disabled={!b.found} onClick={() => void pair(b)}>
                  {t('atv.pairAgain')}
                </button>
                <button className="text-muted text-xs underline" onClick={() => void forget(b)}>
                  {t('atv.forget')}
                </button>
              </span>
            )}
            {b.pairing && open?.id !== b.id && <span className="w-full text-xs text-amber-300">⏳ {t('atv.inProgress')}</span>}
            {b.paired && b.checking && <span className="text-muted w-full text-xs">⏳ {t('atv.checkRunning')}</span>}
            {b.paired && !b.checking && asked?.id === b.id && b.check?.result === 'good' && b.check.at >= asked.at - 2000 && (
              <span data-atv-check-good className="w-full text-xs text-green-400">{t('atv.checkGood')}</span>
            )}
            {b.paired && b.asking && <span className="text-muted w-full text-xs">⏳ {t('atv.askRunning')}</span>}
            {b.paired && b.acting && <span className="text-muted w-full text-xs">⏳ {t(`atv.running.${b.acting}`)}</span>}
            {/* The last order, when it is newer than the last asking: what came of it, in the past with its time. */}
            {b.paired &&
              !b.acting &&
              b.act &&
              (!b.asked || b.act.at >= b.asked.at) &&
              outcomes.shown(`atv-act:${b.id}`, b.act.at) &&
              pastLine(`atv-act:${b.id}`, b.act.at, actText(b.act), { 'data-atv-act': b.act.code }, ['done', 'plex_after_switch', 'playing', 'sent_not_seen', 'plex_open_choose', 'other_item', 'search_none', 'show_open'].includes(b.act.code) ? 'text-muted' : 'text-amber-300')}
            {/* What the box said when it was last asked: whether it was awake, and whether Plex is on it. */}
            {/* An asking that failed stands first; what the box said before it stands under it, as older. */}
            {b.paired && !b.asking && b.askFailed && (
              <span data-atv-ask-failed role="status" className="w-full text-xs text-amber-300">
                {t(`atv.askFail.${b.askFailed}`, { defaultValue: t('atv.askFail.x') })}
              </span>
            )}
            {b.paired &&
              !b.asking &&
              b.asked &&
              !(b.act && b.act.at >= b.asked.at && !b.acting) &&
              outcomes.shown(`atv-asked:${b.id}`, b.asked.at) &&
              pastLine(`atv-asked:${b.id}`, b.asked.at, askedText(b.asked, !!b.askFailed), { 'data-atv-asked': b.askFailed ? 'older' : 'last' }, 'text-muted')}
            {/* A refusal is true now (pair again); a box not found now is too. A check that got no answer, or no clear
                one, is a past outcome like the others. */}
            {b.paired && b.check?.result === 'refused' && <span className="w-full text-xs text-red-400">{t('atv.checkRefused')}</span>}
            {b.paired && !b.found && b.check?.result !== 'refused' && <span className="text-muted w-full text-xs">{t('atv.checkNoAnswer')}</span>}
            {b.paired && b.found && b.check && (b.check.result === 'no_answer' || b.check.result === 'unclear') && outcomes.shown(`atv-check:${b.id}`, b.check.at) &&
              pastLine(`atv-check:${b.id}`, b.check.at, t(b.check.result === 'no_answer' ? 'atv.checkNoAnswer' : 'atv.checkUnclear'), { 'data-atv-check-end': b.check.result }, 'text-muted')}
            {msg?.id === b.id && <span role="status" className="w-full text-xs text-red-400">{msg.text}</span>}
            {orderAt?.id === b.id && <PathLine device={`atv-${b.id}`} since={orderAt.at} />}
            {(b.found || b.paired) && <ScreenPathRow device={`atv-${b.id}`} screen={screen} reload={reloadScreen} />}
            {(b.found || air[b.id]?.paired) && <AirPlayPart id={b.id} name={nameOf(b)} found={b.found} view={air[b.id]} refresh={refresh} />}
          </div>
        ))}
        {/* Under the rows, once, until "Check the connection" was used on this device: what the check does to a box. */}
        {!told && boxes.some((b) => b.paired) && (
          <p data-atv-check-note className="text-muted text-xs">
            {t('atv.check')}: {t('atv.checkNote')}
          </p>
        )}
        {!askTold && boxes.some((b) => b.paired) && (
          <p data-atv-ask-note className="text-muted text-xs">
            {t('atv.ask')}: {t('atv.askNote')}
          </p>
        )}
        {/* Once, whenever a box is paired: what waking one may do to its TV. */}
        {boxes.some((b) => b.paired) && (
          <p data-atv-wake-note className="text-muted text-xs">
            {t('atv.wakeNote')}
          </p>
        )}
        {boxes.some((b) => b.found) && (
          <p data-air-note className="text-muted text-xs">
            <bdi>{t('air.title')}</bdi>: {t('air.help')}
          </p>
        )}
        {/* Once for all of them: the setting belongs to the home, not to one box. */}
        {boxes.some((b) => b.found && b.canPair === 'off') && (
          <p data-atv-off className="text-muted text-xs">
            {t('atv.pairOff')}
          </p>
        )}
        {list && !boxes.length && !list.looking && (
          <p className="text-muted">{t(list.look === 'not_a_mac' ? 'atv.notMac' : list.look === 'failed' ? 'atv.lookFailed' : 'atv.none')}</p>
        )}
        {list && boxes.length > 0 && !list.looking && list.look === 'failed' && <p className="text-muted text-xs">{t('atv.lookFailed')}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button className="border-line rounded-lg border px-3 py-1 text-xs disabled:opacity-50" disabled={!list || list.looking} onClick={look}>
          {list?.looking || !list ? t('atv.looking') : t('atv.lookAgain')}
        </button>
      </div>
      {open && (
        <Sheet key={open.n} id="atv-pair" title={t('atv.dialogTitle', { name: `⁨${openBox ? nameOf(openBox) : 'Apple TV'}⁩` })} onClose={() => setOpen(null)}>
          <PairDialog
            box={openBox}
            mine={open}
            loaded={!!list}
            skew={skew.current}
            errText={errText}
            setTry={(tr) => setOpen((o) => (o ? { ...o, try: tr, error: undefined } : o))}
            again={() => openBox && void pair(openBox)}
            refresh={refresh}
          />
        </Sheet>
      )}
    </div>
  );
}

/**
 * The dialog of one pairing. What it shows follows Core's word about the box (asked every second), so a second
 * device, a lost answer or a restart of Core in the middle all read right: the try this page holds is either
 * going on, or ended with a result, or gone (Core restarted: "start again").
 */
function PairDialog({ box, mine, loaded, skew, errText, setTry, again, refresh }: { box: Box | undefined; mine: { id: string; try: string | null; n: number; error?: string; seconds?: number }; loaded: boolean; skew: number; errText: (e?: string, seconds?: number) => string; setTry: (t: string) => void; again: () => void; refresh: () => void }) {
  const { t } = useTranslation();
  const close = useSheetClose();
  const [digits, setDigits] = useState(['', '', '', '']);
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const inputs = useRef<(HTMLInputElement | null)[]>([]);
  const [, setSecond] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setSecond((x) => x + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  const going = box?.pairing ?? null;
  // For a moment after a tap on Pair the list on the page is still the one from before the tap: until Core's next
  // word (two seconds at most) the dialog waits, and says neither "paired" nor "start again" from the old list.
  const born = useRef({ try: mine.try, at: Date.now() });
  if (born.current.try !== mine.try) born.current = { try: mine.try, at: Date.now() };
  const young = Date.now() - born.current.at < 2000;
  // Was the box paired while this dialog was open (by Core's clock)? Only then is "Paired" this dialog's news: a box
  // paired long ago whose new try vanished (Core restarted in the middle) is told "start again", as is true.
  const pairedHere = !!box?.paired && typeof box.pairedAt === 'number' && box.pairedAt >= mine.n - skew - 2000;
  // A pairing going on for this box that another device started: this page joins it.
  useEffect(() => {
    if (going && mine.try !== going.try && !mine.try) setTry(going.try);
  }, [going?.try]);
  const state = going && (!mine.try || going.try === mine.try) ? going.state : null;
  useEffect(() => {
    if (state === 'code') inputs.current[0]?.focus();
    if (state !== 'code') setDigits(['', '', '', '']);
  }, [state]);
  const ended = !going && box?.last && (!mine.try || box.last.try === mine.try) ? box.last : null;
  // Cancelled (here or on another device): there is nothing to say.
  useEffect(() => {
    if (ended?.end === 'cancelled') close();
  }, [ended?.end]);

  const code = digits.join('');
  const send = async () => {
    if (code.length !== 4 || sending || !box) return;
    setSending(true);
    setNote(null);
    const r = await post(`/api/appletvs/${box.id}/code`, { code, try: mine.try ?? undefined }).catch(() => null);
    setSending(false);
    // "Already being checked" is the truth when two devices sent the code; anything else is said, and the code can be typed again.
    if (!r?.ok && r?.b.error !== 'already' && r?.b.error !== 'gone') setNote(errText(r?.b.error ?? 'x'));
    refresh();
  };
  const type = (i: number, value: string) => {
    const only = value.replace(/\D/g, '');
    // A whole code pasted, or filled in by the phone, lands in the four boxes.
    const next = [...digits];
    if (only.length > 1) for (let k = 0; k < 4; k++) next[k] = only[k] ?? '';
    else next[i] = only;
    setDigits(next);
    inputs.current[Math.min(3, only.length > 1 ? only.length - 1 : only ? i + 1 : i)]?.focus();
  };
  const cancel = async () => {
    if (box && going) await post(`/api/appletvs/${box.id}/cancel`).catch(() => null);
    refresh();
    close();
  };
  const left = going ? Math.max(0, Math.ceil((going.until - (Date.now() - skew)) / 1000)) : 0;
  const clock = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  const button = 'border-line rounded-lg border px-3 py-1.5 text-sm';
  const main = 'bg-accent rounded-lg px-4 py-1.5 text-sm font-medium text-black disabled:opacity-50';

  let body;
  if (mine.error)
    body = (
      <>
        <p role="status" className="text-amber-300">{errText(mine.error, mine.seconds)}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button className={button} onClick={close}>{t('atv.close')}</button>
        </div>
      </>
    );
  else if (state === 'asking') body = <p className="text-muted">⏳ {t('atv.asking')}</p>;
  else if (state === 'code')
    body = (
      <>
        <p>{t('atv.code')}</p>
        <div dir="ltr" className="flex justify-center gap-2">
          {digits.map((d, i) => (
            <input
              key={i}
              ref={(el) => void (inputs.current[i] = el)}
              value={d}
              inputMode="numeric"
              autoComplete={i === 0 ? 'one-time-code' : 'off'}
              maxLength={4}
              aria-label={t('atv.digit', { n: i + 1 })}
              className="bg-bg border-line h-14 w-12 rounded-lg border text-center text-2xl"
              onChange={(e) => type(i, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Backspace' && !d && i > 0) inputs.current[i - 1]?.focus();
                if (e.key === 'Enter') void send();
              }}
            />
          ))}
        </div>
        <p className="text-muted text-xs">
          {t('atv.codeLeft', { time: `⁦${clock}⁩` })} {t('atv.codeAway')}
        </p>
        {note && <p role="status" className="text-xs text-red-400">{note}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button className={button} onClick={() => void cancel()}>{t('common.cancel')}</button>
          <button data-atv-send className={main} disabled={code.length !== 4 || sending} onClick={() => void send()}>{t('atv.send')}</button>
        </div>
      </>
    );
  else if (state === 'verifying') body = <p className="text-muted">⏳ {t('atv.checking')}</p>;
  // Paired by this dialog's try, and the end of the try is no longer kept (ten minutes passed, or Core restarted
  // since): the dialog left open still says so, not "start again".
  else if (ended?.end === 'paired' || (loaded && !young && !going && !ended && pairedHere))
    body = (
      <>
        <p className="text-green-400">{t('atv.done')}</p>
        <div className="flex justify-end">
          <button className={main} onClick={close}>{t('atv.close')}</button>
        </div>
      </>
    );
  else if (!loaded || (young && !ended) || (going && mine.try && going.try !== mine.try)) body = <p className="text-muted">⏳ {t('atv.asking')}</p>;
  else {
    // Ended with a reason; or this page's try is nowhere: Core restarted in the middle and the try went with it.
    const error = ended?.end === 'failed' ? ended.error : 'restarted';
    const waits = error === 'wait' || error === 'too_many';
    body = (
      <>
        <p role="status" className="text-amber-300">{errText(error, ended?.seconds)}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button className={button} onClick={close}>{t('atv.close')}</button>
          {!waits && box?.found && (
            <button data-atv-again className={main} onClick={again}>{t('atv.tryAgain')}</button>
          )}
        </div>
      </>
    );
  }
  return (
    <li className="space-y-4 px-4 py-4 text-sm" data-atv-dialog={mine.error ? 'refused' : (state ?? ended?.end ?? (!loaded || young ? 'asking' : pairedHere ? 'paired' : 'gone'))}>
      {body}
    </li>
  );
}
