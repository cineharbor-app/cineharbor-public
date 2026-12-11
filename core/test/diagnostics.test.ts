import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../src/system/diagnostics.ts';

test('redact removes secrets, emails, keys and public IPs', () => {
  const r = redact('token=abcdef123456 me@example.com apikey: "zzzzzz" ip 203.0.113.30 lan 192.168.1.5 172.29.0.4 my-nord-token-value', ['my-nord-token-value']);
  assert.ok(!r.includes('abcdef123456'));
  assert.ok(!r.includes('me@example.com'));
  assert.ok(!r.includes('zzzzzz'));
  assert.ok(!r.includes('my-nord-token-value'));
  assert.ok(r.includes('203.0.x.x'));
  assert.ok(r.includes('192.168.1.5') && r.includes('172.29.0.4'));
});

test("the password qBittorrent prints into its own log for the session never leaves the Mac", async () => {
  const { redact } = await import('../src/system/diagnostics.ts');
  const line = '2026-11-08T14:37:38Z The WebUI administrator password was not set. A temporary password is provided for this session: TEMPPASS1';
  const r = redact(`${line}\nYou should set your own password in program preferences.`, []);
  assert.ok(!r.includes('TEMPPASS1'));
  assert.ok(r.includes('for this session: [secret]'));
  assert.ok(r.includes('You should set your own password'), 'the lines around it stay');
});

test("the engines' busiest programs are read from the last round of top, not from the averages of its first round", async () => {
  const { busiestInTop } = await import('../src/system/diagnostics.ts');
  const out = [
    'top - 02:34:00 up 1 day',
    '  PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND',
    '    1 root      20   0     440     76     12 S   0.0   0.0   0:00.01 s6-svscan',
    '   16 root      20   0     224     28     12 S   0.0   0.0   0:00.00 s6-supervise',
    '',
    'top - 02:34:01 up 1 day',
    '  PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND',
    '  142 abc       20   0 2400000 300000  90000 S  38.0   3.7  12:00.00 qbittorrent-nox',
    '    1 root      20   0     440     76     12 S   0.0   0.0   0:00.01 s6-svscan',
  ];
  assert.deepEqual(busiestInTop(out, 1), ['  142 abc       20   0 2400000 300000  90000 S  38.0   3.7  12:00.00 qbittorrent-nox']);
  assert.deepEqual(busiestInTop([], 5), []);
});

test('the service type is read from its launchd file; a file without one runs as a standard service', async () => {
  const { serviceTypeInFile } = await import('../src/system/servicefile.ts');
  assert.equal(serviceTypeInFile('<dict>\n  <key>KeepAlive</key><true/>\n  <key>ProcessType</key><string>Background</string>\n</dict>'), 'Background');
  assert.equal(serviceTypeInFile('<dict>\n  <key>ProcessType</key>\n  <string>Interactive</string>\n</dict>'), 'Interactive');
  assert.equal(serviceTypeInFile('<dict><key>KeepAlive</key><true/></dict>'), 'not set (standard)');
});

test('a private tracker\'s key in a link never leaves the Mac', async () => {
  const { redact } = await import('../src/system/diagnostics.ts');
  const r = redact('GET https://tracker.example/announce?passkey=0123456789abcdef and torrent_pass=zyxw9876 and authkey: "qqqq1111" rsskey=kkkk2222', []);
  for (const v of ['0123456789abcdef', 'zyxw9876', 'qqqq1111', 'kkkk2222']) assert.ok(!r.includes(v), v);
});

test('the system log\'s viewing mode section shows the stored records and qBittorrent\'s slow mode read live, with no names', async () => {
  const { viewingSection } = await import('../src/system/diagnostics.ts');
  const stored: Record<string, unknown> = {
    'viewing.state': { on: true, since: 1, seenAt: 2, playingAt: 2, endedAt: null, unknownSince: null, read: { at: 2, seen: 'playing', players: 1 }, frozen: { 'abc:9': { offset: 5, since: 2 } } },
    'viewing.slow': { at: 1, prevUp: 10240, prevDl: 10240, wroteUp: 512000, wroteDl: 2097152 },
  };
  const state = { get: <T>(k: string) => (stored[k] as T) ?? null };
  const settings = { get: () => ({ viewing: { enabled: true, up: 512000, down: 2097152 } }) };
  const qbit = {
    preferences: async () => ({ up_limit: 512000, dl_limit: 0, alt_up_limit: 512000, alt_dl_limit: 2097152, scheduler_enabled: false, web_ui_password: 'x' }),
    speedLimitsMode: async () => 1 as const,
  };
  const text = await viewingSection({ state: state as never, settings: settings as never, qbit: () => qbit as never, stopped: { jobs: 3, tasks: 1 } });
  assert.match(text, /^Viewing mode +watching, 1 player\(s\)/m);
  assert.match(text, /slow mode now: 1 · alt_up_limit=512000 · alt_dl_limit=2097152 · scheduler_enabled=false · up_limit=512000 · dl_limit=0/);
  assert.match(text, /"wroteUp": 512000/);
  assert.match(text, /Stopped during viewings since CineHarbor started: 3 Plex job\(s\), 1 nightly task\(s\)/);
  assert.ok(!text.includes('web_ui_password'));
  // qBittorrent not answering: said, and the rest is still there.
  const silent = await viewingSection({ state: state as never, settings: settings as never, qbit: () => ({ preferences: async () => { throw new Error('fetch failed'); }, speedLimitsMode: async () => { throw new Error('fetch failed'); } }) as never, stopped: { jobs: 0, tasks: 0 } });
  assert.match(silent, /slow mode now: \(not readable: fetch failed\)/);
  assert.match(silent, /"prevUp": 10240/);
});

test('the system log\'s viewing mode section shows the jobs waiting for the viewing and what became of the last ones', async () => {
  const { viewingSection } = await import('../src/system/diagnostics.ts');
  const stored: Record<string, unknown> = {
    'viewing.after': [{ id: '1731265331000', at: 1731265331000, job: 'move', kind: 'tv', ids: [4, 5], to: 'fast' }],
    'viewing.afterDone': [{ id: '1731265330000', job: 'organize', at: 1731265339000, outcome: 'failed', error: 'changed' }],
  };
  const text = await viewingSection({
    state: { get: <T>(k: string) => (stored[k] as T) ?? null } as never,
    settings: { get: () => ({}) } as never,
    qbit: () => ({ preferences: async () => ({}), speedLimitsMode: async () => 0 }) as never,
    stopped: { jobs: 0, tasks: 0 },
  });
  assert.match(text, /viewing\.after = .*"job": "move"/s);
  assert.match(text, /viewing\.afterDone = .*"error": "changed"/s);
});

test('the system log\'s viewing section shows how many plays are watched for freezing, not which', async () => {
  const { viewingSection } = await import('../src/system/diagnostics.ts');
  const stored: Record<string, unknown> = {
    'viewing.state': { on: true, since: 1, seenAt: 2, playingAt: 2, endedAt: null, unknownSince: null, read: { at: 2, seen: 'playing', players: 2 }, frozen: { 'f3a9c0d1e2b4:48213': { offset: 1000, since: 1 }, 'cineharbor-tv-77:51007': { offset: 5, since: 2 } } },
  };
  const text = await viewingSection({
    state: { get: <T>(k: string) => (stored[k] as T) ?? null } as never,
    settings: { get: () => ({}) } as never,
    qbit: () => ({ preferences: async () => ({}), speedLimitsMode: async () => 0 }) as never,
    stopped: { jobs: 0, tasks: 0 },
  });
  const line = text.slice(text.indexOf('viewing.state ='), text.indexOf('viewing.after ='));
  assert.match(line, /"frozen": 2/);
  assert.match(line, /"players": 2/);
  for (const id of ['f3a9c0d1e2b4', '48213', 'cineharbor-tv-77', '51007']) assert.ok(!line.includes(id), id);
});

test('the system log lists every one-episode job of a season pack: its episode, age, what it waits for, whether its pack downloads whole, marked or replaced, and its release name, never its hash', async () => {
  const { seasonPacksSection } = await import('../src/system/diagnostics.ts');
  const day = 86_400_000;
  const stored: Record<string, unknown> = {
    'packs.partial': [
      { title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: Date.now() - 3 * day, hash: 'deadbeefcafe', selected: true },
      { title: 'Show.S01.1080p', seriesId: 1, episodeId: 14, season: 1, episode: 4, at: Date.now() - 2 * day, hash: 'deadbeefcafe', selected: true, whole: true, replacedBy: '14|Show.S01.720p|1' },
      { title: 'Show.S01.720p', seriesId: 1, episodeId: 14, season: 1, episode: 4, at: Date.now() - 3_600_000 },
      { title: 'Other.S02.720p', seriesId: 2, episodeId: 21, season: 2, episode: 1, at: Date.now() - 8 * day, hash: 'feedface0001', selected: true, whole: false, releasing: Date.now() - 60_000 },
    ],
  };
  const text = await seasonPacksSection({ state: { get: <T>(k: string) => (stored[k] as T) ?? null } as never, engines: { phase: 'ready' }, holds: [] });
  assert.match(text, /^Season packs +4 one-episode job\(s\)/m);
  assert.match(text, /S01E03 · 3\.0 days · waits for the import · downloads whole: not known yet · Show\.S01\.1080p/);
  assert.match(text, /S01E04 · 2\.0 days · waits for the import · downloads whole: yes · replaced · Show\.S01\.1080p/);
  assert.match(text, /S01E04 · 0\.0 days · waits for the torrent · downloads whole: not known yet · Show\.S01\.720p/);
  assert.match(text, /S02E01 · 8\.0 days · being let go · downloads whole: no · marked · Other\.S02\.720p/);
  assert.ok(!/deadbeef|feedface/.test(text), text);
  // No job: said so.
  assert.match(await seasonPacksSection({ state: { get: () => null } as never }), /no one-episode job/);
});

test("the VPN's preshared key never leaves the Mac: by its value, and by its name in the engine's settings and in a provider's file", async () => {
  const { redact } = await import('../src/system/diagnostics.ts');
  // Made-up keys, written as the VPN engine's settings and a provider's .conf name them.
  const psk = `${'B'.repeat(43)}=`;
  const priv = `${'A'.repeat(43)}=`;
  const text = [
    `WIREGUARD_PRIVATE_KEY=${priv}`,
    `WIREGUARD_PRESHARED_KEY=${psk}`,
    `"WIREGUARD_PRESHARED_KEY": "${psk}",`,
    `PresharedKey = ${psk}`,
    `wireguard_preshared_key: ${psk}`,
  ].join('\n');
  // Not among the stored secrets (a log line from before it was saved, another install's key): its name masks it.
  const r = redact(text, []);
  assert.ok(!r.includes(psk), r);
  assert.ok(!r.includes(priv));
  assert.match(r, /WIREGUARD_PRESHARED_KEY=\[secret\]/);
  assert.match(r, /PresharedKey = \[secret\]/);
  // Stored: its value is masked wherever it appears, whatever surrounds it.
  assert.ok(!redact(`peer key ${psk} in use`, [psk]).includes(psk));
});

test("the VPN engine's own shortened key lines ('Private key: abc...xyz', 'Pre-shared key: abc...xy=') are masked whole", () => {
  // The VPN engine (gluetun) prints the first and last three characters of each key in its settings tree; the
  // system log carries its last lines. Made-up keys.
  const lines = ['├── Private key: AAA...AA=', '│   ├── Pre-shared key: BBB...BB=', '├── pre-shared KEY:   CCC...CC='];
  for (const line of lines) {
    const r = redact(line, []);
    assert.match(r, /key:\s*\[secret\]$/i, r);
    assert.ok(!/AAA|BBB|CCC/.test(r), r);
  }
  // A PEM header (no colon) is left alone.
  assert.equal(redact('-----BEGIN PRIVATE KEY-----', []), '-----BEGIN PRIVATE KEY-----');
});

test("the report's State now carries the VPN line, and marks a provider that would start without its own key", async () => {
  // The report builds State now with the keys store (`secrets:`), the one input of the VPN line; it is optional in
  // readStateNow, so the compiler would not miss it. Real stores; the report only reads them.
  const { buildDiagnostics } = await import('../src/system/diagnostics.ts');
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  settings.update({ vpn: { provider: 'nordvpn' } } as never);
  const secrets = new SecretsStore(db);
  // Every engine call fails at once: only the top of the report matters here.
  const dead: object = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : dead), apply: () => Promise.reject(new Error('no engines in this test')) });
  const text = await buildDiagnostics({
    settings,
    secrets,
    state: new StateStore(db),
    stack: { holds: () => [], status: async () => ({ phase: 'ready' }), engines: () => dead, bazarr: () => dead, vpnStatus: async () => { throw new Error('no VPN in this test'); } } as never,
    updater: { status: () => ({ state: 'idle', error: null, latest: null, available: false, channel: 'stable', rolledBack: null }) } as never,
    organizer: { status: () => ({ phase: 'idle' }), items: () => [] } as never,
    appleTvs: async () => 'made-up Apple TV line',
    memoryPs: async () => '',
  });
  const top = text.split('====================').slice(0, 3).join('');
  assert.match(top, /^VPN +nordvpn\b[^\n]*\n +!! nordvpn takes a key, and none is stored$/m, top);
  db.close();
});

test("the report has the engines' manager's own lines in a section of their own, read from its memory, without a disk's name", async () => {
  const { buildDiagnostics } = await import('../src/system/diagnostics.ts');
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const db = openDb(':memory:');
  const dead: object = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : dead), apply: () => Promise.reject(new Error('no engines in this test')) });
  const lines = ['10:51:20 The first try to start failed: dependency failed to start: container cineharbor-gluetun is unhealthy', '10:52:05 This start made again: gluetun, prowlarr', '10:54:41 Library disk disconnected (Made Up Disk) — stopping the engines until it is back'];
  const report = (stack: object) =>
    buildDiagnostics({
      settings: new SettingsStore(db),
      secrets: new SecretsStore(db),
      state: new StateStore(db),
      stack: { holds: () => [], status: async () => ({ phase: 'ready' }), engines: () => dead, bazarr: () => dead, vpnStatus: async () => { throw new Error('no VPN in this test'); }, ...stack } as never,
      updater: { status: () => ({ state: 'idle', error: null, latest: null, available: false, channel: 'stable', rolledBack: null }) } as never,
      organizer: { status: () => ({ phase: 'idle' }), items: () => [] } as never,
      appleTvs: async () => 'made-up Apple TV line',
      memoryPs: async () => '',
    });
  const section = (text: string) => text.split('====================').find((_, i, all) => /^ Engines' start \(/.test(all[i - 1] ?? '')) ?? '';
  const said = section(await report({ startLines: () => lines }));
  assert.ok(said.includes(lines[0]) && said.includes(lines[1]), said);
  assert.ok(said.includes('10:54:41 Library disk disconnected (…) — stopping the engines until it is back') && !said.includes('Made Up Disk'), said);
  assert.match(section(await report({ startLines: () => [] })), /no line yet/);
  db.close();
});

test('the report lists the translations asked from here by item, with their place in the line, reason and times; no title, and no path in the engine’s words', async () => {
  const { translationsSection } = await import('../src/system/diagnostics.ts');
  const at = Date.parse('2026-11-12T08:00:00Z');
  const stored: Record<string, unknown> = {
    'subtitles.translations': {
      'movie:30': { kind: 'movie', id: 30, title: 'Paper Lantern', page: '/movies/30', askedAt: at, phase: 'failed', phaseAt: at + 2000, reason: 'source_unreadable', codec: 'mov_text', words: 'Failed to extract an unsupported embedded subtitles codec mov_text', endedAt: at + 2000 },
      'episode:7': { kind: 'episode', id: 7, title: 'Some Show · Season 1, episode 2', page: '/tv/3', askedAt: at, phase: 'started', phaseAt: at + 1000, seen: 'running', progress: 12, jobId: 4, sends: 2 },
      'movie:31': { kind: 'movie', id: 31, title: 'Made Up Valley', page: '/movies/31', askedAt: at + 1000, phase: 'queued', phaseAt: at + 1000, waitFrom: at + 5000 },
      'movie:32': {
        kind: 'movie', id: 32, title: 'Fern Hollow', page: '/movies/32', askedAt: at, phase: 'failed', phaseAt: at, reason: 'failed_reason', endedAt: at + 3000,
        words: 'Translation request failed: 429 for url: https://generativelanguage.googleapis.com/v1beta/x /data/Movies/Fern Hollow (2031)/Fern Hollow.en.srt',
      },
    },
  };
  const text = translationsSection({ get: <T>(k: string) => (stored[k] as T) ?? null }, at + 60_000);
  assert.match(text, /movie:30 failed \(source_unreadable, mov_text\) asked 2026-11-12T08:00:00\.000Z/);
  assert.match(text, /unsupported embedded subtitles codec mov_text/);
  assert.match(text, /episode:7 started \(running, 12%, job 4, sent 2 times\)/);
  assert.match(text, /movie:31 queued \(waiting in the line since 2026-11-12T08:00:05\.000Z\)/);
  assert.match(text, /429 for url: https:\/\/generativelanguage\.googleapis\.com\/v1beta\/x <path>/);
  assert.doesNotMatch(text, /Paper Lantern|Some Show|Fern Hollow|Made Up Valley|\/movies\/3|\/data\//);
  assert.equal(translationsSection({ get: () => null }, at), 'none');
});

test('the report’s translations hold no path of the library, also one whose folder has an apostrophe or a quote, or that follows a colon; a web address stays whole', async () => {
  const { translationsSection } = await import('../src/system/diagnostics.ts');
  const at = Date.parse('2026-11-12T08:00:00Z');
  const failed = (id: number, words: string) => [`movie:${id}`, { kind: 'movie', id, title: 'x', page: null, askedAt: at, phase: 'failed', phaseAt: at, reason: 'failed_reason', endedAt: at, words }];
  const stored: Record<string, unknown> = {
    'subtitles.translations': Object.fromEntries([
      failed(40, `Translating from EN to HE using Gemini — /data/Movies/Made Up's "Odd" [Cut] (2031)/Made Up's "Odd" [Cut] (2031).en.srt failed`),
      failed(41, 'subtitles_path:/data/Movies/Paper Lantern (2030)/Paper Lantern.en.srt could not be read'),
      failed(42, 'Too Many Requests for url: https://generativelanguage.googleapis.com/v1beta/models/x:generateContent'),
    ]),
  };
  const text = translationsSection({ get: <T>(k: string) => (stored[k] as T) ?? null }, at + 60_000);
  assert.doesNotMatch(text, /Made Up|Odd|Cut\]|Paper Lantern|\/data\//, text);
  assert.match(text, /using Gemini — <path>/);
  assert.match(text, /subtitles_path:<path>/);
  assert.match(text, /for url: https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/x:generateContent/);
});

test('the report’s translations hold no path that follows a comma or an arrow, nor a file address; a web address stays whole', async () => {
  const { translationsSection } = await import('../src/system/diagnostics.ts');
  const at = Date.parse('2026-11-12T08:00:00Z');
  const failed = (id: number, words: string) => [`movie:${id}`, { kind: 'movie', id, title: 'x', page: null, askedAt: at, phase: 'failed', phaseAt: at, reason: 'failed_reason', endedAt: at, words }];
  const stored: Record<string, unknown> = {
    'subtitles.translations': Object.fromEntries([
      failed(50, 'could not read the files,/data/Movies/Fern Hollow (2031)/Fern Hollow.en.srt'),
      failed(51, 'moved x->/data/Movies/Fern Hollow (2031)/Fern Hollow.en.srt'),
      failed(52, 'source file:///data/Movies/Fern Hollow (2031)/Fern Hollow.en.srt is empty'),
      failed(53, 'Too Many Requests for url: https://generativelanguage.googleapis.com/v1beta/models/x:generateContent, try later'),
    ]),
  };
  const text = translationsSection({ get: <T>(k: string) => (stored[k] as T) ?? null }, at + 60_000);
  assert.doesNotMatch(text, /Fern Hollow|\/data\//, text);
  assert.match(text, /the files,<path>/);
  assert.match(text, /moved x-><path>/);
  assert.match(text, /source <path>/);
  assert.match(text, /for url: https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/x:generateContent, try later/);
});

test('the report’s translations hold no path that follows a semicolon, a bar or a less-than sign, nor a file address in capitals; a web address stays whole', async () => {
  const { translationsSection } = await import('../src/system/diagnostics.ts');
  const at = Date.parse('2026-11-12T08:00:00Z');
  const failed = (id: number, words: string) => [`movie:${id}`, { kind: 'movie', id, title: 'x', page: null, askedAt: at, phase: 'failed', phaseAt: at, reason: 'failed_reason', endedAt: at, words }];
  const stored: Record<string, unknown> = {
    'subtitles.translations': Object.fromEntries([
      failed(60, 'tried two;/data/Movies/Made Up Meadow (2032)/Made Up Meadow.en.srt'),
      failed(61, 'one|/data/Movies/Made Up Meadow (2032)/Made Up Meadow.en.srt'),
      failed(62, 'not readable </data/Movies/Made Up Meadow (2032)/Made Up Meadow.en.srt>'),
      failed(63, 'source FILE:///data/Movies/Made Up Meadow (2032)/Made Up Meadow.en.srt is empty'),
      failed(64, 'source File:///data/Movies/Made Up Meadow (2032)/Made Up Meadow.en.srt is empty'),
      failed(65, 'Quota exceeded; see https://generativelanguage.googleapis.com/v1beta/models/x:generateContent|retry'),
    ]),
  };
  const text = translationsSection({ get: <T>(k: string) => (stored[k] as T) ?? null }, at + 60_000);
  assert.doesNotMatch(text, /Made Up Meadow|\/data\//, text);
  assert.match(text, /tried two;<path>/);
  assert.match(text, /one\|<path>/);
  assert.match(text, /not readable <<path>/);
  assert.equal(text.match(/source <path>/g)?.length, 2, text);
  assert.match(text, /see https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/x:generateContent\|retry/);
});

test('the report’s list of the subtitle engine’s jobs names no path of a re-time, as the translations’ section hides one', async () => {
  const { bazarrJobLines } = await import('../src/system/diagnostics.ts');
  // As the engine lists them (api/system/jobs.py): its re-time job is named "Syncing <path>", then "Synced <path>" (subtitles/sync.py).
  const job = (job_id: number, job_name: string, status: string) => ({ job_id, job_name, status, last_run_time: '2026-11-13T06:00:00+00:00', is_progress: true, is_signalr: false, progress_value: 3, progress_max: 10, progress_message: '' });
  const text = bazarrJobLines([
    job(4, 'Syncing /data/Movies/Paper Lantern (2031)/Paper Lantern.he.srt', 'running'),
    job(3, 'Synced /tv/Made Up Harbour/Season 2/Made Up Harbour - S02E05.en.srt', 'completed'),
    job(2, 'Translating from EN to HE using Gemini', 'completed'),
  ]);
  assert.doesNotMatch(text, /Paper Lantern|Made Up Harbour|\/data|\/tv/);
  assert.equal(text, ['#4 running 2026-11-13T06:00:00+00:00 3/10 Syncing <path>', '#3 completed 2026-11-13T06:00:00+00:00 3/10 Synced <path>', '#2 completed 2026-11-13T06:00:00+00:00 3/10 Translating from EN to HE using Gemini'].join('\n'));
});

test('the report’s list of the subtitle engine’s jobs hides the path in every job’s name, the extraction’s too, by the same rule; titles in names are as before', async () => {
  const { bazarrJobLines } = await import('../src/system/diagnostics.ts');
  // Job names as the engine writes them (subtitles/embedded.py, subtitles/mass_download/movies.py).
  const job = (job_id: number, job_name: string) => ({ job_id, job_name, status: 'completed', last_run_time: null, progress_value: 0, progress_max: 0, progress_message: null });
  const text = bazarrJobLines([
    job(7, 'Extracted /data/Movies/Paper Lantern (2031)/Paper Lantern.en.srt'),
    job(6, 'Failed to extract embedded subtitles since file is missing: /tv/Made Up Harbour/Season 2/Made Up Harbour - S02E05.en.srt'),
    job(5, 'Downloaded missing subtitles for Cove Line (2026)'),
    job(4, 'Syncing series with Sonarr'),
  ]);
  assert.doesNotMatch(text, /\/data|\/tv|Paper Lantern|Made Up Harbour|S02E05/);
  assert.equal(
    text,
    ['#7 completed  0/0 Extracted <path>', '#6 completed  0/0 Failed to extract embedded subtitles since file is missing: <path>', '#5 completed  0/0 Downloaded missing subtitles for Cove Line (2026)', '#4 completed  0/0 Syncing series with Sonarr'].join('\n'),
  );
});

test('the report lists the last moves and re-times of subtitle files with no path and no title', async () => {
  const { timingSection } = await import('../src/system/diagnostics.ts');
  const at = Date.parse('2026-11-12T08:00:00Z');
  const stored: Record<string, unknown> = {
    'subtitles.timing.log': [
      { at: at + 2000, how: 'retime', by: 'auto', ms: -1234, end: 'retimed' },
      { at: at, how: 'step', by: 'hand', ms: 500, end: 'moved' },
    ],
  };
  const text = timingSection({ get: <T>(k: string) => (stored[k] as T) ?? null });
  assert.equal(text, '2026-11-12T08:00:02.000Z re-time by itself: -1234 ms, retimed\n2026-11-12T08:00:00.000Z step by hand: 500 ms, moved');
  assert.equal(timingSection({ get: () => null }), 'none');
});

// The Mac's USB tree, in the shape `system_profiler SPUSBHostDataType` prints it (made-up devices and numbers).
const USB = `USB:

    USB 3.1 Bus:

      Host Controller Driver: AppleT8103USBXHCI
      PCI Device ID: 0x0000

        Media Disk:

          Product ID: 0x1234
          Vendor ID: 0x5678  (Example Corp)
          Version: 30.12
          Serial Number: 57455830303030303030
          Speed: Up to 5 Gb/s
          Manufacturer: Example
          Location ID: 0x01100000 / 2
          Current Available (mA): 900
          Current Required (mA): 896
          Extra Operating Current (mA): 0

    USB 3.0 Bus:

      Host Controller Driver: AppleUSBXHCIFL1100
        Fast SSD:
          Product ID: 0x55aa
          Vendor Name: Example Two
          Link Speed: 10 Gb/s
          Serial Number: ABCDEF0123
          Media:
            BSD Name: disk9
`;

test('the USB lines of the report keep what tells a connection apart (speed, chip, power, firmware), never a serial number', async () => {
  const { usbLines } = await import('../src/system/diagnostics.ts');
  const out = usbLines(USB);
  for (const want of ['USB 3.1 Bus:', 'Host Controller Driver: AppleT8103USBXHCI', 'Media Disk:', 'Product ID: 0x1234', 'Vendor ID: 0x5678  (Example Corp)', 'Version: 30.12', 'Speed: Up to 5 Gb/s', 'Manufacturer: Example', 'Current Available (mA): 900', 'Current Required (mA): 896', 'Host Controller Driver: AppleUSBXHCIFL1100', 'Vendor Name: Example Two', 'Link Speed: 10 Gb/s']) assert.ok(out.includes(want), `missing: ${want}\n${out}`);
  assert.ok(!/Serial|5745583030|ABCDEF0123/i.test(out), out);
  assert.ok(!/Location ID|PCI Device ID|Extra Operating|BSD Name/.test(out), out);
});

test('the power lines of the report are only the ones that decide sleep and a start after a power cut', async () => {
  const { pmsetLines } = await import('../src/system/diagnostics.ts');
  const PMSET = `System-wide power settings:
Currently in use:
 standby              0
 Sleep On Power Button 1
 autorestart          1
 hibernatefile        /var/vm/sleepimage
 powernap             0
 networkoversleep     0
 disksleep            10
 sleep                0 (sleep prevented by sharingd)
 lowpowermode         0
 ttyskeepawake        1
 displaysleep         10
`;
  assert.deepEqual(pmsetLines(PMSET).split('\n'), ['autorestart          1', 'powernap             0', 'disksleep            10', 'sleep                0 (sleep prevented by sharingd)', 'lowpowermode         0']);
});

test('the report says whether the Mac logs in by itself, yes or no, never whose account', async () => {
  const { autoLoginWord } = await import('../src/system/diagnostics.ts');
  assert.equal(autoLoginWord({ stdout: 'someuser\n' }), 'yes');
  assert.equal(autoLoginWord({ stderr: 'The domain/default pair of (/Library/Preferences/com.apple.loginwindow, autoLoginUser) does not exist' }), 'no');
  assert.equal(autoLoginWord({ stderr: 'defaults: command not found' }), 'unknown');
  assert.ok(!autoLoginWord({ stdout: 'someuser' }).includes('someuser'));
});

test('a serial number inside a line the report would keep is still left out', async () => {
  const { usbLines } = await import('../src/system/diagnostics.ts');
  const out = usbLines(['    USB 3.1 Bus:', '        Media Disk:', '          Product ID: 0x1234 (Serial Number 0F1E2D3C4B)', '          Version: 1.00', '        Serial 9A8B7C6D:'].join('\n'));
  assert.ok(out.includes('Version: 1.00'), out);
  assert.ok(!/0F1E2D3C4B|9A8B7C6D/.test(out), out);
});

test('the report says FileVault in four words of its own, never the tool\'s answer (it can name a user)', async () => {
  const { fileVaultWord } = await import('../src/system/diagnostics.ts');
  assert.equal(fileVaultWord('FileVault is On.\n'), 'FileVault: on');
  assert.equal(fileVaultWord('FileVault is Off.\n'), 'FileVault: off');
  assert.equal(fileVaultWord('FileVault is Off, but will be enabled after the next restart.'), 'FileVault: being turned on or off');
  assert.equal(fileVaultWord('FileVault is On.\nEncryption in progress: Percent completed = 40.2'), 'FileVault: being turned on or off');
  assert.equal(fileVaultWord('FileVault is On.\nDecryption in progress: Percent completed = 3.1'), 'FileVault: being turned on or off');
  const named = fileVaultWord("FileVault is Off.\nDeferred enablement appears to be active for user 'someuser'.");
  assert.equal(named, 'FileVault: being turned on or off');
  assert.ok(!named.includes('someuser'));
  assert.equal(fileVaultWord(''), 'FileVault: could not be read');
  assert.equal(fileVaultWord('fdesetup: command not found'), 'FileVault: could not be read');
});

test('the Mac\'s disk lists go into the report reduced to names, ids, sizes, mount points, formats and roles, never a serial number', async () => {
  const { reducedPlist } = await import('../src/system/diagnostics.ts');
  const xml = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
    <key>Containers</key><array><dict>
      <key>ContainerReference</key><string>disk5</string>
      <key>CapacityCeiling</key><integer>4000000000000</integer>
      <key>DesignatedPhysicalStore</key><string>disk4s2</string>
      <key>PhysicalStores</key><array><dict><key>DeviceIdentifier</key><string>disk4s2</string><key>Size</key><integer>4000000000000</integer></dict></array>
      <key>Volumes</key><array>
        <dict><key>DeviceIdentifier</key><string>disk5s1</string><key>Name</key><string>Fast SSD</string><key>Roles</key><array/><key>APFSVolumeUUID</key><string>V-SSD</string><key>FileVault</key><false/></dict>
        <dict><key>DeviceIdentifier</key><string>disk5s2</string><key>Name</key><string>Preboot</string><key>Roles</key><array><string>Preboot</string></array></dict>
      </array>
      <key>SerialNumber</key><string>ZZ00SERIAL99</string>
      <key>OwnerName</key><string>someuser</string>
    </dict></array>
  </dict></plist>`;
  const out = reducedPlist(xml);
  for (const want of ['ContainerReference: disk5', 'CapacityCeiling: 4000000000000', 'DesignatedPhysicalStore: disk4s2', 'DeviceIdentifier: disk5s1', 'Name: Fast SSD', 'Roles: Preboot', 'APFSVolumeUUID: V-SSD', 'FileVault: false']) assert.ok(out.includes(want), `missing ${want}\n${out}`);
  assert.ok(!/ZZ00SERIAL99|someuser|Serial|Owner/i.test(out), out);
  assert.equal(reducedPlist('<plist><dict><key>AllDisks'), '(not a property list)');
});

test('the report\'s partition lines print what was gathered when their time is up, and say that the rest did not answer', async () => {
  const { partitionLines } = await import('../src/system/diagnostics.ts');
  const plist = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0">${body}</plist>`;
  const list = plist(`<dict><key>AllDisksAndPartitions</key><array><dict><key>DeviceIdentifier</key><string>disk8</string><key>Partitions</key><array>
    <dict><key>DeviceIdentifier</key><string>disk8s2</string></dict><dict><key>DeviceIdentifier</key><string>disk9s1</string></dict></array></dict></array></dict>`);
  const info = plist(`<dict><key>DeviceIdentifier</key><string>disk8s2</string><key>VolumeName</key><string>Library old</string><key>VolumeUUID</key><string>V-OLD</string><key>MountPoint</key><string></string><key>FilesystemType</key><string>exfat</string><key>Size</key><integer>24000000000000</integer></dict>`);
  // The second partition's answer never comes (a disk that spins up, a Mac command that hangs).
  const tool = (args: string[]) => (args[0] === 'list' ? Promise.resolve(list) : args[2] === 'disk8s2' ? Promise.resolve(info) : new Promise<string>(() => {}));
  const t0 = Date.now();
  const lines = await partitionLines(tool, 200);
  assert.ok(Date.now() - t0 < 2000, 'waited past its time');
  assert.match(lines.join('\n'), /^disk8s2: name=Library old uuid=V-OLD .*offered-by-connect$/m);
  assert.match(lines.at(-1) ?? '', /^\(the Mac did not answer for every partition within 0 s: the lines above are the ones gathered\)$/);
  // Everything answered: no such line.
  const all = await partitionLines((args) => Promise.resolve(args[0] === 'list' ? list : info), 1000);
  assert.ok(!all.some((l) => /did not answer/.test(l)), all.join('\n'));
});

test('the Mac\'s three disk lists each have a section of their own in the report, so one slow list cannot take the others with it', async () => {
  const { MAC_DISK_LISTS } = await import('../src/system/diagnostics.ts');
  assert.deepEqual(MAC_DISK_LISTS, [['list', '-plist', 'external'], ['list', '-plist', 'external', 'physical'], ['apfs', 'list', '-plist']]);
});

test('the report says, for each library disk, what tells it apart now, the kept look and how many times one was kept, so the owner\'s reports show whether it holds still', async () => {
  const { identityLines } = await import('../src/system/diagnostics.ts');
  const lines = identityLines([
    { root: '/Volumes/Library/CineHarbor', now: { dev: 16777234, ino: 4021, birthtimeMs: Date.UTC(2026, 9, 1, 8, 30) }, kept: { dev: '16777234/4021:1790843400000', uuid: 'VOL-A', at: Date.UTC(2026, 10, 12, 9, 0) }, keptTimes: 2 },
    { root: '/Volumes/Fast SSD/CineHarbor', now: null, kept: null, keptTimes: 0 },
  ]);
  assert.deepEqual(lines, [
    'What tells the library disk at /Volumes/Library/CineHarbor apart: device number 16777234, library folder number 4021, made 2026-10-01T08:30:00.000Z; the last good look: 16777234/4021:1790843400000 at 2026-11-12T09:00:00.000Z; looks kept since CineHarbor started: 2',
    'What tells the library disk at /Volumes/Fast SSD/CineHarbor apart: nothing now (no library folder, or the disk is not there); the last good look: none; looks kept since CineHarbor started: 0',
  ]);
  // Never the volume id in the report (the look's id stays in the Mac's store).
  assert.ok(!lines.join('\n').includes('VOL-A'));
});

test("the engines' host section is collected before anything else and is never skipped for lack of time; the sections that were skipped are named at the top of the report", async () => {
  // Nov 16: the report "took too long" and skipped the one section that says what is busy inside the host.
  const { buildDiagnostics } = await import('../src/system/diagnostics.ts');
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const db = openDb(':memory:');
  const order: string[] = [];
  const dead: object = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : dead), apply: () => Promise.reject(new Error('no engines in this test')) });
  const text = await buildDiagnostics({
    settings: new SettingsStore(db),
    secrets: new SecretsStore(db),
    state: new StateStore(db),
    stack: { holds: () => [], status: async () => (order.push('status'), { phase: 'ready' }), engines: () => dead, bazarr: () => dead, vpnStatus: async () => { throw new Error('no VPN in this test'); } } as never,
    updater: { status: () => ({ state: 'idle', error: null, latest: null, available: false, channel: 'stable', rolledBack: null }) } as never,
    organizer: { status: () => ({ phase: 'idle' }), items: () => [] } as never,
    // The report's time is up before it begins.
    budgetMs: 0,
    host: async () => (order.push('host'), ['made-up host line']),
    appleTvs: async () => 'made-up Apple TV line',
    memoryPs: async () => '',
  });
  assert.equal(order[0], 'host', 'the host was asked first');
  const sections = text.split('====================');
  assert.match(sections[1], /State now/, 'State now is still the first section');
  assert.match(sections[3], /Engines' host \(OrbStack\)/, 'the host is the second');
  assert.match(sections[4], /^\nmade-up host line/);
  const top = sections[0];
  assert.match(top, /^\(the report took too long: \d+ sections were skipped, each says so in its place: State now[^\n]*; System; Settings; /m, top);
  assert.doesNotMatch(top, /Engines' host/, 'the host is not among the skipped');
  db.close();
});

test("the Apple TVs' section sits right after the TVs' section, and is left out like any other when the report's time is up", async () => {
  const { buildDiagnostics } = await import('../src/system/diagnostics.ts');
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const db = openDb(':memory:');
  const dead: object = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : dead), apply: () => Promise.reject(new Error('no engines in this test')) });
  let asked = 0;
  const build = (budgetMs: number) =>
    buildDiagnostics({
      settings: new SettingsStore(db),
      secrets: new SecretsStore(db),
      state: new StateStore(db),
      stack: { holds: () => [], status: async () => ({ phase: 'ready' }), engines: () => dead, bazarr: () => dead, vpnStatus: async () => { throw new Error('no VPN in this test'); } } as never,
      updater: { status: () => ({ state: 'idle', error: null, latest: null, available: false, channel: 'stable', rolledBack: null }) } as never,
      organizer: { status: () => ({ phase: 'idle' }), items: () => [] } as never,
      budgetMs,
      host: async () => ['made-up host line'],
      appleTvs: async () => (asked++, 'made-up Apple TV line'),
      memoryPs: async () => '',
    });
  const late = await build(0);
  assert.match(late.split('\n')[1], /; TVs; Apple TVs on the network; Devices at home; AirPlay video; Google Cast video; Remotes in Settings; Sound on the phone; Self-test of the ways to watch; The Mac's firewall; The path to the screen; AV1; /, 'named among the skipped, between its neighbours');
  assert.equal(asked, 0, 'a section that is skipped asks nothing');
  assert.match(late, /=+ Apple TVs on the network \(found without pairing; nothing was shown on their screens\) =+\n\(skipped: the report took too long\)/);
  db.close();
});

test("the Apple TVs' section has a limit of its own: a look that hangs costs the report five seconds, and the sections after it are still written", async () => {
  const { buildDiagnostics } = await import('../src/system/diagnostics.ts');
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const db = openDb(':memory:');
  const dead: object = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : dead), apply: () => Promise.reject(new Error('no engines in this test')) });
  const text = await buildDiagnostics({
    settings: new SettingsStore(db),
    secrets: new SecretsStore(db),
    state: new StateStore(db),
    stack: { holds: () => [], status: async () => ({ phase: 'ready' }), engines: () => dead, bazarr: () => dead, vpnStatus: async () => { throw new Error('no VPN in this test'); } } as never,
    updater: { status: () => ({ state: 'idle', error: null, latest: null, available: false, channel: 'stable', rolledBack: null }) } as never,
    organizer: { status: () => ({ phase: 'idle' }), items: () => [] } as never,
    host: async () => ['made-up host line'],
    appleTvs: () => new Promise(() => {}),
    memoryPs: async () => '',
  });
  const sections = text.split('==================== ');
  const mine = sections.findIndex((x) => x.startsWith('Apple TVs on the network'));
  assert.match(sections[mine], /\n\(failed: section_timeout_5s\)\n/);
  // Then the list of devices at home (devices-1), then AirPlay video (airplay-1), then Google Cast video (cast-1), then the path to the screen (screen-path-1), then AV1.
  assert.match(sections[mine + 1], /^Devices at home \(/);
  assert.match(sections[mine + 2], /^AirPlay video \(/);
  assert.match(sections[mine + 3], /^Google Cast video \(/);
  // The remotes of Settings (the Google TV Streamer's and the LG TVs'): not running in this report.
  assert.match(sections[mine + 4], /^Remotes in Settings \([^)]*\) =+\nGoogle TV Streamer:\n {2}\(not running\)\nLG TVs:\n {2}\(not running\)\n/);
  // Sound on the phone (the picture on the TV, the sound on the phone): not running in this report.
  assert.match(sections[mine + 5], /^Sound on the phone \(.*\) =+\n\(not running\)\n/);
  // The self-test of the ways to watch (its last runs, in fixed words): not running in this report.
  assert.match(sections[mine + 6], /^Self-test of the ways to watch \([^)]*\) =+\n\(not running\)\n/);
  // The Mac's firewall, read and never changed (airplay-reach): on Linux the tool is missing, so it is not known.
  assert.match(sections[mine + 7], /^The Mac's firewall \([^)]*\) =+\nthe Mac's firewall: not known\n/);
  assert.match(sections[mine + 8], /^The path to the screen \(/);
  assert.match(sections[mine + 9], /^AV1 \(what each TV plays/);
  db.close();
});

test('the Mac\'s ten biggest holders of memory are listed biggest first, in megabytes, each by its program\'s file name alone', async () => {
  const { memoryHolders } = await import('../src/system/diagnostics.ts');
  const home = ['', 'Users', 'someone', 'Applications', 'Made Up.app', 'Contents', 'MacOS', 'Made Up Helper'].join('/');
  const ps = [
    '%MEM    RSS COMM',
    ' 1.5 245760 /usr/sbin/small',
    `47.2 7733248 ${home}`,
    ' 0.0      0 (zombie)',
    ' 3.0 491520 /Applications/Plex Media Server.app/Contents/MacOS/Plex Media Server',
    // A program that wrote over its own title, one started with arguments in its name, one with a single folder, a very long one.
    ` 2.0 327680 postgres: someone library ${[10, 0, 0, 7].join('.')} idle`,
    ' 1.9 311296 /opt/tool/bin/worker --token made-up',
    ' 1.8 294912 someone/tool',
    ` 1.7 278528 /usr/bin/${'x'.repeat(200)}`,
    'a line that is no row',
    ...Array.from({ length: 12 }, (_, i) => ` 0.${i % 10} ${1024 * (i + 1)} /usr/libexec/helper${i}`),
  ].join('\n');
  const lines = memoryHolders(ps);
  assert.equal(lines.length, 10);
  assert.deepEqual(lines.slice(0, 8), ['47.2  7552 MB  Made Up Helper', ' 3.0   480 MB  Plex Media Server', ' 2.0   320 MB  postgres', ' 1.9   304 MB  worker', ' 1.8   288 MB  tool', ` 1.7   272 MB  ${'x'.repeat(60)}`, ' 1.5   240 MB  small', ' 0.1    12 MB  helper11']);
  assert.doesNotMatch(lines.join('\n'), /someone|library|idle|token|made-up|\d+\.\d+\.\d+\.\d+/, 'no folder of a user, nothing of a rewritten title, no argument');
  assert.deepEqual(memoryHolders(''), []);
  assert.deepEqual(memoryHolders('%MEM RSS COMM\n'), []);
});

test('the memory list says under its heading that it counts resident memory only, and "(not readable)" when ps gave nothing', async () => {
  const { memoryHoldersLines } = await import('../src/system/diagnostics.ts');
  assert.deepEqual(memoryHoldersLines('%MEM RSS COMM\n 1.5 245760 /usr/sbin/small\n'), [
    'Mac — the processes that hold the most memory (%mem, resident MB, command):',
    '(resident memory only: what was pushed to the swap or compressed is not counted here)',
    ' 1.5   240 MB  small',
  ]);
  for (const nothing of ['', '%MEM RSS COMM\n', 'ps: illegal option']) assert.deepEqual(memoryHoldersLines(nothing).slice(2), ['(not readable)'], JSON.stringify(nothing));
});

test("in a test the report's memory list is the one the test feeds: the test machine's own programs are never printed", async () => {
  const { buildDiagnostics } = await import('../src/system/diagnostics.ts');
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const db = openDb(':memory:');
  const dead: object = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : dead), apply: () => Promise.reject(new Error('no engines in this test')) });
  const text = await buildDiagnostics({
    settings: new SettingsStore(db),
    secrets: new SecretsStore(db),
    state: new StateStore(db),
    stack: { holds: () => [], status: async () => ({ phase: 'ready' }), engines: () => dead, bazarr: () => dead, vpnStatus: async () => { throw new Error('no VPN in this test'); } } as never,
    updater: { status: () => ({ state: 'idle', error: null, latest: null, available: false, channel: 'stable', rolledBack: null }) } as never,
    organizer: { status: () => ({ phase: 'idle' }), items: () => [] } as never,
    host: async () => ['made-up host line'],
    appleTvs: async () => 'made-up Apple TV line',
    memoryPs: async () => '%MEM RSS COMM\n 9.9 1048576 /made/up/Made Up Program\n',
  });
  const cpu = text.split('==================== CPU ====================')[1].split('====================')[0];
  const at = cpu.split('\n').indexOf('Mac — the processes that hold the most memory (%mem, resident MB, command):');
  assert.ok(at > 0, cpu);
  assert.deepEqual(cpu.split('\n').slice(at + 1, at + 4), ['(resident memory only: what was pushed to the swap or compressed is not counted here)', ' 9.9  1024 MB  Made Up Program', '']);
  db.close();
});

test('the report says of the subtitle trial only counts: for each way, the Hebrew lines changed and left alone; no path and no title', async () => {
  const { trialSection } = await import('../src/system/diagnostics.ts');
  const at = Date.parse('2026-11-12T08:00:00Z');
  const stored: Record<string, unknown> = {
    'subtitles.rtlTrial': {
      kind: 'movie',
      id: 7,
      at,
      state: 'written',
      files: ['/data/Movies/Lumen Fall (2026)/Lumen Fall (2026).trial-A-wrap.he.srt', '/data/Movies/Lumen Fall (2026)/Lumen Fall (2026).trial-C-moved.he.srt'],
      counts: { A: { changed: 900, left: 0 }, B: { changed: 900, left: 0 }, C: { changed: 610, left: 290, mixed: 41 }, D: { changed: 12, left: 888 } },
    },
  };
  const text = trialSection({ get: <T>(k: string) => (stored[k] as T) ?? null });
  assert.equal(
    text,
    [
      'written 2026-11-12T08:00:00.000Z, 2 files',
      'A (wrap): 900 Hebrew lines changed, 0 left alone',
      'B (isolate): 900 Hebrew lines changed, 0 left alone',
      'C (moved): 610 Hebrew lines changed, 290 left alone (41 of them because the line begins or ends in another script or a number)',
      'D (plain): 12 Hebrew lines changed, 888 left alone',
    ].join('\n'),
  );
  assert.doesNotMatch(text, /Lumen|\/data|movie|7 /);
  assert.equal(trialSection({ get: () => null }), 'none');
});

test('the report says of the Hebrew punctuation marks only counts: the mode, the pass, the last whole pass, and for the last five files a pass touched how many Hebrew lines each has, how many carry exactly one pair of marks and how many an older mark; no path and no title', async () => {
  const { marksSection } = await import('../src/system/diagnostics.ts');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-marks-report-'));
  const [RLE, PDF, RLM] = [0x202b, 0x202c, 0x200f].map((c) => String.fromCharCode(c));
  const T = '00:00:12,000 --> 00:00:14,500';
  const he = 'שלום לכולם.';
  // One file as the rule wants it; one the engine put back since (a line with the mark of before, a line with none).
  fs.writeFileSync(path.join(dir, 'a.he.srt'), `1\n${T}\n${RLE}${he}${PDF}\n${RLE}${he}${PDF}\nHello.\n`);
  fs.writeFileSync(path.join(dir, 'b.he.srt'), `1\n${T}\n${RLM}${he}${RLM}\n${he}\n${RLE}${he}${PDF}\n`);
  const at = Date.parse('2026-11-16T08:00:00Z');
  const counts = { changed: 465, alreadyRight: 3, noHebrew: 5, skippedOdd: 2, skippedNotUtf8: 4, diskAway: 1, failed: 0, later: 0, outside: 0, gone: 0, missing: 0 };
  const stored: Record<string, unknown> = {
    'subtitles.marks.first': { at: at - 3_600_000, mode: 'wrap', total: 480 },
    'subtitles.marks.scans': [{ kind: 'movie', folder: '/Volumes/Library Disk/CineHarbor/Movies/Lumen Fall (2026)', at: at - 60_000 }],
    'subtitles.marks': {
      mode: 'wrap',
      phase: 'idle',
      why: 'first',
      cursor: null,
      started: at - 3_600_000,
      movedAt: at,
      total: 480,
      done: 480,
      counts,
      lastWhole: { at, mode: 'wrap', total: 480, films: 250, shows: 50, counts },
      scansDropped: { n: 12, at },
      owed: [],
      // The same file touched by two passes is one line.
      touched: ['/data/Movies/Lumen Fall (2026)/a.he.srt', '/data/Movies/Lumen Fall (2026)/b.he.srt', '/data/Movies/Lumen Fall (2026)/a.he.srt', '/data/Movies/Lumen Fall (2026)/gone.he.srt', '/data/TV/Made Up Harbour/c.he.srt'],
    },
  };
  const text = marksSection(
    { get: <T>(k: string) => (stored[k] as T) ?? null },
    { hostPath: (p) => path.join(dir, path.basename(p)), there: (folder) => !folder.startsWith('/data/TV') },
  );
  assert.equal(
    text,
    [
      'mode: wrap; no pass running',
      'the first whole pass began 2026-11-16T07:00:00.000Z (wrap, 480 files listed)',
      'the last whole pass ended 2026-11-16T08:00:00.000Z (wrap, 480 files listed in 250 films and 50 shows): 465 written, 3 already right, 5 with no Hebrew line, 2 unusual, 4 in an encoding that could not be told, 1 on a disk that was away, 0 failed, 0 left for later, 0 gone meanwhile, 0 not on the disk, 0 outside the library',
      '1 folder(s) still to be told to Plex, the oldest since 2026-11-16T07:59:00.000Z',
      '12 folder(s) told to nobody (no Plex connected, or no Plex library covers them), last 2026-11-16T08:00:00.000Z',
      'the last files a pass wrote or found right, as they are now:',
      '  1: 2 Hebrew lines, 2 with exactly one pair of marks, 0 with an older mark',
      '  2: 3 Hebrew lines, 1 with exactly one pair of marks, 1 with an older mark',
      '  3: cannot be read now',
      '  4: its disk is not there now (or its place is not in the library)',
    ].join('\n'),
  );
  assert.doesNotMatch(text, /Lumen|Harbour|\/data|Volumes|he\.srt/);
  assert.equal(marksSection({ get: () => null }, { hostPath: () => null, there: () => null }), 'mode: wrap; no pass yet');
});

test('the report says, for a title played last, each subtitle file beside the video by the part of its name after the video’s name, and what Plex lists as its subtitle streams (language code, how Plex calls it, codec, a file or inside the video); no title and no path', async () => {
  const { sidecarLines } = await import('../src/system/diagnostics.ts');
  const video = '/Volumes/Library Disk/CineHarbor/TV/Made Up Harbour/Season 01/Made Up Harbour - S01E05 - Low Tide [WEBDL-1080p].mkv';
  const names = [
    'Made Up Harbour - S01E05 - Low Tide [WEBDL-1080p].mkv',
    'Made Up Harbour - S01E05 - Low Tide [WEBDL-1080p].und.srt',
    'Made Up Harbour - S01E05 - Low Tide [WEBDL-1080p].he.srt',
    'Made Up Harbour - S01E05 - Low Tide [WEBDL-1080p].1794880000000.he.srt',
    'Made Up Harbour - S01E05 - Low Tide [WEBDL-1080p].en.hi.srt',
    'Made Up Harbour - S01E06 - High Tide [WEBDL-1080p].he.srt',
    'Made.Up.Harbour.S01E05.1080p.WEB.x264-GRP.srt',
    'cover.jpg',
  ];
  const streams = [
    { streamType: 2, languageCode: 'eng', codec: 'eac3', displayTitle: 'English (EAC3 5.1)' },
    { streamType: 3, languageCode: 'eng', codec: 'srt', displayTitle: 'English (SRT)', title: 'Low Tide release notes' },
    { streamType: 3, codec: 'srt', displayTitle: 'Unknown (SRT External)', key: '/library/streams/88' },
    { streamType: 3, languageCode: 'heb', languageTag: 'he', codec: 'srt', displayTitle: 'Hebrew (SRT External)', key: '/library/streams/89', selected: true },
  ];
  const text = sidecarLines(video, names, streams).join('\n');
  assert.equal(
    text,
    [
      'subtitle files beside the video, by what follows the video’s name: ".<n>.he.srt" · ".en.hi.srt" · ".he.srt" · ".und.srt"',
      'other subtitle files in the folder: 2 (another video’s, or a name that does not begin with this video’s)',
      'subtitle streams as Plex lists them:',
      '  language eng · srt · inside the video · has a title of its own',
      '  language (none) · srt · a file',
      '  language heb · srt · a file · chosen',
    ].join('\n'),
  );
  assert.doesNotMatch(text, /Harbour|Tide|Volumes|release notes/);
});

test('the report’s subtitle-files section prints no name: of a file only the parts Core knows (a language, sdh, forced, a number, the ending) and "<other>" for a person’s name, a site or a release group; of a Plex stream a language only when it is a code and a format only when it is short, never its title or the name Plex shows', async () => {
  const { sidecarLines } = await import('../src/system/diagnostics.ts');
  const video = '/Volumes/Library Disk/CineHarbor/Movies/Tarn (2026)/Tarn (2026).mkv';
  const names = [
    'Tarn (2026).mkv',
    'Tarn (2026).Dana Levi fansub.he.srt',
    'Tarn (2026).RLSGRP.heb.srt',
    'Tarn (2026).www.some-site.co.il.he.srt',
    'Tarn (2026).Directors Commentary.en.srt',
    'Tarn (2026).2.he.forced.srt',
    'Tarn (2026).en.sdh.SRT',
  ];
  const streams = [
    { streamType: 3, languageCode: 'Dana Levi', codec: 'Zebra Crossing Fansubs', displayTitle: 'Dana Levi (2021)', title: 'Dana Levi fansub', key: '/library/streams/1' },
    { streamType: 3, languageCode: 'heb', languageTag: 'he', codec: 'srt', displayTitle: 'RLSGRP (SRT External)', key: '/library/streams/2' },
    { streamType: 3, languageTag: 'pt-BR', codec: 'ass', displayTitle: 'www.some-site.co.il' },
  ];
  const text = sidecarLines(video, names, streams).join('\n');
  assert.equal(
    text,
    [
      'subtitle files beside the video, by what follows the video’s name: ".<n>.he.forced.srt" · ".<other>.<other>.<other>.<other>.he.srt" · ".<other>.en.srt" · ".<other>.he.srt" · ".<other>.heb.srt" · ".en.sdh.srt"',
      'subtitle streams as Plex lists them:',
      '  language (not a code, not shown) · (a format not shown) · a file · has a title of its own',
      '  language heb · srt · a file',
      '  language pt-BR · ass · inside the video',
    ].join('\n'),
  );
  assert.doesNotMatch(text, /Dana|Levi|fansub|RLSGRP|some-site|co\.il|Commentary|Zebra|Tarn|2021/i);
});

test('the report’s subtitle-files section lists only a folder inside the library, on a disk that is there: a file Plex has outside it, or on a disk that is away, gets no listing of its folder, and nothing of its path is printed', async () => {
  const { sidecarSection } = await import('../src/system/diagnostics.ts');
  const root = ['', 'Volumes', 'Library Disk', 'CineHarbor'].join('/');
  const files: Record<string, string> = { '11': `${root}/Movies/Tarn (2026)/Tarn (2026).mkv`, '12': ['', 'Users', 'somebody', 'Private Films', 'Home Video.mkv'].join('/'), '13': `${root}/TV/Away Show/Season 01/Away Show - S01E01.mkv` };
  const raw = async <T>(p: string): Promise<T> => {
    if (p === '/status/sessions') return { MediaContainer: { Metadata: [{ ratingKey: '11' }] } } as T;
    if (p.startsWith('/status/sessions/history/all')) return { MediaContainer: { Metadata: [{ ratingKey: 12 }, { ratingKey: '13' }, { ratingKey: '../../identity' }] } } as T;
    const key = p.replace('/library/metadata/', '');
    assert.ok(files[key], `asked ${p}`);
    return { MediaContainer: { Metadata: [{ type: 'movie', Media: [{ Part: [{ file: files[key], Stream: [{ streamType: 3, languageCode: 'heb', codec: 'srt', key: '/x' }] }] }] }] } } as T;
  };
  const listed: string[] = [];
  const text = await sidecarSection(
    raw,
    [root],
    (dir) => !dir.includes('Away Show'),
    (dir) => {
      listed.push(dir);
      return ['Tarn (2026).mkv', 'Tarn (2026).he.srt', 'Private Notes.he.srt'];
    },
  );
  assert.deepEqual(listed, [`${root}/Movies/Tarn (2026)`]);
  assert.equal(text.split('\n').filter((l) => l.includes('its folder was not listed')).length, 2);
  assert.match(text, /1\. a film \(playing now\)\n   subtitle files beside the video, by what follows the video’s name: "\.he\.srt"/);
  assert.doesNotMatch(text, /Tarn|Private|somebody|Users|Volumes|Away|Home Video|identity/);
});

test('for the title that plays now, the report says of each Hebrew subtitle file beside it whether its lines carry the marks — counts only, no name; for titles watched before, nothing is read', async () => {
  const { sidecarSection } = await import('../src/system/diagnostics.ts');
  const root = ['', 'Volumes', 'Library Disk', 'CineHarbor'].join('/');
  const T = '00:00:01,000 --> 00:00:02,000';
  const R = String.fromCharCode(0x202b);
  const P = String.fromCharCode(0x202c);
  const files: Record<string, string> = { '21': `${root}/Movies/Tarn (2012)/Tarn (2012).mkv`, '22': `${root}/Movies/Lumen (2020)/Lumen (2020).mkv` };
  const texts: Record<string, string> = {
    [`${root}/Movies/Tarn (2012)/Tarn (2012).he.hi.srt`]: `1\n${T}\n${R}שלום.${P}\n\n2\n${T}\n<i>${R}מה?${P}</i>\n`,
    [`${root}/Movies/Tarn (2012)/Tarn (2012).heb.srt`]: `1\n${T}\nשלום.\n\n2\n${T}\n${R}מה?${P}\n`,
    [`${root}/Movies/Tarn (2012)/Tarn (2012).en.srt`]: `1\n${T}\nHello.\n`,
  };
  const raw = async <T>(p: string): Promise<T> => {
    if (p === '/status/sessions') return { MediaContainer: { Metadata: [{ ratingKey: '21' }] } } as T;
    if (p.startsWith('/status/sessions/history/all')) return { MediaContainer: { Metadata: [{ ratingKey: '22' }] } } as T;
    const key = p.replace('/library/metadata/', '');
    return { MediaContainer: { Metadata: [{ type: 'movie', Media: [{ Part: [{ file: files[key], Stream: [] }] }] }] } } as T;
  };
  const read: string[] = [];
  const text = await sidecarSection(
    raw,
    [root],
    () => true,
    (dir) => (dir.includes('Tarn') ? ['Tarn (2012).mkv', 'Tarn (2012).he.hi.srt', 'Tarn (2012).heb.srt', 'Tarn (2012).en.srt'] : ['Lumen (2020).mkv', 'Lumen (2020).he.srt']),
    (file) => {
      read.push(file);
      return texts[file];
    },
  );
  assert.match(text, /its Hebrew subtitle "\.he\.hi\.srt": marked yes \(2 of 2 Hebrew lines\)/);
  assert.match(text, /its Hebrew subtitle "\.heb\.srt": marked in part \(1 of 2 Hebrew lines\)/);
  assert.deepEqual(read.sort(), Object.keys(texts).filter((f) => /\.he(b|\.hi)?\.srt$/.test(f)).sort());
  assert.doesNotMatch(text, /Tarn|Lumen|שלום/);
});

test('the report counts the files marked by the hour and the trigger, newest first', async () => {
  const { marksSection } = await import('../src/system/diagnostics.ts');
  const { MARKS_KEY } = await import('../src/engines/submarks.ts');
  const counts = { changed: 9, alreadyRight: 0, noHebrew: 0, skippedOdd: 0, skippedNotUtf8: 0, diskAway: 0, failed: 0, later: 0, outside: 0, gone: 0, missing: 0 };
  const rec = { mode: 'wrap', phase: 'idle', why: 'first', cursor: null, started: 1, movedAt: 1, done: 9, total: 9, counts, owed: [], touched: [], marked: { sweep: 3, pass: 9 }, markedHours: [['2026-11-17T17', 'sweep', 1], ['2026-11-17T16', 'sweep', 2], ['2026-11-17T16', 'pass', 9]] };
  const text = marksSection({ get: <T>(k: string) => (k === MARKS_KEY ? (rec as T) : null) }, { hostPath: () => null, there: () => null });
  assert.match(text, /files marked by the hour \(UTC\) and trigger, newest first: 17:00 on 2026-11-17 sweep 1 · 16:00 on 2026-11-17 sweep 2, pass 9/);
});

test('for the title that plays now, the report counts the marks in the chosen Hebrew subtitle as Plex serves it for burning — counts only; a late, refused, empty or too big answer is said as such', async () => {
  const { sidecarSection } = await import('../src/system/diagnostics.ts');
  const T = '00:00:01,000 --> 00:00:02,000';
  const R = String.fromCharCode(0x202b);
  const P = String.fromCharCode(0x202c);
  const M = String.fromCharCode(0x200f);
  const served = `1\n${T}\n${R}שלום.${P}\n\n2\n${T}\n${M}מה?${M}\n\n3\n${T}\nכן!\n\n4\n${T}\nHello\n`;
  const raw = async <T>(p: string): Promise<T> => {
    if (p === '/status/sessions') return { MediaContainer: { Metadata: [{ ratingKey: '31' }] } } as T;
    if (p.startsWith('/status/sessions/history/all')) return { MediaContainer: { Metadata: [{ ratingKey: '32' }] } } as T;
    const key = p.replace('/library/metadata/', '');
    const Stream = [
      { streamType: 3, languageCode: 'eng', codec: 'srt', key: '/library/streams/900' },
      { streamType: 3, languageCode: 'heb', codec: 'srt', key: `/library/streams/${key === '31' ? 901 : 902}`, selected: true },
    ];
    return { MediaContainer: { Metadata: [{ type: 'movie', Media: [{ Part: [{ file: `/Somewhere/Den Film (2020)/Den Film (2020).mkv`, Stream }] }] }] } } as T;
  };
  const asked: string[] = [];
  const probes = (got: unknown) => ({ served: async (key: string) => (asked.push(key), got as never), sidecar: async () => ({ late: true }) as never });
  const text = await sidecarSection(raw, [], () => true, () => [], () => null, probes({ text: served }));
  // Only the chosen Hebrew stream of the title that plays now, never one watched before or another language.
  assert.deepEqual(asked, ['/library/streams/901']);
  assert.match(text, /the chosen Hebrew subtitle as Plex serves it \(for burning\): 3 Hebrew lines · 1 with U\+202B … U\+202C · 1 with U\+200F · 1 with no mark/);
  assert.doesNotMatch(text, /Den Film|Somewhere|שלום|streams\/9/);
  const line = async (got: unknown) => (await sidecarSection(raw, [], () => true, () => [], () => null, probes(got))).split('\n').find((l) => l.includes('(for burning)'));
  assert.match((await line({ late: true }))!, /\(for burning\): not known \(Plex did not answer in time\)/);
  assert.match((await line({ refused: true }))!, /\(for burning\): not known \(Plex refused or did not answer\)/);
  assert.match((await line({ tooBig: true }))!, /\(for burning\): not read \(over 5 MB\)/);
  assert.match((await line({ text: 'nothing like a subtitle' }))!, /\(for burning\): not known \(Plex’s answer holds no subtitle lines\)/);
});

test('for the title that plays now, the report also counts the marks in the chosen Hebrew subtitle as Plex answers a client like the TV app that draws it itself (sidecar), with its format, and says it is no proof of what the TV got', async () => {
  const { sidecarSection } = await import('../src/system/diagnostics.ts');
  const T = '00:00:01.000 --> 00:00:02.000';
  const R = String.fromCharCode(0x202b);
  const P = String.fromCharCode(0x202c);
  const raw = async <T>(p: string): Promise<T> => {
    if (p === '/status/sessions') return { MediaContainer: { Metadata: [{ ratingKey: '41' }] } } as T;
    if (p.startsWith('/status/sessions/history/all')) return { MediaContainer: { Metadata: [{ ratingKey: '42' }] } } as T;
    const Stream = [{ streamType: 3, languageCode: 'heb', codec: 'srt', key: '/library/streams/77', selected: true }];
    return { MediaContainer: { Metadata: [{ type: 'movie', Media: [{ Part: [{ file: '/Somewhere/Den Film.mkv', Stream }] }] }] } } as T;
  };
  const asked: string[] = [];
  const sidecar = async (ratingKey: string) => {
    asked.push(ratingKey);
    // Plex may answer in WebVTT, and several lines of one cue may come joined.
    return { text: `WEBVTT\n\n${T}\nשלום.\n${R}מה?${P}<br/>כן!\n`, type: 'text/vtt' };
  };
  const text = await sidecarSection(raw, [], () => true, () => [], () => null, { served: async () => ({ late: true }), sidecar });
  assert.deepEqual(asked, ['41']);
  assert.match(text, /the chosen Hebrew subtitle as Plex answers a client like the TV’s Plex app \(sidecar; not proof of what the TV got\): format vtt · 3 Hebrew lines · 1 with U\+202B … U\+202C · 0 with U\+200F · 2 with no mark/);
  assert.doesNotMatch(text, /Den Film|Somewhere|שלום/);
  const silent = await sidecarSection(raw, [], () => true, () => [], () => null, { served: async () => ({ late: true }), sidecar: async () => ({ late: true }) });
  assert.match(silent, /\(sidecar; not proof of what the TV got\): not known \(Plex did not answer in time\)/);
});

test('the sidecar the report asks Plex for is the very question a TV app asks when it draws the subtitles itself: the item, sidecar, as is, from the start', async () => {
  const { sidecarQuestion } = await import('../src/plex/plex.ts');
  const q = new URLSearchParams(sidecarQuestion('123', 'cineharbor-subcheck-x').split('?')[1]);
  assert.ok(sidecarQuestion('123', 's').startsWith('/subtitles/:/transcode/universal/start?'));
  assert.equal(q.get('path'), '/library/metadata/123');
  assert.equal(q.get('subtitles'), 'sidecar');
  assert.equal(q.get('protocol'), 'http');
  assert.equal(q.get('directPlay'), '1');
  assert.equal(q.get('directStream'), '1');
  assert.equal(q.get('autoAdjustSubtitle'), '1');
  assert.equal(q.get('copyts'), '1');
  assert.equal(q.get('offset'), '0');
  assert.equal(q.get('session'), 'cineharbor-subcheck-x');
});

test('a title watched before is never taken for the one playing now, also when Plex lists the playing title twice (Core’s own entry and the TV’s): only the playing one is probed', async () => {
  const { sidecarSection } = await import('../src/system/diagnostics.ts');
  const raw = async <T>(p: string): Promise<T> => {
    if (p === '/status/sessions') return { MediaContainer: { Metadata: [{ ratingKey: '51' }, { ratingKey: '51' }] } } as T;
    if (p.startsWith('/status/sessions/history/all')) return { MediaContainer: { Metadata: [{ ratingKey: '52' }] } } as T;
    const key = p.replace('/library/metadata/', '');
    const Stream = [{ streamType: 3, languageCode: 'heb', codec: 'srt', key: `/library/streams/${key}0`, selected: true }];
    return { MediaContainer: { Metadata: [{ type: 'movie', Media: [{ Part: [{ file: '/Somewhere/Den Film.mkv', Stream }] }] }] } } as T;
  };
  const asked: string[] = [];
  const text = await sidecarSection(raw, [], () => true, () => [], () => null, { served: async (k) => (asked.push(k), { late: true }), sidecar: async (k) => (asked.push(k), { late: true }) });
  assert.deepEqual(asked, ['/library/streams/510', '51']);
  assert.match(text, /1\. a film \(playing now\)/);
  assert.match(text, /2\. a film\n/);
  assert.doesNotMatch(text, /2\. a film \(playing now\)/);
});

test('a Hebrew track inside the video is never probed (Plex would read through the very file that plays), and a report nobody asked for, or one while another report probes, asks Plex nothing', async () => {
  const { sidecarSection } = await import('../src/system/diagnostics.ts');
  const embedded = [{ streamType: 3, languageCode: 'heb', codec: 'srt', selected: true }];
  const sidecarFile = [{ streamType: 3, languageCode: 'heb', codec: 'srt', key: '/library/streams/61', selected: true }];
  const rawWith = (Stream: unknown[]) => async <T>(p: string): Promise<T> => {
    if (p === '/status/sessions') return { MediaContainer: { Metadata: [{ ratingKey: '60' }] } } as T;
    if (p.startsWith('/status/sessions/history/all')) return { MediaContainer: {} } as T;
    return { MediaContainer: { Metadata: [{ type: 'movie', Media: [{ Part: [{ file: '/Somewhere/Den Film.mkv', Stream }] }] }] } } as T;
  };
  let calls = 0;
  const count = { served: async () => (calls++, { late: true as const }), sidecar: async () => (calls++, { late: true as const }) };
  const inside = await sidecarSection(rawWith(embedded), [], () => true, () => [], () => null, count);
  assert.equal(calls, 0);
  assert.doesNotMatch(inside, /as Plex serves it|as Plex answers/);
  // Not asked for (an automatic report): said so, nothing asked.
  const auto = await sidecarSection(rawWith(sidecarFile), [], () => true, () => [], () => null, null);
  assert.equal(calls, 0);
  assert.match(auto, /the chosen Hebrew subtitle as Plex hands it on: not asked \(only in a report the owner asks for\)/);
  // Two reports at once: the second does not probe while the first does.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const slow = { served: async () => (calls++, await gate, { late: true as const }), sidecar: async () => (calls++, { late: true as const }) };
  const first = sidecarSection(rawWith(sidecarFile), [], () => true, () => [], () => null, slow);
  await new Promise((r) => setTimeout(r, 20));
  const second = await sidecarSection(rawWith(sidecarFile), [], () => true, () => [], () => null, slow);
  assert.match(second, /not asked \(another report is asking Plex right now\)/);
  release();
  await first;
  assert.equal(calls, 2);
});

test('the report keeps one probe client id per install: made once, stored, and the same at every report', async () => {
  const { probeClientId } = await import('../src/system/diagnostics.ts');
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const a = probeClientId(state);
  assert.match(a, /^cineharbor-subcheck-[0-9a-f-]{36}$/);
  assert.equal(probeClientId(state), a);
  // A stored value that is not one of ours is replaced, never used.
  mem.set('plex.subcheckClient', 'den-tv');
  assert.match(probeClientId(state), /^cineharbor-subcheck-/);
});

test('the report says of the Hebrew punctuation marks how many files had their end punctuation moved and how many lines, and for a file a pass touched how many lines still open with their end punctuation; counts only', async () => {
  const { marksSection } = await import('../src/system/diagnostics.ts');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-marks-flip-'));
  const T = '00:00:12,000 --> 00:00:14,500';
  fs.writeFileSync(path.join(dir, 'a.he.srt'), `1\n${T}\n.שלום לכולם\n?מה קרה\nאין סימן\n`);
  const at = Date.parse('2026-11-18T08:00:00Z');
  const counts = { changed: 2, alreadyRight: 0, noHebrew: 0, skippedOdd: 0, skippedNotUtf8: 0, diskAway: 0, failed: 0, later: 0, outside: 0, gone: 0, missing: 0, flipped: 1, moved: 7 };
  const stored: Record<string, unknown> = {
    'subtitles.marks': { mode: 'wrap', phase: 'idle', why: 'daily', cursor: null, started: at - 60_000, movedAt: at, total: 2, done: 2, counts, lastWhole: { at, mode: 'wrap', total: 2, counts }, moves: { files: 3, lines: 20, backFiles: 1, backLines: 5 }, owed: [], touched: ['/data/Movies/Lumen Fall (2026)/a.he.srt'] },
  };
  const text = marksSection({ get: <T>(k: string) => (stored[k] as T) ?? null }, { hostPath: (p) => path.join(dir, path.basename(p)), there: () => true });
  assert.match(text, /\nthe last whole pass: 1 file\(s\) found with the end punctuation at the start of the lines, moved to the end in 7 line\(s\)\n/);
  assert.match(text, /\nend punctuation moved since the record began: to the end in 3 file\(s\) \(20 lines\), put back in 1 file\(s\) \(5 lines\)\n/);
  assert.match(text, /\n {2}1: 3 Hebrew lines, 0 with exactly one pair of marks, 0 with an older mark, 2 with the end punctuation at the start$/);
  assert.doesNotMatch(text, /Lumen|\/data|he\.srt/);
});

test('the report says what each library disk is by its role only, and a Mac tool that is missing is one plain line', async () => {
  const { buildDiagnostics } = await import('../src/system/diagnostics.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const { openDb } = await import('../src/db.ts');
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  settings.update({ libraryRoot: '/Volumes/Alder/CineHarbor', libraryDisks: [{ slug: 'birch', name: 'Birch', root: '/srv/birch/CineHarbor' }] } as never);
  const dead: object = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : dead), apply: () => Promise.reject(new Error('no engines in this test')) });
  const text = await buildDiagnostics({
    settings,
    secrets: new SecretsStore(db),
    state: new StateStore(db),
    stack: { holds: () => [], rememberedDisks: () => [{ root: '/Volumes/Alder/CineHarbor', uuid: '1111-AAAA', extra: false }], status: async () => ({ phase: 'ready' }), engines: () => dead, bazarr: () => dead, vpnStatus: async () => { throw new Error('no VPN in this test'); } } as never,
    updater: { status: () => ({ state: 'idle', error: null, latest: null, available: false, channel: 'stable', rolledBack: null }) } as never,
    organizer: { status: () => ({ phase: 'idle' }), items: () => [] } as never,
    appleTvs: async () => 'made-up Apple TV line',
    memoryPs: async () => '',
  });
  const mine = text.split('==================== ').find((x) => x.startsWith('Library disks — what they are'));
  assert.ok(mine, 'the section is in the report');
  const body = mine.split('\n').slice(1).join('\n').trim();
  if (process.platform !== 'darwin') {
    // On Linux diskutil and pmset are missing. Main is asked by its volume id (never by its path); disk 2 has no id on
    // file and is not asked about at all.
    assert.equal(body, ["the Mac's disk tool (diskutil) is not on this machine: nothing to say about the disks", 'disk 2: no volume id on file: not asked', "disk sleep (the Mac's setting): not known (pmset is not on this machine)"].join('\n'));
  }
  assert.ok(!/Alder|Birch|\/srv\//.test(body), 'never a disk name or a path');
  db.close();
});

// ---- 0.9.405: the report said the tracker user name in clear, dumped the site's page from an engine's log, and
// printed the disk names in "Stack" that "Engines' start" masks ----

test('the site figures in the report carry no user name', async () => {
  const { statsForReport } = await import('../src/system/diagnostics.ts');
  const out = statsForReport({ uploaded: 5, downloaded: 4, ratio: 1.25, required: 0.6, username: 'MapleOtter', at: 'x' });
  assert.deepEqual(out, { uploaded: 5, downloaded: 4, ratio: 1.25, required: 0.6, at: 'x' });
  assert.equal(statsForReport(null), null);
});

test("the tracker user's name and id are masked wherever a section prints them", async () => {
  const { maskSiteUser } = await import('../src/system/diagnostics.ts');
  const text = 'welcome MapleOtter! <a href="user.php?id=424242">mapleotter</a> userid=424242 port 4242421 otterMapleOtterx';
  const r = maskSiteUser(text, { name: 'MapleOtter', id: '424242' });
  assert.ok(!/mapleotter/i.test(r.replace('otter[user]x', '')), r);
  assert.ok(!/(?<!\d)424242(?!\d)/.test(r), r);
  assert.ok(r.includes('4242421'), 'a longer number that only holds the id is not it');
  // Nothing known, or too short to tell from a word: the text is left as it is.
  assert.equal(maskSiteUser(text, null), text);
  assert.equal(maskSiteUser('an id 7 here', { name: 'ab', id: '7' }), 'an id 7 here');
});

test("a web page an engine dumped into its log is left out of the report, the engine's own lines around it stay", async () => {
  const { withoutPages } = await import('../src/system/diagnostics.ts');
  const log = [
    '2026-12-09T08:00:01.000000000Z [Info] IndexerSearch: Searching 1 indexers',
    '2026-12-09T08:00:02.000000000Z [Warn] Cardigann: Request failed, the response was:',
    '2026-12-09T08:00:02.000000001Z <!DOCTYPE html>',
    '2026-12-09T08:00:02.000000002Z <html><head><title>site</title></head><body>',
    '2026-12-09T08:00:02.000000003Z <div id="userinfo"><a href="user.php?id=424242">MapleOtter</a>',
    '2026-12-09T08:00:02.000000004Z Uploaded: 1.20 TiB Downloaded: 900 GiB IP: 203.0.113.30',
    '2026-12-09T08:00:02.000000005Z </div></body></html>',
    '2026-12-09T08:00:03.000000000Z [Info] IndexerSearch: done',
    '2026-12-09T08:00:04.000000000Z [Error] Something: <span class="x">a one-line piece of a page</span> after',
    // A dump with no closing tag ends at the engine's next own line.
    '2026-12-09T08:00:05.000000000Z <html><body>never closed',
    '2026-12-09T08:00:05.000000001Z Ratio: 1.36',
    '2026-12-09T08:00:06.000000000Z [Info] Next line',
  ];
  const out = withoutPages(log);
  const text = out.join('\n');
  for (const bad of ['MapleOtter', '424242', 'TiB', '203.0.113.30', 'Ratio: 1.36', 'a one-line piece']) assert.ok(!text.includes(bad), `${bad} in\n${text}`);
  assert.match(text, /\[Info\] IndexerSearch: Searching 1 indexers/);
  assert.match(text, /\[Warn\] Cardigann: Request failed, the response was:/);
  assert.match(text, /\(a web page of 5 lines, left out\)/);
  assert.match(text, /\[Info\] IndexerSearch: done/);
  assert.match(text, /\[Error\] Something: … \(a piece of a web page, left out\)/);
  assert.match(text, /\(a web page of 2 lines, left out\)/);
  assert.match(text, /\[Info\] Next line/);
  // A log with no page in it comes out as it went in.
  assert.deepEqual(withoutPages(log.slice(0, 2)), log.slice(0, 2));
});

test('the "Stack" section masks the manager\'s lines the same way "Engines\' start" does: no disk name', async () => {
  const { stackForReport, startLinesSection } = await import('../src/system/diagnostics.ts');
  const lines = ['10:00:01 Library disk disconnected (Harbor Disk 7)', '10:00:02 Error: library_disk_missing: Harbor Disk 7', '10:00:03 Ready'];
  const st = stackForReport({ phase: 'error', error: 'library_disk_missing: Harbor Disk 7', log: lines, services: [] });
  const text = JSON.stringify(st);
  assert.ok(!text.includes('Harbor Disk 7'), text);
  assert.deepEqual(st.log, startLinesSection(lines).split('\n'));
  assert.equal(st.error, 'library_disk_missing: …');
  assert.equal(st.phase, 'error');
  // The wiring: the report's sections go through these.
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/system/diagnostics.ts', import.meta.url), 'utf8');
  assert.match(src, /step\('Stack', async \(\) => stackForReport\(/);
  assert.match(src, /withoutPages\(lines\)/);
  // Each installed site's account, after the secrets are redacted (its stats go through `statsForReport` in its own step).
  assert.match(src, /let text = redact\(/);
  assert.match(src, /maskSiteUser\(text, site\.accountUser/);
});
