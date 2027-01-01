import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveAudience } from '../dist/core/attention.js';
import { Square } from '../dist/api/square-api.js';

test('attention resolves canonical recipients with precedence and ignore', () => {
  const input = {
    actor: 'ALICE', recipients: ['Alice', 'Bob', 'BOB', 'Cara', 'Dan', 'Eve'],
    mentions: ['bob', 'alice', 'missing', 'cara', 'BOB'], replyAuthor: 'dan',
    incoming: [{ listener: 'cara', kind: 'ignore' }, { listener: 'bob', kind: 'listen' },
      { listener: 'dan', kind: 'listen' }, { listener: 'eve', kind: 'listen' }],
    sameIdentity: (a, b) => a.toLowerCase() === b.toLowerCase(),
  };
  const before = structuredClone({ ...input, sameIdentity: undefined });
  assert.deepEqual(resolveAudience(input), [
    { recipient: 'Bob', route: 'mention' }, { recipient: 'Dan', route: 'reply' },
    { recipient: 'Eve', route: 'attention' },
  ]);
  assert.deepEqual({ ...input, sameIdentity: undefined }, before);
});

test('each listening verb refuses self-targeting without landing an activity', async t => {
  const square = Square.inMemory({ markdown: 'test' });
  t.after(() => square.close());
  const { participant, activity } = await square.join('Alice', { owner: 'test:attention' });
  for (const verb of ['listen', 'ignore', 'unlisten'])
    await assert.rejects(participant[verb]({ target: 'aLICE' }), { code: 'invalid_args', message: /yourself/ });
  assert.deepEqual((await square.history()).activities, [activity]);
});
