import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';

import { Square, harnessOwner, localUserOwner } from '../dist/api/square-api.js';
import { createArtifactPort } from '../dist/artifact/artifact.js';
import { commandIdentity } from '../dist/cli/context.js';
import { streamCommand } from '../dist/cli/observation-commands.js';
import { renderSubcommandHelp } from '../dist/cli/help.js';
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
  assert.match(blank.stderr, /markdown must not be blank/);
  assert.equal(fs.existsSync(file), false);

  const built = build(['--throttle', '7', '-'], 'CLI build context');
  assert.equal(built.status, 0, built.stderr);
  assert.match(built.stdout, /0 in the square[\s\S]*· throttle 7\/min/);
  const before = fs.readFileSync(file);
  const duplicate = build(['--force', '--throttle', 'bad', '--throttle-per-minute', '2', 'Replacement context']);
  assert.equal(duplicate.status, 2, duplicate.stderr);
  assert.match(duplicate.stderr, /build accepts one throttlePerMinute/);
  assert.deepEqual(fs.readFileSync(file), before);

  const blankReplacement = build(['--force', ' \n']);
  assert.equal(blankReplacement.status, 2, blankReplacement.stderr);
  assert.match(blankReplacement.stderr, /markdown must not be blank/);
  assert.deepEqual(fs.readFileSync(file), before);
  const refused = build([], 'Replacement context');
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /✕ this square already exists\n/);
  assert.equal(refused.stderr.split(file).length - 1, 1);
  assert.match(refused.stderr, /· use build with force to overwrite\n$/);
  const replaced = build(['-f', '--throttle-per-minute', '2', '--', '--force=literal Markdown']);
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.match(replaced.stdout, /· throttle 2\/min/);
  const joined = run(withPath(file, ['join', '--as', 'rei']));
  assert.equal(joined.status, 0, joined.stderr);
  assert.match(joined.stdout, /--force=literal Markdown/);
  assert.doesNotMatch(joined.stdout, /CLI build context/);
});

test('CLI build rejects invalid options without waiting for stdin', { timeout: 5000 }, async t => {
  const file = tempSquare();
  const child = spawn(process.execPath, [CLI, 'build', '--location', file, '--throttle', 'bad', '-'], {
    env: testEnv(), stdio: ['pipe', 'ignore', 'pipe'], signal: t.signal,
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [status] = await once(child, 'close');
  assert.equal(status, 2, stderr);
  assert.match(stderr, /throttlePerMinute/);
  assert.equal(fs.existsSync(file), false);
});

test('CLI build without context refuses immediately at a terminal', () => {
  const file = tempSquare();
  const tty = 'data:text/javascript,Object.defineProperty(process.stdin,"isTTY",{value:true})';
  const result = spawnSync(process.execPath, ['--import', tty, CLI, 'build', '--location', file], {
    env: testEnv(), encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 2);
  assert.equal(result.stderr, '✕ markdown is required\n');
  assert.equal(fs.existsSync(file), false);
});

test('CLI joins, refuses a foreign body, and takes over the same name', async (t) => {
  const file = tempSquare();
  const built = run(['--location', file, 'build'], { input: '## Topic\n\nOwnership\n' });
  assert.equal(built.status, 0, built.stderr);
  const square = await Square.at({ path: file });
  t.after(() => square.close());
  const status = await square.status();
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

test('CLI refuses attached option values everywhere outside literal arguments', () => {
  const file = tempSquare();
  for (const [flag, args] of [
    ['--location', [`--location=${file}`, 'build', 'Context']],
    ['--as', ['join', '--as=Alice']],
    ['--help', ['history', '--help=true']],
    ['--force', ['express', '--force=true', 'Context']],
    ['--search', ['history', '--search=pattern']],
    ['-C', ['history', '-C=1']],
  ]) {
    const refused = run([...args, '--location', file]);
    assert.equal(refused.status, 2, refused.stdout + refused.stderr);
    assert.ok(refused.stderr.includes(`attached option values are not accepted: ${flag}\n`), refused.stderr);
  }
  assert.equal(fs.existsSync(file), false);
});

test('flag-shaped search values are literal; dash-led Markdown is a positional body', async () => {
  let owner;
  const file = await persistSquare(async ({ square, body }) => {
    owner = body;
    const { participant } = await square.join('Alice', { owner });
    await square.join('Bob', { owner });
    await participant.express('unrelated activity');
    await participant.express('search terms: --location -C --help --location=elsewhere');
  });
  for (const term of ['--location', '-C', '--help', '--location=elsewhere', '--']) {
    const found = run(['history', '--search', term, '--location', file]);
    assert.equal(found.status, 0, found.stderr);
    assert.match(found.stdout, /search terms: --location -C --help/);
    assert.doesNotMatch(found.stdout, /unrelated activity/);
  }

  const express = (...args) => run(['express', '--location', file, '--as', '@Alice', '--owner', owner, ...args],
    { env: { CODEX_THREAD_ID: 'other-speaker' } });
  const markdown = '- item 1 = yes\n- item 2 @Bob';
  const sent = express('--mention', '', markdown);
  assert.equal(sent.status, 0, sent.stderr);
  const literal = express('--', '--as=Bob');
  assert.equal(literal.status, 0, literal.stderr);
  const square = await Square.at({ path: file });
  try {
    const last = (await square.history()).activities.slice(-2);
    assert.deepEqual(last.map(({ actor, body, mentions }) => ({ actor, body, mentions })), [
      { actor: 'Alice', body: markdown, mentions: [] },
      { actor: 'Alice', body: '--as=Bob', mentions: [] },
    ]);
  } finally { await square.close(); }
});

test('dash-led paths and participant names work as option values', () => {
  const cwd = path.dirname(tempSquare());
  const square = (...args) => {
    const result = run(['--location', '-studio.square', ...args], { cwd });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  square('build', 'A square for testing paths and names');
  square('--as', '-rei', 'join');
  square('join', '--as', '-C');
  square('join', '--as', '-h');
  square('--as', '-h', 'join');
  square('join', '--as', '-f');
  square('express', '--as', '-f', '--mention', '-rei', 'After the verb');
  square('--as', '-f', 'express', '--mention', '-rei', 'Before the verb');
  assert.match(square('perceive', '--as', '-rei'), /After the verb[\s\S]*Before the verb/);
});

test('history and perceive trim every ID and reject empty slots before consuming anything', async () => {
  let first, second;
  const file = await persistSquare(async ({ square, body: owner }) => {
    const { participant: alice } = await square.join('Alice', { owner });
    await square.join('Bob', { owner });
    first = (await alice.express('first words @Bob')).activity.id;
    await alice.express('unselected words @Bob');
    second = (await alice.express('last words @Bob')).activity.id;
  });
  for (const command of ['history', 'perceive']) {
    for (const ids of [` , ${first}`, `${first}, ,${second}`, `${first},`]) {
      const refused = run(withName(file, 'Bob', [command, '--ids', ids]));
      assert.equal(refused.status, 2, refused.stdout);
      assert.match(refused.stderr, /✕ --ids needs a value/);
    }
    const selected = run(withName(file, 'Bob', [command, '--ids', ` ${first} , ${second} `]));
    assert.equal(selected.status, 0, selected.stderr);
    assert.match(selected.stdout, /first words[\s\S]*last words/);
    assert.doesNotMatch(selected.stdout, /unselected words/);
  }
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
  const markdown = '---\ntopic: testing\n---\n\n## Warmup\nwarmup\n';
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
  assert.match(renderSubcommandHelp('perceive'), /--mention\s+Only what was addressed to you/);
  assert.match(renderSubcommandHelp('ls'), /Aliases: list/);
  for (const command of ['build', 'stream', 'doctor', 'migrate']) {
    assert.ok(renderSubcommandHelp(command).startsWith(`Usage: square --location <square> ${command}`));
  }
  for (const command of ['tui', 'harness']) assert.match(renderSubcommandHelp(command), /^Usage: square \[--location <square>\]/);
  assert.doesNotMatch(renderSubcommandHelp('done'), /<body/);
  assert.match(renderSubcommandHelp('express'), /<body \| ->\s+What you say or do/);
  assert.match(renderSubcommandHelp('join'), /^Usage: square --location <square> join --as <name>/);
  assert.match(renderSubcommandHelp('status'), /latest activity as this participant sees it.*sole held name/);
  const history = renderSubcommandHelp('history');
  assert.match(history, /--search <text>/);
  assert.match(history, /--ids .*like act\/12/);
  assert.match(history, /--after .*Exclusive lower bound: act\/N, ISO timestamp or lookback.*oldest matches first, even with before/);
  assert.match(history, /--before .*Exclusive upper bound: act\/N, ISO timestamp or lookback.*newest matching page/);
  assert.match(renderSubcommandHelp('build'), /--throttle\|--throttle-per-minute.*\[<markdown \| ->\]/);
  assert.match(renderSubcommandHelp('express'), /Pass -- before text starting with -/);
  assert.match(renderSubcommandHelp('stream'), /stream --ndjson.*\n\n.*tui --plain/);
  assert.match(renderSubcommandHelp('harness'), /delivery\s+Check host delivery ledger health/);
  assert.match(renderSubcommandHelp('mcp-server'), /claudecode\/toolUseId.*antigravity\.google\/conversation_id.*MCP roots/);
  assert.match(renderSubcommandHelp('install'), /Antigravity uses its own installer.*[\s\S]*--force Accepted for compatibility/);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'square-help-'));
  try {
    const missing = path.join(cwd, 'missing.square');
    const general = run(['--help'], { cwd });
    assert.equal(general.status, 0, general.stderr);
    assert.doesNotMatch(general.stdout, /--owner/);
    const scoped = run(['--as', 'invalid name', 'build', '-h', '--location', missing], { cwd });
    assert.equal(scoped.status, 0, scoped.stderr);
    assert.equal(scoped.stdout, renderSubcommandHelp('build'));
    assert.deepEqual(fs.readdirSync(cwd), []);
    const unknown = run(['help', 'missing-command'], { cwd });
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /^✕ unknown command: missing-command/);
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
  const missing = run(withPath(file, ['stream', '--ndjson']));
  assert.equal(missing.status, 2);
  assert.equal(missing.stderr, `✕ square not found: ${file}\n`);
  assert.equal(missing.stdout, '');
  for (const args of [
    ['inbox', '--for-owner'],
    ['inbox', '--for-owner', '--limit', '2'],
    ['inbox', '--for-owner', '--search'],
  ]) {
    const missingOwner = run(args);
    assert.equal(missingOwner.status, 2, args.join(' '));
    assert.match(missingOwner.stderr, /missing value for --for-owner/, args.join(' '));
  }
  for (const args of [
    ['inbox', '--for-owner', 'first', '--for-owner', 'second'],
    withPath(file, ['stream', '--ndjson', '--ndjson']),
    withPath(file, ['stream', '--ndjson', '--for', 'a', '--for', 'b']),
    withPath(file, ['stream', '--ndjson', '--last', '1', '--last', '2']),
    withPath(file, ['stream', '--ndjson', '--after', 'act/0', '--after', 'act/1']),
    ['tui', '--plain', '--plain'],
    ['tui', '--cwd', '.', '--cwd', '..'],
    ['tui', '--last', '1', '--last', '2'],
    ['install', '--all', '--all'],
    ['install', '-f', '--force', 'pi'],
  ]) {
    const dup = run(args);
    assert.equal(dup.status, 2, args.join(' '));
    assert.match(dup.stderr, /accepts one/, args.join(' '));
  }
});

test('a CLI reply omits the answered unread item and NDJSON streams the off-page author as a fact', { timeout: 5000 }, async t => {
  let reply;
  const file = await persistSquare(async ({ square, body }) => {
    await square.join('rei', { owner: body });
    const { participant: aoi } = await square.join('aoi', { owner: body });
    reply = (await aoi.express('question', { mentions: ['rei'] })).activity.id;
  });
  const sent = run(withName(file, 'rei', ['express', '--reply', reply, 'answer']), { env: { SQUARE_NOW_MS: '10000' } });
  assert.equal(sent.status, 0, sent.stdout + sent.stderr);
  assert.ok(sent.stdout.includes(`● @rei ↩ @aoi ${reply} ·`));
  assert.doesNotMatch(sent.stdout, /Unread context/);
  const square = await Square.at({ path: file });
  t.after(() => square.close());
  const expected = (await square.history({ limit: 1 })).activities[0];
  assert.equal(expected.replyTo, 'aoi');

  const child = spawn(process.execPath, [CLI, ...withPath(file, ['stream', '--ndjson', '--last', '1'])], { env: testEnv() });
  const closed = once(child, 'close');
  const stop = () => child.kill('SIGINT');
  t.signal.addEventListener('abort', stop, { once: true });
  try {
    const lines = createInterface({ input: child.stdout });
    const { value } = await lines[Symbol.asyncIterator]().next();
    assert.ok(value, 'stream closed without emitting the reply');
    assert.deepEqual(JSON.parse(value), expected);
  } finally { stop(); await closed; }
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
