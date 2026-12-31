import assert from "node:assert/strict";
import test from "node:test";
import { isSquareOrigin } from "../shared/card-format.ts";
import { squareWorkspaceParamsSchema, type SquareActivity } from "../shared/viewer-rpc.ts";
import { appendLiveActivity, applySnapshot, formatActivityMeta, prependOlderPage } from "../shared/viewer-state.ts";

const say: SquareActivity = { id: "act/2", actor: "rei", at: 2, kind: "say", body: "hello", mentions: [] };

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
  const live = appendLiveActivity(initial, { ...say, id: "act/4", at: 4 });
  const merged = prependOlderPage(live, {
    activities: [{ ...say, id: "act/1", at: 1 }, say], totalMatches: 2, hasMore: false, oldestId: "act/1",
  });
  assert.deepEqual(merged.activities.map(row => row.id), ["act/1", "act/2", "act/4"]);
  assert.equal(merged.totalMatches, 3);
  assert.equal(merged.oldestId, "act/1");
  assert.equal(merged.hasMore, false);
  assert.equal(initial.activities.length, 1);
});

test("the guide reflects landed mentions, replies and historical bells, never body text", () => {
  assert.deepEqual(formatActivityMeta({ ...say, body: "@alice" }), { label: undefined, direct: false });
  assert.deepEqual(formatActivityMeta({ ...say, mentions: ["alice", "bo"], reply: "act/1" }), {
    label: "→ @alice, @bo · reply → act/1", direct: true,
  });
  assert.deepEqual(formatActivityMeta({ ...say, reach: "bell" }), { label: "bell", direct: true });
});
