import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { executeExpression, renderActivityUncertain, renderExpressWaiting } from '../dist/cli/express-presentation.js';
import { SquareError } from '../dist/core/model.js';
import { createArtifactPort } from '../dist/artifact/artifact.js';
import { resourceWithArtifact } from './fixtures/resource-with-artifact.js';
import { Square } from '../dist/api/square-api.js';
import { CLI, ROOT, run, withName, persistSquare, draftPathFrom, tempSquare, testEnv } from './square-cli-helpers.js';

function recovery(result, body) {
  assert.notEqual(result.status, 0);
  const output = result.stdout + result.stderr;
  assert.equal(fs.readFileSync(draftPathFrom(output), 'utf8'), body);
  return output;
}

async function says(file) {
  const square = await Square.at({ path: file });
  try { return ((await square.history({ limit: 100 })).activities).filter((activity) => activity.kind === 'say'); }
  finally { await square.close(); }
}

test('absent explicit recipients land once without a draft or retry', async () => {
  const file = await persistSquare(async ({ square, body, wakeAddress }) => {
    await square.join('Alice', { owner: body, wakeAddress });
    await square.join('Bob', { owner: body, wakeAddress });
  });
  // Both are valid names that simply stand nowhere; an invalid name is a different refusal.
  for (const target of ['Bobb', 'Ghost']) {
    const body = `first line for ${target}\r\nsecond line with 'quotes'\r\n`;
    const result = run(withName(file, 'Alice', ['express', '--no-wait', '--mention', target, '--reply', 'act/0', '-']), { input: body });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`⚠ @${target} is not in this square\\.`));
    assert.doesNotMatch(result.stdout + result.stderr, /draft kept|retry/);
    const landed = await says(file);
    assert.equal(landed.length, target === 'Bobb' ? 1 : 2);
    assert.equal(landed.at(-1).body, body.replace(/\r\n/g, '\n').trim());
    assert.deepEqual(landed.at(-1).mentions, []);
    assert.equal(landed.at(-1).reply, 'act/0');
  }
});

test('missing and malformed replies keep the raw draft and explain the choice without sending', async () => {
  const file = await persistSquare(async ({ square, body }) => {
    await square.join('Alice', { owner: body });
    await square.join('Bob', { owner: body });
  });
  for (const [reply, reason] of [
    ['act/999', "act/999 is not in this square's history"],
    ['not-an-id', 'must be an activity id like act/12'],
  ]) {
    const body = `reply body for ${reply}\r\nwith 'quotes' and @Bob\r\n`;
    const result = run(withName(file, 'Alice', ['express', '--mention', 'Bob', '--reply', reply, '-']), { input: body });
    assert.equal(result.status, 2, result.stderr);
    const output = recovery(result, body);
    assert.ok(output.includes(`Invalid reply: ${reason}\n· draft kept: `), output);
    assert.match(output, /· check history to find a valid activity ID, or resend without a reply\n$/);
    assert.deepEqual(await says(file), []);
  }
});

test('express leaves no drafts for missing or directory targets, or blank stdin', async () => {
  const file = await persistSquare(async ({ square, body }) => { await square.join('Alice', { owner: body }); });
  const root = path.dirname(file);
  const directory = path.join(root, 'directory.square');
  const missing = path.join(root, 'missing.square');
  const missingParent = path.join(root, 'absent');
  fs.mkdirSync(directory);
  for (const [target, input, args, reason] of [
    [missing, 'message', [], /Square is unavailable/],
    [missing, 'message', ['--reply', 'bad-id'], /Invalid reply/],
    [path.join(missingParent, 'nested.square'), 'message', [], /Square is unavailable/],
    [directory, 'message', [], /not a directory/],
    [file, ' \n', [], /body|empty/i],
  ]) {
    const result = run(withName(target, 'Alice', ['express', ...args, '-']), { input });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, reason);
    assert.equal(fs.existsSync(path.join(root, 'drafts')), false);
  }
  assert.equal(fs.existsSync(missingParent), false);
});

test('a pre-open URI refusal keeps the raw draft in the working directory', () => {
  const cwd = path.dirname(tempSquare());
  const body = '  raw URI draft\r\n';
  const result = run(withName('memory://draft-test', 'Alice', ['express', '--reply', 'bad-id', '-']), { cwd, input: body });
  assert.equal(result.status, 2, result.stderr);
  const output = recovery(result, body);
  assert.match(output, /Invalid reply/);
  assert.equal(fs.realpathSync(path.dirname(draftPathFrom(output))), fs.realpathSync(path.join(cwd, 'drafts')));
});

test('a read-only draft directory does not replace the Square refusal', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const file = await persistSquare(async ({ square, body }) => { await square.join('Alice', { owner: body }); });
  const drafts = path.join(path.dirname(file), 'drafts');
  fs.mkdirSync(drafts, { mode: 0o555 });
  t.after(() => fs.chmodSync(drafts, 0o755));
  const result = run(withName(file, 'Alice', ['express', '--reply', 'act/999', 'keep these words']));
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /Invalid reply: act\/999 is not in this square's history/);
  assert.doesNotMatch(result.stderr, /draft kept/);
  assert.deepEqual(fs.readdirSync(drafts), []);
});

test('a throttle names the wait and keeps the unsent draft when --no-wait is set', async () => {
  const file = await persistSquare(async ({ square, body }) => {
    const alice = (await square.join('Alice', { owner: body })).participant;
    await alice.express('first');
  }, { throttlePerMinute: 1 });
  const body = 'waiting for a lull\n';
  const result = run(withName(file, 'Alice', ['express', '--no-wait', '-']), { input: body, env: { SQUARE_NOW_MS: '3000' } });
  assert.equal(result.status, 1, result.stderr);
  assert.match(recovery(result, body), /· a lull opens in .+\n· draft kept: .+\n$/);
  assert.match(renderExpressWaiting({ reason: 'throttled', delayMs: 1000 }), /pass --no-wait to save a draft and return immediately$/);
  assert.deepEqual((await says(file)).map(activity => activity.body), ['first']);
});

test('behind keeps the draft and offers perceive before a deliberate force', async () => {
  const file = await persistSquare(async ({ square, body }) => {
    await square.join('Alice', { owner: body });
    const bob = (await square.join('Bob', { owner: body })).participant;
    await bob.express('question', { mentions: ['Alice'] });
  });
  const body = 'answer\n';
  const result = run(withName(file, 'Alice', ['express', '--reply', 'act/2', '-']), { input: body });
  assert.equal(result.status, 1, result.stderr);
  const output = recovery(result, body);
  assert.match(output, /@Bob spoke .*"question"/);
  assert.match(output, /· perceive to take it in, then express again \(or express with force to send now\)\n$/);
  assert.equal(run(withName(file, 'Alice', ['perceive'])).status, 0);
  const sent = run(withName(file, 'Alice', ['express', '--reply', 'act/2', '-']), { input: fs.readFileSync(draftPathFrom(output)) });
  assert.equal(sent.status, 0, sent.stderr);
  assert.equal((await says(file)).at(-1).reply, 'act/2');
});

test('only admission rejection proves a failed express unsent; post-commit failure never suggests sending again', async t => {
  const artifact = createArtifactPort(':memory:', { hardCap: null, preamble: [], warmup: [], acts: [], runtime: { nextActIndex: 0, observations: {}, leases: {} } });
  t.after(() => artifact.close());
  const square = await resourceWithArtifact(t, artifact);
  const alice = (await square.join('Alice', { owner: ':' })).participant;
  await assert.rejects(alice.express('bad target', { mentions: ['not a name'] }), error => error.facts?.activityUnsent === true && error.operation.expressEffect === 'unsent');
  const transactAs = artifact.transactAs.bind(artifact);
  artifact.transactAs = async (authority, fn, signal) => {
    let landed = false;
    const result = await transactAs(authority, facts => fn({ ...facts, land(draft) { landed = true; return facts.land(draft); } }), signal);
    if (authority.kind === 'participant' && landed) throw new SquareError('invalid_args', 'injected failure after the commit');
    return result;
  };
  await assert.rejects(alice.express('actually committed'), error => error.code === 'invalid_args' && error.facts?.activityUnsent !== true && error.operation.expressEffect === 'unknown');
  assert.equal((await square.history()).activities.at(-1).body, 'actually committed');
  for (const landedId of [undefined, 'act/1']) {
    const rendered = renderActivityUncertain({ squarePath: '/tmp/test.square', draftPath: '/tmp/draft.md', landedId });
    assert.match(rendered, /sending it again could repeat your activity/);
    assert.match(rendered, landedId === undefined ? /check recent history before sending again/ : /check history for act\/1/);
    assert.doesNotMatch(rendered, /retry|resend|express again/);
  }
  await square.close();
});

test('a failed observation clock cannot prevent raw draft saving or landed reconciliation', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'square-draft-clock-'));
  const file = path.join(root, 'SQUARE.square');
  const raw = "  exact raw body\r\nwith 'quotes'\r\n";
  const clockFailure = new Error('projection clock unavailable');
  const error = Object.assign(new Error(clockFailure.message), {
    operation: { operation: 'express', participant: 'Alice', expressEffect: 'landed', landedId: 'act/2' },
  });
  let output = '';
  const stderr = t.mock.method(process.stderr, 'write', (text) => { output += text; return true; });
  const previousExit = process.exitCode;
  let draftAtRecovery;
  try {
    await executeExpression(async () => ({
      async participant() { return { name: 'Alice', async express() { throw error; } }; },
      async close() {},
      async recovery() {
        const drafts = fs.readdirSync(path.join(root, 'drafts'));
        draftAtRecovery = fs.readFileSync(path.join(root, 'drafts', drafts[0]), 'utf8');
        throw clockFailure;
      },
    }), file, 'Alice', raw, {}, () => 'test:draft-clock');
    assert.equal(process.exitCode, 1);
    assert.equal(draftAtRecovery, raw);
    assert.equal(fs.readFileSync(draftPathFrom(output), 'utf8'), raw);
    assert.match(output, /your activity landed · act\/2/);
    assert.match(output, /check history for act\/2\n$/);
  } finally {
    stderr.mock.restore();
    process.exitCode = previousExit;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Ctrl-C cancels the initial express open while SQLite is locked and keeps the raw draft', { skip: process.platform === 'win32' && 'Requires POSIX SIGINT' }, async () => {
  const file = await persistSquare(async ({ square, body, wakeAddress }) => { await square.join('Alice', { owner: body, wakeAddress }); });
  const database = new DatabaseSync(file);
  database.exec('BEGIN EXCLUSIVE');
  const body = 'raw locked body\r\n';
  const readyModule = path.join(path.dirname(file), 'open-ready.mjs');
  fs.writeFileSync(readyModule, `import { DatabaseSync } from 'node:sqlite';
const prepare = DatabaseSync.prototype.prepare;
let announced = false;
DatabaseSync.prototype.prepare = function(sql, ...args) {
  if (!announced && sql.includes('application_id')) { announced = true; process.send('opening'); }
  return prepare.call(this, sql, ...args);
};`);
  const child = spawn(process.execPath, ['--import', readyModule, CLI, ...withName(file, 'Alice', ['express', '-'])], {
    cwd: ROOT, env: testEnv(), stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  const opening = once(child, 'message'), exited = once(child, 'exit');
  let stdout = '', stderr = '', timeout, locked = true;
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.end(body);
  try {
    // Rendezvous at the actual locked open, not a guess about module startup speed.
    const [message] = await Promise.race([opening, exited.then(() => { throw new Error(stdout + stderr); }), new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('express never started opening the artifact')), 5000);
    })]);
    clearTimeout(timeout);
    assert.equal(message, 'opening');
    child.kill('SIGINT');
    // Recovery is deliberately uncancelled: it may reopen only after the lock releases.
    const draftDirectory = path.join(path.dirname(file), 'drafts');
    const deadline = Date.now() + 1500;
    while (!fs.existsSync(draftDirectory) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    const savedWhileLocked = fs.existsSync(draftDirectory);
    database.exec('ROLLBACK');
    locked = false;
    const [code] = await Promise.race([exited, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('express open ignored Ctrl-C')), 3000);
    })]);
    assert.equal(savedWhileLocked, true, 'cancelling the initial open must save the draft before recovery can acquire the lock');
    assert.equal(code, 130, stdout + stderr);
    assert.equal(fs.readFileSync(draftPathFrom(stdout + stderr), 'utf8'), body);
    assert.equal((await says(file)).length, 0);
  } finally {
    clearTimeout(timeout);
    if (locked) database.exec('ROLLBACK');
    database.close();
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});

test('selected artifact corruption never advertises a safely unsent activity', async () => {
  let owner;
  const file = await persistSquare(async ({ square, body, wakeAddress }) => {
    owner = body;
    const writer = (await square.join('Writer', { owner: body, wakeAddress })).participant;
    await writer.express('original', { force: true });
  });
  const database = new DatabaseSync(file);
  const before = database.prepare('SELECT revision, next_act_index FROM storage_meta, square_meta').get();
  database.prepare('UPDATE activities SET payload_json=? WHERE act_index=1').run('{"body":42}');
  database.close();
  const square = await Square.at({ path: file });
  try {
    const writer = await square.participant('Writer', { owner });
    await assert.rejects(writer.express('reply', { force: true, reply: 'act/1' }),
      (error) => error.code === 'invalid_args' && error.facts?.activityUnsent !== true);
  } finally { await square.close(); }
  const after = new DatabaseSync(file);
  try { assert.deepEqual(after.prepare('SELECT revision, next_act_index FROM storage_meta, square_meta').get(), before); }
  finally { after.close(); }
});
