import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Square } from '../dist/api/square-api.js';
import { runAntigravityHook } from '../dist/hosts/antigravity-hook.js';
import { dispatchPostedCard } from '../dist/hosts/notifications.js';
import { PaseoWakeTransport } from '../dist/hosts/paseo-delivery.js';
import { DeliveryLedger } from '../dist/ledger/delivery-ledger.js';

const cli = fileURLToPath(new URL('../dist/square.js', import.meta.url));
const config = JSON.parse(fs.readFileSync(new URL('../plugins/antigravity/mcp_config.json', import.meta.url), 'utf8')).mcpServers.tools;
const alice = 'A1000000-0000-4000-8000-000000000001';
const bob = 'b2000000-0000-4000-8000-000000000002';
const metaKey = 'antigravity.google/conversation_id';
const rootMetaKey = 'antigravity.google/root_conversation_id';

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

test('Invalid Antigravity input and ineligible stops leave the ledger untouched', t => {
  const fixture = sandbox(t);
  for (const [boundary, input] of [
    ['pre-invocation', { conversationId: 'invalid' }],
    ['stop', { ...normalStop, fullyIdle: false }],
    ['stop', { ...normalStop, terminationReason: 'error' }],
  ]) {
    assert.deepEqual(hook(fixture, boundary, input), { output: {}, stderr: '' });
    assert.equal(fs.existsSync(fixture.env.SQUARE_DELIVERY), false);
  }
});

test('Antigravity hook emits one empty result and a bounded diagnostic on failure before stdout', t => {
  const fixture = sandbox(t);
  fixture.env.SQUARE_DELIVERY = 'relative-secret-fixture';
  assert.deepEqual(hook(fixture, 'stop', normalStop), {
    output: {}, stderr: 'square-antigravity-hook: presentation unavailable\n',
  });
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

test('Antigravity MCP registers Paseo wake only for its root conversation', async t => {
  const fixture = sandbox(t);
  const { cwd, env } = fixture;
  const location = 'paseo.square';
  const square = await Square.build({ path: path.join(cwd, location), markdown: 'Paseo Antigravity', ledgerLocation: env.SQUARE_DELIVERY });
  await square.close();

  const client = new Client({ name: 'square-antigravity-paseo-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [cli, ...config.args],
    cwd,
    env: { ...env, ...config.env, PASEO_AGENT_ID: 'paseo-agy-root' },
  }));
  const call = (name, args, _meta) => client.callTool({ name, arguments: { location, ...args }, _meta });

  const rootJoin = await call('join', { as: 'Root' }, { [metaKey]: alice, [rootMetaKey]: alice });
  assert.equal(rootJoin.isError, undefined, rootJoin.content[0].text);
  const childJoin = await call('join', { as: 'Child' }, { [metaKey]: bob, [rootMetaKey]: alice });
  assert.equal(childJoin.isError, undefined, childJoin.content[0].text);
  const noRootId = 'c3000000-0000-4000-8000-000000000003';
  const missingRootJoin = await call('join', { as: 'NoRoot' }, { [metaKey]: noRootId });
  assert.equal(missingRootJoin.isError, undefined, missingRootJoin.content[0].text);

  const ledger = await DeliveryLedger.open({ location: env.SQUARE_DELIVERY });
  t.after(() => ledger.close());
  const rootOwner = `antigravity:${alice}`;
  assert.deepEqual((await ledger.session(rootOwner)).routes, [{ kind: 'paseo', address: { agentId: 'paseo-agy-root' } }]);
  assert.deepEqual((await ledger.session(`antigravity:${bob}`)).routes, []);
  assert.deepEqual((await ledger.session(`antigravity:${noRootId}`)).routes, []);
});

test('Antigravity hook attaches Paseo roots without a join and coordinates native delivery with Paseo wake', async t => {
  const fixture = sandbox(t);
  const { env } = fixture;
  env.PASEO_AGENT_ID = 'paseo-stdin-root';
  const stdinRoot = { conversationId: alice, rootConversationId: alice };
  const envRoot = { ...fixture, env: { ...env, PASEO_AGENT_ID: 'paseo-env-root', ANTIGRAVITY_ROOT_CONVERSATION_ID: ` ${bob} ` } };
  assert.deepEqual(hook(fixture, 'pre-invocation', stdinRoot).output, {});
  assert.deepEqual(hook(envRoot, 'pre-invocation', { conversationId: bob }).output, {});

  const ledger = await DeliveryLedger.open({ location: env.SQUARE_DELIVERY });
  t.after(() => ledger.close());
  const rootOwner = `antigravity:${alice}`;

  // While running, Paseo yields without reporting failure so Stop hook presents the card.
  let status = 'running';
  const sent = [];
  const transport = new PaseoWakeTransport({
    discover: async () => ({ agents: [env, envRoot.env].map(({ PASEO_AGENT_ID: id }) => ({ id, status })) }),
    waitForBoundary: async () => true,
    sendWake: async request => { sent.push(request); },
  });
  const dispatch = (owner, key) => dispatchPostedCard(ledger, owner, key, {
    transports: [transport], squareDirected: true, observeFailure: true,
  });
  await ledger.post({ owner: rootOwner, key: ['fixture', 'running'], text: 'While running' });
  assert.equal(await dispatch(rootOwner, ['fixture', 'running']), undefined);
  assert.equal(sent.length, 0);
  const stopResult = hook(fixture, 'stop', { conversationId: alice, fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }).output;
  assert.equal(stopResult.decision, 'continue');
  assert.match(stopResult.reason, /While running/);

  // While idle, Paseo wakes and claims custody so PreInvocation does not double-deliver.
  status = 'idle';
  for (const [hookFixture, input] of [[fixture, stdinRoot], [envRoot, { conversationId: bob }]]) {
    const agentId = hookFixture.env.PASEO_AGENT_ID;
    const owner = `antigravity:${input.conversationId}`;
    const session = await ledger.session(owner);
    assert.equal(session.state, 'attached');
    assert.deepEqual(session.routes, [{ kind: 'paseo', address: { agentId } }]);
    const key = ['fixture', 'idle'];
    const text = `While idle: ${input.conversationId}`;
    assert.equal((await ledger.post({ owner, key, text })).status, 'posted');
    assert.equal(await dispatch(owner, key), undefined);
    assert.equal(sent.at(-1)?.agentId, agentId);
    assert.ok(sent.at(-1)?.prompt.includes(text));
    assert.deepEqual(hook(hookFixture, 'pre-invocation', input).output, {});
  }
  assert.equal(sent.length, 2);

  // When the Paseo agent is closed, failure is reported truthfully.
  status = 'closed';
  await ledger.post({ owner: rootOwner, key: ['fixture', 'closed'], text: 'While closed' });
  assert.equal(await dispatch(rootOwner, ['fixture', 'closed']), 'failed');
});

test('Antigravity hooks attach subagents and conversations without root identity without Paseo wake', async t => {
  for (const [name, identity, envRoot] of [
    ['different stdin root overrides env', { rootConversationId: bob }, alice],
    ['parent overrides env root fallback', { parentConversationId: bob }, alice],
    ['parent overrides matching stdin root', { parentConversationId: bob, rootConversationId: alice }],
    ['no root identity', {}],
  ]) {
    await t.test(name, async t => {
      const fixture = sandbox(t);
      const { env } = fixture;
      env.PASEO_AGENT_ID = 'inherited-paseo-id';
      if (envRoot) env.ANTIGRAVITY_ROOT_CONVERSATION_ID = envRoot;
      assert.deepEqual(hook(fixture, 'pre-invocation', { conversationId: alice, ...identity }).output, {});
      const ledger = await DeliveryLedger.open({ location: env.SQUARE_DELIVERY });
      t.after(() => ledger.close());
      const session = await ledger.session(`antigravity:${alice}`);
      assert.equal(session.state, 'attached');
      assert.deepEqual(session.routes, []);
    });
  }
});

test('Eligible Antigravity boundaries ensure the same session without redundant route writes or revival', async t => {
  const { env } = sandbox(t);
  const owner = `antigravity:${bob}`;
  const ledger = await DeliveryLedger.open({ location: env.SQUARE_DELIVERY });
  t.after(() => ledger.close());
  const open = t.mock.method(DeliveryLedger, 'open');
  const atBoundary = async (boundary, input) => {
    const previousOpens = open.mock.callCount();
    const results = [];
    await runAntigravityHook(boundary, JSON.stringify(input), env, async line => { results.push(line); });
    assert.deepEqual(results, ['{}\n']);
    assert.equal(open.mock.callCount(), previousOpens + 1);
  };
  await atBoundary('stop', { ...normalStop, terminationReason: 'model_stop' });
  const initial = await ledger.session(owner);
  assert.equal(initial.state, 'attached');
  assert.deepEqual(initial.routes, []);

  const otherRoute = { kind: 'fixture', address: {} };
  assert.equal(await ledger.updateRoutes({ owner, generation: initial.generation, routes: [otherRoute] }), true);
  const updateRoutes = t.mock.method(DeliveryLedger.prototype, 'updateRoutes');
  const pre = agentId => {
    env.PASEO_AGENT_ID = agentId;
    return atBoundary('pre-invocation', { conversationId: bob, rootConversationId: bob });
  };
  for (const agentId of ['first-agent', 'next-agent', 'next-agent']) {
    await pre(agentId);
    const session = await ledger.session(owner);
    assert.equal(session.generation, initial.generation);
    assert.deepEqual(session.routes, [otherRoute, { kind: 'paseo', address: { agentId } }]);
  }
  assert.equal(updateRoutes.mock.callCount(), 2);

  for (const transition of ['detach', 'markDeleted']) {
    assert.equal(await ledger[transition]({ owner, generation: initial.generation }), true);
    const inactive = await ledger.session(owner);
    await pre('should-not-register');
    assert.deepEqual(await ledger.session(owner), inactive);
  }
});

test('Antigravity MCP resolves workspace root via MCP roots/list when spawned outside the workspace', async t => {
  const fixture = sandbox(t);
  const { cwd: root, env } = fixture;
  const pluginDir = path.join(root, 'plugin-install');
  const workspaceA = path.join(root, 'workspace-a');
  const workspaceB = path.join(root, 'workspace-b');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(workspaceA, { recursive: true });
  fs.mkdirSync(workspaceB, { recursive: true });
  const squareA = await Square.build({ path: path.join(workspaceA, '.square', 'PUBLIC.square'), markdown: 'Workspace A', ledgerLocation: env.SQUARE_DELIVERY });
  await squareA.close();
  const squareB = await Square.build({ path: path.join(workspaceB, '.square', 'other.square'), markdown: 'Workspace B', ledgerLocation: env.SQUARE_DELIVERY });
  await squareB.close();

  let activeRoots = [{ uri: pathToFileURL(workspaceA).href, name: 'workspace-a' }];
  const client = new Client({ name: 'square-antigravity-roots-test', version: '1.0.0' }, { capabilities: { roots: {} } });
  client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: activeRoots }));
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [cli, ...config.args],
    cwd: pluginDir,
    env: { ...env, ...config.env },
  }));

  const call = (name, args = {}) => client.callTool({ name, arguments: args, _meta: { [metaKey]: alice } });

  // list discovers workspaceA/.square/PUBLIC.square even though server cwd is pluginDir.
  const listedA = await call('list');
  assert.equal(listedA.isError, undefined, listedA.content[0].text);
  assert.match(listedA.content[0].text, /\.square\/PUBLIC\.square/);

  // Relative single-square location resolves against workspaceA, not pluginDir.
  const joinedA = await call('join', { location: '.square/PUBLIC.square', as: 'Scout' });
  assert.equal(joinedA.isError, undefined, joinedA.content[0].text);
  assert.equal(fs.existsSync(path.join(pluginDir, '.square')), false);

  // Switching workspace roots on the same live server immediately shifts discovery.
  activeRoots = [{ uri: pathToFileURL(workspaceB).href, name: 'workspace-b' }];
  const listedB = await call('list');
  assert.equal(listedB.isError, undefined, listedB.content[0].text);
  assert.match(listedB.content[0].text, /\.square\/other\.square/);
  assert.doesNotMatch(listedB.content[0].text, /PUBLIC\.square/);

  // Multi-root workspaces refuse ambiguous relative calls instead of guessing root[0],
  // while explicit absolute cwd / location and whole-ledger mute still succeed.
  activeRoots = [
    { uri: pathToFileURL(workspaceB).href, name: 'workspace-b' },
    { uri: pathToFileURL(workspaceA).href, name: 'workspace-a' },
  ];
  const ambiguousList = await call('list');
  assert.equal(ambiguousList.isError, true);
  assert.match(ambiguousList.content[0].text, /multiple workspace roots/i);
  const ambiguousJoin = await call('join', { location: '.square/PUBLIC.square', as: 'Ambiguous' });
  assert.equal(ambiguousJoin.isError, true);
  assert.match(ambiguousJoin.content[0].text, /multiple workspace roots/i);

  const olderPath = path.join(workspaceA, '.square', 'older.square');
  const older = await Square.build({ path: olderPath, markdown: 'Older square', ledgerLocation: env.SQUARE_DELIVERY });
  await older.close();
  fs.utimesSync(olderPath, 1_700_000_000, 1_700_000_000);
  const after = '.square/PUBLIC.square';
  fs.utimesSync(path.join(workspaceA, after), 1_700_000_001, 1_700_000_001);

  const first = await call('list', { cwd: workspaceA, limit: 1 });
  assert.equal(first.isError, undefined, first.content[0].text);
  assert.match(first.content[0].text, /^.+ \.square\/PUBLIC\.square ·/m);
  assert.ok(first.content[0].text.includes(`· 1 more square — use list with cwd ${workspaceA} and after ${after}`), first.content[0].text);
  assert.doesNotMatch(first.content[0].text, /older\.square/);

  const second = await call('list', { cwd: workspaceA, after });
  assert.equal(second.isError, undefined, second.content[0].text);
  assert.match(second.content[0].text, /\.square\/older\.square/);
  assert.doesNotMatch(second.content[0].text, /PUBLIC\.square/);
  const explicitStatus = await call('status', { location: path.join(workspaceA, after) });
  assert.equal(explicitStatus.isError, undefined, explicitStatus.content[0].text);
  const ledgerMute = await call('mute', { duration: 'off' });
  assert.equal(ledgerMute.isError, undefined, ledgerMute.content[0].text);

  // Zero local roots refuses bare list instead of silently scanning pluginDir.
  activeRoots = [];
  const emptyRootsList = await call('list');
  assert.equal(emptyRootsList.isError, true);
  assert.match(emptyRootsList.content[0].text, /no local workspace root/i);
});
