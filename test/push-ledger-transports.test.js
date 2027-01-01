import { test } from 'node:test';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DeliveryLedger } from '../dist/ledger/delivery-ledger.js';
import { BOUNDARY_CONTEXT_MAX, deliveryFrameOverhead, renderDeliveryReminder } from '../dist/hosts/boundary-presentation.js';
import { dispatchEligibleCards, dispatchPostedCard } from '../dist/hosts/notifications.js';
import { discoverPaseoAgents } from '../dist/hosts/paseo-state.js';
import { sendPaseoWake } from '../dist/hosts/wake-sink.js';
import { DeliveryError } from '../dist/packages/agent-delivery/src/index.js';
import { nodeCommandFixture } from './node-command-fixture.js';
import { attachDeliverySession, attachDeliverySessionRoutes, detachDeliverySession, markDeliverySessionDeleted } from '../dist/ledger/session-lifecycle.js';
import { HttpWakeTransport } from '../dist/hosts/http-delivery.js';
import { PaseoWakeTransport } from '../dist/hosts/paseo-delivery.js';

const owner = 'test:push';
const card = { seq: 1, owner, key: ["producer","one"], text: 'hello', postedAt: 1 };
const context = overrides => ({ token: 'handoff-token', deadline: Date.now() + 5000, signal: new AbortController().signal,
  prepare: async () => true, beforeSend: async () => true, ...overrides });
const idleAgent = { id: 'agent', status: 'idle' };
const paseoRoute = { kind: 'paseo', address: { agentId: 'agent' } };
const httpRoute = { kind: 'http', address: { url: 'https://example.test/' } };
const discoverIdle = async () => ({ agents: [idleAgent] });

async function paseoFixture(t, routes = [paseoRoute]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'push-paseo-'));
  const ledger = await DeliveryLedger.open({ location: path.join(dir, 'ledger.sqlite') });
  t.after(async () => { await ledger.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const { generation } = await ledger.attach({ owner, expectedGeneration: null, routes });
  return {
    ledger, generation,
    post: (key, text) => ledger.post({ owner, key, text }),
    pending: () => ledger.pending(owner, { generation }),
    attempts: () => ledger.handoffs(owner, { generation }),
    dispatch: (transport, options) => ledger.dispatchHandoffBatch(owner, transport, { generation, budgetChars: 4096, timeoutMs: 1000, ...options }),
  };
}

test('session reconnect preserves routes and stale generations cannot detach or delete', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'push-session-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { SQUARE_DELIVERY: path.join(dir, 'delivery.sqlite') };
  const routes = [{ kind: 'http', address: { url: 'https://example.test/' } }];
  const first = await attachDeliverySession(owner, env, routes);
  assert.equal(await detachDeliverySession(owner, first.generation, env), true);
  const second = await attachDeliverySession(owner, env);
  assert.deepEqual(second.routes, routes);
  const third = await attachDeliverySessionRoutes(owner, env, [{ kind: 'paseo', address: { agentId: 'a' } }]);
  assert.deepEqual(third.routes, [...routes, { kind: 'paseo', address: { agentId: 'a' } }]);
  assert.equal(await detachDeliverySession(owner, first.generation, env), false);
  assert.equal(await markDeliverySessionDeleted(owner, third.generation, env), true);
  assert.equal(await attachDeliverySession(owner, env), false);
});

test('HTTP accepted is custody only and card fields are producer-neutral', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'push-http-'));
  const ledger = await DeliveryLedger.open({ location: path.join(dir, 'ledger.sqlite') });
  t.after(async () => { await ledger.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const session = await ledger.attach({ owner, expectedGeneration: null, routes: [{ kind: 'http', address: { url: 'https://example.test/' } }] });
  await ledger.post({ owner, key: card.key, text: card.text });
  let body;
  const transport = new HttpWakeTransport({ fetch: async (_url, options) => { body = JSON.parse(options.body); return new Response(null, { status: 204 }); } });
  const result = await ledger.dispatchHandoff(owner, card.key, transport, { generation: session.generation, timeoutMs: 1000 });
  assert.equal(result.outcome, 'accepted');
  assert.deepEqual(body, { owner, key: card.key, text: card.text });
  assert.deepEqual(await ledger.receipts(owner), []);
});

test('HTTP unknown after a lost acknowledgement never automatically replays', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'push-http-unknown-'));
  const ledger = await DeliveryLedger.open({ location: path.join(dir, 'ledger.sqlite') });
  t.after(async () => { await ledger.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const session = await ledger.attach({ owner, expectedGeneration: null, routes: [{ kind: 'http', address: { url: 'https://example.test/' } }] });
  await ledger.post({ owner, key: card.key, text: card.text });
  let sends = 0;
  const transport = new HttpWakeTransport({ fetch: async () => { sends++; throw new Error('connection lost'); } });
  const dispatch = () => ledger.dispatchHandoff(owner, card.key, transport, { generation: session.generation, timeoutMs: 1000 });
  assert.equal((await dispatch()).outcome, 'unknown');
  assert.equal((await dispatch()).outcome, 'not-invoked');
  assert.equal(sends, 1);
  assert.deepEqual(await ledger.receipts(owner), []);
});

test('HTTP refuses an expired final-send deadline without starting I/O', async () => {
  let sends = 0;
  const transport = new HttpWakeTransport({ fetch: async () => { sends++; return new Response(null, { status: 204 }); } });
  const result = await transport.send(card, { url: 'https://example.test/' }, context({ deadline: Date.now() - 1 }));
  assert.equal(result, 'not-capable');
  assert.equal(sends, 0);
});

test('Paseo requires idle and hands the ledger token to the sender as its message id', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'push-paseo-'));
  const ledger = await DeliveryLedger.open({ location: path.join(dir, 'ledger.sqlite') });
  t.after(async () => { await ledger.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const session = await ledger.attach({ owner, expectedGeneration: null, routes: [{ kind: 'paseo', address: { agentId: 'agent' } }] });
  await ledger.post({ owner, key: card.key, text: card.text });
  let status = 'running', sent;
  const transport = new PaseoWakeTransport({ discover: async () => ({ agents: [{ id: 'agent', status }] }),
    waitForBoundary: async () => true, sendWake: async request => { sent = request; } });
  const dispatch = () => ledger.dispatchHandoff(owner, card.key, transport, { generation: session.generation, timeoutMs: 1000 });
  assert.equal((await dispatch()).outcome, 'not-capable');
  assert.equal(sent, undefined);
  status = 'closed';
  assert.equal((await dispatch()).outcome, 'failed');
  assert.equal(sent, undefined);
  status = 'idle';
  const result = await dispatch();
  assert.equal(result.outcome, 'accepted');
  assert.equal(sent.messageId, result.token);
  assert.equal(sent.prompt, renderDeliveryReminder([card.text]));
  assert.deepEqual(await ledger.receipts(owner), []);
});

test('Paseo forwards its final ledger fence to the sink', async () => {
  let calls = 0;
  const paseo = new PaseoWakeTransport({ discover: async () => ({ agents: [{ id: 'id', status: 'idle' }] }),
    waitForBoundary: async () => true, sendWake: async (_request, opts) => { if (await opts.beforeSend()) calls++; } });
  await paseo.send(card, { agentId: 'id' }, context({ beforeSend: async () => false }));
  assert.equal(calls, 0);
});

test('Paseo sweeps wake one FIFO batch, budget the rendered cards, and leave overflow for the next wake', async t => {
  const f = await paseoFixture(t);
  const budget = BOUNDARY_CONTEXT_MAX - deliveryFrameOverhead();
  const first = '<notification>First', second = 'second'.padEnd(budget - first.length - 3), third = 'x';
  await f.post(['z'], first);
  await f.post(['a'], second);
  await f.post(['m'], third);
  let discoveries = 0, status = 'running';
  const sent = [], results = [];
  const transport = new PaseoWakeTransport({
    discover: async () => { discoveries++; return { agents: [{ ...idleAgent, status }] }; },
    sendWake: async request => { sent.push(request); },
  });
  const options = { transports: [transport], track: result => results.push(result) };
  const sweep = () => dispatchEligibleCards(f.ledger, owner, options);
  await sweep();
  assert.equal(discoveries, 1);
  assert.deepEqual(sent, []);
  assert.deepEqual((await f.pending()).map(card => card.key), [['z'], ['a'], ['m']]);

  status = 'idle';
  await sweep();
  const batch = results.at(-1);
  assert.equal(discoveries, 2);
  assert.equal(batch.outcome, 'accepted');
  const expected = renderDeliveryReminder([first, second]);
  assert.equal(expected.length, BOUNDARY_CONTEXT_MAX);
  assert.deepEqual(sent, [{ agentId: 'agent', prompt: expected, messageId: batch.token }]);
  const accepted = (await f.attempts()).filter(a => a.outcome === 'accepted');
  assert.equal(accepted[0].token, batch.token);
  assert.deepEqual(accepted.map(a => [a.seq, a.correlation.messageId]), [[1, batch.token], [2, batch.token]]);
  assert.deepEqual(await f.ledger.receipts(owner), []);
  assert.deepEqual((await f.pending()).map(card => card.key), [['m']]);

  await dispatchPostedCard(f.ledger, owner, ['a'], options);
  assert.equal(results.at(-1).outcome, 'not-invoked', 'a key already in custody does not wake the overflow');
  assert.equal(discoveries, 2);
  await sweep();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].prompt, renderDeliveryReminder([third]));
  assert.deepEqual(await f.pending(), []);
});

test('failure observation belongs only to a posted key that fit in the FIFO batch', async t => {
  const f = await paseoFixture(t);
  await f.post(['older'], 'x'.repeat(BOUNDARY_CONTEXT_MAX + 1));
  await f.post(['posted'], 'new');
  const transport = new PaseoWakeTransport({ discover: discoverIdle,
    sendWake: async () => { throw new DeliveryError('rejected'); } });
  const results = [];
  const dispatch = () => dispatchPostedCard(f.ledger, owner, ['posted'], {
    transports: [transport], observeFailure: true, squareDirected: true, track: result => results.push(result),
  });
  assert.equal(await dispatch(), undefined);
  assert.equal(results[0].outcome, 'failed');
  assert.equal(results[0].requiredKeyClaimed, false);
  assert.deepEqual((await f.attempts()).map(a => [a.seq, a.outcome]), [[1, 'failed']], 'an oversized first card still gets a handoff');
  const claim = await f.ledger.claimPresentation(owner, { generation: f.generation, budgetChars: 1 });
  assert.equal(await claim.settle('presented'), true);
  assert.equal(await dispatch(), 'failed');
  assert.equal(results[1].requiredKeyClaimed, true);
});

test('Paseo bounds both a stalled inventory subprocess and a stalled boundary without taking custody', { timeout: 5000 }, async t => {
  const f = await paseoFixture(t);
  await f.post(['retry'], 'retry me');
  const fake = nodeCommandFixture('push-paseo-stalled', 'setInterval(() => {}, 1000);');
  t.after(() => fs.rm(fake.root, { recursive: true, force: true }));
  let inventory, discoverySignal, discoveryBudget, boundaryCalls = 0, sends = 0;
  const discover = (timeoutMs, { signal }) => {
    // With no short exec timeout, only the propagated signal can stop the child.
    discoveryBudget = timeoutMs;
    discoverySignal = signal;
    return inventory = discoverPaseoAgents(30_000, { ...fake, signal });
  };
  const sendWake = async () => { sends++; };
  const stalledDiscovery = new PaseoWakeTransport({ discover, sendWake });
  assert.equal((await f.dispatch(stalledDiscovery, { timeoutMs: 400 })).outcome, 'not-capable');
  assert.ok(discoveryBudget > 0 && discoveryBudget < 400);
  assert.equal(discoverySignal.aborted, true);
  assert.match((await inventory).error, /aborted/i);

  const stalledBoundary = new PaseoWakeTransport({ discover: async () => ({ agents: [idleAgent] }),
    waitForBoundary: () => { boundaryCalls++; return new Promise(() => {}); }, sendWake });
  assert.equal((await f.dispatch(stalledBoundary, { timeoutMs: 400 })).outcome, 'not-capable');
  assert.equal(boundaryCalls, 1);
  assert.equal(sends, 0);
  assert.deepEqual(await f.attempts(), []);
  assert.deepEqual((await f.pending()).map(card => card.text), ['retry me']);
  assert.equal((await f.dispatch(new PaseoWakeTransport({ discover: async () => ({ agents: [idleAgent] }), sendWake }))).outcome, 'accepted');
  assert.equal(sends, 1);
});

test('Paseo abort claims nothing before send but retains unknown batch custody after send starts', { timeout: 5000 }, async t => {
  const f = await paseoFixture(t);
  await f.post(['a'], 'first');
  await f.post(['b'], 'second');
  const enteredDiscovery = Promise.withResolvers(), finishDiscovery = Promise.withResolvers();
  const abortPreflight = new AbortController();
  let sends = 0;
  const preflight = f.dispatch(new PaseoWakeTransport({
    discover: (_budget, { signal }) => { enteredDiscovery.resolve(signal); return finishDiscovery.promise; },
    sendWake: async () => { sends++; },
  }), { signal: abortPreflight.signal });
  const discoverySignal = await enteredDiscovery.promise;
  abortPreflight.abort();
  const released = await preflight;
  assert.equal(released.outcome, 'not-capable');
  assert.equal(released.lateSettlement, undefined);
  assert.equal(discoverySignal.aborted, true);
  assert.deepEqual(await f.attempts(), []);
  assert.deepEqual((await f.pending()).map(card => card.text), ['first', 'second']);
  finishDiscovery.resolve({ agents: [idleAgent] });

  const enteredSend = Promise.withResolvers(), finishSend = Promise.withResolvers();
  const abortSend = new AbortController();
  const sending = f.dispatch(new PaseoWakeTransport({ discover: async () => ({ agents: [idleAgent] }),
    sendWake: () => { sends++; enteredSend.resolve(); return finishSend.promise; },
  }), { signal: abortSend.signal });
  await enteredSend.promise;
  abortSend.abort();
  const interrupted = await sending;
  assert.equal(interrupted.outcome, 'unknown');
  assert.equal(sends, 1);
  assert.deepEqual(await f.pending(), []);
  assert.deepEqual((await f.attempts()).map(a => a.outcome), ['unknown', 'unknown']);
  finishSend.resolve();
  assert.deepEqual(await interrupted.lateSettlement, { outcome: 'accepted', persistence: { status: 'recorded' } });
  assert.deepEqual((await f.attempts()).map(a => a.outcome), ['accepted', 'accepted']);
});

test('Paseo preflight binds both the attachment and the exact route address before claiming', { timeout: 5000 }, async t => {
  for (const change of ['rotate', 'detach', 'reroute', 'keep']) {
    await t.test(change, async t => {
      const f = await paseoFixture(t, [{ kind: 'paseo', address: { agentId: 'agent', tag: 'same' } }]);
      await f.post(['one'], 'preserved');
      const entered = Promise.withResolvers(), finish = Promise.withResolvers();
      const sends = [];
      const transport = new PaseoWakeTransport({ discover: () => { entered.resolve(); return finish.promise; },
        sendWake: async request => { sends.push(request.agentId); } });
      const result = change === 'detach'
        ? f.ledger.dispatchHandoff(owner, ['one'], transport, { generation: f.generation, timeoutMs: 1000 })
        : f.dispatch(transport);
      await entered.promise;
      assert.deepEqual(await f.attempts(), [], 'no provisional custody during inventory');
      let generation = f.generation;
      if (change === 'rotate') generation = (await f.ledger.attach({ owner, expectedGeneration: generation, routes: [paseoRoute] })).generation;
      if (change === 'detach') assert.equal(await f.ledger.detach({ owner, generation }), true);
      if (change === 'reroute' || change === 'keep') {
        assert.equal(await f.ledger.updateRoutes({ owner, generation, routes: [{ kind: 'paseo',
          address: { tag: 'same', agentId: change === 'reroute' ? 'other' : 'agent' } }] }), true);
      }
      finish.resolve({ agents: [idleAgent] });
      if (change === 'keep') {
        assert.equal((await result).outcome, 'accepted', 'address equality is structural, not key-order dependent');
        assert.deepEqual(sends, ['agent']);
        return;
      }
      assert.deepEqual(await result, { outcome: 'not-invoked' });
      assert.deepEqual(await f.attempts(), []);
      assert.deepEqual(sends, []);
      if (change === 'detach') generation = (await f.ledger.attach({ owner, expectedGeneration: generation, routes: [paseoRoute] })).generation;
      assert.deepEqual((await f.ledger.pending(owner, { generation })).map(card => card.text), ['preserved']);
    });
  }
});

test('mixed-route sweeps honor the original HTTP candidates and continue after card-local unknown', async t => {
  const f = await paseoFixture(t, [httpRoute, paseoRoute]);
  await f.post(['a'], 'sent via fallback');
  const seen = [], wakes = [];
  const http = new HttpWakeTransport({ fetch: async (_url, options) => {
    const id = JSON.parse(options.body).key[0];
    seen.push(id);
    if (id === 'a') {
      await f.post(['b'], 'arrived while HTTP was waiting');
      return new Response(null, { status: 503 });
    }
    if (id === 'b') throw new Error('lost HTTP acknowledgement');
    return new Response(null, { status: 204 });
  } });
  const paseo = new PaseoWakeTransport({ discover: discoverIdle, sendWake: async request => { wakes.push(request.prompt); } });
  const sweep = () => dispatchEligibleCards(f.ledger, owner, { transports: [http, paseo] });
  await sweep();
  assert.deepEqual(seen, ['a']);
  assert.deepEqual(wakes, [renderDeliveryReminder(['sent via fallback'])]);
  assert.deepEqual((await f.pending()).map(card => card.key), [['b']]);
  await f.post(['c'], 'independent HTTP card');
  await sweep();
  assert.deepEqual(seen, ['a', 'b', 'c']);
  assert.equal(wakes.length, 1);
  assert.deepEqual((await f.attempts()).map(a => [a.seq, a.routeKind, a.outcome]), [
    [1, 'http', 'failed'], [1, 'paseo', 'accepted'], [2, 'http', 'unknown'], [3, 'http', 'accepted'],
  ]);
});

test('posted-card fallback respects priority even when a Paseo prefix takes custody', async t => {
  for (const [routes, uncertain] of [[[httpRoute, paseoRoute], false], [[paseoRoute, httpRoute], false], [[paseoRoute, httpRoute], true]]) {
    await t.test(`${routes[0].kind} first, wake ${uncertain ? 'unknown' : 'accepted'}`, async t => {
      const f = await paseoFixture(t, routes);
      const older = 'x'.repeat(BOUNDARY_CONTEXT_MAX);
      await f.post(['older'], older);
      await f.post(['key'], 'new message');
      const seen = [];
      const http = new HttpWakeTransport({ fetch: async (_url, options) => {
        seen.push(['http', JSON.parse(options.body).key]);
        return new Response(null, { status: routes[0] === httpRoute ? 503 : 204 });
      } });
      const paseo = new PaseoWakeTransport({ discover: discoverIdle, sendWake: async request => {
        seen.push(['paseo', request.prompt]);
        if (uncertain) throw new Error('lost wake acknowledgement');
      } });
      await dispatchPostedCard(f.ledger, owner, ['key'], { transports: [http, paseo] });
      if (routes[0] === httpRoute) {
        assert.deepEqual(seen, [['http', ['key']], ['paseo', renderDeliveryReminder(['new message'])]]);
        assert.deepEqual((await f.pending()).map(card => card.key), [['older']]);
      } else {
        assert.deepEqual(seen, [['paseo', renderDeliveryReminder([older])], ['http', ['key']]]);
        assert.deepEqual(await f.pending(), []);
        assert.equal((await f.attempts())[0].outcome, uncertain ? 'unknown' : 'accepted');
      }
    });
  }
});

test('failed Paseo routes do not revisit the FIFO head, and discovery errors prove failure without claiming', async t => {
  const f = await paseoFixture(t);
  await f.post(['first'], 'x'.repeat(BOUNDARY_CONTEXT_MAX));
  await f.post(['next'], 'later');
  let discoveries = 0, sends = 0;
  const rejected = new PaseoWakeTransport({ discover: async () => { discoveries++; return discoverIdle(); },
    sendWake: async () => { sends++; throw new DeliveryError('rejected'); } });
  await dispatchEligibleCards(f.ledger, owner, { transports: [rejected] });
  assert.equal(discoveries, 1);
  assert.equal(sends, 1);
  assert.deepEqual((await f.attempts()).map(a => [a.seq, a.outcome]), [[1, 'failed']]);
  const unavailable = new PaseoWakeTransport({ discover: async () => ({ agents: [], error: 'no inventory command' }) });
  const results = [];
  assert.equal(await dispatchPostedCard(f.ledger, owner, ['next'], {
    transports: [unavailable], observeFailure: true, track: result => results.push(result),
  }), 'failed');
  assert.deepEqual(results, [{ outcome: 'failed', persistence: 'recorded' }]);
  assert.equal((await f.attempts()).length, 1);
});

test('Square submits a Paseo wake as a queued message, not a steer', async t => {
  const daemon = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => {
    for (const socket of daemon.clients) socket.terminate();
    return new Promise(resolve => daemon.close(resolve));
  });
  const requests = [];
  daemon.on('connection', socket => socket.on('message', raw => {
    const { type, message } = JSON.parse(raw.toString());
    const answer = message ? { type: 'send_agent_message_response', payload: {
      requestId: message.requestId, agentId: message.agentId, accepted: true, error: null,
    } } : { type: 'status', payload: { status: 'server_info', serverId: 'srv_test', version: '0.23.2',
      features: { nonAgentMessageQueue: true } } };
    if (message) requests.push(message);
    socket.send(JSON.stringify(type === 'ping' ? { type: 'pong' } : { type: 'session', message: answer }));
  }));
  await once(daemon, 'listening');
  const previous = process.env.PASEO_HOST;
  process.env.PASEO_HOST = `tcp://127.0.0.1:${daemon.address().port}`;
  t.after(() => { process.env.PASEO_HOST = previous; });
  await sendPaseoWake({ agentId: 'agent', prompt: 'wake prompt', messageId: 'wake-token' });
  assert.deepEqual(requests.map(({ agentId, text, messageId, activeTurnBehavior }) => [agentId, text, messageId, activeTurnBehavior]),
    [['agent', 'wake prompt', 'wake-token', 'queue']]);
});
