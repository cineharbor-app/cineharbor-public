import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type Settings } from '../api.ts';
import { usePoll, useVpnPicture } from '../hooks.ts';
import { newTag, type VpnPicture } from '../vpnpicture.ts';

/**
 * The VPN server's country (and NordVPN's city). A change is one request (`POST /api/vpn/use`) with a place only: home
 * puts it into what is stored and reconnects, so a page loaded long ago never writes back a provider it still shows
 * (it is refused as stale). `chosen`: the stored choice as the page's picture shows it. `disabled`: the VPN form is
 * open, a request is out or not known, or this visit's read is not in. `onTaken`: answered, with the holds.
 */
export default function VpnLocationPicker({
  vpn,
  chosen,
  countryOnly = false,
  disabled = false,
  blocked,
  onTaken,
}: {
  vpn: VpnPicture;
  chosen: Settings['vpn'];
  countryOnly?: boolean;
  disabled?: boolean;
  /** Asked before anything is sent: the VPN form was opened in this same task (before `disabled` is drawn). */
  blocked?: () => boolean;
  onTaken?: (held: string[]) => void;
}) {
  const { t, i18n } = useTranslation();
  const snap = useVpnPicture(vpn);
  const { data: locations } = usePoll(api.vpnLocations);
  const regionName = useMemo(() => {
    try {
      const dn = new Intl.DisplayNames([i18n.language], { type: 'region' });
      return (code: string, fallback: string) => dn.of(code) ?? fallback;
    } catch {
      return (_: string, fallback: string) => fallback;
    }
  }, [i18n.language]);

  const country = chosen.serverCountries && chosen.serverCountries !== 'auto' ? chosen.serverCountries : 'auto';
  const cities = locations?.find((l) => l.name === country)?.cities ?? [];
  const sorted = useMemo(
    () => [...(locations ?? [])].sort((a, b) => regionName(a.code, a.name).localeCompare(regionName(b.code, b.name), i18n.language)),
    [locations, regionName, i18n.language],
  );

  // What its last request ended with, said under it until the next one begins.
  const [said, setSaid] = useState<'changed' | 'changedUnknown' | 'noKey' | 'notDone' | 'notSaved' | null>(null);
  // A read decided a pick of the picker that got no answer: not taken, or somebody else stored a choice meanwhile.
  const seen = useRef(snap.decided?.n);
  useEffect(() => {
    const d = snap.decided;
    if (!d || d.n === seen.current) return;
    seen.current = d.n;
    if (d.who !== 'picker') return;
    if (d.how === 'notSaved') setSaid('notSaved');
    // Whether the pick was stored before the other change is not known: not said to be "not saved".
    else if (d.how === 'changed') setSaid('changedUnknown');
  }, [snap.decided]);
  // Still there: an ending that comes after it is gone (Settings left) is the page's, said under the row.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    // On the screen: a pick of it decided "not taken" is said here, not under the row.
    const detach = vpn.attach('picker');
    return () => {
      alive.current = false;
      detach();
    };
  }, []);
  /** One request at a time: the picture refuses a second while one is out (also two changes in one task). */
  const send = async (place: { serverCountries: string; serverCity?: string }) => {
    const pic = vpn.snapshot().pic;
    if (!pic || blocked?.()) return;
    setSaid(null);
    const end = await vpn.use({ tag: newTag(), on: pic.tag, place }, 'picker', () => alive.current);
    if (!end || !alive.current) return;
    if (end.kind === 'ok') onTaken?.(end.answer.held);
    else if (end.kind === 'refused') setSaid(end.code === 'vpn_changed' ? 'changed' : end.code === 'key_missing' ? 'noKey' : 'notDone');
  };
  const sending = snap.sending === 'picker';
  const off = disabled || snap.sending !== null;
  // Off (the VPN form is open, a request is out) with the look of the form's own boxes when they are off.
  const select = 'bg-bg border-line w-full rounded-lg border px-2 py-1 disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto';
  const line = (key: string) => <p className="w-full text-xs text-amber-300">{t(key)}</p>;

  return (
    <div className="flex w-full flex-wrap gap-2 sm:w-auto">
      <select className={select} value={country} disabled={off} onChange={(e) => void send({ serverCountries: e.target.value })}>
        <option value="auto">{t('settings.vpnNearest')}</option>
        {sorted.map((l) => (
          <option key={l.code} value={l.name}>
            {regionName(l.code, l.name)}
          </option>
        ))}
      </select>
      {!countryOnly && country !== 'auto' && cities.length > 1 && (
        <select
          className={select}
          value={chosen.serverCity ?? ''}
          disabled={off}
          // "Any city" is a place with no city.
          onChange={(e) => void send({ serverCountries: country, ...(e.target.value ? { serverCity: e.target.value } : {}) })}
        >
          <option value="">{t('settings.vpnAnyCity')}</option>
          {cities.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      )}
      {sending && <p className="text-muted w-full text-xs">{t('setup.vpn.waiting')}</p>}
      {!sending && snap.lost?.who === 'picker' && line('updates.noAnswer')}
      {!sending && said === 'changed' && line('settings.vpnChangedElsewhere')}
      {!sending && said === 'changedUnknown' && line('settings.vpnPlaceChangedUnknown')}
      {!sending && said === 'noKey' && line('settings.vpnNoKey')}
      {!sending && said === 'notDone' && line('settings.vpnNotDone')}
      {!sending && said === 'notSaved' && line('settings.vpnPlaceNotSaved')}
    </div>
  );
}
