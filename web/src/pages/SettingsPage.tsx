import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError, isNoAnswer, type Settings } from '../api.ts';
import { afterRestart, askRestart } from '../restartstage.ts';
import { askConfirm } from '../components/ConfirmDialog.tsx';
import { usePoll, useVpnPicture } from '../hooks.ts';
import EnginesPanel from '../components/EnginesPanel.tsx';
import RulesEditor from '../components/RulesEditor.tsx';
import { VpnStep } from './Setup.tsx';
import { OTHER_PROVIDERS } from '../vpnproviders.ts';
import { kept } from '../vpndraft.ts';
import { endedSays, ENDED_OK_MS, placeOffered, type VpnPicture } from '../vpnpicture.ts';
import VpnLocationPicker from '../components/VpnLocationPicker.tsx';
import SubtitleMarks from '../components/SubtitleMarks.tsx';
import SubtitleAccounts from '../components/SubtitleAccounts.tsx';
import UpdatesPanel from '../components/UpdatesPanel.tsx';
import DiagnosticsPanel from '../components/DiagnosticsPanel.tsx';
import PlexConnect from '../components/PlexConnect.tsx';
import SoundPanel from '../components/SoundPanel.tsx';
import IndexersPanel from '../components/IndexersPanel.tsx';
import TelegramPanel from '../components/TelegramPanel.tsx';
import RemotePanel from '../components/RemotePanel.tsx';
import CleanupPanel from '../components/CleanupPanel.tsx';
import LibraryMovePanel from '../components/LibraryMovePanel.tsx';
import { StopEverything } from '../components/StopEverything.tsx';
import LibraryDisksPanel from '../components/LibraryDisksPanel.tsx';
import BackupPanel from '../components/BackupPanel.tsx';
import { MoveMacPanel } from '../components/MoveMac.tsx';
import TvPanel from '../components/TvPanel.tsx';
import AppleTvPanel from '../components/AppleTvPanel.tsx';
import DevicesPanel from '../components/DevicesPanel.tsx';
import SelfTestPanel from '../components/SelfTestPanel.tsx';
import { SwitchersCard } from '../components/ScreenPath.tsx';
import ViewingPanel from '../components/ViewingPanel.tsx';
import AndroidAppPanel from '../components/AndroidAppPanel.tsx';
import LibrarySizePanel from '../components/LibrarySizePanel.tsx';
import HostPanel from '../components/HostPanel.tsx';
import { cardsAboveDrawn, landOn } from '../landon.ts';


type Update = (p: Partial<Settings>) => Promise<void> | void;

export default function SettingsPage({
  settings,
  update,
  vpn: picture,
  onRulesSaved,
}: {
  settings: Settings;
  update: Update;
  vpn: VpnPicture;
  onRulesSaved: (r: Settings['rules']) => void;
}) {
  const { t } = useTranslation();
  // Home not answering (away, the Mac restarting): said once at the top, and no card states a "none" it
  // does not know. Asked again more often then, so the note goes as soon as home answers.
  const [away, setAway] = useState(false);
  // Opened from a link to one card (the library move line on Home, "#library-move"): the page lands on that card once
  // the cards above it have their data, and keeps it in place for the first seconds while the layout still shifts,
  // until the owner scrolls or touches (landon.ts). It used to scroll once after 0.4 s, before those cards had drawn,
  // and landed somewhere else each time (the owner, Nov 23). With home not answering the cards above never draw:
  // nothing to wait for.
  const awayNow = useRef(away);
  awayNow.current = away;
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (!id) return;
    return landOn(id, () => awayNow.current || cardsAboveDrawn(id));
  }, []);
  const vpn = usePoll(api.vpnStatus, away ? 10_000 : 30_000);
  useEffect(() => setAway(!!vpn.error && isNoAnswer(vpn.error)), [vpn.error]);
  const [rerunError, setRerunError] = useState<string | null>(null);
  // The page's picture of the VPN (kept by App): read when the page opens, and again every 10 seconds after a failed
  // read while the page is open.
  const snap = useVpnPicture(picture);
  useEffect(() => {
    const stop = picture.watch();
    // Leaving the page: how a request ended while its card was gone has been said (or is not wanted any more).
    return () => {
      stop();
      picture.forgetEnded();
    };
  }, []);
  // The VPN form is open: the country picker is off. The ref is set before the screen is drawn again, so a pick in the
  // same task as a tap on "Change" sends nothing.
  const [vpnFormOpen, setVpnFormOpen] = useState(false);
  const vpnFormOpenNow = useRef(false);
  const openVpnForm = (o: boolean) => {
    vpnFormOpenNow.current = o;
    setVpnFormOpen(o);
  };
  // A VPN request of this page was taken (answered, or a read showed its tag): the row says the VPN reconnects, or
  // why it waits (`held`), until the page is left or another VPN request of the page begins.
  const [vpnDone, setVpnDone] = useState<string[] | null>(null);
  useEffect(() => {
    if (snap.sending) setVpnDone(null);
  }, [snap.sending]);
  const seen = useRef(snap.decided?.n);
  useEffect(() => {
    const d = snap.decided;
    if (!d || d.n === seen.current) return;
    seen.current = d.n;
    if (!d.taken) return;
    openVpnForm(false);
    setVpnDone(snap.pic?.held ?? []);
  }, [snap.decided]);
  // Change, the country picker: on once this visit's read is in, and while no request is out or not known.
  const vpnIdle = snap.fresh && !snap.readFailed && !snap.sending && !snap.lost;
  // The picker only for a provider whose own key is stored (until this visit's read is in: any provider that takes a
  // key, off). The picture asks the same function whether a picker stays to say how a pick ended.
  const vpnShown = snap.pic?.vpn ?? settings.vpn;
  const pickerShown = placeOffered(snap.pic, snap.fresh, settings.vpn);
  // The wizard replaces the whole app until it is finished: asked first, and refused by CineHarbor while
  // the engines are held or about to be (the wizard hides the buttons that start them again).
  const rerun = async () => {
    if (!(await askConfirm(t('settings.rerunConfirm'), { danger: true, yes: t('settings.rerunYes'), no: t('common.cancel') }))) return;
    setRerunError(null);
    try {
      await update({ setupComplete: false });
    } catch (e) {
      const code = e instanceof ApiError ? e.code : '';
      setRerunError(t(`settings.rerunLocked.${code}`, { defaultValue: t('settings.rerunLocked.failed') }));
    }
  };
  return (
    <section className="max-w-3xl space-y-8">
      <h1 className="text-2xl font-semibold">{t('nav.settings')}</h1>
      {away && <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-300">{t('offline.later')}</p>}
      <div className="space-y-2">
        <Row
          label={t('settings.uiLanguage')}
          value={
            <select className="bg-bg border-line rounded-lg border px-2 py-1" value={settings.language} onChange={(e) => update({ language: e.target.value as 'he' | 'en' })}>
              <option value="he">עברית</option>
              <option value="en">English</option>
            </select>
          }
        />
        <Row
          label={t('settings.contentLanguage')}
          value={
            <select className="bg-bg border-line rounded-lg border px-2 py-1" value={settings.contentLanguage ?? 'he'} onChange={(e) => update({ contentLanguage: e.target.value as 'he' | 'en' })}>
              <option value="he">עברית</option>
              <option value="en">English</option>
            </select>
          }
        />
        <Row label={t('settings.library')} value={<bdi dir="ltr" className="break-words">{settings.libraryRoot}</bdi>} />
        <Row
          label={t('settings.vpn')}
          value={
            // The last check failed: the answer before it may be old, so this says "unknown", like the badge at the top.
            // (`notKnown`: Core's answer is the one from before, the VPN's container did not answer just now.)
            !vpn.data || vpn.error || vpn.data.notKnown ? (
              <span className="text-muted">{vpn.error || vpn.data?.notKnown ? t('offline.unknownNow') : t('common.loading')}</span>
            ) : !vpn.data.enabled ? (
              <span className="text-red-400">{t('vpnBadge.none')}</span>
            ) : vpn.data.connected ? (
              <span className="text-green-400">
                {t('vpnBadge.on')} · <bdi dir="ltr">{vpn.data.ip} ({vpn.data.country})</bdi>
                {vpn.data.forwardedPort ? (
                  <span className="block text-xs">{t('settings.portOpen', { port: vpn.data.forwardedPort })}</span>
                ) : settings.vpn.provider === 'other' && settings.vpn.otherProvider === 'protonvpn' ? (
                  <span className="block text-xs text-amber-300">{t('settings.portWaiting')}</span>
                ) : null}
              </span>
            ) : (
              <span className="text-red-400">{t('vpnBadge.off')}</span>
            )
          }
        />
        {pickerShown && (
          <Row
            label={t('settings.vpnCountry')}
            value={<VpnLocationPicker vpn={picture} chosen={vpnShown} countryOnly={vpnShown.provider === 'other'} disabled={!vpnIdle || vpnFormOpen} blocked={() => vpnFormOpenNow.current} onTaken={setVpnDone} />}
          />
        )}
        <Row
          label={t('settings.vpnProvider')}
          value={
            <VpnSwitch
              vpn={picture}
              shown={vpnShown}
              open={vpnFormOpen}
              setOpen={(o) => {
                openVpnForm(o);
                // The row's line was drawn on this visit: Change and then Close do not bring it back.
                if (o) {
                  setVpnDone(null);
                  picture.forgetEnded();
                }
              }}
              canChange={vpnIdle}
              done={vpnDone}
              onApplied={(held) => {
                openVpnForm(false);
                setVpnDone(held);
              }}
            />
          }
        />
      </div>

      <div>
        <h2 className="mb-3 text-lg font-medium">{t('updates.title')}</h2>
        <Answer away={away}>
          <UpdatesPanel />
        </Answer>
      </div>

      <div>
        <h2 className="mb-3 text-lg font-medium">{t('backup.title')}</h2>
        <Answer away={away} again>
          <BackupPanel />
        </Answer>
      </div>

      <div>
        <h2 className="mb-3 text-lg font-medium">{t('diagnostics.title')}</h2>
        <DiagnosticsPanel />
      </div>

      <div>
        <h2 className="mb-3 text-lg font-medium">{t('remote.title')}</h2>
        <Answer away={away} again>
          <RemotePanel />
        </Answer>
      </div>

      <div>
        <h2 className="mb-3 text-lg font-medium">{t('telegram.title')}</h2>
        <Answer away={away} again>
          <TelegramPanel />
        </Answer>
      </div>

      <div>
        <h2 className="mb-3 text-lg font-medium">Plex</h2>
        <Answer away={away} again>
          <PlexConnect />
        </Answer>
        <div id="plex-sound" className="mt-3 scroll-mt-20">
          <Answer away={away} again>
            <SoundPanel />
          </Answer>
        </div>
      </div>

      <div>
        <h2 className="mb-3 text-lg font-medium">{t('tvs.title')}</h2>
        <TvPanel />
        <AppleTvPanel />
        <DevicesPanel />
        <SwitchersCard />
        <SelfTestPanel />
      </div>

      <div id="viewing" className="scroll-mt-20">
        <h2 className="mb-3 text-lg font-medium">{t('viewing.title')}</h2>
        <Answer away={away} again>
          <ViewingPanel />
        </Answer>
      </div>

      <div>
        <h2 className="mb-3 text-lg font-medium">{t('androidApp.title')}</h2>
        <AndroidAppPanel />
      </div>

      <div>
        <h2 className="mb-3 text-lg font-medium">{t('rules.title')}</h2>
        <RulesEditor initial={settings.rules} onSaved={onRulesSaved} />
      </div>

      <div id="subtitles" className="scroll-mt-20">
        <h2 className="mb-3 text-lg font-medium">{t('setup.subtitles.title')}</h2>
        <SubtitleAccounts />
        <SubtitleMarks />
      </div>

      <div>
        <h2 className="mb-3 text-lg font-medium">{t('shrink.title')}</h2>
        <LibrarySizePanel />
      </div>

      {/* The anchors of Home's lines are on the whole section, its title included: it is on the page from the first
          draw, whatever the card inside has, so a link to it always has where to land. */}
      <div id="library-disks" className="scroll-mt-20">
        <h2 className="mb-3 text-lg font-medium">{t('disks.title')}</h2>
        <Answer away={away}>
          <LibraryDisksPanel />
        </Answer>
      </div>

      <div id="library-move" className="scroll-mt-20">
        <h2 className="mb-3 text-lg font-medium">{t('move.title')}</h2>
        <Answer away={away}>
          <LibraryMovePanel />
        </Answer>
      </div>

      <div id="move-mac" className="scroll-mt-20">
        <h2 className="mb-3 text-lg font-medium">{t('newMac.title')}</h2>
        <Answer away={away}>
          <MoveMacPanel />
        </Answer>
      </div>

      <div id="stop-everything" className="scroll-mt-20">
        <h2 className="mb-3 text-lg font-medium">{t('quiet.title')}</h2>
        <Answer away={away}>
          <StopEverything />
        </Answer>
      </div>

      <div>
        <h2 className="mb-3 text-lg font-medium">{t('cleanup.title')}</h2>
        <CleanupPanel />
      </div>

      <div>
        <h2 className="mb-3 text-lg font-medium">{t('indexers.title')}</h2>
        <IndexersPanel />
      </div>

      <div>
        <h2 className="mb-3 text-lg font-medium">{t('settings.engines')}</h2>
        <EnginesPanel />
        <RestartEngines />
      </div>

      <div id="engines-host" className="scroll-mt-20">
        <h2 className="mb-3 text-lg font-medium">{t('engineHost.title')}</h2>
        <Answer away={away} again>
          <HostPanel />
        </Answer>
      </div>

      <div className="space-y-2">
        <button className="border-line rounded-lg border px-4 py-2" onClick={() => void rerun()}>
          {t('settings.rerunSetup')}
        </button>
        {rerunError && <p className="text-sm text-red-400">{rerunError}</p>}
      </div>
    </section>
  );
}

/** These cards draw nothing until their first answer: while home does not answer, a line says so in their place. */
function Answer({ away, again = false, children }: { away: boolean; again?: boolean; children: React.ReactNode }) {
  const { t } = useTranslation();
  // `again`: when home answers again, a card that is still empty is drawn anew, so it asks at once instead of
  // at its next poll a minute later. A card that shows something is left as it is (it may hold typed text).
  const box = useRef<HTMLDivElement>(null);
  const wasAway = useRef(away);
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (again && wasAway.current && !away && !box.current?.childElementCount) setRound((n) => n + 1);
    wasAway.current = away;
  }, [away]);
  return (
    <>
      {/* `data-card-box`: empty until the card's first answer; a link to a card further down waits for it (landon.ts). */}
      <div ref={box} key={round} className="peer" data-card-box>
        {children}
      </div>
      {away && <p className="text-muted hidden text-sm peer-empty:block">{t('offline.card')}</p>}
    </>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="bg-panel border-line flex flex-wrap items-center justify-between gap-2 rounded-lg border p-4">
      <span className="text-muted">{label}</span>
      <div className="max-w-full min-w-0 break-words">{value}</div>
    </div>
  );
}

/** A refusal of the page's last request, said under the row when the card that sent it was gone by then. */
const endedWords = (code: string) =>
  code === 'nordvpn_token_invalid'
    ? 'setup.vpn.invalid'
    : code === 'nordvpn_unreachable'
      ? 'setup.vpn.nordUnreachable'
      : code === 'private_key_invalid' || code === 'preshared_key_invalid'
        ? `setup.vpn.keyErrors.${code}`
        : 'settings.vpnNotDone';

/**
 * The VPN provider row: the stored choice and "Change", or the form (VpnStep) while it is open. Closed, it says what
 * the page knows: not known after a request with no answer, could not read, the key not stored, or that the VPN
 * reconnects (`done`: the holds of the answer, said as "when everything starts again").
 */
function VpnSwitch({
  vpn,
  shown,
  open,
  setOpen,
  canChange,
  done,
  onApplied,
}: {
  vpn: VpnPicture;
  shown: Settings['vpn'];
  open: boolean;
  setOpen: (o: boolean) => void;
  canChange: boolean;
  done: string[] | null;
  onApplied: (held: string[]) => void;
}) {
  const { t } = useTranslation();
  const snap = useVpnPicture(vpn);
  // An ok ending is said only within two minutes of its answer: drawn again when they run out.
  const [, redraw] = useState(0);
  const endedAt = snap.ended?.kind === 'ok' ? snap.ended.at : null;
  useEffect(() => {
    if (endedAt === null) return;
    const timer = setTimeout(() => redraw((n) => n + 1), Math.max(0, endedAt + ENDED_OK_MS + 1 - Date.now()));
    return () => clearTimeout(timer);
  }, [endedAt]);
  if (open) return <div className="w-full"><VpnStep vpn={vpn} mode="settings" onApplied={onApplied} onClose={() => setOpen(false)} /></div>;
  const name = shown.provider === 'nordvpn' ? 'NordVPN' : shown.provider === 'other' ? (OTHER_PROVIDERS.find(([id]) => id === shown.otherProvider)?.[1] ?? shown.otherProvider ?? '') : t('vpnBadge.none');
  const takesKey = shown.provider === 'nordvpn' || shown.provider === 'other';
  const line = (cls: string, text: string) => <span className={`block w-full text-xs ${cls}`}>{text}</span>;
  return (
    <span className="flex flex-wrap items-center gap-3">
      <bdi dir="ltr">{name}</bdi>
      {/* Opens only when no request of the page is out: asked of the picture, which marks one before anything is
          awaited, so a tap in the same task as a country pick opens nothing. */}
      <button className="text-muted text-xs underline disabled:cursor-not-allowed disabled:opacity-60" disabled={!canChange} onClick={() => !vpn.snapshot().sending && setOpen(true)}>
        {t('settings.vpnChange')}
      </button>
      {snap.lost
        ? line('text-amber-300', t('settings.vpnUnknown'))
        : snap.readFailed
          ? line('text-amber-300', t('settings.vpnNoRead'))
          : done
            ? done.length
              ? line('text-amber-300', t('settings.vpnAppliedLater'))
              : line('text-green-400', `✓ ${t('settings.vpnApplied')}`)
            : snap.ended && endedSays(snap.ended, Date.now())
              ? snap.ended.kind === 'ok'
                ? snap.ended.held.length
                  ? line('text-amber-300', t('settings.vpnAppliedLater'))
                  : line('text-green-400', `✓ ${t('settings.vpnApplied')}`)
                : snap.ended.kind === 'notSaved'
                  ? line('text-amber-300', t('settings.vpnLastNotSaved'))
                  : snap.ended.kind === 'changed'
                    ? line('text-amber-300', t('settings.vpnLastChanged'))
                    : line('text-amber-300', t(endedWords(snap.ended.code)))
            : snap.fresh && snap.pic && takesKey && !kept(snap.pic, shown)
              ? line('text-amber-300', t('settings.vpnNoKey'))
              : null}
    </span>
  );
}

/**
 * "Restart & reconfigure engines": asked first (it can stop downloads for a minute or two), then the button says
 * it is restarting until the start it asked for has ended, and "✓" once the engines are up. A second tap
 * meanwhile does nothing; held engines (Stop everything, a disk away, the switch) are not started, and it says so.
 */
function RestartEngines() {
  const { t } = useTranslation();
  const [stage, setStage] = useState<'idle' | 'asking' | 'restarting' | 'up' | 'held' | 'failed'>('idle');
  // When the restart request was answered: the button looks at the engines only from then on (a look sent
  // before could reach Core before the request, and read the "ready" from before the restart).
  const [answeredAt, setAnsweredAt] = useState<number | null>(null);
  useEffect(() => {
    if (stage !== 'restarting' || answeredAt === null) return;
    // Nothing waits for ever: a start takes minutes (an engine's download longer), 30 at most here.
    const until = Date.now() + 30 * 60_000;
    let alive = true;
    const id = setInterval(async () => {
      const leftAt = Date.now();
      const s = await api.stackStatus().catch(() => null);
      const next = afterRestart(s, Date.now() > until, leftAt, answeredAt);
      if (alive && next !== 'restarting') setStage(next);
    }, 3000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [stage, answeredAt]);
  const tap = async () => {
    if (stage === 'asking' || stage === 'restarting') return;
    setStage('asking');
    if (!(await askConfirm(t('settings.restartConfirm'), { danger: true, yes: t('settings.restartYes'), no: t('common.cancel') }))) return setStage('idle');
    setAnsweredAt(null);
    setStage('restarting');
    // With a limit of its own: a request that never settles must not leave the button on "Restarting…".
    const r = await askRestart((signal) => api.applyStack(signal, true));
    if (!r) setStage('failed');
    else if (r.held?.length) setStage('held');
    else setAnsweredAt(Date.now());
  };
  return (
    <div className="mt-3 space-y-1">
      <button className="border-line rounded-lg border px-4 py-2 text-sm disabled:opacity-60" disabled={stage === 'restarting'} onClick={() => void tap()}>
        {stage === 'restarting' ? t('settings.restarting') : stage === 'up' ? t('settings.restarted') : t('settings.restart')}
      </button>
      {stage === 'held' && <p className="text-sm text-amber-300">{t('setup.engines.held.intro')}</p>}
      {stage === 'failed' && <p className="text-sm text-red-400">{t('settings.restartNoAnswer')}</p>}
    </div>
  );
}
