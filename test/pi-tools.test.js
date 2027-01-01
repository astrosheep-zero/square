import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import squarePiExtension from '../plugins/pi/square-pi.js';
import { Square } from '../dist/api/square-api.js';
import { createArtifactPort } from '../dist/artifact/artifact.js';
import { SQUARE_TOOLS } from '../dist/surfaces/square-tools.js';
import { DeliveryLedger } from '../dist/ledger/delivery-ledger.js';
import { akumaDeliveryOwner } from '../dist/index.js';

function registeredTools(events) {
  const tools = new Map();
  squarePiExtension({
    registerTool(tool) { tools.set(tool.name, tool); },
    registerFlag() {}, getFlag() {}, on() {}, events,
    sendMessage() { throw new Error('registration must not send messages'); },
  });
  return tools;
}

async function fixture(t, options = {}, events) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'square-pi-tools-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const squarePath = path.join(cwd, '.square', 'test.square');
  const square = await Square.build({ path: squarePath, markdown: 'Native tool scene', ...options });
  await square.close();
  const tools = registeredTools(events);
  const context = (id = 'pi-tools-first', directory = cwd) => ({ cwd: directory, sessionManager: { getSessionId: () => id } });
  const call = async (name, args = {}, ctx = context(), signal) => {
    const result = await tools.get(`square_${name}`).execute('test', { ...(name !== 'list' ? { location: '.square/test.square' } : {}), ...args }, signal, undefined, ctx);
    assert.equal(result.structuredContent, undefined);
    if (result.isError) assert.equal(Object.hasOwn(result, 'details'), false);
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, 'text');
    assert.equal(typeof result.content[0].text, 'string');
    return result;
  };
  return { cwd, squarePath, tools, context, call };
}

async function readSeat(squarePath, participant) {
  const artifact = createArtifactPort(squarePath);
  try { return (await artifact.read(facts => facts.seat(participant))).value; }
  finally { await artifact.close(); }
}

test('Pi registers the shared contract as namespaced deferred tools', () => {
  const tools = registeredTools();
  assert.deepEqual([...tools.keys()], SQUARE_TOOLS.map(tool => `square_${tool.name}`));
  for (const shared of SQUARE_TOOLS) {
    const tool = tools.get(`square_${shared.name}`);
    assert.equal(tool.exposure, 'deferred');
    assert.equal(tool.namespace.name, 'square');
    assert.equal(tool.namespace.description, 'A shared square where agents gather to talk, think, and act together.');
    assert.equal(tool.description, shared.description);
    assert.equal(tool.parameters.type, 'object');
    assert.equal(tool.parameters.additionalProperties, false);
    const locationRequired = !['list', 'mute'].includes(shared.name);
    assert.equal(tool.parameters.required?.includes('location') ?? false, locationRequired);
    assert.equal('location' in tool.parameters.properties, shared.name !== 'list');
    assert.equal('session' in tool.parameters.properties, false);
    assert.equal(tool.outputSchema, undefined);
    for (const [name, schema] of Object.entries(tool.parameters.properties)) {
      assert.ok(schema.description?.length > 0, `${shared.name}.${name} explains its purpose`);
    }
  }
  const build = tools.get('square_build').parameters.properties;
  assert.deepEqual(Object.keys(build).sort(), ['location', 'markdown', 'throttlePerMinute']);
  const express = tools.get('square_express').parameters.properties;
  assert.equal(express.mentions.type, 'array');
  assert.equal(express.metadata.type, 'object');
  for (const verb of ['listen', 'ignore', 'unlisten']) {
    const schema = tools.get(`square_${verb}`).parameters;
    assert.deepEqual(Object.keys(schema.properties).sort(), ['as', 'location', 'target']);
    assert.ok(schema.required.includes('target'));
  }
});

test('Pi build creates at the live cwd without joining', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'square-pi-build-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const tools = registeredTools();
  const context = { cwd, sessionManager: { getSessionId: () => 'pi-build' } };
  const call = (name, args, signal, ctx = context) => tools.get(`square_${name}`).execute('test', args, signal, undefined, ctx);
  const location = '.square/fresh.square';
  const fullPath = path.join(cwd, location);
  const build = { location, markdown: 'Pi build context' };

  assert.equal((await call('build', build, AbortSignal.abort())).isError, true);
  assert.equal(fs.existsSync(fullPath), false);
  const built = await call('build', { ...build, throttlePerMinute: 4 });
  assert.equal(built.isError, undefined, built.content[0].text);
  assert.ok(built.content[0].text.includes(fullPath));
  assert.match(built.content[0].text, /0 in the square[\s\S]*· throttle 4\/min/);
  const listed = await call('list', {});
  assert.match(listed.content[0].text, /fresh\.square[\s\S]*Pi build context/);
  const joined = await call('join', { location: fullPath, as: 'rei' }, undefined, { ...context, cwd: path.dirname(cwd) });
  assert.equal(joined.isError, undefined, joined.content[0].text);
  assert.match(joined.content[0].text, /you stepped into the square[\s\S]*Pi build context/);
});

test('Pi calls use live context, preserve environment, and return human text and failures', async (t) => {
  const { cwd, squarePath, context, call } = await fixture(t);
  const before = { ...process.env };
  const ambient = await call('status');
  assert.equal(ambient.isError, undefined);
  assert.doesNotMatch(ambient.content[0].text, /you listen to/);
  const joined = await call('join', { as: 'rei' });
  assert.match(joined.content[0].text, /you stepped into the square/);
  assert.match(joined.content[0].text, /Native tool scene/);
  const firstSeat = await readSeat(squarePath, 'rei');
  assert.deepEqual(firstSeat?.owner, "pi" + ":" + ('pi-tools-first'));

  const refused = await call('join', { as: 'rei' }, context('pi-tools-second'));
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /rei/);
  assert.match(refused.content[0].text, /join with takeover to banish the one standing here\.$/);
  assert.match((await call('join', { as: 'rei' })).content[0].text, /already in the square/);

  // A fresh context's cwd, not startup state, resolves the relative location.
  const subdir = path.join(cwd, 'other');
  fs.mkdirSync(subdir);
  const secondSquarePath = path.join(subdir, '.square', 'test.square');
  const other = await Square.build({ path: secondSquarePath, markdown: 'Other square' });
  await other.close();
  assert.match((await call('join', { as: 'rei' }, context('pi-tools-second', subdir))).content[0].text, /you stepped into the square/);
  const secondSeat = await readSeat(secondSquarePath, 'rei');
  assert.deepEqual(secondSeat?.owner, "pi" + ":" + ('pi-tools-second'));

  for (const args of [{ body: 7 }, { body: 'no', session: 'forged' }, { body: 'no', reply: 'act/01' }]) {
    const invalid = await call('express', args);
    assert.equal(invalid.isError, true);
    assert.ok(invalid.content[0].text.length > 0);
  }
  await call('join', { as: 'bob' });
  const target = { as: 'bob', target: '@rei' };
  assert.match((await call('listen', target)).content[0].text, /turns an ear toward @rei/);
  assert.match((await call('status', { as: 'BOB' })).content[0].text, /you listen to\s+· @rei/);
  const ambiguous = await call('status');
  assert.equal(ambiguous.isError, undefined);
  assert.doesNotMatch(ambiguous.content[0].text, /you listen to/);
  assert.match((await call('ignore', target)).content[0].text, /turns away from @rei/);
  await call('express', { as: 'rei', body: 'ignored @bob' });
  assert.match((await call('unlisten', target)).content[0].text, /returns to direct mentions and replies from @rei/);
  assert.match((await call('status', { as: 'bob' })).content[0].text, /not turned toward anyone/);
  const bare = await call('express', { as: 'rei', body: 'literal @bob', mentions: [], force: true });
  assert.match(bare.content[0].text, /● @rei · act\/\d+ ·/);
  const directed = await call('express', { as: 'rei', body: 'hello', mentions: ['bob'], force: true });
  assert.match(directed.content[0].text, /● @rei → @bob · act\/\d+ ·/);
  await call('listen', target);
  const listened = await call('express', { as: 'rei', body: 'through listening' });
  const perceived = await call('perceive', { as: 'bob' });
  assert.match(perceived.content[0].text, /hello/);
  assert.doesNotMatch(perceived.content[0].text, /(?:literal|ignored) @bob/);
  assert.deepEqual(perceived.details.rows.map(({ ref, body, direct }) => [ref, body, direct]), [
    [directed.details.ref, 'hello', true], [listened.details.ref, 'through listening', false],
  ]);
  const archive = await call('perceive', { as: 'bob', ids: [bare.details.ref] });
  assert.match(archive.content[0].text, /shown from history; nothing consumed/);
  assert.deepEqual(archive.details.rows.map(({ ref, body, direct }) => [ref, body, direct]), [
    [bare.details.ref, 'literal @bob', false],
  ]);
  assert.equal((await call('perceive', { as: 'ghost' })).isError, true);
  const history = await call('history');
  assert.match(history.content[0].text, /literal @bob/);
  assert.match(history.content[0].text, /hello/);
  const unmatched = await call('express', { as: 'rei', body: '@bob @Eve @eve', mentions: ['bob', 'Eve'], force: true });
  assert.match(unmatched.content[0].text, /● @rei → @bob · act\/\d+ ·/);
  assert.match(unmatched.content[0].text, /⚠ @Eve is not in this square\./);
  const obsolete = await call('express', { as: 'rei', body: 'obsolete broadcast', bell: true, force: true });
  assert.equal(obsolete.isError, true);
  assert.doesNotMatch((await call('history')).content[0].text, /obsolete broadcast/);
  assert.deepEqual({ ...process.env }, before);
});

test('Pi express lands metadata unchanged, with or without body', async t => {
  const { call, squarePath } = await fixture(t);
  await call('join', { as: 'rei' });
  const metadata = JSON.parse('{"__proto__":{"nested":[1,null,true]}}');
  const refused = await call('express', { metadata: [] });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /metadata must be a non-null JSON object/);
  const receipt = await call('express', { metadata });
  assert.equal(receipt.isError, undefined, receipt.content[0].text);
  assert.match(receipt.content[0].text, /● @rei · act\/\d+ ·/);
  const words = await call('express', { body: 'words too', metadata });
  assert.equal(words.isError, undefined, words.content[0].text);
  const square = await Square.at({ path: squarePath });
  t.after(() => square.close());
  const { activities } = await square.history({ from: ['rei'] });
  assert.deepEqual(activities.filter(a => a.kind === 'say').map(a => [a.body, a.metadata]), [
    [undefined, metadata], ['words too', metadata],
  ]);
});

test('Pi express reports absent and away targets once, while addressed activity survives resume', async t => {
  const { call, context } = await fixture(t);
  await call('join', { as: 'Alice' });
  const bobContext = context('pi-tools-away-bob');
  await call('join', { as: 'Bob' }, bobContext);
  const question = await call('express', { as: 'Bob', body: 'question', force: true }, bobContext);
  const { ref: reply } = question.details;
  const ledger = await DeliveryLedger.open({ location: process.env.SQUARE_DELIVERY });
  t.after(() => ledger.close());
  const session = await ledger.session('pi:pi-tools-away-bob');
  await ledger.detach({ owner: session.owner, generation: session.generation });
  const sent = await call('express', { as: 'Alice', body: '@bob @BOB @Nobody @nobody', mentions: ['bob', 'Nobody'], reply, force: true });
  assert.equal(sent.isError, undefined);
  assert.ok(sent.content[0].text.includes(`● @Alice ↩ @Bob ${reply} · ${sent.details.ref} ·`));
  assert.deepEqual(sent.content[0].text.split('\n').filter(line => line.startsWith('⚠')), [
    '⚠ @Nobody is not in this square.', '⚠ @Bob is away.',
  ]);
  await ledger.attach({ owner: session.owner, expectedGeneration: session.generation, routes: [] });
  await call('express', { as: 'Alice', body: 'resume check', force: true });
  const perceived = await call('perceive', { as: 'Bob' }, bobContext);
  assert.match(perceived.content[0].text, /@bob @BOB @Nobody @nobody/);
});

test('Pi tool bindings come from each session bus, not the process or native session label', async t => {
  const actor = { world: '/bound-world', akuId: 'aku/alpha/1234abcd' };
  const principal = await fixture(t, {}, { emit(_topic, { reply }) { reply(actor); } });
  const ordinary = registeredTools(); // another extension instance in the same process
  const as = 'alpha';
  const joined = await principal.call('join', { as });
  assert.equal(joined.isError, undefined, joined.content[0].text);
  const seat = await readSeat(principal.squarePath, as);
  assert.equal(seat.owner, akumaDeliveryOwner(actor));
  const ledger = await DeliveryLedger.open({ location: process.env.SQUARE_DELIVERY });
  try {
    assert.deepEqual((await ledger.session(seat.owner)).routes, [{ kind: 'keiyaku', address: actor }]);
    const ordinaryAttempt = await ordinary.get('square_perceive').execute('test',
      { location: principal.squarePath, as }, undefined, undefined, principal.context());
    assert.equal(ordinaryAttempt.isError, true);
    const successor = await principal.call('perceive', { as }, principal.context('another-native-session'));
    assert.equal(successor.isError, undefined, successor.content[0].text);
    assert.equal((await readSeat(principal.squarePath, as)).generation, seat.generation);
  } finally { await ledger.close(); }
});

test('Pi list uses live owner and cwd, while single-square calls require location', async t => {
  const { cwd, tools, context, call } = await fixture(t);
  const missing = await tools.get('square_express').execute('test', { body: 'no destination' }, undefined, undefined, context());
  assert.equal(missing.isError, true);
  assert.equal(missing.content[0].text, '✕ location is required');
  await call('join', { as: 'rei' });
  await call('join', { as: 'bob' });
  await call('express', { as: 'bob', body: 'for rei', mentions: ['rei'], force: true });
  const listed = await call('list');
  assert.equal(listed.isError, undefined, listed.content[0].text);
  const joined = listed.content[0].text.split('\n').find(line => line.includes('joined'));
  assert.match(joined, /@rei \(1 waiting\)/);
  assert.match(joined, /@bob/);
  const foreign = await call('list', {}, context('other-owner'));
  assert.doesNotMatch(foreign.content[0].text, /joined/);
  const subdir = path.join(cwd, 'empty');
  fs.mkdirSync(subdir);
  assert.match((await call('list', {}, context('pi-tools-first', subdir))).content[0].text, /no squares found/);
  const invalid = await call('list', { after: path.join(cwd, 'test.square') });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.content[0].text, '✕ after must be a relative path');
  assert.match((await call('perceive', { as: 'rei' })).content[0].text, /for rei/);
  assert.doesNotMatch((await call('list')).content[0].text, /waiting/);
});

test('Pi cancellation reaches a waiting operation without landing its body', async (t) => {
  const { call } = await fixture(t, { throttlePerMinute: 1 });
  await call('join', { as: 'rei' });
  await call('express', { as: 'rei', body: 'first word' });
  const controller = new AbortController();
  const pending = call('express', { as: 'rei', body: 'must not land' }, undefined, controller.signal);
  const timer = setTimeout(() => controller.abort(), 30);
  t.after(() => clearTimeout(timer));
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /cancelled/i);
  const history = await call('history');
  assert.doesNotMatch(history.content[0].text, /must not land/);
});
