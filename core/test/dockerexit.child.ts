// Run by dockerexit.test.ts as a Core of its own: starts a docker command that does not end (a stand-in docker
// whose work runs in a child of it), then ends the way the argument says.
//   exit:   process.exit, as an update does
//   term:   SIGTERM to itself, through Core's own shutdown with a step that never ends (`endCore`)
const how = process.argv[2];
const { docker } = await import('../src/stack/docker.ts');
const { endCore } = await import('../src/system/shutdown.ts');
docker(['compose', 'up'], undefined, 60_000).catch(() => {});
await new Promise((r) => setTimeout(r, 300));
if (how === 'exit') process.exit(0);
process.on('SIGTERM', () => endCore(() => new Promise(() => {}), 500));
process.kill(process.pid, 'SIGTERM');
setInterval(() => {}, 1000);
