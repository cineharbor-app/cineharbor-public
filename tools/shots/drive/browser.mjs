// One browser for all the driving test files of a run: `npm run shots:drive` loads every file into one process
// (index.js), and the machine runs one browser at a time. The first file to ask launches it; the last to give it
// back closes it.
let shared = null;
let users = 0;

/** The run's browser (launched by the first caller). */
export function openBrowser(playwright) {
  users++;
  shared ??= playwright.chromium.launch();
  return shared;
}

/** Given back by each caller once; the last one closes it. */
export async function closeBrowser() {
  if (users === 0 || --users > 0 || !shared) return;
  const browser = await shared;
  shared = null;
  await browser.close();
}
