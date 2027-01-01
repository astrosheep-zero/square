import { renderPerceiveTool } from '../dist/surfaces/perceive-presentation.js';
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
  const full = renderAmbientEventFacts(say, { now: 1000, perception: 'full' });
  const presence = renderAmbientEventFacts(say, { now: 1000, perception: 'presence' });
  const header = '● @Alice ↩ act/3 → @Bob · act/9 · just now';
  assert.equal(full.text, `${header}\n  first line\n  second line`);
  assert.equal(presence.text, `${header}\n  first line second line`);
  assert.equal(presence.bodyClipped, false);
  const bellReply = renderAmbientEventFacts({ ...say, mentions: [], reach: 'bell', replyTo: 'Bob' }, { now: 1000, perception: 'presence' });
  assert.equal(bellReply.row.label, '↩ @Bob act/3 · bell');
  assert.match(bellReply.text, /^● @Alice ↩ @Bob act\/3 · bell · act\/9 · /);
  assert.match(renderPresenceAnchor(['Alice', 'Bob']), /→ @Alice, @Bob heard up to here/);
});

test('ambient presence clips compact Unicode text and identifies structured activity', () => {
  const say = { id: 'act/9', kind: 'say', actor: 'Alice', body: `  ${'🟦'.repeat(100)}\n tail `, mentions: [], at: 0 };
  const ambient = (event) => renderAmbientEventFacts(event, { now: 1000, preview: 200, perception: 'presence' });
  const preview = ambient(say);
  assert.equal(preview.bodyClipped, true);
  assert.equal(preview.text.split('\n')[1], `  ${'🟦'.repeat(100)}…`);
  const structured = ambient({ ...say, body: ' ', metadata: { signal: true }, mentions: ['Bob'] });
  assert.equal(structured.text, '● @Alice → @Bob · act/9 · just now\n  (structured activity)');
  assert.equal(structured.bodyClipped, false);
});

test('addressing caps distinct mentions after excluding the speaker and reply author', () => {
  const targets = Array.from({ length: 11 }, (_, i) => `peer-${i}`);
  const say = { id: 'act/9', kind: 'say', actor: 'Alice', reply: 'act/3', replyTo: 'Bob', body: 'a reply',
    mentions: ['ALICE', 'bob', targets[0].toUpperCase(), ...targets], at: 0 };
  const event = renderAmbientEventFacts(say, { now: 120_000, perception: 'presence' });
  const label = `↩ @Bob act/3 → @PEER-0 ${targets.slice(1, 10).map(name => `@${name}`).join(' ')} +1 others`;
  assert.equal(event.row.label, label);
  assert.equal(event.text, `● @Alice ${label} · act/9 · 2m ago\n  a reply`);
});

const emptyPerceive = { location: 'voice.square', participant: 'Alice', now: 300_000, standingCount: 2,
  activities: [], remaining: 0, ownActivityCount: 0 };

test('active perceive calls explain the existing lease and point to replacement', () => {
  const { text: output } = renderPerceiveTool({ ...emptyPerceive, participant: 'codex-155777a843b6', reason: 'already-active' });
  assert.match(output, /you are already perceiving/);
  assert.match(output, /active perceive is already running for @codex-155777a843b6/);
  assert.match(output, /· use perceive with wait and replace to take over\n$/);
});

test('quiet graduates with the idle length', () => {
  const idle = { ...emptyPerceive, reason: 'idle' };
  assert.match(renderPerceiveTool(idle, { wait: '5m' }).text, /\n\n○ dust settles on the flagstones — 5m of quiet\n$/);
});

test('quorum points to done, but throttling reports the wait', () => {
  assert.match(renderPerceiveTool({ ...emptyPerceive, reason: 'quorum' }).text, /· use done to step out\n$/);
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
