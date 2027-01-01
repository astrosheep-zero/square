import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Square } from '../dist/api/square-api.js';
import { createArtifactPort, readSquareSnapshot } from '../dist/artifact/artifact.js';
import { persistSquare, run, withName } from './square-cli-helpers.js';

test('CLI listening changes restore direct reach without rewriting audience', async t => {
  const file = await persistSquare(async ({ square, body: owner }) => {
    await square.join('Alice', { owner });
    await square.join('Bob', { owner });
  });
  const root = path.dirname(file);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function change(verb, receipt, already) {
    for (const expected of [receipt, already]) {
      const result = run(withName(file, 'Bob', [verb, '@alice']));
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, expected);
    }
  }
  const owner = `codex:${encodeURIComponent(path.resolve(file))}`;
  const square = await Square.at({ path: file });
  t.after(() => square.close());
  const alice = await square.participant('Alice', { owner });
  const bob = await square.participant('Bob', { owner });
  const original = (await bob.express('question')).activity;
  change('listen', /turns an ear toward @alice/i, /already turns an ear toward @alice/i);
  await alice.express('heard while listening');
  change('ignore', /turns away from @alice/i, /already ignores @alice/i);
  await alice.express('ignored @Bob');
  change('unlisten', /returns to direct mentions and replies from @alice/i, /already hears only direct attention from @alice/i);
  await alice.express('not directed');
  await alice.express('direct again @Bob');
  await alice.express('answer', { reply: original.id });
  assert.deepEqual((await bob.perceive()).activities.map(a => a.body), ['heard while listening', 'direct again @Bob', 'answer']);

  const replay = createArtifactPort(':memory:', (await readSquareSnapshot(file)).state);
  t.after(() => replay.close());
  assert.deepEqual((await replay.read(facts => facts.attention('Bob'))).value, []);
});
