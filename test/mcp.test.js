import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { akumaDeliveryOwner } from '../dist/index.js';
import { Square, selectOwnSeat, discover, localUserOwner } from '../dist/api/square-api.js';
import { createArtifactPort } from '../dist/artifact/artifact.js';
import { createSquareMcpServer } from '../dist/surfaces/mcp.js';
import { beginClaudeMcpCall, endClaudeMcpCall } from '../dist/hosts/claude-mcp-context.js';
import { commandIdentity } from '../dist/cli/context.js';
import { presentPendingAtBoundary } from '../dist/hosts/boundary-presentation.js';
import { DeliveryLedger } from '../dist/ledger/delivery-ledger.js';
import squarePiExtension from '../plugins/pi/square-pi.js';

const packageVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

async function fixture(participant = 'rei', options = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'square-mcp-'));
  const squarePath = path.join(cwd, '.square', 'square.square');
  const square = await Square.build({ path: squarePath, markdown: 'MCP scene', ...options });
  await square.close();
  const env = { ...process.env, SQUARE_INDEX: path.join(cwd, 'index.ndjsonl'), CODEX_THREAD_ID: `mcp-${participant}` };
  const body = "codex" + ":" + `mcp-${participant}`;
  return { cwd, squarePath, env, body, server: createSquareMcpServer({ cwd, env, owner: body }) };
}

async function connectedClient(server) {
  const client = new Client({ name: 'square-mcp-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

test('CLI, MCP and Pi tools share addressless Pi seats despite Paseo in the environment', async t => {
  const { cwd, squarePath } = await fixture();
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, SQUARE_INDEX: path.join(cwd, 'pi-index'), PI_SESSION_ID: 'parity', PASEO_AGENT_ID: 'managed',
    CODEX_THREAD_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_CODE_CHILD_SESSION: '', OPENCODE_SESSION_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_ROOT_CONVERSATION_ID: '' };
  delete env.SQUARE_OWNER;
  const cli = spawnSync(process.execPath, [path.resolve('dist/square.js'), '--location', squarePath, '--as', 'Cli', 'join'], { env, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  const identity = commandIdentity(env);
  const { client, close } = await connectedClient(createSquareMcpServer({ cwd, env, ...identity }));
  const artifact = createArtifactPort(squarePath);
  const square = await Square.at({ path: squarePath });
  t.after(async () => { await close(); await artifact.close(); await square.close(); });
  const joined = await client.callTool({ name: 'join', arguments: { location: squarePath, as: 'Mcp' } });
  assert.equal(joined.isError, undefined);
  const before = (await artifact.read(facts => facts.seat('Cli'))).value;
  const keys = ['SQUARE_INDEX', 'PASEO_AGENT_ID', 'PI_SESSION_ID', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'OPENCODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_ROOT_CONVERSATION_ID', 'SQUARE_OWNER'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) env[key] === undefined ? delete process.env[key] : process.env[key] = env[key];
  t.after(() => { for (const key of keys) previous[key] === undefined ? delete process.env[key] : process.env[key] = previous[key]; });
  const tools = new Map();
  squarePiExtension({ registerTool: tool => tools.set(tool.name, tool), registerFlag() {}, getFlag() {}, on() {} });
  const ctx = { cwd, sessionManager: { getSessionId: () => 'parity' } };
  for (const as of ['Cli', 'Pi']) {
    const result = await tools.get('square_join').execute('test', { location: squarePath, as }, undefined, undefined, ctx);
    assert.equal(result.isError, undefined, result.content[0].text);
  }
  assert.equal((await artifact.read(facts => facts.seat('Cli'))).value.generation, before.generation);
  for (const name of ['Cli', 'Mcp', 'Pi']) {
    const seat = (await artifact.read(facts => facts.seat(name))).value;
    assert.equal(seat.owner, identity.owner);
    assert.equal(seat.wakeAddress, undefined);
  }
  const ledger = await DeliveryLedger.open({ location: env.SQUARE_DELIVERY });
  try {
    const session = await ledger.session(identity.owner);
    assert.equal(session.state, 'attached');
    assert.equal(session.routes.some(route => route.kind === 'paseo'), false);
  } finally { await ledger.close(); }
  const alice = (await square.join('Alice', { owner: 'test:alice' })).participant;
  await alice.express({ body: 'parity message', mentions: ['Cli', 'Mcp', 'Pi'], force: true });
  const delivered = await presentPendingAtBoundary(identity.owner, text => text, env);
  assert.match(delivered, /parity message/);
});

test('MCP tools validate JSON arguments and keep CLI text alongside receipts', async () => {
  const { server, squarePath } = await fixture();
  const { client, close } = await connectedClient(server);
  try {
    assert.deepEqual(client.getServerVersion(), { name: 'square', version: packageVersion });
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map((tool) => tool.name), [
      'list', 'build', 'join', 'express', 'perceive', 'history', 'listen', 'unlisten', 'ignore', 'done', 'status', 'mute',
    ]);
    for (const tool of tools) {
      assert.equal(tool.outputSchema, undefined);
      const locationRequired = !['list', 'mute'].includes(tool.name);
      assert.equal(tool.inputSchema.required?.includes('location') ?? false, locationRequired);
      assert.equal('location' in tool.inputSchema.properties, tool.name !== 'list');
    }
    const express = tools.find(tool => tool.name === 'express').inputSchema;
    assert.equal(express.properties.metadata.type, 'object');
    assert.ok(!express.required.includes('body'));
    for (const name of ['listen', 'ignore', 'unlisten']) {
      const schema = tools.find(tool => tool.name === name).inputSchema;
      assert.deepEqual(Object.keys(schema.properties).sort(), ['as', 'location', 'target']);
      assert.ok(schema.required.includes('target'));
    }
    for (const name of ['join', 'perceive', 'history', 'listen', 'ignore', 'unlisten', 'done', 'status']) {
      assert.equal((await client.callTool({ name, arguments: {} })).isError, true, `${name} requires location`);
    }
    const missingLocation = await client.callTool({ name: 'express', arguments: { body: 'no location' } });
    assert.equal(missingLocation.isError, true);
    assert.equal(missingLocation.content[0].text, '✕ location is required');
    for (const [name, field] of [['perceive', 'limit'], ['history', 'limit'], ['history', 'context']]) {
      const result = await client.callTool({ name, arguments: { location: squarePath, [field]: 101 } });
      assert.equal(result.isError, true);
      assert.equal(result.content[0].text, `✕ ${field} must be at most 100`);
    }
    const unknown = await client.callTool({ name: 'missing-tool' });
    assert.equal(unknown.isError, true);
    assert.equal(unknown.content[0].text, '✕ Tool missing-tool not found');
    const invalid = await client.callTool({ name: 'express', arguments: { location: squarePath, body: 7 } });
    assert.equal(invalid.isError, true);

    const joined = await client.callTool({ name: 'join', arguments: { location: squarePath, as: 'rei' } });
    assert.match(joined.content[0].text, /you stepped into the square/);
    assert.match(joined.content[0].text, /MCP scene/);
    const expressed = await client.callTool({ name: 'express', arguments: { location: squarePath, body: '*waves*', mentions: [] } });
    assert.match(expressed.content[0].text, /● @rei · act\/\d+ ·/);
    const square = await Square.at({ path: squarePath });
    await square.join('visitor', { owner: 'test:mcp-visitor' }).finally(() => square.close());
    const reconnected = await client.callTool({ name: 'join', arguments: { location: squarePath, as: 'rei' } });
    assert.match(reconnected.content[0].text, /already in the square\n\n  context · MCP scene/);
    assert.match(reconnected.content[0].text, /around the square\n  ○ @visitor is nearby · quiet/);
    assert.match(reconnected.content[0].text, /recent activity\n[\s\S]*\*waves\*/);
    const history = await client.callTool({ name: 'history', arguments: { location: squarePath, after: 'act/0' } });
    assert.match(history.content[0].text, /\*waves\*/);
    const status = await client.callTool({ name: 'status', arguments: { location: squarePath } });
    assert.match(status.content[0].text, /context · MCP scene/);
    assert.match(status.content[0].text, /not turned toward anyone/);
    assert.deepEqual(expressed.structuredContent, { ref: 'act/1', author: '@rei' });
    for (const result of [invalid, joined, reconnected, history, status]) assert.equal(result.structuredContent, undefined);
    for (const result of [invalid, joined, reconnected, expressed, history, status]) {
      assert.equal(result.content.length, 1);
      assert.equal(result.content[0].type, 'text');
      assert.equal(typeof result.content[0].text, 'string');
    }
  } finally { await close(); }
});

test('MCP build is explicit and cannot replace context, activities, or seats', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'square-mcp-build-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const ledgerLocation = path.join(cwd, 'delivery.sqlite');
  const { client, close } = await connectedClient(createSquareMcpServer({ cwd, ledgerLocation, owner: 'test:mcp-build' }));
  const call = (name, args) => client.callTool({ name, arguments: args });
  const location = '.square/fresh.square';
  const fullPath = path.join(cwd, location);
  const markdown = 'Original build context';
  try {
    for (const args of [
      { location: undefined }, { markdown: ' \n' }, { throttlePerMinute: 1.5 },
      { force: true }, { as: 'rei' }, { takeover: true },
    ]) {
      const refused = await call('build', { location, markdown, ...args });
      assert.equal(refused.isError, true, JSON.stringify(args));
    }
    assert.equal((await call('join', { location, as: 'rei' })).isError, true);
    assert.equal(fs.existsSync(fullPath), false);

    const built = await call('build', { location, markdown });
    assert.equal(built.isError, undefined, built.content[0].text);
    assert.ok(built.content[0].text.includes(fullPath));
    assert.match(built.content[0].text, /0 in the square/);
    assert.equal(fs.existsSync(ledgerLocation), false);
    const listed = await call('list', {});
    assert.equal(listed.isError, undefined, listed.content[0].text);
    assert.match(listed.content[0].text, /fresh\.square[\s\S]*Original build context/);
    const joined = await call('join', { location, as: 'rei' });
    assert.match(joined.content[0].text, /you stepped into the square[\s\S]*Original build context/);
    const sent = await call('express', { location, as: 'rei', body: 'Keep this activity' });
    assert.equal(sent.isError, undefined, sent.content[0].text);
    const before = fs.readFileSync(fullPath);
    const conflict = await call('build', { location, markdown: 'Replacement context' });
    assert.equal(conflict.isError, true);
    assert.equal(conflict.content[0].text, '✕ this square already exists');
    assert.deepEqual(fs.readFileSync(fullPath), before);
    const heard = await call('history', { location });
    assert.match(heard.content[0].text, /Keep this activity/);
    const rejoined = await call('join', { location, as: 'rei' });
    assert.match(rejoined.content[0].text, /already in the square/);
  } finally { await close(); }
});

test('MCP list discovers without location and shows only the caller’s joined seats and pending counts', async t => {
  const { cwd, squarePath, env, body, server } = await fixture();
  const { client, close } = await connectedClient(server);
  t.after(async () => { await close(); fs.rmSync(cwd, { recursive: true, force: true }); });
  const square = await Square.at({ path: squarePath });
  try {
    const rei = (await square.join('rei', { owner: body })).participant;
    const bob = (await square.join('bob', { owner: body })).participant;
    const departed = (await square.join('departed', { owner: body })).participant;
    await departed.done();
    const foreign = (await square.join('foreign', { owner: 'other:owner' })).participant;
    await foreign.express('waiting for rei', { mentions: ['rei'], force: true });
    const joinedSeats = (await discover({ cwd }, { owner: body })).items[0].joined;
    assert.deepEqual(new Map(joinedSeats.map(seat => [seat.name, seat.pending])), new Map([['rei', 1], ['bob', 0]]));
    const listed = await client.callTool({ name: 'list', arguments: {} });
    assert.equal(listed.isError, undefined, listed.content[0].text);
    const joined = listed.content[0].text.split('\n').find(line => line.includes('joined'));
    assert.match(joined, /@rei \(1 waiting\)/);
    assert.match(joined, /@bob/);
    assert.doesNotMatch(joined, /departed|foreign|@bob \(0 waiting\)/);
    const cli = spawnSync(process.execPath, [path.resolve('dist/square.js'), 'list'], { cwd, env, encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(listed.content[0].text, cli.stdout);
    assert.equal((await rei.pending()).activities.length, 1, 'list does not consume');
    assert.equal((await client.callTool({ name: 'list', arguments: { unread: true } })).content[0].text, listed.content[0].text);
    const otherOwner = await client.callTool({ name: 'list', arguments: {}, _meta: { threadId: 'new-owner' } });
    assert.doesNotMatch(otherOwner.content[0].text, /joined/);
    await rei.perceive();
    const perceived = await client.callTool({ name: 'list', arguments: { joined: true, depth: 0, limit: 1 } });
    assert.match(perceived.content[0].text, /joined · .*@rei/);
    assert.doesNotMatch(perceived.content[0].text, /waiting/);
    const none = await client.callTool({ name: 'list', arguments: { unread: true } });
    assert.equal(none.content[0].text, '(no matching squares found)\n');
    const after = await client.callTool({ name: 'list', arguments: { after: '.square/square.square' } });
    assert.equal(after.content[0].text, '(no squares after .square/square.square)\n');
    for (const arguments_ of [{ location: squarePath }, { depth: 17 }, { limit: 0 }]) {
      assert.equal((await client.callTool({ name: 'list', arguments: arguments_ })).isError, true);
    }
    const empty = await client.callTool({ name: 'list', arguments: { after: '' } });
    assert.equal(empty.isError, true);
    assert.equal(empty.content[0].text, '✕ after must not be empty');
  } finally { await square.close(); }
});

test('one MCP server accepts per-call participants without a configured default', async () => {
  const { cwd, squarePath, env, body } = await fixture();
  const baseEnv = { ...env };
  const beforeProcessEnv = { ...process.env };
  const beforeBaseEnv = { ...baseEnv };
  const { client, close } = await connectedClient(createSquareMcpServer({ cwd, env: baseEnv, owner: body }));
  try {
    const tools = (await client.listTools()).tools;
    for (const name of ['join', 'express', 'perceive', 'listen', 'ignore', 'unlisten', 'done', 'status']) {
      const schema = tools.find((tool) => tool.name === name).inputSchema;
      assert.equal(schema.properties.as.type, 'string');
      if (name === 'status') assert.match(schema.properties.as.description, /latest activity as this participant sees it/);
      else assert.equal(schema.properties.as.description, 'Your name in the square.');
      assert.equal(schema.required?.includes('as') ?? false, name === 'join');
      assert.equal('session' in schema.properties, false);
    }
    for (const [args, message] of [[{}, 'as is required'], [{ as: 123 }, 'as must be a string']]) {
      const invalid = await client.callTool({ name: 'join', arguments: { location: squarePath, ...args } });
      assert.equal(invalid.isError, true);
      assert.equal(invalid.content[0].text, `✕ ${message}`);
    }
    for (const as of ['alice', 'bob']) {
      const joined = await client.callTool({ name: 'join', arguments: { location: squarePath, as } });
      assert.equal(joined.isError, undefined);
      const expressed = await client.callTool({ name: 'express', arguments: { location: squarePath, as, body: `${as} speaks`, force: true } });
      assert.match(expressed.content[0].text, /● @\S+ · act\/\d+ ·/);
    }
    const history = await client.callTool({ name: 'history', arguments: { location: squarePath } });
    const square = await Square.at({ path: squarePath });
    try {
      assert.deepEqual((await square.history()).activities.filter((activity) => activity.kind === 'say').map(({ actor, body }) => ({ actor, body })), [
        { actor: 'alice', body: 'alice speaks' }, { actor: 'bob', body: 'bob speaks' },
      ]);
    } finally { await square.close(); }
    assert.match(history.content[0].text, /alice speaks/);
    assert.match(history.content[0].text, /bob speaks/);
    await client.callTool({ name: 'listen', arguments: { location: squarePath, as: 'alice', target: 'bob' } });
    const listening = await client.callTool({ name: 'status', arguments: { location: squarePath, as: 'alice' } });
    assert.match(listening.content[0].text, /you listen to\n  · @bob/);
    await client.callTool({ name: 'ignore', arguments: { location: squarePath, as: 'alice', target: 'bob' } });
    assert.match((await client.callTool({ name: 'status', arguments: { location: squarePath, as: 'alice' } })).content[0].text, /not turned toward anyone/);
    for (const name of ['perceive', 'done']) {
      const result = await client.callTool({ name, arguments: { location: squarePath, as: 'alice' } });
      assert.equal(result.isError, undefined, JSON.stringify(result));
    }
    assert.deepEqual({ ...process.env }, beforeProcessEnv);
    assert.deepEqual(baseEnv, beforeBaseEnv);
  } finally { await close(); }
});

test('MCP request metadata binds the participant seat to the live call body', async (t) => {
  for (const [key, channel] of [['threadId', 'codex'], ['ai.opencode/sessionID', 'opencode']]) {
    await t.test(channel, async (t) => {
      const { cwd, squarePath, env } = await fixture();
      t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
      const configuredBody = "configured" + ":" + `startup-${channel}`;
      const beforeProcessEnv = { ...process.env };
      const beforeBaseEnv = { ...env };
      const { client, close } = await connectedClient(createSquareMcpServer({ cwd, env: { ...env, PASEO_AGENT_ID: 'managed-agent', CODEX_HOME: '/recipient/codex', SQUARE_CODEX_ENDPOINT: ' unix:///recipient/control.sock ' }, owner: configuredBody,
        wakeAddress: { kind: 'paseo', address: { agentId: 'managed-agent' } } }));
      const artifact = createArtifactPort(squarePath);
      const readSeats = () => artifact.read(facts => ({
        seat: facts.seat('rei'),
        callBodySeats: facts.seatsForOwner(`${channel}:${channel}-first`),
        configuredBodySeats: facts.seatsForOwner(configuredBody),
      }));
      try {
        const callJoin = (session) => client.callTool({ name: 'join', arguments: { location: squarePath, as: 'rei' }, _meta: { [key]: session } });
        const callBody = { channel, session: `${channel}-first` };
        const joined = await callJoin(callBody.session);
        assert.match(joined.content[0].text, /you stepped into the square/);
        let seats = (await readSeats()).value;
        assert.deepEqual(seats.seat.owner, `${channel}:${callBody.session}`);
        const ledger = await DeliveryLedger.open({ location: env.SQUARE_DELIVERY });
        try {
          const session = await ledger.session(seats.seat.owner);
          assert.deepEqual(session.routes, [channel === 'codex'
            ? { kind: 'codex-queue', address: { threadId: callBody.session, codexHome: '/recipient/codex', endpoint: 'unix:///recipient/control.sock' } }
            : { kind: 'paseo', address: { agentId: 'managed-agent' } }]);
        } finally { await ledger.close(); }
        assert.deepEqual(seats.callBodySeats.map(({ participant }) => participant), ['rei']);

        const refused = await callJoin(`${channel}-second`);
        assert.equal(refused.isError, true);
        seats = (await readSeats()).value;
        assert.deepEqual(seats.seat.owner, `${channel}:${callBody.session}`);
        assert.deepEqual(seats.callBodySeats.map(({ participant }) => participant), ['rei']);

        const reconnected = await callJoin(callBody.session);
        assert.match(reconnected.content[0].text, /already in the square/);
        const fallback = await client.callTool({ name: 'join', arguments: { location: squarePath, as: 'rei' } });
        assert.equal(fallback.isError, true);
        const startupJoin = await client.callTool({ name: 'join', arguments: { location: squarePath, as: 'Startup' } });
        assert.match(startupJoin.content[0].text, /you stepped into the square/);
        seats = (await readSeats()).value;
        assert.deepEqual(seats.configuredBodySeats.map(({ participant }) => participant), ['Startup']);
        assert.deepEqual(seats.seat.owner, `${channel}:${callBody.session}`);

        assert.deepEqual({ ...process.env }, beforeProcessEnv);
        assert.deepEqual(env, beforeBaseEnv);
      } finally {
        try { await close(); }
        finally { await artifact.close(); }
      }
    });
  }
});

test('MCP call-local identities supply distinct bodies and keep configured body without a call identity', async (t) => {
  const { cwd, squarePath, env } = await fixture();
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const configuredBody = "configured" + ":" + ('configured-session') + ":agent:configured-agent";
  const { client, close } = await connectedClient(createSquareMcpServer({ cwd, env, owner: configuredBody }));
  const identities = [
    { as: 'Codex', metadata: { threadId: 'call-codex' }, owner: 'codex:call-codex' },
    { as: 'OpenCode', metadata: { 'ai.opencode/sessionID': 'call-opencode' }, owner: 'opencode:call-opencode' },
  ];
  const recognizes = async (body, expectedName) => {
    const square = await Square.at({ cwd, path: squarePath });
    try { assert.equal((await selectOwnSeat(square, body)).name, expectedName); }
    finally { await square.close(); }
  };
  try {
    const joins = await Promise.all(identities.map(({ as, metadata }) => client.callTool({
      name: 'join', arguments: { location: squarePath, as }, _meta: metadata,
    })));
    for (const joined of joins) {
      assert.equal(joined.isError, undefined, JSON.stringify(joined));
      assert.match(joined.content[0].text, /you stepped into the square/);
    }
    await Promise.all(identities.map(({ as, owner }) => recognizes(owner, as)));

    const configured = await client.callTool({ name: 'join', arguments: { location: squarePath, as: 'Configured' } });
    assert.equal(configured.isError, undefined, JSON.stringify(configured));
    await recognizes(configuredBody, 'Configured');
  } finally { await close(); }
});

test('only dedicated stdio binds its launcher actor; shared MCP still uses native call ownership', async t => {
  const { cwd, squarePath, env } = await fixture();
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const actor = { world: fs.realpathSync(cwd), akuId: 'aku/alpha/1234abcd' };
  const inherited = { ...env, KEIYAKU_ACTOR_WORLD: actor.world, KEIYAKU_ACTOR_ID: actor.akuId };
  const cli = path.resolve('dist/square.js');
  const launch = async () => {
    const client = new Client({ name: 'square-dedicated-test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp-server'], cwd, env: inherited }));
    return client;
  };
  const run = (client, name, as) => client.callTool({ name, arguments: { location: squarePath, as },
    _meta: { 'ai.opencode/sessionID': 'native-sibling' } });
  const first = await launch();
  try {
    const joined = await run(first, 'join', 'Dedicated');
    assert.equal(joined.isError, undefined, joined.content[0].text);
  } finally { await first.close(); }
  const second = await launch();
  try {
    const perceived = await run(second, 'perceive', 'Dedicated');
    assert.equal(perceived.isError, undefined, perceived.content[0].text);
  } finally { await second.close(); }
  const shared = await connectedClient(createSquareMcpServer({ cwd, env: inherited }));
  const square = await Square.at({ path: squarePath });
  try {
    assert.equal((await run(shared.client, 'perceive', 'Dedicated')).isError, true);
    assert.equal((await run(shared.client, 'join', 'Shared')).isError, undefined);
    assert.equal((await selectOwnSeat(square, akumaDeliveryOwner(actor))).name, 'Dedicated');
    assert.equal((await selectOwnSeat(square, 'opencode:native-sibling')).name, 'Shared');
  } finally { await shared.close(); await square.close(); }
});

test('MCP Claude child call body retains agent ownership', async (t) => {
  const { cwd, squarePath, env } = await fixture();
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const claudeEnv = { ...env, SQUARE_CLAUDE_MCP_CONTEXT: '1' };
  const call = { toolUseId: 'mcp-child-call', sessionId: 'claude-call-session', cwd, agentId: 'child-agent' };
  const { client, close } = await connectedClient(createSquareMcpServer({ cwd, env: claudeEnv }));
  let token;
  const childBody = `claude-code:${call.sessionId}:agent:${call.agentId}`;
  const recognizes = async (body) => {
    const square = await Square.at({ cwd, path: squarePath });
    try { return await selectOwnSeat(square, body); }
    finally { await square.close(); }
  };
  try {
    ({ token } = await beginClaudeMcpCall(call, claudeEnv));
    const joined = await client.callTool({
      name: 'join', arguments: { location: squarePath, as: 'ClaudeChild' }, _meta: { 'claudecode/toolUseId': call.toolUseId },
    });
    assert.equal(joined.isError, undefined, JSON.stringify(joined));
    assert.equal((await recognizes(childBody)).name, 'ClaudeChild');
    await assert.rejects(recognizes("claude-code" + ":" + (call.sessionId)), (error) => error.code === 'invalid_args');
  } finally {
    try { await close(); }
    finally { if (token !== undefined) await endClaudeMcpCall(call.toolUseId, token, claudeEnv); }
  }
});

test('MCP tool schemas reject unknown fields and malformed activity ids', async () => {
  const { server, squarePath } = await fixture('kite');
  const { client, close } = await connectedClient(server);
  try {
    const unknownField = await client.callTool({ name: 'join', arguments: { location: squarePath, as: 'kite', takeover: false, bogus: 1 } });
    assert.equal(unknownField.isError, true);

    const sessionField = await client.callTool({ name: 'join', arguments: { location: squarePath, as: 'kite', session: 'not-a-schema-field' } });
    assert.equal(sessionField.isError, true);

    const malformed = await client.callTool({ name: 'history', arguments: { location: squarePath, after: 'act/01' } });
    assert.equal(malformed.isError, true);

    const joined = await client.callTool({ name: 'join', arguments: { location: squarePath, as: 'kite', takeover: false } });
    assert.equal(joined.isError, undefined);
    await client.callTool({ name: 'express', arguments: { location: squarePath, body: 'schema check' } });
    const history = await client.callTool({ name: 'history', arguments: { location: squarePath, after: 'act/0' } });
    assert.equal(history.isError, undefined);
    assert.match(history.content[0].text, /schema check/);
  } finally { await close(); }
});

test('MCP resolves locations and uses explicit mentions instead of scanning the body', async (t) => {
  const { cwd, squarePath, env, server } = await fixture('rei');
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { client, close } = await connectedClient(server);
  try {
    await client.callTool({ name: 'join', arguments: { location: squarePath, as: 'rei' } });
    await client.callTool({ name: 'join', arguments: { location: squarePath, as: 'bob' } });
    const bare = await client.callTool({ name: 'express', arguments: { location: squarePath, as: 'rei', body: 'literal @bob', mentions: [], force: true } });
    assert.match(bare.content[0].text, /● @rei · act\/\d+ ·/);
    const other = await Square.build({ path: path.join(cwd, 'other.square'), markdown: 'Other square' });
    await other.close();
    const joined = await client.callTool({ name: 'join', arguments: { as: 'rei', location: 'other.square' } });
    assert.match(joined.content[0].text, /you stepped into the square/);
    const history = await client.callTool({ name: 'history', arguments: { location: 'other.square' } });
    assert.doesNotMatch(history.content[0].text, /literal @bob/);
    const square = await Square.at({ path: squarePath });
    try {
      const bareActivity = (await square.history()).activities.at(-1);
      const directed = await client.callTool({ name: 'express', arguments: { location: squarePath, as: 'rei', body: '@Eve', mentions: ['bob'], reply: bareActivity.id, force: true } });
      assert.ok(directed.content[0].text.includes(`● @rei ↩ ${bareActivity.id} → @bob ·`));
      assert.doesNotMatch(directed.content[0].text, /is not in this square/);
      const { tools } = await client.listTools();
      assert.equal('bell' in tools.find(tool => tool.name === 'express').inputSchema.properties, false);
      const before = await square.history();
      const obsolete = await client.callTool({ name: 'express', arguments: { location: squarePath, as: 'rei', body: '@bob @Eve', bell: true, force: true } });
      assert.equal(obsolete.isError, true);
      const after = await square.history();
      assert.deepEqual(after.activities, before.activities);
      assert.deepEqual(bareActivity.mentions, []);
      assert.equal(after.activities.at(-1).body, '@Eve');
      assert.deepEqual(after.activities.at(-1).mentions, ['bob']);
      assert.equal(after.activities.at(-1).reply, bareActivity.id);
    } finally { await square.close(); }
  } finally { await close(); }
});

test('MCP express shares absent and away warnings without changing retained audience', async t => {
  const { cwd, squarePath, server } = await fixture('away');
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const square = await Square.at({ path: squarePath });
  const ledger = await DeliveryLedger.open({ location: process.env.SQUARE_DELIVERY });
  const { client, close } = await connectedClient(server);
  t.after(async () => { await close(); await square.close(); await ledger.close(); });
  await client.callTool({ name: 'join', arguments: { location: squarePath, as: 'Alice' } });
  const bob = (await square.join('Bob', { owner: 'test:mcp-away-bob' })).participant;
  const question = await bob.express('question', { force: true });
  const session = await ledger.session('test:mcp-away-bob');
  await ledger.detach({ owner: session.owner, generation: session.generation });
  const result = await client.callTool({ name: 'express', arguments: {
    location: squarePath, as: 'Alice', body: '@bob @BOB @Nobody @nobody', mentions: ['bob', 'Nobody'], reply: question.activity.id, force: true,
  } });
  assert.equal(result.isError, undefined);
  assert.ok(result.content[0].text.includes(`● @Alice ↩ @Bob ${question.activity.id} · ${result.structuredContent.ref} ·`));
  assert.deepEqual(result.content[0].text.split('\n').filter(line => line.startsWith('⚠')), [
    '⚠ @Nobody is not in this square.', '⚠ @Bob is away.',
  ]);
  assert.equal((await square.participants({ local: true })).participants.find(p => p.name === 'Bob').unreadActivityCount, 1);
  await ledger.attach({ owner: session.owner, expectedGeneration: session.generation, routes: [] });
  assert.deepEqual((await bob.perceive()).activities.map(a => a.body), ['@bob @BOB @Nobody @nobody']);
});

test('MCP cancellation reaches an in-progress application operation', async () => {
  const { server, squarePath } = await fixture('aoi', { throttlePerMinute: 1 });
  const { client, close } = await connectedClient(server);
  try {
    await client.callTool({ name: 'join', arguments: { location: squarePath, as: 'aoi' } });
    await client.callTool({ name: 'express', arguments: { location: squarePath, body: 'first word' } });
    const controller = new AbortController();
    const pending = client.callTool({ name: 'express', arguments: { location: squarePath, body: 'waiting' } }, undefined, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await assert.rejects(() => pending);
    const history = await client.callTool({ name: 'history', arguments: { location: squarePath } });
    assert.doesNotMatch(history.content[0].text, /waiting/);
  } finally { await close(); }
});

test('stdio disconnect aborts throttled express and idle perceive without later mutation or consumption', async (t) => {
  const { cwd, squarePath, env, body } = await fixture('disconnected', { throttlePerMinute: 1 });
  const app = await Square.at({ cwd, path: squarePath });
  t.after(() => app.close());
  const child = spawn(process.execPath, [path.resolve('dist/square.js'), '--as', 'disconnected', 'mcp-server'], {
    cwd, env, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  const responses = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGKILL');
    await exited;
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  let id = 0;
  const send = (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    return id;
  };
  const request = async (method, params) => {
    const requestId = send(method, params);
    const response = JSON.parse((await responses.next()).value);
    assert.equal(response.id, requestId);
    assert.equal(response.error, undefined);
    assert.equal(response.result.isError, undefined, JSON.stringify(response.result));
    return response.result;
  };
  await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'disconnect-test', version: '1' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await request('tools/call', { name: 'join', arguments: { location: squarePath, as: 'disconnected' } });
  await request('tools/call', { name: 'express', arguments: { location: squarePath, body: 'first word' } });
  await request('tools/call', { name: 'perceive', arguments: { location: squarePath } });
  send('tools/call', { name: 'express', arguments: { location: squarePath, body: 'orphan expression' } });
  send('tools/call', { name: 'perceive', arguments: { location: squarePath, wait: '60s' } });
  await request('ping');
  await sleep(100);

  const disconnected = once(child, 'exit', { signal: AbortSignal.timeout(3000) });
  child.stdin.end();
  assert.deepEqual(await disconnected, [0, null], stderr);
  assert.equal((await app.history()).activities.some((activity) => activity.body === 'orphan expression'), false);
  const writerBody = "codex" + ":" + ('mcp-writer');
  const writer = await Square.at({ cwd, path: squarePath, clock: () => Date.now() + 61_000 });
  t.after(() => writer.close());
  const { participant } = await writer.join('writer', { owner: writerBody });
  const expressed = await participant.express('after disconnect', { force: true, mentions: ['disconnected'] });
  const perceived = await (await app.participant('disconnected', { owner: body })).perceive();
  assert.ok(perceived.activities.some((activity) => activity.id === expressed.activity.id));
});

test('square mcp-server starts without a fixed location and speaks newline-delimited JSON-RPC', async () => {
  const { cwd, env } = await fixture('stdio');
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'stdio-test', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'ping' },
  ].map((message) => JSON.stringify(message)).join('\n') + '\n';
  const child = spawnSync(process.execPath, [path.resolve('dist/square.js'), 'mcp-server'], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(child.status, 0, child.stderr);
  const responses = child.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(responses.map((response) => response.id), [1, 2, 3]);
  assert.deepEqual(responses[0].result.serverInfo, { name: 'square', version: packageVersion });
  assert.equal(responses[1].result.tools[0].name, 'list');
  assert.deepEqual(responses[2].result, {});

  const help = spawnSync(process.execPath, [path.resolve('dist/square.js'), 'mcp-server', '--help'], { cwd, encoding: 'utf8', timeout: 5000 });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Usage: square mcp-server$/m);
  assert.match(help.stdout, /Participant tools accept as on each call/);
  assert.match(help.stdout, /_meta\.threadId/);
});

test('MCP and Pi refuse the reserved @human participant name on join and writes while read status stays allowed', async (t) => {
  const { cwd, squarePath, env, server } = await fixture('reserved');
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { client, close } = await connectedClient(server);
  t.after(close);
  for (const as of ['human', 'Human', 'HUMAN']) {
    const result = await client.callTool({ name: 'join', arguments: { location: squarePath, as } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /@human is reserved/i);
  }
  const tools = new Map();
  squarePiExtension({ registerTool: tool => tools.set(tool.name, tool), registerFlag() {}, getFlag() {}, on() {} });
  const piJoin = await tools.get('square_join').execute(
    'test',
    { location: squarePath, as: 'Human' },
    undefined,
    undefined,
    { cwd, sessionManager: { getSessionId: () => 'reserved-pi' } },
  );
  assert.equal(piJoin.isError, true);
  assert.match(piJoin.content[0].text, /@human is reserved/i);

  // Even if an MCP server runs under the same localUserOwner as Paseo, it must not write through @human.
  const humanOwner = localUserOwner('terminal');
  const square = await Square.at({ path: squarePath });
  t.after(() => square.close());
  await square.join('human', { owner: humanOwner });
  const userClient = await connectedClient(createSquareMcpServer({ cwd, env, owner: humanOwner }));
  t.after(userClient.close);
  for (const [name, args] of [
    ['express', { location: squarePath, as: 'human', body: 'spoof', force: true }],
    ['express', { location: squarePath, body: 'implicit spoof', force: true }],
    ['perceive', { location: squarePath }],
    ['done', { location: squarePath }],
  ]) {
    const result = await userClient.client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, `${name}: ${JSON.stringify(result)}`);
    assert.match(result.content[0].text, /@human is reserved/i);
  }
  const statusExplicit = await userClient.client.callTool({ name: 'status', arguments: { location: squarePath, as: 'human' } });
  assert.equal(statusExplicit.isError, undefined, statusExplicit.content[0].text);
  const statusImplicit = await userClient.client.callTool({ name: 'status', arguments: { location: squarePath } });
  assert.equal(statusImplicit.isError, undefined, statusImplicit.content[0].text);
});
