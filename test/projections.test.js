import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createArtifactPort, createSquareFile } from '../dist/artifact/artifact.js';
import { Square } from '../dist/api/square-api.js';
import { resolveKnownName } from '../dist/core/decisions.js';
import { renderHistoryResult } from '../dist/surfaces/history-presentation.js';
import { renderStatusResult } from '../dist/surfaces/operation-presentation.js';
import { entryPresentation, selectHistory, queryParticipants, recoveryObservation, queryStatus, streamProjection, streamTailProjection } from '../dist/core/observations.js';
import { observePerceiveSelection } from '../dist/core/perceive-decisions.js';

const queryTime = 100_000;

function fixture(acts, observations = {}) {
  return { preamble: ['context', '---'], warmup: ['scene'], acts,
    runtime: { nextActIndex: (acts.at(-1)?.index ?? -1) + 1, observations, leases: {} } };
}
async function archiveSquare(t, state) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'square-history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const squarePath = path.join(root, 'archive.square');
  await createSquareFile(squarePath, state);
  const square = await Square.at({ cwd: root, path: squarePath, clock: () => 100_000 });
  t.after(() => square.close());
  return square;
}
function measuredSquare(state) {
  const cell = createArtifactPort(':memory:', state);
  const reads = { batches: [], singles: [], directed: 0, ordinals: [] };
  const artifact = { ...cell, read(select, signal) {
    return cell.read((facts) => select({
      ...facts,
      activities(...args) { reads.batches.push([...args[0]]); return facts.activities(...args); },
      activity(...args) { reads.singles.push(args[0]); return facts.activity(...args); },
      directed(...args) { reads.directed++; return facts.directed(...args); },
      sayOrdinals(...args) { reads.ordinals.push([...args[0]]); return facts.sayOrdinals(...args); },
    }), signal);
  } };
  return { square: { artifact, location: 'memory', clock: () => 100_000 }, reads, cell };
}

test('recovery observes caller gates and bounded unread previews without selecting an expression feed', async () => {
  const acts = [
    { kind: 'join', actor: 'Alice', at: 0, index: 0 },
    { kind: 'join', actor: 'Bob', at: 1, index: 1 },
    { kind: 'say', actor: 'Bob', at: 2, index: 2, body: 'own', mentions: [] },
  ];
  for (let index = 3; index <= 10; index++) acts.push({ kind: 'say', actor: 'Alice', at: index === 3 ? 40 : index, index, body: String(index), mentions: ['Bob'] });
  const state = fixture(acts);
  const { square, reads, cell } = measuredSquare(state);
  try {
    const before = await cell.revision();
    assert.equal((await square.artifact.read(facts => resolveKnownName(facts, 'BOB'))).value, 'Bob');
    const recovered = (await square.artifact.read(facts => recoveryObservation(facts, 'BOB', square.clock()))).value;
    assert.deepEqual(recovered, {
      participant: 'Bob', standingCount: 2,
      ownActivityCount: 1,
      activitySummaries: [{ name: 'Alice', count: 8, latestActivityId: 'act/10', latestActivityAgeMs: 99_960, preview: { body: '10', structured: false } }],
    });
    assert.deepEqual(reads.batches, [[10]], 'preview follows greatest index, age follows greatest timestamp');
    assert.deepEqual(reads.ordinals, []);
    assert.deepEqual(await cell.revision(), before);
  } finally { await cell.close(); }
});

test('unread summaries retain sender spelling, exclude seen rows beyond a hole, and keep the last index across pages', async () => {
  const acts = [
    { kind: 'join', actor: 'Alice', at: 0, index: 0 },
    { kind: 'join', actor: 'Bob', at: 1, index: 1 },
    { kind: 'join', actor: 'Cara', at: 2, index: 2 },
  ];
  for (let index = 3; index <= 102; index++)
    acts.push({ kind: 'say', actor: 'Alice', at: index === 3 ? 900 : 4, index, body: `Alice ${index}`, mentions: ['Bob'] });
  acts.push({ kind: 'say', actor: 'Cara', at: 1000, index: 103, body: 'already seen after a gap', mentions: ['Bob'] });
  acts.push({ kind: 'say', actor: 'alice', at: 5, index: 104, body: 'different spelling', mentions: ['Bob'] });
  const { square, reads, cell } = measuredSquare(fixture(acts, { Bob: { 'act/103': { state: 'seen', at: 2000 } } }));
  try {
    const recovered = (await square.artifact.read(facts => recoveryObservation(facts, 'Bob', 100_000))).value;
    assert.deepEqual(recovered.activitySummaries.map(({ name, count, latestActivityAgeMs, preview }) =>
      [name, count, latestActivityAgeMs, preview.body]), [
      ['Alice', 100, 99_100, 'Alice 102'], ['alice', 1, 99_995, 'different spelling'],
    ]);
    assert.deepEqual(reads.batches, [[102, 104]]);
    assert.ok(reads.directed >= 3, 'the directed suffix spans pages after the cursor query');
  } finally { await cell.close(); }
});

test('entry hydrates only its newest public page and settles viewer perception without ordinals', async () => {
  const acts = [{ kind: 'join', actor: 'Alice', at: 0, index: 0 }, { kind: 'join', actor: 'Bob', at: 1, index: 1 }];
  for (let index = 2; index < 242; index++) acts.push({ kind: 'say', actor: 'Alice', at: index, index, body: String(index), mentions: ['Bob'] });
  acts.push({ kind: 'listen', actor: 'Bob', target: 'Alice', at: 242, index: 242 });
  const { square, reads, cell } = measuredSquare(fixture(acts));
  try {
    const entry = (await square.artifact.read(facts => entryPresentation(facts, 'BOB', queryTime))).value;
    const indexes = Array.from({ length: 10 }, (_, offset) => 232 + offset);
    assert.deepEqual(entry.recentActivities.map(a => a.id), indexes.map(index => `act/${index}`));
    assert.ok(entry.recentActivities.every(a => a.perception === 'full'));
    assert.deepEqual(reads.batches, [indexes]);
    assert.deepEqual(reads.ordinals, []);
    assert.equal(entry.joinContext, 'context\n---');
    assert.equal(entry.joinedBefore, false);
    const ambient = (await square.artifact.read(facts => entryPresentation(facts, '', queryTime))).value;
    assert.equal(ambient.recentActivities[0].perception, 'presence');
  } finally { await cell.close(); }
});

test('off-page reply authors are resolved once per projection batch, including mixed perceive results', async () => {
  const acts = ['Alice', 'Bob', 'Cara'].map((actor, index) => ({ kind: 'join', actor, at: index, index }));
  acts.push(
    { kind: 'say', actor: 'Cara', index: 3, at: 3, body: 'question' },
    { kind: 'say', actor: 'Bob', index: 4, at: 4, body: 'answer', reply: 3, mentions: ['Alice'] },
    { kind: 'say', actor: 'Bob', index: 5, at: 5, body: 'follow-up', reply: 3 },
    { kind: 'say', actor: 'Cara', index: 6, at: 6, body: 'self', reply: 3 },
    { kind: 'say', actor: 'Cara', index: 7, at: 7, body: 'welcome', reply: 1 },
  );
  const { square, reads, cell } = measuredSquare(fixture(acts));
  const indexes = [4, 5, 6, 7];
  const addressing = rows => rows.map(a => [a.reply, a.replyTo]);
  const expected = [['act/3', 'Cara'], ['act/3', 'Cara'], ['act/3', undefined], ['act/1', 'Bob']];
  try {
    for (const project of [
      facts => selectHistory(facts, { after: 'act/3' }, queryTime).activities,
      facts => streamProjection(facts, 3).activities,
      facts => streamTailProjection(facts, 4).activities,
    ]) {
      assert.deepEqual(addressing((await square.artifact.read(project)).value), expected);
      assert.deepEqual(reads.batches.splice(0), [indexes, [3, 1]]);
    }
    const observed = (await square.artifact.read(facts => observePerceiveSelection(facts, 'Alice', facts.activities([4]),
      { indexes: [7, 4, 5, 6], unseenOnly: true }, queryTime))).value;
    assert.deepEqual(addressing(observed.activities), expected.slice(0, 1));
    assert.deepEqual(addressing(observed.unaddressedActivities), [expected[3], expected[1], expected[2]]);
    assert.deepEqual(reads.batches, [[4], [7, 5, 6], [3, 1]]);
    assert.deepEqual(reads.singles, []);
  } finally { await cell.close(); }
});

test('history filters audience, senders and search in storage before paging and hydrates only selected bodies', async (t) => {
  const acts = ['Alice', 'Bob', 'Cara'].map((actor, index) => ({ kind: 'join', actor, at: index, index }));
  for (let index = 3; index < 208; index++) acts.push({ kind: 'say', actor: 'Alice', at: index, index, body: 'unrelated', mentions: ['Bob'] });
  acts.push({ kind: 'say', actor: 'Cara', at: 208, index: 208, body: 'first needle', mentions: ['Bob'] });
  acts.push({ kind: 'say', actor: 'Cara', at: 209, index: 209, body: 'second needle', mentions: ['Bob'] });
  const { square, reads, cell } = measuredSquare(fixture(acts));
  try {
    const query = { from: ['CARA'], to: 'bob', search: '/needle/', limit: 1 };
    const selected = (await square.artifact.read(facts => selectHistory(facts, query, 209))).value;
    assert.deepEqual(selected.activities.map(a => a.id), ['act/209']);
    assert.equal(selected.totalMatches, 2);
    assert.deepEqual(selected.continuation, { direction: 'before', cursor: 'act/209', limit: 1 });
    const app = await archiveSquare(t, fixture(acts));
    const outcome = await app.history(query);
    assert.equal(outcome.sayNumbers[209], 2);
    assert.deepEqual(outcome.continuation, selected.continuation);
    assert.deepEqual(outcome.activities.map((activity) => activity.id), ['act/209']);
    assert.equal(reads.directed, 1);
    assert.deepEqual(reads.batches.filter((ids) => ids.length > 0), [[209]]);
    const byId = (await app.history({ to: 'Bob', search: '/^act/208$/', limit: 1 })).activities;
    assert.deepEqual(byId.map((a) => a.id), ['act/208']);
    const first = (await app.history({ after: 'act/207', to: 'Bob', limit: 1 })).activities;
    assert.deepEqual(first.map((a) => a.id), ['act/208']);
  } finally { await cell.close(); }
});

test('ID history includes read events and expands context over existing positions', async (t) => {
  const acts = [
    { kind: 'join', actor: 'Alice', at: 0, index: 0 },
    { kind: 'say', actor: 'Alice', at: 1, index: 7, body: 'before' },
    { kind: 'read', actor: 'Alice', at: 2, index: 50, through: 7 },
    { kind: 'say', actor: 'Alice', at: 3, index: 80, body: 'middle', mentions: [] },
    { kind: 'say', actor: 'Alice', at: 4, index: 101, body: 'after' },
  ];
  const square = await archiveSquare(t, fixture(acts));
  const { activities } = await square.history({ ids: ['act/50', 'act/101'], context: 1, limit: 1 });
  assert.deepEqual(activities.map(a => a.id), ['act/7', 'act/50', 'act/80', 'act/101']);
  assert.deepEqual(activities[1], { id: 'act/50', kind: 'read', actor: 'Alice', at: 2, mentions: [], through: 'act/7' });
  const ordinary = await square.history({ search: 'middle', context: 2 });
  assert.deepEqual(ordinary.activities.map(a => a.id), ['act/7', 'act/80', 'act/101']);
});

test('history pages forward with after and backward otherwise, always displaying oldest first', async (t) => {
  const state = fixture([
    { kind: 'join', actor: 'Alice', at: 0, index: 0 },
    { kind: 'join', actor: 'Bob', at: 1, index: 2 },
    { kind: 'say', actor: 'Alice', at: 2, index: 7, body: 'earlier', mentions: ['Bob'] },
    { kind: 'listen', actor: 'Bob', target: 'Alice', at: 3, index: 50 },
    { kind: 'ignore', actor: 'Bob', target: 'Alice', at: 4, index: 80 },
    { kind: 'read', actor: 'Bob', at: 5, index: 100, through: 7 },
    { kind: 'say', actor: 'Alice', at: 6, index: 101, body: 'latest', mentions: ['Bob'] },
  ]);
  const app = await archiveSquare(t, state);
  const recent = await app.history({ limit: 3 });
  assert.deepEqual(recent.activities.map(a => a.id), ['act/50', 'act/80', 'act/101']);
  assert.deepEqual(recent.continuation, { direction: 'before', cursor: 'act/50', limit: 3 });
  assert.deepEqual(recent.sayNumbers, { 101: 2 });
  assert.deepEqual(recent.presenceAnchors, { 101: ['Alice'] });
  assert.equal(recent.standingCount, 2);
  const rendered = renderHistoryResult('archive.square', await app.history());
  assert.match(rendered, /@Alice stepped into the square · act\/0 · [^\n]+\n· @Bob stepped into the square · act\/2 · [^\n]+\n\n● @Alice → @Bob · act\/7/);
  assert.match(rendered, /earlier\n\n→ @Bob heard up to here\n\n· @Bob turned an ear toward @Alice · act\/50 · [^\n]+\n· @Bob turned away from @Alice · act\/80 · [^\n]+\n\n● @Alice → @Bob · act\/101/);
  assert.match(rendered, /latest\n\n→ @Alice heard up to here/);
  const forward = await app.history({ after: 'act/0', before: '1970-01-01T00:00:00.006Z', limit: 3 });
  assert.deepEqual(forward.activities.map(a => a.id), ['act/2', 'act/7', 'act/50']);
  assert.deepEqual(forward.continuation, { direction: 'after', cursor: 'act/50', limit: 3 });
});

test('history applies relative time bounds, pages matches before adding context, and clips a lone body', async t => {
  let now = 0;
  const square = Square.inMemory({ markdown: '', clock: () => now });
  t.after(() => square.close());
  const { participant: alice } = await square.join('Alice', { owner: 'test:history-shapes' });
  now = 2000;
  const first = (await alice.express('needle 🟦🟦🟦')).activity;
  now = 2500;
  const neighbor = (await alice.express('other')).activity;
  now = 3000;
  await alice.express('needle two');
  now = 5000;
  const page = await square.history({ after: '4s', before: '1s', search: '/needle/', context: 1, limit: 1 });
  assert.deepEqual(page.activities.map(a => a.id), [first.id, neighbor.id]);
  assert.equal(page.maxChars, 8192);
  assert.equal(Object.hasOwn(page, 'clipped'), false);
  const single = await square.history({ ids: [first.id], maxChars: 6 });
  assert.equal(single.maxChars, 6);
  assert.deepEqual(single.clipped, { [first.id]: 10 });
  assert.equal(single.activities[0].body, 'needle\n… 10 characters total');
});

test('status settles viewer perception and retains exact-spelling rejoin annotations', async () => {
  const acts = [
    { kind: 'join', actor: 'Alice', at: 0, index: 0 },
    { kind: 'join', actor: 'Bob', at: 1, index: 1 },
    { kind: 'done', actor: 'Bob', at: 2, index: 2 },
    { kind: 'say', actor: 'Alice', at: 3, index: 3, body: 'private', mentions: [] },
    { kind: 'join', actor: 'Cara', at: 4, index: 4 },
    { kind: 'join', actor: 'bob', at: 5, index: 5 },
    { kind: 'join', actor: 'Bob', at: 6, index: 6 },
    { kind: 'join', actor: 'Dan', at: 7, index: 7 },
  ];
  const { square, reads, cell } = measuredSquare(fixture(acts));
  try {
    const projection = (await square.artifact.read(facts => queryStatus(facts, queryTime))).value;
    assert.equal(projection.latestActivity.id, 'act/3');
    assert.equal(projection.latestPerception, 'presence');
    assert.equal(projection.joinCount, 4);
    assert.deepEqual(projection.joins.map(({ activity, rejoined }) => [activity.id, rejoined]), [['act/5', false], ['act/6', true], ['act/7', false]]);
    assert.deepEqual(projection.joins[0].activity, { id: 'act/5', at: 5, kind: 'join', actor: 'bob', mentions: [] });
    assert.deepEqual(reads.batches, [[3, 5, 6, 7]]);
    assert.deepEqual(reads.singles, []);
    assert.deepEqual(reads.ordinals, []);
    const own = (await square.artifact.read(facts => queryStatus(facts, queryTime, 'ALICE'))).value;
    assert.equal(own.latestPerception, 'full');
    assert.equal(own.viewer, 'Alice');
    assert.deepEqual(own.attentionNames, ['Alice']);
  } finally { await cell.close(); }
});

test('status keeps one filtered roster and ignores read activities when selecting latest words', async (t) => {
  const state = fixture([
    { kind: 'read', actor: 'Reserved', at: 0, index: 0, through: 0 },
    { kind: 'join', actor: 'Alice', at: 1, index: 1 },
    { kind: 'join', actor: 'Gone', at: 2, index: 2 },
    { kind: 'done', actor: 'Gone', at: 3, index: 3 },
    { kind: 'read', actor: 'Alice', at: 4, index: 4, through: 3 },
  ]);
  state.throttlePerMinute = 3;
  const app = await archiveSquare(t, state);
  const status = await app.status({ viewer: 'alice' });
  assert.deepEqual(status.latestActivity, { id: 'act/3', at: 3, kind: 'done', actor: 'Gone', mentions: [] });
  assert.equal(status.latestPerception, 'full');
  assert.deepEqual(status.participants.map(p => p.name).sort(), ['Alice', 'Gone']);
  assert.equal(status.knownParticipantCount, 3);
  assert.equal(status.classificationByName.Reserved, 'not-joined');
  const roster = await app.participants({ local: true });
  assert.deepEqual(roster.participants.map(p => p.name), ['Alice', 'Gone', 'Reserved']);
});

test('attention and done return facts from the committed activity', async t => {
  const body = "test" + ":" + ('one');
  const square = Square.inMemory({ markdown: 'context', clock: () => 100 });
  t.after(() => square.close());
  const alice = (await square.join('Alice', { owner: body })).participant;
  const listened = await alice.listen({ target: 'Bob' });
  assert.equal(listened.target, 'Bob');
  assert.equal(listened.activity.target, 'Bob');
  await alice.ignore({ target: 'Cara' });
  const status = await square.status({ viewer: 'ALICE' });
  assert.deepEqual(status.ignoring, ['Cara']);
  assert.match(renderStatusResult('archive.square', status), /you listen to\n  · @Bob\n\nyou ignore\n  · @Cara/);
  const done = await alice.done();
  assert.equal(done.activity.actor, 'Alice');
  assert.equal(done.standingCount, 0);
});

test('recipient stream advances a raw page without bodies and retains seen pre-rejoin history', async () => {
  const acts = [{ kind: 'join', actor: 'Alice', at: 0, index: 0 }, { kind: 'join', actor: 'Bob', at: 1, index: 1 }];
  for (let index = 2; index < 102; index++) acts.push({ kind: 'say', actor: 'Alice', at: index, index, body: 'not for Bob' });
  acts.push({ kind: 'say', actor: 'Alice', at: 102, index: 102, body: 'historical', mentions: ['Bob'] });
  acts.push({ kind: 'done', actor: 'Bob', at: 103, index: 103 });
  acts.push({ kind: 'join', actor: 'bob', at: 104, index: 104 });
  const { square, reads, cell } = measuredSquare(fixture(acts, { Bob: { 'act/102': { state: 'seen', at: 200 } } }));
  try {
    const empty = (await square.artifact.read(facts => streamProjection(facts, -1, 'bob'))).value;
    assert.deepEqual(empty.activities, []);
    assert.equal(empty.cursor, 99);
    assert.equal(empty.hasMore, true);
    assert.deepEqual(reads.batches, [[]]);
    const historical = (await square.artifact.read(facts => streamProjection(facts, empty.cursor, 'BOB'))).value;
    assert.deepEqual(historical.activities.map(({ id, perception, via }) => [id, perception, via]), [['act/102', 'full', 'mention']]);
    assert.equal(historical.cursor, 104);
    assert.equal(historical.hasMore, false);
    assert.deepEqual(reads.batches, [[], [102]]);
  } finally { await cell.close(); }
});

test('participant and status presence classifications agree without writes', async () => {
  const now = 100_000;
  const state = fixture([
    { kind: 'join', actor: 'Old', at: now - 9 * 60 * 60_000, index: 0 },
    { kind: 'join', actor: 'Watcher', at: now - 9 * 60 * 60_000, index: 1 },
    { kind: 'join', actor: 'Lingering', at: now - 60 * 60_000, index: 2 },
    { kind: 'join', actor: 'Recent', at: now - 1000, index: 3 },
    { kind: 'join', actor: 'Done', at: now - 9 * 60 * 60_000, index: 4 },
    { kind: 'done', actor: 'Done', at: now - 9 * 60 * 60_000, index: 5 },
  ]);
  state.runtime.leases.Watcher = { leaseId: 'watching', heartbeatAt: now, expiresAt: now + 60_000 };
  const { square, cell } = measuredSquare(state);
  try {
    const before = (await cell.read((facts) => ({ lease: facts.lease('Watcher'), header: facts.header() }))).value;
    const participants = (await square.artifact.read(facts => queryParticipants(facts, queryTime))).value;
    const status = (await square.artifact.read(facts => queryStatus(facts, queryTime, 'Recent'))).value;
    assert.deepEqual(participants.classificationByName, { Old: 'lingering', Watcher: 'here', Lingering: 'lingering', Recent: 'here', Done: 'done' });
    assert.deepEqual(participants.orderedHereNames, ['Watcher', 'Recent']);
    assert.equal(participants.lingeringCount, 2);
    const rendered = renderStatusResult('archive.square', status);
    assert.match(rendered, /○ @Lingering · lingering/);
    assert.match(rendered, /○ @Old · lingering/);
    assert.deepEqual(status.classificationByName, participants.classificationByName);
    assert.deepEqual(status.orderedHereNames, participants.orderedHereNames);
    assert.deepEqual((await cell.read((facts) => ({ lease: facts.lease('Watcher'), header: facts.header() }))).value, before);
  } finally { await cell.close(); }
});
