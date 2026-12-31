import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { inbox } from '../dist/index.js';
import { Square } from '../dist/api/square-api.js';
import { run, testEnv } from './square-cli-helpers.js';

async function makeMembership(root, name) {
  const file = path.join(root, '.square', `${name}.square`);
  const body = 'codex:inbox-snapshot';
  const square = await Square.build({ path: file, markdown: 'inbox context', hardCap: null });
  try {
    const sender = (await square.join('Sender', { owner: body })).participant;
    await square.join(name, { owner: body });
    await sender.express(`notice for ${name}`, { force: true, mentions: [name] });
  } finally { await square.close(); }
  return file;
}

test('inbox is a bounded, ordered snapshot without notification internals', async (t) => {
  const root = fs.mkdtempSync(path.join('/tmp', 'square-inbox-cli-'));
  const env = testEnv({ SQUARE_INDEX: path.join(root, 'index.ndjsonl') });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const names = ['Alpha', `BRAVO${'z'.repeat(180)}`, 'Charlie'];
  const files = [];
  for (const name of names) files.push(await makeMembership(root, name));
  const snapshot = await inbox({ cwd: root }, 'codex:inbox-snapshot');
  assert.equal(snapshot.total, names.length * 2);
  assert.equal(snapshot.rows.find(row => row.name === names[1] && row.squarePath === fs.realpathSync(files[1]))?.pending, 1);

  const text = run(['inbox', '--for-owner', 'codex:inbox-snapshot'], { env, cwd: root });
  assert.equal(text.status, 0, text.stderr);
  const preview = value => [...value].length <= 159 ? value : `${[...value].slice(0, 159).join('').trimEnd()}…`;
  assert.equal(text.stdout, snapshot.rows.map((row) => `${preview(row.name)}\t${preview(row.squarePath)}\t${row.pending}\n`).join(''));

  const missingOwner = run(['inbox'], { env });
  assert.equal(missingOwner.status, 2);
  assert.equal(missingOwner.stderr, 'inbox requires --for-owner.\n');

  const overMaximum = run(['inbox', '--limit', '101', '--for-owner', 'codex:inbox-snapshot'], { env });
  assert.equal(overMaximum.status, 2);
  assert.equal(overMaximum.stderr, '✕ limit is capped at 100\n· use inbox with a single --limit up to 100\n');

  const duplicateLimit = run(['inbox', '--for-owner', 'codex:inbox-snapshot', '--limit', '2', '--limit', '3'], { env });
  assert.equal(duplicateLimit.status, 2);
  assert.equal(duplicateLimit.stderr, '✕ inbox accepts one limit\n· use inbox with a single --limit up to 100\n');
  assert.equal(files.length, names.length);
});

test('inbox uses a single bounded discovery pass so memberships beyond 100 squares are never omitted under concurrent activity', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', 'square-inbox-single-pass-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const owner = 'codex:inbox-101';
  const dir = path.join(root, '.square');
  fs.mkdirSync(dir, { recursive: true });

  // Create 100 empty squares (newer) plus square #101 holding the caller's membership (oldest).
  const targetFile = path.join(dir, 'z-target.square');
  const target = await Square.build({ path: targetFile, markdown: 'target', hardCap: null });
  await target.join('Member', { owner });
  await target.close();
  fs.utimesSync(targetFile, 1_700_000_001, 1_700_000_001);

  const template = path.join(dir, 's-000.square');
  const built = await Square.build({ path: template, markdown: 'empty', hardCap: null });
  await built.close();
  fs.utimesSync(template, 1_700_000_200, 1_700_000_200);
  for (let i = 1; i < 100; i += 1) {
    const copy = path.join(dir, `s-${String(i).padStart(3, '0')}.square`);
    fs.copyFileSync(template, copy);
    fs.utimesSync(copy, 1_700_000_200 + i, 1_700_000_200 + i);
  }

  // The first walk sees z-target as oldest; a second would see it ahead of page 1's cursor.
  let touched = false;
  const originalLstat = fs.promises.lstat;
  t.mock.method(fs.promises, 'lstat', async (targetPath, ...rest) => {
    const stat = await originalLstat(targetPath, ...rest);
    if (!touched && targetPath === targetFile) {
      touched = true;
      fs.utimesSync(targetFile, 1_700_009_999, 1_700_009_999);
    }
    return stat;
  });
  let walks = 0;
  const originalReaddir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', (directory, ...rest) => {
    if (directory === dir) walks += 1;
    return originalReaddir(directory, ...rest);
  });

  const snapshot = await inbox({ cwd: root }, owner);
  assert.equal(touched, true);
  assert.equal(snapshot.total, 1);
  assert.equal(snapshot.rows.length, 1);
  assert.equal(snapshot.rows[0].name, 'Member');
  assert.equal(snapshot.rows[0].squarePath, targetFile);
  assert.equal(walks, 1);
});
