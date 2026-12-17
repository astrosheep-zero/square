import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { Square, SquareError } from '../dist/index.js';
import {
  BUILD_HINT, EMPTY_LIST_HINT, EXPRESS_CROWD_MENTION_HINT, EXPRESS_LONG_BODY_HINT, EXPRESS_NO_AUDIENCE_HINT,
  EXPRESS_STYLE_HINTS, HINT_COOLDOWN_MS, JOIN_HINT, LISTEN_HINT, PERCEIVE_BASE_HINTS, PERCEIVE_CROWD_MENTION_HINT,
  PERCEIVE_LISTEN_HINT, STYLE_HINT_GAP_MS,
} from '../dist/core/hints.js';
import { UNREAD_BLOCK_GRACE_MS } from '../dist/core/runtime.js';
import { renderExpression, renderFailureLines } from '../dist/surfaces/operation-presentation.js';
import { createSquareMcpServer } from '../dist/surfaces/mcp.js';
import squarePiExtension from '../plugins/pi/square-pi.js';
import { run, withName } from './square-cli-helpers.js';

function clockAt(initial = 10_000) {
  let current = initial;
  return {
    now: () => current,
    set: (value) => { current = value; },
    advance: (delta) => { current += delta; return current; },
  };
}

function tempRoot(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'square-hints-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('build, join, listen, and empty/non-empty list hints follow A/B layering across CLI, MCP, and Pi', async (t) => {
  const root = tempRoot(t);

  // Empty list shows .square/ + build guidance; non-empty list omits it.
  const emptyCli = run(['list'], { cwd: root });
  assert.equal(emptyCli.status, 0, emptyCli.stderr);
  assert.ok(emptyCli.stdout.includes(EMPTY_LIST_HINT));

  // CLI build inside .square/ includes BUILD_HINT without outside warning.
  const insidePath = path.join(root, '.square', 'studio.square');
  const buildInside = run(['--location', '.square/studio.square', 'build'], { cwd: root, input: 'Studio context' });
  assert.equal(buildInside.status, 0, buildInside.stderr);
  assert.ok(buildInside.stdout.includes(BUILD_HINT));
  assert.doesNotMatch(buildInside.stdout, /outside \.square\//);

  // CLI build outside .square/ carries BOTH outside warning and BUILD_HINT (Class A coexists).
  const buildOutside = run(['--location', 'outside.square', 'build'], { cwd: root, input: 'Outside context' });
  assert.equal(buildOutside.status, 0, buildOutside.stderr);
  assert.match(buildOutside.stdout, /⚠ built outside \.square\//);
  assert.ok(buildOutside.stdout.includes(BUILD_HINT));

  // Non-empty list omits EMPTY_LIST_HINT.
  const nonEmptyCli = run(['list'], { cwd: root });
  assert.equal(nonEmptyCli.status, 0, nonEmptyCli.stderr);
  assert.equal(nonEmptyCli.stdout.includes(EMPTY_LIST_HINT), false);

  // Join (first entry & re-entry after done) includes JOIN_HINT; idempotent reconnect omits it.
  const firstJoin = run(withName(insidePath, 'Alice', ['join']), { cwd: root });
  assert.equal(firstJoin.status, 0, firstJoin.stderr);
  assert.ok(firstJoin.stdout.includes(JOIN_HINT));

  const reconnect = run(withName(insidePath, 'Alice', ['join']), { cwd: root });
  assert.equal(reconnect.status, 0, reconnect.stderr);
  assert.equal(reconnect.stdout.includes(JOIN_HINT), false);

  // Listen shows LISTEN_HINT only when newly enabled; repeat listen, ignore, unlisten, status, history, done, mute emit no hint.
  const listen1 = run(withName(insidePath, 'Alice', ['listen', 'Bob']), { cwd: root });
  assert.equal(listen1.status, 0, listen1.stderr);
  assert.ok(listen1.stdout.includes(LISTEN_HINT));

  const listenRepeat = run(withName(insidePath, 'Alice', ['listen', 'Bob']), { cwd: root });
  assert.equal(listenRepeat.status, 0, listenRepeat.stderr);
  assert.equal(listenRepeat.stdout.includes(LISTEN_HINT), false);

  for (const args of [['unlisten', 'Bob'], ['ignore', 'Bob'], ['status'], ['history'], ['mute', '5m'], ['mute', 'off'], ['done']]) {
    const res = run(withName(insidePath, 'Alice', args), { cwd: root });
    assert.equal(res.status, 0, `${args.join(' ')}: ${res.stderr}`);
    assert.equal(res.stdout.includes(LISTEN_HINT), false);
    assert.equal(res.stdout.includes(JOIN_HINT), false);
  }

  // Re-entry after done gets JOIN_HINT again.
  const rejoin = run(withName(insidePath, 'Alice', ['join']), { cwd: root });
  assert.equal(rejoin.status, 0, rejoin.stderr);
  assert.ok(rejoin.stdout.includes(JOIN_HINT));

  // MCP and Pi share build / join / listen / empty-list hints.
  const emptyDir = path.join(root, 'empty-sub');
  fs.mkdirSync(emptyDir);
  const server = createSquareMcpServer({ cwd: emptyDir, owner: 'test:mcp-hints' });
  const client = new Client({ name: 'hints-mcp', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => { await client.close(); await server.close(); });

  const mcpEmpty = await client.callTool({ name: 'list', arguments: {} });
  assert.ok(mcpEmpty.content[0].text.includes(EMPTY_LIST_HINT));
  const mcpBuild = await client.callTool({ name: 'build', arguments: { location: '.square/m.square', markdown: 'MCP' } });
  assert.ok(mcpBuild.content[0].text.includes(BUILD_HINT));
  const mcpJoin = await client.callTool({ name: 'join', arguments: { location: '.square/m.square', as: 'Mcp' } });
  assert.ok(mcpJoin.content[0].text.includes(JOIN_HINT));
  const mcpListen = await client.callTool({ name: 'attention', arguments: { location: '.square/m.square', as: 'Mcp', target: 'Other', state: 'listen' } });
  assert.ok(mcpListen.content[0].text.includes(LISTEN_HINT));

  const piDir = path.join(root, 'pi-sub');
  fs.mkdirSync(piDir);
  const tools = new Map();
  squarePiExtension({ registerTool: (tool) => tools.set(tool.name, tool), registerFlag() {}, getFlag() {}, on() {} });
  const piCtx = { cwd: piDir, sessionManager: { getSessionId: () => 'pi-hints-session' } };
  const piEmpty = await tools.get('square_list').execute('l1', {}, undefined, undefined, piCtx);
  assert.ok(piEmpty.content[0].text.includes(EMPTY_LIST_HINT));
  const piBuild = await tools.get('square_build').execute('b1', { location: '.square/p.square', markdown: 'Pi' }, undefined, undefined, piCtx);
  assert.ok(piBuild.content[0].text.includes(BUILD_HINT));
  const piJoin = await tools.get('square_join').execute('j1', { location: '.square/p.square', as: 'Pi' }, undefined, undefined, piCtx);
  assert.ok(piJoin.content[0].text.includes(JOIN_HINT));
  const piListen = await tools.get('square_attention').execute('a1', { location: '.square/p.square', as: 'Pi', target: 'Other', state: 'listen' }, undefined, undefined, piCtx);
  assert.ok(piListen.content[0].text.includes(LISTEN_HINT));
});

test('express hints: empty audience (A), crowd mention >=3 & long body >1200 (B + cooldown), style rotation (C, linter-free + 20m gap)', async (t) => {
  const clock = clockAt(100_000);
  const square = Square.inMemory({ markdown: 'express hints', clock: clock.now });
  t.after(() => square.close());
  const alice = (await square.join('Alice', { owner: 'test:alice' })).participant;
  const bob = (await square.join('Bob', { owner: 'test:bob' })).participant;
  await square.join('Cara', { owner: 'test:cara' });
  await square.join('Dan', { owner: 'test:dan' });

  // 1. Bare say with nobody listening -> Class A noAudience fact, suppresses Class C.
  const bareEmpty = await alice.express('hello into the void');
  assert.equal(bareEmpty.noAudience, true);
  assert.equal(bareEmpty.hint, undefined);
  assert.ok(renderExpression(bareEmpty).includes(EXPRESS_NO_AUDIENCE_HINT));

  // Bare long dump (>1200 chars) with empty audience -> Class A AND Class B coexist!
  clock.advance(1000);
  const bareLong = await alice.express('x'.repeat(1201));
  assert.equal(bareLong.noAudience, true);
  assert.equal(bareLong.hint, EXPRESS_LONG_BODY_HINT);
  const bareLongText = renderExpression(bareLong);
  assert.ok(bareLongText.includes(EXPRESS_NO_AUDIENCE_HINT));
  assert.ok(bareLongText.includes(EXPRESS_LONG_BODY_HINT));

  // Once Bob listens to Alice, a bare say no longer triggers empty audience.
  await bob.attention({ target: 'Alice', state: 'listen' });
  clock.advance(1000);
  const bareHeard = await alice.express('now Bob is listening');
  assert.equal(bareHeard.noAudience, undefined);
  assert.equal(bareHeard.hint, undefined);

  // Long body again within 5 says & 15 minutes -> skipped by B cooldown (ownActivityCount === 4).
  clock.advance(1000);
  const longCooled = await alice.express('y'.repeat(1205));
  assert.equal(longCooled.hint, undefined);

  // Crowd mention (>= 3) fires even when long-body is on cooldown (ownActivityCount === 5; B takes precedence over C!).
  clock.advance(1000);
  const crowd1 = await alice.express('calling everyone', { mentions: ['Bob', 'Cara', 'Dan'] });
  assert.equal(crowd1.hint, EXPRESS_CROWD_MENTION_HINT);

  // Crowd mention again within 5 says & 15 minutes -> skipped by cooldown.
  clock.advance(1000);
  const crowdCooled = await alice.express('calling everyone again', { mentions: ['Bob', 'Cara', 'Dan'] });
  assert.equal(crowdCooled.hint, undefined);

  // Crowd mention + long body together when crowd is cooled down and long body is > 5 says ago -> long body fires!
  for (let i = 0; i < 4; i++) {
    clock.advance(1000);
    await alice.express(`filler ${i}`, { mentions: ['Bob'] });
  }
  // At this point: bareLong was at say #2, longCooled at #4, crowd1 at #5, crowdCooled at #6, fillers at #7,#8,#9,#10.
  // Next say (#11): last 5 says are #6(crowd), #7, #8, #9, #10 -> crowd STILL in last 5 (within 15m), long body is NOT in last 5!
  clock.advance(1000);
  const crowdCooledLongFires = await alice.express('z'.repeat(1201), { mentions: ['Bob', 'Cara', 'Dan'] });
  assert.equal(crowdCooledLongFires.hint, EXPRESS_LONG_BODY_HINT);

  // After 15 minutes pass, crowd mention cooldown expires and fires again.
  clock.advance(HINT_COOLDOWN_MS);
  const crowdAfter15m = await alice.express('crowd after 15m', { mentions: ['Bob', 'Cara', 'Dan'] });
  assert.equal(crowdAfter15m.hint, EXPRESS_CROWD_MENTION_HINT);

  // Class C style rotation: does NOT inspect *asterisks*, rotates every 5th say and across >= 20m gaps.
  // Alice is currently at say #12. Send #13, #14 (no hint), #15 (hits cadence 15 -> index 2).
  clock.advance(1000);
  assert.equal((await alice.express('*already has asterisks* #13', { mentions: ['Bob'] })).hint, undefined);
  clock.advance(1000);
  assert.equal((await alice.express('plain #14', { mentions: ['Bob'] })).hint, undefined);
  clock.advance(1000);
  const at15 = await alice.express('*already has asterisks* #15', { mentions: ['Bob'] });
  assert.equal(at15.hint, EXPRESS_STYLE_HINTS[2]);

  // 20-minute gap triggers style hint even off the %5 cadence (say #16), anti-compression.
  clock.advance(STYLE_HINT_GAP_MS);
  const afterGap = await alice.express('*nods* after 20 minutes', { mentions: ['Bob'] });
  assert.ok(EXPRESS_STYLE_HINTS.includes(afterGap.hint));

  // Verify %5 rotation hits index 0 (*asterisks* hint) even when the message ALREADY contains *asterisks* (never a linter!).
  const freshSquare = Square.inMemory({ markdown: 'linter-free', clock: clock.now });
  t.after(() => freshSquare.close());
  const a2 = (await freshSquare.join('Alice', { owner: 'test:a2' })).participant;
  await freshSquare.join('Bob', { owner: 'test:b2' });
  const observed = [];
  for (let i = 1; i <= 20; i++) {
    clock.advance(1000);
    const res = await a2.express(`*waves* message ${i}`, { mentions: ['Bob'] });
    if (res.hint !== undefined) observed.push([i, res.hint]);
  }
  assert.deepEqual(observed, [
    [5, EXPRESS_STYLE_HINTS[0]],
    [10, EXPRESS_STYLE_HINTS[1]],
    [15, EXPRESS_STYLE_HINTS[2]],
    [20, EXPRESS_STYLE_HINTS[3]],
  ]);
});

test('perceive hints: quiet on first ordinary message, crowd mention B + cooldown, rotation from 3/8/13/18 + 20m gap, listen only at standingCount >= 5', async (t) => {
  const clock = clockAt(200_000);
  const square = Square.inMemory({ markdown: 'perceive hints', clock: clock.now });
  t.after(() => square.close());
  const alice = (await square.join('Alice', { owner: 'test:alice' })).participant;
  const bob = (await square.join('Bob', { owner: 'test:bob' })).participant;
  const cara = (await square.join('Cara', { owner: 'test:cara' })).participant;
  const dan = (await square.join('Dan', { owner: 'test:dan' })).participant;

  // Empty perceive never emits a hint.
  assert.equal((await bob.perceive()).hint, undefined);

  // 1st and 2nd ordinary single-person messages emit NO cold-water hint.
  clock.advance(1000);
  await alice.express('hey Bob #1', { mentions: ['Bob'], force: true });
  assert.equal((await bob.perceive()).hint, undefined);

  clock.advance(1000);
  await alice.express('hey Bob #2', { mentions: ['Bob'], force: true });
  assert.equal((await bob.perceive()).hint, undefined);

  // 3rd ordinary message crosses 3 -> first base rotation hint.
  clock.advance(1000);
  await alice.express('hey Bob #3', { mentions: ['Bob'], force: true });
  assert.equal((await bob.perceive()).hint, PERCEIVE_BASE_HINTS[0]);

  // 4th..7th emit nothing when < 20m apart.
  for (let i = 4; i <= 7; i++) {
    clock.advance(1000);
    await alice.express(`hey Bob #${i}`, { mentions: ['Bob'], force: true });
    assert.equal((await bob.perceive()).hint, undefined);
  }

  // 8th crosses 8 -> second base rotation hint.
  clock.advance(1000);
  await alice.express('hey Bob #8', { mentions: ['Bob'], force: true });
  assert.equal((await bob.perceive()).hint, PERCEIVE_BASE_HINTS[1]);

  // 9th..12th quiet; 13th crosses 13 -> third base rotation hint.
  for (let i = 9; i <= 12; i++) {
    clock.advance(1000);
    await alice.express(`hey Bob #${i}`, { mentions: ['Bob'], force: true });
    assert.equal((await bob.perceive()).hint, undefined);
  }
  clock.advance(1000);
  await alice.express('hey Bob #13', { mentions: ['Bob'], force: true });
  assert.equal((await bob.perceive()).hint, PERCEIVE_BASE_HINTS[2]);

  // With only 4 standing participants (< 5), crossing 18 wraps to base[0] (NEVER includes PERCEIVE_LISTEN_HINT).
  for (let i = 14; i <= 17; i++) {
    clock.advance(1000);
    await alice.express(`hey Bob #${i}`, { mentions: ['Bob'], force: true });
    assert.equal((await bob.perceive()).hint, undefined);
  }
  clock.advance(1000);
  await alice.express('hey Bob #18', { mentions: ['Bob'], force: true });
  assert.equal((await bob.perceive()).hint, PERCEIVE_BASE_HINTS[0]);

  // 20-minute gap triggers gentle rotation off-cadence (at #19).
  clock.advance(STYLE_HINT_GAP_MS);
  await alice.express('hey Bob #19 after 20m', { mentions: ['Bob'], force: true });
  const afterGap = await bob.perceive();
  assert.ok(PERCEIVE_BASE_HINTS.includes(afterGap.hint));

  // Add a 5th standing participant (standingCount === 5): crossing 18 for Cara (fresh) includes PERCEIVE_LISTEN_HINT!
  await square.join('Eve', { owner: 'test:eve' });
  const caraHints = [];
  for (let i = 1; i <= 18; i++) {
    clock.advance(1000);
    await alice.express(`to Cara #${i}`, { mentions: ['Cara'], force: true });
    const res = await cara.perceive();
    if (res.hint !== undefined) caraHints.push([i, res.hint]);
  }
  assert.deepEqual(caraHints, [
    [3, PERCEIVE_BASE_HINTS[0]],
    [8, PERCEIVE_BASE_HINTS[1]],
    [13, PERCEIVE_BASE_HINTS[2]],
    [18, PERCEIVE_LISTEN_HINT],
  ]);

  // Crowd mention (>= 3) perceived by Dan: fires on first occurrence, cools down for 5 perceived says within 15m,
  // re-fires after 5 ordinary says OR after 15m.
  clock.advance(1000);
  await alice.express('crowd #1', { mentions: ['Bob', 'Cara', 'Dan'], force: true });
  assert.equal((await dan.perceive()).hint, PERCEIVE_CROWD_MENTION_HINT);

  clock.advance(1000);
  await alice.express('crowd #2 within cooldown', { mentions: ['Bob', 'Cara', 'Dan'], force: true });
  assert.equal((await dan.perceive()).hint, undefined);

  // Wait 15 minutes -> cooldown expires, crowd mention fires again!
  clock.advance(HINT_COOLDOWN_MS);
  await alice.express('crowd #3 after 15m', { mentions: ['Bob', 'Cara', 'Dan'], force: true });
  assert.equal((await dan.perceive()).hint, PERCEIVE_CROWD_MENTION_HINT);

  // Perceive 5 ordinary messages -> crowd mention falls out of last 5 -> fires again within 15m!
  for (let i = 0; i < 5; i++) {
    clock.advance(1000);
    await alice.express(`ordinary for Dan #${i}`, { mentions: ['Dan'], force: true });
    await dan.perceive();
  }
  clock.advance(1000);
  await alice.express('crowd #4 after 5 ordinary', { mentions: ['Bob', 'Cara', 'Dan'], force: true });
  assert.equal((await dan.perceive()).hint, PERCEIVE_CROWD_MENTION_HINT);
});

test('boundary and error states (deduplicated, behind, throttled, capped, empty perceive) never attach B/C hints', async (t) => {
  const clock = clockAt(500_000);
  const square = Square.inMemory({ markdown: 'boundaries', hardCap: 1, throttlePerMinute: 1, clock: clock.now });
  t.after(() => square.close());
  const alice = (await square.join('Alice', { owner: 'test:alice' })).participant;
  const bob = (await square.join('Bob', { owner: 'test:bob' })).participant;
  await square.join('Cara', { owner: 'test:cara' });
  await square.join('Dan', { owner: 'test:dan' });

  // Land crowd mention (hits cap 1).
  const first = await alice.express('crowd once', { mentions: ['Bob', 'Cara', 'Dan'] });
  assert.equal(first.hint, EXPRESS_CROWD_MENTION_HINT);

  // Deduplicated repeat -> NO hint, NO noAudience.
  const dup = await alice.express('crowd once', { mentions: ['Bob', 'Cara', 'Dan'] });
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.hint, undefined);
  assert.equal(dup.noAudience, undefined);

  // Capped refusal -> no B/C hint in rendered lines.
  let cappedErr;
  await assert.rejects(() => alice.express('another'), (err) => { cappedErr = err; return err instanceof SquareError && err.code === 'capped'; });
  const cappedText = renderFailureLines(cappedErr, { squarePath: '.square/s.square', name: 'Alice' }).join('\n');
  assert.equal(cappedText.includes(EXPRESS_CROWD_MENTION_HINT), false);

  // Capped participant perceiving a crowd mention -> terminalStatus === 'capped' -> no B/C hint.
  clock.advance(70_000);
  await bob.express('to capped crowd', { mentions: ['Alice', 'Cara', 'Dan'], force: true });
  const cappedPerceive = await alice.perceive();
  assert.equal(cappedPerceive.reason, 'capped');
  assert.equal(cappedPerceive.hint, undefined);

  // Behind & throttled refusals never include B/C hints.
  const sq2 = Square.inMemory({ markdown: 'gates', throttlePerMinute: 1, clock: clock.now });
  t.after(() => sq2.close());
  const a2 = (await sq2.join('Alice', { owner: 'test:a2' })).participant;
  const b2 = (await sq2.join('Bob', { owner: 'test:b2' })).participant;
  await b2.express('ping @Alice', { mentions: ['Alice'] });
  let throttledErr;
  await assert.rejects(() => a2.express('too fast', { noWait: true, force: true }), (err) => { throttledErr = err; return err.code === 'throttled'; });
  assert.doesNotMatch(renderFailureLines(throttledErr, { squarePath: '.square/s.square', name: 'Alice' }).join('\n'), /asterisks|crowd|heavy dumps/);

  clock.advance(UNREAD_BLOCK_GRACE_MS + 1000);
  let behindErr;
  await assert.rejects(() => a2.express('behind'), (err) => { behindErr = err; return err.code === 'behind'; });
  assert.doesNotMatch(renderFailureLines(behindErr, { squarePath: '.square/s.square', name: 'Alice' }).join('\n'), /asterisks|crowd|heavy dumps/);
});
