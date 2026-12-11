import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';
import { useState } from 'react';
import { ScreenPathRow, useScreen } from './ScreenPath.tsx';
import GoogleTvSheet from './GoogleTvRemote.tsx';

type Group = 'apple_tv' | 'cast' | 'lg' | 'airplay_tv' | 'speaker';
type Label = 'apple_tv' | 'cast_device' | 'cast_screen' | 'cast_tv' | 'lg' | 'airplay_tv' | 'speaker';
type Today = 'lg_control' | 'lg_setup' | 'cast_also' | 'apple_tv_control' | 'airplay_play' | 'airplay_setup' | 'cast_play' | 'airplay_not' | 'sound_only';
/** One device as GET /api/devices sends it (core/src/tv/devices.ts `DeviceView`): no address, no identifier. */
// `ownScreen`: a Google Cast tablet or hub (core/src/tv/devices.ts castForm): it is the screen, so it has no "Connected to".
type Device = { key: string; group: Group; label: Label; product: string | null; name: string | null; model: string | null; ownScreen?: boolean; today: Today[]; seenNow: boolean; lastSeen: number | null };
type List = { devices: Device[]; searching: boolean; searchedAt: number | null; failed: boolean; now: number };

/** Google's devices with Google TV: they take the Android TV remote (its pairing and keys), as Google's own TV app. */
const GOOGLE_TV = ['Google TV Streamer', 'Chromecast with Google TV'];

/** What CineHarbor does with it today: played on (green), or what to do / what it does not do (quiet). */
const PLAYS: Today[] = ['lg_control', 'apple_tv_control', 'airplay_play', 'cast_play'];

/**
 * Settings → Devices at home (devices-1, devices-2): every device CineHarbor could play to, by kind (Core's order:
 * Apple TV, Google Cast, LG TVs, other AirPlay TVs, speakers; seen now first, then by name). Each row says its kind
 * in words and what is true of it today. Shown, it makes Core search (a search of the last minute is reused); asked
 * again every 5 s. Nothing is played from here.
 */
export default function DevicesPanel() {
  const { t, i18n } = useTranslation();
  const { data: list } = usePoll(() => fetch('/api/devices').then((r) => (r.ok ? (r.json() as Promise<List>) : null)), 5000);
  // The path to the screen of each Google Cast device (screen-path-1); read once, and again after a change.
  const { screen, reload } = useScreen(null);
  // The remote shown in a sheet, only on the Remote button's tap (one at a time).
  const [remote, setRemote] = useState<{ key: string; name: string | null; n: number } | null>(null);
  if (!list) return null;
  const time = (ms: number) => new Date(ms).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' });
  // A device is kept for a day: one last seen before today says the day too (by Core's clock).
  const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();
  const day = (ms: number) => new Date(ms).toLocaleDateString(i18n.language, { weekday: 'long', day: 'numeric', month: 'long' });
  const seen = (d: Device) =>
    d.seenNow ? t('devices.seenNow') : d.lastSeen === null ? t('devices.neverSeen') : sameDay(d.lastSeen, list.now) ? t('devices.lastSeen', { time: time(d.lastSeen) }) : t('devices.lastSeenDay', { day: day(d.lastSeen), time: time(d.lastSeen) });
  // Core sends them in the card's order: a group starts where the kind changes.
  const groups: { group: Group; devices: Device[] }[] = [];
  for (const d of list.devices) {
    const last = groups.at(-1);
    if (last?.group === d.group) last.devices.push(d);
    else groups.push({ group: d.group, devices: [d] });
  }
  const toAppleTv = () => document.querySelector('[data-atv-panel]')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  return (
    <div data-devices className="bg-panel border-line mt-3 space-y-3 rounded-xl border p-4 text-sm">
      <h3 className="font-medium">{t('devices.title')}</h3>
      <p className="text-muted">{t('devices.help')}</p>
      {list.searching && <p className="text-muted text-xs">⏳ {t('devices.searching')}</p>}
      {!list.searching && list.failed && <p className="text-xs text-amber-300">{t('devices.failed')}</p>}
      {!list.searching && !list.devices.length && !list.failed && <p className="text-muted">{t('devices.none')}</p>}
      {groups.map((g) => (
        <section key={g.group} data-device-group={g.group} className="space-y-2">
          <h4 className="text-muted text-xs font-medium tracking-wide uppercase">
            <bdi dir={i18n.dir()}>{t(`devices.group.${g.group}`)}</bdi>
          </h4>
          <ul className="space-y-2">
            {g.devices.map((d) => (
              <li key={d.key} data-device={d.label} data-seen={d.seenNow ? 'now' : 'not'} className={`border-line space-y-0.5 rounded-lg border p-2 ${d.seenNow ? '' : 'opacity-70'}`}>
                <div className="flex flex-wrap items-baseline gap-x-2">
                  {/* A device's own name is English more often than not: isolated, so the punctuation stays put in Hebrew. */}
                  <span className="font-medium">{d.name ? <bdi>{d.name}</bdi> : t('devices.unnamed')}</span>
                  {/* Its kind in words: a Google device by its own model, else the kind; then a model that says more. */}
                  <span data-device-kind className="text-muted text-xs">
                    {d.product ? <bdi dir="ltr">{d.product}</bdi> : <bdi dir={i18n.dir()}>{t(`devices.label.${d.label}`)}</bdi>}
                    {d.model && d.model !== d.product && (
                      <>
                        {' · '}
                        <bdi dir="ltr">{d.model}</bdi>
                      </>
                    )}
                  </span>
                </div>
                {d.today.map((x) => (
                  <div key={x} data-device-today={x} className={`text-xs ${PLAYS.includes(x) ? 'text-green-400' : 'text-muted'}`}>
                    {/* In the page's own direction: a sentence that starts with an English word keeps its full stop on its side. */}
                    <bdi dir={i18n.dir()}>{t(`devices.today.${x}`)}</bdi>
                    {x === 'airplay_setup' && (
                      <>
                        {' '}
                        <button data-device-to-atv className="text-accent underline" onClick={toAppleTv}>
                          {t('devices.toAppleTv')}
                        </button>
                      </>
                    )}
                  </div>
                ))}
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-muted text-xs">{seen(d)}</span>
                  {d.group === 'cast' && /^[0-9a-f]{12}$/.test(d.key) && d.product && GOOGLE_TV.includes(d.product) && (
                    <button data-gtv-remote-open className="border-line rounded-lg border px-2 py-0.5 text-xs" onClick={() => setRemote({ key: d.key, name: d.name, n: Date.now() })}>
                      {t('rc.open')}
                    </button>
                  )}
                </div>
                {d.group === 'cast' && !d.ownScreen && /^[0-9a-f]{12}$/.test(d.key) && <ScreenPathRow device={`cast-${d.key}`} screen={screen} reload={reload} />}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {remote && <GoogleTvSheet key={remote.n} id={remote.key} name={remote.name} onClose={() => setRemote(null)} />}
    </div>
  );
}
