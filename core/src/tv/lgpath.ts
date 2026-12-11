/**
 * The LG TV's part of the path to the screen (screen-path-1, tv/screenpath.ts): its inputs, the input chosen, and the
 * TV turned on, as Watch on TV reaches it (`LgTv`: a paired TV, its kept key). Each within its limit; a failure is an
 * answer (false, null, a word), never a throw.
 */
import type { TvRecord } from './records.ts';
import { type LgTv, wakeOnLan } from './lg.ts';
import { LG_SEARCH_MS, lgFindAgain, openLg } from './lgaddress.ts';
import type { TvEnd } from './screenpath.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * A connection to the paired TV, registered with its key, and the record it reached; else null: not reached at its
 * address nor at a new one a search found within the limit (`search` not false: tv/lgaddress.ts), or the key refused.
 */
async function open(tv: TvRecord, limitMs: number, search = true): Promise<{ c: LgTv; tv: TvRecord } | null> {
  try {
    return await openLg(tv, limitMs, { search });
  } catch {
    return null;
  }
}

/**
 * Why the TV's inputs could not be read, in fixed words: `not_paired` (no kept key, or the TV refused it or no longer
 * knows it), `unreachable` (no connection at its address within the limit: off, asleep, or another address),
 * `refused` (connected, and the TV answered the question with an error), `no_reply` (connected, and no answer to the
 * pairing or the question within the limit).
 */
export type InputsWhy = 'not_paired' | 'unreachable' | 'refused' | 'no_reply';
export type InputsRead = { ok: true; inputs: { id: string; label: string }[] } | { ok: false; why: InputsWhy };

/**
 * The TV's inputs (`ssap://tv/getExternalInputList`), with its own labels, or why not. One limit for the whole read:
 * the connection, the pairing and the question share it (each tried with what is left of it).
 */
export async function lgReadInputs(tv: TvRecord, limitMs: number): Promise<InputsRead> {
  if (!tv.clientKey) return { ok: false, why: 'not_paired' };
  const until = Date.now() + limitMs;
  const left = () => until - Date.now();
  let c: LgTv | null = null;
  try {
    try {
      // wss then ws, each with half of what is left, then the kept key; when nobody answers, the address is stale or
      // the TV there does not know the key (another TV), once more at a new address a search finds (tv/lgaddress.ts).
      c = (await openLg(tv, left())).c;
    } catch (err) {
      const e = String(err);
      return { ok: false, why: /tv_unreachable/.test(e) ? 'unreachable' : /pairing_timeout/.test(e) ? 'no_reply' : 'not_paired' };
    }
    if (left() <= 0) return { ok: false, why: 'no_reply' };
    try {
      const r = await c.request<{ devices?: { id?: unknown; label?: unknown }[] }>('ssap://tv/getExternalInputList', {}, Math.max(300, left()));
      const inputs = (r.devices ?? []).filter((d) => typeof d.id === 'string' && /^[A-Za-z0-9_.:-]{1,40}$/.test(d.id)).map((d) => ({ id: d.id as string, label: typeof d.label === 'string' && d.label.trim() ? d.label.trim().slice(0, 40) : (d.id as string) }));
      return { ok: true, inputs };
    } catch (err) {
      return { ok: false, why: /tv_timeout/.test(String(err)) ? 'no_reply' : 'refused' };
    }
  } finally {
    c?.close();
  }
}

/** The input chosen (`ssap://tv/switchInput {inputId}`): whether the TV took it. */
export async function lgSwitchInput(tv: TvRecord, input: string, limitMs: number): Promise<boolean> {
  const c = (await open(tv, limitMs))?.c;
  if (!c) return false;
  try {
    await c.request('ssap://tv/switchInput', { inputId: input }, limitMs);
    return true;
  } catch {
    return false;
  } finally {
    c.close();
  }
}

/**
 * What the TV shows now for a path ("Turn off the TV" from the mini player turns it off only on its input): `input`,
 * the app in front is that input's own (`getForegroundAppInfo`, the input's `appId` in `getExternalInputList`);
 * `other`, another input or app; `off`, it answers from its standby (quick start); null: not paired or no answer
 * (could not tell: nothing is done). An older webOS with no power question is taken as on, as identify.ts does: the
 * app in front decides. A picture turned off ("Screen Off") is still on.
 */
export async function lgShowsInput(tv: TvRecord, input: string, limitMs: number): Promise<'input' | 'other' | 'off' | null> {
  // Through openLg: never to a stale address (another TV's now), and found again by a search if the TV moved.
  const c = (await open(tv, limitMs))?.c;
  if (!c) return null;
  try {
    const power = await c.request<{ state?: string }>('ssap://com.webos.service.tvpower/power/getPowerState', {}, limitMs).catch(() => null);
    if (power?.state && !/^(active|screen off|screen saver)$/i.test(power.state)) return 'off';
    const fg = await c.request<{ appId?: unknown }>('ssap://com.webos.applicationManager/getForegroundAppInfo', {}, limitMs);
    if (typeof fg.appId !== 'string' || !fg.appId) return null;
    const list = await c.request<{ devices?: { id?: unknown; appId?: unknown }[] }>('ssap://tv/getExternalInputList', {}, limitMs).catch(() => null);
    const known = list?.devices?.find((d) => d.id === input)?.appId;
    // An input the list does not name by its app: webOS's own name for it (HDMI_4 is com.webos.app.hdmi4).
    const app = typeof known === 'string' && known ? known : `com.webos.app.${input.toLowerCase().replace(/_/g, '')}`;
    return fg.appId === app ? 'input' : 'other';
  } catch {
    return null;
  } finally {
    c.close();
  }
}

/**
 * The TV turned on: on already (it answers and its screen is on), its screen turned on (it answers with the screen
 * off), or woken (Wake-on-LAN, then a connection every `pauseMs` until it answers): as Watch on TV turns it on.
 * A TV not reached is woken first (a TV that is simply off is not searched for before), then looked for once right
 * after the wake (it may be on, at a new address), and once more `afterWakeMs` after it, past the quiet time between
 * searches (a TV that woke may only then answer, at a new address the router gave it): tv/lgaddress.ts. A TV found
 * by the search right after the wake whose screen says it is on was on (`on`); `woken` only when its screen said off
 * or standby, or it did not answer until later.
 */
export async function lgTurnOn(tv: TvRecord, limitMs: number, wake: (mac: string, ip?: string) => Promise<void> = wakeOnLan, pauseMs = 3000, afterWakeMs = 12_000): Promise<TvEnd> {
  if (!tv.clientKey) return 'not_paired';
  const until = Date.now() + limitMs;
  let at = tv;
  const reach = async (ms: number) => {
    const r = await open(at, ms, false);
    if (r) at = r.tv;
    return r?.c ?? null;
  };
  let c = await reach(Math.min(3000, limitMs));
  let woke = false;
  let onElsewhere = false;
  if (!c) {
    for (const mac of at.macs ?? tv.macs ?? []) await wake(mac, at.ip).catch(() => {});
    woke = true;
    const wokeAt = Date.now();
    let searches = 0;
    const look = async (force: boolean) => {
      searches++;
      const moved = await lgFindAgain(at, Math.min(LG_SEARCH_MS, until - Date.now() - 1000), { force });
      if (moved) at = moved;
      return !!moved;
    };
    // Found by the search right after the wake: it was most likely on, at a new address (a TV that was off does not
    // answer that soon); its own answer about its screen tells below.
    if (await look(false)) {
      c = await reach(Math.min(4000, until - Date.now()));
      onElsewhere = !!c;
    }
    while (!c && Date.now() + pauseMs < until) {
      await sleep(pauseMs);
      if (searches < 2 && Date.now() - wokeAt >= afterWakeMs && until - Date.now() > 2000) await look(true);
      c = await reach(Math.min(4000, until - Date.now()));
    }
  }
  if (!c) return 'unreachable';
  try {
    const p = await c.request<{ state?: string }>('ssap://com.webos.service.tvpower/power/getPowerState', {}, 3000).catch(() => null);
    if (p?.state && /screen off|standby/i.test(p.state)) {
      await c.request('ssap://com.webos.service.tvpower/power/turnOnScreen', { standbyMode: 'active' }, 3000).catch(() => null);
      return 'woken';
    }
    // Woken only when it did not answer before the wake and was not found on, at a new address, right after it.
    return woke && !onElsewhere ? 'woken' : 'on';
  } finally {
    c.close();
  }
}

/**
 * The TV as it is now, read without changing it (the self-test of the ways to watch, tv/selftest.ts): on, its screen
 * off (standby), or not answering (off, or not reached: told apart by nobody), and the app in front (its id: an input's
 * app such as `com.webos.app.hdmi2`, or Plex, or another); null for what it did not say.
 */
export async function lgLook(tv: TvRecord, limitMs: number): Promise<{ power: 'on' | 'screen_off' | 'no_answer' | 'not_paired'; app: string | null }> {
  if (!tv.clientKey) return { power: 'not_paired', app: null };
  const c = (await open(tv, limitMs))?.c;
  if (!c) return { power: 'no_answer', app: null };
  try {
    const p = await c.request<{ state?: string }>('ssap://com.webos.service.tvpower/power/getPowerState', {}, limitMs).catch(() => null);
    if (p?.state && /screen off|standby/i.test(p.state)) return { power: 'screen_off', app: null };
    const a = await c.request<{ appId?: unknown }>('ssap://com.webos.applicationManager/getForegroundAppInfo', {}, limitMs).catch(() => null);
    return { power: 'on', app: typeof a?.appId === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(a.appId) ? a.appId : null };
  } finally {
    c.close();
  }
}

/** The TV's own sound: muted now? Null: not paired, or no answer (nothing is changed). */
export async function lgMuted(tv: TvRecord, limitMs: number): Promise<boolean | null> {
  const c = (await open(tv, limitMs))?.c;
  if (!c) return null;
  try {
    const v = await c.request<{ muted?: boolean; volumeStatus?: { muteStatus?: boolean } }>('ssap://audio/getVolume', {}, limitMs).catch(() => null);
    if (!v) return null;
    const m = v.volumeStatus?.muteStatus ?? v.muted;
    return typeof m === 'boolean' ? m : null;
  } finally {
    c.close();
  }
}

/** The TV's own sound muted or not: whether the TV took it. */
export async function lgSetMute(tv: TvRecord, muted: boolean, limitMs: number): Promise<boolean> {
  const c = (await open(tv, limitMs))?.c;
  if (!c) return false;
  try {
    await c.request('ssap://audio/setMute', { mute: muted }, limitMs);
    return true;
  } catch {
    return false;
  } finally {
    c.close();
  }
}

/** The TV put back as it was: turned off, or its app (its input) in front again. Whether the TV took it. */
export async function lgPutBack(tv: TvRecord, back: { off: boolean; app: string | null }, limitMs: number): Promise<boolean> {
  const c = (await open(tv, limitMs))?.c;
  if (!c) return false;
  try {
    if (back.off) await c.request('ssap://system/turnOff', {}, limitMs);
    else if (back.app) await c.request('ssap://system.launcher/launch', { id: back.app }, limitMs);
    return true;
  } catch {
    return false;
  } finally {
    c.close();
  }
}
