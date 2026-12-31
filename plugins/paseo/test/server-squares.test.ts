import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { localUserOwner, Square, type ActivityId } from "@astrosheep/square";
import {
  leaveSquareAsHuman,
  listWorkspaceSquares,
  loadOlderHistory,
  resolveSquarePath,
  sendSquareMessage,
  watchSquare,
} from "../server/squares.ts";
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
    assert.equal(initial.humanStanding, false);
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

test("human composer sends with force, drains unread, marks live replies read when standing, and leaves cleanly", { timeout: 10_000 }, async t => {
  const path = join(root, "human-chat.square");
  const square = await Square.build({ path, markdown: "Human chat", ledgerLocation });
  t.after(() => square.close());
  const { participant: rei } = await square.join("rei", { owner: "test:rei-chat" });

  await assert.rejects(sendSquareMessage({ path, body: "   " }), { message: /blank/i });
  assert.equal((await square.status()).standingCount, 1, "blank send never joins");

  const first = await sendSquareMessage({ path, body: "@rei check heel seat" });
  assert.equal(first.activity.actor, "human");
  assert.deepEqual(first.activity.mentions, ["rei"]);
  assert.equal(first.standingCount, 2);
  assert.equal(first.consumed, 0);
  assert.deepEqual((await rei.pending()).activities.map(a => a.id), [first.activity.id]);

  // @rei replies directly to @human; sending again forces through and drains @human's unread.
  const reiReply = await rei.express("@human clearance is 0.34mm", { reply: first.activity.id as ActivityId, force: true });
  const humanOwner = localUserOwner();
  const humanSeat = await square.participant("human", { owner: humanOwner });
  assert.deepEqual((await humanSeat.pending()).activities.map(a => a.id), [reiReply.activity.id]);

  const second = await sendSquareMessage({ path, body: "@rei looks good", reply: reiReply.activity.id });
  assert.equal(second.activity.reply, reiReply.activity.id);
  assert.equal(second.consumed, 1);
  assert.deepEqual((await humanSeat.pending()).activities, []);

  // While @human is standing with the viewer open, incoming speech to @human is also marked read.
  const controller = new AbortController();
  const events = new EventEmitter();
  const queue = on(events, "push", { signal: t.signal });
  const next = async (): Promise<WatchEvent> => (await queue.next()).value[0];
  const cleanup = await watchSquare({ path }, {
    signal: controller.signal,
    async push(event) {
      events.emit("push", squaresWatchSub.event.parse(event));
    },
  });
  try {
    const snapshot = await next();
    assert.equal(snapshot.type, "snapshot");
    assert.equal(snapshot.humanStanding, true);
    await rei.express("@human locking mesh now", { force: true });
    assert.equal((await next()).type, "activity");
    // Wait briefly for post-push drain to settle.
    for (let i = 0; i < 20 && (await humanSeat.pending()).activities.length > 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.deepEqual((await humanSeat.pending()).activities, []);
  } finally {
    controller.abort();
    await cleanup();
    await queue.return?.();
  }

  const left = await leaveSquareAsHuman({ path });
  assert.equal(left.left, true);
  assert.equal(left.standingCount, 1);
  assert.equal((await leaveSquareAsHuman({ path })).left, false);
});
