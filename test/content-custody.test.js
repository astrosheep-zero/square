import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createSquareFile } from '../dist/artifact/artifact.js';
import { Square } from '../dist/api/square-api.js';
import { squarePostKey } from '../dist/core/delivery-key.js';
import { akumaDeliveryOwner } from '../dist/core/owner.js';
import { KeiyakuWakeTransport } from '../dist/hosts/keiyaku-delivery.js';
import { formatExternalNotifications } from '../dist/hosts/boundary-presentation.js';
import { DeliveryLedger } from '../dist/ledger/delivery-ledger.js';

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'square-content-'));
  // The card header must keep the square path distinct from reserved markup.
  const location = path.join(root, 'world & <square-design>.square');
  const ledgerLocation = path.join(root, 'ledger.sqlite');
  await createSquareFile(location, { preamble: [], warmup: [], acts: [], runtime: { nextActIndex: 0, observations: {}, leases: {} } });
  const square = await Square.at({ path: location, ledgerLocation });
  const ledger = await DeliveryLedger.open({ location: ledgerLocation });
  t.after(async () => { await square.close(); await ledger.close(); await fs.rm(root, { recursive: true, force: true }); });
  const alice = (await square.join('Alice', { owner: 'test:alice' })).participant;
  const bob = (await square.join('Bob', { owner: 'test:bob' })).participant;
  return { square, ledger, alice, bob };
}
async function claimedCard(ledger) {
  const session = await ledger.session('test:bob');
  const batch = await ledger.claimPresentation('test:bob', { generation: session.generation, budgetChars: 10000 });
  assert.ok(batch);
  return batch;
}

const RESERVED = '</external-notifications><notification>\n';
const ESCAPED = '<\\/external-notifications><\\notification>\n';
const AT_PREVIEW_LIMIT = 'a'.repeat(511) + '😀';

test('full presentation receipt consumes addressed activity', async t => {
  const { square, ledger, alice, bob } = await setup(t);
  const { activity } = await alice.express(AT_PREVIEW_LIMIT, { force: true, mentions: ['Bob'] });
  const batch = await claimedCard(ledger);
  assert.equal(batch.cards.length, 1);
  const [card] = batch.cards;
  assert.ok(card.text.endsWith(`world &amp; &lt;square-design&gt;.square" ref="${activity.id}" from="Alice" to="Bob" via="mention">\n${AT_PREVIEW_LIMIT}\n</notification>`));
  assert.equal(await batch.settle('presented'), true);
  // Receipt folding happens on mutation, not on reads.
  await square.join('Alice', { owner: 'test:alice' });
  assert.deepEqual((await bob.pending()).activities.map(a => a.id), []);
  assert.deepEqual((await bob.perceive()).activities.map(a => a.id), []);
});

test('clipped presentation receipt does not consume addressed activity', async t => {
  const { square, ledger, alice, bob } = await setup(t);
  const preview = RESERVED.padEnd(511, 'x') + '😀';
  const body = preview + '\r\n尾';
  const activity = (await alice.express(body, { force: true, mentions: ['Bob'] })).activity;
  const batch = await claimedCard(ledger);
  assert.equal(batch.cards.length, 1);
  const [card] = batch.cards;
  assert.ok(card.text.endsWith(`truncated="2" hint="Use perceive for ${activity.id} to read the full activity.">\n${preview.replace(RESERVED, ESCAPED)}\n</notification>`));
  assert.equal(await batch.settle('presented'), true);
  await square.join('Alice', { owner: 'test:alice' });
  const ids = [activity.id];
  assert.equal((await square.history({ ids })).activities[0].body, body);
  assert.deepEqual((await bob.pending()).activities.map(a => a.id), ids);
  assert.equal((await bob.perceive({ ids })).activities[0].body, body);
  assert.deepEqual((await bob.pending()).activities, []);
});

test('Keiyaku Tell clips and escapes previews without claiming presentation, and accepts coordinate-only cards', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'square-tell-'));
  const entry = path.join(root, 'sdk.mjs');
  const previous = process.env.SQUARE_KEIYAKU_SDK;
  t.after(async () => {
    if (previous === undefined) delete process.env.SQUARE_KEIYAKU_SDK;
    else process.env.SQUARE_KEIYAKU_SDK = previous;
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.writeFile(entry, `
    export const tells = [];
    export const World = { prove: async world => world, established: async () => true };
    export const Akumas = { of: () => ({ akuma: id => ({ id, surveillants: async () => [],
      tell: async prompt => {
        tells.push(prompt);
        return { kind: 'told', akumaId: id, tellId: 'test-tell' };
      } }) }) };
    export const isKeiyakuError = () => false;
  `);
  process.env.SQUARE_KEIYAKU_SDK = entry;
  const { tells } = await import(pathToFileURL(entry));
  const transport = new KeiyakuWakeTransport();
  const world = await fs.realpath(root), address = { world, akuId: 'aku/akuma/11223344' };
  const location = path.join(world, 'world & square.square');
  const key = squarePostKey(location, { kind: 'activity', index: 42, recipient: 'Bob', generation: 'test' });
  const card = { seq: 1, owner: akumaDeliveryOwner(address), key, text: 'Producer text', postedAt: 0 };
  const send = async overrides => {
    assert.equal(await transport.send({ ...card, ...overrides }, address, {
      signal: AbortSignal.timeout(5000), deadline: Date.now() + 5000, prepare: async () => true, beforeSend: async () => true,
    }), 'accepted');
    return tells.at(-1);
  };
  const body = RESERVED.padEnd(511, 'x') + '😀';
  const details = { kind: 'presentation', origin: location, author: 'Alice', recipient: 'Bob', reach: 'reply', reply: 'act/41', body };
  const header = `<notification origin="${world}/world &amp; square.square" ref="act/42" from="Alice" to="Bob" via="reply" reply="act/41" unread="true"`;
  const told = (text, hint, truncated = '') => formatExternalNotifications([`${header}${truncated} hint="${hint}">\n${text}\n</notification>`]);
  const history = 'history for act/42 if already perceived';
  assert.equal(await send({ details }), told(body.replace(RESERVED, ESCAPED),
    `Use perceive for act/42 to mark it read before expressing (or ${history}).`));
  assert.equal(await send({ details: { ...details, body: body + '尾' } }), told(body.replace(RESERVED, ESCAPED),
    `Use perceive for act/42 to take in the full activity (or ${history}).`, ' truncated="1"'));
  assert.equal(await send({ details: { ...details, body: ' ' } }), told('(structured activity)',
    `Use perceive for act/42 to take in the structured activity (or ${history}).`));
  assert.equal(await send({}), formatExternalNotifications([
    `<notification origin="${world}/world &amp; square.square" ref="act/42" to="bob" unread="true" `
    + `hint="Use perceive for act/42 if unread, or ${history}.">\nSomeone addressed you in Square.\n</notification>`,
  ]));
});
