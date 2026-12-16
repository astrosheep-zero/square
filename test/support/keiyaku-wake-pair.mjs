// Optional, Unix-only paired witness. Observe the real processes without
// replacing the launcher, Body, provider, MCP server or transport.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const home = process.cwd();
const pidLog = join(home, 'pids');
export async function configurePair(world, entry, executable, baseURL) {
  const cli = fileURLToPath(new URL('square.js', entry));
  const observer = join(home, 'pid.mjs');
  await writeFile(observer, `import { appendFileSync } from 'node:fs';
if (process.argv[1]?.endsWith('/akuma-body.js'))
  appendFileSync(${JSON.stringify(pidLog)}, 'body ' + process.pid + ' ' + process.env.KEIYAKU_ACTOR_ID + '\\n');\n`);
  process.env.NODE_OPTIONS = `--import=${pathToFileURL(observer)}`;
  process.env.WITNESS_API_KEY = 'fixture';
  const stdio = join(home, 'stdio');
  await writeFile(stdio, `#!/bin/sh\necho "stdio $$ $PPID" >> "${pidLog}"\nexec "${process.execPath}" "${cli}" mcp-server 2>>"${home}/stdio.err"\n`, { mode: 0o700 });
  const config = {
    providers: { witness: { package: '@opencode/ai/providers/openai-compatible', env: ['WITNESS_API_KEY'],
      settings: { baseURL }, models: { 'witness-mcp': { capabilities: { tools: true, input: ['text'], output: ['text'] } } } } },
    mcp: { servers: { square: { type: 'local', command: [stdio], codemode: false } } },
  };
  await writeFile(join(world, '.keiyaku', 'settings.json'), JSON.stringify({
    plugins: { square: { package: '@astrosheep/keiyaku-plugin-square', enabled: true } },
    providers: { 'opencode-sdk': { kind: 'opencode-sdk', executable, config } },
  }, null, 2));
}

export function express(entry, file, nonce, { mentions = [], reply }) {
  const args = [fileURLToPath(new URL('square.js', entry)), '--location', file, '--owner', 'test:sender',
    '--as', 'sender', 'express', '--force', ...mentions.flatMap(name => ['--mention', name]),
    ...(reply ? ['--reply', reply] : []), nonce];
  const output = execFileSync(process.execPath, args, { encoding: 'utf8', timeout: 15000 });
  appendFileSync(join(home, 'sender.ndjson'), JSON.stringify({ args, output }) + '\n');
  return output.match(/act\/\d+/)[0];
}

export async function checkExits(seats, step, ledger, timeline) {
  const pids = (await readFile(pidLog, 'utf8')).trim().split('\n').map(line => line.split(' '));
  const signal = AbortSignal.timeout(15000);
  for (const [kind, subject, parent] of pids) {
    for (const pid of kind === 'stdio' ? [subject, parent] : [subject]) {
      for (;;) {
        try { process.kill(Number(pid), 0); }
        catch (error) { if (error.code === 'ESRCH') break; throw error; }
        await delay(100, undefined, { signal });
      }
    }
  }
  await delay(1000); // bounded quiet window, without an input or a live receiver
  const evidence = [];
  for (const { aku, name, seat, owner, count } of seats) {
    const rows = await timeline(aku);
    const bodies = pids.filter(([kind, , id]) => kind === 'body' && id === aku.id);
    // 4.6.41 starts one birth process before the Body handling the join prompt.
    assert.equal(new Set(bodies.map(row => row[1])).size, count + 1);
    if (name === 'mcp-seat') assert.equal(pids.filter(row => row[0] === 'stdio').length, count);
    assert.equal(rows.filter(row => row.kind === 'tell').length, count);
    assert.equal((await aku.status()).life, 'asleep');
    assert.deepEqual((await seat.pending()).activities, []);
    assert.deepEqual(await ledger.cards({ owner, keyPrefix: ['keiyaku'] }), []);
    assert.deepEqual(await ledger.receipts(owner), []);
    evidence.push({ name, owner, generation: seat.generation, session: await ledger.session(owner), rows });
  }
  assert.equal((await readFile(pidLog, 'utf8')).trim().split('\n').length, pids.length);
  await writeFile(join(home, `${step}.json`), JSON.stringify({ pids, evidence }, null, 2));
}
