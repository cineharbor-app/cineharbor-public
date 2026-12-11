/**
 * The home's TVs for "Watch on TV": LG TVs found on the network (paired once to be turned on and to
 * open Plex) plus any Plex player that is open right now, each with a name the user chooses.
 * The parts: records (list, names, pairing), identify (which player is which TV), network (this Mac's
 * address), play (playing a title on a TV), relay (following it while it plays), watcher.
 */
export * from './records.ts';
export * from './identify.ts';
export * from './network.ts';
export * from './play.ts';
export * from './relay.ts';
export * from './watcher.ts';
