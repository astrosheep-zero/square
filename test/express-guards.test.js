import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { Square, SquareError } from '../dist/index.js';
import { DeliveryLedger } from '../dist/ledger/delivery-ledger.js';
import { decideAct, unreadActivitySummaries } from '../dist/core/decisions.js';
import { recoveryObservation } from '../dist/core/observations.js';
import { DUPLICATE_EXPRESS_WINDOW_MS, UNREAD_BLOCK_GRACE_MS } from '../dist/core/runtime.js';
import { renderExpression, renderFailureLines } from '../dist/surfaces/operation-presentation.js';
import { createSquareMcpServer } from '../dist/surfaces/mcp.js';
import squarePiExtension from '../plugins/pi/square-pi.js';
import { persistSquare, run, withName } from './square-cli-helpers.js';

function clockAt(initial = 1000) {
  let current = initial;
  return {
    now: () => current,
    set: (value) => { current = value; },
    advance: (delta) => { current += delta; return current; },
  };
}

test('listen-only unread activity never blocks express while status, perceive, recovery, and unread context still observe it', async (t) => {
  const clock = clockAt(1000);
  const square = Square.inMemory({ markdown: 'listen guard', clock: clock.now });
  t.after(() => square.close());
  const alice = (await square.join('Alice', { owner: 'test:alice' })).participant;
  const bob = (await square.join('Bob', { owner: 'test:bob' })).participant;
  const cara = (await square.join('Cara', { owner: 'test:cara' })).participant;

  await bob.listen({ target: 'Alice' });
  clock.set(2000);
  const heard = (await alice.express('ambient update for listeners')).activity;
  const overheard = (await alice.express('talking to @Cara', { mentions: ['Cara'] })).activity;

  // Well past the unread block grace window: listen-only activity must not block Bob.
  clock.set(2000 + UNREAD_BLOCK_GRACE_MS + 10_000);

  const beforeStatus = await square.status({ viewer: 'Bob' });
  const bobSummary = beforeStatus.participants.find((p) => p.name === 'Bob');
  assert.equal(bobSummary.unreadActivityCount, 2);
  assert.equal(bobSummary.pendingMentionCount, 2);

  // Recovery observation retains all directed unread summaries (including listen).
  const recovered = await square.recovery('Bob');
  assert.equal(recovered.activitySummaries.length, 1);
  assert.equal(recovered.activitySummaries[0].name, 'Alice');
  assert.equal(recovered.activitySummaries[0].count, 2);

  // Direct-only summary excludes listen-only activity; Bob's express succeeds without force.
  const directSummaries = (await square.resource.artifact.read((facts) =>
    unreadActivitySummaries(facts, 'Bob', clock.now(), { directOnly: true }))).value;
  assert.deepEqual(directSummaries, []);

  const sent = await bob.express('speaking freely despite unread listen');
  assert.equal(sent.deduplicated, undefined);
  assert.deepEqual(sent.context.activities.map((item) => item.id), [heard.id, overheard.id]);

  // Perceive still delivers both listen activities (while mention-only perceive skips them).
  assert.deepEqual((await bob.perceive({ mention: true })).activities, []);
  const perceived = await bob.perceive();
  assert.deepEqual(perceived.activities.map((item) => [item.id, item.via]), [
    [heard.id, 'attention'],
    [overheard.id, 'attention'],
  ]);
  assert.deepEqual((await cara.perceive()).activities.map((item) => [item.id, item.via]), [
    [overheard.id, 'mention'],
  ]);
});

test('direct mention and reply unread still block express, and listen traffic neither triggers nor masks the block', async (t) => {
  const clock = clockAt(1000);
  const square = Square.inMemory({ markdown: 'direct guard', clock: clock.now });
  t.after(() => square.close());
  const alice = (await square.join('Alice', { owner: 'test:alice' })).participant;
  const bob = (await square.join('Bob', { owner: 'test:bob' })).participant;
  const cara = (await square.join('Cara', { owner: 'test:cara' })).participant;
  const dan = (await square.join('Dan', { owner: 'test:dan' })).participant;

  await bob.listen({ target: 'Alice' });
  const bobOpening = (await bob.express('opening question')).activity;

  // Case 1: old listen (> 90s) + fresh mention (within 90s grace) must NOT block.
  clock.set(2000);
  await alice.express('old listen chatter');
  clock.set(2000 + UNREAD_BLOCK_GRACE_MS + 5000);
  await cara.express('fresh mention @Bob', { mentions: ['Bob'] });
  clock.advance(5000);
  const allowed = await bob.express('allowed during mention grace');
  assert.equal(allowed.deduplicated, undefined);

  // Case 2: old mention (> 90s) + fresh listen (within 90s grace) MUST block,
  // and the refusal summaries must list only the direct sender, never the listen sender.
  clock.advance(UNREAD_BLOCK_GRACE_MS + 5000);
  await alice.express('very recent listen chatter');
  clock.advance(1000);
  let blockedError;
  await assert.rejects(() => bob.express('should block on old mention'), (error) => {
    blockedError = error;
    return error instanceof SquareError && error.code === 'behind';
  });
  assert.deepEqual(blockedError.facts.activitySummaries.map((item) => item.name), ['Cara']);
  const refusalText = renderFailureLines(blockedError).join('\n');
  assert.match(refusalText, /@Cara/);
  assert.doesNotMatch(refusalText, /@Alice/);

  // Force still bypasses the direct unread block.
  const forced = await bob.express('deliberately forced', { force: true });
  assert.equal(forced.deduplicated, undefined);

  // Consume Cara's mention, then verify direct reply also blocks past the grace window.
  await bob.perceive({ mention: true });
  clock.advance(1000);
  await dan.express('direct reply to Bob', { reply: bobOpening.id });
  clock.advance(UNREAD_BLOCK_GRACE_MS + 1);
  await assert.rejects(() => bob.express('blocked by direct reply'), (error) => {
    assert.equal(error.code, 'behind');
    assert.deepEqual(error.facts.activitySummaries.map((item) => item.name), ['Dan']);
    return true;
  });

  // Perceiving the reply clears the block even if Alice's listen unread remains unperceived.
  await bob.perceive({ mention: true });
  const afterClear = await bob.express('reply seen, listen still unread');
  assert.equal(afterClear.deduplicated, undefined);
  assert.ok((await bob.pending()).activities.every((item) => item.via === 'attention'));
});

test('historical Format13 bell route does not trigger the express unread block guard', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'square-bell-guard-'));
  const file = path.join(dir, 'bell.square');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fixture = new URL('./fixtures/format13-historical-bell.square.gz', import.meta.url);
  fs.writeFileSync(file, gunzipSync(fs.readFileSync(fixture)));
  const square = await Square.at({
    path: file,
    ledgerLocation: path.join(dir, 'delivery.sqlite'),
    clock: () => 123456789 + UNREAD_BLOCK_GRACE_MS + 60_000,
  });
  t.after(() => square.close());
  const decision = (await square.resource.artifact.read((facts) =>
    decideAct(facts, { name: 'Bob', body: 'not blocked by historical bell', force: false, now: 123456789 + UNREAD_BLOCK_GRACE_MS + 60_000 }))).value;
  assert.equal(decision.type, 'sent');
  // Recovery observation still sees the historical bell.
  const recovered = (await square.resource.artifact.read((facts) =>
    recoveryObservation(facts, 'Bob', 123456789 + UNREAD_BLOCK_GRACE_MS + 60_000))).value;
  assert.equal(recovered.activitySummaries.length, 1);
});

test('short-window duplicate suppression deduplicates identical express across payload fields, clock boundaries, and force', async (t) => {
  const clock = clockAt(10_000);
  const square = Square.inMemory({ markdown: 'dedup', clock: clock.now });
  t.after(() => square.close());
  const alice = (await square.join('Alice', { owner: 'test:alice' })).participant;
  const bob = (await square.join('Bob', { owner: 'test:bob' })).participant;
  const target = (await bob.express('seed')).activity;

  // 1. Identical body + mentions + reply + metadata (different key order) within window -> deduplicated.
  clock.set(20_000);
  const first = await alice.express('hello @Bob', {
    mentions: ['Bob'],
    reply: target.id,
    metadata: { a: 1, nested: { x: true, y: [1, 2] } },
    force: true,
  });
  assert.equal(first.deduplicated, undefined);
  assert.equal(first.noAudience, undefined);
  const revisionAfterFirst = await square.resource.artifact.revision();

  // At delta = 0, delta = 14999, with mixed-case mention spelling and force: false / true -> deduplicated.
  for (const [at, force] of [[20_000, false], [20_000 + DUPLICATE_EXPRESS_WINDOW_MS - 1, true]]) {
    clock.set(at);
    const dup = await alice.express('hello @Bob', {
      mentions: ['bob'],
      reply: target.id,
      metadata: { nested: { y: [1, 2], x: true }, a: 1 },
      force,
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.activity.id, first.activity.id);
    assert.equal(dup.activity.at, first.activity.at);
    assert.equal(dup.ownActivityCount, 1);
    assert.equal(dup.hint, undefined);
    assert.equal(await square.resource.artifact.revision(), revisionAfterFirst);
  }

  // Intervening message from another participant does not break Alice's own duplicate detection.
  clock.set(20_500);
  await bob.express('interleaved from Bob', { force: true });
  clock.set(21_000);
  const dupAfterBob = await alice.express('hello @Bob', {
    mentions: ['Bob'],
    reply: target.id,
    metadata: { a: 1, nested: { x: true, y: [1, 2] } },
  });
  assert.equal(dupAfterBob.deduplicated, true);
  assert.equal(dupAfterBob.activity.id, first.activity.id);

  // Different participant sending the exact same payload immediately is NOT deduplicated.
  const bobSame = await bob.express('hello @Bob', {
    mentions: ['Bob'],
    reply: target.id,
    metadata: { a: 1, nested: { x: true, y: [1, 2] } },
    force: true,
  });
  assert.equal(bobSame.deduplicated, undefined);
  assert.notEqual(bobSame.activity.id, first.activity.id);

  // Exact boundary (delta === DUPLICATE_EXPRESS_WINDOW_MS) lands a new activity.
  clock.set(20_000 + DUPLICATE_EXPRESS_WINDOW_MS);
  const afterWindow = await alice.express('hello @Bob', {
    mentions: ['Bob'],
    reply: target.id,
    metadata: { a: 1, nested: { x: true, y: [1, 2] } },
    force: true,
  });
  assert.equal(afterWindow.deduplicated, undefined);
  assert.notEqual(afterWindow.activity.id, first.activity.id);
  assert.equal(afterWindow.ownActivityCount, 2);

  // Backwards clock does not falsely suppress.
  clock.set(20_000 + DUPLICATE_EXPRESS_WINDOW_MS - 1);
  const backwards = await alice.express('hello @Bob', {
    mentions: ['Bob'],
    reply: target.id,
    metadata: { a: 1, nested: { x: true, y: [1, 2] } },
    force: true,
  });
  assert.equal(backwards.deduplicated, undefined);
  assert.notEqual(backwards.activity.id, afterWindow.activity.id);
});

test('duplicate suppression distinguishes body, mentions, reply, metadata, intervening own say, and rejoin', async (t) => {
  const clock = clockAt(50_000);
  const square = Square.inMemory({ markdown: 'distinguish', clock: clock.now });
  t.after(() => square.close());
  const alice = (await square.join('Alice', { owner: 'test:alice' })).participant;
  const bob = (await square.join('Bob', { owner: 'test:bob' })).participant;
  const seed = (await bob.express('seed')).activity;

  const base = await alice.express('same text @Bob', { force: true });
  assert.deepEqual(base.activity.mentions, ['Bob']);

  // Different mentions (explicit empty list leaves @Bob literal) -> lands.
  const bare = await alice.express('same text @Bob', { mentions: [], force: true });
  assert.equal(bare.deduplicated, undefined);
  assert.notEqual(bare.activity.id, base.activity.id);

  // Different reply -> lands.
  const withReply = await alice.express('same text @Bob', { mentions: [], reply: seed.id, force: true });
  assert.equal(withReply.deduplicated, undefined);
  assert.notEqual(withReply.activity.id, bare.activity.id);

  // Different metadata -> lands.
  const withMeta1 = await alice.express('same text @Bob', { mentions: [], reply: seed.id, metadata: { v: 1 }, force: true });
  const withMeta2 = await alice.express('same text @Bob', { mentions: [], reply: seed.id, metadata: { v: 2 }, force: true });
  assert.equal(withMeta1.deduplicated, undefined);
  assert.equal(withMeta2.deduplicated, undefined);
  assert.notEqual(withMeta2.activity.id, withMeta1.activity.id);

  // Metadata-only express deduplicates when equal, lands when changed.
  const metaOnly1 = await alice.express({ metadata: { op: 'ping', n: 1 }, force: true });
  const metaOnlyDup = await alice.express({ metadata: { n: 1, op: 'ping' }, force: true });
  const metaOnlyDiff = await alice.express({ metadata: { op: 'ping', n: 2 }, force: true });
  assert.equal(metaOnlyDup.deduplicated, true);
  assert.equal(metaOnlyDup.activity.id, metaOnly1.activity.id);
  assert.equal(metaOnlyDiff.deduplicated, undefined);
  assert.notEqual(metaOnlyDiff.activity.id, metaOnly1.activity.id);

  // Own intervening say resets duplicate detection: A -> B -> A lands both As.
  const a1 = await alice.express('phrase A', { force: true });
  await alice.express('phrase B', { force: true });
  const a2 = await alice.express('phrase A', { force: true });
  assert.equal(a2.deduplicated, undefined);
  assert.notEqual(a2.activity.id, a1.activity.id);

  // Leaving and rejoining resets duplicate detection.
  await alice.done();
  const rejoined = (await square.join('Alice', { owner: 'test:alice' })).participant;
  const afterRejoin = await rejoined.express('phrase A', { force: true });
  assert.equal(afterRejoin.deduplicated, undefined);
  assert.notEqual(afterRejoin.activity.id, a2.activity.id);
});

test('duplicate suppression precedes throttling and prevents duplicate delivery under concurrency', async (t) => {
  const clock = clockAt(100_000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'square-dedup-delivery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledgerLocation = path.join(dir, 'delivery.sqlite');
  const squarePath = path.join(dir, 'room.square');
  const square = await Square.build({
    path: squarePath,
    markdown: 'limits',
    throttlePerMinute: 1,
    ledgerLocation,
    clock: clock.now,
  });
  t.after(() => square.close());

  const alice = (await square.join('Alice', { owner: 'test:alice' })).participant;
  const bob = (await square.join('Bob', { owner: 'test:bob' })).participant;

  // Concurrent identical calls: only one lands, one deduplicates, neither is throttled, and Bob gets only one card.
  const results = await Promise.all([
    alice.express('once only @Bob', { mentions: ['Bob'], noWait: true }),
    alice.express('once only @Bob', { mentions: ['Bob'], noWait: true }),
  ]);
  assert.equal(results[0].activity.id, results[1].activity.id);
  assert.equal(results.filter((r) => r.deduplicated === true).length, 1);
  assert.equal(results.filter((r) => r.deduplicated === undefined).length, 1);

  const says = (await square.history({ limit: 100 })).activities.filter((a) => a.kind === 'say');
  assert.equal(says.length, 1);

  // A subsequent retry within the window still deduplicates instead of being throttled.
  clock.advance(5000);
  const retry = await alice.express('once only @Bob', { mentions: ['Bob'], noWait: true });
  assert.equal(retry.deduplicated, true);
  assert.equal(retry.activity.id, results[0].activity.id);

  await assert.rejects(() => alice.express('different second say', { noWait: true }), { code: 'throttled' });

  // Verify the delivery ledger has only one pending card for Bob, and Bob perceives only one activity.
  const ledger = await DeliveryLedger.open({ location: ledgerLocation, clock: clock.now });
  t.after(() => ledger.close());
  const session = await ledger.session('test:bob');
  const pendingCards = await ledger.pending('test:bob', { generation: session.generation });
  assert.equal(pendingCards.length, 1);
  const bobPerceived = await bob.perceive();
  assert.equal(bobPerceived.activities.length, 1);
  assert.equal(bobPerceived.activities[0].id, results[0].activity.id);
});

test('a reply excludes only the answered item from its receipt, before paging and without consuming it', async t => {
  const square = Square.inMemory({ markdown: 'reply context', clock: () => 1_000 });
  t.after(() => square.close());
  const { participant: alice } = await square.join('Alice', { owner: 'test:reply-alice' });
  const { participant: bob } = await square.join('Bob', { owner: 'test:reply-bob' });
  const ask = async body => (await alice.express(body, { mentions: ['Bob'] })).activity.id;
  const sole = await ask('one question');
  const first = await bob.express('one answer', { reply: sole });
  assert.deepEqual(first.context, { activities: [], remaining: 0 });
  assert.doesNotMatch(renderExpression(first), /Unread context/);
  assert.deepEqual((await bob.perceive()).activities.map(a => a.id), [sole]);

  const others = [];
  for (let i = 0; i < 6; i++) others.push(await ask(`another question ${i}`));
  const answered = await ask('latest question');
  const answer = () => bob.express('latest answer', { reply: answered });
  const sent = await answer();
  const duplicate = await answer();
  assert.equal(duplicate.deduplicated, true);
  assert.deepEqual(duplicate.activity, sent.activity);
  for (const receipt of [sent, duplicate]) {
    assert.deepEqual(receipt.context.activities.map(a => a.id), others.slice(1));
    assert.equal(receipt.context.remaining, 1);
    const [, preview] = renderExpression(receipt).split('Unread context');
    assert.ok(preview.includes('1 more unread'), preview);
    assert.ok(!preview.includes(answered), preview);
  }
  assert.deepEqual((await bob.perceive()).activities.map(a => a.id), [...others, answered]);
});

test('CLI, MCP, and Pi share narrowed unread guard and deduplicated express presentation', async (t) => {
  let now = 1000;
  const file = await persistSquare(async ({ square, body }) => {
    const alice = (await square.join('Alice', { owner: body })).participant;
    const bob = (await square.join('Bob', { owner: 'test:bob-cli' })).participant;
    await alice.listen({ target: 'Bob' });
    await bob.express('listen-only note from Bob');
  }, { clock: () => now });

  // CLI: > 90s after listen-only note, Alice can express without --force.
  const t1 = String(1000 + UNREAD_BLOCK_GRACE_MS + 10_000);
  const firstCli = run(withName(file, 'Alice', ['express', 'cli message']), { env: { SQUARE_NOW_MS: t1 } });
  assert.equal(firstCli.status, 0, firstCli.stdout + firstCli.stderr);
  assert.match(firstCli.stdout, /● @Alice · act\/\d+ ·/);
  const landedId = /act\/\d+/.exec(firstCli.stdout)[0];

  // CLI: repeating identical express within 15s exits 0, suppresses duplicate, saves no draft.
  const t2 = String(Number(t1) + 5000);
  const dupCli = run(withName(file, 'Alice', ['express', 'cli message']), { env: { SQUARE_NOW_MS: t2 } });
  assert.equal(dupCli.status, 0, dupCli.stdout + dupCli.stderr);
  assert.ok(dupCli.stdout.includes(`● @Alice · ${landedId} ·`));
  assert.match(dupCli.stdout, /○ already landed · not sent again/);
  assert.doesNotMatch(dupCli.stdout + dupCli.stderr, /draft kept/);

  // MCP: shares the exact same deduplicated presentation and narrowed unread guard.
  const cwd = path.dirname(file);
  const mcpNow = Number(t1) + 6000;
  const owner = `codex:${encodeURIComponent(path.resolve(file))}`;
  const server = createSquareMcpServer({ cwd, owner, clock: () => mcpNow });
  const client = new Client({ name: 'dedup-mcp-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => { await client.close(); await server.close(); });

  const dupMcp = await client.callTool({ name: 'express', arguments: { location: file, as: 'Alice', body: 'cli message' } });
  assert.equal(dupMcp.isError, undefined);
  assert.ok(dupMcp.content[0].text.includes(`● @Alice · ${landedId} ·`));
  assert.match(dupMcp.content[0].text, /○ already landed · not sent again/);

  // Verify only one say from Alice landed in history.
  const square = await Square.at({ path: file });
  t.after(() => square.close());
  const aliceSays = (await square.history({ from: ['Alice'], limit: 100 })).activities.filter((a) => a.kind === 'say');
  assert.equal(aliceSays.length, 1);

  // Pi: square_express shares the exact same deduplicated presentation and does not post a second copy.
  const tools = new Map();
  squarePiExtension({ registerTool: (tool) => tools.set(tool.name, tool), registerFlag() {}, getFlag() {}, on() {} });
  const piCtx = { cwd, sessionManager: { getSessionId: () => 'pi-dedup-session' } };
  const piJoined = await tools.get('square_join').execute('join-1', { location: file, as: 'PiUser' }, undefined, undefined, piCtx);
  assert.equal(piJoined.isError, undefined, piJoined.content[0].text);
  const piFirst = await tools.get('square_express').execute('exp-1', { location: file, as: 'PiUser', body: 'pi message' }, undefined, undefined, piCtx);
  assert.equal(piFirst.isError, undefined, piFirst.content[0].text);
  const piId = /act\/\d+/.exec(piFirst.content[0].text)[0];
  const piDup = await tools.get('square_express').execute('exp-2', { location: file, as: 'PiUser', body: 'pi message' }, undefined, undefined, piCtx);
  assert.equal(piDup.isError, undefined, piDup.content[0].text);
  assert.ok(piDup.content[0].text.includes(`● @PiUser · ${piId} ·`));
  assert.match(piDup.content[0].text, /○ already landed · not sent again/);
  const piSays = (await square.history({ from: ['PiUser'], limit: 100 })).activities.filter((a) => a.kind === 'say');
  assert.equal(piSays.length, 1);
});
