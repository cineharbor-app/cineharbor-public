import type { StackManager } from './manager.ts';
import type { SettingsStore } from '../settings.ts';

/**
 * Checks the VPN every 5 minutes. If it has been down for 3 checks in a row, re-applies the
 * stack, which picks a fresh recommended server (a server can go offline or move). It tells nobody: the
 * health alert (`startHealthAlerts`) is the VPN's one voice on Telegram, and it remembers across restarts.
 */
export function startVpnWatchdog(
  stack: StackManager,
  settings: SettingsStore,
  { intervalMs = 5 * 60_000, failuresBeforeReconnect = 3 }: { intervalMs?: number; failuresBeforeReconnect?: number } = {},
) {
  let failures = 0;
  let qbitDead = 0;
  const id = setInterval(async () => {
    const s = settings.get();
    if (!s.setupComplete || (s.vpn.provider !== 'nordvpn' && s.vpn.provider !== 'other')) return;
    if ((await stack.status()).phase !== 'ready') return;
    const v = await stack.vpnStatus();
    // Not known (docker said nothing about the VPN's container): no count either way, never a new server for it (rule 6).
    if (v.notKnown) return;
    failures = v.connected ? 0 : failures + 1;
    // Port forwarding (e.g. Proton VPN): make sure qBittorrent listens on the forwarded port. gluetun
    // also tells it on every change; this covers a qBittorrent restart that lost the setting.
    if (v.connected && v.forwardedPort) {
      const q = stack.engines().qbit;
      const prefs = await q.preferences().catch(() => null);
      if (prefs && prefs.listen_port !== v.forwardedPort) await q.setPreferences({ listen_port: v.forwardedPort, random_port: false, upnp: false }).catch(() => {});
    }
    // VPN fine but qBittorrent cut off from the network (no DHT nodes, "disconnected") → restart it.
    if (v.connected) {
      const info = await stack.engines().qbit.transferInfo().catch(() => null);
      const dead = info && (info.connection_status === 'disconnected' || info.dht_nodes === 0);
      qbitDead = dead ? qbitDead + 1 : 0;
      if (qbitDead >= 2) {
        qbitDead = 0;
        await stack.restartService('qbittorrent').catch(() => {});
      }
    }
    if (failures >= failuresBeforeReconnect) {
      failures = 0;
      stack.apply({ newVpnServer: true });
    }
  }, intervalMs);
  return () => clearInterval(id);
}

/**
 * The engines failed to start (e.g. the image registry was down, Docker restarted): try again every
 * 10 minutes instead of staying stuck until someone restarts. The health alerts already tell the
 * user on Telegram when the engines are down for a while, and again when they are back.
 */
export function startSelfHeal(stack: StackManager, settings: SettingsStore, log: (m: string) => void, intervalMs = 10 * 60_000) {
  // Tries since the engines last worked: "fixed by itself" is said once they work again, not at every try.
  let tries = 0;
  const id = setInterval(async () => {
    // Nothing may leave this callback: nobody awaits it, and an unhandled rejection stops Core. The log
    // also counts what was fixed, in the database, and that write throws when the Mac's disk is full.
    try {
      if (!settings.get().setupComplete) return;
      const st = await stack.status().catch(() => null);
      if (st?.phase === 'ready' && tries) {
        log(`Engines working again after ${tries} automatic ${tries === 1 ? 'try' : 'tries'}`);
        tries = 0;
      }
      // Engines fine, only the subtitles' settings are owed (they did not go in at the start, or were saved
      // while subtitles were stopped): those alone. A short wait: during a library copy Bazarr is stopped
      // on purpose, and the next round asks again.
      if (st?.phase === 'ready' && stack.subtitlesPending) {
        await stack.configureSubtitles(10_000).then(() => log('Subtitles settings applied'), () => {});
        return;
      }
      // The subtitle engine's restart for its new name on Wizdom, owed while it was not allowed (engines/wizdomname.ts).
      if (st?.phase === 'ready' && stack.wizdomRestartOwed?.()) await stack.wizdomName(true);
      if (st?.phase !== 'error') return;
      tries++;
      log(`Engines are in an error state (${st.error ?? 'unknown'}) — trying again`);
      stack.apply();
    } catch {
      /* the next round tries again */
    }
  }, intervalMs);
  return () => clearInterval(id);
}

/**
 * Every minute: the download program found stopped while the engines are ready is started again (see
 * `reviveDownloads`). Says so once per start; never lets an error out (nobody awaits the round).
 */
export function startDownloadsRevive(stack: Pick<StackManager, 'reviveDownloads'>, log: (m: string) => void, intervalMs = 60_000) {
  let busy = false;
  const id = setInterval(() => {
    if (busy) return;
    busy = true;
    stack
      .reviveDownloads()
      .then((started) => {
        if (started) log('The download program was found stopped and was started again');
      })
      .catch(() => {})
      .finally(() => {
        busy = false;
      });
  }, intervalMs);
  id.unref?.();
  return () => clearInterval(id);
}
