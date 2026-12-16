import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// The SDK launches detached Bodies. Isolate before even importing it, including
// when npm test is run from a working World with an active native session.
test('real Keiyaku wakes the addressed Akuma once per directed activity', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'square-wake-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const witness = fileURLToPath(new URL('./support/keiyaku-wake.mjs', import.meta.url));
  await promisify(execFile)(process.execPath, [witness], {
    cwd: root, timeout: 180_000,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
      TMPDIR: root, TEMP: root, TMP: root, PI_CODING_AGENT_DIR: path.join(root, 'pi'),
      KEIYAKU_HOME: path.join(root, '.keiyaku'), SQUARE_DELIVERY: path.join(root, 'delivery.sqlite'),
    },
  });
});
