import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter, on } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { localUserOwner, Square, type ActivityId } from "@astrosheep/square";
import { DeliveryLedger } from "@astrosheep/square/delivery-ledger";
import {
  leaveSquareAsHuman,
  listWorkspaceSquares,
  loadOlderHistory,
  resolveSquarePath,
  sendSquareMessage,
  watchSquare,
  watchWorkspaceSquares,
} from "../server/squares.ts";
import { squaresHistoryRpc, squaresWatchListSub, squaresWatchSub, type ListEvent, type WatchEvent } from "../shared/viewer-rpc.ts";
import { viewerPresence } from "../shared/viewer-state.ts";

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

test("history filters by text, regex, id and speaker without consuming or breaking pagination", async t => {
  const path = join(root, "search.square");
  const square = await Square.build({ path, markdown: "Search", ledgerLocation });
  t.after(() => square.close());
  const { participant: rei } = await square.join("rei", { owner: "test:search-rei" });
  const { participant: bo } = await square.join("bo", { owner: "test:search-bo" });
  await bo.express("mineral quartz");
  const older = await rei.express("@bo mineral slate");
  const latest = await rei.express("mineral basalt");
  await rei.express("unrelated");

  const query = async (filters: Omit<Parameters<typeof loadOlderHistory>[0], "path">) =>
    squaresHistoryRpc.output.parse(await loadOlderHistory(squaresHistoryRpc.input.parse({ path, ...filters })));
  assert.equal((await query({ search: "MINERAL" })).totalMatches, 3);
  assert.deepEqual((await query({ search: latest.activity.id })).activities.map(row => row.id), [latest.activity.id]);
  const speaker = await query({ from: ["bo"] });
  assert.ok(speaker.activities.some(row => row.body === "mineral quartz"));
  assert.ok(speaker.activities.every(row => row.actor === "bo"));

  const filters = { search: "/mineral (slate|basalt)/", from: ["rei"], limit: 1 };
  const first = await query(filters);
  assert.deepEqual(first.activities.map(row => row.id), [latest.activity.id]);
  assert.equal(first.totalMatches, 2);
  assert.equal(first.hasMore, true);
  const previous = await query({ ...filters, before: first.oldestId });
  assert.deepEqual(previous.activities.map(row => row.id), [older.activity.id]);
  assert.equal(previous.hasMore, false);
  await assert.rejects(query({ search: "/[/" }), { name: "Error", message: /valid search text or a \/regular expression\// });
  assert.deepEqual((await bo.pending()).activities.map(row => row.id), [older.activity.id]);
});

test("watch spans snapshot and stream, refreshes presence and shuts down on abort", { timeout: 10_000 }, async t => {
  const path = join(root, "external.square");
  const context = ["# Watch", "", "**Stay close.**"];
  const square = await Square.build({ path, markdown: context.join("\n"), hardCap: 12, ledgerLocation });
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
    assert.deepEqual(initial.context, context);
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

test("streamed presence puts only here seats in the header and promotes an idle speaker", { timeout: 10_000 }, async t => {
  const path = join(root, "presence.square");
  let now = Date.now() - 31 * 60_000;
  const square = await Square.build({ path, markdown: "Presence", ledgerLocation, clock: () => now });
  const ledger = await DeliveryLedger.open({ location: ledgerLocation });
  t.after(async () => { await square.close(); await ledger.close(); });
  const { participant: idle } = await square.join("aoi", { owner: "test:idle" });
  now = Date.now();
  const { participant: here } = await square.join("rei", { owner: "test:here" });
  await square.join("mio", { owner: "test:away" });
  const session = await ledger.session("test:away");
  assert.ok(session);
  assert.equal(await ledger.detach({ owner: "test:away", generation: session.generation }), true);

  const events = new EventEmitter();
  const queue = on(events, "push", { signal: t.signal });
  const next = async (): Promise<WatchEvent> => (await queue.next()).value[0];
  const cleanup = await watchSquare({ path }, {
    signal: t.signal,
    async push(event) { events.emit("push", squaresWatchSub.event.parse(event)); },
  });
  try {
    const initial = await next();
    assert.equal(initial.type, "snapshot");
    assert.equal(initial.standingCount, 3);
    const roster = viewerPresence(initial, false);
    assert.equal(roster.summary, "1 here · 1 idle · 1 away");
    assert.deepEqual(roster.activeHere.map(p => p.name), ["rei"]);
    assert.deepEqual(roster.lingering.map(p => p.name), ["aoi"]);
    assert.deepEqual(roster.away.map(p => p.name), ["mio"]);
    assert.equal(roster.hasDrawerInfo, true);

    await idle.express("back now");
    assert.equal((await next()).type, "activity");
    const status = await next();
    assert.equal(status.type, "status");
    const promoted = viewerPresence(status, false);
    assert.equal(promoted.summary, "2 here · 1 away");
    assert.deepEqual(promoted.activeHere.map(p => p.name).sort(), ["aoi", "rei"]);
    assert.deepEqual(promoted.lingering, []);

    // Already-here speech, even with a different roster order, adds no status event.
    now += 1;
    await here.express("welcome back");
    assert.equal((await next()).type, "activity");
    const again = await here.express("good to see you");
    const speech = await next();
    assert.equal(speech.type, "activity");
    assert.equal(speech.activity.id, again.activity.id);
  } finally {
    await cleanup();
    await queue.return?.();
  }
});

test("only a successful opening snapshot drains @human and promotes presence before quiet aging", { timeout: 10_000 }, async t => {
  const cwd = mkdtempSync(join(root, "quiet-presence-"));
  const path = join(cwd, ".square", "quiet.square");
  let now = Date.now() - 31 * 60_000;
  const clock = () => now;
  const owner = localUserOwner();
  const square = await Square.build({ path, markdown: "Quiet", ledgerLocation, clock });
  t.after(() => square.close());
  const { participant: human } = await square.join("human", { owner });
  now = Date.now();
  const { participant: rei } = await square.join("rei", { owner: "test:quiet-rei" });
  const unread = await rei.express("@human one thing before you go");
  assert.equal((await square.status()).classificationByName.human, "lingering");
  assert.deepEqual((await human.pending()).activities.map(row => row.id), [unread.activity.id]);

  await assert.rejects(watchSquare({ path }, {
    signal: t.signal,
    async push(event) {
      assert.equal(event.type, "snapshot");
      throw new Error("snapshot could not be sent");
    },
  }, { clock }), { message: "snapshot could not be sent" });
  assert.equal((await listWorkspaceSquares({ cwd })).items[0].humanPending, 1);

  const events = new EventEmitter();
  const queue = on(events, "push", { signal: t.signal });
  const next = async (): Promise<WatchEvent> => (await queue.next()).value[0];
  let pushedPromotion = false;
  const cleanup = await watchSquare({ path }, {
    signal: t.signal,
    async push(event) {
      if (event.type === "status" && event.hereCount === 2) pushedPromotion = true;
      events.emit("push", squaresWatchSub.event.parse(event));
    },
  }, { clock, statusRefreshMs: 20 });
  try {
    assert.equal(pushedPromotion, true, "opening pushes the promotion without waiting for the timer");
    const snapshot = await next();
    assert.equal(snapshot.type, "snapshot");
    assert.equal(snapshot.activities.at(-1)?.id, unread.activity.id);
    assert.equal(snapshot.hereCount, 1);
    assert.equal(snapshot.participants.find(person => person.name === "human")?.presence, "lingering");

    const promoted = await next();
    assert.equal(promoted.type, "status");
    assert.equal(promoted.hereCount, 2);
    assert.equal(promoted.participants.find(person => person.name === "human")?.presence, "active");
    assert.equal((await listWorkspaceSquares({ cwd })).items[0].humanPending, 0);

    now += 30 * 60_000 + 1;
    const aged = await next();
    assert.equal(aged.type, "status", "a quiet presence change arrives without another activity");
    assert.equal(aged.hereCount, 0);
    assert.equal(aged.lingeringCount, 2);
    assert.equal(aged.participants.find(person => person.name === "rei")?.presence, "lingering");
  } finally {
    await cleanup();
    await queue.return?.();
  }
});

async function subscribeToList(cwd: string, scope: AbortSignal) {
  const controller = new AbortController();
  const events = new EventEmitter();
  const queue = on(events, "list", { signal: scope });
  const seen: ListEvent[] = [];
  const cleanup = await watchWorkspaceSquares({ cwd }, {
    signal: AbortSignal.any([controller.signal, scope]),
    async push(event) {
      const snapshot = squaresWatchListSub.event.parse(event);
      seen.push(snapshot);
      events.emit("list", snapshot);
    },
  });
  return {
    cleanup,
    abort: () => controller.abort(),
    seen,
    next: async (): Promise<ListEvent> => (await queue.next()).value[0],
    closeQueue: () => queue.return?.(),
  };
}

test("the live list finds a first square and tracks @human unread through the viewer drain", { timeout: 10_000 }, async t => {
  const cwd = mkdtempSync(join(root, "watched-local-"));
  const path = join(cwd, ".square", "reply-loop.square");
  const list = await subscribeToList(cwd, t.signal);
  t.after(async () => { list.abort(); list.cleanup(); await list.closeQueue(); });
  assert.deepEqual(list.seen, [{ type: "list", items: [], total: 0, stopped: false }], "snapshot is pushed during setup");
  await list.next();

  const square = await Square.build({ path, markdown: "Reply loop", ledgerLocation });
  t.after(() => square.close());
  const created = (await list.next()).items[0];
  assert.equal(created.path, path);
  assert.equal(created.humanJoined, false);
  assert.equal(created.humanPending, 0);

  const { participant: rei } = await square.join("rei", { owner: "test:list-rei" });
  await sendSquareMessage({ path, body: "@rei what do you see?" });
  const joined = (await list.next()).items[0];
  assert.equal(joined.humanJoined, true);
  assert.equal(joined.humanPending, 0);

  await rei.express("@human a reply awaits", { force: true });
  assert.equal((await list.next()).items[0].humanPending, 1);
  assert.equal((await listWorkspaceSquares({ cwd })).items[0].humanPending, 1, "manual refresh shares the same facts");

  const closeViewer = await watchSquare({ path }, { signal: t.signal, async push() {} });
  try {
    const drained = (await list.next()).items[0];
    assert.equal(drained.humanJoined, true);
    assert.equal(drained.humanPending, 0);
  } finally {
    await closeViewer();
  }

  writeFileSync(join(cwd, ".square", "scratch.txt"), "not part of the list");
  await delay(800);
  assert.equal(list.seen.length, 5, "an unrelated file change must not repush the same snapshot");

  list.abort();
  await leaveSquareAsHuman({ path });
  assert.equal((await listWorkspaceSquares({ cwd })).items[0].humanJoined, false);
  await delay(500);
  assert.equal(list.seen.length, 5, "abort stops updates before the cleanup callback runs");
});

test("the live list publishes under continuous filesystem writes", { timeout: 4_000 }, async t => {
  const cwd = mkdtempSync(join(root, "list-busy-"));
  const dir = join(cwd, ".square");
  mkdirSync(dir);
  const list = await subscribeToList(cwd, t.signal);
  t.after(async () => { list.cleanup(); await list.closeQueue(); });
  assert.deepEqual((await list.next()).items, []);

  let writes = 0;
  const chatter = setInterval(() => writeFileSync(join(dir, "scratch.txt"), String(++writes)), 80);
  try {
    const path = join(dir, "new.square");
    await (await Square.build({ path, markdown: "New", ledgerLocation })).close();
    assert.deepEqual((await list.next()).items.map(item => item.path), [path]);
    assert.ok(writes >= 4, "the snapshot arrived while events kept the trailing debounce dirty");
  } finally {
    clearInterval(chatter);
  }
});

test("the live list recovers from a workspace directory missing at setup", { timeout: 10_000 }, async t => {
  const cwd = join(root, "not-yet", "nested", "workspace");
  const list = await subscribeToList(cwd, t.signal);
  t.after(async () => { list.cleanup(); await list.closeQueue(); });
  assert.deepEqual((await list.next()).items, []);

  const path = join(cwd, ".square", "new.square");
  const square = await Square.build({ path, markdown: "New workspace", ledgerLocation });
  t.after(() => square.close());
  assert.deepEqual((await list.next()).items.map(item => item.path), [path]);

  await sendSquareMessage({ path, body: "here now" });
  assert.equal((await list.next()).items[0].humanJoined, true, "the watcher moved into the new .square directory");
});

for (const suffix of ["", "nested"]) {
  test(`the live list follows atomic retargeting of ${suffix ? "a cwd ancestor" : "cwd itself"}`, { timeout: 10_000 }, async t => {
    const base = mkdtempSync(join(root, "retarget-"));
    const a = join(base, "workspace-a");
    const b = join(base, "workspace-b");
    const write = async (path: string) => { await (await Square.build({ path, markdown: "Shared", ledgerLocation })).close(); };
    await write(join(a, suffix, ".square", "before.square"));
    mkdirSync(join(b, suffix, ".square"), { recursive: true });
    const alias = join(base, "current");
    symlinkSync(a, alias, "dir");

    const list = await subscribeToList(join(alias, suffix), t.signal);
    t.after(async () => { list.cleanup(); await list.closeQueue(); });
    assert.deepEqual((await list.next()).items.map(item => item.name), ["before"]);

    const replacement = join(base, "replacement");
    symlinkSync(b, replacement, "dir");
    renameSync(replacement, alias);
    // No mutation in A: the alias change must itself trigger discovery.
    assert.deepEqual((await list.next()).items, []);
    await write(join(b, suffix, ".square", "after.square"));
    assert.deepEqual((await list.next()).items.map(item => item.name), ["after"]);
  });
}

test("a worktree list watches a missing, removed and recreated main-root .square", { timeout: 10_000 }, async t => {
  const main = realpathSync(mkdtempSync(join(root, "main-")));
  const cwd = join(root, "linked-worktree");
  const git = (...args: string[]) => execFileSync("git", ["-C", main, ...args], { stdio: "ignore" });
  git("init");
  git("-c", "user.name=Square", "-c", "user.email=square@example.invalid", "commit", "--allow-empty", "-m", "initial");
  git("worktree", "add", "--detach", cwd);

  const list = await subscribeToList(cwd, t.signal);
  t.after(async () => { list.cleanup(); await list.closeQueue(); });
  assert.deepEqual((await list.next()).items, []);
  const dir = join(main, ".square");
  const original = join(dir, "nested", "main.square");
  const write = async (path: string) => { await (await Square.build({ path, markdown: "Shared", ledgerLocation })).close(); };
  await write(original);
  assert.deepEqual((await list.next()).items.map(item => item.path), [original]);
  const nested = join(dir, "nested", "next.square");
  await write(nested);
  assert.equal((await list.next()).total, 2, "changes inside existing nested directories are observed");

  rmSync(dir, { recursive: true });
  assert.deepEqual((await list.next()).items, []);
  const replacement = join(dir, "replacement.square");
  await write(replacement);
  assert.deepEqual((await list.next()).items.map(item => item.path), [replacement]);

  list.cleanup();
  await write(join(dir, "after-cleanup.square"));
  await delay(500);
  assert.equal(list.seen.length, 5, "cleanup stops updates even without a subscriber abort");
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
