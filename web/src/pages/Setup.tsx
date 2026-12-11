import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { rich } from '../rich.tsx';
import { parseWgConf } from '../wgconf.ts';
import { OTHER_PROVIDERS, confLacksPresharedKey, needsPresharedKey, offeredProvider } from '../vpnproviders.ts';
import { boxesOf, bodyContent, changed, draftOf, pickProvider, ready, verified, type Draft } from '../vpndraft.ts';
import { newTag, speaksForBothCopies, type UseBody, type VpnPicture, type VpnRead } from '../vpnpicture.ts';
import { useVpnPicture } from '../hooks.ts';
import { api, ApiError, formatBytes, isNoAnswer, type Disk, type Settings } from '../api.ts';
import EnginesPanel from '../components/EnginesPanel.tsx';
import SubtitleAccounts from '../components/SubtitleAccounts.tsx';
import PlexConnect from '../components/PlexConnect.tsx';
import { applyLanguage } from '../i18n/index.ts';
import { askConfirm, ConfirmHost } from '../components/ConfirmDialog.tsx';

type Update = (p: Partial<Settings>) => Promise<void>;
const STEPS = ['welcome', 'disk', 'devices', 'vpn', 'tmdb', 'subtitles', 'engines', 'plex', 'done'] as const;

export default function Setup({ settings, update, vpn }: { settings: Settings; update: Update; vpn: VpnPicture }) {
  const { t } = useTranslation();
  const [step, setStep] = useState(0);
  const [canNext, setCanNext] = useState(true);
  const id = STEPS[step];
  // What a step gives Next to do before it goes on (the VPN step: its save). True: go on. While it runs, Next and
  // Back are off; the ref refuses a second tap in the same task, before the screen is drawn again.
  const beforeNext = useRef<(() => Promise<boolean>) | null>(null);
  const [saving, setSaving] = useState(false);
  const savingNow = useRef(false);
  // Back was tapped: set before the screen is drawn again, so a Next in the same task sends nothing (it would send the
  // step that is being left). Cleared once the step before is drawn.
  const wentBack = useRef(false);
  useEffect(() => {
    wentBack.current = false;
  }, [step]);

  // Open by default when a step is entered; a step with a condition closes it in its own effect, which runs
  // after this (an effect here on [step] would run after the step's and open it again).
  const go = (n: number) => {
    setCanNext(true);
    setStep(n);
  };

  const next = async () => {
    if (savingNow.current || wentBack.current) return;
    if (id === 'done') {
      await update({ setupComplete: true });
      api.runDiscovery().catch(() => {});
      return;
    }
    const first = beforeNext.current;
    if (first) {
      savingNow.current = true;
      setSaving(true);
      let on = false;
      try {
        on = await first();
      } finally {
        savingNow.current = false;
        setSaving(false);
      }
      if (!on) return;
    }
    go(step + 1);
  };

  return (
    <div className="mx-auto flex min-h-full max-w-2xl flex-col p-4 md:p-10">
      <header className="mb-8 flex items-center justify-between">
        <span className="text-accent text-xl font-bold">CineHarbor</span>
        <button
          className="text-muted hover:text-white text-sm"
          onClick={() => {
            const lng = settings.language === 'he' ? 'en' : 'he';
            applyLanguage(lng);
            update({ language: lng });
          }}
        >
          {t('common.language')}
        </button>
      </header>

      <div className="mb-8 flex gap-1.5" aria-hidden>
        {STEPS.map((s, i) => (
          <div key={s} className={`h-1 flex-1 rounded ${i <= step ? 'bg-accent' : 'bg-line'}`} />
        ))}
      </div>

      <div className="flex-1">
        <h1 className="mb-2 text-2xl font-semibold">{t(`setup.${id}.title`)}</h1>
        {/* The disk step says its own line: "we picked the disk with the most free space" only once there is a list. */}
        {id !== 'disk' && <p className="text-muted mb-6">{t(`setup.${id}.body`)}</p>}
        {id === 'disk' && <DiskStep settings={settings} update={update} setCanNext={setCanNext} />}
        {id === 'devices' && <DevicesStep settings={settings} update={update} setCanNext={setCanNext} />}
        {id === 'vpn' && (
          <VpnStep vpn={vpn} mode="wizard" setCanNext={setCanNext} setBeforeNext={(fn) => (beforeNext.current = fn)} advance={() => go(STEPS.indexOf('vpn') + 1)} />
        )}
        {id === 'tmdb' && <TmdbStep settings={settings} update={update} setCanNext={setCanNext} />}
        {id === 'subtitles' && <SubtitleAccounts />}
        {id === 'engines' && <EnginesStep update={update} setCanNext={setCanNext} />}
        {id === 'plex' && <PlexConnect />}
      </div>

      <footer className="mt-8 flex justify-between">
        <button
          className="text-muted px-4 py-2 disabled:invisible"
          disabled={step === 0 || saving}
          onClick={() => {
            if (savingNow.current) return;
            wentBack.current = true;
            go(step - 1);
          }}
        >
          {t('common.back')}
        </button>
        <button
          className="bg-accent rounded-lg px-6 py-2 font-medium text-black disabled:opacity-40"
          disabled={!canNext || saving}
          onClick={() => void next()}
        >
          {id === 'done' ? t('common.finish') : t('common.next')}
        </button>
      </footer>
      {/* The wizard is drawn instead of the layout, which holds the app's own "are you sure?" dialog. */}
      <ConfirmHost />
    </div>
  );
}

interface StepProps {
  settings: Settings;
  update: Update;
  setCanNext: (v: boolean) => void;
}

function Choice({ selected, onClick, children, disabled }: { selected: boolean; onClick: () => void; children: React.ReactNode; disabled?: boolean }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`w-full rounded-xl border p-4 text-start transition disabled:cursor-not-allowed disabled:opacity-60 ${selected ? 'border-accent bg-accent/10' : 'border-line bg-panel hover:border-muted'}`}
    >
      {children}
    </button>
  );
}

function DiskStep({ settings, update, setCanNext }: StepProps) {
  const { t } = useTranslation();
  const [disks, setDisks] = useState<Disk[] | null>(null);
  const [suggested, setSuggested] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A library that is already set up is only moved elsewhere on purpose, and never while a library copy,
  // "Stop everything" or a disconnected disk is working on the disks (CineHarbor refuses it then).
  const choose = async (d: Disk) => {
    if (d.libraryRoot === settings.libraryRoot) return;
    if (settings.libraryRoot && !(await askConfirm(t('setup.disk.changeConfirm', { name: d.external ? d.name : t('setup.disk.internal') })))) return;
    setError(null);
    try {
      await update({ libraryRoot: d.libraryRoot });
    } catch (e) {
      const code = e instanceof ApiError ? e.code : '';
      setError(t(`setup.disk.locked.${code}`, { defaultValue: t('setup.disk.locked.failed') }));
    }
  };

  // The list can fail (the Mac could not read its disks, or no answer): say so with a retry, never "Loading…" for ever.
  // With no answer from home it says so in the words Settings uses, and asks again by itself every 10 seconds.
  const [loadFailed, setLoadFailed] = useState<'failed' | 'noAnswer' | null>(null);
  const alive = useRef(true);
  const retryTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const load = () => {
    setLoadFailed(null);
    clearTimeout(retryTimer.current);
    api.disks().then(
      async (r) => {
        if (!alive.current) return;
        setDisks(r.disks);
        setSuggested(r.suggestedMountPoint);
        if (!settings.libraryRoot && r.suggestedLibraryRoot) await update({ libraryRoot: r.suggestedLibraryRoot });
      },
      (e) => {
        if (!alive.current) return;
        const away = isNoAnswer(e);
        setLoadFailed(away ? 'noAnswer' : 'failed');
        if (away) retryTimer.current = setTimeout(load, 10_000);
      },
    );
  };
  useEffect(() => {
    alive.current = true;
    load();
    return () => {
      alive.current = false;
      clearTimeout(retryTimer.current);
    };
  }, []);

  useEffect(() => setCanNext(!!settings.libraryRoot), [settings.libraryRoot]);

  if (!disks)
    return loadFailed ? (
      <div className="space-y-3">
        <p className={loadFailed === 'noAnswer' ? 'text-amber-300' : 'text-red-400'}>{t(loadFailed === 'noAnswer' ? 'offline.card' : 'setup.disk.loadFailed')}</p>
        <button className="border-line rounded-lg border px-4 py-2" onClick={load}>
          {t('offline.retry')}
        </button>
      </div>
    ) : (
      <p className="text-muted">{t('common.loading')}</p>
    );

  return (
    <div className="space-y-3">
      <p className="text-muted mb-6">{t('setup.disk.body')}</p>
      {disks.map((d) => {
        const pctUsed = d.usedBytes / d.sizeBytes;
        return (
          <Choice key={d.mountPoint} selected={settings.libraryRoot === d.libraryRoot} disabled={d.readOnly} onClick={() => void choose(d)}>
            <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1">
              <bdi className="min-w-0 font-medium break-words">{d.external ? d.name : t('setup.disk.internal')}</bdi>
              {d.mountPoint === suggested && (
                <span className="bg-accent rounded px-2 py-0.5 text-xs font-medium text-black">{t('setup.disk.recommended')}</span>
              )}
              <span className="text-muted ms-auto text-sm whitespace-nowrap">
                <bdi dir="ltr">{formatBytes(d.availableBytes)}</bdi> {t('common.free')} {t('common.of')}{' '}
                <bdi dir="ltr">{formatBytes(d.sizeBytes)}</bdi>
              </span>
            </div>
            <div className="bg-line h-1.5 overflow-hidden rounded">
              <div className="bg-muted h-full" style={{ width: `${Math.max(1, pctUsed * 100)}%` }} />
            </div>
            {d.readOnly && <p className="mt-2 text-sm text-red-400">{t('setup.disk.readOnly', { fs: (d.fsType ?? '').toUpperCase() })}</p>}
          </Choice>
        );
      })}
      {error && <p className="text-sm text-red-400">{error}</p>}
      {settings.libraryRoot && (
        <p className="text-muted pt-2 text-sm">
          {t('setup.disk.folder')}: <bdi dir="ltr" className="break-words text-white">{settings.libraryRoot}</bdi>
        </p>
      )}
    </div>
  );
}

const DEVICES = ['appletv', 'lg_led', 'lg_oled', 'samsung', 'sony', 'chromecast', 'shield', 'firetv', 'browser', 'iphone'] as const;

function DevicesStep({ settings, update, setCanNext }: StepProps) {
  const { t } = useTranslation();
  useEffect(() => setCanNext(settings.devices.length > 0), [settings.devices]);
  const toggle = (d: string) =>
    update({ devices: settings.devices.includes(d) ? settings.devices.filter((x) => x !== d) : [...settings.devices, d] });
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {DEVICES.map((d) => (
        <Choice key={d} selected={settings.devices.includes(d)} onClick={() => toggle(d)}>
          {t(`setup.devices.${d}`)}
        </Choice>
      ))}
    </div>
  );
}

/** A line the form says after a request of its own was answered (or decided by a read after no answer). */
type Said = 'invalid' | 'nordUnreachable' | 'changed' | 'changedUnknown' | 'notDone' | 'notSaved' | 'notSavedChoose';

/** The very same request: everything but the tags is what the draft would send now. */
const sameRequest = (body: UseBody, content: object) => {
  const { tag: _tag, on: _on, ...rest } = body;
  return JSON.stringify(rest) === JSON.stringify(content);
};

/**
 * The VPN form: the wizard's VPN step, and the form of the Settings VPN card (docs/STATE-MACHINES.md 13.3). It keeps a
 * draft (the choice and the boxes), which starts from the page's VPN read: a card, the list, a file and typed keys
 * change the draft only. Nothing goes home until Apply (Settings) or Next (the wizard), and then the whole draft in one
 * request (`POST /api/vpn/use`), through the page's picture of the VPN (`vpn`, kept by App). Wizard: `setCanNext`,
 * `setBeforeNext` (the save Next does first) and `advance` (a request with no answer that a read shows home took).
 * Settings: `onApplied` (answered: the form closes) and `onClose`.
 */
export function VpnStep({
  vpn,
  mode,
  setCanNext,
  setBeforeNext,
  advance,
  onApplied,
  onClose,
}: {
  vpn: VpnPicture;
  mode: 'wizard' | 'settings';
  setCanNext?: (v: boolean) => void;
  setBeforeNext?: (fn: (() => Promise<boolean>) | null) => void;
  advance?: () => void;
  onApplied?: (held: string[]) => void;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const wizard = mode === 'wizard';
  const snap = useVpnPicture(vpn);
  const pic = snap.pic;
  // Each opening of the form, and each entering of the wizard's step, makes a read of its own. The draft is made only
  // from it (or what home said after it), never from a picture left over from an earlier visit, and it keeps the tag
  // of that read: every request of the form is sent `on` the draft's own tag, so home refuses it as stale once
  // anything else was stored since the draft was made.
  const since = useRef<number | null>(null);
  // The form is still there: an ending that comes after it is gone is the page's (the row says it).
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    since.current = vpn.snapshot().gen;
    const stop = vpn.watch();
    const detach = vpn.attach('form');
    return () => {
      alive.current = false;
      detach();
      stop();
    };
  }, []);
  const ownRead = since.current !== null && snap.fresh && snap.gen > since.current;
  const [draft, setDraft] = useState<Draft | null>(null);
  // The draft as last drawn: a file read that ends after a wait judges its line by the draft as it is then.
  const drawn = useRef<Draft | null>(null);
  drawn.current = draft;
  // Of two files picked one after the other, only the newer fills the draft (a phone may read the first slowly); and a
  // file still being read when the draft is replaced (a new opening is a new form) fills nothing.
  const uploads = useRef(0);
  // After "changed elsewhere" the draft becomes what the read that follows shows, with the line to say then.
  const resetOnRead = useRef<'changed' | 'changedUnknown' | null>(null);
  /**
   * The draft is what is stored now, the boxes empty, and the form says somebody else changed it: after home refused
   * the request as stale, that it was not saved; after a read decided it, only that the settings changed (whether this
   * change was stored, and started, before the other one is not known).
   */
  const changedElsewhere = (now: VpnRead, line: 'changed' | 'changedUnknown' = 'changed') => {
    ++uploads.current;
    setDraft(draftOf(now));
    setConfMsg(null);
    setKeyErr(null);
    setSaid(line);
  };
  useEffect(() => {
    if (!ownRead || !pic) return;
    if (!draft) setDraft(draftOf(pic));
    else if (resetOnRead.current) {
      const line = resetOnRead.current;
      resetOnRead.current = null;
      changedElsewhere(pic, line);
    }
  }, [ownRead, snap.gen]);
  const [ack, setAck] = useState(false);
  const [said, setSaid] = useState<Said | null>(null);
  // The wizard's step: a request of it decided "not taken", or ended as "changed" (somebody else wrote meanwhile), while
  // another step was on the screen is said here, once — when the step is entered again, or when it is kept while the
  // step is on the screen again (Back, then Next, before the read that followed a refusal as stale was in). The step
  // shows what is stored, so "choose it again", or "check it". In Settings the row says it.
  useEffect(() => {
    const ended = snap.ended;
    if (wizard && (ended?.kind === 'notSaved' || ended?.kind === 'changed') && ended.who === 'form') {
      setSaid(ended.kind === 'notSaved' ? 'notSavedChoose' : 'changedUnknown');
      vpn.forgetEnded();
    }
  }, [snap.ended]);
  // Core refused a typed key as not a WireGuard key: said under the box it came from, until either key box or the
  // provider changes (then it no longer speaks of what is on the screen).
  const [keyErr, setKeyErr] = useState<'private_key_invalid' | 'preshared_key_invalid' | null>(null);
  const [confMsg, setConfMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const sending = snap.sending !== null;
  const lost = snap.lost?.who === 'form' ? snap.lost : null;
  // The last request of the form with no answer, kept after a read decided it: "not saved" says what to do by it.
  const lastLost = useRef(lost);
  if (lost) lastLost.current = lost;
  const contentOf = (d: Draft) => ({ ...bodyContent(d), ...(wizard ? { apply: false } : {}) });
  const content = draft ? contentOf(draft) : null;
  // While what is stored is not known: the very same request again, or nothing.
  // (Not after a reload: then only its tag is known, and Apply waits until a read decides.)
  const again = !!lost?.body && !!draft && !!content && lost.body.on === draft.on && sameRequest(lost.body, content);
  const sendable = !!draft && !!pic && !sending && ready(draft, pic, ack) && (again || (!snap.lost && snap.fresh && !snap.readFailed));
  // The wizard goes on without a request when the draft is what the step's read showed.
  const unchanged = wizard && !!draft && !!pic && snap.fresh && !snap.readFailed && !snap.lost && !changed(draft, pic);

  // A read decided a request of the form that got no answer.
  const seen = useRef(snap.decided?.n);
  useEffect(() => {
    const d = snap.decided;
    if (!d || d.n === seen.current) return;
    seen.current = d.n;
    if (d.who !== 'form') return;
    // Somebody else wrote meanwhile: as after a "changed elsewhere" answer (the picture is that read).
    if (d.how === 'changed' && snap.pic) changedElsewhere(snap.pic, 'changedUnknown');
    else if (d.how === 'notSaved') {
      // "Press Next again" only while the step shows the choice that was sent: not after the step was entered again
      // (it shows what is stored), nor after a reload (only the tag is known, and the step starts empty or stored).
      const l = lastLost.current;
      const cur = drawn.current;
      const shown = !!l?.body && l.tag === d.tag && !!cur && l.body.on === cur.on && sameRequest(l.body, contentOf(cur));
      setSaid(!wizard || shown ? 'notSaved' : 'notSavedChoose');
    }
    else if (d.how === 'taken' && wizard) advance?.();
  }, [snap.decided]);

  // Close was tapped: set before the screen is drawn again, so an Apply in the same task sends nothing.
  const closing = useRef(false);
  /** Sends the draft (or, while what is stored is not known, the very same request again). True: home took it. */
  const send = async (): Promise<boolean> => {
    if (closing.current || !draft || !pic || !content || !sendable) return false;
    // The very same request again: home may have taken the first copy before anything else was stored.
    const resent = again && !!lost?.body;
    const body: UseBody = resent && lost?.body ? lost.body : { tag: newTag(), on: draft.on, ...content };
    setSaid(null);
    setKeyErr(null);
    const end = await vpn.use(body, 'form', () => alive.current);
    if (!end || !alive.current) return false;
    if (end.kind === 'ok') {
      setConfMsg(null);
      if (!wizard) onApplied?.(end.answer.held);
      return true;
    }
    if (end.kind === 'refused') {
      const code = end.code;
      // The same request sent again, refused by NordVPN not answering: the first copy may still be waiting for NordVPN
      // at home and be stored a moment later, so this says nothing of its own; "not known" stands and the reads decide.
      if (resent && !speaksForBothCopies(code) && code !== 'vpn_changed') return false;
      if (code === 'private_key_invalid' || code === 'preshared_key_invalid') setKeyErr(code);
      else if (code === 'nordvpn_token_invalid') setSaid('invalid');
      else if (code === 'nordvpn_unreachable') setSaid('nordUnreachable');
      // The picture reads what is stored; the draft becomes it once the read is in. A copy of a request with no answer
      // refused as stale says only that the settings changed: home may have stored (and started) the first copy
      // before the other write, so "this change was not saved" may be untrue.
      else if (code === 'vpn_changed') resetOnRead.current = resent ? 'changedUnknown' : 'changed';
      // The read shows that this provider's key is not stored: its boxes must be filled.
      else if (code !== 'key_missing') setSaid('notDone');
    }
    return false;
  };

  useEffect(() => setCanNext?.(sendable || (unchanged && !!draft && !!pic && ready(draft, pic, ack))), [sendable, unchanged, ack, draft, pic]);
  useEffect(() => {
    if (!setBeforeNext) return;
    setBeforeNext(() => (unchanged ? Promise.resolve(true) : send()));
    return () => setBeforeNext(null);
  });

  /**
   * A WireGuard .conf from the provider fills the draft: the boxes, and from a Proton VPN file the provider and the
   * country. The file is read with a wait: what it fills is built on the draft as it is when the read ends, never on
   * the one from before the wait, and nothing when the draft was replaced meanwhile.
   */
  const loadConf = async (file: File) => {
    const n = ++uploads.current;
    setConfMsg(null);
    // A file that cannot be read is read as empty: "no PrivateKey found".
    const c = parseWgConf(await file.text().catch(() => ''));
    if (n !== uploads.current || !drawn.current) return;
    if (!c.privateKey) {
      setConfMsg({ ok: false, text: t('setup.vpn.conf.noKey') });
      return;
    }
    const fill = (cur: Draft) => {
      const d = c.proton ? pickProvider(cur, { provider: 'other', otherProvider: 'protonvpn', ...(c.country ? { serverCountries: c.country } : {}) }) : cur;
      return { ...d, key: c.privateKey!, addresses: c.address ?? (c.proton ? '10.2.0.2/32' : ''), psk: c.presharedKey ?? '' };
    };
    setDraft((cur) => (cur ? fill(cur) : cur));
    setKeyErr(null);
    if (c.proton && c.portForwarding === false) setConfMsg({ ok: false, text: t('setup.vpn.conf.noPortForwarding') });
    // Judged by the provider the file is for (a Proton file has just switched the draft to Proton).
    else if (confLacksPresharedKey(fill(drawn.current).vpn.otherProvider, c)) setConfMsg({ ok: false, text: t('setup.vpn.conf.noPresharedKey') });
    else setConfMsg({ ok: true, text: c.country ? t('setup.vpn.conf.readCountry', { country: c.country }) : t('setup.vpn.conf.read') });
  };

  if (!draft || !pic)
    return (
      <div className="space-y-2">
        {snap.readFailed ? <p className="text-sm text-amber-300">{t('settings.vpnNoRead')}</p> : <p className="text-muted">{t('common.loading')}</p>}
        {/* Settings: the form waits for its own read, and can be closed meanwhile. */}
        {!wizard && (
          <button className="text-muted text-xs underline" onClick={() => onClose?.()}>
            {t('settings.close')}
          </button>
        )}
      </div>
    );

  const p = draft.vpn.provider;
  const otherId = draft.vpn.otherProvider;
  const needsPsk = p === 'other' && needsPresharedKey(otherId);
  // Off while a request is out, and while the read after "changed elsewhere" is not in.
  const off = sending || !snap.fresh;
  /** A card, the list: the provider of the draft (the country stays, the city goes). */
  const choose = (change: Partial<Settings['vpn']>) => {
    const next = pickProvider(draft, change);
    if (next === draft) return;
    setDraft(next);
    setKeyErr(null);
  };
  /** A key box typed: a red line under either box, and the file's line, spoke of what was there before. */
  const type = (field: 'token' | 'key' | 'addresses' | 'psk', v: string) => {
    setDraft({ ...draft, [field]: v });
    if (field === 'token') setSaid((s) => (s === 'invalid' ? null : s));
    else {
      setConfMsg(null);
      if (field !== 'addresses') setKeyErr(null);
    }
  };

  const input = 'bg-bg border-line focus:border-accent w-full rounded-lg border px-3 py-2 outline-none disabled:cursor-not-allowed disabled:opacity-60';
  const boxes = boxesOf(draft, pic);
  const isVerified = verified(draft, pic);
  const verifiedLabel = isVerified && <span className="flex shrink-0 items-center px-3 text-sm text-green-400">✓ {t('setup.vpn.verified')}</span>;
  const bothKeys = <p className="text-xs text-amber-300">{t('setup.vpn.bothKeys')}</p>;
  const amber = (key: string) => <p className="text-sm text-amber-300">{t(key)}</p>;
  // One place for what the form says about its request, by the buttons (Settings) or under the step (the wizard).
  const lines = (
    <>
      {sending && <p className="text-muted text-xs">{t('setup.vpn.waiting')}</p>}
      {!sending && lost && amber('updates.noAnswer')}
      {!sending && !lost && snap.readFailed && amber('settings.vpnNoRead')}
      {!sending && said === 'changed' && amber('setup.vpn.changed')}
      {!sending && said === 'changedUnknown' && amber('setup.vpn.changedUnknown')}
      {!sending && said === 'notDone' && amber('settings.vpnNotDone')}
      {!sending && said === 'nordUnreachable' && amber('setup.vpn.nordUnreachable')}
      {!sending && said === 'notSaved' && amber(wizard ? 'setup.vpn.notSaved' : 'settings.vpnNotSaved')}
      {!sending && said === 'notSavedChoose' && amber('setup.vpn.notSavedChoose')}
      {!sending && !lost && changed(draft, pic) && <p className="text-muted text-xs">{t(wizard ? 'setup.vpn.draft' : 'settings.vpnDraft')}</p>}
    </>
  );

  return (
    <div className="space-y-3">
      {(['nordvpn', 'other', 'none'] as const).map((opt) => (
        <Choice key={opt} selected={p === opt} disabled={off} onClick={() => choose({ provider: opt })}>
          <div className="font-medium">{t(`setup.vpn.${opt}`)}</div>
          <div className="text-muted text-sm">{t(`setup.vpn.${opt}Hint`)}</div>
        </Choice>
      ))}

      {p === 'nordvpn' && (
        <div className="bg-panel border-line space-y-2 rounded-xl border p-4">
          <label className="block text-sm font-medium">{t('setup.vpn.nordToken')}</label>
          <p className="text-muted text-xs">
            {t('setup.vpn.nordTokenHelp')} ·{' '}
            <a className="text-accent underline" href="https://my.nordaccount.com/dashboard/nordvpn/manual-configuration/" target="_blank" rel="noreferrer">
              {t('setup.vpn.nordTokenLink')}
            </a>
          </p>
          <div className="flex gap-2">
            <input dir="ltr" className={input} value={draft.token} disabled={off} onChange={(e) => type('token', e.target.value)} type="password" autoComplete="off" />
            {verifiedLabel}
          </div>
          {said === 'invalid' && <p className="text-sm text-red-400">{t('setup.vpn.invalid')}</p>}
        </div>
      )}

      {p === 'other' && (
        <div className="bg-panel border-line space-y-3 rounded-xl border p-4">
          <div className="space-y-1">
            <label className="block text-sm font-medium">{t('setup.vpn.conf.label')}</label>
            <input type="file" accept=".conf,text/plain" className="text-sm disabled:cursor-not-allowed disabled:opacity-60" disabled={off}
              // The same file picked again must count as a new pick: the input forgets its file when the picker opens.
              onClick={(e) => (e.currentTarget.value = '')}
              onChange={(e) => e.target.files?.[0] && void loadConf(e.target.files[0])}
            />
            <p className="text-muted text-xs">{t('setup.vpn.conf.hint')}</p>
            {confMsg && <p className={`text-xs ${confMsg.ok ? 'text-green-400' : 'text-amber-300'}`}>{confMsg.text}</p>}
          </div>
          <label className="block text-sm font-medium">{t('setup.vpn.provider')}</label>
          <select className={input} disabled={off} value={offeredProvider(otherId)} onChange={(e) => choose({ otherProvider: e.target.value })}>
            <option value="" disabled>
              —
            </option>
            {OTHER_PROVIDERS.map(([id, name]) => (
              <option key={id} value={id}>
                {id === 'protonvpn' ? t('setup.vpn.protonOption') : name}
              </option>
            ))}
          </select>
          {otherId === 'protonvpn' && <ProtonGuide />}
          <label className="block text-sm font-medium">{t('setup.vpn.privateKey')}</label>
          <input dir="ltr" className={input} value={draft.key} disabled={off} onChange={(e) => type('key', e.target.value)} type="password" autoComplete="off" />
          {keyErr === 'private_key_invalid' && <p className="text-sm text-red-400">{t('setup.vpn.keyErrors.private_key_invalid')}</p>}
          {boxes.missing === 'key' && bothKeys}
          <label className="block text-sm font-medium">{t('setup.vpn.addresses')}</label>
          <div className="flex gap-2">
            <input dir="ltr" className={input} value={draft.addresses} disabled={off} onChange={(e) => type('addresses', e.target.value)} />
            {!needsPsk && verifiedLabel}
          </div>
          {needsPsk && (
            <>
              <label className="block text-sm font-medium">{t('setup.vpn.presharedKey')}</label>
              <p className="text-muted text-xs">{t('setup.vpn.presharedKeyHint')}</p>
              <div className="flex gap-2">
                <input dir="ltr" className={input} value={draft.psk} disabled={off} onChange={(e) => type('psk', e.target.value)} type="password" autoComplete="off" />
                {verifiedLabel}
              </div>
              {keyErr === 'preshared_key_invalid' && <p className="text-sm text-red-400">{t('setup.vpn.keyErrors.preshared_key_invalid')}</p>}
              {boxes.missing === 'psk' && bothKeys}
            </>
          )}
        </div>
      )}

      {p === 'none' && (
        <label className="flex items-center gap-3 rounded-xl border border-red-500/40 bg-red-500/10 p-4">
          <input type="checkbox" checked={ack} disabled={off} onChange={(e) => setAck(e.target.checked)} />
          {t('setup.vpn.noneConfirm')}
        </label>
      )}

      {wizard ? (
        lines
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <button className="bg-accent rounded-lg px-4 py-1.5 text-black disabled:opacity-40" disabled={!sendable} onClick={() => void send()}>
              {t('settings.vpnApply')}
            </button>
            {/* Closes at once and sends nothing; not while the request is out (read from the picture, so a tap in the
                same task after Apply's is refused too). After Close, an Apply in the same task sends nothing. */}
            <button
              className="text-muted text-xs underline disabled:cursor-not-allowed disabled:opacity-60"
              disabled={sending}
              onClick={() => {
                if (vpn.snapshot().sending) return;
                closing.current = true;
                onClose?.();
              }}
            >
              {t('settings.close')}
            </button>
          </div>
          {lines}
        </>
      )}
    </div>
  );
}

/** Step-by-step Proton VPN guide (in the app, for anyone setting it up). */
function ProtonGuide() {
  const { t } = useTranslation();
  const link = (href: string) => (
    <a className="text-accent underline" dir="ltr" href={`https://${href}`} target="_blank" rel="noreferrer">
      {href}
    </a>
  );
  return (
    <details open className="border-line rounded-lg border p-3 text-sm">
      <summary className="cursor-pointer font-medium">{t('setup.vpn.proton.title')}</summary>
      <p className="text-muted mt-2 text-xs">{t('setup.vpn.proton.why')}</p>
      <ol className="mt-2 list-decimal space-y-1.5 ps-5">
        <li>{rich(t('setup.vpn.proton.s1'))} {link('proton.me/vpn/pricing')}</li>
        <li>{rich(t('setup.vpn.proton.s2'))} {link('account.protonvpn.com/downloads')}</li>
        {[3, 4, 5, 6, 7].map((n) => (
          <li key={n}>{rich(t(`setup.vpn.proton.s${n}`))}</li>
        ))}
      </ol>
      <p className="text-muted mt-2 text-xs">{t('setup.vpn.proton.secret')}</p>
      <p className="mt-1 text-xs text-amber-300">{t('setup.vpn.proton.trouble')}</p>
    </details>
  );
}

/** `verified`: a key is stored and nothing is typed over it. A new key typed over a stored one gets the button. */
function VerifyButton({ state, verified, disabled, onClick }: { state: string; verified: boolean; disabled: boolean; onClick: () => void }) {
  const { t } = useTranslation();
  if (verified && state === 'idle') return <span className="flex shrink-0 items-center px-3 text-sm text-green-400">✓ {t('setup.vpn.verified')}</span>;
  return (
    <button className="bg-accent shrink-0 rounded-lg px-4 font-medium text-black disabled:opacity-40" disabled={disabled || state === 'checking'} onClick={onClick}>
      {state === 'checking' ? '…' : t('setup.tmdb.verify')}
    </button>
  );
}

/**
 * Setup run again while the engines are stopped on purpose (a library switch, Stop everything, a disconnected
 * disk): the wizard neither starts them nor lets go of the hold. It says why they wait, lets Next through and
 * offers the way back to Settings, where the card that stopped them starts them again.
 */
function EnginesStep({ update, setCanNext }: { update: Update; setCanNext: (v: boolean) => void }) {
  const { t } = useTranslation();
  const [held, setHeld] = useState(false);
  useEffect(() => setCanNext(false), []);
  return (
    <div className="space-y-4">
      <EnginesPanel
        autoStart
        onReady={(ready, isHeld) => {
          setCanNext(ready || isHeld);
          setHeld(isHeld);
        }}
      />
      {held && (
        <button className="border-line rounded-lg border px-4 py-2" onClick={() => void update({ setupComplete: true }).catch(() => {})}>
          {t('setup.engines.held.back')}
        </button>
      )}
    </div>
  );
}

function TmdbStep({ settings, setCanNext }: StepProps) {
  const { t } = useTranslation();
  const [hasKey, setHasKey] = useState(false);
  const [key, setKey] = useState('');
  const [state, setState] = useState<'idle' | 'checking' | 'invalid'>('idle');
  useEffect(() => {
    api.tmdbKey().then((r) => setHasKey(r.hasKey));
  }, []);
  useEffect(() => setCanNext(hasKey), [hasKey]);

  const save = async () => {
    setState('checking');
    try {
      await api.saveTmdbKey(key);
      setHasKey(true);
      setState('idle');
    } catch {
      setState('invalid');
    }
  };
  const { movies, tv } = settings.rules;

  return (
    <div className="space-y-4">
      <div className="bg-panel border-line space-y-2 rounded-xl border p-4">
        <p className="text-muted text-sm">{t('setup.tmdb.steps')}</p>
        <a className="text-accent text-sm underline" href="https://www.themoviedb.org/settings/api" target="_blank" rel="noreferrer">
          {t('setup.tmdb.link')}
        </a>
        <label className="block pt-2 text-sm font-medium">{t('setup.tmdb.key')}</label>
        <div className="flex gap-2">
          <input
            dir="ltr"
            type="password"
            autoComplete="off"
            className="bg-bg border-line focus:border-accent w-full rounded-lg border px-3 py-2 outline-none"
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
          <VerifyButton state={state} verified={hasKey && !key.trim()} disabled={!key.trim()} onClick={() => save()} />
        </div>
        {state === 'invalid' && <p className="text-sm text-red-400">{t('setup.tmdb.invalid')}</p>}
      </div>
      <div className="text-muted space-y-1 text-sm">
        <p>{t('setup.tmdb.rules')}</p>
        <p>🎬 {t('setup.tmdb.rulesMovies', { rating: movies.minImdbRating, votes: movies.minImdbVotes.toLocaleString() })}</p>
        <p>📺 {t('setup.tmdb.rulesTv', { rating: tv.minImdbRating, votes: tv.minImdbVotes.toLocaleString() })}</p>
      </div>
    </div>
  );
}
