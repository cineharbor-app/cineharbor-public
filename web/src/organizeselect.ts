/**
 * What a tap on "Select all" ticks among the rows of one Organize tab: every row but a copy CineHarbor already
 * has. Whether such a copy is the same film in the same version cannot be told from its name, so CineHarbor
 * never ticks one (organizer.ts decide) and one tap must not either: only a tap on the row itself ticks it.
 * "Select none" still unticks every row.
 */
export function rowsSelectAllTicks<T extends { reason: string }>(rows: T[]): T[] {
  return rows.filter((r) => r.reason !== 'already_in_library');
}
