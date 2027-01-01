import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DeliveryLedger, deliveryLedgerLocation } from '../dist/ledger/delivery-ledger.js';
import { BOUNDARY_CONTEXT_MAX, formatExternalNotifications, renderDeliveryReminder } from '../dist/hosts/boundary-presentation.js';
import { ATTENTION_BODY_MAX, formatSquareActivityNotification } from '../dist/core/notification-text.js';
import { runCodexHook, runCodexInterrupt } from '../dist/hosts/codex-hook.js';
import { runCodexWatch } from '../dist/hosts/codex-watch.js';
import { harnessOwner } from '../dist/core/owner.js';
import { Square } from '../dist/api/square-api.js';

async function fixture(t, { defaultLedger = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'square-codex-hook-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { ...process.env, SQUARE_DELIVERY: path.join(root, 'delivery.sqlite'), SQUARE_CODEX_BOUNDARIES: path.join(root, 'boundaries.json') };
  if (defaultLedger) {
    t.mock.method(os, 'homedir', () => root);
    delete env.SQUARE_DELIVERY;
  }
  const owner = harnessOwner({ channel: 'codex', session: 'thread' });
  const ledger = await DeliveryLedger.open({ location: deliveryLedgerLocation(env) });
  t.after(() => ledger.close());
  await ledger.attach({ owner, expectedGeneration: null, routes: [] });
  await ledger.post({ owner, key: ["fixture","1"], text: 'hello from a producer' });
  return { env, ledger, owner, input: { session_id: 'thread', hook_event_name: 'PostToolUse' } };
}

test('Codex confirms only after the output sink accepts the response', async t => {
  const { env, ledger, owner, input } = await fixture(t);
  let output;
  await runCodexHook(JSON.stringify(input), env, async text => {
    assert.equal((await ledger.receipts(owner)).length, 0);
    output = JSON.parse(text);
  });
  assert.equal(output.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.equal(output.hookSpecificOutput.additionalContext, renderDeliveryReminder(['hello from a producer']));
  assert.equal((await ledger.receipts(owner)).length, 1);
  await runCodexHook(JSON.stringify(input), env, () => assert.fail('already presented'));
});

test('Codex fits two full activity cards in one reminder and reserves space for the frame', async t => {
  const { env, ledger, owner, input } = await fixture(t);
  const cards = ['hello from a producer'];
  const post = (index, card) => ledger.post({ owner, key: ['fixture', String(index)], ...card });
  for (const [index, from] of [[2, 'Alice'], [3, 'Sam']]) {
    const origin = '/work/squares/conversation.square', body = 'x'.repeat(ATTENTION_BODY_MAX);
    const { text } = formatSquareActivityNotification({
      location: origin, to: 'Bob', id: `act/${index}`, from, reach: 'mention', body, metadataOnly: false,
    });
    const card = { text, details: { kind: 'presentation', origin, body } };
    await post(index, card);
    cards.push(card);
  }
  const padding = 'x'.repeat(BOUNDARY_CONTEXT_MAX - renderDeliveryReminder([...cards, '']).length);
  await post(4, { text: padding });
  await post(5, { text: 'later' });
  let output;
  await runCodexHook(JSON.stringify(input), env, text => { output = JSON.parse(text); });
  const context = output.hookSpecificOutput.additionalContext;
  assert.equal(context.length, BOUNDARY_CONTEXT_MAX);
  assert.equal(context, renderDeliveryReminder([...cards, padding]));
  assert.deepEqual((await ledger.receipts(owner)).map(receipt => receipt.key).sort(),
    [1, 2, 3, 4].map(index => ['fixture', String(index)]));
});

test('Codex splits raw notices by their escaped size without dropping or overfilling a batch', async t => {
  const { env, ledger, owner, input } = await fixture(t);
  const square = Square.inMemory({ ledgerLocation: deliveryLedgerLocation(env), markdown: '' });
  t.after(() => square.close());
  await square.join('Bob', { owner });
  for (const id of [1, 2, 3]) await square.send({ from: 'Alice', to: 'Bob', body: `Notice ${id}: ${'<notification>'.repeat(90)}` });
  const batches = [];
  const receive = () => runCodexHook(JSON.stringify(input), env, text => {
    const context = JSON.parse(text).hookSpecificOutput.additionalContext;
    assert.ok(context.length <= BOUNDARY_CONTEXT_MAX);
    batches.push(context);
  });
  await receive();
  await receive();
  await receive();
  const escaped = id => `Notice ${id}: ${'<\\notification>'.repeat(90)}`;
  assert.deepEqual(batches, [
    formatExternalNotifications(['hello from a producer', escaped(1), escaped(2)]),
    formatExternalNotifications([escaped(3)]),
  ]);
  assert.equal((await ledger.receipts(owner)).length, 4);
});

test('Codex uses the default ledger when its supplied environment omits the override', async t => {
  const { env, ledger, owner, input } = await fixture(t, { defaultLedger: true });
  await runCodexHook(JSON.stringify(input), env, text => {
    assert.match(JSON.parse(text).hookSpecificOutput.additionalContext, /hello from a producer/);
  });
  assert.equal((await ledger.receipts(owner)).length, 1);
});

test('the actual CLI writes one hook response before recording its receipt', async t => {
  const { env, ledger, owner, input } = await fixture(t);
  const cli = fileURLToPath(new URL('../dist/square.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'codex-hook'], { input: JSON.stringify(input), encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /hello from a producer/);
  assert.equal((await ledger.receipts(owner)).length, 1);
});

test('suppression after the sink effect preserves truthful presentation and its tombstone', async t => {
  const { env, ledger, owner, input } = await fixture(t);
  let output;
  await runCodexHook(JSON.stringify(input), env, async text => {
    output = text;
    await ledger.suppress({ owner, key: ["fixture","1"], scope: 'exact' });
  });
  assert.match(output, /hello from a producer/);
  assert.equal((await ledger.receipts(owner)).length, 1);
  assert.equal((await ledger.post({ owner, key: ["fixture","1"], text: 'replacement' })).status, 'suppressed');
});

test('watch and interrupt commands reject malformed or wrong native events without output or consumption', async t => {
  const { env, ledger, owner } = await fixture(t);
  const session = await ledger.session(owner);
  for (const [name, run] of [['codex-watch', runCodexWatch], ['codex-interrupt', runCodexInterrupt]])
    for (const input of ['invalid JSON',
      JSON.stringify({ session_id: 'thread', hook_event_name: name === 'codex-watch' ? 'Stop' : 'Interrupt' }),
      JSON.stringify({ session_id: 'thread', hook_event_name: 'PostToolUse', turn_id: 'turn' })])
      assert.equal(await run(input, env), undefined);
  assert.equal((await ledger.receipts(owner)).length, 0);
  assert.deepEqual((await ledger.pending(owner, { generation: session.generation })).map(card => card.key), [["fixture","1"]]);
});

test('missing output sink never consumes, and an uncertain sink never creates a receipt', async t => {
  const { env, ledger, owner, input } = await fixture(t);
  await runCodexHook(JSON.stringify(input), env);
  assert.equal((await ledger.receipts(owner)).length, 0);
  await runCodexHook(JSON.stringify(input), env, () => { throw new Error('stdout failed'); });
  assert.equal((await ledger.receipts(owner)).length, 0);
  assert.ok((await ledger.health(owner)).unknownAttempts.length);
});
