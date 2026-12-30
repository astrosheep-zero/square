import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { Square, SquareError, akumaDeliveryOwner, harnessOwner, decodeHarnessOwner, localUserOwner, inbox } from '../dist/index.js';
import { validateOwner } from '../dist/core/model.js';
import { createArtifactPort } from '../dist/artifact/artifact.js';
import { commandIdentity } from '../dist/cli/context.js';
import { requestPiAkumaActor } from '../dist/hosts/participant-identity.js';

test('a complete actor supersedes native routes, but explicit CLI ownership still wins', () => {
  const pair = { world: '/one:world', akuId: 'aku/alpha/1234abcd' };
  const env = { KEIYAKU_ACTOR_WORLD: pair.world, KEIYAKU_ACTOR_ID: pair.akuId,
    PI_SESSION_ID: 'physical', PASEO_AGENT_ID: 'managed' };
  const owner = akumaDeliveryOwner(pair);
  assert.deepEqual(commandIdentity(env), { owner, wakeAddress: { kind: 'keiyaku', address: pair } });
  assert.deepEqual(commandIdentity(env, 'explicit'), { owner: 'explicit' });
  assert.notEqual(owner, akumaDeliveryOwner({ ...pair, world: '/one' }));
  assert.notEqual(owner, akumaDeliveryOwner({ ...pair, akuId: 'aku/alpha/1234abce' }));
  assert.throws(() => commandIdentity({ ...env, KEIYAKU_ACTOR_ID: undefined }), /full AkuId/);
  assert.throws(() => commandIdentity({ ...env, CLAUDE_CODE_CHILD_SESSION: '1' }), /incomplete/);
  assert.throws(() => akumaDeliveryOwner({ ...pair, world: '/one/../two' }), /canonical absolute/);
});

test('the Pi identity request only captures one synchronous complete reply', () => {
  const pair = { world: '/world', akuId: 'aku/alpha/1234abcd' };
  let late;
  assert.equal(requestPiAkumaActor({ emit(topic, { reply }) {
    assert.equal(topic, 'keiyaku:actor:request');
    late = reply;
  } }), undefined);
  late(pair);
  assert.deepEqual(requestPiAkumaActor({ emit(_topic, { reply }) { reply(pair); } }), pair);
  assert.throws(() => requestPiAkumaActor({ emit(_topic, { reply }) { reply(pair); reply(pair); } }), /ambiguous/);
  assert.throws(() => requestPiAkumaActor({ emit(_topic, { reply }) { reply(undefined); } }), /Invalid/);
});

const cli = path.resolve(import.meta.dirname, '../dist/square.js');

test('opaque owners compare exactly while harness encoding roundtrips reserved segments', async t => {
  const coordinate = { channel: 'pi:fork', session: 'path/百分号%', agent: 'a:b/😀' };
  const encoded = harnessOwner(coordinate);
  assert.deepEqual(decodeHarnessOwner(encoded), coordinate);
  assert.notEqual(encoded, harnessOwner({ ...coordinate, session: 'path/百分号' }));
  assert.equal(commandIdentity({ SQUARE_OWNER: '  local owner  ' }).owner, '  local owner  ');
  assert.equal(commandIdentity({ SQUARE_OWNER: 'env' }, 'explicit').owner, 'explicit');
  assert.deepEqual(commandIdentity({ CLAUDE_CODE_SESSION_ID: 'native', PASEO_AGENT_ID: 'managed' }), {
    owner: harnessOwner({ channel: 'claude-code', session: 'native' }),
  });
  assert.deepEqual(commandIdentity({ PI_SESSION_ID: 'pi-session', PASEO_AGENT_ID: 'managed' }), {
    owner: harnessOwner({ channel: 'pi', session: 'pi-session' }),
  });
  assert.deepEqual(commandIdentity({ PASEO_AGENT_ID: 'managed' }), {
    owner: harnessOwner({ channel: 'paseo', session: 'managed' }),
    wakeAddress: { kind: 'paseo', address: { agentId: 'managed' } },
  });
  const agyRoot = 'a1000000-0000-4000-8000-000000000001';
  const agyChild = 'b2000000-0000-4000-8000-000000000002';
  assert.deepEqual(commandIdentity({ ANTIGRAVITY_CONVERSATION_ID: agyRoot, ANTIGRAVITY_ROOT_CONVERSATION_ID: agyRoot, PASEO_AGENT_ID: 'managed' }), {
    owner: harnessOwner({ channel: 'antigravity', session: agyRoot }),
    wakeAddress: { kind: 'paseo', address: { agentId: 'managed' } },
  });
  assert.deepEqual(commandIdentity({ ANTIGRAVITY_CONVERSATION_ID: agyChild, ANTIGRAVITY_ROOT_CONVERSATION_ID: agyRoot, PASEO_AGENT_ID: 'managed' }), {
    owner: harnessOwner({ channel: 'antigravity', session: agyChild }),
  });
  assert.deepEqual(commandIdentity({ ANTIGRAVITY_CONVERSATION_ID: agyRoot }), {
    owner: harnessOwner({ channel: 'antigravity', session: agyRoot }),
  });
  assert.throws(() => commandIdentity({ ANTIGRAVITY_CONVERSATION_ID: 'not-a-uuid' }), /Antigravity conversation identity is invalid/);
  for (const invalid of ['', 'control\u0000', 'control\u0085', '😀'.repeat(129)])
    assert.throws(() => validateOwner(invalid), SquareError);
  const square = Square.inMemory({ markdown: 'opaque ownership' });
  t.after(() => square.close());
  const alice = (await square.join('Alice', { owner: '  owner  ' })).participant;
  await assert.rejects(square.participant('Alice', { owner: 'owner' }), { code: 'already_joined' });
  assert.equal((await square.participant('Alice', { owner: '  owner  ' })).name, alice.name);
  await assert.rejects(inbox({}, undefined), { code: 'invalid_args' });
});

test('a plain terminal speaks under its local owner and an explicit owner cannot use its seat', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'square-owner-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'test.square');
  const env = { ...process.env, SQUARE_INDEX: path.join(root, 'index'), CODEX_THREAD_ID: '', PI_SESSION_ID: '',
    CLAUDE_CODE_SESSION_ID: '', CLAUDE_CODE_CHILD_SESSION: '', OPENCODE_SESSION_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_ROOT_CONVERSATION_ID: '', PASEO_AGENT_ID: '' };
  delete env.SQUARE_OWNER;
  const square = await Square.build({ path: file, markdown: 'terminal' });
  await square.close();
  const run = (args, overrides = {}, input) => spawnSync(process.execPath, [cli, '--location', file, ...args], {
    env: { ...env, ...overrides }, input, encoding: 'utf8', timeout: 5000,
  });
  for (const args of [['--as', 'me', 'join'], ['--as', 'me', 'express', '--force', 'plain terminal words']]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  const artifact = createArtifactPort(file);
  try {
    const seat = (await artifact.read(facts => facts.seat('me'))).value;
    assert.equal(seat.owner, localUserOwner(env.USER || env.LOGNAME));
    assert.equal(seat.wakeAddress, undefined);
  } finally { await artifact.close(); }
  const explicit = "script:owner's copy";
  const joined = run(['--owner', explicit, '--as', 'Script', 'join']);
  assert.equal(joined.status, 0, joined.stderr);
  assert.match(joined.stdout, /· perceive with wait to take in new activity/);
  const wrong = run(['--owner', explicit, '--as', 'me', 'express', 'keep this draft']);
  assert.equal(wrong.status, 2, wrong.stdout + wrong.stderr);
  assert.match(wrong.stderr, /@me is not held by this owner/);
  assert.match(wrong.stderr, /· join this square first\n$/);
  assert.equal(fs.readFileSync(wrong.stderr.match(/draft kept: (.+)/)[1], 'utf8'), 'keep this draft');
  const child = run(['--as', 'child', 'express', '-'], { CLAUDE_CODE_SESSION_ID: 'parent', CLAUDE_CODE_CHILD_SESSION: '1' }, 'piped child draft');
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /incomplete; provide an explicit owner/);
  assert.match(child.stderr, /· correct the problem above before retrying\n$/);
  const draft = child.stderr.match(/draft kept: (.+)/)?.[1];
  assert.ok(draft, child.stderr);
  assert.equal(fs.readFileSync(draft, 'utf8'), 'piped child draft');
  const help = run(['--owner', explicit, 'join', '--help']);
  assert.equal(help.status, 0, help.stderr);
});
