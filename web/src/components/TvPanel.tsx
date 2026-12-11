import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';
import { loadTvs, type TvView } from './TvButtons.tsx';
import { askConfirm } from './ConfirmDialog.tsx';
import LgRemoteSheet from './LgRemote.tsx';

/** The home's TVs: names, pairing LG TVs (to turn them on and open Plex), finding them on the network. */
export default function TvPanel() {
  const { t } = useTranslation();
  const [tick, setTick] = useState(0);
  const [waiting, setWaiting] = useState(false);
  // Every 2 s while a TV waits for "allow" on its screen.
  const { data: tvs } = usePoll(() => fetch('/api/tvs').then((r) => r.json() as Promise<TvView[]>), waiting ? 2000 : 15_000, [tick]);
  useEffect(() => setWaiting(!!tvs?.some((x) => x.pairing?.state === 'waiting')), [tvs]);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ id: string; ok: boolean; text: string } | null>(null);
  // The LG remote, in a sheet: only on the Remote button's tap.
  const [remote, setRemote] = useState<{ id: string; name: string; n: number } | null>(null);
  const refresh = () => {
    void loadTvs(true);
    setTick((x) => x + 1);
  };
  const post = (path: string, body?: unknown) =>
    fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }).then(async (r) => ({ ok: r.ok, b: (await r.json().catch(() => ({}))) as { error?: string; found?: number } }));

  const discover = async () => {
    setBusy('discover');
    const r = await post('/api/tvs/discover').catch(() => null);
    setMsg({ id: 'discover', ok: !!r?.ok, text: r?.ok ? t('tvs.found', { n: r.b.found ?? 0 }) : t('tvs.err.x') });
    setBusy(null);
    refresh();
  };
  /** Starts pairing; the TV list then shows "waiting" until it is accepted on the TV (or fails). */
  const pair = async (tv: TvView, fresh = false) => {
    setMsg(null);
    setWaiting(true);
    const r = await post(`/api/tvs/${encodeURIComponent(tv.id)}/pair${fresh ? '?fresh=1' : ''}`).catch(() => null);
    if (!r?.ok) setMsg({ id: tv.id, ok: false, text: t(`tvs.err.${(r?.b.error ?? 'x').split(':')[0]}`, { defaultValue: t('tvs.err.x') }) });
    refresh();
  };
  const errText = (e?: string) => t(`tvs.err.${e ?? 'x'}`, { defaultValue: t('tvs.err.x') });
  const rename = async (tv: TvView, name: string) => {
    if (name.trim() === tv.name) return;
    await post(`/api/tvs/${encodeURIComponent(tv.id)}/name`, { name });
    refresh();
  };

  return (
    <div className="bg-panel border-line space-y-3 rounded-xl border p-4 text-sm">
      <p className="text-muted">{t('tvs.help')}</p>
      <div className="space-y-2">
        {(tvs ?? []).map((tv) => (
          <div key={tv.id} className="border-line flex flex-wrap items-center gap-2 rounded-lg border p-2">
            <input
              defaultValue={tv.name}
              onBlur={(e) => rename(tv, e.target.value)}
              className="bg-bg border-line w-40 rounded-lg border px-2 py-1"
              aria-label={t('tvs.name')}
            />
            <span className="text-muted text-xs" dir="ltr">
              {[tv.model, tv.ip].filter(Boolean).join(' · ')}
            </span>
            <span className={`text-xs ${tv.open ? 'text-green-400' : 'text-muted'}`}>{tv.open ? t('tvs.plexOpen') : t('tvs.plexClosed')}</span>
            {tv.kind === 'lg' &&
              (tv.pairing?.state === 'waiting' ? (
                <span className="w-full text-xs text-amber-300">⏳ {t('tvs.confirmOnTv')}</span>
              ) : tv.paired ? (
                <>
                  <span className="text-xs text-green-400">✓ {t('tvs.canTurnOn')}{tv.canWake ? '' : ` (${t('tvs.noWake')})`}</span>
                  {/* The TV's id in the list is "lg:<its record>"; the remote goes by the record. */}
                  <button data-lg-remote-open className="border-line rounded-lg border px-2 py-0.5 text-xs" onClick={() => setRemote({ id: tv.id.replace(/^lg:/, ''), name: tv.name, n: Date.now() })}>
                    {t('rc.open')}
                  </button>
                  <button className="text-muted text-xs underline" onClick={async () => (await askConfirm(t('tvs.repairConfirm', { name: tv.name }))) && pair(tv, true)}>
                    {t('tvs.repair')}
                  </button>
                </>
              ) : (
                <button className="border-line rounded-lg border px-2 py-0.5 text-xs" onClick={() => pair(tv)}>
                  {tv.pairing?.state === 'failed' ? `↻ ${t('tvs.pairAgain')}` : t('tvs.pair')}
                </button>
              ))}
            {tv.kind === 'lg' && tv.pairing?.state === 'failed' && <span className="w-full text-xs text-red-400">{errText(tv.pairing.error)}</span>}
            {msg?.id === tv.id && <span className={`w-full text-xs ${msg.ok ? 'text-amber-300' : 'text-red-400'}`}>{msg.text}</span>}
            {/* What was learned about AV1 on this TV (nothing for a TV not known). */}
            {tv.av1 && (
              <span data-av1-tv={tv.av1} className="text-muted w-full text-xs">
                {t(tv.av1 === 'no' ? 'tvs.av1No' : 'tvs.av1Yes')}
              </span>
            )}
          </div>
        ))}
        {tvs && !tvs.length && <p className="text-muted">{t('tvs.none')}</p>}
      </div>
      {/* Only while a TV is known not to play AV1 as it is. */}
      {tvs?.some((x) => x.av1 === 'no') && (
        <p data-av1-prefer className="text-muted text-xs">
          {t('tvs.av1Prefer')}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button className="border-line rounded-lg border px-3 py-1 text-xs disabled:opacity-50" disabled={!!busy} onClick={discover}>
          {busy === 'discover' ? '…' : t('tvs.discover')}
        </button>
        {msg?.id === 'discover' && <span className="text-xs">{msg.text}</span>}
      </div>
      <p className="text-muted text-xs">{t('tvs.wakeHelp')}</p>
      {remote && <LgRemoteSheet key={remote.n} id={remote.id} name={remote.name} onClose={() => setRemote(null)} />}
    </div>
  );
}
