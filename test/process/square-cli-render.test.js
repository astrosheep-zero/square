// Isolated from the default suite. Run with: npm run test:cli-process (builds, then this file).
// Only nonfungible executable behavior lives here: real migration edges, stable
// continuation cues, historical raw records, and filesystem-bounded list paging.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { seedFormat12 } from '../fixtures/format12.js';

import { formatActivityId } from '../../dist/core/square-core.js';
import { createArtifactPort, readSquareSnapshot, writeSquareFile } from '../../dist/artifact/artifact.js';
import { Square, discover } from '../../dist/api/square-api.js';
import { renderSquareList } from '../../dist/surfaces/operation-presentation.js';
import { run, withPath, withName, persistSquare } from '../square-cli-helpers.js';

test('migrate prints the offline edge and leaves malformed bytes and the ledger untouched', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'square-migrate-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const name = 'old #? 名.square';
  const file = seedFormat12(path.join(root, name));
  const ledger = path.join(root, 'must-stay-absent.sqlite');
  const opts = { cwd: root, env: { SQUARE_DELIVERY: ledger } };

  const first = run(['migrate', '--location', name], opts);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /format 12 → 13/);
  assert.equal(fs.existsSync(ledger), false);
  const migrated = fs.readFileSync(file);

  const second = run(['--location', name, 'migrate'], opts);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /format 13 → 13 \(unchanged\)/);
  assert.deepEqual(fs.readFileSync(file), migrated);
  assert.equal(fs.existsSync(ledger), false);

  const database = new DatabaseSync(file);
  database.exec('UPDATE square_posts SET owner_pid=0 WHERE token IS NOT NULL');
  database.close();
  const malformed = fs.readFileSync(file);
  const refused = run(['--location', name, 'migrate'], opts);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /Invalid square artifact/);
  assert.deepEqual(fs.readFileSync(file), malformed);
  assert.equal(fs.existsSync(ledger), false);
});

test('perceive counts only remaining matches and continues with the same filters', async (t) => {
  const file = await persistSquare(async ({ square, body }) => {
    await square.join('Alice', { owner: body });
    const bob = (await square.join('Bob', { owner: body })).participant;
    const cara = (await square.join('Cara', { owner: body })).participant;
    const dan = (await square.join('Dan', { owner: body })).participant;
    await bob.express('bob first @Alice', { force: true, mentions: ['Alice'] });
    await cara.express('cara next @Alice', { force: true, mentions: ['Alice'] });
    await dan.express('dan aside @Alice', { force: true, mentions: ['Alice'] });
  });
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const args = ['perceive', '--from', 'Bob,Cara', '--mention', '--limit', '1'];

  const first = run(withName(file, 'Alice', args), { env: { SQUARE_NOW_MS: '10000' } });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /bob first @Alice/);
  assert.doesNotMatch(first.stdout, /dan aside/);
  assert.match(first.stdout, /· 1 matching activity remains — perceive again to take in more\n$/);

  const second = run(withName(file, 'Alice', args), { env: { SQUARE_NOW_MS: '11000' } });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /cara next @Alice/);
  assert.match(second.stdout, /· perceive with wait to stay available for new activity\n$/);
  assert.doesNotMatch(second.stdout, /bob first @Alice/);
  assert.doesNotMatch(second.stdout, /dan aside/);
});

test('express accepts comma and repeated mentions and keeps explicit empty mentions literal', async () => {
  const file = await persistSquare(async ({ square, body }) => {
    for (const name of ['Alice', 'Bob', 'Cara', 'Dan']) await square.join(name, { owner: body });
  });
  for (const [flags, body] of [
    [['--mention', '@Bob, Cara', '--mention', 'Dan'], 'hello'],
    [['--mention', ''], 'literal @Bob'],
  ]) {
    const result = run(withName(file, 'Alice', ['express', ...flags, body]));
    assert.equal(result.status, 0, result.stderr);
  }
  const square = await Square.at({ path: file });
  try {
    const says = (await square.history()).activities.filter(item => item.kind === 'say');
    assert.deepEqual(says.map(({ body, mentions }) => ({ body, mentions })), [
      { body: 'hello', mentions: ['Bob', 'Cara', 'Dan'] }, { body: 'literal @Bob', mentions: [] },
    ]);
  } finally { await square.close(); }
});

test('history search keeps a stable older continuation and clips individual bodies', async (t) => {
  const firstBody = `FIRST-${'x'.repeat(240)}-schema\nv3-${'y'.repeat(240)}-FIRST-TAIL`;
  const file = await persistSquare(async ({ square, body }) => {
    const alice = (await square.join('Alice', { owner: body })).participant;
    await alice.express(firstBody, { force: true });
    await alice.express(`SECOND-${'b'.repeat(240)}-schema  v3-SECOND-TAIL`, { force: true });
    await alice.express('distractor schema v4 only', { force: true });
  });
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));

  const newer = run(withPath(file, ['history', '--search', '/schema\\s+v3/', '--limit', '1']), { env: { SQUARE_NOW_MS: '50000' } });
  assert.equal(newer.status, 0, newer.stderr);
  assert.match(newer.stdout, /act\/2/);
  assert.doesNotMatch(newer.stdout, /act\/1/);
  assert.match(newer.stdout, /· more history available — use history with before act\/2\n$/);

  const older = run(withPath(file, ['history', '--search', '/schema\\s+v3/', '--before', 'act/2', '--limit', '1']), { env: { SQUARE_NOW_MS: '50000' } });
  assert.equal(older.status, 0, older.stderr);
  assert.match(older.stdout, /act\/1/);
  assert.doesNotMatch(older.stdout, /act\/2/);

  const clipped = run(withPath(file, ['history', '--ids', 'act/1', '--max-chars', '20']));
  assert.equal(clipped.status, 0, clipped.stderr);
  assert.match(clipped.stdout, /FIRST-x+\s+… .*characters total/);
  assert.doesNotMatch(clipped.stdout, /FIRST-TAIL/);
});

test('a historical body-bearing done stays in the archive without reaching perceive', async (t) => {
  let owner;
  const file = await persistSquare(async ({ square, body }) => {
    owner = body;
    await square.join('Alice', { owner: body });
    await square.join('Bob', { owner: body });
  });
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));

  const artifact = createArtifactPort(file);
  try {
    const seat = (await artifact.read((facts) => facts.seat('Bob'))).value;
    await artifact.transactAs({ kind: 'participant', seat }, (facts) => facts.land({ kind: 'done', actor: 'Bob', at: 6000, body: 'final note' }));
  } finally { await artifact.close(); }

  const square = await Square.at({ path: file, clock: () => 7000 });
  try {
    const history = await square.history();
    const departure = history.activities.find((activity) => activity.kind === 'done');
    assert.equal(departure.body, 'final note');
    const alice = await square.participant('Alice', { owner });
    const perceived = await alice.perceive();
    assert.equal(perceived.activities.some((activity) => activity.id === departure.id), false);
  } finally { await square.close(); }

  const cli = run(withPath(file, ['history']), { env: { SQUARE_NOW_MS: '8000' } });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal((cli.stdout.match(/final note/g) ?? []).length, 1);
  assert.match(cli.stdout, /@Bob stepped out of the square — done · act\/2/);
});

test('list orders depth and cursor paging, then reports a bounded uncertain walk', async (t) => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'square-list-depth-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const build = async (relative, markdown, mtimeSec) => {
    const file = path.join(cwd, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const square = await Square.build({ path: file, markdown, hardCap: 3 });
    await square.close();
    if (mtimeSec !== undefined) fs.utimesSync(file, mtimeSec, mtimeSec);
  };
  await build('.square/alpha.square', 'alpha', 1_700_000_010);
  await build('.square/dir/beta.square', 'beta', 1_700_000_020);
  await build('.square/d1/d2/d3/d4/d5/deep.square', 'deep', 1_700_000_030);

  assert.deepEqual((await discover({ cwd })).items.map((item) => item.path), ['.square/dir/beta.square', '.square/alpha.square']);
  assert.ok((await discover({ cwd }, { depth: 5 })).items.some((item) => item.path === '.square/d1/d2/d3/d4/d5/deep.square'));

  const first = run(['list', '--limit', '1'], { cwd });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /\.square\/dir\/beta\.square/);
  assert.doesNotMatch(first.stdout, /alpha\.square/);
  assert.match(first.stdout, /· 1 more square — use list with after \.square\/dir\/beta\.square\n$/);
  const after = '.square/dir/beta.square';
  const second = run(['list', '--limit', '1', '--after', after], { cwd });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /\.square\/alpha\.square/);
  assert.doesNotMatch(second.stdout, /beta\.square/);

  const outside = path.dirname(cwd);
  const viaCwd = run(['list', '--cwd', path.relative(outside, cwd), '--limit', '1'], { cwd: outside });
  assert.equal(viaCwd.status, 0, viaCwd.stderr);
  assert.match(viaCwd.stdout, /^.+ \.square\/dir\/beta\.square ·/m);
  assert.ok(viaCwd.stdout.endsWith(`· 1 more square — use list with cwd ${cwd} and after ${after}\n`), viaCwd.stdout);
  assert.doesNotMatch(viaCwd.stdout, /alpha\.square/);

  const continued = run(['list', '--cwd', cwd, '--after', after], { cwd: outside });
  assert.equal(continued.status, 0, continued.stderr);
  assert.match(continued.stdout, /\.square\/alpha\.square/);
  assert.doesNotMatch(continued.stdout, /beta\.square/);

  fs.writeFileSync(path.join(cwd, '.square', 'broken.square'), 'not a square');
  const absent = run(['list', '--after', '.square/missing.square'], { cwd });
  assert.equal(absent.status, 0, absent.stderr);
  assert.equal(absent.stdout, '(no squares after .square/missing.square)\n· 1 unreadable or legacy .square file skipped\n');

  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'square-list-budget-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const squareDir = path.join(root, '.square');
  for (const name of ['a-left.square', 'b-right.square']) {
    const file = path.join(squareDir, name);
    const square = await Square.build({ path: file, markdown: name, hardCap: 3 });
    await square.close();
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
  }
  const actual = await fs.promises.readdir(squareDir, { withFileTypes: true });
  const entries = [...actual, ...Array.from({ length: 10_000 - actual.length }, (_value, index) => ({
    name: `z-fake-${String(index).padStart(5, '0')}`,
    isDirectory: () => false,
    isFile: () => false,
  }))];
  const originalReaddir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', (directory, ...args) => directory === squareDir ? entries : originalReaddir(directory, ...args));
  const discovered = await discover({ cwd: root }, { limit: 1 });
  assert.deepEqual({ stopped: discovered.stopped, remaining: discovered.remaining, next: discovered.next },
    { stopped: true, remaining: 1, next: '.square/a-left.square' });
  const rendered = renderSquareList(discovered, { now: 1000 });
  assert.match(rendered, /more squares/);
  assert.match(rendered, /the walk stopped early/);
  assert.match(rendered, /^· more squares — use list with after \.square\/a-left\.square$/m);
});

test('history names a historical read only when IDs are supplied', async (t) => {
  const file = await persistSquare(async ({ square, body }) => {
    const alice = (await square.join('Alice', { owner: body })).participant;
    await alice.express('first public activity', { force: true });
    await alice.express('second public activity', { force: true });
  }, { hardCap: 100 });
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));

  const state = (await readSquareSnapshot(file)).state;
  const readIndex = (state.acts.at(-1)?.index ?? -1) + 1;
  const readAt = (state.acts.at(-1)?.at ?? 0) + 1000;
  await writeSquareFile(file, {
    ...state,
    acts: [...state.acts, { kind: 'read', actor: 'Alice', at: readAt, through: readIndex, index: readIndex }],
    runtime: { ...state.runtime, nextActIndex: readIndex + 1 },
  });
  const id = formatActivityId(readIndex);

  const history = run(withPath(file, ['history', '--ids', id]), { env: { SQUARE_NOW_MS: '5000' } });
  assert.equal(history.status, 0, history.stderr);
  assert.ok(history.stdout.includes(`@Alice looked through ${id}`));
});
