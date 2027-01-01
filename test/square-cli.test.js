import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { Square, harnessOwner, localUserOwner } from '../dist/api/square-api.js';
import { createArtifactPort } from '../dist/artifact/artifact.js';
import { commandIdentity, isFlagShaped } from '../dist/cli/context.js';
import { streamCommand } from '../dist/cli/observation-commands.js';
import { helpRequest, renderSubcommandHelp } from '../dist/cli/help.js';
import { CLI, ROOT, persistSquare, run, tempSquare, testEnv, withName, withPath } from './square-cli-helpers.js';

test('CLI uses a harness identity only when the environment carries one', () => {
  assert.deepEqual(commandIdentity({ USER: 'terminal' }), { owner: localUserOwner('terminal') });
  assert.deepEqual(commandIdentity({ CODEX_THREAD_ID: ' body ' }).owner, harnessOwner({ channel: 'codex', session: 'body' }));
});

test('CLI build accepts stdin or inline Markdown and requires explicit force to replace', () => {
  const file = tempSquare();
  const build = (args, input) => run(['build', '--location', file, ...args], { input });
  const blank = build([], ' \n');
  assert.equal(blank.status, 2, blank.stderr);
  assert.match(blank.stderr, /Missing Markdown body snippet on stdin/);
  assert.equal(fs.existsSync(file), false);

  const invalid = build(['--cap', '0'], 'CLI build context');
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stderr, '✕ invalid build option: --cap must be a positive integer or unlimited\n');

  const built = build(['--cap', '5', '--throttle', '7', '--template', 'brainstorm', '-'], 'CLI build context');
  assert.equal(built.status, 0, built.stderr);
  assert.match(built.stdout, /cap 5\s+· throttle 7\/min/);
  const refused = build([], 'Replacement context');
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /Refusing to overwrite existing square/);
  assert.match(refused.stderr, /· use build with force to overwrite\n$/);
  const replaced = build(['--force', '--hard-cap', '8', '--throttle-per-minute', '2', '- Replacement context']);
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.match(replaced.stdout, /cap 8\s+· throttle 2\/min/);
  const joined = run(withName(file, 'rei', ['join']));
  assert.equal(joined.status, 0, joined.stderr);
  assert.match(joined.stdout, /Replacement context/);
  assert.doesNotMatch(joined.stdout, /CLI build context/);
});

test('CLI build without context refuses immediately at a terminal', () => {
  const file = tempSquare();
  const tty = 'data:text/javascript,Object.defineProperty(process.stdin,"isTTY",{value:true})';
  const result = spawnSync(process.execPath, ['--import', tty, CLI, 'build', '--location', file], {
    env: testEnv(), encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 2);
  assert.equal(result.stderr, '✕ Missing Markdown context — pass text as an argument or pipe stdin\n');
  assert.equal(fs.existsSync(file), false);
});

test('CLI joins, refuses a foreign body, and takes over the same name', async (t) => {
  const file = tempSquare();
  const built = run(['--location', file, 'build'], { input: '## Topic\n\nOwnership\n' });
  assert.equal(built.status, 0, built.stderr);
  const square = await Square.at({ path: file });
  t.after(() => square.close());
  const status = await square.status();
  assert.equal(status.hardCap, null, 'build defaults to unlimited');
  assert.deepEqual(status.context, ['## Topic', '', 'Ownership']);

  const owner = harnessOwner({ channel: 'codex', session: 'alice-body' });
  const joined = run(withName(file, 'Alice', ['join']), { env: { CODEX_THREAD_ID: 'alice-body' } });
  assert.equal(joined.status, 0, joined.stderr);
  assert.match(joined.stdout, /● you stepped into the square/);
  assert.match(joined.stdout, /automatic notifications may arrive.*Use perceive/);
  assert.doesNotMatch(joined.stdout, /\bwait\b/);
  const alice = await square.participant('Alice', { owner });
  const before = (await square.history()).activities;

  const foreign = run(withName(file, 'Alice', ['perceive']), { env: { CODEX_THREAD_ID: 'worker-body' } });
  assert.equal(foreign.status, 2, foreign.stdout);
  assert.match(foreign.stderr, /is not held by this owner/);
  assert.match(foreign.stderr, /· join this square first\n$/);
  assert.deepEqual((await square.history()).activities, before);
  assert.equal((await square.participant('Alice', { owner })).name, 'Alice');

  const takeover = run(withName(file, 'Alice', ['join', '--takeover']), { env: { CODEX_THREAD_ID: 'worker-body' } });
  assert.equal(takeover.status, 0, takeover.stderr);
  assert.match(takeover.stdout, /you banished the original @Alice/);
  await assert.rejects(alice.express('stale seat', { force: true }), { code: 'already_joined' });
  const lifecycle = (await square.history({ limit: 100 })).activities
    .filter((activity) => activity.actor === 'Alice' && (activity.kind === 'join' || activity.kind === 'done'))
    .map((activity) => activity.kind);
  assert.deepEqual(lifecycle, ['join', 'done', 'join']);
});

test('status suggests a history limit only when the clipped body exceeds the history default', async () => {
  await persistSquare(async ({ square, body, file }) => {
    const alice = (await square.join('Alice', { owner: body })).participant;
    const status = () => {
      const result = run(withName(file, 'Alice', ['status']), { env: { SQUARE_NOW_MS: '10000' } });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    await alice.express('the phrase more chars fits without clipping', { force: true });
    const literal = status();
    assert.match(literal, /more chars fits without clipping/);
    assert.doesNotMatch(literal, /use history/);

    const fits = await alice.express('🟦'.repeat(8192), { force: true });
    assert.ok(status().includes(`· use history for ${fits.activity.id} to read the full body`));
    const longer = await alice.express('🟦'.repeat(8193), { force: true });
    assert.ok(status().includes(`· use history for ${longer.activity.id} with maxChars 8193 to read the full body`));
  });
});

test('missing locations stay quiet and point at discovery', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'square-no-location-'));
  try {
    const missing = run(['express', 'hello'], { cwd });
    assert.equal(missing.status, 2);
    assert.equal(missing.stderr, '✕ express needs a square location\n· use list to find available squares\n');
    const stream = run(['stream', '--ndjson'], { cwd });
    assert.equal(stream.status, 2);
    assert.equal(stream.stderr, '✕ stream needs a square location\n· use list to find available squares\n');
    const listed = run(['ls'], { cwd });
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /no squares found/);
    assert.equal(fs.existsSync(path.join(cwd, '.square')), false);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('bare list tolerates incomplete CLI identity but membership filters do not', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'square-list-identity-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const options = { cwd, env: { CLAUDE_CODE_CHILD_SESSION: '1' } };
  const bare = run(['list'], options);
  assert.equal(bare.status, 0, bare.stderr);
  for (const flag of ['--joined', '--unread']) {
    const filtered = run(['list', flag], options);
    assert.notEqual(filtered.status, 0, filtered.stdout);
    assert.match(filtered.stderr, /Harness identity is incomplete/);
  }
});

test('directory locations explain what to pass to both readers and builders', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'square-directory-location-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, '.square'));
  for (const args of [['history'], ['build'], ['build', '--force']]) {
    const result = run(withPath('.square', args), { cwd, input: 'Context' });
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /Expected a \.square file, not a directory: .*\.square/);
  }
});

test('flag shape checks the name, not whitespace in the value', () => {
  for (const word of ['- item 1\n- item 2', '---', '-foo bar']) assert.equal(isFlagShaped(word), false, word);
  for (const word of ['--location=/tmp/a b.square', '--wat', '-x']) assert.equal(isFlagShaped(word), true, word);
});

test('flag-shaped search values are literal; dash-led Markdown is a positional body', async () => {
  let owner;
  const file = await persistSquare(async ({ square, body }) => {
    owner = body;
    const { participant } = await square.join('Alice', { owner });
    await participant.express('unrelated activity');
    await participant.express('search terms: --location -C --help');
  }, { hardCap: null });
  for (const term of ['--location', '-C', '--help']) {
    const found = run(['history', '--search', term, '--location', file]);
    assert.equal(found.status, 0, found.stderr);
    assert.match(found.stdout, /search terms: --location -C --help/);
    assert.doesNotMatch(found.stdout, /unrelated activity/);
  }

  const express = (...args) => run(['express', '--location', file, '--as', '@Alice', '--owner', owner, ...args]);
  const markdown = '- item 1\n- item 2';
  const sent = express(markdown);
  assert.equal(sent.status, 0, sent.stderr);
  const literal = express('--', '--help');
  assert.equal(literal.status, 0, literal.stderr);
  for (const option of ['--location=/tmp/another square.square', '--as=value', '--owner=value']) {
    const refused = express(option);
    assert.equal(refused.status, 2, refused.stdout);
    assert.ok(refused.stderr.includes(`✕ express does not know ${option}\n`));
    assert.match(refused.stderr, /· pass -- before text starting with -/);
  }
  const square = await Square.at({ path: file });
  try { assert.deepEqual((await square.history()).activities.slice(-2).map(activity => activity.body), [markdown, '--help']); }
  finally { await square.close(); }
});

test('an unknown history option points at its help', async () => {
  const file = await persistSquare(async () => {});
  const unknown = run(withPath(file, ['history', '--wat']));
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /✕ history does not know --wat/);
  assert.match(unknown.stderr, /· check help for history\n$/);
});

test('doctor refuses Markdown bytes without changing them', () => {
  const file = tempSquare();
  const markdown = '---\nhard_cap: 3\n---\n\n## Warmup\nwarmup\n';
  fs.writeFileSync(file, markdown);
  const result = run(withPath(file, ['doctor']));
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /unreadable artifact/);
  assert.match(result.stdout, /Invalid square artifact/);
  assert.deepEqual(fs.readFileSync(file), Buffer.from(markdown));
});

test('delivery doctor needs no square', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'square-doctor-ledger-'));
  try {
    const result = run(['harness', 'doctor', 'delivery'], {
      env: { HOME: home, SQUARE_DELIVERY: path.join(home, 'delivery.sqlite') },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /delivery health.*0 unknown attempts/);
    assert.deepEqual(fs.readdirSync(home), ['delivery.sqlite']);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('scoped help resolves aliases and refuses unknown commands', () => {
  assert.deepEqual(helpRequest(['perceive', '--help']), { command: 'perceive' });
  assert.match(renderSubcommandHelp('perceive'), /--mention\s+Only what was addressed to you/);
  assert.match(renderSubcommandHelp('ls'), /Aliases: list/);
  for (const command of ['build', 'stream', 'doctor', 'migrate']) {
    assert.ok(renderSubcommandHelp(command).startsWith(`Usage: square --location <square> ${command}`));
  }
  for (const command of ['tui', 'harness']) assert.match(renderSubcommandHelp(command), /^Usage: square \[--location <square>\]/);
  assert.doesNotMatch(renderSubcommandHelp('done'), /<body/);
  assert.match(renderSubcommandHelp('express'), /<body \| ->\s+What you say or do/);
  assert.match(renderSubcommandHelp('history'), /--ids .*like act\/12/);
  assert.match(renderSubcommandHelp('build'), /--hard-cap.*\[<markdown \| ->\]/);
  assert.match(renderSubcommandHelp('express'), /Pass -- before text starting with -/);
  assert.match(renderSubcommandHelp('stream'), /stream --ndjson.*\n\n.*tui --plain/);
  assert.match(renderSubcommandHelp('harness'), /delivery\s+Check host delivery ledger health/);
  assert.match(renderSubcommandHelp('mcp-server'), /claudecode\/toolUseId.*antigravity\.google\/conversation_id.*MCP roots/);
  assert.match(renderSubcommandHelp('install'), /Antigravity uses its own installer.*[\s\S]*--force Accepted for compatibility/);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'square-help-'));
  try {
    const missing = path.join(cwd, 'missing.square');
    const scoped = run(['--as', 'Alice', '--location', missing, 'perceive', '-h'], { cwd });
    assert.equal(scoped.status, 0, scoped.stderr);
    assert.match(scoped.stdout, /Usage: square --location <square> \[--as <name>\] perceive/);
    const unknown = run(['help', 'missing-command'], { cwd });
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /unknown command: missing-command/);
    assert.match(unknown.stderr, /· use help to list available commands\n$/);
    assert.equal(run(['missing-command'], { cwd }).stderr, unknown.stderr);
    const version = run(['version', 'extra'], { cwd });
    assert.equal(version.status, 2);
    assert.match(version.stderr, /· check help for version\n$/);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('stream normalizes recipient names, checks the cursor, and requires ndjson', () => {
  const file = tempSquare();
  const context = { command: 'stream', squarePath: file, cwd: ROOT, homeDir: os.homedir(), env: testEnv() };
  assert.deepEqual(streamCommand.parse(['--ndjson', '--for', '@alice', '--after', 'act/12'], context), {
    ndjson: true, forName: 'alice', start: { kind: 'after', after: 'act/12' },
  });
  assert.throws(() => streamCommand.parse(['--ndjson', '--for', '@bad/name/'], context), { code: 'invalid_name' });
  for (const args of [['stream'], withPath(file, ['stream'])]) {
    const refused = run(args);
    assert.equal(refused.status, 2);
    assert.equal(refused.stderr, '✕ interactive stream was removed\n· use tui --plain for live readable output, or stream with --ndjson for structured output\n');
  }
});

test('human is reserved on CLI join/writes and non-local-user SDK handles while local SDK and read queries work', async (t) => {
  const file = await persistSquare(async () => {});
  const plainShell = { env: { CODEX_THREAD_ID: '', USER: 'terminal', LOGNAME: 'terminal' } };
  for (const name of ['human', 'Human', 'HUMAN']) {
    const cli = run(withName(file, name, ['join']), plainShell);
    assert.equal(cli.status, 2);
    assert.match(cli.stderr, /@human is reserved/i);
  }
  const square = await Square.at({ path: file });
  t.after(() => square.close());
  const codexOwner = harnessOwner({ channel: 'codex', session: 'agent-1' });
  await assert.rejects(square.join('Human', { owner: codexOwner }), { code: 'invalid_name' });
  await assert.rejects(square.participant('Human', { owner: codexOwner }), { code: 'invalid_name' });

  const { participant: human } = await square.join('human', { owner: localUserOwner('terminal') });
  await human.express('from paseo', { force: true });

  // Plain-shell CLI falls back to the same user: owner as Paseo; both explicit and implicit writes must still be refused.
  for (const argv of [
    withName(file, 'human', ['express', '--force', 'spoofed']),
    withPath(file, ['express', '--force', 'implicit spoof']),
    withName(file, 'Human', ['perceive']),
    withPath(file, ['perceive']),
    withName(file, 'human', ['done']),
    withPath(file, ['done']),
  ]) {
    const refused = run(argv, plainShell);
    assert.equal(refused.status, 2, `${argv.join(' ')}: ${refused.stdout}${refused.stderr}`);
    assert.match(refused.stderr, /@human is reserved/i);
  }
  const says = (await square.history()).activities.filter((activity) => activity.kind === 'say');
  assert.deepEqual(says.map((activity) => [activity.actor, activity.body]), [['human', 'from paseo']]);

  // If the same user owner also holds a non-human CLI seat, implicit selection picks that seat instead of @human.
  const joinedBuilder = run(withName(file, 'builder', ['join']), plainShell);
  assert.equal(joinedBuilder.status, 0, joinedBuilder.stderr);
  const builderSays = run(withPath(file, ['express', '--force', 'from builder']), plainShell);
  assert.equal(builderSays.status, 0, builderSays.stderr);
  assert.equal((await square.history()).activities.at(-1)?.actor, 'builder');

  // Read queries stay allowed for @human.
  const hist = run(withPath(file, ['history', '--from', 'human']), plainShell);
  assert.equal(hist.status, 0, hist.stderr);
  assert.match(hist.stdout, /from paseo/);
  const humanStatus = run(withName(file, 'human', ['status']), plainShell);
  assert.equal(humanStatus.status, 0, humanStatus.stderr);
  assert.match(humanStatus.stdout, /@human/);
});

test('read-only status stays working on pre-existing squares with a non-user Human seat', async (t) => {
  const file = await persistSquare(async () => {});
  const legacyOwner = harnessOwner({ channel: 'codex', session: 'legacy-human' });
  const port = createArtifactPort(file);
  t.after(() => port.close());
  await port.transactAs({ kind: 'join', participant: 'Human', owner: legacyOwner }, (facts) => {
    facts.land({ kind: 'join', actor: 'Human', at: 1 });
  });
  const legacyEnv = { env: { CODEX_THREAD_ID: 'legacy-human' } };
  const explicitStatus = run(withName(file, 'Human', ['status']), legacyEnv);
  assert.equal(explicitStatus.status, 0, explicitStatus.stderr);
  assert.match(explicitStatus.stdout, /@Human/);
  const implicitStatus = run(withPath(file, ['status']), legacyEnv);
  assert.equal(implicitStatus.status, 0, implicitStatus.stderr);
  assert.match(implicitStatus.stdout, /@Human/);
  const writeAttempt = run(withPath(file, ['express', '--force', 'blocked']), legacyEnv);
  assert.equal(writeAttempt.status, 2);
  assert.match(writeAttempt.stderr, /@human is reserved/i);
});
