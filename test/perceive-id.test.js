import assert from 'node:assert/strict';
import test from 'node:test';
import { Square } from '../dist/api/square-api.js';
import { persistSquare, run, withName } from './square-cli-helpers.js';

test('perceive filters the unread inbox by IDs before limiting; history can reread them', async t => {
  const square = Square.inMemory({ markdown: 'test' });
  t.after(() => square.close());
  const owner = 'test:perceive-ids';
  const { participant: alice, activity: join } = await square.join('Alice', { owner });
  const { participant: bob } = await square.join('Bob', { owner });
  const first = (await alice.express('first @Bob')).activity;
  const second = (await alice.express('second @Bob')).activity;
  const third = (await alice.express('third @Bob')).activity;
  const bare = (await alice.express('not directed')).activity;
  const selection = { ids: [second.id, bare.id, third.id, join.id, bare.id, 'act/9999'], from: ['Alice'], mention: true, limit: 1 };
  const perceived = await bob.perceive(selection);
  assert.deepEqual(perceived.activities.map(a => a.id), [second.id]);
  assert.equal(perceived.remaining, 1);
  assert.deepEqual(perceived.unaddressedActivities, [bare, join]);
  assert.equal(Object.hasOwn(perceived, 'alreadyPerceivedIds'), false);
  const mixed = await bob.perceive({ ids: [first.id, second.id, second.id, bare.id] });
  assert.deepEqual(mixed.activities.map(a => a.id), [first.id]);
  assert.deepEqual(mixed.alreadyPerceivedIds, [second.id]);
  const reread = await bob.perceive({ ids: [second.id, bare.id, first.id, second.id, 'act/9999'] });
  assert.deepEqual(reread.activities, []);
  assert.deepEqual(reread.unaddressedActivities, [bare]);
  assert.deepEqual(reread.alreadyPerceivedIds, [second.id, first.id]);
  assert.deepEqual((await square.history({ ids: [second.id] })).activities, [second]);
});

test('CLI can wait for an ID and directs an already perceived ID to history', async () => {
  let id, nextId, bareId;
  const file = await persistSquare(async ({ square, body: owner }) => {
    const { participant: alice } = await square.join('Alice', { owner });
    await square.join('Bob', { owner });
    id = (await alice.express('directed words @Bob')).activity.id;
    nextId = (await alice.express('more words @Bob')).activity.id;
    bareId = (await alice.express('a line from history')).activity.id;
  });
  const perceive = (...args) => {
    const result = run(withName(file, 'Bob', ['perceive', ...args]));
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.match(perceive('--ids', id, '--wait', '1s', '--replace'), /directed words/);
  const note = `· ${id} already perceived — use history for ${id} to reread`;
  const notAddressed = `· ${bareId} was not addressed to you (shown from history; nothing consumed)`;
  const mixed = perceive('--ids', `${id},${bareId},${nextId}`);
  assert.ok(mixed.includes(`more words @Bob\n\n${notAddressed}\n\n● @Alice`));
  assert.ok(mixed.includes(note));
  const reread = perceive('--ids', `${id},${bareId}`, '--wait', '1s');
  assert.ok(reread.includes(`${note}\n\n${notAddressed}\n\n● @Alice`));
  assert.match(reread, /a line from history/);
  assert.doesNotMatch(reread, /only footsteps|directed words/);
  const archived = run(withName(file, 'Bob', ['history', '--ids', id]));
  assert.equal(archived.status, 0, archived.stderr);
  assert.match(archived.stdout, /directed words/);
});
