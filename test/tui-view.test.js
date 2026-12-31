import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { PAGE_CAP, Square } from '../dist/api/square-api.js';
import { appendTuiActivity, applyTuiSnapshot, applyTuiStatus, createTuiState, renderTuiFrame,
  scrollTui, selectTuiSquare } from '../dist/surfaces/tui-view.js';
import { CLI, run, tempSquare, testEnv, withPath } from './square-cli-helpers.js';

const entries = ['alpha', 'beta'].map(name => ({ name, path: `${name}.square` }));
const frame = { cols: 80, rows: 6, now: 30_000, isTTY: false };
const say = (id, body) => ({ kind: 'say', actor: 'alice', at: 0, mentions: [], id: `act/${id}`, body });
const snapshot = (...activities) => applyTuiSnapshot(createTuiState(entries), { standingCount: 0, participants: [] }, activities);

test('wrapping counts whole graphemes and never lets activity controls escape into the terminal', () => {
  const state = snapshot(say(1, '\x1b[31m中文👩‍🎨\x1b[0me\u0301\x1b[2J!'));
  const narrow = { ...frame, cols: 8, rows: 12 };
  const plain = renderTuiFrame(state, narrow);
  assert.match(plain, /  中文👩‍🎨\ne\u0301!/);
  const styled = renderTuiFrame(state, { ...narrow, isTTY: true });
  assert.equal(stripVTControlCharacters(styled), plain);
  assert.doesNotMatch(styled, /\x1b\[2J/);
});

test('scroll clamps at both ends and new wrapped activities preserve the reading position exactly once', () => {
  const first = snapshot(say(1, 'earlier'), say(2, 'later'));
  const top = scrollTui(first, Infinity, frame);
  assert.equal(scrollTui(top, 1, frame).scrollOffset, top.scrollOffset);
  const incoming = say(3, 'long\narrival');
  const reading = appendTuiActivity(top, incoming, frame);
  assert.equal(appendTuiActivity(reading, incoming, frame), reading);
  assert.match(renderTuiFrame(reading, frame), /earlier\n↓ 1 new/);
  const end = scrollTui(reading, -Infinity, frame);
  assert.equal(end.unseen, 0);
  assert.deepEqual(end, appendTuiActivity(first, incoming, frame));
  assert.match(renderTuiFrame(end, frame), /long\n  arrival/);
});

test('tabs show the selected square’s standing participants and never carry activity across squares', () => {
  const state = applyTuiStatus(snapshot(say(1, 'in alpha')), { standingCount: 3, participants: [
    { name: 'alice', presence: 'active', activityCount: 1 }, { name: 'bob', presence: 'watching' },
    { name: 'carol', presence: 'away' }, { name: 'dan', presence: 'done' },
  ] });
  assert.match(renderTuiFrame(state, frame), /\[1\] alpha  \[2\] beta — 3 in the square · live .*30s ago\n● alice  ◎ bob  ○ carol\n/);
  const other = selectTuiSquare(state, 1);
  assert.match(renderTuiFrame(other, frame), /● \[2\] beta .*connecting\n○ nobody nearby/);
  assert.deepEqual(other.activities, []);
});

test('plain tui follows discovered history through live activity without consuming it, until SIGINT', {
  skip: process.platform === 'win32' && 'Requires POSIX SIGINT', timeout: 15_000,
}, async t => {
  const cwd = path.dirname(tempSquare());
  const square = await Square.build({ path: path.join(cwd, '.square', 'studio.square'), markdown: '' });
  t.after(() => square.close());
  const { participant: alice } = await square.join('alice', { owner: 'test:alice' });
  const { participant: bob } = await square.join('bob', { owner: 'test:bob' });
  const initial = await alice.express('before watching @bob');
  const child = spawn(process.execPath, [CLI, 'tui', '--plain', '--last', '1'], { cwd, env: testEnv() });
  t.after(() => child.kill());
  const closed = once(child, 'close');
  let stdout = '', stderr = '', live;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  for await (const chunk of child.stdout.setEncoding('utf8')) {
    stdout += chunk;
    if (!live && stdout.includes('before watching @bob')) live = await alice.express('while watching @bob');
    if (stdout.includes('while watching @bob')) child.kill('SIGINT');
  }
  assert.deepEqual(await closed, [130, null], stderr);
  assert.match(stdout, /^· \.square\/studio.square — 2 in the square\n\n● @alice/);
  assert.deepEqual(stdout.match(/act\/\d+/g), [initial.activity.id, live.activity.id]);
  assert.deepEqual((await bob.pending()).activities.map(a => a.id), [initial.activity.id, live.activity.id]);
});

test('tui distinguishes empty discovery from an unavailable location and refuses invalid options', () => {
  const file = tempSquare();
  const tui = (...args) => run(['tui', ...args], { cwd: path.dirname(file) });
  const empty = tui();
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, '○ no squares found in .square/\n');
  const missing = run(withPath(file, ['tui', '--last', '0']));
  assert.equal(missing.status, 2);
  assert.equal(missing.stderr, `square not found: ${file}\n`);
  const unknown = tui('--wat');
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /check help for tui/);
  for (const last of ['-1', String(PAGE_CAP + 1)]) assert.equal(tui('--last', last).status, 2);
});
