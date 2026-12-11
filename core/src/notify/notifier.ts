import type { Db } from '../db.ts';
import type { SecretsStore } from '../secrets.ts';
import type { SettingsStore } from '../settings.ts';
import type { StackManager } from '../stack/manager.ts';
import type { StateStore } from '../discovery/candidates.ts';
import type { ImportEvent } from './imports.ts';
import { imdbRating } from '../discovery/imdb.ts';
import { addMovie, addShow } from '../engines/library.ts';
import { escapeHtml, TelegramBot, type InlineKeyboard, type TgUpdate } from './telegram.ts';
import type { ManualPriority } from '../engines/priority.ts';
import { sites, siteWords } from '../sites/index.ts';

export interface NotifyPrefs {
  downloaded: boolean;
  problems: boolean;
  weekly: boolean;
  morning: boolean;
  /** The moments that matter in long operations: a library copy, the disk switch, "Stop everything". */
  operations: boolean;
}
export const DEFAULT_NOTIFY: NotifyPrefs = { downloaded: true, problems: true, weekly: true, morning: true, operations: true };

/** A moment in a long operation that the owner, who may be away, wants to hear about. */
export type OperationEvent = 'copy_done' | 'copy_failed' | 'copy_disk_away' | 'switch_done' | 'switch_back' | 'quiet_stopped' | 'quiet_started';

type Lang = 'he' | 'en';
/** The words of a disk sign's message: the names already isolated, the date already written. */
type SignWords = { disk: string; other: string; date: string };
// The shared words; each installed private site lays its own over them (`siteWords`), as the screens' words are.
const SHARED = {
  he: {
    downloaded: '🎬 ירד ומוכן לצפייה',
    episode: '📺 פרק חדש מוכן',
    diskLow: (free: string) => `⚠️ נשאר מקום מועט בדיסק: ${free}. הורדות אוטומטיות ייעצרו מתחת ל-200GB.`,
    // The disk's (often English) name is isolated so its quotes and the comma after it stay in place.
    diskLowOn: (name: string, free: string, stop: string) => `⚠️ נשאר מקום מועט בדיסק "\u2068${name}\u2069", שאליו נכנסים פריטים חדשים: ${free}. הורדות אוטומטיות ייעצרו מתחת ל-${stop}.`,
    // The two certain disk signs (system/disksigns.ts): what the Mac reported, that nothing was changed, where to read more.
    diskSign: {
      media: (p: SignWords) => `⚠️ ה-Mac דיווח שמקום בדיסק "${p.disk}" לא ניתן לקריאה או לכתיבה (${p.date}). CineHarbor לא שינה דבר. מה זה אומר ומה לעשות: במסך הבית של CineHarbor.`,
      damage: (p: SignWords) => `⚠️ ה-Mac דיווח על נזק ברשימת הקבצים והתיקיות של הדיסק "${p.disk}" (${p.date}). CineHarbor לא שינה דבר. מה זה אומר ומה לעשות: במסך הבית של CineHarbor.`,
      damageEither: (p: SignWords) => `⚠️ ה-Mac דיווח על נזק ברשימת הקבצים והתיקיות של הדיסק "${p.disk}" או "${p.other}" (${p.date}); לשניהם אותו שם. CineHarbor לא שינה דבר. מה זה אומר ומה לעשות: במסך הבית של CineHarbor.`,
    },
    weekly: (m: number, t: number) => `🗓 סיכום שבועי: ירדו ${m} סרטים ו-${t} פרקים.`,
    searchHint: 'שלח לי שם של סרט או סדרה ואחפש בשבילך.',
    noResults: 'לא מצאתי תוצאות.',
    download: '⬇️ הורד',
    follow: '⬇️ עקוב',
    inLibrary: '✓ כבר בספרייה',
    added: '✅ נוסף — מחפש את הגרסה הטובה ביותר',
    linked: '✅ CineHarbor מחובר. מעכשיו תקבל כאן התראות.\n\nשלח לי שם של סרט או סדרה כדי להוריד.',
    movie: 'סרט',
    show: 'סדרה',
    watchInPlex: '▶️ צפה ב-Plex',
    watchOnTv: '📺 צפה בטלוויזיה',
    operation: {
      copy_done: (p: { to?: string }) => `💽 העתקת הספרייה לדיסק "${p.to ?? ''}" הסתיימה. כדי לעבור אליו: הגדרות ← העברת הספרייה ← "החלף עכשיו".`,
      copy_failed: () => '⚠️ העתקת הספרייה נעצרה בגלל שגיאה. אפשר להמשיך אותה: הגדרות ← העברת הספרייה ← "נסה שוב".',
      copy_disk_away: () => '⚠️ אחד משני הדיסקים של העתקת הספרייה לא מחובר. ההעתקה תמשיך לבד כשהוא יחובר.',
      switch_done: (p: { name?: string }) => `✅ ההחלפה הסתיימה: הספרייה רצה עכשיו מהדיסק החדש ("${p.name ?? ''}").`,
      switch_back: () => '⚠️ ההחלפה לדיסק החדש נעצרה, והכל חזר לעבוד מהדיסק הישן. הפרטים בהגדרות ← העברת הספרייה.',
      quiet_stopped: (p: { disks?: string; none?: boolean; by?: string }) => {
        // A short break: the time by which everything must run again, in every variant.
        const by = p.by ? ` צריך להפעיל הכל מחדש עד ${p.by} לכל המאוחר.` : '';
        return p.disks
          ? `🔌 הכל עצור, אבל ה-Mac לא הוציא את: ${p.disks}. לפני שמנתקים אותם צריך להוציא אותם ב-Finder. אחרי שמחברים חזרה: הגדרות ← הדממת הכל ← "הפעל הכל מחדש".${by}`
          : p.none
            ? `🔌 הכל עצור, אבל שום דיסק לא הוצא. לפני שמנתקים דיסק צריך להוציא אותו ב-Finder. אחרי שמחברים חזרה: הגדרות ← הדממת הכל ← "הפעל הכל מחדש".${by}`
            : p.by
              ? `🔌 הפסקה קצרה: הכל עצור והדיסקים הוצאו, אפשר לנתק אותם. צריך להפעיל הכל מחדש עד ${p.by} לכל המאוחר: הגדרות ← הדממת הכל ← "הפעל הכל מחדש".`
              : '🔌 הכל עצור ודיסקי הספרייה הוצאו: אפשר לנתק אותם. אחרי שמחברים חזרה: הגדרות ← הדממת הכל ← "הפעל הכל מחדש".';
      },
      quiet_started: () => '✅ הכל פועל שוב.',
    },
    quietRemind: (by: string) => `⏰ הפסקה קצרה: הכל עדיין עצור. צריך להפעיל הכל מחדש עד ${by}.`,
    quietLate: (by: string, starting?: boolean) =>
      `⚠️ עבר הזמן של ההפסקה הקצרה (${by}). שום דבר לא משותף באתר הפרטי, והאתר עלול לרשום "פגע וברח". ` +
      (starting ? '"הפעל הכל מחדש" נלחץ, אבל המנועים עוד לא עלו. מה מעכב אותם כתוב בהגדרות ← הדממת הכל.' : 'חבר את הדיסקים ולחץ עכשיו: הגדרות ← הדממת הכל ← "הפעל הכל מחדש".'),
    by: { today: 'היום {t}', tomorrow: 'מחר {t}', yesterday: 'אתמול {t}', day: '{d} {t}', date: '{d} {t}' },
    /** How long is left, by the Mac's clock when it is sent (the owner may read it in another time zone). */
    left: { hours: (n: number) => `(בעוד כ-${n} שעות)`, hour: '(בעוד כשעה)', less: '(בעוד פחות משעה)' },
    notStarted: (why: string, fromWait?: boolean, wasPaused?: boolean) =>
      `↩️ ההפסקה הקצרה לא התחילה: ${why} ${fromWait ? 'ההדממה ממשיכה לחכות כרגיל.' : wasPaused ? 'שום דבר לא נעצר, וההורדות נשארות מושהות, כמו שהיו.' : 'שום דבר לא נעצר, וההורדות ממשיכות.'}`,
    /** A name in a Hebrew line, isolated left to right (or its period jumps). */
    name: (n: string) => `\u2068${n}\u2069`,
  },
  en: {
    downloaded: '🎬 Downloaded and ready to watch',
    episode: '📺 New episode ready',
    diskLow: (free: string) => `⚠️ Low disk space: ${free} left. Automatic downloads stop below 200 GB.`,
    diskLowOn: (name: string, free: string, stop: string) => `⚠️ Low space on "${name}", the disk new items go to: ${free} left. Automatic downloads stop below ${stop}.`,
    diskSign: {
      media: (p: SignWords) => `⚠️ The Mac reported that a place on the disk "${p.disk}" could not be read or written (${p.date}). CineHarbor changed nothing. What it means and what to do: on CineHarbor's Home screen.`,
      damage: (p: SignWords) => `⚠️ The Mac reported damage in the list of files and folders of the disk "${p.disk}" (${p.date}). CineHarbor changed nothing. What it means and what to do: on CineHarbor's Home screen.`,
      damageEither: (p: SignWords) => `⚠️ The Mac reported damage in the list of files and folders of the disk "${p.disk}" or "${p.other}" (${p.date}); the two have the same name. CineHarbor changed nothing. What it means and what to do: on CineHarbor's Home screen.`,
    },
    weekly: (m: number, t: number) => `🗓 Weekly summary: ${m} movies and ${t} episodes downloaded.`,
    searchHint: 'Send me the name of a movie or show and I will search for it.',
    noResults: 'No results.',
    download: '⬇️ Download',
    follow: '⬇️ Follow',
    inLibrary: '✓ Already in library',
    added: '✅ Added — searching for the best version',
    linked: '✅ CineHarbor is connected. You will get notifications here.\n\nSend me a movie or show name to download it.',
    movie: 'Movie',
    show: 'Show',
    watchInPlex: '▶️ Watch in Plex',
    watchOnTv: '📺 Watch on TV',
    operation: {
      copy_done: (p: { to?: string }) => `💽 The library copy to "${p.to ?? ''}" is done. To move over to it: Settings → Move library → "Switch now".`,
      copy_failed: () => '⚠️ The library copy stopped because of an error. It can be carried on: Settings → Move library → "Try again".',
      copy_disk_away: () => '⚠️ One of the two disks of the library copy is not connected. The copy carries on by itself once it is back.',
      switch_done: (p: { name?: string }) => `✅ The switch is done: the library now runs from the new disk ("${p.name ?? ''}").`,
      switch_back: () => '⚠️ The switch to the new disk was stopped, and everything runs from the old disk again. Details in Settings → Move library.',
      quiet_stopped: (p: { disks?: string; none?: boolean; by?: string }) => {
        const by = p.by ? ` Start everything again by ${p.by} at the latest.` : '';
        return p.disks
          ? `🔌 Everything is stopped, but the Mac did not eject: ${p.disks}. Eject them in Finder before unplugging. Once they are plugged back in: Settings → Stop everything → "Start everything again".${by}`
          : p.none
            ? `🔌 Everything is stopped, but no disk was ejected. Eject a disk in Finder before unplugging it. Once the disks are plugged back in: Settings → Stop everything → "Start everything again".${by}`
            : p.by
              ? `🔌 Short break: everything is stopped and the disks are ejected; they can be unplugged. Start everything again by ${p.by} at the latest: Settings → Stop everything → "Start everything again".`
              : '🔌 Everything is stopped and the library disks are ejected: they can be unplugged. Once they are plugged back in: Settings → Stop everything → "Start everything again".';
      },
      quiet_started: () => '✅ Everything is running again.',
    },
    quietRemind: (by: string) => `⏰ Short break: everything is still stopped. Start everything again by ${by}.`,
    quietLate: (by: string, starting?: boolean) =>
      `⚠️ The short break's time has passed (${by}). Nothing is shared with the private site, and the site may count a hit-and-run. ` +
      (starting ? '"Start everything again" was pressed, but the engines are not up yet. What holds them is in Settings → Stop everything.' : 'Plug the disks in and press now: Settings → Stop everything → "Start everything again".'),
    by: { today: '{t} today', tomorrow: '{t} tomorrow', yesterday: '{t} yesterday', day: '{d} {t}', date: '{d} {t}' },
    left: { hours: (n: number) => `(in about ${n} hours)`, hour: '(in about an hour)', less: '(in less than an hour)' },
    notStarted: (why: string, fromWait?: boolean, wasPaused?: boolean) =>
      `↩️ The short break did not start: ${why} ${fromWait ? 'The stop goes on waiting as before.' : wasPaused ? 'Nothing was stopped, and downloads stay paused, as they were.' : 'Nothing was stopped, and downloads carry on.'}`,
    name: (n: string) => n,
  },
};
const T = siteWords(SHARED, (w) => w.notifier);
/** The table above with the sites' words, for the test that keeps Core's words the same while they are split. */
export { T as notifierWords };

/**
 * Why a short break did not start, the card's very sentences (web/src/i18n `quiet.short.why`; a test keeps the two copies
 * equal). `other`: a reason this version cannot say.
 */
export const notStartedWhy: Record<Lang, Record<string, string>> = siteWords<Record<Lang, Record<string, string>>>({
  he: {
    time_changed: 'הזמן השתנה: עכשיו צריך להפעיל הכל מחדש עד {{by}}. אפשר ללחוץ שוב.',
    tight: 'נשארו פחות משעתיים עד שצריך להפעיל הכל מחדש.',
    unreadable: 'לא הצלחתי לקרוא את רשימת הטורנטים במשך 10 דקות.',
    busy: 'העברה או ארגון מדיה התחילו בינתיים ולא הסתיימו בזמן.',
    unknown: 'אי אפשר לדעת כמה זמן {{name}} יכול לחכות.',
    site: 'אין קשר לאתר הפרטי כרגע, אז אי אפשר לדעת עד מתי.',
    settling: 'תוכנת ההורדות עדיין בודקת את הקבצים של {{name}}.',
    mending: 'תוכנת ההורדות משלימה חלק חסר של {{name}}.',
    other: 'לא הצלחתי להתחיל אותה. נסה שוב בעוד כמה דקות.',
  },
  en: {
    time_changed: 'The time changed: now it is by {{by}}. You can press again.',
    tight: 'Less than two hours were left before everything must start again.',
    unreadable: 'I could not read the list of torrents for 10 minutes.',
    busy: 'A move or Organize began meanwhile and did not end in time.',
    unknown: 'There is no telling how long {{name}} can wait.',
    site: 'The private site cannot be reached right now, so the time cannot be told.',
    settling: 'The download program is still checking the files of {{name}}.',
    mending: 'The download program is completing a missing part of {{name}}.',
    other: 'I could not start it. Try again in a few minutes.',
  },
}, (w) => w.notStartedWhy);

const HOUR_MS = 3_600_000;
const pad2 = (n: number) => String(n).padStart(2, '0');
/** Midnight of a day on the Mac's clock, to count days by the calendar. */
const dayOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/**
 * A short break's time in words, on the Mac's clock: the hour and minute Core gives (on the half hour already, so the
 * card, the question and every message say the same time). A day word: today, tomorrow, a weekday, a date.
 */
export function byWords(at: number, now: number, lang: Lang): string {
  // Core gives the time on the half hour already (startAgainBy): said as it is, never moved.
  const d = new Date(at);
  const t = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const w = T[lang].by;
  const days = Math.round((dayOf(d) - dayOf(new Date(now))) / 86_400_000);
  const locale = lang === 'he' ? 'he-IL' : 'en-US';
  // Functions as replacements: what is put in is said as it is (a string replacement reads "$&" and "$'" as patterns).
  const fill = (s: string, day = '') => s.replace('{t}', () => t).replace('{d}', () => day);
  if (days === 0) return fill(w.today);
  if (days === 1) return fill(w.tomorrow);
  if (days === -1) return fill(w.yesterday);
  if (days > 1 && days <= 6) return fill(w.day, new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(d));
  return fill(w.date, new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long' }).format(d));
}

/**
 * How long is left until `at`, in words, by the Mac's clock now: whole hours, the next one within ten minutes below it
 * (2 h 50 min is "about 3 hours": never more than ten minutes over what is left), otherwise rounded down; "about an hour"
 * under that for two hours, "less than an hour" under 45 minutes.
 */
export function leftWords(at: number, now: number, lang: Lang): string {
  const ms = at - now;
  const w = T[lang].left;
  if (ms < 45 * 60_000) return w.less;
  const hours = Math.floor((ms + 10 * 60_000) / HOUR_MS);
  return hours < 2 ? w.hour : w.hours(hours);
}

/** Bytes for a person: GB, or TB from one terabyte on (also used by a private site's morning lines). */
export const fmtBytes = (b: number) => (b >= 1024 ** 4 ? `${(b / 1024 ** 4).toFixed(1)} TB` : `${Math.round(b / 1024 ** 3)} GB`);

interface LookupItem {
  title: string;
  year: number;
  overview?: string;
  tmdbId?: number;
  tvdbId?: number;
  imdbId?: string;
  id?: number;
  images?: { coverType: string; remoteUrl?: string }[];
  remotePoster?: string;
}

/**
 * Telegram notifications + a tiny bot: send a title, get results with a Download button.
 * Only the linked chat is ever answered.
 */
export class Notifier {
  private polling = false;
  private bot: TelegramBot | null = null;

  constructor(
    private db: Db,
    private secrets: SecretsStore,
    private settings: SettingsStore,
    private state: StateStore,
    private stack: StackManager,
    private log: (m: string) => void = () => {},
    private priority?: ManualPriority,
  ) {}

  private lang(): Lang {
    return this.settings.get().language === 'en' ? 'en' : 'he';
  }
  private t() {
    return T[this.lang()];
  }
  prefs(): NotifyPrefs {
    return { ...DEFAULT_NOTIFY, ...(this.state.get<Partial<NotifyPrefs>>('notify.prefs') ?? {}) };
  }
  setPrefs(p: Partial<NotifyPrefs>) {
    this.state.set('notify.prefs', { ...this.prefs(), ...p });
  }

  private client(): TelegramBot | null {
    const token = this.secrets.get().telegramToken;
    if (!token) return null;
    if (!this.bot) this.bot = new TelegramBot(token);
    return this.bot;
  }
  resetClient() {
    this.bot = null;
  }
  chatId(): number | null {
    const id = this.secrets.get().telegramChatId;
    return id ? Number(id) : null;
  }
  linked() {
    return !!this.client() && this.chatId() != null;
  }

  async send(text: string, photo?: string | null, keyboard?: InlineKeyboard) {
    const bot = this.client();
    const chat = this.chatId();
    if (!bot || chat == null) return;
    await (photo !== undefined ? bot.sendPhoto(chat, photo, text, keyboard) : bot.sendMessage(chat, text, keyboard)).catch((e) => this.log(`Telegram send failed: ${e}`));
  }

  // ---------- events ----------

  async onImports(events: ImportEvent[]) {
    const weekKey = `notify.week.${weekId()}`;
    const counts = this.state.get<{ movies: number; episodes: number }>(weekKey) ?? { movies: 0, episodes: 0 };
    for (const e of events) e.kind === 'movie' ? counts.movies++ : counts.episodes++;
    this.state.set(weekKey, counts);
    if (!this.prefs().downloaded) return;
    const t = this.t();
    // Several episodes of one show at once → one message.
    const groups = new Map<string, ImportEvent[]>();
    for (const e of events) groups.set(`${e.kind}:${e.title}`, [...(groups.get(`${e.kind}:${e.title}`) ?? []), e]);
    for (const list of groups.values()) {
      const e = list[0];
      const r = imdbRating(this.db, e.imdbId);
      const lines = [
        `<b>${e.kind === 'movie' ? t.downloaded : t.episode}</b>`,
        `<b>${escapeHtml(e.title)}</b>${e.year ? ` (${e.year})` : ''}`,
        ...list.filter((x) => x.episode).map((x) => escapeHtml(x.episode!)),
        [e.quality, r ? `IMDb ${r.rating.toFixed(1)}` : null].filter(Boolean).join(' · '),
      ];
      const link = await this.plexWatchLink(e, list).catch(() => null);
      const rows = link ? [[{ text: t.watchInPlex, url: link.url }], ...(link.tv ? [[{ text: t.watchOnTv, url: link.tv }]] : [])] : undefined;
      await this.send(lines.join('\n'), e.poster, rows);
    }
  }

  /**
   * Plex Web link for a new arrival (opens the Plex app on a phone that has it). Plex needs a moment
   * to scan the new file, so it is looked up for up to 5 minutes; without it the message goes as is.
   */
  private async plexWatchLink(e: ImportEvent, list: ImportEvent[]): Promise<{ url: string; tv: string | null } | null> {
    const token = this.secrets.get().plexToken;
    if (!token) return null;
    const { PlexClient, plexLink } = await import('../plex/plex.ts');
    const plex = new PlexClient(token, this.secrets.get().plexClientId ?? 'cineharbor');
    const ep = list.map((x) => x.episode?.match(/^S(\d+)E(\d+)/)).find(Boolean);
    const q = {
      kind: e.kind === 'movie' ? ('movie' as const) : ('episode' as const),
      imdb: e.imdbId ?? undefined,
      tmdb: e.tmdbId ? String(e.tmdbId) : undefined,
      tvdb: e.tvdbId ? String(e.tvdbId) : undefined,
      season: ep ? Number(ep[1]) : undefined,
      episode: ep ? Number(ep[2]) : undefined,
      title: e.title,
      year: e.year ?? undefined,
    };
    // Telegram only accepts http(s) buttons: through the home address, the page opens the app.
    const { plexOpenUrl } = await import('../plex/openpage.ts');
    const domain = this.state.get<string>('remote.domain') ?? process.env.CINEHARBOR_DOMAIN ?? null;
    const remote = !!domain && !!this.secrets.get().tunnelToken;
    if (!remote) this.log(`Watch in Plex: home address not used (domain ${domain ? 'set' : 'missing'}, tunnel ${this.secrets.get().tunnelToken ? 'set' : 'missing'}) — the button opens Plex in the browser`);
    for (let i = 0; i < 10; i++) {
      const link = await plexLink(plex, q).catch(() => null);
      // "Watch on TV": a page on the home address that lists the TVs (it needs the home address too).
      if (link?.web) return { url: remote ? plexOpenUrl(`https://home.${domain}`, link) : link.web, tv: remote ? `https://home.${domain}/watch/${link.key}` : null };
      await new Promise((r) => setTimeout(r, 30_000));
    }
    return null;
  }

  /** A library copy, the disk switch or "Stop everything" reached a moment worth a message. */
  async onOperation(event: OperationEvent, params: { to?: string; name?: string; disks?: string; none?: boolean; by?: number } = {}, now = Date.now()) {
    if (!this.prefs().operations) return;
    const by = typeof params.by === 'number' ? byWords(params.by, now, this.lang()) : undefined;
    // A short break's stop message ends with how long is left (the Mac's clock may not be the owner's).
    const left = typeof params.by === 'number' && event === 'quiet_stopped' ? ` ${leftWords(params.by, now, this.lang())}` : '';
    await this.send(escapeHtml(this.t().operation[event]({ ...params, by }) + left));
  }

  /** A reminder of a short break can reach the owner: Telegram linked, and operation or problem messages on. */
  canRemind(): boolean {
    const p = this.prefs();
    return this.linked() && (p.operations || p.problems);
  }

  /**
   * A short break's reminder (`r3`, `r1`: before its time; `late…`: after it; `starting`: the start was pressed but the
   * engines are not up). Says whether it went out: Stop everything marks it only then, and tries again otherwise.
   */
  async onQuietReminder(key: string, p: { by: number; starting?: boolean }, now = Date.now()): Promise<'sent' | 'off' | 'failed'> {
    if (!this.canRemind()) return 'off';
    const t = this.t();
    const by = byWords(p.by, now, this.lang());
    const text = key.startsWith('late') ? t.quietLate(by, p.starting) : `${t.quietRemind(by)} ${leftWords(p.by, now, this.lang())}`;
    return this.sendOut(text);
  }

  /**
   * A short break did not start (`code`, as Core turned it back; `fromWait`: back to the ordinary wait): said once, as an
   * operation message, with the card's own reason. Says whether it went out (marked only then, tried again otherwise).
   */
  async onShortNotStarted(p: { code: string; by?: number; name?: string; fromWait?: boolean; wasPaused?: boolean }, now = Date.now()): Promise<'sent' | 'off' | 'failed'> {
    if (!this.linked() || !this.prefs().operations) return 'off';
    const lang = this.lang();
    const words = notStartedWhy[lang];
    const template = p.code === 'time_changed' && typeof p.by !== 'number' ? words.other : (p.code === 'unknown' || p.code === 'settling' || p.code === 'mending') && !p.name ? words.other : (words[p.code] ?? words.other);
    // Functions as replacements: a name holding "$&" or "$'" is said as it is.
    const by = typeof p.by === 'number' ? byWords(p.by, now, lang) : '';
    const name = this.t().name(p.name ?? '');
    const why = template.replace('{{by}}', () => by).replace('{{name}}', () => name);
    return this.sendOut(this.t().notStarted(why, p.fromWait, p.wasPaused));
  }

  /** One message, awaited: 'sent', or 'off' / 'failed'. */
  private async sendOut(text: string): Promise<'sent' | 'off' | 'failed'> {
    const bot = this.client();
    const chat = this.chatId();
    if (!bot || chat == null) return 'off';
    try {
      await bot.sendMessage(chat, escapeHtml(text));
      return 'sent';
    } catch (e) {
      this.log(`Telegram send failed: ${e}`);
      return 'failed';
    }
  }

  /**
   * One of the two certain disk signs (system/disksigns.ts), once. 'off': the "Problems" switch is off or Telegram is
   * not linked (never sent later). 'unsure': the send ran out of its time, so Telegram may have it (counted as sent:
   * never twice). 'failed': nothing reached Telegram, or it refused (tried again at the next turn).
   */
  async onDiskSign(p: { sign: 'media' | 'damage' | 'damageEither'; disk: string; other?: string; at: number }): Promise<'sent' | 'unsure' | 'off' | 'failed'> {
    if (!this.linked() || !this.prefs().problems) return 'off';
    const bot = this.client();
    const chat = this.chatId();
    if (!bot || chat == null) return 'off';
    const lang = this.lang();
    // The names in one direction inside the Hebrew sentence; the whole text escaped once, as it goes out.
    const iso = (n: string) => `\u2068${n}\u2069`;
    const date = iso(new Date(p.at).toLocaleDateString(lang === 'en' ? 'en-GB' : 'he-IL', { day: 'numeric', month: 'long' }));
    const text = T[lang].diskSign[p.sign]({ disk: iso(p.disk), other: iso(p.other ?? ''), date });
    try {
      await bot.sendMessage(chat, escapeHtml(text));
      return 'sent';
    } catch (e) {
      this.log(`Telegram send failed: ${e}`);
      return (e as { name?: string } | null)?.name === 'TimeoutError' ? 'unsure' : 'failed';
    }
  }

  async onDiskLow(freeBytes: number, disk?: { name: string; stopBelow: number }) {
    if (!this.prefs().problems) return;
    await this.send(disk ? this.t().diskLowOn(escapeHtml(disk.name), fmtBytes(freeBytes), fmtBytes(disk.stopBelow)) : this.t().diskLow(fmtBytes(freeBytes)));
  }

  async weeklySummary() {
    if (!this.prefs().weekly) return;
    const prev = this.state.get<{ movies: number; episodes: number }>(`notify.week.${weekId(-7)}`) ?? { movies: 0, episodes: 0 };
    await this.send(this.t().weekly(prev.movies, prev.episodes));
  }

  /** Daily morning summary: what arrived overnight, what is downloading, a private site's account, disk, problems. */
  async morningSummary() {
    if (!this.prefs().morning) return;
    const he = this.lang() === 'he';
    const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
    const e = this.stack.engines();
    type H = { series?: { title?: string }; episode?: { seasonNumber?: number; episodeNumber?: number }; movie?: { title?: string; year?: number } };
    const [tv, mv, q1, q2] = await Promise.all([
      e.sonarr.get<H[]>(`/history/since?date=${encodeURIComponent(since)}&eventType=downloadFolderImported&includeSeries=true&includeEpisode=true`).catch(() => [] as H[]),
      e.radarr.get<H[]>(`/history/since?date=${encodeURIComponent(since)}&eventType=downloadFolderImported&includeMovie=true`).catch(() => [] as H[]),
      e.sonarr.get<{ totalRecords: number }>('/queue?pageSize=1').catch(() => ({ totalRecords: 0 })),
      e.radarr.get<{ totalRecords: number }>('/queue?pageSize=1').catch(() => ({ totalRecords: 0 })),
    ]);
    const pad = (n?: number) => String(n ?? 0).padStart(2, '0');
    const arrived = [
      ...mv.map((h) => `🎬 ${h.movie?.title ?? '?'}${h.movie?.year ? ` (${h.movie.year})` : ''}`),
      ...tv.map((h) => `📺 ${h.series?.title ?? '?'} S${pad(h.episode?.seasonNumber)}E${pad(h.episode?.episodeNumber)}`),
    ];
    const lines: string[] = [he ? '☀️ בוקר טוב — סיכום CineHarbor' : '☀️ Good morning — CineHarbor summary'];
    lines.push(arrived.length ? `${he ? 'הגיע ב-24 השעות האחרונות' : 'Arrived in the last 24 hours'} (${arrived.length}):\n${arrived.slice(0, 12).join('\n')}${arrived.length > 12 ? '\n…' : ''}` : he ? 'לא הגיע שום דבר חדש ב-24 השעות האחרונות.' : 'Nothing new in the last 24 hours.');
    lines.push(he ? `בתור: ${q1.totalRecords + q2.totalRecords}` : `In the queue: ${q1.totalRecords + q2.totalRecords}`);
    // Each installed private site's own lines (its ratio, its helpers), here where the site's were before the split.
    for (const site of sites()) if (site.morning) lines.push(...(await site.morning(this.state, he)));
    const root = this.settings.get().libraryRoot;
    if (root) {
      const { freeBytes, diskGrowth, diskSamples } = await import('../system/space.ts');
      const free = freeBytes(root);
      if (free != null) lines.push(`${he ? 'פנוי בדיסק' : 'Disk free'}: ${fmtBytes(free)}`);
      const g = diskGrowth(diskSamples(this.state));
      if (g) {
        const days = g.spanDays >= 6.5 ? (he ? 'בשבוע האחרון' : 'over the last week') : he ? `ב-${g.spanDays.toFixed(1)} הימים האחרונים` : `over the last ${g.spanDays.toFixed(1)} days`;
        if (g.perDay > 0)
          lines.push(
            he
              ? `📈 הספרייה גדלה בממוצע ב-${fmtBytes(g.perDay)} ביום ${days} — בקצב הזה המקום יספיק לעוד כ-${Math.round(g.daysLeft ?? 0)} ימים`
              : `📈 The library grew ${fmtBytes(g.perDay)} a day on average ${days} — at this pace the space lasts about ${Math.round(g.daysLeft ?? 0)} more days`,
          );
        else lines.push(he ? `📉 הספרייה לא גדלה ${days} (התפנו ${fmtBytes(-g.perDay)} ביום)` : `📉 The library did not grow ${days} (${fmtBytes(-g.perDay)} a day freed)`);
      }
    }
    // What CineHarbor fixed by itself since yesterday morning.
    const { fixesSince } = await import('../system/autofix.ts');
    const fixes = fixesSince(this.state, Date.now() - 24 * 3_600_000);
    const names: Record<string, [string, string]> = {
      fake: ['הורדות מזויפות הוחלפו', 'fake downloads replaced'],
      dead: ['הורדות תקועות הוחלפו', 'dead downloads replaced'],
      leftover: ['שאריות נוקו', 'leftovers cleaned up'],
      notBetter: ['הורדות מיותרות נמחקו', 'unneeded downloads deleted'],
      fileName: ['בעיות קבצים תוקנו', 'file problems fixed'],
      engines: ['הפעלות מחדש של המנועים', 'engine restarts'],
      // What the installed private sites fixed by themselves (a site's own fixes, in its words).
      ...Object.assign({}, ...sites().map((s) => s.words?.fixes ?? {})),
    };
    const fixLines = Object.entries(fixes).map(([k, n]) => `• ${n} ${names[k]?.[he ? 0 : 1] ?? k}`);
    if (fixLines.length) lines.push(`${he ? '🔧 תוקן אוטומטית' : '🔧 Fixed automatically'}:\n${fixLines.join('\n')}`);
    const { buildHealth, telegramProblems } = await import('../system/health.ts');
    const problems = telegramProblems(await buildHealth({ stack: this.stack, settings: this.settings, secrets: this.secrets, state: this.state }).catch(() => []));
    lines.push(problems.length ? `⚠️ ${he ? `${problems.length} דברים דורשים תשומת לב — מסך הבית ב-CineHarbor` : `${problems.length} things need attention — see Home in CineHarbor`}` : he ? '✓ הכל עובד' : '✓ Everything works');
    await this.send(lines.join('\n\n'));
  }

  // ---------- linking ----------

  /** Waits for any message to the bot and links that chat. Returns the chat name when linked. */
  async waitForLink(): Promise<string | null> {
    const bot = this.client();
    if (!bot) return null;
    const updates = await bot.getUpdates(0, 1);
    const msg = [...updates].reverse().find((u) => u.message)?.message;
    if (!msg) return null;
    this.secrets.set({ telegramChatId: String(msg.chat.id) });
    this.state.set('telegram.offset', Math.max(...updates.map((u) => u.update_id)) + 1);
    await bot.sendMessage(msg.chat.id, this.t().linked).catch(() => {});
    return msg.chat.first_name ?? msg.chat.username ?? String(msg.chat.id);
  }

  // ---------- bot ----------

  private async lookup(q: string): Promise<{ kind: 'movie' | 'tv'; item: LookupItem }[]> {
    const e = this.stack.engines();
    const term = encodeURIComponent(q);
    const [m, s] = await Promise.all([
      e.radarr.get<LookupItem[]>(`/movie/lookup?term=${term}`).catch(() => []),
      e.sonarr.get<LookupItem[]>(`/series/lookup?term=${term}`).catch(() => []),
    ]);
    return [...m.slice(0, 3).map((item) => ({ kind: 'movie' as const, item })), ...s.slice(0, 2).map((item) => ({ kind: 'tv' as const, item }))];
  }

  async handle(u: TgUpdate) {
    const bot = this.client();
    const chat = this.chatId();
    if (!bot || chat == null) return;
    const t = this.t();
    if (u.callback_query) {
      const cq = u.callback_query;
      if (cq.message?.chat.id !== chat) return bot.answerCallback(cq.id);
      const [action, kind, id] = (cq.data ?? '').split(':');
      if (action !== 'dl' || !['m', 't'].includes(kind) || !Number(id)) return bot.answerCallback(cq.id);
      try {
        if (kind === 'm') this.priority?.request('movie', [(await addMovie(this.stack.engines(), Number(id), 'telegram')).id]);
        if (kind === 't') this.priority?.request('series', [(await addShow(this.stack.engines(), Number(id), 'latestSeason', 'telegram')).id]);
        await bot.answerCallback(cq.id, t.added);
        if (cq.message) await bot.editKeyboard(chat, cq.message.message_id, [[{ text: t.inLibrary, callback_data: 'noop' }]]);
      } catch (err) {
        await bot.answerCallback(cq.id, String(err).slice(0, 180));
      }
      return;
    }
    const msg = u.message;
    if (!msg || msg.chat.id !== chat || !msg.text) return;
    const text = msg.text.trim();
    if (!text || text.startsWith('/')) return bot.sendMessage(chat, t.searchHint);
    const results = await this.lookup(text);
    if (!results.length) return bot.sendMessage(chat, t.noResults);
    for (const { kind, item } of results) {
      const r = imdbRating(this.db, item.imdbId);
      const caption = [
        `<b>${escapeHtml(item.title)}</b> (${item.year || '?'}) · ${kind === 'movie' ? t.movie : t.show}`,
        r ? `IMDb ${r.rating.toFixed(1)} (${r.votes.toLocaleString()})` : '',
        escapeHtml((item.overview ?? '').slice(0, 300)),
      ]
        .filter(Boolean)
        .join('\n');
      const keyboard: InlineKeyboard = item.id
        ? [[{ text: t.inLibrary, callback_data: 'noop' }]]
        : [[{ text: kind === 'movie' ? t.download : t.follow, callback_data: kind === 'movie' ? `dl:m:${item.tmdbId}` : `dl:t:${item.tvdbId}` }]];
      const poster = item.images?.find((i) => i.coverType === 'poster')?.remoteUrl ?? item.remotePoster ?? null;
      await bot.sendPhoto(chat, poster, caption, keyboard).catch(() => {});
    }
  }

  /** Long-polls Telegram for messages while a chat is linked. */
  start() {
    let stopped = false;
    const loop = async () => {
      while (!stopped) {
        const bot = this.client();
        if (!bot || this.chatId() == null) {
          await new Promise((r) => setTimeout(r, 15_000));
          continue;
        }
        try {
          const offset = this.state.get<number>('telegram.offset') ?? 0;
          const updates = await bot.getUpdates(offset, 25);
          for (const u of updates) {
            this.state.set('telegram.offset', u.update_id + 1);
            await this.handle(u).catch((e) => this.log(`Telegram: ${e}`));
          }
        } catch {
          await new Promise((r) => setTimeout(r, 10_000));
        }
      }
    };
    void loop();
    // Weekly summary: Sunday morning (local time), once per week.
    const weekly = setInterval(() => {
      const d = new Date();
      const key = `notify.weeklySent.${weekId()}`;
      if (d.getDay() === 0 && d.getHours() >= 10 && !this.state.get(key)) {
        this.state.set(key, true);
        void this.weeklySummary();
      }
      // Morning summary: every day after 08:00 local time, once.
      const day = d.toISOString().slice(0, 10);
      if (d.getHours() >= 8 && !this.state.get(`notify.morningSent.${day}`)) {
        this.state.set(`notify.morningSent.${day}`, true);
        void this.morningSummary().catch(() => {});
      }
    }, 15 * 60_000);
    return () => {
      stopped = true;
      clearInterval(weekly);
    };
  }
}

/** ISO-ish week id, e.g. "2026-W45" (optionally offset by days). */
export function weekId(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  const start = new Date(d.getFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - start.getTime()) / 86_400_000 + start.getDay() + 1) / 7);
  return `${d.getFullYear()}-W${String(week).padStart(2, '0')}`;
}
