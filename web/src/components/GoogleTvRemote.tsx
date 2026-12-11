import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Sheet, { useSheetClose } from './Sheet.tsx';
import { Key, Pad, Slot, TypeBox, keepOpen, useTaps } from './RemoteParts.tsx';
import { askConfirm } from './ConfirmDialog.tsx';

/** GET /api/googletvs (core/src/tv/googletv/remote.ts `list`). */
type List = {
  paired: { id: string; pairedAt: number }[];
  attempt: { id: string; phase: 'asking' | 'code' | 'verifying'; until: number } | null;
  ends: Record<string, { end: string; at: number }>;
  remotes: Record<string, { on: boolean | null; failure: string | null; lgVolume: boolean }>;
};
const base = (id: string) => `/api/googletvs/${encodeURIComponent(id)}`;
const post = (url: string, body?: unknown) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })
    .then(async (r) => ({ ok: r.ok, b: (await r.json().catch(() => ({}))) as { error?: string } }))
    .catch(() => ({ ok: false, b: { error: 'offline' } }));

/**
 * The keys of a paired Google TV Streamer, like its own remote: power, input, settings, the arrows and OK, Back and
 * Home, the media keys, the volume (on the LG TV of its path when it has one), YouTube and Netflix, and a text field
 * for the TV's search. Shown, Core connects at once; hidden or left, Core lets the device go. One tap, one key.
 */
export function GoogleTvKeys({ id }: { id: string }) {
  const { t } = useTranslation();
  const fail = (e: string) => t(`rc.gtv.fail.${e}`, { defaultValue: t('rc.gtv.fail.x') });
  const { msg, waiting, tap } = useTaps(fail);
  useEffect(
    () =>
      keepOpen(
        () => void fetch(`${base(id)}/remote/open`, { method: 'POST' }).catch(() => {}),
        () => void (navigator.sendBeacon?.(`${base(id)}/remote/close`) || fetch(`${base(id)}/remote/close`, { method: 'POST', keepalive: true }).catch(() => {})),
      ),
    [id],
  );
  const key = (k: string) => tap(`${base(id)}/remote/key`, { key: k });
  const name = (k: string) => t(`rc.gtv.key.${k}`);
  const small = 'h-11 min-w-[4.5rem] px-2 text-sm';
  return (
    <div data-gtv-remote={id} className="flex w-full flex-col items-center gap-3 py-1">
      <div className="flex flex-wrap justify-center gap-2">
        <Key k="power" label={`⏻ ${name('power')}`} aria={name('power')} onTap={() => key('power')} cls={small} />
        <Key k="input" label={name('input')} aria={name('input')} onTap={() => key('input')} cls={small} />
        <Key k="settings" label={`⚙ ${name('settings')}`} aria={name('settings')} onTap={() => key('settings')} cls={small} />
      </div>
      <Pad press={(k) => key(k === 'ok' ? 'select' : k)} label={(k) => name(k === 'ok' ? 'select' : k)} ok={t('rc.ok')} />
      <div className="flex flex-wrap justify-center gap-2">
        <Key k="back" label={name('back')} aria={name('back')} onTap={() => key('back')} cls={small} />
        <Key k="home" label={name('home')} aria={name('home')} onTap={() => key('home')} cls={small} />
      </div>
      <div dir="ltr" className="flex flex-wrap justify-center gap-2">
        <Key k="rewind" label="⏪" aria={name('rewind')} onTap={() => key('rewind')} />
        <Key k="play_pause" label="⏯" aria={name('play_pause')} onTap={() => key('play_pause')} />
        <Key k="fast_forward" label="⏩" aria={name('fast_forward')} onTap={() => key('fast_forward')} />
      </div>
      <div dir="ltr" className="flex flex-wrap justify-center gap-2">
        <Key k="volume_down" label="🔉" aria={name('volume_down')} onTap={() => key('volume_down')} />
        <Key k="mute" label="🔇" aria={name('mute')} onTap={() => key('mute')} />
        <Key k="volume_up" label="🔊" aria={name('volume_up')} onTap={() => key('volume_up')} />
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        <Key k="youtube" label="YouTube" aria={name('youtube')} onTap={() => key('youtube')} cls={small} />
        <Key k="netflix" label="Netflix" aria={name('netflix')} onTap={() => key('netflix')} cls={small} />
      </div>
      <TypeBox
        label={t('rc.typeHere')}
        sendLabel={t('rc.send')}
        send={(text) => tap(`${base(id)}/remote/text`, { text })}
        extra={
          <>
            <Key k="delete" label="⌫" aria={name('delete')} onTap={() => key('delete')} cls="h-10 w-12 text-base" />
            <Key k="enter" label="↵" aria={name('enter')} onTap={() => key('enter')} cls="h-10 w-12 text-base" />
          </>
        }
      />
      <Slot msg={msg} busy={waiting > 0} busyText={t('rc.gtv.sending')} note={t('rc.gtv.note')} />
    </div>
  );
}

/** Settings → Devices at home → a Google TV Streamer → Remote: pairing once with the code its TV shows, then its keys. */
export default function GoogleTvSheet({ id, name, onClose }: { id: string; name: string | null; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Sheet id="googletv-remote" title={name ? t('rc.titleOf', { name: `⁨${name}⁩` }) : t('rc.gtv.title')} onClose={onClose}>
      <li className="px-4 py-3">
        <GoogleTvBody id={id} />
        <CloseRow />
      </li>
    </Sheet>
  );
}

function GoogleTvBody({ id }: { id: string }) {
  const { t, i18n } = useTranslation();
  const [list, setList] = useState<List | null>(null);
  const [code, setCode] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const load = () =>
    fetch('/api/googletvs')
      .then((r) => (r.ok ? (r.json() as Promise<List>) : null))
      .then((l) => l && setList(l))
      .catch(() => {});
  const mine = list?.attempt?.id === id ? list.attempt : null;
  // Every second while a pairing goes on (the countdown too); else once.
  useEffect(() => {
    void load();
  }, []);
  useEffect(() => {
    if (!mine) return;
    const timer = setInterval(() => (setNow(Date.now()), void load()), 1000);
    return () => clearInterval(timer);
  }, [!!mine]);
  if (!list) return <p className="text-muted text-sm">⏳ {t('rc.loading')}</p>;
  const paired = list.paired.some((p) => p.id === id);
  const end = list.ends[id]?.end;
  const pair = async () => {
    setErr(null);
    setCode('');
    const r = await post(`${base(id)}/pair`);
    if (!r.ok) setErr(t(`rc.gtv.pairFail.${r.b.error ?? 'x'}`, { defaultValue: t('rc.gtv.pairFail.x') }));
    void load();
  };
  const send = async () => {
    setErr(null);
    const r = await post(`${base(id)}/code`, { code });
    if (!r.ok) setErr(t(`rc.gtv.codeFail.${r.b.error ?? 'x'}`, { defaultValue: t('rc.gtv.codeFail.x') }));
    void load();
  };
  const forget = async () => {
    if (!(await askConfirm(t('rc.gtv.forgetConfirm')))) return;
    await post(`${base(id)}/forget`);
    void load();
  };
  if (mine) {
    const left = Math.max(0, Math.round((mine.until - now) / 1000));
    return (
      <div data-gtv-pairing={mine.phase} className="space-y-3 text-sm">
        {mine.phase === 'asking' && <p className="text-muted">⏳ {t('rc.gtv.asking')}</p>}
        {mine.phase === 'verifying' && <p className="text-muted">⏳ {t('rc.gtv.verifying')}</p>}
        {mine.phase === 'code' && (
          <>
            <p>{t('rc.gtv.typeCode')}</p>
            <div className="flex gap-2">
              <input
                data-gtv-code
                value={code}
                dir="ltr"
                autoFocus
                autoCapitalize="characters"
                autoComplete="one-time-code"
                spellCheck={false}
                // No maxLength: a code pasted with spaces or a dash ("A1 B2 C4") is cleaned first, then cut to six.
                onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^0-9A-F]/g, '').slice(0, 6))}
                onKeyDown={(e) => e.key === 'Enter' && code.length === 6 && void send()}
                aria-label={t('rc.gtv.codeLabel')}
                className="bg-bg border-line h-11 w-36 rounded-lg border px-3 text-center font-mono text-lg tracking-widest"
              />
              <button data-gtv-send-code className="bg-accent h-11 rounded-lg px-4 text-sm font-medium text-black disabled:opacity-50" disabled={code.length !== 6} onClick={() => void send()}>
                {t('rc.gtv.pair')}
              </button>
            </div>
            <p className="text-muted text-xs">{t('rc.gtv.codeHint', { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` })}</p>
          </>
        )}
        {err && <p className="text-amber-300">{err}</p>}
        <button className="text-muted text-xs underline" onClick={() => void post(`${base(id)}/cancel`).then(load)}>
          {t('rc.cancel')}
        </button>
      </div>
    );
  }
  if (!paired)
    return (
      <div data-gtv-unpaired className="space-y-3 text-sm">
        <p>{t('rc.gtv.pairHelp')}</p>
        {end && end !== 'paired' && (
          <p data-gtv-end={end} className="text-amber-300">
            {t(`rc.gtv.end.${end.replace(/ /g, '_')}`, { defaultValue: t('rc.gtv.end.x') })}
          </p>
        )}
        {err && <p className="text-amber-300">{err}</p>}
        <button data-gtv-pair className="bg-accent h-11 w-full rounded-lg text-sm font-medium text-black" onClick={() => void pair()}>
          {t('rc.gtv.showCode')}
        </button>
      </div>
    );
  return (
    <div className="space-y-2">
      {end === 'paired' && <p className="text-center text-xs text-green-400">✓ {t('rc.gtv.pairedNow')}</p>}
      <GoogleTvKeys id={id} />
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="text-muted">
          {t('rc.gtv.pairedSince', { date: new Date(list.paired.find((p) => p.id === id)!.pairedAt).toLocaleDateString(i18n.language, { day: 'numeric', month: 'long' }) })}
        </span>
        <span className="flex gap-3">
          <button className="text-muted underline" onClick={() => void pair()}>
            {t('rc.gtv.pairAgain')}
          </button>
          <button data-gtv-forget className="text-muted underline" onClick={() => void forget()}>
            {t('rc.gtv.forget')}
          </button>
        </span>
      </div>
    </div>
  );
}

/** Closes the remote's sheet (a tap outside it, or Back, does too); closing it lets the device go. */
export function CloseRow() {
  const { t } = useTranslation();
  const close = useSheetClose();
  return (
    <button data-rc-close className="border-line mt-3 h-11 w-full rounded-lg border text-sm" onClick={close}>
      {t('rc.close')}
    </button>
  );
}
