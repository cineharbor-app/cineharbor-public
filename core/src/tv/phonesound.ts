/**
 * Sound on the phone: the picture on the TV, the sound on the owner's phone (its headphones when connected, otherwise its
 * speaker: the owner, Nov 23, "do not insist on headphones"). A pause from the phone (the headphones' button, the
 * notification) or the headphones taken off pause the whole play through the usual pause of the TV; it is not an end. Core
 * serves the sound of the title that plays, alone (ffmpeg on the Mac, or Plex's conversion when the Mac has no ffmpeg);
 * the Android app plays it in its playback service and, once a second, asks Core where the TV is, and closes the gap
 * itself (a small gap by a playback speed a little off 1, a large one by a jump; a pause or a jump on the TV is
 * followed). The TV is muted while the sound is on the phone, and its sound is put back only if Core muted it (rule 2).
 *
 * One play at a time (one phone). The record is saved before anything is done (rule 1) and
 * read back after a restart: the play it belongs to is looked at again (still playing there? the same title?), and
 * the TV's mute is put back when it ended. A play that cannot be told (its machine not running yet, a device that
 * did not answer) leaves the record as it is (rule 6), at most ten minutes (rule 7).
 *
 * Phases: (no record: off) -> starting -> in_sync <-> drifting -> stopping -> (no record; `phoneSound.last` says how
 * it ended). docs/STATE-MACHINES.md "Sound on the phone".
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { VERSION } from '../config.ts';
import type { PlexMeta } from './airplay/stream.ts';

export type SoundVia = 'cast' | 'airplay' | 'lg';
export type SoundPhase = 'starting' | 'in_sync' | 'drifting' | 'stopping';
export type SoundEnd = 'turned_off' | 'play_ended' | 'other_title' | 'phone_silent' | 'play_not_known' | 'replaced' | PhoneEnd;
/**
 * Why the phone itself ended it, as it tells Core with its stop: its player failed five times in a row (about half a
 * minute), another app's sound, home not answering for a minute, or no sound given. `no_headphones` only from the app
 * 1.8.1 and older, which ended it with no headphones connected; from 1.8.2 the phone plays on its own speaker then (the
 * owner, Nov 23), so a newer app never sends it. Kept so an old app's end is still said truthfully.
 */
export type PhoneEnd = 'phone_failed' | 'no_headphones' | 'other_sound' | 'phone_lost_home' | 'no_source';
const PHONE_ENDS: readonly PhoneEnd[] = ['phone_failed', 'no_headphones', 'other_sound', 'phone_lost_home', 'no_source'];
/** The phone's word on its own player, on each look: loading, playing, paused, or an error with its short code. */
const PHONE_PLAYER = /^(loading|playing|paused|error:[a-z0-9_]{1,40})$/;
/** Ended by trouble the page names (a few minutes after, so the owner sees why it went off). */
export type SoundTrouble = 'plex_refused';

/** What Core needs of one way to watch, for the sound on the phone. */
export interface SoundWay {
  via: SoundVia;
  /** The play on this device as Core follows it: its title; null: none plays there now; undefined: it cannot be told now. */
  play(device: string): { ratingKey: string } | null | undefined;
  /** The TV's last reading of where it is (ms of the film, at `at` epoch ms); null: no reading. */
  position(device: string): { state: 'playing' | 'paused' | 'buffering'; positionMs: number; at: number } | null;
  /** Is the TV's sound muted now? null: not answered. */
  readMuted(device: string): Promise<boolean | null>;
  /** Mute or unmute; true when the device said it did. */
  setMuted(device: string, muted: boolean): Promise<boolean>;
}

export interface SoundRecord {
  /** 128 random bits: the phone's handle in every address of this play's sound. */
  id: string;
  via: SoundVia;
  device: string;
  /** The mini player's id of the play (`cast:<mark>`). */
  player: string;
  ratingKey: string;
  phase: SoundPhase;
  since: number;
  startedAt: number;
  /**
   * The TV's mute: `before` as read before Core touched it (null: not read yet, or not answered); `asked`: Core asked
   * the TV to mute (saved before the asking); `ok`: the TV said it did. Put back at the end only when `asked` and
   * `before` was false: never a mute Core did not make.
   */
  mute: { before: boolean | null; asked: boolean; ok: boolean; at?: number };
  /** Why it ends (saved with the phase `stopping`), and since when the TV's sound could not be put back. */
  end?: SoundEnd;
  unmuteFailedSince?: number;
  /** Plex refused to start the sound's conversion (said once per record, with Plex's decision, in the log). */
  trouble?: SoundTrouble;
  /** The phone said its player plays (saved once): a refusal before it is history, no longer what is true now. */
  heard?: true;
  /**
   * After Plex's refusal the phone's player got ready (paused or playing): the next try worked, so the refusal is no
   * longer what is true (saved: a restart does not bring it back). Plex refusing a later start clears it.
   */
  cured?: true;
}
export interface SoundLast {
  at: number;
  end: SoundEnd;
  via: SoundVia;
  minutes: number;
  /** The TV's sound: put back by Core, never touched, or left muted (Core could not put it back). */
  tv: 'put_back' | 'not_touched' | 'left_muted';
  seeks?: number;
  driftingSec?: number;
  /** The play it was on (the mini player's id and the title's key), so the page can say why it went off. */
  player?: string;
  ratingKey?: string;
  trouble?: SoundTrouble;
  heard?: true;
  cured?: true;
}

const KEY = 'phoneSound.play';
const LAST_KEY = 'phoneSound.last';
const COUNTS_KEY = 'phoneSound.counts';

export const SOUND_LIMITS = {
  /** The phone asks once a second; this long without a look, it is gone (app closed, phone off): the TV's sound comes back. */
  phoneSilentMs: 60_000,
  /** A play that cannot be told (its machine not answering) is waited for this long at most. */
  notKnownMs: 10 * 60_000,
  /** The TV's sound not put back: tried again every round for this long, then given up and said. */
  unmuteMs: 10 * 60_000,
  /** Within this, the sound is in step with the picture (the phone's measure of the gap). */
  inSyncMs: 120,
  /** Out of step this long, in a row, despite the phone's corrections: "drifting" (the page says what to do). */
  driftAfterMs: 15_000,
  /** Each wait on the TV. */
  stepMs: 8000,
  tickMs: 2000,
};

const PREFIX: Record<SoundVia, string> = { cast: 'cast:', airplay: 'air:', lg: 'lg-sound:' };

export class PhoneSound {
  limits = { ...SOUND_LIMITS };
  now: () => number = Date.now;
  /** Memory of the running record: the phone's last look and its last gap (not saved: a restart counts from then). */
  private lookAt = 0;
  private gap: { ms: number; at: number } | null = null;
  private outSince: number | null = null;
  private seeks = 0;
  private driftingMs = 0;
  private looks = 0;
  private notKnownSince: number | null = null;
  /** The phone's last word on its own player (in memory: the phone says it again within a second). */
  private phonePlayer: string | null = null;
  private ticking = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private d: {
      state: { get<T>(k: string): T | null; set(k: string, v: unknown): void };
      ways: () => SoundWay[];
      log?: (line: string) => void;
    },
  ) {
    // A record read back after a restart: the phone's looks are counted from now (it may still be asking).
    if (this.record()) this.lookAt = this.now();
  }

  record(): SoundRecord | null {
    const r = this.d.state.get<SoundRecord>(KEY);
    return r && typeof r === 'object' && typeof r.id === 'string' ? r : null;
  }
  last(): SoundLast | null {
    return this.d.state.get<SoundLast>(LAST_KEY);
  }
  counts(): Record<string, number> {
    return { ...(this.d.state.get<Record<string, number>>(COUNTS_KEY) ?? {}) };
  }
  private save(r: SoundRecord | null): void {
    this.d.state.set(KEY, r);
  }
  private count(what: string): void {
    try {
      const c = this.counts();
      c[what] = (c[what] ?? 0) + 1;
      this.d.state.set(COUNTS_KEY, c);
    } catch {
      /* counts only */
    }
  }
  private log(line: string): void {
    this.d.log?.(`Sound on the phone: ${line}`);
  }
  private wayOf(via: SoundVia): SoundWay | null {
    return this.d.ways().find((w) => w.via === via) ?? null;
  }
  /** The ways that can carry it now, by the mini player's id of a play. */
  wayFor(player: string): { way: SoundWay; device: string } | null {
    for (const w of this.d.ways()) {
      const p = PREFIX[w.via];
      if (player.startsWith(p) && /^[0-9a-f]{12}$/.test(player.slice(p.length))) return { way: w, device: player.slice(p.length) };
    }
    return null;
  }
  /** Does the phone want the TV's position often (the Cast way then asks the device every second instead of every three)? */
  wants(via: SoundVia, device: string): boolean {
    const r = this.record();
    return !!r && r.via === via && r.device === device && r.phase !== 'stopping';
  }

  /** The mini player's word on each play it lists: offered (`off`), or its phase. */
  viewFor(player: string, ratingKey: string): { state: 'off' | SoundPhase; id?: string; gapMs?: number | null; tvMuted?: boolean | null; phone?: 'loading' | 'playing' | 'paused' | 'error'; trouble?: SoundTrouble; ended?: SoundEnd } | null {
    if (!this.wayFor(player)) return null;
    const r = this.record();
    if (!r || r.player !== player || r.ratingKey !== ratingKey) {
      // Ended on this play a moment ago for a reason the owner should hear (not his own "off", not the play's end).
      const l = this.last();
      const told = l && l.player === player && l.ratingKey === ratingKey && this.now() - l.at < 3 * 60_000 && PHONE_ENDS.includes(l.end as PhoneEnd);
      // The end says its own reason. Plex's refusal is added only when it is that reason: the phone gave up on it and
      // no try got past it (Nov 23: a refusal the retry cured was said over another end).
      const refused = told && l.end === 'phone_failed' && l.trouble && !l.heard && !l.cured ? l.trouble : undefined;
      return told ? { state: 'off', ended: l.end, ...(refused ? { trouble: refused } : {}) } : { state: 'off' };
    }
    const fresh = this.gap && this.now() - this.gap.at < 10_000 ? this.gap.ms : null;
    // The TV's mute: not looked at yet (left out), muted (by Core or before), or not known (the page says to mute it by hand).
    const m = r.mute;
    const tvMuted = m.at === undefined ? undefined : m.asked ? (m.ok ? true : null) : m.before === true ? true : null;
    const phone = this.phonePlayer ? (this.phonePlayer.startsWith('error:') ? 'error' : (this.phonePlayer as 'loading' | 'playing' | 'paused')) : undefined;
    // Plex's refusal is what is true only while the phone fails on it: starting, no try got past it, and the phone's
    // latest word an error (or not said yet). Once the phone loads again, is ready or plays, the card says that (Nov 23:
    // one refused start, then a 200 two seconds later). It stays in the log, the counts and the report.
    const refused = r.trouble && r.phase === 'starting' && !r.heard && !r.cured && (phone === 'error' || phone === undefined) ? r.trouble : undefined;
    return { state: r.phase, id: r.id, gapMs: fresh, ...(tvMuted !== undefined ? { tvMuted } : {}), ...(phone ? { phone } : {}), ...(refused ? { trouble: refused } : {}) };
  }

  /**
   * The owner's "Sound on the phone": saved first, answered at once; the TV is muted in the background. The same play
   * again (a second tap, another device) gets the same record. Another play's record is ended first.
   */
  start(player: unknown, ratingKey: unknown): { ok: true; id: string } | { ok: false; error: 'bad_item' | 'not_here' | 'not_playing' | 'store_failed' } {
    if (typeof player !== 'string' || typeof ratingKey !== 'string' || !/^\d{1,12}$/.test(ratingKey)) return { ok: false, error: 'bad_item' };
    const w = this.wayFor(player);
    if (!w) return { ok: false, error: 'not_here' };
    const p = w.way.play(w.device);
    if (!p || p.ratingKey !== ratingKey) return { ok: false, error: 'not_playing' };
    const old = this.record();
    if (old && old.player === player && old.ratingKey === ratingKey && old.phase !== 'stopping') {
      this.lookAt = this.now();
      return { ok: true, id: old.id };
    }
    // Another play's record. On the same TV (the next title there): Core's mute is carried over, never put back and
    // made again. On another TV: kept aside, and that TV's sound put back by the rounds.
    const sameTv = !!old && old.via === w.way.via && old.device === w.device;
    const carried = sameTv && old!.mute.asked && old!.mute.before === false ? old!.mute : null;
    const rec: SoundRecord = { id: crypto.randomBytes(16).toString('hex'), via: w.way.via, device: w.device, player, ratingKey, phase: 'starting', since: this.now(), startedAt: this.now(), mute: carried ?? { before: null, asked: false, ok: false } };
    try {
      if (old && !sameTv) this.d.state.set('phoneSound.stopping', { ...old, phase: 'stopping', end: old.end ?? 'replaced' });
      this.save(rec);
    } catch {
      return { ok: false, error: 'store_failed' };
    }
    if (old) this.count(old.end ?? 'replaced');
    this.lookAt = this.now();
    this.gap = null;
    this.outSince = null;
    this.seeks = 0;
    this.driftingMs = 0;
    this.looks = 0;
    this.notKnownSince = null;
    this.phonePlayer = null;
    this.count('starts');
    if (carried) this.log(`on, by ${w.way.via}: the next title on the same TV, which Core keeps muted`);
    else {
      this.log(`on, by ${w.way.via}: muting the TV`);
      this.muteTv(rec.id).catch(() => this.log('the TV was not muted (an error)'));
    }
    this.arm();
    return { ok: true, id: rec.id };
  }

  /** The TV muted, only if it was not muted already: read first, the asking saved before it is sent. */
  private async muteTv(id: string): Promise<void> {
    const r0 = this.record();
    if (!r0 || r0.id !== id) return;
    const way = this.wayOf(r0.via);
    if (!way) return;
    const before = await way.readMuted(r0.device).catch(() => null);
    // Rule 3: read again after the wait.
    const r1 = this.record();
    if (!r1 || r1.id !== id || r1.phase === 'stopping') return;
    if (before === null) {
      // Not known: not touched (Core would not know whether to put it back). The page says to mute the TV by hand.
      this.save({ ...r1, mute: { before: null, asked: false, ok: false, at: this.now() } });
      this.log('the TV did not say whether it is muted: not touched');
      return;
    }
    if (before) {
      this.save({ ...r1, mute: { before: true, asked: false, ok: false, at: this.now() } });
      this.log('the TV was muted already: not touched, and not put back at the end');
      return;
    }
    this.save({ ...r1, mute: { before: false, asked: true, ok: false, at: this.now() } });
    const ok = await way.setMuted(r1.device, true).catch(() => false);
    const r2 = this.record();
    // Ended meanwhile: its end puts the sound back (asked and before false), whatever this answer was.
    if (!r2 || r2.id !== id) return;
    this.save({ ...r2, mute: { ...r2.mute, ok } });
    this.log(ok ? 'the TV is muted' : 'the TV did not mute (no answer)');
  }

  /**
   * The phone's look, once a second: where the TV is, with how fresh that is, and the phone's own measure of the gap
   * (ms, its sound minus the picture) and its jumps so far. Null: no such record (the phone stops).
   */
  look(id: string, report: { gapMs?: number | null; seeks?: number | null; player?: unknown } = {}): { phase: SoundPhase; state: 'playing' | 'paused' | 'buffering' | 'ended' | 'not_known'; positionMs: number | null; at: number | null; now: number; ageMs: number | null } | null {
    let r = this.record();
    if (!r || r.id !== id) return null;
    const now = this.now();
    this.lookAt = now;
    this.looks++;
    if (typeof report.seeks === 'number' && Number.isFinite(report.seeks) && report.seeks >= 0) this.seeks = Math.min(1e6, Math.floor(report.seeks));
    // The phone's own player, said in the log when it changes (in fixed words: a state or a short error code).
    if (typeof report.player === 'string' && PHONE_PLAYER.test(report.player) && report.player !== this.phonePlayer) {
      this.phonePlayer = report.player;
      this.log(`the phone's player: ${report.player.replace(':', ' ').replace(/_/g, ' ')}`);
    }
    // Ready after Plex's refusal (paused waiting for the picture, or playing): the next try worked. Saved, so the page
    // (now and after the end) never blames that refusal again.
    if ((report.player === 'paused' || report.player === 'playing') && r.trouble && !r.cured && r.phase !== 'stopping') {
      try {
        this.save({ ...r, cured: true });
        r = { ...r, cured: true };
        this.log("the phone's player is ready: Plex's refusal is behind it");
      } catch {
        // Not saved: asked again at the next look.
      }
    }
    // Heard once: saved, so the page (now and for the few minutes after the end) never blames a refusal made before.
    if (report.player === 'playing' && !r.heard && r.phase !== 'stopping') {
      try {
        this.save({ ...r, heard: true });
        r = { ...r, heard: true };
      } catch {
        // Not saved: the page still hides the refusal while the phone says playing; asked again at the next look.
      }
    }
    if (r.phase === 'stopping') return { phase: r.phase, state: 'ended', positionMs: null, at: null, now, ageMs: null };
    if (typeof report.gapMs === 'number' && Number.isFinite(report.gapMs)) this.noteGap(r, Math.round(report.gapMs), now);
    const way = this.wayOf(r.via);
    const p = way?.play(r.device);
    // Ended for certain (none plays there, or another title): the phone stops; the round ends the record.
    if (p === null || (p && p.ratingKey !== r.ratingKey)) return { phase: this.record()?.phase ?? r.phase, state: 'ended', positionMs: null, at: null, now, ageMs: null };
    const pos = way && p ? way.position(r.device) : null;
    if (!pos) return { phase: this.record()?.phase ?? r.phase, state: 'not_known', positionMs: null, at: null, now, ageMs: null };
    return { phase: this.record()?.phase ?? r.phase, state: pos.state, positionMs: Math.round(pos.positionMs), at: pos.at, now, ageMs: Math.max(0, now - pos.at) };
  }

  /** In step or out of step, from the phone's measure: a phase change is saved, the gap itself only kept in memory. */
  private noteGap(r: SoundRecord, ms: number, now: number): void {
    const prev = this.gap;
    this.gap = { ms, at: now };
    const inside = Math.abs(ms) <= this.limits.inSyncMs;
    if (r.phase === 'drifting' && prev) this.driftingMs += Math.max(0, Math.min(5000, now - prev.at));
    if (inside) {
      this.outSince = null;
      if (r.phase !== 'in_sync') this.setPhase(r, 'in_sync');
      return;
    }
    this.outSince ??= now;
    if (r.phase !== 'drifting' && now - this.outSince >= this.limits.driftAfterMs) {
      this.setPhase(r, 'drifting');
      this.count('drifts');
    }
  }
  private setPhase(r: SoundRecord, phase: SoundPhase): void {
    try {
      this.save({ ...r, phase, since: this.now(), ...(phase === 'in_sync' || phase === 'drifting' ? { heard: true as const } : {}) });
      this.log(`now ${phase.replace('_', ' ')}`);
    } catch {
      /* the next look tries again */
    }
  }

  /**
   * The owner's "off" (the toggle, the phone's own stop): ends the record; the TV's sound comes back. The phone says why
   * when it ended it itself ([why], one of PhoneEnd; anything else is the owner's "off").
   */
  stop(id: unknown, why?: unknown): { ok: boolean; error?: 'not_found' } {
    const r = this.record();
    if (!r || r.id !== id) return { ok: false, error: 'not_found' };
    if (r.phase !== 'stopping') this.end(r, PHONE_ENDS.includes(why as PhoneEnd) ? (why as PhoneEnd) : 'turned_off');
    return { ok: true };
  }

  /**
   * Plex refused to start the conversion of record [id]'s sound: said once per record ([line]: fixed words with Plex's
   * decision), counted, and kept on the record so the page says it in plain words instead of "Starting".
   */
  plexRefused(id: string, line: string): void {
    const r = this.record();
    if (!r || r.id !== id || r.phase === 'stopping' || r.trouble) return;
    try {
      this.save({ ...r, trouble: 'plex_refused' });
    } catch {
      return;
    }
    this.count('plex_refused');
    this.log(line);
  }

  /**
   * Plex refused a later start of record [id]'s conversion (a jump, a try after a cure): what is true again. Not said in
   * the log or counted again (its decision was said at the first refusal); only a cure is undone.
   */
  plexRefusedAgain(id: string): void {
    const r = this.record();
    if (!r || r.id !== id || r.phase === 'stopping' || !r.trouble || !r.cured) return;
    const { cured: _cured, ...rest } = r;
    try {
      this.save(rest);
    } catch {
      return;
    }
    this.log('Plex refused to make the sound again');
  }

  /** Saved as stopping first (with why), then the TV's sound put back (in the background, by the rounds too). */
  private end(r: SoundRecord, why: SoundEnd): void {
    try {
      this.save({ ...r, phase: 'stopping', since: this.now(), end: why });
    } catch {
      return;
    }
    this.log(`off (${why.replace(/_/g, ' ')})`);
    this.arm();
    this.finishStop(r.id).catch(() => {});
  }

  private async finishStop(id: string): Promise<void> {
    const r = this.record();
    if (!r || r.id !== id || r.phase !== 'stopping') return;
    const putBack = r.mute.asked && r.mute.before === false;
    let tv: SoundLast['tv'] = putBack ? 'put_back' : 'not_touched';
    if (putBack) {
      const way = this.wayOf(r.via);
      const ok = way ? await way.setMuted(r.device, false).catch(() => false) : false;
      const r2 = this.record();
      if (!r2 || r2.id !== id) {
        // Turned on again on the same TV while its sound was being put back: the new record took over Core's mute,
        // which this unmute just undid. Muted again, so what the new record owns is true (rule 3).
        if (ok && way && r2 && r2.phase !== 'stopping' && r2.via === r.via && r2.device === r.device && r2.mute.asked && r2.mute.before === false) await way.setMuted(r.device, true).catch(() => false);
        return;
      }
      if (!ok) {
        const since = r2.unmuteFailedSince ?? this.now();
        if (this.now() - since < this.limits.unmuteMs) {
          if (!r2.unmuteFailedSince) {
            this.save({ ...r2, unmuteFailedSince: since });
            this.log("the TV's sound was not put back yet (no answer): trying again");
          }
          return;
        }
        tv = 'left_muted';
        this.log("the TV's sound could not be put back: it stays muted (unmute it on the TV)");
      } else this.log("the TV's sound is back");
    }
    const r3 = this.record() ?? r;
    const last: SoundLast = { at: this.now(), end: r3.end ?? 'turned_off', via: r3.via, minutes: Math.round((this.now() - r3.startedAt) / 60_000), tv, seeks: this.seeks, driftingSec: Math.round(this.driftingMs / 1000), player: r3.player, ratingKey: r3.ratingKey, ...(r3.trouble ? { trouble: r3.trouble } : {}), ...(r3.heard ? { heard: true as const } : {}), ...(r3.cured ? { cured: true as const } : {}) };
    try {
      this.d.state.set(LAST_KEY, last);
      this.save(null);
    } catch {
      return;
    }
    this.count(r3.end ?? 'turned_off');
    if (tv === 'left_muted') this.count('left_muted');
  }

  /** One round (every two seconds while a record is kept): the play still there? the phone still asking? the TV's sound back? */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      // An older record still putting its TV's sound back, kept aside by a newer start.
      const aside = this.d.state.get<SoundRecord>('phoneSound.stopping');
      if (aside) await this.asideStop(aside);
      const r = this.record();
      if (!r) return this.disarm();
      if (r.phase === 'stopping') return void (await this.finishStop(r.id));
      const way = this.wayOf(r.via);
      const p = way ? way.play(r.device) : undefined;
      const now = this.now();
      if (p === null) return this.end(r, 'play_ended');
      if (p && p.ratingKey !== r.ratingKey) return this.end(r, 'other_title');
      if (p === undefined) {
        this.notKnownSince ??= now;
        if (now - this.notKnownSince >= this.limits.notKnownMs) return this.end(r, 'play_not_known');
      } else this.notKnownSince = null;
      if (now - this.lookAt >= this.limits.phoneSilentMs) return this.end(r, 'phone_silent');
    } finally {
      this.ticking = false;
    }
  }
  /** The kept-aside record's TV sound put back (once; the TV not answering: said in the log, and let go). */
  private async asideStop(r: SoundRecord): Promise<void> {
    if (r.mute.asked && r.mute.before === false) {
      const ok = (await this.wayOf(r.via)?.setMuted(r.device, false).catch(() => false)) ?? false;
      this.log(ok ? "the earlier TV's sound is back" : "the earlier TV's sound could not be put back");
      if (!ok) this.count('left_muted');
    }
    this.d.state.set('phoneSound.stopping', null);
  }

  /** The rounds run while a record is kept (at a start of Core too). */
  arm(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch(() => {}), this.limits.tickMs);
    this.timer.unref?.();
  }
  private disarm(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  stopRounds(): void {
    this.disarm();
  }

  /** For the report and State now: from memory and the store. */
  summary(): { record: SoundRecord | null; lookAgoMs: number | null; gapMs: number | null; looks: number; seeks: number; phonePlayer: string | null; last: SoundLast | null; counts: Record<string, number> } {
    const r = this.record();
    return { record: r, lookAgoMs: r ? this.now() - this.lookAt : null, gapMs: this.gap && this.now() - this.gap.at < 10_000 ? this.gap.ms : null, looks: this.looks, seeks: this.seeks, phonePlayer: r ? this.phonePlayer : null, last: this.last(), counts: this.counts() };
  }
}

export const phoneSound: { instance: PhoneSound | null } = { instance: null };

/** What a way's machine offers the sound on the phone (CastVideo, AirPlayVideo). */
export interface SoundSource {
  soundPlay(device: string): { ratingKey: string } | null | undefined;
  soundPosition(device: string): { state: 'playing' | 'paused' | 'buffering'; positionMs: number; at: number } | null;
}
/**
 * The ways that carry the sound on the phone now, and whose mute each uses: the LG TV on the device's path to the screen
 * when there is one (what the room hears; a Cast device's own volume may be fixed), else a Cast device's own mute; an
 * Apple TV with no LG on its path has none (not touched: the page says to mute the TV with its remote).
 */
export function soundWays<Tv>(d: {
  cast: (SoundSource & { readMuted(device: string): Promise<boolean | null>; setMuted(device: string, muted: boolean): Promise<boolean> }) | null;
  airplay: SoundSource | null;
  pathTv: (key: string) => Tv | null;
  lgMuted: (tv: Tv, limitMs: number) => Promise<boolean | null>;
  lgSetMute: (tv: Tv, muted: boolean, limitMs: number) => Promise<boolean>;
}): SoundWay[] {
  const out: SoundWay[] = [];
  const ms = SOUND_LIMITS.stepMs;
  const c = d.cast;
  if (c)
    out.push({
      via: 'cast',
      play: (x) => c.soundPlay(x),
      position: (x) => c.soundPosition(x),
      readMuted: (x) => ((tv) => (tv ? d.lgMuted(tv, ms) : c.readMuted(x)))(d.pathTv(`cast-${x}`)),
      setMuted: (x, m) => ((tv) => (tv ? d.lgSetMute(tv, m, ms) : c.setMuted(x, m)))(d.pathTv(`cast-${x}`)),
    });
  const a = d.airplay;
  if (a)
    out.push({
      via: 'airplay',
      play: (x) => a.soundPlay(x),
      position: (x) => a.soundPosition(x),
      readMuted: async (x) => ((tv) => (tv ? d.lgMuted(tv, ms) : null))(d.pathTv(`atv-${x}`)),
      setMuted: async (x, m) => ((tv) => (tv ? d.lgSetMute(tv, m, ms) : false))(d.pathTv(`atv-${x}`)),
    });
  return out;
}

// ---------- the sound itself ----------

/** Where ffmpeg may be on a Mac (Homebrew on Apple silicon, Homebrew on Intel, MacPorts), then the PATH. */
export const FFMPEG_PLACES = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/local/bin/ffmpeg', '/usr/bin/ffmpeg'];
/** The first ffmpeg found that this process may run, or null. */
export function findFfmpeg(places = FFMPEG_PLACES, pathVar = process.env.PATH ?? ''): string | null {
  const more = pathVar
    .split(':')
    .filter((p) => p.startsWith('/'))
    .map((p) => `${p.replace(/\/+$/, '')}/ffmpeg`);
  for (const f of [...places, ...more]) {
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
    } catch {
      /* not here */
    }
  }
  return null;
}

/** The title's file and the sound track to play (the one Plex has chosen, else the first), from Plex's details. */
export interface SoundOf {
  file: string | null;
  /** The track's index in the file (ffmpeg's `0:<index>`), when Plex says it. */
  streamIndex: number | null;
  /** Plex's stream id of that track (its conversion's `audioStreamID`). */
  streamId: number | null;
  durationSec: number | null;
}
type SoundStream = { id?: number; index?: number; streamType?: number; selected?: boolean };
export function soundOf(meta: PlexMeta & { Media?: { Part?: { file?: string; Stream?: SoundStream[] }[] }[] }): SoundOf {
  const part = meta.Media?.[0]?.Part?.[0];
  const sounds = ((part?.Stream ?? []) as SoundStream[]).filter((s) => s.streamType === 2);
  const s = sounds.find((x) => x.selected === true) ?? sounds[0];
  return {
    file: typeof part?.file === 'string' && part.file.startsWith('/') ? part.file : null,
    streamIndex: typeof s?.index === 'number' && Number.isInteger(s.index) && s.index >= 0 ? s.index : null,
    streamId: typeof s?.id === 'number' ? s.id : null,
    durationSec: typeof meta.duration === 'number' && meta.duration > 0 ? meta.duration / 1000 : null,
  };
}

/**
 * ffmpeg's arguments for the sound alone from `fromSec`: two channels of AAC in an ADTS stream on its output, which the
 * phone plays as it comes. The jump to `fromSec` is ffmpeg's fast one (before `-i`), exact for sound. Never the picture,
 * subtitles or data. The file is one argument (no shell): any name is safe.
 */
export function ffmpegArgs(file: string, fromSec: number, streamIndex: number | null): string[] {
  const from = Math.max(0, Math.round(fromSec * 1000) / 1000);
  return ['-nostdin', '-hide_banner', '-v', 'error', '-ss', from.toFixed(3), '-i', file, '-map', streamIndex === null ? '0:a:0' : `0:${streamIndex}`, '-vn', '-sn', '-dn', '-ac', '2', '-c:a', 'aac', '-b:a', '160k', '-f', 'adts', 'pipe:1'];
}
/**
 * The child process's options: no shell, output read by Core, and a time limit that is a whole number of ms (Node
 * refuses a fraction before it starts the process, as a copy's limit taught on Nov 22): what is left of the title and
 * ten minutes more, six hours at most. Killed hard at the limit.
 */
export function ffmpegOptions(durationSec: number | null, fromSec: number): { stdio: ['ignore', 'pipe', 'pipe']; timeout: number; killSignal: 'SIGKILL'; windowsHide: true } {
  const left = durationSec && durationSec > fromSec ? durationSec - fromSec : 4 * 3600;
  return { stdio: ['ignore', 'pipe', 'pipe'], timeout: Math.ceil(Math.min(6 * 3600, left + 600) * 1000), killSignal: 'SIGKILL', windowsHide: true };
}

/**
 * With no ffmpeg on the Mac: Plex's conversion of the title with a very small picture (the sound in AAC), as HLS, in its
 * own session. The phone takes only the sound. More work for the Mac than ffmpeg (Plex converts the picture too, small),
 * so it is the second way. Asked as the Cast way asks (`hlsPath`), from the film's 0; the phone jumps inside it.
 */
export function plexSoundPath(ratingKey: string, session: string, streamId: number | null): string {
  const q = new URLSearchParams({
    path: `/library/metadata/${ratingKey}`,
    mediaIndex: '0',
    partIndex: '0',
    protocol: 'hls',
    fastSeek: '1',
    directPlay: '0',
    directStream: '0',
    directStreamAudio: '0',
    subtitles: 'none',
    ...(streamId ? { audioStreamID: String(streamId) } : {}),
    offset: '0',
    session,
    videoResolution: '320x180',
    maxVideoBitrate: '200',
    audioChannelCount: '2',
    'X-Plex-Product': 'CineHarbor',
    'X-Plex-Version': VERSION,
    'X-Plex-Platform': 'Chrome',
    'X-Plex-Platform-Version': '120.0',
    'X-Plex-Device': 'Android',
    'X-Plex-Client-Identifier': session,
    'X-Plex-Client-Profile-Extra': 'add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=h264&audioCodec=aac&replace=true)',
  });
  return `/video/:/transcode/universal/start.m3u8?${q}`;
}
/** Plex's session of the phone's sound (its conversion), by the record. */
export const soundSession = (id: string) => `cineharbor-phone-${id.slice(0, 12)}`;

/**
 * The report's section "Sound on the phone", in fixed words: never a title, a device's name or mark, an address or a
 * handle. What runs now (the way, the phase, the TV's mute, the phone's last look and gap), how the last one ended,
 * and the counts.
 */
export function phoneSoundReport(v: Pick<PhoneSound, 'summary'> | null, ffmpeg: string | null | undefined, now = Date.now()): string {
  if (!v) return '(not running)';
  const s = v.summary();
  const WAY: Record<string, string> = { cast: 'Google Cast', airplay: 'AirPlay', lg: 'Plex for LG' };
  const w = (x: unknown) => (typeof x === 'string' && /^[a-z_]{1,30}$/.test(x) ? x.replace(/_/g, ' ') : 'not known');
  const out: string[] = [];
  out.push(`the sound is made by: ${ffmpeg === undefined ? 'not looked at' : ffmpeg ? 'ffmpeg on this Mac' : "Plex's conversion (no ffmpeg on this Mac)"}`);
  const r = s.record;
  if (r) {
    const m = r.mute;
    out.push(`now: on, by ${WAY[r.via] ?? 'a way not known'}, ${w(r.phase)} for ${Math.round((now - r.since) / 1000)} s, on for ${Math.round((now - r.startedAt) / 60_000)} min`);
    out.push(`  the TV's mute: before ${m.before === null ? 'not known' : m.before ? 'muted' : 'not muted'}; Core asked to mute: ${m.asked ? 'yes' : 'no'}; the TV said it did: ${m.ok ? 'yes' : 'no'}`);
    out.push(`  the phone: last asked ${s.lookAgoMs === null ? 'never' : `${Math.round(s.lookAgoMs / 1000)} s ago`}; asked ${s.looks} time(s) since Core started; its gap now ${s.gapMs === null ? 'not said' : `${s.gapMs} ms`}; its jumps ${s.seeks}; its player ${s.phonePlayer && /^[a-z0-9_:]{1,50}$/.test(s.phonePlayer) ? s.phonePlayer.replace(':', ' ').replace(/_/g, ' ') : 'not said'}`);
    if (r.trouble === 'plex_refused') out.push(`  Plex refused to make the sound (its decision is in the log)${r.cured ? '; the next try worked' : ''}`);
    if (r.phase === 'stopping') out.push(`  ending: ${w(r.end)}${r.unmuteFailedSince ? `; the TV's sound not back for ${Math.round((now - r.unmuteFailedSince) / 1000)} s` : ''}`);
  } else out.push('now: off');
  const l = s.last;
  if (l) out.push(`the last: by ${WAY[l.via] ?? 'a way not known'}, ended ${w(l.end)} ${Math.round((now - l.at) / 60_000)} min ago after ${l.minutes} min; the TV: ${w(l.tv)}; jumps ${l.seeks ?? 0}; out of step ${l.driftingSec ?? 0} s${l.trouble === 'plex_refused' ? `; Plex refused to make the sound${l.cured ? '; the next try worked' : ''}` : ''}`);
  const c = Object.entries(s.counts);
  out.push(`counts: ${c.length ? c.map(([k, n]) => `${w(k)} ${n}`).join(', ') : 'none'}`);
  return out.join('\n');
}
