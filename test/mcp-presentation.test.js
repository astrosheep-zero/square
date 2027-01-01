import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { Square, discover } from '../dist/api/square-api.js';
import { Square as ApplicationSquare } from '../dist/app/square.js';
import { createSquareMcpServer } from '../dist/surfaces/mcp.js';
import { run, testEnv, withName, withPath } from './square-cli-helpers.js';

process.env.NO_COLOR = '1';
const at = 1_000;

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'square-mcp-presentation-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const bodyFor = (squarePath) => `codex:${encodeURIComponent(path.resolve(squarePath))}`;
const envFor = (squarePath) => testEnv({ CODEX_THREAD_ID: path.resolve(squarePath), SQUARE_NOW_MS: String(at) }, squarePath);

async function buildSquare(t) {
  const squarePath = path.join(tempDir(t), 'parity.square');
  const square = await Square.build({ path: squarePath, markdown: 'a quiet room with a fountain', clock: () => at });
  await square.close();
  return squarePath;
}
async function seed(squarePath, setup) {
  const square = await Square.at({ path: squarePath, clock: () => at });
  try { await setup(square, bodyFor(squarePath)); } finally { await square.close(); }
}
async function openMcp(t, squarePath, now = at) {
  const server = createSquareMcpServer({ cwd: path.dirname(squarePath), env: envFor(squarePath),
    owner: bodyFor(squarePath), clock: () => now });
  const client = new Client({ name: 'square-mcp-presentation-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => { await client.close().catch(() => undefined); await server.close(); });
  return (name, { location = squarePath, ...args } = {}) => client.callTool({ name,
    arguments: location === null ? args : { location, ...args } });
}

test('history prints one CLI page through MCP text-only transport', async (t) => {
  const squarePath = await buildSquare(t);
  await seed(squarePath, async (square, body) => {
    await square.join('rei', { owner: body });
    await square.join('bob', { owner: body });
    const rei = await square.participant('rei', { owner: body });
    await rei.express('first words @bob', { force: true });
    await rei.express('*waves*', { force: true });
    await (await square.participant('bob', { owner: body })).attention({ target: 'rei', state: 'listen' });
  });
  const cli = run(withPath(squarePath, ['history']), { env: envFor(squarePath) });
  assert.equal(cli.status, 0, cli.stderr);
  const response = await (await openMcp(t, squarePath))('history');
  assert.equal(response.isError, undefined, JSON.stringify(response));
  assert.equal(response.structuredContent, undefined);
  assert.equal(response.content.length, 1);
  assert.equal(response.content[0].type, 'text');
  assert.equal(response.content[0].text, cli.stdout);
});

test('every participant command reaches its MCP operation and shares its validation refusal', async (t) => {
  const cliSquare = await buildSquare(t);
  const toolSquare = await buildSquare(t);
  for (const file of [cliSquare, toolSquare]) await seed(file, (square, owner) => square.join('Bob', { owner }));
  const call = await openMcp(t, toolSquare);
  const cliRun = (args) => run(args, { cwd: path.dirname(cliSquare), env: envFor(cliSquare) });
  for (const [name, argv, args] of [
    ['join', ['join'], {}],
    ['express', ['express', 'hello'], { body: 'hello' }],
    ['perceive', ['perceive'], {}],
    ['history', ['history'], {}],
    ['attention', ['listen', 'Bob'], { state: 'listen', target: 'Bob' }],
    ['attention', ['unlisten', 'Bob'], { state: 'neutral', target: 'Bob' }],
    ['attention', ['ignore', 'Bob'], { state: 'ignore', target: 'Bob' }],
    ['status', ['status'], {}],
    ['mute', ['mute', '1m'], { duration: '1m' }],
    ['mute', ['mute', 'off'], { duration: 'off' }],
    ['done', ['done'], {}],
    ['list', ['ls'], {}],
  ]) {
    const as = name === 'done' ? 'Bob' : ['history', 'list'].includes(name) ? undefined : 'Alice';
    const cli = cliRun(name === 'list' ? argv : as ? withName(cliSquare, as, argv) : withPath(cliSquare, argv));
    assert.equal(cli.status, 0, cli.stderr);
    const tool = await call(name, { ...args, ...(as ? { as } : {}), ...(name === 'list' ? { location: null } : {}) });
    assert.equal(tool.isError, undefined, tool.content[0].text);
  }

  const alice = (argv) => withName(cliSquare, 'Alice', argv);
  for (const [name, argv, args] of [
    ['list', ['ls', '--after', toolSquare], { after: toolSquare, location: null }],
    ['perceive', alice(['perceive', '--replace']), { as: 'Alice', replace: true }],
    ['history', withPath(cliSquare, ['history', '--after', 'sideways']), { after: 'sideways' }],
    ['attention', alice(['listen', 'aLICE']), { as: 'Alice', state: 'listen', target: 'aLICE' }],
    ['status', withName(cliSquare, 'bad/', ['status']), { as: 'bad/' }],
    ['mute', alice(['mute', '0m']), { as: 'Alice', duration: '0m' }],
    ['done', withName(cliSquare, '', ['done']), { as: '' }],
  ]) {
    const cli = cliRun(argv);
    const tool = await call(name, args);
    assert.equal(cli.status, 2, `${name}: ${cli.stdout}${cli.stderr}`);
    assert.equal(tool.isError, true, `${name}: ${tool.content[0].text}`);
    const refusal = tool.content[0].text;
    assert.ok(cli.stderr.trim().split('\n').includes(refusal), `${name}: expected ${JSON.stringify(refusal)} in ${cli.stderr}`);
    if (name === 'list') await assert.rejects(discover({ cwd: path.dirname(toolSquare) }, { after: args.after }),
      { code: 'invalid_args', message: 'after must be a relative path' });
  }
});

test('join and perceive keep their receipts when the surface status read fails', async (t) => {
  const squarePath = await buildSquare(t);
  const status = t.mock.method(ApplicationSquare.prototype, 'status', async () => { throw new Error('host unavailable'); });
  const call = await openMcp(t, squarePath);
  const joined = await call('join', { as: 'Bob' });
  assert.equal(joined.isError, undefined);
  assert.match(joined.content[0].text, /you stepped into the square\n\n\S/);
  assert.match(joined.content[0].text, /· perceive with wait to take in new activity/);
  await seed(squarePath, async (square, owner) => {
    const { participant } = await square.join('Alice', { owner });
    await participant.express('for Bob', { mentions: ['Bob'] });
  });
  const perceived = await call('perceive', { as: 'Bob' });
  assert.equal(perceived.isError, undefined);
  assert.match(perceived.content[0].text, /for Bob/);
  assert.equal(status.mock.callCount(), 1);
  await seed(squarePath, async (square, owner) => {
    const bob = await square.participant('Bob', { owner });
    assert.deepEqual((await bob.pending()).activities, []);
  });
});

test('missing seats point to join, but unknown history filters point to status', async t => {
  const squarePath = await buildSquare(t);
  const call = await openMcp(t, squarePath);
  for (const [operation, args, hint] of [
    ['perceive', { as: 'ghost' }, '· join this square first'],
    ['history', { to: 'ghost' }, '· check status to see who is in the square'],
  ]) {
    const response = await call(operation, args);
    assert.equal(response.isError, true);
    assert.equal(response.structuredContent, undefined);
    assert.equal(response.content[0].text, `✕ @ghost has never stepped into this square\n${hint}`);
  }
});

test('behind names unread activity and previews the latest message without consuming it', async t => {
  const squarePath = await buildSquare(t);
  const preview = '🟠'.repeat(400);
  let latestId;
  await seed(squarePath, async (square, owner) => {
    await square.join('Bob', { owner });
    const { participant } = await square.join('Alice', { owner });
    await participant.express('first note', { mentions: ['Bob'] });
    latestId = (await participant.express(preview + 'tail', { mentions: ['Bob'] })).activity.id;
  });
  const call = await openMcp(t, squarePath, at + 7_200_000);
  const result = await call('express', { as: 'Bob', body: 'still unsent' });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, [
    '✕ your words stay unsent — someone spoke while you were away',
    `  · @Alice spoke (2 messages, latest ${latestId}) — 2h ago · "${preview}… (+4 chars)"`,
    '· perceive to take it in, then express again (or express with force to send now)',
  ].join('\n'));
  assert.match((await call('perceive', { as: 'Bob' })).content[0].text, /first note/);
});

test('malformed and missing replies give the same guidance on MCP and CLI, which also saves a draft', async t => {
  const squarePath = await buildSquare(t);
  await seed(squarePath, (square, owner) => square.join('rei', { owner }));
  const call = await openMcp(t, squarePath);
  for (const reply of ['not-an-id', 'act/8']) {
    const result = await call('express', { as: 'rei', reply, body: 'hello' });
    assert.equal(result.isError, true);
    const [error, hint] = result.content[0].text.split('\n');
    assert.match(error, /^✕ Invalid reply:/);
    assert.equal(hint, '· check history to find a valid activity ID, or resend without a reply');
    const cli = run(withName(squarePath, 'rei', ['express', '--reply', reply, 'hello']), { env: envFor(squarePath) });
    assert.equal(cli.status, 2);
    assert.ok(cli.stderr.includes(`${error}\n· draft kept: `), cli.stderr);
    assert.ok(cli.stderr.endsWith(`${hint}\n`));
  }
});

test('copied handles resolve on both surfaces and ambient previews follow receipt audience', async (t) => {
  const cliSquare = await buildSquare(t);
  const toolSquare = await buildSquare(t);
  const call = await openMcp(t, toolSquare);
  const body = `first\n${'x'.repeat(230)} full tail`;
  const flows = [
    async (name, args, as) => {
      const command = as ? withName(cliSquare, as, [name, ...args]) : withPath(cliSquare, [name, ...args]);
      const result = run(command, { env: envFor(cliSquare) });
      return { error: result.status !== 0, text: result.stdout || result.stderr };
    },
    async (name, args, as) => {
      const result = await call(name, { ...args, ...(as ? { as } : {}) });
      return { error: result.isError === true, text: result.content[0].text };
    },
  ];
  for (const [index, invoke] of flows.entries()) {
    const runStep = async (name, argv, params, as, cliName = name) => {
      const result = await invoke(index === 0 ? cliName : name, index === 0 ? argv : params, as);
      assert.equal(result.error, false, result.text);
      return result.text;
    };
    for (const as of ['@lead', '@Bob']) await runStep('join', [], {}, as);
    const express = await runStep('express', ['--mention', '@Bob', body], { mentions: ['@Bob'], body }, '@lead');
    assert.match(express, /act\/2/);
    const joined = await runStep('join', [], {}, '@newcomer');
    const ambient = await runStep('status', [], {}, '@newcomer');
    const preview = `talked to @Bob · first ${'x'.repeat(94)}…`;
    assert.ok(joined.includes(preview), joined);
    assert.ok(ambient.includes(preview), ambient);
    assert.match(ambient, /use history for act\/2 to read the full body/);
    const directed = await runStep('status', [], {}, '@Bob');
    assert.ok(directed.includes('x'.repeat(194)), directed);
    assert.doesNotMatch(directed, /full tail/);
    const history = await runStep('history', ['--from', '@lead', '--to', '@Bob'], { from: ['@lead'], to: '@Bob' });
    assert.match(history, /full tail/);
    const perceived = await runStep('perceive', ['--from', '@lead'], { from: ['@lead'] }, '@Bob');
    assert.match(perceived, /full tail/);
    const attention = await runStep('attention', ['@lead'], { state: 'listen', target: '@lead' }, '@Bob', 'listen');
    assert.match(attention, /@lead/);
    const invalid = await invoke('history', index === 0 ? ['--from', '@@lead'] : { from: ['@@lead'] });
    assert.equal(invalid.error, true, invalid.text);
    assert.match(invalid.text, /Invalid name/);
  }
});

test('reply-only speech names the author in newcomer join and outsider status', async (t) => {
  const squarePath = await buildSquare(t);
  let originalId;
  await seed(squarePath, async (square, owner) => {
    const { participant: bob } = await square.join('Bob', { owner });
    const { participant: alice } = await square.join('Alice', { owner });
    originalId = (await bob.express('proposal')).activity.id;
    const reply = await alice.express('reply only\non two lines', { reply: originalId });
    assert.deepEqual(reply.activity.mentions, []);
  });
  const call = await openMcp(t, squarePath);
  const joined = run(withName(squarePath, 'newcomer', ['join']), { env: envFor(squarePath) });
  assert.equal(joined.status, 0, joined.stderr);
  assert.match(joined.stdout, /talked to @Bob · reply only on two lines/);
  const status = await call('status', { as: 'newcomer' });
  assert.equal(status.isError, undefined, status.content[0].text);
  assert.match(status.content[0].text, /talked to @Bob · reply only on two lines/);

  await seed(squarePath, async (square, owner) => {
    const alice = await square.participant('Alice', { owner });
    const { activity } = await alice.express('reply with mention', { reply: originalId, mentions: ['bob'] });
    const bob = await square.participant('Bob', { owner });
    const heard = (await bob.perceive({ ids: [activity.id] })).activities[0];
    assert.equal(heard.replyTo, 'Bob');
    const archived = (await square.history({ ids: [activity.id] })).activities[0];
    assert.deepEqual(archived, activity);
  });
  const again = await call('status', { as: 'newcomer' });
  assert.match(again.content[0].text, /talked to @Bob · reply with mention/);
});

test('history gives the exact direction and cursor for a filtered page on MCP and CLI', async (t) => {
  const squarePath = await buildSquare(t);
  const tail = `${'x'.repeat(300)} REAL-TAIL`;
  let earlier, later;
  await seed(squarePath, async (square, body) => {
    const { participant } = await square.join('rei', { owner: body });
    earlier = (await participant.express(`needle 7 ${tail}`, { force: true })).activity.id;
    await participant.express(`hay ${'y'.repeat(300)}`, { force: true });
    later = (await participant.express(`needle 9 ${'z'.repeat(300)} REAL-TAIL`, { force: true })).activity.id;
  });
  const call = await openMcp(t, squarePath);
  const query = { search: '/needle \\d+/', maxChars: 20, limit: 1 };
  const first = (await call('history', query)).content[0].text;
  assert.ok(first.includes(`· ${later} was clipped at 20 chars — use history for ${later} with maxChars 319 to read the full body`), first);
  assert.ok(first.endsWith('· more history available — use history with before ' + later + '\n'), first);
  const cli = run(withPath(squarePath, ['history', '--search', query.search, '--max-chars', '20', '--limit', '1']), { env: envFor(squarePath) });
  assert.equal(cli.stdout, first);
  const forward = (await call('history', { ...query, after: 'act/0' })).content[0].text;
  assert.ok(forward.endsWith('· more history available — use history with after ' + earlier + '\n'), forward);
  const second = (await call('history', { ...query, before: later })).content[0].text;
  assert.ok(second.includes(earlier), second);
  const expanded = (await call('history', { ids: [earlier], context: 1 })).content[0].text;
  assert.ok(expanded.includes('REAL-TAIL'), expanded);
  const clipped = (await call('history', { ids: [earlier, later], maxChars: 20 })).content[0].text;
  assert.match(clipped, /2 activities were clipped at 20 chars — use history with maxChars 319 to read full bodies/);
});
