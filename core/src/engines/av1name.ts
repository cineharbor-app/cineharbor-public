/**
 * Is this version in AV1, by its name ("AV1" as a word of its own)? The same test as the lists of versions use on
 * the screen (web/src/engineText.ts `isAv1`; a test keeps the two the same). A name is all an engine's list and
 * its history say about the picture's format: a version that does not say it is missed.
 */
export const isAv1 = (title: string) => /(^|[^a-z0-9])av1([^a-z0-9]|$)/i.test(title);
