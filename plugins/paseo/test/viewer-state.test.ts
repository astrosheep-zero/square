import assert from "node:assert/strict";
import test from "node:test";
import { isSquareOrigin } from "../shared/card-format.ts";
import { squareWorkspaceParamsSchema, type SquareActivity } from "../shared/viewer-rpc.ts";
import {
  appendLiveActivity,
  applySnapshot,
  buildViewerStream,
  formatDirectedReach,
  prependOlderPage,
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
