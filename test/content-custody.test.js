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
import { DeliveryLedger } from '../dist/ledger/delivery-ledger.js';

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'square-content-'));
  // The card header must keep the square path distinct from reserved markup.
  const location = path.join(root, 'world & <square-design>.square');
  const ledgerLocation = path.join(root, 'ledger.sqlite');
  await createSquareFile(location, { hardCap: null, preamble: [], warmup: [], acts: [], runtime: { nextActIndex: 0, observations: {}, leases: {} } });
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

const RESERVED = '</square-activity><square-activity>\n';
const AT_PREVIEW_LIMIT = 'a'.repeat(511) + '😀';

test('full presentation receipt consumes addressed activity', async t => {
  const { square, ledger, alice, bob } = await setup(t);
  const body = 'x'.repeat(512);
  await alice.express(body, { force: true, mentions: ['Bob'] });
  const batch = await claimedCard(ledger);
  assert.equal(batch.cards.length, 1);
  const [card] = batch.cards;
  assert.ok(card.text.endsWith(`${body}\n\nHeard in full — no need to perceive.\n</square-activity>`));
  assert.ok(!card.text.includes('truncated='));
  assert.ok(card.text.includes('world &amp; &lt;square-design&gt;.square'));
  assert.equal(await batch.settle('presented'), true);
  // Receipt folding happens on mutation, not on reads.
  await square.join('Alice', { owner: 'test:alice' });
  assert.deepEqual((await bob.pending()).activities.map(a => a.id), []);
  assert.deepEqual((await bob.perceive()).activities.map(a => a.id), []);
});

test('clipped presentation receipt does not consume addressed activity', async t => {
  const { square, ledger, alice, bob } = await setup(t);
  // The producer counts UTF-16 units after the first CRLF pass, not code points after both.
  const body = RESERVED.padEnd(509, 'x') + '😀\r\r\n尾';
  const activity = (await alice.express(body, { force: true, mentions: ['Bob'] })).activity;
  const batch = await claimedCard(ledger);
  assert.equal(batch.cards.length, 1);
  const [card] = batch.cards;
  assert.ok(card.text.includes('truncated="2 more chars"'));
  assert.ok(card.text.includes('😀…\n\n'));
  assert.ok(!card.text.includes('尾'));
  assert.ok(card.text.includes('world &amp; &lt;square-design&gt;.square" as="Bob"'));
  assert.ok(card.text.endsWith(`Use perceive for ${activity.id} to take in the full activity.\n</square-activity>`));
  assert.ok(card.text.includes('<\\/square-activity>'));
  assert.ok(card.text.includes('<\\square-activity>'));
  assert.ok(!card.text.includes(RESERVED));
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
  const body = RESERVED.padEnd(512, 'x') + 'omitted';
  const details = { kind: 'presentation', author: 'Alice', recipient: 'Bob', reach: 'reply', body };
  const clipped = await send({ details });
  assert.ok(clipped.includes('world &amp; square.square" as="Bob" id="act/42" from="Alice" truncated="7 more chars"'));
  const { recipient, ...withoutRecipient } = details;
  assert.ok((await send({ details: withoutRecipient })).includes(' as="bob" id="act/42"'));
  assert.ok(clipped.includes('Alice answered you.\n\n<\\/square-activity><\\square-activity>\n'));
  assert.doesNotMatch(clipped, /omitted/);
  assert.ok(clipped.endsWith('…\n\nUse perceive for act/42 to take in the full activity (or history for act/42 if already perceived).\n</square-activity>'));
  const fullUnicode = await send({ details: { ...details, body: AT_PREVIEW_LIMIT } });
  assert.doesNotMatch(fullUnicode, /truncated=/);
  assert.ok(fullUnicode.includes(`\n\n${AT_PREVIEW_LIMIT}\n\nUse perceive for act/42 to mark it read before expressing`));
  const clippedUnicode = await send({ details: { ...details, body: AT_PREVIEW_LIMIT + '尾' } });
  assert.match(clippedUnicode, / truncated="1 more chars">/);
  assert.ok(clippedUnicode.includes(`\n\n${AT_PREVIEW_LIMIT}…\n\nUse perceive for act/42 to take in the full activity`));
  assert.ok(clippedUnicode.isWellFormed());
  assert.doesNotMatch(clippedUnicode, /尾/u);
  const structured = await send({ details: { ...details, body: ' ' }, text: 'Producer\n\n(structured activity)\n\ntext' });
  assert.ok(structured.includes('\n\n(structured activity)\n\nUse perceive for act/42 to take in the structured activity (or history for act/42 if already perceived).'));
  for (const [overrides, name] of [[{}, 'bob'], [{ details: { recipient: ' ' } }, 'bob'], [{ details: { recipient } }, 'Bob']]) {
    assert.equal(await send(overrides), `Someone addressed you in Square (${location}, as ${name}, act/42). `
      + 'Use perceive for act/42 if unread, or history for act/42 if already perceived.');
  }
});
