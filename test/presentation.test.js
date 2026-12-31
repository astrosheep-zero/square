import { renderWatchAlreadyActive, renderWatchStatus } from '../dist/surfaces/perceive-presentation.js';
import assert from 'node:assert/strict';
import { perceiveHint, expressHint } from '../dist/core/hints.js';
import { renderFailureLines } from '../dist/surfaces/operation-presentation.js';
import test from 'node:test';

import {
  renderAmbientEventFacts,
  renderPresenceAnchor,
} from '../dist/surfaces/presentation.js';

test('public activity rendering keeps reply ids, multiline bodies, and presence', () => {
  const say = { id: 'act/9', kind: 'say', actor: 'Alice', body: 'first line\nsecond line', mentions: ['Bob'], reply: 'act/3', at: 0 };
  const full = renderAmbientEventFacts(say, { now: 1000, mention: 'Bob', perception: 'full' }).text;
  assert.match(full, /· act\/9.*replies to act\/3/);
  assert.match(full, /first line\n  second line/);
  const presence = renderAmbientEventFacts(say, { now: 1000, perception: 'presence' });
  assert.equal(presence.bodyClipped, false);
  assert.match(presence.text, /\n  talked to @Bob · first line second line$/);
  assert.match(renderPresenceAnchor(['Alice', 'Bob']), /→ @Alice, @Bob were here/);
});

test('ambient presence clips compact Unicode text and identifies structured activity', () => {
  const say = { id: 'act/9', kind: 'say', actor: 'Alice', body: `  ${'🟦'.repeat(100)}\n tail `, mentions: [], at: 0 };
  const ambient = (event) => renderAmbientEventFacts(event, { now: 1000, preview: 200, perception: 'presence' });
  const preview = ambient(say);
  assert.equal(preview.bodyClipped, true);
  assert.equal(preview.text.split('\n')[1], `  ${'🟦'.repeat(100)}…`);
  const structured = ambient({ ...say, body: ' ', metadata: { signal: true }, mentions: ['Bob'] });
  assert.match(structured.text, /\n  talked to @Bob · \(structured activity\)$/);
  assert.equal(structured.bodyClipped, false);
});

test('ambient reply targets keep mention order and deduplicate participant names', () => {
  const say = { id: 'act/9', kind: 'say', actor: 'Alice', body: 'a reply', mentions: ['Bob', 'Cara', 'BOB'], at: 0 };
  const opts = { now: 0, perception: 'presence' };
  const overlap = renderAmbientEventFacts(say, { ...opts, replyTo: 'bob' });
  assert.match(overlap.text, /\n  talked to @Bob and @Cara · a reply$/);
  const distinct = renderAmbientEventFacts({ ...say, replyTo: 'Dan' }, opts);
  assert.match(distinct.text, /\n  talked to @Bob and @Cara and @Dan · a reply$/);
  const self = renderAmbientEventFacts({ ...say, mentions: [], replyTo: 'ALICE' }, opts);
  assert.match(self.text, /\n  a reply$/);
});

test('active perceive calls explain the existing lease and point to replacement', () => {
  const output = renderWatchAlreadyActive({ name: 'codex-155777a843b6' });
  assert.match(output, /you are already perceiving/);
  assert.match(output, /active perceive is already running for @codex-155777a843b6/);
  assert.match(output, /· use perceive with wait and replace to take over$/);
});

test('quiet graduates with the idle length', () => {
  const idle = { name: 'Alice', status: 'idle', idleMs: 5 * 60_000 };
  assert.equal(renderWatchStatus({ ...idle, showPerceiveHint: false }), '○ dust settles on the flagstones — 5m of quiet');
  assert.match(renderWatchStatus(idle), /· perceive with wait to keep listening$/);
});

test('quorum and speaking caps point to done, but throttling reports the wait', () => {
  const capped = renderWatchStatus({ name: 'Alice', status: 'capped', ownActivityCount: 3, hardCap: 3 });
  assert.match(capped, /^✕ you’ve reached your speaking cap — 3\/3 spoken\n· use done to step out$/);
  assert.match(renderWatchStatus({ name: 'Alice', status: 'quorum' }), /· use done to step out$/);
  const throttled = renderFailureLines({ code: 'throttled', message: 'Alice is throttled', facts: { retryAfterMs: 60_000 } }).join('\n');
  assert.match(throttled, /✕ the square is packed — shoulder to shoulder/);
  assert.match(throttled, /· a lull opens in 1m/);
});

test('express style hints rotate deterministically every fifth say and across 20-minute gaps without linting asterisks', () => {
  const base = { now: 100_000, noAudience: false, mentionCount: 1, bodyLength: 20, recentCrowdMention: false, recentLongBody: false };
  assert.equal(expressHint({ ...base, ownActivityCount: 1 }), undefined);
  assert.equal(expressHint({ ...base, ownActivityCount: 2 }), undefined);
  const cadence = [5, 10, 15, 20].map((ownActivityCount) => expressHint({ ...base, ownActivityCount }));
  assert.ok(cadence.every((hint) => typeof hint === 'string' && hint.length > 0));
  assert.equal(new Set(cadence).size, 4);
  assert.equal(expressHint({ ...base, ownActivityCount: 25 }), cadence[0]);
  assert.ok(typeof expressHint({ ...base, ownActivityCount: 2, previousSayAt: 100_000 - 20 * 60_000 }) === 'string');
});

test('perceive hints stay quiet on the first ordinary message and rotate from 3, 8, 13, 18', () => {
  const base = { standingCount: 3, now: 100_000, hasCrowdMention: false, recentCrowdMention: false };
  assert.equal(perceiveHint({ ...base, perceivedBefore: 0, perceivedAfter: 1 }), undefined);
  assert.equal(perceiveHint({ ...base, perceivedBefore: 1, perceivedAfter: 2 }), undefined);
  const at3 = perceiveHint({ ...base, perceivedBefore: 2, perceivedAfter: 3 });
  const at8 = perceiveHint({ ...base, perceivedBefore: 7, perceivedAfter: 8 });
  const at13 = perceiveHint({ ...base, perceivedBefore: 12, perceivedAfter: 13 });
  assert.equal(new Set([at3, at8, at13]).size, 3);
  assert.equal(at13, 'reply to an activity (act/N) to answer its author directly');
  assert.equal(perceiveHint({ ...base, perceivedBefore: 3, perceivedAfter: 7 }), undefined);
  assert.equal(perceiveHint({ ...base, perceivedBefore: 12, perceivedAfter: 12 }), undefined);
});
