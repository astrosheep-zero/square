import assert from "node:assert/strict";
import test from "node:test";
import { isSquareOrigin } from "../shared/card-format.ts";
import { squareActivitySchema, squareWorkspaceParamsSchema, type SquareActivity } from "../shared/viewer-rpc.ts";
import {
  appendLiveActivity,
  applyMentionCompletion,
  applySnapshot,
  buildViewerStream,
  computeKeyboardOverlap,
  draftHasStandingMention,
  findActiveMention,
  formatDirectedReach,
  inferCursorAfterEdit,
  prependOlderPage,
  rankMentionCandidates,
  reconcileScrollEvent,
  reconcileScrollViewport,
  resolveFocusedKeyboardFrame,
  viewerPresence,
} from "../shared/viewer-state.ts";

const say: SquareActivity = { id: "act/2", actor: "rei", at: 1_000, kind: "say", body: "hello", mentions: [] };

test("only square file origins offer a jump, and the panel can also launch without a target", () => {
  assert.ok(isSquareOrigin("  ~/projects/.square/Main.SQUARE  "));
  assert.ok(!isSquareOrigin("jobs"));
  assert.ok(!isSquareOrigin(".square/main.square.bak"));
  assert.deepEqual(squareWorkspaceParamsSchema.parse({}), {});
});

test("a snapshot, overlapping stream and older page retain one chronological copy and the live total", () => {
  const initial = applySnapshot({
    type: "snapshot", path: "/test.square", name: "test", context: [], participants: [], standingCount: 0,
    hereCount: 0, lingeringCount: 0, awayCount: 0,
    activities: [say], totalMatches: 2, hasMore: true, oldestId: say.id,
  });
  assert.equal(appendLiveActivity(initial, { ...say }), initial);
  const live = appendLiveActivity(initial, { ...say, id: "act/4", at: 4_000 });
  const merged = prependOlderPage(live, {
    activities: [{ ...say, id: "act/1", at: 500 }, say], totalMatches: 2, hasMore: false, oldestId: "act/1",
  });
  assert.deepEqual(merged.activities.map(row => row.id), ["act/1", "act/2", "act/4"]);
  assert.equal(merged.totalMatches, 3);
  assert.equal(merged.oldestId, "act/1");
  assert.equal(merged.hasMore, false);
  assert.equal(initial.activities.length, 1);
});

test("directed reach reflects landed mentions and historical bells, never body text", () => {
  assert.equal(formatDirectedReach(say), undefined);
  assert.equal(formatDirectedReach({ ...say, mentions: ["REI", "alice", "@bo", "ALICE", "@Faye"], replyTo: "BO" }), "→ @alice, @Faye");
  assert.equal(formatDirectedReach({ ...say, reach: "bell" }), "bell");
});

test("buildViewerStream coalesces room transitions, groups rapid turns, and resolves reply previews", () => {
  const stream = buildViewerStream([
    { id: "act/1", actor: "builder", at: 1_000, kind: "join", mentions: [] },
    { id: "act/2", actor: "scout", at: 2_000, kind: "join", mentions: [] },
    { id: "act/3", actor: "scout", at: 3_000, kind: "listen", target: "rei", mentions: [] },
    { id: "act/4", actor: "rei", at: 10_000, kind: "say", body: "Fascia controls\napproved.", mentions: [] },
    { id: "act/5", actor: "builder", at: 20_000, kind: "say", body: "Answering rei", mentions: ["REI"], reply: "act/4" },
    { id: "act/6", actor: "builder", at: 30_000, kind: "say", body: "Room broadcast", mentions: [] },
    { id: "act/7", actor: "builder", at: 40_000, kind: "say", body: "Second broadcast", mentions: [] },
    squareActivitySchema.parse({ id: "act/8", actor: "builder", at: 50_000, kind: "say", body: "Unloaded reply",
      mentions: ["SCOUT", "faye", "FAYE"], reply: "act/0", replyTo: "scout" }),
  ]);

  assert.equal(stream.length, 6);
  assert.deepEqual(stream[0], {
    type: "transition",
    key: "act/1",
    ids: ["act/1", "act/2", "act/3"],
    at: 3_000,
    text: "@builder, @scout stepped into the square · @scout turned toward @rei",
  });

  assert.equal(stream[1]?.type, "turn");
  assert.equal(stream[1].continuation, false);

  assert.equal(stream[2]?.type, "turn");
  assert.equal(stream[2].continuation, false);
  assert.equal(stream[2].directedTo, undefined);
  assert.deepEqual(stream[2].replyPreview, {
    id: "act/4",
    author: "@rei",
    snippet: "Fascia controls approved.",
  });

  // A follow-up after a replied turn has a different audience and must not group under the reply.
  assert.equal(stream[3]?.type, "turn");
  assert.equal(stream[3].continuation, false);

  // Two un-replied broadcasts with identical audience within 3m group cleanly.
  assert.equal(stream[4]?.type, "turn");
  assert.equal(stream[4].continuation, true);

  // Answering an activity breaks continuation and preserves unloaded reply IDs for backward seek.
  assert.equal(stream[5]?.type, "turn");
  assert.equal(stream[5].continuation, false);
  assert.equal(stream[5].directedTo, "→ @faye");
  assert.deepEqual(stream[5].replyPreview, { id: "act/0", author: "@scout" });
});

test("computeKeyboardOverlap measures exact inset across iOS sheets, full tabs, hides, and Android resize", () => {
  // iOS sheet inside SheetBottomInset (34pt safe area below root -> bottom at 818, keyboard top at 516).
  assert.equal(computeKeyboardOverlap({ y: 124, height: 694 }, { screenY: 516, height: 336 }), 302);
  // Full-screen tab reaching screen bottom (852) lifts the full keyboard height.
  assert.equal(computeKeyboardOverlap({ y: 98, height: 754 }, { screenY: 516, height: 336 }), 336);
  // iOS hide frame reports keyboard top at/below bottom of screen even while height remains 336.
  assert.equal(computeKeyboardOverlap({ y: 124, height: 694 }, { screenY: 852, height: 336 }), 0);
  // Android adjustResize already shrank the container down to keyboard top -> zero double lift.
  assert.equal(computeKeyboardOverlap({ y: 0, height: 407 }, { screenY: 407, height: 260 }), 0);
  // Fallback when window geometry or screenY is unavailable.
  assert.equal(computeKeyboardOverlap(null, { screenY: 516, height: 335.6 }), 336);
  assert.equal(computeKeyboardOverlap({ y: 124, height: 694 }, { screenY: 0, height: 280 }), 280);
  // No keyboard / zero height -> zero inset.
  assert.equal(computeKeyboardOverlap({ y: 124, height: 694 }, null), 0);
  assert.equal(computeKeyboardOverlap({ y: 124, height: 694 }, { screenY: 516, height: 0 }), 0);
});

test("resolveFocusedKeyboardFrame treats observed hide as authoritative over stale Keyboard.metrics()", () => {
  const staleMetrics = () => ({ screenY: 516, height: 336 });
  // Before any keyboard event has been observed, focus may seed from an already-open keyboard.
  assert.deepEqual(resolveFocusedKeyboardFrame({ status: "unknown" }, staleMetrics), { screenY: 516, height: 336 });
  // Once a hide event has been observed (e.g. between keyboardWillHide and keyboardDidHide),
  // stale Keyboard.metrics() must not bounce the composer back up.
  assert.equal(resolveFocusedKeyboardFrame({ status: "hidden" }, staleMetrics), null);
  // An observed shown frame wins over metrics.
  assert.deepEqual(
    resolveFocusedKeyboardFrame({ status: "shown", frame: { screenY: 474, height: 378 } }, staleMetrics),
    { screenY: 474, height: 378 },
  );
});

test("reconcileScrollViewport and reconcileScrollEvent preserve bottom pin on native shrink without false repins", () => {
  // Layout-first: onLayout shrinks overflowing viewport 600 -> 298, stale onScroll arrives before scrollToEnd lands.
  const layoutFirst = { pinned: true, viewportHeight: 600, repinning: false };
  assert.equal(reconcileScrollViewport(layoutFirst, 298, 2000, false), true);
  assert.equal(layoutFirst.repinning, true);
  // Stale scroll at old offset (1400) while contentHeight is 2000 must NOT clear pinned.
  assert.deepEqual(
    reconcileScrollEvent(layoutFirst, { offsetY: 1400, contentHeight: 2000, viewportHeight: 298 }, false),
    { scrollToEnd: false, pinned: true },
  );
  assert.equal(layoutFirst.pinned, true);
  // Once scrollToEnd lands at bottom (offset 1702), repinning clears and manual scroll up can unpin.
  assert.deepEqual(
    reconcileScrollEvent(layoutFirst, { offsetY: 1702, contentHeight: 2000, viewportHeight: 298 }, false),
    { scrollToEnd: false, pinned: true },
  );
  assert.equal(layoutFirst.repinning, false);
  assert.deepEqual(
    reconcileScrollEvent(layoutFirst, { offsetY: 1200, contentHeight: 2000, viewportHeight: 298 }, false),
    { scrollToEnd: false, pinned: false },
  );

  // Scroll-first: onScroll reports shrunk viewport 298 before onLayout runs.
  const scrollFirst = { pinned: true, viewportHeight: 600, repinning: false };
  assert.deepEqual(
    reconcileScrollEvent(scrollFirst, { offsetY: 1400, contentHeight: 2000, viewportHeight: 298 }, false),
    { scrollToEnd: true, pinned: true },
  );
  // Subsequent onLayout with the same height does not trigger a duplicate scroll.
  assert.equal(reconcileScrollViewport(scrollFirst, 298, 2000, false), false);
  assert.equal(scrollFirst.pinned, true);

  // Viewport growth (keyboard close) or already-at-bottom scroll must settle immediately without arming repinning.
  const growth = { pinned: true, viewportHeight: 298, repinning: false };
  assert.equal(reconcileScrollViewport(growth, 600, 2000, false), false);
  assert.equal(growth.repinning, false);
  assert.deepEqual(
    reconcileScrollEvent(growth, { offsetY: 1400, contentHeight: 2000, viewportHeight: 600 }, false),
    { scrollToEnd: false, pinned: true },
  );
  assert.equal(growth.repinning, false);
  // Immediately scrolling away afterwards unpins cleanly.
  assert.deepEqual(
    reconcileScrollEvent(growth, { offsetY: 900, contentHeight: 2000, viewportHeight: 600 }, false),
    { scrollToEnd: false, pinned: false },
  );

  // Short transcript that fits inside the shrunk viewport does not arm a no-op scrollToEnd.
  const shortContent = { pinned: true, viewportHeight: 600, repinning: false };
  assert.equal(reconcileScrollViewport(shortContent, 298, 240, false), false);
  assert.equal(shortContent.repinning, false);
});

test("findActiveMention matches Square boundary rules across CJK, emails, URLs, punctuation, and backticks", () => {
  assert.deepEqual(findActiveMention("@", 1), { start: 0, end: 1, query: "" });
  assert.deepEqual(findActiveMention("hi @fl", 6), { start: 3, end: 6, query: "fl" });
  // CJK adjacency stays triggerable, matching core/mention-parse.ts.
  assert.deepEqual(findActiveMention("告诉@fl", 5), { start: 2, end: 5, query: "fl" });
  // Mid-sentence cursor before trailing text.
  assert.deepEqual(findActiveMention("hey @re check this", 7), { start: 4, end: 7, query: "re" });
  // Boundary blockers: emails, URLs, identifier prefixes, and double @ never trigger.
  assert.equal(findActiveMention("user@host", 9), null);
  assert.equal(findActiveMention("https://x.com/@user", 19), null);
  assert.equal(findActiveMention("foo_@bar", 8), null);
  assert.equal(findActiveMention("@@", 2), null);
  // Spaces or sentence punctuation close the active mention trigger.
  assert.equal(findActiveMention("@rei ", 5), null);
  assert.equal(findActiveMention("@rei,", 5), null);
  assert.equal(findActiveMention("@rei。", 5), null);
  // Backtick code spans (both unclosed while typing and closed) and fenced blocks suppress triggers.
  assert.equal(findActiveMention("`@fl", 4), null);
  assert.equal(findActiveMention("`@fl`", 4), null);
  assert.deepEqual(findActiveMention("`code` @fl", 10), { start: 7, end: 10, query: "fl" });
  assert.equal(findActiveMention("```py\n@app", 10), null);
  assert.deepEqual(findActiveMention("```py\n@app\n```\n@rei", 19), { start: 15, end: 19, query: "rei" });
});

test("the draft cue detects standing non-human mentions at Square boundaries outside code", () => {
  const standing = ["al", "Rei", "team/desk", "🧑‍🔧", "小舟", "human"];
  for (const draft of [
    "@al", "Hi, (@REI)!", "*waves to @al*", "@al—ready?", "@al…", "@al\nReady?",
    "告诉@rei这个", "你好@小舟。", "@TEAM/desk!", "@🧑‍🔧：help",
    "`@al` but @rei!", "```txt\n@al\n```\n@rei",
  ]) assert.equal(draftHasStandingMention(draft, standing), true, draft);
  for (const draft of [
    "plain text", "@", "@alice", "@al2", "@al-other", "@al_other", "@al/desk", "@team", "@team/desktop",
    "@ghost @HUMAN", "user@rei", "https://x.com/@rei", "snake_@rei", "@@al",
    "`@al`", "``code ` @rei``", "```txt\n@al\n```",
  ]) assert.equal(draftHasStandingMention(draft, standing), false, draft);
  assert.equal(draftHasStandingMention("@rei", []), false);
});

test("the reach cue follows landing, not autocomplete, for unmatched runs and slash segments", () => {
  const literal = "Use a literal ` then @rei";
  assert.equal(findActiveMention(literal, literal.length), null);
  for (const draft of [
    literal, "```txt\n@rei", "@rei/", "@rei//x", "@rei/ x", "@rei/。",
    "@rei/©", "@rei/🇺", "@rei/🇽🇽", "@rei/#", "@rei/\uFE0F", "@rei/\u{E0100}",
  ]) assert.equal(draftHasStandingMention(draft, ["rei"]), true, draft);
  for (const draft of [
    "`@rei`", "a literal ` then ``@rei``", "@rei/sub", "@rei/你", "@rei/2", "@rei/_", "@rei/-",
    "@rei/\u0301", "@rei/😺", "@rei/✌🏻", "@rei/#️⃣", "@rei/🇺🇸",
  ]) assert.equal(draftHasStandingMention(draft, ["rei"]), false, draft);
  assert.equal(draftHasStandingMention("@rei/sub", ["rei", "rei/sub"]), true);
});

test("the header shows only here participants and the drawer opens for idle or away seats alone", () => {
  const live = { name: "rei", presence: "active" as const };
  const watching = { name: "bo", presence: "watching" as const };
  const idle = { name: "aoi", presence: "lingering" as const };
  const away = { name: "mio", presence: "away" as const };
  const status = { participants: [], hereCount: 0, lingeringCount: 0, awayCount: 0 };
  const roster = viewerPresence({
    participants: [idle, watching, { name: "sol", presence: "done" }, away, live],
    hereCount: 2, lingeringCount: 1, awayCount: 1,
  }, false);
  assert.deepEqual(roster, {
    activeHere: [watching, live], lingering: [idle], away: [away], departed: ["sol"],
    summary: "2 here · 1 idle · 1 away", hasDrawerInfo: true,
  });
  const idleOnly = viewerPresence({ ...status, participants: [idle], lingeringCount: 1 }, false);
  assert.equal(idleOnly.summary, "0 here · 1 idle");
  assert.deepEqual(idleOnly.activeHere, []);
  assert.equal(idleOnly.hasDrawerInfo, true);
  assert.equal(viewerPresence({ ...status, participants: [away], awayCount: 1 }, false).hasDrawerInfo, true);
  assert.equal(viewerPresence({ ...status, participants: [live], hereCount: 1 }, false).hasDrawerInfo, false);
});

test("rankMentionCandidates ranks match quality first, then here > idle > away", () => {
  const roster = [
    { name: "human", presence: "active" as const },
    { name: "ghost", presence: "done" as const },
    { name: "lead", presence: "away" as const },
    { name: "fleet-desk", presence: "active" as const },
    { name: "a/desk", presence: "lingering" as const },
    { name: "desk-away", presence: "away" as const },
    { name: "team/desk", presence: "watching" as const },
    { name: "re-desker", presence: "away" as const },
    { name: "prodesk", presence: "active" as const },
    { name: "desktop", presence: "active" as const },
  ];

  // Empty query shows all standing non-human seats grouped by presence.
  assert.deepEqual(
    rankMentionCandidates(roster, "").map(c => c.name),
    ["desktop", "fleet-desk", "prodesk", "team/desk", "a/desk", "desk-away", "lead", "re-desker"],
  );

  assert.deepEqual(rankMentionCandidates(roster, "desk"), [
    { name: "desktop", presence: "active", matchRange: [0, 4] },
    { name: "desk-away", presence: "away", matchRange: [0, 4] },
    { name: "fleet-desk", presence: "active", matchRange: [6, 10] },
    { name: "team/desk", presence: "watching", matchRange: [5, 9] },
    { name: "a/desk", presence: "lingering", matchRange: [2, 6] },
    { name: "re-desker", presence: "away", matchRange: [3, 7] },
    { name: "prodesk", presence: "active", matchRange: [3, 7] },
  ]);
});

test("applyMentionCompletion and inferCursorAfterEdit handle end-of-draft and mid-sentence edits cleanly", () => {
  // End-of-draft adds trailing space.
  assert.deepEqual(
    applyMentionCompletion("hi @fl", { start: 3, end: 6, query: "fl" }, "fleet-desk"),
    { text: "hi @fleet-desk ", cursor: 15 },
  );
  // Mid-sentence before existing ASCII or CJK ideographic space reuses that space without doubling.
  assert.deepEqual(
    applyMentionCompletion("hi @fl check", { start: 3, end: 6, query: "fl" }, "fleet-desk"),
    { text: "hi @fleet-desk check", cursor: 15 },
  );
  assert.deepEqual(
    applyMentionCompletion("@rei\u3000你好", { start: 0, end: 4, query: "rei" }, "rei"),
    { text: "@rei\u3000你好", cursor: 5 },
  );
  assert.deepEqual(
    applyMentionCompletion("@rei ", { start: 0, end: 4, query: "rei" }, "rei"),
    { text: "@rei ", cursor: 5 },
  );
  // Mid-sentence before CJK or newline inserts a trailing space on the same line.
  assert.deepEqual(
    applyMentionCompletion("告诉@fl这个", { start: 2, end: 5, query: "fl" }, "fleet-desk"),
    { text: "告诉@fleet-desk 这个", cursor: 14 },
  );
  assert.deepEqual(
    applyMentionCompletion("hi @fl\nline2", { start: 3, end: 6, query: "fl" }, "fleet-desk"),
    { text: "hi @fleet-desk \nline2", cursor: 15 },
  );

  // Synchronous cursor inference across append, mid-insert, duplicate-char insert, backspace, and forward-delete.
  assert.equal(inferCursorAfterEdit("hi ", "hi @", 3), 4);
  assert.equal(inferCursorAfterEdit("hi world", "hi @rworld", 3), 5);
  assert.equal(inferCursorAfterEdit("@aa", "@aaa", 2), 3);
  assert.equal(inferCursorAfterEdit("@aaa", "@aa", 4), 3);
  // Ambiguous duplicate-character delete keeps fallbackCursor so forward-delete stays exact when RN suppresses selection change.
  assert.equal(inferCursorAfterEdit("@rei  x", "@rei x", 5), 5);
  assert.equal(inferCursorAfterEdit("@aaa", "@aa", 2), 2);
  // Unambiguous mid-string backspace and forward-delete resolve immediately.
  assert.equal(inferCursorAfterEdit("hi @re world", "hi @r world", 6), 5);
  assert.equal(inferCursorAfterEdit("hi @re world", "hi @reworld", 6), 6);
});
