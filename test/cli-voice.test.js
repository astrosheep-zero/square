import assert from 'node:assert/strict';
import test from 'node:test';

import { DeliveryLedger } from '../dist/ledger/delivery-ledger.js';
import { Square } from '../dist/api/square-api.js';
import { renderExpression, renderJoinResult, renderStatusResult } from '../dist/surfaces/operation-presentation.js';
import { renderHistoryResult } from '../dist/surfaces/history-presentation.js';
import { renderPerceiveTool } from '../dist/surfaces/perceive-presentation.js';
import { applyTuiSnapshot, createTuiState, renderTuiFrame } from '../dist/surfaces/tui-view.js';
import { persistSquare, run, withName } from './square-cli-helpers.js';

test('express warns once for absent and observed away targets and resumes without rejoining', async (t) => {
  const ledger = await DeliveryLedger.open({ location: process.env.SQUARE_DELIVERY });
  t.after(() => ledger.close());
  let reply, session;
  const file = await persistSquare(async ({ square, body }) => {
    await square.join('Alice', { owner: body });
    const bob = (await square.join('Bob', { owner: 'test:cli-away-bob' })).participant;
    reply = (await bob.express('question', { force: true })).activity.id;
    session = await ledger.session('test:cli-away-bob');
    await ledger.detach({ owner: session.owner, generation: session.generation });
  });
  const result = run(withName(file, 'Alice', ['express', '--force', '--mention', 'bob', '--mention', 'Nobody', '--reply', reply, '@bob @BOB @Nobody @nobody']));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.stdout.split('\n').filter(line => line.startsWith('⚠')), [
    '⚠ @Nobody is not in this square.', '⚠ @Bob is away.',
  ]);
  const square = await Square.at({ path: file });
  t.after(() => square.close());
  await ledger.attach({ owner: session.owner, expectedGeneration: session.generation, routes: [] });
  await square.send({ from: 'test', to: 'Alice', body: 'resume' });
  const bob = await square.participant('Bob', { owner: session.owner });
  assert.deepEqual((await bob.perceive()).activities.map(activity => activity.body), ['@bob @BOB @Nobody @nobody']);
});

test('entry, status and quiet perceive share the nearby people line', async () => {
  const file = await persistSquare(async ({ square, body }) => {
    const alice = (await square.join('Alice', { owner: body })).participant;
    await alice.express('before you arrived');
  }, { start: Date.now(), markdown: 'Host context' });
  const [entry, status, quiet] = ['join', 'status', 'perceive'].map(command => {
    const result = run(withName(file, 'Bob', [command]));
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  });
  assert.match(entry, /context\nHost context/);
  assert.match(entry, /recent activity\n[\s\S]*before you arrived/);
  assert.match(status, /context · Host context/);
  assert.match(quiet, /○ only footsteps in the square — nothing new for you/);
  for (const text of [entry, status, quiet]) assert.match(text, /around the square\n(?:  .*\n)*?  ● @Alice is nearby/);
});

test('all readable speech surfaces share landed addressing, independent of the listener', async t => {
  const now = 1_000;
  const square = Square.inMemory({ markdown: 'voice', clock: () => now });
  t.after(() => square.close());
  const joinOptions = { owner: 'test:addressing' };
  const { participant: rei } = await square.join('rei', joinOptions);
  const { participant: aoi } = await square.join('aoi', joinOptions);
  await square.join('faye', joinOptions);
  const { participant: listener } = await square.join('listener', joinOptions);
  const { activity: question } = await aoi.express('a question');
  const { activity: earlier } = await rei.express('thinking aloud');
  await listener.listen({ target: 'rei' });

  const cases = [
    [{}, undefined, undefined],
    [{ mentions: ['rei', 'aoi', 'AOI', 'faye'] }, '→ @aoi @faye', undefined],
    [{ reply: question.id }, `↩ @aoi ${question.id}`, 'aoi'],
    [{ reply: question.id, mentions: ['AOI'] }, `↩ @aoi ${question.id}`, 'aoi'],
    [{ reply: question.id, mentions: ['aoi', 'faye'] }, `↩ @aoi ${question.id} → @faye`, 'aoi'],
    [{ reply: earlier.id, mentions: ['REI'] }, `↩ ${earlier.id}`, undefined],
  ];
  for (const [i, [options, label, replyTo]] of cases.entries()) {
    const sent = await rei.express(`body without handles ${i}`, options);
    const { activity } = sent;
    assert.equal(activity.replyTo, replyTo);
    if (replyTo === undefined) assert.equal(Object.hasOwn(activity, 'replyTo'), false);
    const entry = await square.join('outsider', joinOptions);
    const status = await square.status({ viewer: 'outsider' });
    const history = await square.history({ ids: [activity.id] });
    const heard = await listener.perceive({ ids: [activity.id] });
    const perceive = renderPerceiveTool(heard);
    assert.equal(heard.activities[0].via, 'attention');
    assert.deepEqual(perceive.card.rows.map(row => [row.label, row.direct, row.body]), [[label, false, activity.body]]);
    assert.deepEqual((await entry.participant.perceive({ ids: [activity.id] })).unaddressedActivities, [activity]);
    const tui = applyTuiSnapshot(createTuiState([{ path: sent.location, name: 'voice' }]), status, history.activities);
    const header = `● @rei${label === undefined ? '' : ` ${label}`} · ${activity.id} · just now`;
    for (const text of [renderExpression(sent), renderJoinResult(entry), renderStatusResult(sent.location, status),
      renderHistoryResult(sent.location, history), perceive.text, renderTuiFrame(tui, { now, cols: 100, rows: 10, isTTY: false })]) {
      assert.ok(text.split('\n').some(line => line.trimStart() === header), text);
    }
  }
});
