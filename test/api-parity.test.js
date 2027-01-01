import assert from 'node:assert/strict';
import test from 'node:test';

import { Square, selectOwnSeat } from '../dist/api/square-api.js';
import { DeliveryLedger } from '../dist/ledger/delivery-ledger.js';
import { renderJoinResult, renderStatusResult } from '../dist/surfaces/operation-presentation.js';
import { renderPerceiveTool } from '../dist/surfaces/perceive-presentation.js';

const owner = `test:${'api-parity'}`;

async function memory(t) {
  const square = Square.inMemory({ markdown: 'archive' });
  t.after(() => square.close());
  return square;
}

test('history defaults to ten, accepts a larger page, and leaves pending untouched', async (t) => {
  const square = await memory(t);
  const alice = (await square.join('Alice', { owner })).participant;
  const bob = (await square.join('Bob', { owner })).participant;
  for (let index = 0; index < 12; index++) await alice.express(`message ${index}`, { force: true });
  await bob.express('for Alice', { force: true, mentions: ['Alice'] });
  const pending = await alice.pending();
  assert.equal(pending.activities.length, 1);

  const recent = await square.history();
  assert.deepEqual(recent.activities.map((activity) => activity.id),
    Array.from({ length: 10 }, (_value, index) => `act/${index + 5}`));
  assert.equal(recent.totalMatches, 15);
  assert.deepEqual(recent.continuation, { direction: 'before', cursor: 'act/5', limit: 10 });
  assert.equal((await square.history({ limit: 20 })).activities.length, 15);
  assert.deepEqual(await alice.pending(), pending);
});

test('a stale participant handle cannot speak after done or rejoin', async (t) => {
  const square = await memory(t);
  const alice = (await square.join('Alice', { owner })).participant;
  await alice.done();
  await assert.rejects(alice.express('stale handle'), { code: 'already_joined' });
  const rejoined = (await square.join('Alice', { owner })).participant;
  await assert.rejects(alice.express('old generation after rejoin'), { code: 'already_joined' });
  assert.equal((await rejoined.express('back', { force: true })).activity.id, 'act/3');
});

test('join refuses an omitted or blank name without adding history', async (t) => {
  const square = Square.inMemory({ markdown: 'explicit-name' });
  t.after(() => square.close());
  const before = (await square.history()).activities.length;
  await assert.rejects(square.join(undefined, { owner }), { code: 'invalid_args' });
  await assert.rejects(square.join('', { owner }), { code: 'invalid_name' });
  await assert.rejects(square.join('   ', { owner }), { code: 'invalid_name' });
  assert.equal((await square.history()).activities.length, before);
  assert.equal((await square.join('Defaulted', { owner })).kind, 'joined');
  assert.equal((await selectOwnSeat(square, owner)).name, 'Defaulted');
  await assert.rejects(square.join(undefined, { owner }), { code: 'invalid_args' });
  assert.equal((await square.history()).activities.filter((activity) => activity.kind === 'join').length, 1);
});

test('perceive resolves caller and filters in one typed failure', async (t) => {
  const square = await memory(t);
  const alice = (await square.join('Alice', { owner })).participant;
  await assert.rejects(alice.perceive({ from: ['Unknown'] }), (error) => {
    assert.equal(error.code, 'invalid_args');
    assert.equal(error.facts.reason, 'never_joined');
    assert.equal(error.facts.activityId, undefined);
    assert.deepEqual(error.operation, { operation: 'perceive', subject: 'filter', participant: 'Alice' });
    return true;
  });
});

test('a join receipt keeps the roster from its commit when another participant leaves', async t => {
  const square = await memory(t);
  const alice = (await square.join('Alice', { owner })).participant;
  const artifact = square.resource.artifact;
  const transact = artifact.transactAs.bind(artifact);
  t.mock.method(artifact, 'transactAs', async (authority, change, signal) => {
    const result = await transact(authority, change, signal);
    if (authority.kind === 'join' && authority.participant === 'Bob') await alice.done();
    return result;
  });
  const joined = await square.join('Bob', { owner });
  assert.equal(joined.standingCount, 2);
  assert.deepEqual(joined.entry.others.people.map(p => [p.name, p.classification]), [['Alice', 'here']]);
  assert.equal((await square.status()).classificationByName.Alice, 'done');
});

test('context previews count paragraphs without removing Markdown spacing from first entry', async t => {
  const markdown = 'Para 1\n\nPara 2';
  const square = Square.inMemory({ markdown });
  t.after(() => square.close());
  const joined = await square.join('Alice', { owner });
  assert.ok(renderJoinResult(joined).includes(`\n\ncontext\n${markdown}\n\n`));

  const status = renderStatusResult(square.location, await square.status());
  const reconnect = await square.join('Alice', { owner });
  const takeover = await square.join('Alice', { owner: 'test:api-parity-context', takeover: true });
  assert.equal(reconnect.kind, 'reconnected');
  assert.equal(takeover.kind, 'taken-over');
  for (const text of [status, renderJoinResult(reconnect), renderJoinResult(takeover)]) {
    assert.match(text, /\n\n  context · Para 1\n          · Para 2\n\n/);
  }
});

test('entry, status and empty perceive agree on who is nearby, lingering or away', async t => {
  let now = Date.UTC(2026, 0, 1);
  const longLine = '🟦'.repeat(160) + ' full line tail';
  const context = [longLine, 'Second line', 'The rest of the host context'].join('\n');
  const summary = ['  context · ' + '🟦'.repeat(159) + '…', '          · Second line', '          · … 1 more line'].join('\n');
  const square = Square.inMemory({ markdown: context, clock: () => now });
  const ledger = await DeliveryLedger.open({ location: process.env.SQUARE_DELIVERY, clock: () => now });
  t.after(async () => { await square.close(); await ledger.close(); });
  const watcher = (await square.join('Watcher', { owner })).participant;
  const awayOwner = 'test:api-parity-away';
  for (const name of ['Away', 'Away2', 'Away3']) await square.join(name, { owner: awayOwner });
  const departed = (await square.join('Departed', { owner })).participant;
  await departed.done();
  const awaySession = await ledger.session(awayOwner);
  assert.equal(await ledger.detach({ owner: awayOwner, generation: awaySession.generation }), true);
  now += 8 * 3_600_000;
  await square.join('Lingering', { owner });
  now += 55 * 60_000;
  const alice = (await square.join('Alice', { owner })).participant;
  const sent = await alice.express('for other ears');
  now += 5 * 60_000;

  const abort = new AbortController();
  const started = Promise.withResolvers();
  const watch = watcher.perceive({ wait: '1m' }, { signal: abort.signal, onProgress: started.resolve });
  try {
    await Promise.race([started.promise, watch]);
    const joined = await square.join('Bob', { owner });
    const status = await square.status({ viewer: 'bob' });
    const statusText = renderStatusResult(square.location, status);
    assert.equal(joined.standingCount, 7);
    assert.equal(joined.entry.joinContext, context);
    assert.ok(joined.entry.scene);
    assert.equal(joined.entry.recentActivities.find(a => a.id === sent.activity.id)?.perception, 'presence');
    assert.deepEqual(joined.entry.others.people.map(p => [p.name, p.classification]), [
      ['Watcher', 'here'], ['Alice', 'here'], ['Lingering', 'lingering'], ['Away', 'away'], ['Away2', 'away'],
    ]);
    assert.equal(joined.entry.others.remaining, 1);
    assert.match(statusText, /3 here · 3 away · 1 lingering · 1 done · throttle none/);
    assert.ok(statusText.includes(summary));
    assert.match(statusText, /latest\n[\s\S]*@Bob stepped in/);

    const roster = [
      '  ◎ @Watcher is nearby · perceiving · 9h ago', '  ● @Alice is nearby · 5m ago',
      '  ○ @Lingering · lingering · 1h ago', '  ○ @Away · away', '  ○ @Away2 · away',
    ];
    const preview = ['around the square', ...roster, '  ○ … 1 more in the square'].join('\n');
    const statusPeople = statusText.split('around the square\n')[1].split('\n\n')[0].split('\n');
    assert.deepEqual(statusPeople.filter(line => !line.includes('@Bob')), [...roster, '  ○ @Away3 · away']);
    const empty = await joined.participant.perceive();
    assert.equal(empty.reason, 'drained');
    assert.deepEqual(empty.activities, []);
    const quiet = renderPerceiveTool(empty, {}, status).text;
    assert.ok(quiet.includes(preview));
    assert.match(quiet, /· perceive with wait to keep listening/);

    const again = await square.join('bOb', { owner });
    assert.equal(again.kind, 'reconnected');
    assert.equal(again.activity, null);
    const takeover = await square.join('BOB', { owner: 'test:api-parity-takeover', takeover: true });
    assert.equal(takeover.kind, 'taken-over');
    const first = renderJoinResult(joined);
    assert.ok(first.includes(joined.entry.scene));
    assert.ok(first.includes(context));
    for (const returning of [again, takeover]) {
      const text = renderJoinResult(returning);
      assert.ok(text.includes(summary));
      assert.ok(!text.includes(joined.entry.scene));
      assert.ok(!text.includes('full line tail'));
      assert.ok(!text.includes('The rest of the host context'));
    }
    for (const entry of [joined, again, takeover]) {
      const text = renderJoinResult(entry);
      assert.ok(text.includes(preview));
      assert.match(text, /recent activity\n[\s\S]*for other ears/);
    }
    assert.match(renderJoinResult(again), /you are already in the square/);
    assert.match(renderJoinResult(takeover), /you banished the original @Bob — the name is yours/);
    await alice.express('for Bob', { mentions: ['Bob'] });
    const withUnread = renderStatusResult(square.location, await square.status({ viewer: 'Bob' }));
    assert.match(withUnread, /@Bob is nearby · quiet · just now · 1 mention waiting/);
    await takeover.participant.done();
    const rejoined = renderJoinResult(await square.join('Bob', { owner }));
    assert.match(rejoined, /the flagstones are where you left them\. so is your shadow\./);
    assert.ok(!rejoined.includes(joined.entry.scene));
  } finally {
    abort.abort();
    await assert.rejects(watch, { name: 'AbortError' });
  }
});
