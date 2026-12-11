// The VPN form: the Settings VPN card opened with "Change", the wizard's VPN step (the same form, VpnStep in
// web/src/pages/Setup.tsx), and the country picker. Answers as Core gives them: GET /api/vpn/credentials is the VPN read
// (core/src/vpn/stored.ts vpnRead: the stored choice, which keys are stored and whose, home's tag, the holds), never a
// key; POST /api/vpn/use answers the same read with `ok`, or a refusal (core/src/routes/stack.ts).
import { settings } from '../fixtures/base.mjs';
import { drop, hang } from '../mocks.mjs';

const TAG = 'tag-shots-0001';
const choice = (otherProvider) => (otherProvider ? { provider: 'other', otherProvider, serverCountries: 'Netherlands' } : { provider: 'nordvpn', serverCountries: 'Switzerland', serverCity: 'Zurich' });
/** The VPN read for this choice: whose key is stored, and which keys. */
const read = (vpn, keys = {}) => ({ vpn, hasKey: false, hasPresharedKey: false, hasNordToken: false, keyFor: null, tag: TAG, held: [], ...keys });
const own = (vpn, extra = {}) => read(vpn, { hasKey: true, keyFor: vpn.provider === 'nordvpn' ? 'nordvpn' : `other:${vpn.otherProvider}`, ...extra });

/** Settings with this VPN choice stored (the VPN not connected), these answers, and these steps. */
const settingsPage = (vpn, credentials, { steps = [], extra = {} } = {}) => ({
  route: '/settings',
  fullPage: false,
  steps,
  overrides: ({ lang }) => ({
    '/api/settings': { ...settings(lang), vpn },
    '/api/vpn/status': { enabled: true, connected: false },
    '/api/vpn/credentials': credentials,
    ...extra,
  }),
});
// The form is far down a long page: a tap on a label (it does nothing) brings it into sight.
const OPEN = [{ click: 'settings.vpnChange' }, { click: 'setup.vpn.privateKey' }, { wait: 400 }];

/** The wizard (setup not finished) brought to its VPN step with Next, with this choice stored. */
const wizardVpnStep = (otherProvider, credentials) => ({
  route: '/',
  steps: [{ click: 'common.next' }, { wait: 300 }, { click: 'common.next' }, { wait: 300 }, { click: 'common.next' }, { waitFor: 'setup.vpn.title' }, { wait: 300 }],
  overrides: ({ lang }) => {
    const s = { ...settings(lang), vpn: choice(otherProvider), setupComplete: false };
    return {
      '/api/settings': s,
      // The disk step lists the disks (GET /api/system/disks, routes/api.ts); the library folder on it is
      // already chosen, so Next is on.
      '/api/system/disks': {
        disks: [{ device: '/dev/disk4s1', mountPoint: '/Volumes/Library Disk', name: 'Library Disk', sizeBytes: 4e12, usedBytes: 1.5e12, availableBytes: 2.5e12, external: true, libraryRoot: s.libraryRoot, fsType: 'apfs', readOnly: false }],
        suggestedMountPoint: '/Volumes/Library Disk',
        suggestedLibraryRoot: s.libraryRoot,
      },
      '/api/vpn/credentials': credentials,
    };
  },
});

/**
 * Settings with this choice stored, whose request gets no answer (POST /api/vpn/use dropped): every VPN read after it
 * finds `later`, another device's write with its own tag.
 */
const afterNoAnswer = (vpn, before, later) => ({
  ...settingsPage(vpn, before),
  overrides: ({ lang }) => {
    let sent = false;
    return {
      ...settingsPage(vpn, before).overrides({ lang }),
      '/api/vpn/credentials': () => (sent ? later : before),
      'POST /api/vpn/use': () => {
        sent = true;
        return drop();
      },
    };
  },
});

const PIA = { provider: 'other', otherProvider: 'private internet access', serverCountries: 'Netherlands' };
const AIRVPN = choice('airvpn');
const NORD = choice(null);

export default [
  {
    name: 'vpn/settings-old-provider-card',
    description: 'Settings of an install that chose Private Internet Access (no longer offered; it never connected): the VPN provider row shows the stored name',
    ...settingsPage(PIA, own(PIA)),
  },
  {
    name: 'vpn/settings-old-provider',
    description: 'Settings of an install that chose Private Internet Access (no longer offered; it never connected), the VPN form opened: the list asks for a provider',
    ...settingsPage(PIA, own(PIA), { steps: OPEN }),
  },
  {
    name: 'vpn/settings-airvpn',
    description: 'Settings, the VPN form opened with AirVPN stored and only its private key (from before this version): the preshared key box shows, Apply stays off',
    ...settingsPage(AIRVPN, own(AIRVPN), { steps: OPEN }),
  },
  {
    name: 'vpn/settings-draft',
    description: 'Settings, the VPN form opened on AirVPN with its keys, then the NordVPN card tapped: the draft line says nothing is saved until Apply, Apply stays off until the token is typed',
    ...settingsPage(AIRVPN, own(AIRVPN, { hasPresharedKey: true }), { steps: [...OPEN, { click: 'setup.vpn.nordvpnHint' }, { click: 'setup.vpn.nordToken' }, { wait: 300 }] }),
  },
  {
    name: 'vpn/settings-waiting',
    description: 'Settings, Apply tapped on AirVPN with its keys kept, home not answered yet: everything is off and the waiting line stands by the buttons',
    ...settingsPage(AIRVPN, own(AIRVPN, { hasPresharedKey: true }), { steps: [...OPEN, { click: 'settings.vpnApply' }, { waitFor: 'setup.vpn.waiting' }], extra: { 'POST /api/vpn/use': hang() } }),
  },
  {
    name: 'vpn/settings-unknown',
    description: 'Settings, Apply got no answer and the form was closed: the row says it is not known whether the change was saved, and Change is off',
    ...settingsPage(AIRVPN, own(AIRVPN, { hasPresharedKey: true }), {
      steps: [...OPEN, { click: 'settings.vpnApply' }, { waitFor: 'updates.noAnswer' }, { click: 'settings.close' }, { waitFor: 'settings.vpnUnknown' }, { scrollTo: 'settings.vpnProvider' }],
      extra: { 'POST /api/vpn/use': drop() },
    }),
  },
  {
    name: 'vpn/settings-last-notsaved',
    description: 'Settings, Apply got no answer and the form was closed; a read past the 20 seconds still shows what was stored: the row says the last VPN change was not saved (takes about 25 seconds)',
    ...settingsPage(AIRVPN, own(AIRVPN, { hasPresharedKey: true }), {
      steps: [...OPEN, { click: 'settings.vpnApply' }, { waitFor: 'updates.noAnswer' }, { click: 'settings.close' }, { waitFor: 'settings.vpnUnknown' }, { wait: 21_000 }, { waitFor: 'settings.vpnLastNotSaved' }, { scrollTo: 'settings.vpnProvider' }],
      extra: { 'POST /api/vpn/use': drop() },
    }),
  },
  {
    name: 'vpn/settings-noread',
    description: 'Settings while the VPN read gets no answer: the row says the VPN settings could not be read, and Change and the country picker are off',
    ...settingsPage(NORD, drop(), { steps: [{ waitFor: 'settings.vpnNoRead' }, { scrollTo: 'settings.vpnProvider' }] }),
  },
  {
    name: 'vpn/settings-nokey',
    description: 'Settings of an install from before whose stored key is not known to be NordVPN\'s: no country picker, and the row says the key is not stored',
    ...settingsPage(NORD, read(NORD, { hasKey: true, hasNordToken: true, keyFor: 'unknown' }), { steps: [{ waitFor: 'settings.vpnNoKey' }, { scrollTo: 'settings.vpnProvider' }] }),
  },
  {
    name: 'vpn/settings-picker-waiting',
    description: 'Settings, another country picked, home not answered yet: the picker and Change are off, and the waiting line stands under the picker',
    ...settingsPage(NORD, own(NORD, { hasNordToken: true }), { steps: [{ wait: 600 }, { pick: 'Israel' }, { waitFor: 'setup.vpn.waiting' }, { scrollTo: 'settings.vpnProvider' }], extra: { 'POST /api/vpn/use': hang() } }),
  },
  {
    name: 'vpn/settings-picker-notsaved',
    description: 'Settings, another country picked and no answer; a read past the 20 seconds still shows what was stored: the picker shows it again and says the location was not saved (takes about 25 seconds)',
    ...settingsPage(NORD, own(NORD, { hasNordToken: true }), {
      steps: [{ wait: 600 }, { pick: 'Israel' }, { waitFor: 'settings.vpnUnknown' }, { wait: 21_000 }, { waitFor: 'settings.vpnPlaceNotSaved' }, { scrollTo: 'settings.vpnProvider' }],
      extra: { 'POST /api/vpn/use': drop() },
    }),
  },
  {
    name: 'vpn/settings-changed-unknown',
    description: 'Settings, Apply on AirVPN got no answer; the next read shows another device stored Mullvad meanwhile: the form shows what is stored and says the settings changed meanwhile, without claiming this change was not saved (takes about 15 seconds)',
    ...afterNoAnswer(AIRVPN, own(AIRVPN, { hasPresharedKey: true }), own(choice('mullvad'), { tag: 'tag-shots-0002' })),
    steps: [...OPEN, { click: 'settings.vpnApply' }, { waitFor: 'updates.noAnswer' }, { wait: 11_000 }, { waitFor: 'setup.vpn.changedUnknown' }, { scrollTo: 'setup.vpn.changedUnknown' }],
  },
  {
    name: 'vpn/settings-last-changed',
    description: 'Settings, Apply on AirVPN got no answer and the form was closed; the next read shows another device stored Mullvad meanwhile: the row shows what is stored and says the settings were changed from somewhere else, to check it (takes about 15 seconds)',
    ...afterNoAnswer(AIRVPN, own(AIRVPN, { hasPresharedKey: true }), own(choice('mullvad'), { tag: 'tag-shots-0002' })),
    steps: [...OPEN, { click: 'settings.vpnApply' }, { waitFor: 'updates.noAnswer' }, { click: 'settings.close' }, { waitFor: 'settings.vpnUnknown' }, { wait: 11_000 }, { waitFor: 'settings.vpnLastChanged' }, { scrollTo: 'settings.vpnProvider' }],
  },
  {
    name: 'vpn/settings-picker-changed-unknown',
    description: 'Settings, another country picked and no answer; the next read shows another device stored another place meanwhile: the picker shows what is stored and says the settings changed meanwhile (takes about 15 seconds)',
    ...afterNoAnswer(NORD, own(NORD, { hasNordToken: true }), own({ ...NORD, serverCity: 'Geneva' }, { hasNordToken: true, tag: 'tag-shots-0002' })),
    steps: [{ wait: 600 }, { pick: 'Israel' }, { waitFor: 'settings.vpnUnknown' }, { wait: 11_000 }, { waitFor: 'settings.vpnPlaceChangedUnknown' }, { scrollTo: 'settings.vpnProvider' }],
  },
  {
    name: 'vpn/wizard-airvpn',
    description: "The wizard's VPN step with AirVPN stored and nothing stored yet: private key, address and the preshared key box; Next stays off",
    ...wizardVpnStep('airvpn', read(AIRVPN)),
  },
  {
    name: 'vpn/wizard-notsaved-choose',
    description: "The wizard's VPN step: \"No VPN\" ticked and Next with no answer; Back, and the step entered again while it is not known (it shows what is stored); a read past the 20 seconds: the choice was not saved, choose it again (takes about 25 seconds)",
    ...wizardVpnStep('airvpn', own(AIRVPN, { hasPresharedKey: true })),
    overrides: (o) => ({ ...wizardVpnStep('airvpn', own(AIRVPN, { hasPresharedKey: true })).overrides(o), 'POST /api/vpn/use': drop() }),
    steps: [
      ...wizardVpnStep('airvpn', null).steps,
      { click: 'setup.vpn.noneHint' },
      { tick: true },
      { click: 'common.next' },
      { waitFor: 'updates.noAnswer' },
      { click: 'common.back' },
      { waitFor: 'setup.devices.title' },
      { click: 'common.next' },
      { waitFor: 'setup.vpn.title' },
      { wait: 21_000 },
      { waitFor: 'setup.vpn.notSavedChoose' },
      { scrollTo: 'setup.vpn.notSavedChoose' },
    ],
  },
  {
    name: 'vpn/wizard-proton',
    description: "The wizard's VPN step with Proton VPN stored, its key stored: the guide, private key and address, \"Verified\", no preshared key box; Next is on",
    ...wizardVpnStep('protonvpn', own(choice('protonvpn'))),
  },
];
