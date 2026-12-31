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
