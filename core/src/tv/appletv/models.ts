/**
 * Which Apple TV is which: the identifier a box says on the network ("AppleTV14,1") to its plain name, its year,
 * and whether its chip decodes AV1 in hardware. Only the report reads this.
 *
 * Nothing here was read from a real Apple TV. Each row says where it comes from and how sure it is; a row that is
 * `medium` is printed with "(not certain)". An identifier that is not here is printed as the box said it, with
 * "not known", so the owner's report shows which row to add.
 *
 * "No" does not mean Plex will convert AV1 for the box (an app can decode it in software), and "yes" does not
 * mean Plex's app uses the decoder: the table says what the box could do, not what it does.
 * (docs/STATE-MACHINES.md holds the same table; a test keeps the two in step.)
 */
export interface AppleTvModel {
  name: string;
  year: number;
  /** A decoder for AV1 in the chip itself. */
  av1: boolean;
  /** `medium`: the identifier is not confirmed by a box or by Apple yet. */
  sure: 'high' | 'medium';
}

// AV1, for every row but the last: Apple first named a dedicated AV1 decoder for the A17 Pro (the iPhone 15 Pro's
// announcement, September 2023); the chips before it (A8, A10X, A12, A15) have none.
// Identifiers, for every row but the last: the table of the open project pyatv (pyatv/support/device_info.py).
export const APPLE_TV_MODELS: Record<string, AppleTvModel> = {
  // A8. Sold at first as "Apple TV (4th generation)".
  'AppleTV5,3': { name: 'Apple TV HD', year: 2015, av1: false, sure: 'high' },
  // A10X Fusion.
  'AppleTV6,2': { name: 'Apple TV 4K (1st generation)', year: 2017, av1: false, sure: 'high' },
  // A12 Bionic.
  'AppleTV11,1': { name: 'Apple TV 4K (2nd generation)', year: 2021, av1: false, sure: 'high' },
  // A15 Bionic. The Wi-Fi model and the Wi-Fi + Ethernet model are believed to share this identifier (not
  // confirmed; it changes nothing here, both have the same chip).
  'AppleTV14,1': { name: 'Apple TV 4K (3rd generation)', year: 2022, av1: false, sure: 'high' },
  // A19. AV1: Apple's own announcement of October 2026 ("The A19 chip also includes a new, dedicated AV1
  // decoder", apple.com/newsroom/2026/10/apple-unveils-the-new-apple-tv-4k/), sure. The identifier is NOT sure:
  // it was taken from reports of Apple's code before the launch (apfelpatient.de, "apple-tv-4k-code-a19-
  // modellkennung"), and everymac.com still listed the model's identifier as pending. Until a report shows a
  // box saying it, the row is printed with "(not certain)".
  'AppleTV18,1': { name: 'Apple TV 4K (4th generation)', year: 2026, av1: true, sure: 'medium' },
};

/** The row of an identifier, or null: the table does not hold it. */
export function appleTvModel(id: string): AppleTvModel | null {
  return Object.hasOwn(APPLE_TV_MODELS, id) ? APPLE_TV_MODELS[id] : null;
}
