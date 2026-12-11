/**
 * A name not taken in a folder, as the Finder gives one: "X (2001)", then "X (2001) 2", "X (2001) 3", …; for a file
 * the number goes before its extension ("x 2.mkv"). Moves into the Trash or a holding folder took "<ms>-name" when the
 * name was taken: two in one millisecond got the same name, and a folder's move failed while a file's renamed over
 * the other file, which was lost (2 December 2026). The caller checks and moves with no wait in between (both are
 * synchronous), so nothing of Core's can take the name meanwhile.
 */
import fs from 'node:fs';
import path from 'node:path';

export function freeName(dir: string, name: string, isFile: boolean): string {
  const ext = isFile ? path.extname(name) : '';
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let n = 1; n <= 1000; n++) {
    const target = path.join(dir, n === 1 ? name : `${stem} ${n}${ext}`);
    if (!fs.existsSync(target)) return target;
  }
  throw new Error('no free name in the folder');
}
