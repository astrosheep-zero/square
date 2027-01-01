import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { ACTIVITY_METADATA_MAX_BYTES } from '../dist/core/model.js';
import { renderEventCli } from '../dist/surfaces/presentation.js';
import { renderExpression } from '../dist/surfaces/operation-presentation.js';
import { renderPerceiveTool } from '../dist/surfaces/perceive-presentation.js';
import { Square } from '../dist/api/square-api.js';

const body = (session) => `metadata-test:${session}`;

async function localSquare() {
  return Square.inMemory({ markdown: 'metadata test', force: true });
}

test('activity metadata lands as an immutable fact through local reads and directed perceive', async () => {
  const square = await localSquare();
  try {
    const alice = (await square.join('Alice', { owner: body('local') })).participant;
    const bob = (await square.join('Bob', { owner: body('local') })).participant;
    const metadata = { nested: { ok: true }, values: [null, 3, 'text'] };
    const sent = await alice.express({ body: 'with metadata', metadata }, { force: true });
    assert.deepEqual(sent.activity.metadata, metadata);
    assert.equal(Object.isFrozen(sent.activity.metadata), true);
    assert.equal(Object.isFrozen(sent.activity.metadata.nested), true);
    assert.equal(Object.isFrozen(sent.activity.metadata.values), true);
    assert.notEqual(sent.activity.metadata, metadata);
    metadata.nested.ok = false;
    assert.equal(sent.activity.metadata.nested.ok, true);
    const bodyResult = await alice.express({ body: 'ordinary words', metadata: { kind: 'body' }, force: true });
    assert.match(renderExpression(bodyResult), /● @\S+ · act\/\d+ ·/);

    const metadataOnly = { event: 'wake', count: 2 };
    const directed = await alice.express({ metadata: metadataOnly, mentions: ['Bob'], force: true });
    assert.equal(directed.activity.body, undefined);
    assert.deepEqual(directed.activity.metadata, metadataOnly);
    const perceived = await bob.perceive();
    assert.deepEqual(perceived.activities[0].metadata, metadataOnly);
    assert.equal(perceived.activities[0].body, undefined);

    await bob.listen({ target: 'Alice' });
    const listened = await alice.express({ metadata: { bare: true }, force: true });
    assert.deepEqual((await bob.perceive()).activities[0].metadata, listened.activity.metadata);

    const history = await square.history();
    assert.deepEqual(history.activities.at(-1)?.metadata, listened.activity.metadata);
    const rendered = renderEventCli(history.activities.at(-1));
    assert.match(rendered, /structured activity/);
    assert.doesNotMatch(rendered, /bare|true/);
  } finally { await square.close(); }
});

test('metadata survives reopen and stream without changing audience semantics', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'square-metadata-'));
  const location = path.join(root, 'metadata.square');
  const metadata = { persisted: true, unicode: '界' };
  try {
    const square = await Square.build({ path: location, markdown: 'metadata test', force: true });
    try {
      const alice = (await square.join('Alice', { owner: body('persist') })).participant;
      await alice.express({ metadata, force: true });
    } finally { await square.close(); }
    const reopened = await Square.at({ path: location });
    try {
      assert.deepEqual((await reopened.history()).activities.at(-1)?.metadata, metadata);
      const iterator = reopened.stream({ start: { kind: 'tail', last: 1 } })[Symbol.asyncIterator]();
      const next = await iterator.next();
      assert.deepEqual(next.value.metadata, metadata);
      await iterator.return();
    } finally { await reopened.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('metadata admission is bounded, lossless, and rejects unsupported content before landing', async () => {
  const square = await localSquare();
  try {
    const alice = (await square.join('Alice', { owner: body('local') })).participant;
    const before = (await square.history()).activities.length;
    for (const metadata of [[], null, 7, 'text']) {
      await assert.rejects(alice.express({ metadata }), {
        code: 'invalid_args', message: 'Activity metadata must be a non-null JSON object.',
        facts: { activityUnsent: true },
      });
    }
    const invalid = [
      {},
      { value: undefined },
      { value: 1n },
      { value: Infinity },
      { value: () => true },
      { value: Symbol('x') },
      { value: new Date() },
    ];
    for (const metadata of invalid) {
      await assert.rejects(alice.express({ metadata, force: true }), error => error.code === 'invalid_args' && error.facts?.activityUnsent === true);
    }
    const cycle = {};
    cycle.self = cycle;
    await assert.rejects(alice.express({ metadata: cycle, force: true }));
    const oversized = { value: 'x'.repeat(ACTIVITY_METADATA_MAX_BYTES) };
    await assert.rejects(alice.express({ metadata: oversized, force: true }), error => error.code === 'invalid_args' && error.facts?.activityUnsent === true);
    const depth = (levels) => levels === 0 ? { leaf: true } : { next: depth(levels - 1) };
    const acceptedDepth = await alice.express({ metadata: depth(256), force: true });
    let leaf = acceptedDepth.activity.metadata;
    for (let index = 0; index < 256; index++) leaf = leaf.next;
    assert.equal(leaf.leaf, true);
    await assert.rejects(alice.express({ metadata: depth(257), force: true }), error => error.code === 'invalid_args' && error.facts?.activityUnsent === true && error.operation?.expressEffect === 'unsent');
    assert.equal((await square.history()).activities.length, before + 1);

    const empty = await alice.express({ body: 'body preserves empty object', metadata: {}, force: true });
    assert.deepEqual(empty.activity.metadata, {});
  } finally { await square.close(); }
});

test('stored say validation rejects blank bodies with empty metadata', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'square-metadata-corrupt-'));
  const location = path.join(root, 'corrupt.square');
  try {
    const square = await Square.build({ path: location, markdown: 'corrupt metadata', force: true });
    try {
      const alice = (await square.join('Alice', { owner: body('corrupt') })).participant;
      await alice.express({ body: 'valid', metadata: {}, force: true });
    } finally { await square.close(); }
    const database = new DatabaseSync(location);
    try { database.prepare("UPDATE activities SET payload_json=json_set(payload_json, '$.body', ?, '$.metadata', json(?)) WHERE kind='say'").run('   ', '{}'); }
    finally { database.close(); }
    const reopened = await Square.at({ path: location });
    try { await assert.rejects(reopened.history(), /non-empty body or non-empty metadata/); }
    finally { await reopened.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('CLI metadata input lands without a body', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'square-metadata-cli-'));
  const location = path.join(root, 'metadata.square');
  const env = { ...process.env, CODEX_THREAD_ID: 'metadata-cli', PI_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_CODE_CHILD_SESSION: '', OPENCODE_SESSION_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_ROOT_CONVERSATION_ID: '', PASEO_AGENT_ID: '' };
  try {
    const square = await Square.build({ path: location, markdown: 'cli metadata', force: true });
    try { await square.join('Alice', { owner: 'codex:metadata-cli' }); } finally { await square.close(); }
    const run = (...args) => spawnSync(process.execPath, [path.resolve('dist/square.js'), '--location', location, '--as', 'Alice', 'express', '--force', ...args], { env, encoding: 'utf8' });
    const json = '{"__proto__":{"cli":true},"value":[0,null,"text"]}';
    const cli = run('--metadata', json);
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /● @Alice · act\/\d+ ·/);
    const malformed = run('--metadata', '{');
    assert.equal(malformed.status, 2, malformed.stderr);
    assert.match(malformed.stderr, /--metadata must be JSON/);
    for (const nonObject of ['[]', 'null', '7']) {
      const refused = run('--metadata', nonObject, 'keep this draft');
      assert.equal(refused.status, 2, refused.stderr);
      assert.match(refused.stderr, /--metadata must be a non-null JSON object/);
      assert.match(refused.stderr, /draft kept:/);
    }
    const reopened = await Square.at({ path: location });
    try {
      const { activities } = await reopened.history();
      assert.deepEqual(activities.filter(a => a.kind === 'say').map(a => [a.body, a.metadata]), [[undefined, JSON.parse(json)]]);
    } finally { await reopened.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('directed perceive renders metadata-only activities without exposing metadata', async () => {
  const square = await localSquare();
  try {
    const alice = (await square.join('Alice', { owner: body('local') })).participant;
    const bob = (await square.join('Bob', { owner: body('local') })).participant;
    const metadata = { nested: { wake: true }, values: [1, null, 'text'] };
    const directed = await alice.express({ metadata, mentions: ['Bob'], force: true });
    assert.deepEqual(directed.activity.metadata, metadata);

    const perceived = renderPerceiveTool(await bob.perceive()).text;
    assert.ok(perceived.includes(directed.activity.id));
    assert.match(perceived, /structured activity/);
    assert.doesNotMatch(perceived, /"nested"|"wake"|"values"/);

    // Tool rendering leaves the exact domain metadata available to SDK readers.
    assert.deepEqual(directed.activity.metadata, metadata);
    assert.deepEqual((await square.history()).activities.at(-1)?.metadata, metadata);
  } finally { await square.close(); }
});
