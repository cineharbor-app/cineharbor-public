// A stand-in for the Android app's bridge (window.CineHarborApp, android/.../MainActivity.kt `Bridge`), for states and
// driving tests that show the page as it is inside the app. Every call is recorded in window.__appCalls; the sound on
// the phone's record is kept as the app would (phoneSoundId). Runs in the page (addInitScript): no imports.
export function standInApp(o = {}) {
  const calls = [];
  let sound = '';
  window.__appCalls = calls;
  const rec = (name, ...args) => calls.push([name, ...args]);
  window.CineHarborApp = {
    version: () => '1.8.0',
    versionCode: () => 10800,
    log: () => '[]',
    device: () => 'Stand-in phone · Android 15',
    openExternal: (u) => rec('openExternal', u),
    updateState: () => '',
    nowPlaying: (n) => rec('nowPlaying', n),
    lookAgain: () => rec('lookAgain'),
    checkUpdates: () => rec('checkUpdates'),
    setServers: () => {},
    phoneSoundStart: (id) => {
      rec('phoneSoundStart', id);
      sound = id;
    },
    phoneSoundStop: () => {
      rec('phoneSoundStop');
      sound = '';
    },
    phoneSoundResync: () => rec('phoneSoundResync'),
    phoneSoundId: () => sound,
  };
  // App 1.9: copies for a flight (`o.offline`), with the phone's free room as the app would say it.
  if (o.offline) {
    Object.assign(window.CineHarborApp, {
      version: () => '1.9.0',
      versionCode: () => 10900,
      offlineSupported: () => true,
      offlineDeviceId: () => 'stand-in-phone-0001',
      offlineFreeBytes: () => o.free ?? 41e9,
      offlineOpen: () => rec('offlineOpen'),
      offlineSync: () => rec('offlineSync'),
    });
  }
  // App 1.9.1: the copying now (`o.status`, as Offline.statusJson writes it; `last.ago` seconds before now).
  if (o.offline && o.status) {
    const st = o.status;
    Object.assign(window.CineHarborApp, {
      version: () => '1.9.1',
      versionCode: () => 10901,
      offlineStatus: () => JSON.stringify({ running: !!st.running, item: st.item ?? null, share: st.share ?? null, last: st.last ? { at: Date.now() - (st.last.ago ?? 0) * 1000, end: st.last.end, copied: st.last.copied ?? 0 } : null }),
    });
  }
  // App 1.9.3 (`o.v193`): Play by id, "Copy on mobile data" (the ids allowed kept as the app keeps them, `o.allowed`),
  // and the phone's network in the status (`o.net`: wifi, cellular, roaming).
  if (o.offline && o.v193) {
    const st = o.status ?? {};
    const allowed = new Set(o.allowed ?? []);
    Object.assign(window.CineHarborApp, {
      version: () => '1.9.3',
      versionCode: () => 10903,
      offlineStatus: () => JSON.stringify({ running: !!st.running, item: st.item ?? null, share: st.share ?? null, last: st.last ? { at: Date.now() - (st.last.ago ?? 0) * 1000, end: st.last.end, copied: st.last.copied ?? 0 } : null, net: o.net ?? 'wifi' }),
      offlinePlay: (id) => (rec('offlinePlay', id), true),
      offlineCopyOnMobile: (id) => (rec('offlineCopyOnMobile', id), allowed.add(id), true),
      offlineStopMobile: (id) => (rec('offlineStopMobile', id), allowed.delete(id)),
      offlineMobileAllowed: () => JSON.stringify([...allowed]),
    });
  }
}
