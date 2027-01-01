import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { akumaDeliveryOwner, DeliveryLedger, Square } from '../dist/index.js';
import { run, withName } from './square-cli-helpers.js';
import { dispatchPostedCard } from '../dist/hosts/notifications.js';
import { PaseoWakeTransport } from '../dist/hosts/paseo-delivery.js';
import { KeiyakuWakeTransport } from '../dist/hosts/keiyaku-delivery.js';
import { flushSquarePosts } from '../dist/app/square-posting.js';
import { renderDeliveryReminder } from '../dist/hosts/boundary-presentation.js';

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'square-notification-')));
  const ledgerLocation = path.join(root, 'delivery.sqlite');
  const sdk = path.join(root, 'missing-sdk.mjs');
  const previous = process.env.SQUARE_KEIYAKU_SDK;
  process.env.SQUARE_KEIYAKU_SDK = sdk;
  const square = await Square.build({ path: path.join(root, 'place.square'), markdown: '', ledgerLocation });
  const ledger = await DeliveryLedger.open({ location: ledgerLocation });
  t.after(async () => {
    if (previous === undefined) delete process.env.SQUARE_KEIYAKU_SDK;
    else process.env.SQUARE_KEIYAKU_SDK = previous;
    await square.close();
    await ledger.close();
    await rm(root, { recursive: true, force: true });
  });
  const identity = (name, id) => {
    const address = { world: root, akuId: `aku/${name}/${String(id).padStart(8, '0')}` };
    return { owner: akumaDeliveryOwner(address), wakeAddress: { kind: 'keiyaku', address } };
  };
  const alice = (await square.join('Alice', { owner: 'test:alice' })).participant;
  return { square, ledger, alice, identity, cliEnv: { SQUARE_DELIVERY: ledgerLocation, SQUARE_KEIYAKU_SDK: sdk } };
}

async function httpRoute(t, receive) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    receive(JSON.parse(Buffer.concat(chunks).toString()), res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { kind: 'http', address: { url: `http://127.0.0.1:${server.address().port}/` } };
}

const bodyList = result => result.activities.map(item => item.body);

test('Keiyaku join explains wakes without a wait loop, and missing SDK does not block express', async t => {
  const { square, identity, cliEnv } = await fixture(t);
  const { world, akuId } = identity('bob', 1).wakeAddress.address;
  const bobEnv = { ...cliEnv, KEIYAKU_ACTOR_WORLD: world, KEIYAKU_ACTOR_ID: akuId };
  const bob = (...args) => run(withName(square.location, 'Bob', args), { env: bobEnv });
  const joined = bob('join');
  assert.equal(joined.status, 0, joined.stderr);
  assert.match(joined.stdout, /mentions and replies can request a Keiyaku wake.*when no notification arrives/);
  assert.doesNotMatch(joined.stdout, /\bwait\b/);

  const landed = run(withName(square.location, 'Alice', ['--owner', 'test:alice', 'express', 'One original body', '--mention', 'Bob']), { env: cliEnv });
  assert.equal(landed.status, 0, landed.stderr);
  const [, id] = landed.stdout.match(/walk over to @Bob — (act\/\d+)/);
  assert.match(landed.stdout, /⚠ Automatic notification attempt failed for @Bob\./);
  const first = bob('perceive', '--ids', id);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /One original body/);
  const next = bob('perceive', '--ids', id);
  assert.equal(next.status, 0, next.stderr);
  assert.doesNotMatch(next.stdout, /One original body/);
  assert.deepEqual((await square.history()).activities.filter(item => item.kind === 'say').map(item => item.body), ['One original body']);
});

test('only this landed mention or reply can report a problem, and a successful route wins', async t => {
  const { square, ledger, alice, identity } = await fixture(t);
  const bobId = identity('bob', 1), caraId = identity('cara', 2);
  const bob = (await square.join('Bob', bobId)).participant;
  const cara = (await square.join('Cara', caraId)).participant;
  const listening = (await square.join('Listening', identity('listening', 3))).participant;
  const ignoring = (await square.join('Ignoring', identity('ignoring', 4))).participant;
  const muted = (await square.join('Muted', identity('muted', 5))).participant;
  await listening.attention({ target: 'Alice', state: 'listen' });
  await ignoring.attention({ target: 'Alice', state: 'ignore' });
  await muted.mute({ duration: '30m' });
  const heard = [];
  const fallback = await httpRoute(t, (message, res) => { heard.push(message.key); res.writeHead(204).end(); });
  const session = await ledger.session(caraId.owner);
  assert.equal(await ledger.updateRoutes({ owner: caraId.owner, generation: session.generation, routes: [...session.routes, fallback] }), true);
  const attempts = t.mock.method(DeliveryLedger.prototype, 'dispatchHandoff');
  const question = await bob.express('A question');

  const reply = await alice.express('A reply without a mention', { reply: question.activity.id });
  assert.deepEqual(reply.activity.mentions, []);
  assert.deepEqual(reply.notificationFailures, ['Bob']);
  const mixed = await alice.express('One reach per recipient', { reply: question.activity.id, mentions: ['Bob', 'Cara', 'Muted', 'Ignoring'] });
  assert.deepEqual(mixed.notificationFailures, ['Bob']);
  const index = mixed.activity.id.slice(4);
  const actual = attempts.mock.calls.filter(({ arguments: [, key] }) => key.at(-1) === index);
  assert.deepEqual(actual.map(({ arguments: [owner, , transport] }) => [owner, transport.kind]), [
    [bobId.owner, 'keiyaku'], [caraId.owner, 'keiyaku'], [caraId.owner, 'http'],
  ]);
  assert.deepEqual(heard.map(key => key.at(-1)), [index]);

  const bare = await alice.express('*waves*');
  assert.equal(bare.notificationFailures, undefined, 'revisiting earlier failed cards cannot accuse a new express');
  assert.deepEqual((await bob.perceive({ ids: [reply.activity.id, mixed.activity.id] })).activities.map(({ id, via }) => [id, via]),
    [[reply.activity.id, 'reply'], [mixed.activity.id, 'mention']]);
  assert.deepEqual(bodyList(await cara.perceive({ ids: [mixed.activity.id] })), ['One reach per recipient']);
  assert.deepEqual(bodyList(await muted.perceive({ ids: [mixed.activity.id] })), ['One reach per recipient']);
  assert.deepEqual(bodyList(await ignoring.perceive({ ids: [mixed.activity.id] })), []);
  assert.deepEqual(bodyList(await listening.perceive({ ids: [bare.activity.id] })), ['*waves*']);
});

test('a failed dispatch observation does not make a committed activity unsent or prove notification failure', async t => {
  const { square, alice, identity } = await fixture(t);
  const bob = (await square.join('Bob', identity('bob', 1))).participant;
  const pending = t.mock.method(DeliveryLedger.prototype, 'pending', async () => { throw new Error('observation unavailable'); });
  const landed = await alice.express('Still landed', { mentions: ['Bob'] });
  assert.equal(pending.mock.callCount(), 1);
  pending.mock.restore();
  assert.equal(landed.notificationFailures, undefined);
  assert.deepEqual(bodyList(await bob.perceive({ ids: [landed.activity.id] })), ['Still landed']);
});

test('a proved rejection can be reported, but uncertain custody never becomes a failure', async t => {
  const { square, alice } = await fixture(t);
  const route = await httpRoute(t, ({ text }, res) => {
    if (text.includes('Definite rejection')) res.writeHead(503).end();
    else res.destroy();
  });
  const bob = (await square.join('Bob', { owner: 'test:bob', wakeAddress: route })).participant;
  const rejected = await alice.express('Definite rejection', { mentions: ['Bob'] });
  assert.deepEqual(rejected.notificationFailures, ['Bob']);
  const uncertain = await alice.express('Uncertain custody', { mentions: ['Bob'] });
  assert.equal(uncertain.notificationFailures, undefined);
  assert.deepEqual(bodyList(await bob.perceive({ ids: [rejected.activity.id, uncertain.activity.id] })),
    ['Definite rejection', 'Uncertain custody']);
});

test('cancellation during the exact handoff preserves the landed activity but makes no notification claim', { timeout: 10000 }, async t => {
  const { square, alice } = await fixture(t);
  const entered = Promise.withResolvers();
  const bob = (await square.join('Bob', { owner: 'test:bob', wakeAddress: await httpRoute(t, (_message, res) => entered.resolve(res)) })).participant;
  const controller = new AbortController();
  const sending = alice.express({ body: 'Keep these words', mentions: ['Bob'] }, { signal: controller.signal });
  const response = await entered.promise;
  controller.abort();
  const landed = await sending;
  response.writeHead(503).end();
  assert.equal(landed.notificationFailures, undefined);
  assert.deepEqual(bodyList(await bob.perceive({ ids: [landed.activity.id] })), ['Keep these words']);
});

test('a negative automatic handoff is not attributed to a seat replaced during that handoff', { timeout: 10000 }, async t => {
  const { square, alice } = await fixture(t);
  const entered = Promise.withResolvers();
  await square.join('Bob', { owner: 'test:bob', wakeAddress: await httpRoute(t, (_message, res) => entered.resolve(res)) });
  const sending = alice.express('For the old Bob', { mentions: ['Bob'] });
  const response = await entered.promise;
  await square.join('Bob', { owner: 'test:new-bob', takeover: true });
  response.writeHead(503).end();
  const landed = await sending;
  assert.equal(landed.notificationFailures, undefined);
  assert.deepEqual(bodyList(await square.history({ ids: [landed.activity.id] })), ['For the old Bob']);
});

test('a producer flush stops a busy or accepted Paseo route across posted cards', async t => {
  const { square, ledger, alice, cliEnv } = await fixture(t);
  const owner = 'test:paseo-recipient';
  await square.join('Bob', { owner, wakeAddress: { kind: 'paseo', address: { agentId: 'agent' } } });
  const { generation } = await ledger.session(owner);
  await ledger.mute({ durationMs: 60_000 });
  for (let index = 0; index < 10; index++) await alice.express(`Message ${index} `.padEnd(500, 'x'), { mentions: ['Bob'] });
  await ledger.unmute();

  let status = 'running', discoveries = 0, wakes = 0;
  const transport = new PaseoWakeTransport({
    discover: async () => { discoveries++; return { agents: [{ id: 'agent', status }] }; },
    sendWake: async () => { wakes++; },
  });
  const flush = () => flushSquarePosts(square.resource.artifact, square.location, Date.now, undefined, cliEnv.SQUARE_DELIVERY,
    (ledger, owner, key, options) => dispatchPostedCard(ledger, owner, key, { ...options, transports: [transport] }));
  await flush();
  assert.deepEqual([discoveries, wakes], [1, 0]);
  assert.deepEqual(await ledger.handoffs(owner, { generation }), []);
  assert.equal((await ledger.pending(owner, { generation })).length, 10);

  status = 'idle';
  await flush();
  assert.deepEqual([discoveries, wakes], [2, 1]);
  const pending = await ledger.pending(owner, { generation });
  assert.ok(pending.length > 0 && pending.length < 10, 'budget overflow waits for a later flush');
});

test('a listen card cannot batch a later mention past its higher-priority Keiyaku route', async t => {
  const { square, ledger, alice, identity, cliEnv } = await fixture(t);
  const bobId = identity('bob', 1);
  const bob = (await square.join('Bob', bobId)).participant;
  await bob.attention({ target: 'Alice', state: 'listen' });
  const { generation } = await ledger.session(bobId.owner);
  assert.equal(await ledger.updateRoutes({ owner: bobId.owner, generation,
    routes: [bobId.wakeAddress, { kind: 'paseo', address: { agentId: 'agent' } }],
  }), true);
  await ledger.mute({ durationMs: 60_000 });
  const listening = await alice.express('An update for listeners');
  const directed = await alice.express('A direct request', { mentions: ['Bob'] });
  await ledger.unmute();
  const [listenerCard, directedCard] = await ledger.pending(bobId.owner, { generation });
  assert.deepEqual([listenerCard.key.at(-1), directedCard.key.at(-1)], [listening.activity.id.slice(4), directed.activity.id.slice(4)]);

  const sent = [];
  const transports = [
    { kind: 'keiyaku', send: async card => { sent.push(['keiyaku', card.key]); return 'accepted'; } },
    new PaseoWakeTransport({ discover: async () => ({ agents: [{ id: 'agent', status: 'idle' }] }),
      sendWake: async request => { sent.push(['paseo', request.prompt]); } }),
  ];
  await flushSquarePosts(square.resource.artifact, square.location, Date.now, undefined, cliEnv.SQUARE_DELIVERY,
    (ledger, owner, key, options) => dispatchPostedCard(ledger, owner, key, { ...options, transports }));
  assert.deepEqual(sent, [['paseo', renderDeliveryReminder([listenerCard])], ['keiyaku', directedCard.key]]);
});

test('one sweep reuses the Keiyaku transport without sharing its per-post failure observation', async t => {
  const { ledger, identity } = await fixture(t);
  const { owner, wakeAddress } = identity('bob', 1);
  const sweep = await ledger.attach({ owner, expectedGeneration: null, routes: [wakeAddress] });
  await ledger.post({ owner, key: ['first'], text: 'the wake of this Tell failed' });
  await ledger.post({ owner, key: ['second'], text: 'this Tell woke successfully' });
  const instances = [], observers = [];
  t.mock.method(KeiyakuWakeTransport.prototype, 'send', async function (card, _address, _context, observe) {
    instances.push(this);
    observers.push(observe);
    if (card.key[0] === 'first') observe('undelivered');
    return 'accepted';
  });
  const dispatch = key => dispatchPostedCard(ledger, owner, [key], { sweep, squareDirected: true, observeFailure: true });
  assert.equal(await dispatch('first'), 'failed');
  assert.equal(await dispatch('second'), undefined);
  assert.equal(instances.length, 2);
  assert.equal(instances[0], instances[1]);
  assert.notEqual(observers[0], observers[1]);
});
