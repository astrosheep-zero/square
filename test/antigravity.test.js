import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Square } from '../dist/api/square-api.js';
import { runAntigravityHook } from '../dist/hosts/antigravity-hook.js';
import { DeliveryLedger } from '../dist/ledger/delivery-ledger.js';

const cli = fileURLToPath(new URL('../dist/square.js', import.meta.url));
const config = JSON.parse(fs.readFileSync(new URL('../plugins/antigravity/mcp_config.json', import.meta.url), 'utf8')).mcpServers.tools;
const alice = 'A1000000-0000-4000-8000-000000000001';
const bob = 'b2000000-0000-4000-8000-000000000002';
const metaKey = 'antigravity.google/conversation_id';

function sandbox(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'square-antigravity-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return { cwd, env: { PATH: process.env.PATH, HOME: cwd, SQUARE_DELIVERY: path.join(cwd, 'delivery.sqlite') } };
}

function hook(fixture, boundary, input) {
  const result = spawnSync(process.execPath, [cli, 'antigravity-hook', boundary], {
    ...fixture, input: JSON.stringify(input), encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(result.stdout, JSON.stringify(output) + '\n');
  return { output, stderr: result.stderr };
}

const normalStop = { conversationId: bob, fullyIdle: true, terminationReason: 'NO_TOOL_CALL' };

test('bundled Antigravity MCP and model hooks share exact call-local conversation ownership', async t => {
  const fixture = sandbox(t);
  const { cwd, env } = fixture;
  const location = 'test.square';
  const square = await Square.build({ path: path.join(cwd, location), markdown: 'Antigravity fixture', ledgerLocation: env.SQUARE_DELIVERY });
  await square.close();

  const client = new Client({ name: 'square-antigravity-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, ...config.args, '--owner', 'saved:cli'], cwd,
    env: { ...env, ...config.env, SQUARE_OWNER: 'saved:environment', CODEX_THREAD_ID: 'inherited-thread' },
  }));
  const call = (name, args, _meta) => client.callTool({ name, arguments: { location, ...args }, _meta });
  const invoke = async (id, name, args) => {
    const result = await call(name, args, { [metaKey]: id });
    assert.equal(result.isError, undefined, result.content[0].text);
    return result.content[0].text;
  };

  const missing = await call('join', { as: 'Missing' }, { threadId: 'pretend-fallback' });
  const malformed = await call('join', { as: 'Malformed' }, { [metaKey]: 'not-a-uuid' });
  for (const refused of [missing, malformed]) {
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /valid Antigravity conversation UUID/);
  }
  await invoke(alice, 'join', { as: 'Alice' });
  await invoke(bob, 'join', { as: 'Bob' });

  // No explicit actor name: the server must recover Bob from this call, not from either startup owner.
  await invoke(bob, 'express', { body: 'First letter for Alice', mentions: ['Alice'] });
  const pre = conversationId => hook(fixture, 'pre-invocation', { conversationId }).output;
  assert.deepEqual(pre(bob), {});
  assert.deepEqual(pre(alice.toLowerCase()), {});
  const { injectSteps } = pre(alice);
  assert.equal(injectSteps.length, 1);
  const context = injectSteps[0].systemMessage.systemMessage;
  assert.match(context, /external notification[\s\S]*First letter for Alice/);
  assert.deepEqual(pre(alice), {});
  assert.match(await invoke(alice, 'history', { search: 'First letter for Alice' }), /First letter for Alice/);

  const stop = input => hook(fixture, 'stop', input).output;
  assert.deepEqual(stop(normalStop), {});
  await invoke(alice, 'express', { body: 'Second letter for Bob', mentions: ['Bob'], force: true });
  assert.deepEqual(stop({ ...normalStop, terminationReason: 'error' }), {});
  assert.deepEqual(stop({ ...normalStop, fullyIdle: false }), {});
  const continuation = stop(normalStop);
  assert.equal(continuation.decision, 'continue');
  assert.match(continuation.reason, /external notification[\s\S]*Second letter for Bob/);
  assert.deepEqual(stop(normalStop), {});
  assert.deepEqual(pre(bob), {});
});

test('Antigravity hook emits one empty result on invalid input or failure before stdout', t => {
  const fixture = sandbox(t);
  assert.deepEqual(hook(fixture, 'pre-invocation', { conversationId: 'invalid' }).output, {});
  assert.equal(fs.existsSync(fixture.env.SQUARE_DELIVERY), false);
  fixture.env.SQUARE_DELIVERY = 'relative-secret-fixture';
  const { output, stderr } = hook(fixture, 'stop', normalStop);
  assert.deepEqual(output, {});
  assert.match(stderr, /presentation unavailable/);
  assert.doesNotMatch(stderr, /relative-secret-fixture|Delivery location|b2000000/);
});

test('an uncertain Antigravity stdout attempt is neither retried nor recorded as presented', async t => {
  const { env } = sandbox(t);
  const owner = 'antigravity:' + bob;
  const ledger = await DeliveryLedger.open({ location: env.SQUARE_DELIVERY });
  try {
    await ledger.attach({ owner, expectedGeneration: null, routes: [] });
    await ledger.post({ owner, key: ['fixture', '1'], text: 'Pending at Stop' });
    const writes = [];
    await runAntigravityHook('stop', JSON.stringify({ ...normalStop, terminationReason: 'model_stop' }), env, async text => {
      writes.push(text);
      throw new Error('stdout failed');
    });
    assert.equal(writes.length, 1);
    assert.equal(JSON.parse(writes[0]).decision, 'continue');
    assert.equal((await ledger.receipts(owner)).length, 0);
  } finally { await ledger.close(); }
});
