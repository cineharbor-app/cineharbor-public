// A stand-in for the docker program that fails at once, for a test that must not reach the machine's own docker:
// its engines, if the machine runs any, and the seconds its first start can take on a busy build machine (the
// release of 0.9.236 failed once on exactly that). Imported first, before anything of src: the program is looked
// up when src/stack/docker.ts loads. A test that needs a docker that does something writes its own stand-in and
// sets CINEHARBOR_DOCKER_BIN itself (see enginesstart.test.ts).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-nodocker-')), 'docker');
fs.writeFileSync(file, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
process.env.CINEHARBOR_DOCKER_BIN = file;
// And a data folder of its own, unless the test named one: the server writes into it (the pages' kept answers, among
// others), and the machine's real CineHarbor folder is not the test's.
process.env.CINEHARBOR_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'ch-data-'));
