// `node --test tools/shots/drive/` on Node 22 loads the folder as a module, which is this file: it runs every
// driving test here (the same as `node --test 'tools/shots/drive/*.test.mjs'`).
const fs = require('node:fs');
const path = require('node:path');

for (const f of fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.mjs')).sort()) import(path.join(__dirname, f));
