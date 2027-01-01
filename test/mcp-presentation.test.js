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
import { renderPerceiveTool } from '../dist/surfaces/perceive-presentation.js';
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
    await (await square.participant('bob', { owner: body })).listen({ target: 'rei' });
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
    ...['listen', 'ignore', 'unlisten'].map(verb => [verb, [verb, 'Bob'], { target: 'Bob' }]),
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
    ...['listen', 'ignore', 'unlisten'].map(verb => [verb, alice([verb, 'aLICE']), { as: 'Alice', target: 'aLICE' }]),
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

test('MCP express lands metadata without requiring a body and rejects non-objects', async t => {
  const squarePath = await buildSquare(t);
  await seed(squarePath, (square, owner) => square.join('Bob', { owner }));
  const call = await openMcp(t, squarePath);
  for (const metadata of [null, 7, []]) {
    const refused = await call('express', { metadata });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /metadata must be a non-null JSON object/);
  }
  assert.equal((await call('express')).content[0].text, '✕ body is required');
  const malformed = await call('express', { reply: 'not-an-id' });
  assert.equal(malformed.isError, true);
  assert.match(malformed.content[0].text, /body is required/);
  assert.match(malformed.content[0].text, /reply must be an activity id/);
  const metadata = JSON.parse('{"__proto__":{"keep":"this"},"tag":[false,null]}');
  const sent = await call('express', { metadata });
  assert.equal(sent.isError, undefined, sent.content[0].text);
  assert.ok(sent.content[0].text.includes(`● @Bob · ${sent.structuredContent.ref} ·`));
  await seed(squarePath, async square => {
    const { activities } = await square.history();
    assert.deepEqual(activities.filter(a => a.kind === 'say').map(a => [a.body, a.metadata]), [[undefined, metadata]]);
  });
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

test('MCP perceive cards separate directed and listened receipts from explicit history', async t => {
  const squarePath = await buildSquare(t);
  const call = await openMcp(t, squarePath);
  for (const as of ['Alice', 'Bob']) await call('join', { as });
  const speech = { as: 'Alice', body: 'direct\n\n  second line', mentions: ['Bob'] };
  const sent = await call('express', speech);
  assert.equal(sent.isError, undefined, sent.content[0].text);
  const { ref } = sent.structuredContent;
  assert.deepEqual(sent.structuredContent, { ref, author: '@Alice', label: '→ @Bob' });
  const duplicate = await call('express', speech);
  assert.deepEqual(duplicate.structuredContent, { ref, author: '@Alice', label: '→ @Bob', notice: '○ already landed · not sent again' });
  assert.match(duplicate.content[0].text, /already landed/);

  await call('join', { as: 'Faye' });
  const messyReply = await call('express', {
    as: 'Bob', body: 'answering with extras', reply: ref, mentions: ['Bob', 'Alice', 'Faye', 'Faye', 'ghost'], force: true,
  });
  assert.equal(messyReply.isError, undefined, messyReply.content[0].text);
  assert.deepEqual(messyReply.structuredContent, {
    ref: messyReply.structuredContent.ref,
    author: '@Bob',
    label: `↩ @Alice ${ref} → @Faye`,
    notice: '⚠ @ghost is not in this square.',
  });

  const archivedBody = `from history\n${'x'.repeat(120)} FULL TAIL`;
  const archived = await call('express', { as: 'Alice', body: archivedBody, reply: ref });
  await call('listen', { as: 'Bob', target: 'Alice' });
  const listened = await call('express', { as: 'Alice', body: 'listened words' });
  const first = await call('perceive', { as: 'Bob', limit: 1 });
  assert.equal(first.isError, undefined, first.content[0].text);
  assert.deepEqual(first.structuredContent, {
    rows: [{ author: '@Alice', ref, time: 'just now', body: speech.body, direct: true, label: '→ @Bob' }], remaining: 1,
  });
  assert.match(first.content[0].text, /1 matching activity remains/);
  const report = await call('perceive', { as: 'Bob' });
  assert.deepEqual(report.structuredContent.rows.map(row => [row.ref, row.body, row.direct]), [
    [listened.structuredContent.ref, 'listened words', false],
  ]);
  assert.doesNotMatch(report.content[0].text, /FULL TAIL/);
  assert.equal(report.structuredContent.remaining, undefined);
  assert.deepEqual((await call('perceive', { as: 'Bob' })).structuredContent, { rows: [], summary: 'nothing new' });

  const ids = [archived.structuredContent.ref];
  const fromHistory = await call('perceive', { as: 'Bob', ids });
  assert.deepEqual(fromHistory.structuredContent, {
    rows: [{ author: '@Alice', ref: ids[0], time: 'just now', body: archivedBody, direct: false, label: `↩ ${ref}` }],
    stopNotice: `${ids[0]} was not addressed to you (shown from history; nothing consumed)`,
  });
  assert.match(fromHistory.content[0].text, /FULL TAIL/);
  assert.deepEqual((await call('perceive', { as: 'Bob', ids })).structuredContent, fromHistory.structuredContent);
});

test('perceive card and text share one bounded ambient preview and settled stop facts', () => {
  const activity = { id: 'act/2', kind: 'say', actor: 'Alice', at,
    body: `first\n${'🟠'.repeat(120)} PRIVATE TAIL`, mentions: ['Bob'], perception: 'presence', via: 'mention' };
  const state = { location: 'test.square', participant: 'Cora', now: at, standingCount: 3, remaining: 0 };
  const ambient = renderPerceiveTool({ ...state, reason: 'drained', activities: [activity] }, { mention: true });
  const body = `first ${'🟠'.repeat(94)}…`;
  assert.deepEqual(ambient.card, { rows: [{ author: '@Alice', ref: activity.id, time: 'just now', body, direct: false, label: '→ @Bob' }] });
  assert.ok(ambient.text.endsWith(`● @Alice → @Bob · act/2 · just now\n  ${body}\n`));
  assert.doesNotMatch(JSON.stringify(ambient), /PRIVATE TAIL/);

  for (const [reason, text, facts] of [
    ['drained', 'nothing new', { summary: 'nothing new' }],
    ['quorum', 'everyone else has left', { summary: 'everyone else has left' }],
    ['idle', '2m of quiet', { summary: 'nothing new', quietLabel: 'quiet 2m' }],
    ['already-active', 'you are already perceiving', { stopNotice: /^you are already perceiving\n/ }],
    ['replaced', 'a newer perceive took over', { stopNotice: 'a newer perceive took over' }],
  ]) {
    const rendered = renderPerceiveTool({ ...state, reason, activities: [] }, { wait: '2m' });
    assert.ok(rendered.text.includes(text), rendered.text);
    const { stopNotice } = facts;
    if (stopNotice instanceof RegExp) assert.match(rendered.card.stopNotice, stopNotice);
    else assert.deepEqual(rendered.card, { rows: [], ...facts });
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
  assert.equal(Object.hasOwn(result, 'structuredContent'), false);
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
    const runStep = async (name, argv, params, as) => {
      const result = await invoke(name, index === 0 ? argv : params, as);
      assert.equal(result.error, false, result.text);
      return result.text;
    };
    for (const as of ['@lead', '@Bob']) await runStep('join', [], {}, as);
    const express = await runStep('express', ['--mention', '@Bob', body], { mentions: ['@Bob'], body }, '@lead');
    assert.match(express, /● @lead → @Bob · act\/2 ·/);
    const joined = await runStep('join', [], {}, '@newcomer');
    const ambient = await runStep('status', [], {}, '@newcomer');
    const preview = `first ${'x'.repeat(94)}…`;
    for (const text of [joined, ambient]) {
      assert.match(text, /● @lead → @Bob · act\/2 ·/);
      assert.ok(text.includes(preview), text);
      assert.doesNotMatch(text, /full tail/);
    }
    assert.match(ambient, /use history for act\/2 to read the full body/);
    const directed = await runStep('status', [], {}, '@Bob');
    assert.ok(directed.includes('x'.repeat(194)), directed);
    assert.doesNotMatch(directed, /full tail/);
    const history = await runStep('history', ['--from', '@lead', '--to', '@Bob'], { from: ['@lead'], to: '@Bob' });
    assert.match(history, /full tail/);
    const perceived = await runStep('perceive', ['--from', '@lead'], { from: ['@lead'] }, '@Bob');
    assert.match(perceived, /full tail/);
    const listened = await runStep('listen', ['@lead'], { target: '@lead' }, '@Bob');
    assert.match(listened, /turns an ear toward @lead/);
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
  assert.ok(joined.stdout.includes(`● @Alice ↩ @Bob ${originalId} ·`));
  assert.match(joined.stdout, /\n  reply only on two lines/);
  const status = await call('status', { as: 'newcomer' });
  assert.equal(status.isError, undefined, status.content[0].text);
  assert.ok(status.content[0].text.includes(`● @Alice ↩ @Bob ${originalId} ·`));
  assert.match(status.content[0].text, /\n    reply only on two lines/);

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
  assert.ok(again.content[0].text.includes(`● @Alice ↩ @Bob ${originalId} ·`));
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
