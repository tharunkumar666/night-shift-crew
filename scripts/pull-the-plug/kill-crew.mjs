// Pull-the-plug test only: waits until Tirion is working on a fix, then kills the crew with no warning.
// It only looks in the test's own state folder, so it cannot stop a normal run.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const state = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.state', 'pull-the-plug');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const readPid = (name) => {
  try { return JSON.parse(readFileSync(join(state, name), 'utf8')).pid; } catch { return undefined; }
};

console.log('Waiting for Tirion to start the fix...');
const deadline = Date.now() + 5 * 60_000;
while (readPid('tirion-process.json') === undefined) {
  if (Date.now() > deadline) { console.log('Tirion never started. Nothing was killed.'); process.exit(1); }
  await sleep(200);
}
await sleep(5_000);
const pid = readPid('crew.lock');
if (pid === undefined || !existsSync(join(state, 'tirion-process.json'))) {
  console.log('The fix already finished. Nothing was killed.');
  process.exit(1);
}
process.kill(pid, 'SIGKILL');
console.log(`PLUG PULLED: crew process ${pid} was killed while Tirion was fixing.`);
