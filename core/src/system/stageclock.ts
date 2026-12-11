/**
 * The calendar of the disk placement work (each download lands on its own disk), in one place so it can be changed
 * here and nowhere else. Each proof stays as the design has it; only how long it is waited for is set here (the
 * owner wants it soon). R0 uses the baseline's three numbers; the stages' numbers are read by the releases that ship
 * those stages.
 */
export const STAGE_CLOCK = {
  /** Main's play-start baseline closes after this many days of samples (since its first counted play start)… */
  baselineDays: 3,
  /** …with at least this many counted play starts… */
  baselineStarts: 20,
  /** …and the medians of its two halves (by time) no further apart than this. Else it goes on, day by day. */
  baselineHalvesMs: 1_000,
  /**
   * Stage (a): once the canary film has imported linked, this many clean days (Nov 27, the owner opened it now: none; the
   * first look with no mark proves stage (a)).
   */
  stageACleanDays: 0,
  /** Stage (a): a canary not grabbed within this many hours goes back to Main, and the next newest wanted film is tried… */
  canaryGrabHours: 3,
  /** …up to this many films in all; then the lead decides. */
  canaryFilms: 5,
  /** The long-form binds: tries in all (a failed start falls back to the short form and uses one up). */
  bindsTries: 3,
  /**
   * The long-form binds: a try waits until this many minutes after the engines' host last came back from a silent
   * stretch (Nov 27: was 24 hours of quiet; the one-engine-at-a-time start, the download program last, is the guard now).
   */
  bindsAfterSilentMinutes: 30,
  /**
   * Stage (b) to (c), on the first disk that takes new titles (Nov 27, the owner wants every hard disk soon): this many
   * clean days (no `!!` on the stage's lines) since stage (b) turned on, with at least `stageBTitles` titles homed and as
   * many imports linked on that disk. Its play starts are still measured and said, not waited for.
   */
  stageBCleanDays: 1,
  stageBTitles: 3,
  /**
   * Stage (c): the other hard disks one at a time, at least this many days apart. The next disk waits for the one before
   * to be clean this long from its first linked import, or, while no import landed on it yet, from when it joined (its own
   * link probe proved the link already); an import onto it copied with no known cause holds the next disk.
   */
  stageCDaysApart: 1,
} as const;

export const DAY_MS = 24 * 60 * 60_000;
