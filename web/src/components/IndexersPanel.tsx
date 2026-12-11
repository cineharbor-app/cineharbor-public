import { useTranslation } from 'react-i18next';
import { api, isNoAnswer } from '../api.ts';
import { usePoll } from '../hooks.ts';
import { diskMissingOf } from '../diskguards.ts';
import { siteUis } from '../sites/ui.ts';

/** Which torrent sites are in use and whether each works right now from this network/VPN. */
export default function IndexersPanel() {
  const { t, i18n } = useTranslation();
  const { data, error } = usePoll(api.indexers, 60_000);
  // The engines stopped because a library disk is not connected: that line, by its name, not "not running".
  const away = diskMissingOf(error);
  if (!data)
    return error ? <div className="bg-panel border-line text-muted rounded-xl border p-4 text-sm">{away ? t(away.key, { name: away.name }) : t(isNoAnswer(error) ? 'offline.card' : 'media.enginesDown')}</div> : null;
  const working = data.configured.filter((x) => x.ok).length;
  return (
    <div className="bg-panel border-line space-y-2 rounded-xl border p-4 text-sm">
      <p className={working ? 'text-green-400' : 'text-red-400'}>{t('indexers.summary', { n: working, total: data.configured.length })}</p>
      <ul className="grid gap-1.5 sm:grid-cols-2">
        {data.configured.map((x) => (
          <li key={x.name} className="flex items-center justify-between gap-2">
            <span dir="ltr">{x.name}</span>
            <span className={`text-xs ${x.ok ? 'text-green-400' : 'text-amber-300'}`}>
              {x.ok ? t('indexers.ok') : x.disabledTill ? t('indexers.pausedUntil', { time: new Date(x.disabledTill).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' }) }) : t('indexers.off')}
            </span>
          </li>
        ))}
        {data.unavailable.map((name) => (
          <li key={name} className="text-muted flex items-center justify-between gap-2">
            <span dir="ltr">{name}</span>
            <span className="text-xs">{t('indexers.blocked')}</span>
          </li>
        ))}
      </ul>
      <p className="text-muted text-xs">{t('indexers.hint')}</p>
      {/* Each installed private site's own panels (sites/ui.ts). */}
      {siteUis.map((u) => (
        <u.IndexersSection key={u.id} />
      ))}
    </div>
  );
}
