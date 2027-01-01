import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import * as api from '../dist/api/square-api.js';
import { Square, discover } from '../dist/index.js';
import { buildSquare } from '../dist/surfaces/operations.js';
import { createSquareMcpServer } from '../dist/surfaces/mcp.js';
import squarePiExtension from '../plugins/pi/square-pi.js';
import { run } from './square-cli-helpers.js';
import { seedFormat12 } from './fixtures/format12.js';

function tempRoot(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'square-dotdir-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function createAt(file, markdown = `Context for ${path.basename(file)}`, mtimeSec) {
  const square = await Square.build({ path: file, markdown });
  await square.close();
  if (mtimeSec !== undefined) fs.utimesSync(file, mtimeSec, mtimeSec);
}

test('list scans recursively inside .square/ and ignores bare cwd/*.square and .keiyaku/*.square while explicit location still works', async (t) => {
  const root = tempRoot(t);
  await createAt(path.join(root, '.square', 'studio.square'), undefined, 1_700_000_010);
  await createAt(path.join(root, '.square', 'team', 'deep', 'nested.square'), undefined, 1_700_000_020);
  const bare = path.join(root, 'bare.square');
  const keiyaku = path.join(root, '.keiyaku', 'worker.square');
  const elsewhere = path.join(root, 'notes', 'room.square');
  await createAt(bare);
  await createAt(keiyaku);
  await createAt(elsewhere);

  // depth 0 finds direct children of .square/ only.
  const shallow = await discover({ cwd: root }, { depth: 0 });
  assert.deepEqual(shallow.items.map((item) => item.path), [path.join('.square', 'studio.square')]);

  // default depth finds nested .square/ squares newest-first, never bare cwd/*.square, subdir/*.square, or .keiyaku/*.square.
  const listed = await discover({ cwd: root });
  assert.deepEqual(listed.items.map((item) => item.path), [
    path.join('.square', 'team', 'deep', 'nested.square'),
    path.join('.square', 'studio.square'),
  ]);

  // Explicit locations outside .square/ still work for join, express, and history.
  for (const explicit of [bare, keiyaku]) {
    const square = await Square.at({ path: explicit });
    try {
      const { participant } = await square.join('Alice', { owner: 'test:explicit' });
      await participant.express('explicit path works');
      const history = await square.history();
      assert.ok(history.activities.some((a) => a.kind === 'say' && a.body === 'explicit path works'));
    } finally {
      await square.close();
    }
  }
});

test('discovery counts each unreadable artifact once, not links or other files', async (t) => {
  const cwd = tempRoot(t);
  const dir = path.join(cwd, '.square');
  await createAt(path.join(dir, 'valid.square'));
  const broken = path.join(dir, 'broken.square');
  fs.writeFileSync(broken, 'not a square');
  seedFormat12(path.join(dir, 'legacy.square'));
  fs.linkSync(broken, path.join(dir, 'duplicate.square'));
  fs.symlinkSync(broken, path.join(dir, 'symlink.square'));
  fs.writeFileSync(path.join(dir, 'ignored.txt'), 'not a square');
  fs.writeFileSync(path.join(cwd, 'outside.square'), 'not a square');

  const { items, unreadableCount } = await discover({ cwd });
  assert.deepEqual(items.map(item => item.path), [path.join('.square', 'valid.square')]);
  assert.equal(unreadableCount, 2);
});

for (const change of ['vanished', 'replaced']) {
  test(`a ${change} hardlink does not hide the surviving square`, async (t) => {
    const cwd = tempRoot(t);
    const first = path.join(cwd, '.square', 'a.square');
    const survivor = path.join('.square', 'b.square');
    const replacement = path.join(cwd, 'replacement.square');
    await createAt(first);
    fs.linkSync(first, path.join(cwd, survivor));
    if (change === 'replaced') await createAt(replacement);

    const realpath = fs.promises.realpath;
    let changed = false;
    t.mock.method(fs.promises, 'realpath', async (file, ...args) => {
      const resolved = await realpath(file, ...args);
      // Change the entry after discovery validates its path, before the artifact opens.
      if (file === first && !changed) {
        changed = true;
        if (change === 'replaced') await fs.promises.rename(replacement, first);
        else await fs.promises.unlink(first);
      }
      return resolved;
    });

    const { items, unreadableCount } = await discover({ cwd });
    assert.deepEqual(items.map(item => item.path), [survivor]);
    assert.equal(unreadableCount, undefined);
  });
}

test('list filters membership and unread activity before paging and preserves both in the next hint', async (t) => {
  const cwd = tempRoot(t);
  const owner = 'test:list-filters';
  for (const [index, kind] of ['older', 'newer', 'quiet', 'unjoined'].entries()) {
    const file = path.join(cwd, '.square', `${kind}.square`);
    const square = await Square.build({ path: file, markdown: '' });
    try {
      if (kind !== 'unjoined') await square.join('reader', { owner });
      if (kind === 'older' || kind === 'newer') {
        const { participant } = await square.join('speaker', { owner: 'test:speaker' });
        await participant.express('waiting for reader', { mentions: ['reader'] });
      }
    } finally { await square.close(); }
    fs.utimesSync(file, 1_700_000_000 + index, 1_700_000_000 + index);
  }
  const joined = await discover({ cwd }, { owner, joined: true });
  assert.deepEqual(joined.items.map(item => item.path), ['.square/quiet.square', '.square/newer.square', '.square/older.square']);
  const unread = { owner, unread: true, limit: 1 };
  const first = await discover({ cwd }, unread);
  assert.equal(first.total, 2);
  assert.equal(first.remaining, 1);
  assert.equal(first.next, '.square/newer.square');
  const cli = run(['--owner', owner, 'list', '--cwd', cwd, '--joined', '--unread', '--limit', '1']);
  assert.equal(cli.status, 0, cli.stderr);
  assert.ok(cli.stdout.endsWith(`use list with cwd ${cwd} and joined and unread and after ${first.next}\n`), cli.stdout);

  const anchor = await Square.at({ path: path.join(cwd, first.next) });
  try {
    const reader = await anchor.participant('reader', { owner });
    assert.equal((await reader.perceive()).activities.length, 1);
  } finally { await anchor.close(); }
  const second = await discover({ cwd }, { ...unread, after: first.next });
  assert.equal(second.total, 1);
  assert.deepEqual(second.items.map(item => item.path), ['.square/older.square']);
});

test('list eligibility filters require an owner in the SDK', async (t) => {
  const cwd = tempRoot(t);
  for (const filter of [{ joined: true }, { unread: true }]) {
    await assert.rejects(discover({ cwd }, filter), {
      code: 'invalid_args', message: 'list with joined or unread requires an owner identity',
    });
  }
});

test('pure-fs git repo and worktree discovery finds main repo .square/ without child processes, and non-git dirs never climb up', async (t) => {
  const root = tempRoot(t);

  // 1. Regular git repo with .git/ directory + nested subdirectory.
  const mainRepo = path.join(root, 'main-repo');
  fs.mkdirSync(path.join(mainRepo, '.git', 'worktrees', 'wt-abs'), { recursive: true });
  fs.mkdirSync(path.join(mainRepo, '.git', 'worktrees', 'wt-rel'), { recursive: true });
  fs.writeFileSync(path.join(mainRepo, '.git', 'worktrees', 'wt-abs', 'commondir'), '../..\n');
  fs.writeFileSync(path.join(mainRepo, '.git', 'worktrees', 'wt-rel', 'commondir'), '../..\n');

  const mainSquareA = path.join(mainRepo, '.square', 'alpha.square');
  const mainSquareB = path.join(mainRepo, '.square', 'sub', 'beta.square');
  await createAt(mainSquareA, undefined, 1_700_000_010);
  await createAt(mainSquareB, undefined, 1_700_000_020);
  // Bare and .keiyaku squares in main repo must stay invisible.
  await createAt(path.join(mainRepo, 'bare.square'));
  await createAt(path.join(mainRepo, '.keiyaku', 'legacy.square'));

  // At main repo root: local relative paths only, newest first, no duplicates.
  const atMain = await discover({ cwd: mainRepo });
  assert.deepEqual(atMain.items.map((item) => item.path), [
    path.join('.square', 'sub', 'beta.square'),
    path.join('.square', 'alpha.square'),
  ]);

  // From nested subdir inside main repo (no worldRoot): discovers main repo .square/ via absolute paths and paginates with absolute --after.
  const subdir = path.join(mainRepo, 'packages', 'app');
  fs.mkdirSync(subdir, { recursive: true });
  const fromSubdir = await discover({ cwd: subdir });
  assert.deepEqual(fromSubdir.items.map((item) => item.path), [mainSquareB, mainSquareA]);
  const page1 = await discover({ cwd: subdir }, { limit: 1 });
  assert.deepEqual(page1.items.map((item) => item.path), [mainSquareB]);
  assert.equal(page1.next, mainSquareB);
  const page2 = await discover({ cwd: subdir }, { limit: 1, after: page1.next });
  assert.deepEqual(page2.items.map((item) => item.path), [mainSquareA]);
  assert.equal(page2.remaining, 0);

  // 2. Git worktree (absolute gitdir:) with its own local .square/ + nested worktree subdir.
  const wtAbs = path.join(root, 'wt-abs');
  fs.mkdirSync(path.join(wtAbs, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wtAbs, '.git'), `gitdir: ${path.join(mainRepo, '.git', 'worktrees', 'wt-abs')}\n`);
  const wtLocalRel = path.join('.square', 'local-wt.square');
  await createAt(path.join(wtAbs, wtLocalRel));

  const fromWtAbs = await discover({ cwd: wtAbs });
  assert.deepEqual(new Set(fromWtAbs.items.map((item) => item.path)), new Set([wtLocalRel, mainSquareA, mainSquareB]));
  const fromWtSub = await discover({ cwd: path.join(wtAbs, 'src') });
  assert.deepEqual(fromWtSub.items.map((item) => item.path), [mainSquareB, mainSquareA]);

  // Hardlink in worktree .square/ pointing to mainSquareA deduplicates to the local relative path.
  const dupLinkRel = path.join('.square', 'alpha-link.square');
  fs.linkSync(mainSquareA, path.join(wtAbs, dupLinkRel));
  const deduped = await discover({ cwd: wtAbs });
  assert.deepEqual(new Set(deduped.items.map((item) => item.path)), new Set([wtLocalRel, dupLinkRel, mainSquareB]));

  // 3. Git worktree with relative gitdir: line.
  const wtRel = path.join(root, 'wt-rel');
  fs.mkdirSync(wtRel, { recursive: true });
  const relGitDir = path.relative(wtRel, path.join(mainRepo, '.git', 'worktrees', 'wt-rel'));
  fs.writeFileSync(path.join(wtRel, '.git'), `gitdir: ${relGitDir}\r\n`);
  const fromWtRel = await discover({ cwd: wtRel });
  assert.deepEqual(fromWtRel.items.map((item) => item.path), [mainSquareB, mainSquareA]);

  // 4. Non-git directory MUST NOT climb up to a parent directory's .square/.
  const nonGitParent = path.join(root, 'plain-parent');
  const nonGitChild = path.join(nonGitParent, 'child');
  fs.mkdirSync(nonGitChild, { recursive: true });
  await createAt(path.join(nonGitParent, '.square', 'parent.square'));
  assert.deepEqual((await discover({ cwd: nonGitChild })).items, []);

  // 5. Explicit worldRoot overrides git fallback and scans only <worldRoot>/.square/.
  const worldRoot = path.join(root, 'world-override');
  const worldSquare = path.join(worldRoot, '.square', 'world.square');
  await createAt(worldSquare);
  await createAt(path.join(worldRoot, '.keiyaku', 'ignored.square'));
  const withWorld = await discover({ cwd: wtRel }, { worldRoot });
  assert.deepEqual(withWorld.items.map((item) => item.path), [worldSquare]);
});

test('list orders most-recently-active squares first with deterministic path tie-breaking and safe after pagination', async (t) => {
  const root = tempRoot(t);
  await createAt(path.join(root, '.square', 'a-oldest.square'), undefined, 1_700_000_010);
  await createAt(path.join(root, '.square', 'b-tie.square'), undefined, 1_700_000_020);
  await createAt(path.join(root, '.square', 'a-tie.square'), undefined, 1_700_000_020);
  await createAt(path.join(root, '.square', 'z-newest.square'), undefined, 1_700_000_030);

  const all = await discover({ cwd: root });
  assert.deepEqual(all.items.map((item) => item.path), [
    path.join('.square', 'z-newest.square'),
    path.join('.square', 'a-tie.square'),
    path.join('.square', 'b-tie.square'),
    path.join('.square', 'a-oldest.square'),
  ]);

  // Page 1 returns z-newest ahead of older a-* squares.
  const p1 = await discover({ cwd: root }, { limit: 2 });
  assert.deepEqual(p1.items.map((item) => item.path), [
    path.join('.square', 'z-newest.square'),
    path.join('.square', 'a-tie.square'),
  ]);
  assert.equal(p1.next, path.join('.square', 'a-tie.square'));
  assert.equal(p1.remaining, 2);

  // Page 2 resumes right after the listed cursor in recency order.
  const p2 = await discover({ cwd: root }, { limit: 2, after: p1.next });
  assert.deepEqual(p2.items.map((item) => item.path), [
    path.join('.square', 'b-tie.square'),
    path.join('.square', 'a-oldest.square'),
  ]);
  assert.equal(p2.remaining, 0);
  assert.equal(p2.next, undefined);

  // A vanished/unknown cursor terminates cleanly instead of looping or returning duplicates.
  const vanished = await discover({ cwd: root }, { after: path.join('.square', 'vanished.square') });
  assert.deepEqual(vanished.items, []);
  assert.equal(vanished.remaining, 0);
  assert.equal(vanished.next, undefined);
});

test('build inside .square/ auto-creates .square/.gitignore without overwriting existing files and reports discoverable: true', async (t) => {
  const root = tempRoot(t);
  const gitignorePath = path.join(root, '.square', '.gitignore');

  // Failed build (invalid throttle) must not create .square/.gitignore.
  await assert.rejects(
    buildSquare(api, { cwd: root, path: '.square/bad.square', markdown: 'bad', throttlePerMinute: 0 }),
    { code: 'invalid_args' },
  );
  assert.equal(fs.existsSync(gitignorePath), false);

  // First build inside nested .square/sub/ creates .square/.gitignore with "*\n".
  const first = await buildSquare(api, { cwd: root, path: '.square/sub/studio.square', markdown: 'Nested studio' });
  assert.equal(first.discoverable, true);
  assert.equal(fs.readFileSync(gitignorePath, 'utf8'), '*\n');

  // Existing .square/.gitignore must NEVER be overwritten (even on --force rebuild).
  const custom = '*.square\n!README.md\n';
  fs.writeFileSync(gitignorePath, custom);
  const second = await buildSquare(api, { cwd: root, path: '.square/other.square', markdown: 'Another studio' });
  assert.equal(second.discoverable, true);
  assert.equal(fs.readFileSync(gitignorePath, 'utf8'), custom);

  const forced = await buildSquare(api, { cwd: root, path: '.square/other.square', markdown: 'Rebuilt', force: true });
  assert.equal(forced.discoverable, true);
  assert.equal(fs.readFileSync(gitignorePath, 'utf8'), custom);

  // CLI build inside .square/ emits no outside-.square/ warning.
  const cliInside = run(['--location', '.square/cli-inside.square', 'build'], { cwd: root, input: 'CLI inside' });
  assert.equal(cliInside.status, 0, cliInside.stderr);
  assert.doesNotMatch(cliInside.stdout, /outside \.square\//);
});

test('build outside .square/ succeeds with discoverable: false and warns consistently across CLI, MCP, and Pi', async (t) => {
  const root = tempRoot(t);

  // Structured buildSquare result reports discoverable: false and creates no .gitignore.
  const sdkOutsidePath = path.join(root, 'sdk-outside.square');
  const sdkResult = await buildSquare(api, { cwd: root, path: sdkOutsidePath, markdown: 'SDK outside' });
  assert.equal(sdkResult.discoverable, false);
  assert.equal(fs.existsSync(path.join(root, '.gitignore')), false);

  // CLI build outside .square/.
  const cliOutsidePath = path.join(root, 'cli-outside.square');
  const cliOut = run(['--location', cliOutsidePath, 'build'], { cwd: root, input: 'CLI outside' });
  assert.equal(cliOut.status, 0, cliOut.stderr);
  assert.match(cliOut.stdout, /^· cli-outside\.square — 0 in the square\n\n✓ square built\n/);
  assert.ok(cliOut.stdout.includes('⚠ built outside .square/ — list will not discover it; pass cli-outside.square explicitly'));

  // MCP build outside .square/ vs inside .square/.
  const server = createSquareMcpServer({ cwd: root, owner: 'test:mcp-outside' });
  const client = new Client({ name: 'build-outside-mcp', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => { await client.close(); await server.close(); });

  const mcpOutsidePath = path.join(root, 'mcp-outside.square');
  const mcpOut = await client.callTool({ name: 'build', arguments: { location: 'mcp-outside.square', markdown: 'MCP outside' } });
  assert.equal(mcpOut.isError, undefined, mcpOut.content[0].text);
  assert.match(mcpOut.content[0].text, new RegExp(`⚠ built outside \\.square/ — list will not discover it; pass ${mcpOutsidePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} explicitly`));

  const mcpIn = await client.callTool({ name: 'build', arguments: { location: '.square/mcp-inside.square', markdown: 'MCP inside' } });
  assert.equal(mcpIn.isError, undefined, mcpIn.content[0].text);
  assert.doesNotMatch(mcpIn.content[0].text, /outside \.square\//);
  assert.equal(fs.readFileSync(path.join(root, '.square', '.gitignore'), 'utf8'), '*\n');

  // Pi build outside .square/ vs inside .square/.
  const tools = new Map();
  squarePiExtension({ registerTool: (tool) => tools.set(tool.name, tool), registerFlag() {}, getFlag() {}, on() {} });
  const piCtx = { cwd: root, sessionManager: { getSessionId: () => 'pi-outside-session' } };

  const piOutsidePath = path.join(root, 'pi-outside.square');
  const piOut = await tools.get('square_build').execute('b1', { location: 'pi-outside.square', markdown: 'Pi outside' }, undefined, undefined, piCtx);
  assert.equal(piOut.isError, undefined, piOut.content[0].text);
  assert.match(piOut.content[0].text, new RegExp(`⚠ built outside \\.square/ — list will not discover it; pass ${piOutsidePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} explicitly`));

  const piIn = await tools.get('square_build').execute('b2', { location: '.square/pi-inside.square', markdown: 'Pi inside' }, undefined, undefined, piCtx);
  assert.equal(piIn.isError, undefined, piIn.content[0].text);
  assert.doesNotMatch(piIn.content[0].text, /outside \.square\//);

  // list only sees the squares inside .square/, none of the outside ones.
  const listed = await discover({ cwd: root });
  assert.deepEqual(new Set(listed.items.map((item) => item.path)), new Set([
    path.join('.square', 'mcp-inside.square'),
    path.join('.square', 'pi-inside.square'),
  ]));
});
