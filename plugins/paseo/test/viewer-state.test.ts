import assert from "node:assert/strict";
import test from "node:test";
import { isSquareOrigin } from "../shared/card-format.ts";
import { squareWorkspaceParamsSchema, type SquareActivity } from "../shared/viewer-rpc.ts";
import {
  appendLiveActivity,
  applySnapshot,
  buildViewerStream,
  computeKeyboardOverlap,
  formatDirectedReach,
  prependOlderPage,
  reconcileScrollEvent,
  reconcileScrollViewport,
  resolveFocusedKeyboardFrame,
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
    type: "snapshot", path: "/test.square", name: "test", participants: [], standingCount: 0, hardCap: null,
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
  assert.equal(formatDirectedReach({ mentions: [], reach: undefined }), undefined);
  assert.equal(formatDirectedReach({ mentions: ["alice", "@bo"] }), "→ @alice, @bo");
  assert.equal(formatDirectedReach({ mentions: [], reach: "bell" }), "bell");
});

test("buildViewerStream coalesces room transitions, groups rapid turns, and resolves reply previews", () => {
  const stream = buildViewerStream([
    { id: "act/1", actor: "builder", at: 1_000, kind: "join", mentions: [] },
    { id: "act/2", actor: "scout", at: 2_000, kind: "join", mentions: [] },
    { id: "act/3", actor: "scout", at: 3_000, kind: "listen", target: "rei", mentions: [] },
    { id: "act/4", actor: "rei", at: 10_000, kind: "say", body: "Fascia controls\napproved.", mentions: [] },
    { id: "act/5", actor: "builder", at: 20_000, kind: "say", body: "Answering rei", mentions: [], reply: "act/4" },
    { id: "act/6", actor: "builder", at: 30_000, kind: "say", body: "Room broadcast", mentions: [] },
    { id: "act/7", actor: "builder", at: 40_000, kind: "say", body: "Second broadcast", mentions: [] },
    { id: "act/8", actor: "builder", at: 50_000, kind: "say", body: "Unloaded reply", mentions: ["faye"], reply: "act/0" },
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
  assert.deepEqual(stream[5].replyPreview, { id: "act/0" });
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
