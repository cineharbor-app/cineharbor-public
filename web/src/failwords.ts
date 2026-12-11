/**
 * A failed request that was CineHarbor's own failure, in words, or null when the answer is a refusal with its own words.
 *
 * `status`: the answer's status, or null when no answer came at all (the connection failed). 500 is a fault inside
 * CineHarbor: the engine was not even asked, so "the engine refused the import" is the wrong thing to say (0.9.408
 * said it about a fault of CineHarbor's own, and the owner tried again for nothing).
 */
export function ownFailureKey(status: number | null): 'manualImport.notReached' | 'manualImport.coreFailed' | null {
  if (status == null) return 'manualImport.notReached';
  return status === 500 ? 'manualImport.coreFailed' : null;
}
