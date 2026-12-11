import { useTranslation } from 'react-i18next';
import { api } from '../api.ts';
import { usePoll } from '../hooks.ts';

export default function VpnBadge() {
  const { t } = useTranslation();
  const { data, error } = usePoll(api.vpnStatus, 30_000);
  // Its last poll failed, or Core itself says its answer is from before (`notKnown`: the VPN's container did not
  // answer just now): the answer may be out of date, so "connected" would be a guess. Grey, unknown.
  if (error || data?.notKnown)
    return (
      <span className="text-muted inline-flex items-center gap-1.5 text-xs">
        <span className="bg-muted h-2 w-2 rounded-full" />
        {t('vpnBadge.unknown')}
      </span>
    );
  if (!data) return null;
  if (data.enabled && data.hostVpn)
    return <div className="w-full rounded-lg bg-amber-500/15 px-4 py-2 text-center text-sm text-amber-300">⚠ {t('vpnBadge.hostVpn')}</div>;
  if (!data.enabled)
    return <div className="bg-red-500/15 px-4 py-2 text-center text-sm text-red-300">⚠ {t('vpnBadge.none')}</div>;
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs ${data.connected ? 'text-green-400' : 'text-red-400'}`}>
      <span className={`h-2 w-2 rounded-full ${data.connected ? 'bg-green-400' : 'bg-red-400'}`} />
      {data.connected ? t('vpnBadge.on') : t('vpnBadge.off')}
      {data.connected && data.country ? <bdi dir="ltr">({data.country})</bdi> : null}
    </span>
  );
}
