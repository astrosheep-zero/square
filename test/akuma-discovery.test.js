import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Square, akumaDeliveryOwner, discover } from '../dist/index.js';
import { createSquareMcpServer } from '../dist/surfaces/mcp.js';
import { spellAction } from '../dist/surfaces/operations.js';
import { CLI, run, testEnv } from './square-cli-helpers.js';

function tempRoot(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'square-akuma-list-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  return root;
}

async function build(file, populate) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const square = await Square.build({ path: file, markdown: `Context for ${path.basename(file)}` });
  try { await populate?.(square); }
  finally { await square.close(); }
}

const pathsIn = text => [...text.matchAll(/^[●○] (.+?) · .* in the square · \d+ activit(?:y|ies)$/gm)].map(match => match[1]);
const pathsOf = result => result.items.map(item => item.path);

function cli(args, cwd, env) {
  const result = run(args, { cwd, env });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('bound CLI list works from an unrelated cwd, and its absolute path can be used explicitly', async t => {
  const root = tempRoot(t);
  const cwd = path.join(root, 'isolated-cwd');
  const world = path.join(root, `World's ${'long-'.repeat(20)}`);
  const worker = path.join(world, '.keiyaku', 'worker-v2.square');
  const env = { KEIYAKU_ACTOR_WORLD: world, KEIYAKU_ACTOR_ID: 'aku/list/1234abcd' };
  await build(worker);
  await build(path.join(cwd, 'local.square'));

  const listed = cli(['list'], cwd, env);
  const all = pathsIn(listed);
  assert.deepEqual(new Set(all), new Set(['local.square', worker]));
  assert.doesNotMatch(listed, /joined ·/);
  const selected = all.find(file => path.isAbsolute(file));
  assert.match(cli(['--location', selected, '--as', 'Explorer', 'join'], cwd, env), /you stepped into the square/);
  assert.match(cli(['list'], cwd, env), /joined · @Explorer/);

  const first = cli(['list', '--limit', '1'], cwd, env);
  assert.deepEqual(pathsIn(first), all.slice(0, 1));
  const next = first.split('\n').find(line => line.startsWith('square list '));
  assert.ok(next?.includes(' --after '), first);
  const second = cli(['list', '--limit', '1', '--after', all[0]], cwd, env);
  assert.deepEqual(pathsIn(second), all.slice(1));
  // Printed CLI actions use POSIX shell quoting; use direct argv on Windows.
  if (process.platform !== 'win32') {
    const replay = spawnSync('/bin/sh', ['-c', `exec "$0" "$1" ${next.slice('square '.length)}`, process.execPath, CLI],
      { cwd, env: testEnv(env), encoding: 'utf8' });
    assert.equal(replay.status, 0, replay.stderr);
    assert.deepEqual(pathsIn(replay.stdout), pathsIn(second));
  }
  assert.deepEqual(pathsIn(cli(['list', '--after', worker], cwd, env)), all.slice(all.indexOf(worker) + 1));

  const local = cli(['list'], world, env);
  assert.deepEqual(pathsIn(local), [path.join('.keiyaku', 'worker-v2.square')]);
  const inside = path.join(world, '.keiyaku', 'wt', 'unbound');
  await build(path.join(inside, 'local.square'));
  assert.deepEqual(pathsIn(cli(['list'], inside, { CODEX_THREAD_ID: '' })), ['local.square']);
  await build(path.join(inside, 'other.square'));
  const explicit = cli(['--owner', 'unbound:explicit', 'list', '--limit', '1'], inside, env);
  assert.deepEqual(pathsIn(explicit), ['local.square']);
  assert.ok(explicit.includes("square --owner 'unbound:explicit' list"), explicit);
});

test('CLI continuation leaves a Windows drive, spaces, and backslashes intact in --after', () => {
  const cursor = String.raw`C:\Work Trees\Project\.keiyaku\worker-v2.square`;
  assert.equal(spellAction({ operation: 'list', args: { after: cursor } }), `square list --after '${cursor}'`);
});

test('World lookup respects depth and physical boundaries, and uses the existing list reader', async t => {
  const root = tempRoot(t);
  const cwd = path.join(root, 'cwd');
  const worldRoot = path.join(root, 'world');
  const top = path.join(worldRoot, 'top.square');
  const worker = path.join(worldRoot, '.keiyaku', 'worker-v2.square');
  const outside = path.join(root, 'elsewhere', 'outside.square');
  const owner = akumaDeliveryOwner({ world: worldRoot, akuId: 'aku/reader/1234abcd' });
  const list = options => discover({ cwd }, { worldRoot, owner, ...options });

  await build(path.join(cwd, 'local.square'));
  await build(top);
  await build(worker, async square => {
    await square.join('Reader', { owner }); // intentionally no wake route in this fixture
    const author = (await square.join('Author', { owner: 'test:author' })).participant;
    await author.express('For Reader', { mentions: ['Reader'], force: true });
  });
  await build(path.join(worldRoot, '.keiyaku', 'wt', 'hidden.square'));
  await build(outside);
  fs.symlinkSync(outside, path.join(worldRoot, 'linked.square'));
  fs.symlinkSync(path.dirname(outside), path.join(worldRoot, '.square'), 'dir');

  assert.deepEqual(new Set(pathsOf(await list({ depth: 0 }))), new Set(['local.square', top]));
  const result = await list({ depth: 4 });
  assert.deepEqual(new Set(pathsOf(result)), new Set(['local.square', top, worker]));
  const item = result.items.find(item => item.path === worker);
  assert.deepEqual(item.context, ['Context for worker-v2.square']);
  assert.deepEqual(item.joined, [{ name: 'Reader', pending: 1 }]);

  const alias = path.join(root, 'world-alias');
  fs.symlinkSync(worldRoot, alias, 'dir');
  assert.deepEqual(pathsOf(await discover({ cwd: alias }, { worldRoot, depth: 0 })), ['top.square']);

  fs.unlinkSync(path.join(worldRoot, '.square'));
  const hidden = path.join(worldRoot, '.square', 'direct.square');
  await build(hidden);
  const first = await list({ limit: 1 });
  assert.equal(first.total, 4);
  assert.equal(first.remaining, 3);
  const second = await list({ after: first.next });
  assert.equal(first.next, first.items[0].path);
  assert.deepEqual(new Set([...pathsOf(first), ...pathsOf(second)]), new Set(['local.square', top, worker, hidden]));
  assert.equal(second.remaining, 0);

  assert.deepEqual(pathsOf(await list({ worldRoot: path.join(root, 'missing') })), ['local.square']);
  const reason = new Error('stop discovery');
  await assert.rejects(discover({ cwd }, { worldRoot }, { signal: AbortSignal.abort(reason) }), error => error === reason);
});

test('concurrent dedicated MCP bindings list only their own World, not the inherited or client-supplied one', async t => {
  const root = tempRoot(t);
  const cwd = path.join(root, 'shared-cwd');
  await build(path.join(cwd, 'local.square'));
  const actors = ['alpha', 'beta'].map(name => ({ world: path.join(root, name), akuId: `aku/${name}/1234abcd` }));
  const worker = actor => path.join(actor.world, '.keiyaku', 'worker-v2.square');
  for (const actor of actors) await build(worker(actor));

  async function connect(options) {
    const server = createSquareMcpServer({ cwd, ...options });
    const client = new Client({ name: 'square-discovery-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    t.after(async () => { await client.close(); await server.close(); });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return async (args = {}) => client.callTool({ name: 'list', arguments: args });
  }
  const inherited = { ...process.env, KEIYAKU_ACTOR_WORLD: actors[0].world, KEIYAKU_ACTOR_ID: actors[0].akuId };
  const calls = await Promise.all(actors.map(dedicatedActor => connect({ env: inherited, dedicatedActor })));
  const shared = await connect({ env: inherited, owner: 'test:unbound', wakeAddress: { kind: 'keiyaku', address: actors[0] } });
  const results = await Promise.all([...calls, shared].map(call => call()));
  for (const [index, result] of results.entries()) {
    assert.equal(result.isError, undefined, result.content[0].text);
    assert.deepEqual(new Set(pathsIn(result.content[0].text)),
      new Set(index < actors.length ? ['local.square', worker(actors[index])] : ['local.square']));
  }
  assert.equal((await shared({ worldRoot: actors[0].world })).isError, true);
});

test('local and World discovery share one scan budget and report a partial result', async t => {
  const root = tempRoot(t);
  const cwd = path.join(root, 'cwd');
  const worldRoot = path.join(root, 'world');
  await build(path.join(cwd, 'local.square'));
  for (let index = 0; index < 9_998; index++) fs.writeFileSync(path.join(cwd, `${index}.tmp`), '');
  const first = path.join(worldRoot, 'a.square');
  await build(first);
  await build(path.join(worldRoot, 'b.square'));
  const result = await discover({ cwd }, { worldRoot, depth: 0 });
  assert.equal(result.stopped, true);
  assert.deepEqual(new Set(pathsOf(result)), new Set(['local.square', first]));
});
