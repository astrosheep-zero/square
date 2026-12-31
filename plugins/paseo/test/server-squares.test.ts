import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { Square } from "@astrosheep/square";
import { listWorkspaceSquares, loadOlderHistory, resolveSquarePath, watchSquare } from "../server/squares.ts";
import { squaresWatchSub, type WatchEvent } from "../shared/viewer-rpc.ts";

// The test runner isolates this file in a process. Both the writer and the
// observer (including discover/status) must resolve the disposable ledger.
const root = mkdtempSync(join(tmpdir(), "paseo-squares-"));
const ledgerLocation = join(root, "delivery.sqlite");
process.env.SQUARE_HOST_LEDGER_ROOT = root;
process.env.SQUARE_DELIVERY = ledgerLocation;
after(() => rmSync(root, { recursive: true, force: true }));

test("display paths expand on the host and relative paths follow the agent cwd", () => {
  assert.equal(resolveSquarePath("~"), homedir());
  assert.equal(resolveSquarePath("~/main.square", root), join(homedir(), "main.square"));
  assert.equal(resolveSquarePath("../main.square", join(root, "work")), join(root, "main.square"));
});

test("discovery lists local squares newest first; history pages do not consume directed activity", async t => {
  const cwd = mkdtempSync(join(root, "project-"));
  const path = join(cwd, ".square", "studio.square");
  const old = join(cwd, ".square", "archive.square");
  await (await Square.build({ path: old, markdown: "Old", ledgerLocation })).close();
  utimesSync(old, 1, 1);
  const square = await Square.build({ path, markdown: "Studio", ledgerLocation });
  t.after(() => square.close());
  const { participant: rei } = await square.join("rei", { owner: "test:rei" });
  const { participant: bo } = await square.join("bo", { owner: "test:bo" });
  const sent = await rei.express("@bo " + "a".repeat(1100));
  const { items } = await listWorkspaceSquares({ cwd });
  assert.deepEqual(items.map(item => item.path), [path, old]);
  assert.equal(items[0].name, "studio");
  assert.equal(items[0].displayPath, join(".square", "studio.square"));
  const latest = await loadOlderHistory({ cwd, path: items[0].displayPath, limit: 1 });
  assert.equal(latest.activities[0].body, sent.activity.body);
  assert.equal(latest.oldestId, sent.activity.id);
  assert.equal(latest.hasMore, true);
  const older = await loadOlderHistory({ path, before: latest.oldestId });
  assert.deepEqual(older.activities.map(row => row.actor), ["rei", "bo"]);
  assert.equal(older.hasMore, false);
  assert.deepEqual((await bo.pending()).activities.map(row => row.id), [sent.activity.id]);
});

test("watch spans snapshot and stream, refreshes presence and shuts down on abort", { timeout: 10_000 }, async t => {
  const path = join(root, "external.square");
  const square = await Square.build({ path, markdown: "Watch", hardCap: 12, ledgerLocation });
  t.after(() => square.close());
  const { participant: rei } = await square.join("rei", { owner: "test:observer-rei" });
  const controller = new AbortController();
  const events = new EventEmitter();
  const queue = on(events, "push", { signal: t.signal });
  const next = async (): Promise<WatchEvent> => (await queue.next()).value[0];
  const cleanup = await watchSquare({ path, limit: 1 }, {
    signal: controller.signal,
    async push(event) {
      events.emit("push", squaresWatchSub.event.parse(event));
      // Land a say before the snapshot push completes, not after the stream is ready.
      if (event.type === "snapshot") await rei.express("between reads");
    },
  });
  try {
    const initial = await next();
    assert.equal(initial.type, "snapshot");
    assert.equal(initial.hardCap, 12);
    assert.equal(initial.activities[0].kind, "join");
    const say = await next();
    assert.equal(say.type, "activity");
    assert.equal(say.activity.body, "between reads");
    const { participant: bo } = await square.join("bo", { owner: "test:observer-bo" });
    for (const [kind, count] of [["join", 2], ["done", 1]] as const) {
      if (kind === "done") await bo.done();
      const change = await next();
      assert.equal(change.type, "activity");
      assert.equal(change.activity.kind, kind);
      const status = await next();
      assert.equal(status.type, "status");
      assert.equal(status.standingCount, count);
      assert.equal(status.participants.find(p => p.name === "bo")?.presence, kind === "done" ? "done" : "active");
    }
  } finally {
    controller.abort();
    await cleanup();
    await queue.return?.();
  }
});

test("a missing or invalid file refuses setup with an ordinary readable error", async () => {
  const path = join(root, "invalid.square");
  const watch = () => watchSquare({ path }, { signal: new AbortController().signal, async push() { assert.fail(); } });
  await assert.rejects(watch, { name: "Error", message: /unavailable/i });
  writeFileSync(path, "not a square");
  await assert.rejects(watch, { name: "Error", message: /invalid square/i });
  await assert.rejects(loadOlderHistory({ path }), { name: "Error", message: /invalid square/i });
});
