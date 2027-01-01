import { lstatSync, realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ActivityId, ExpressResult, HistoryResult, Owner, Participant, Square, StreamStart } from "@astrosheep/square";
import type { RpcInput, SubscriptionInput } from "@getpaseo/plugin";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import { formatHandle, shortOrigin } from "../shared/card-format.ts";
import {
  squareActivitySchema,
  squaresHistoryRpc,
  type squaresLeaveRpc,
  type squaresListRpc,
  type squaresSendRpc,
  type squaresWatchListSub,
  type squaresWatchSub,
  type ListEvent,
  type WatchEvent,
} from "../shared/viewer-rpc.ts";
import { squareSdk } from "./sdk.ts";

const HUMAN_NAME = "human";

export function resolveSquarePath(rawPath: string, cwd?: string): string {
  const path = rawPath.replace(/^~(?=\/|$)/, () => homedir());
  return resolve(cwd ?? ".", path);
}

async function readWorkspaceSquares(cwd: string, signal?: AbortSignal) {
  const { discover, localUserOwner } = await squareSdk();
  const { items, total, stopped } = await discover({ cwd }, { owner: localUserOwner(), limit: 100 }, { signal });
  const summaries = items.map(item => {
    const path = resolveSquarePath(item.path, cwd);
    const human = item.joined?.find(seat => seat.name.toLowerCase() === HUMAN_NAME);
    return {
      path, displayPath: relative(cwd, path), name: shortOrigin(path), lastActiveAt: item.lastActiveAt,
      context: [...item.context], participants: [...item.participants], activities: item.activities,
      humanJoined: human !== undefined, humanPending: human?.pending ?? 0,
    };
  });
  return { items: summaries.sort((a, b) => b.lastActiveAt - a.lastActiveAt), total, stopped };
}

export function listWorkspaceSquares({ cwd }: RpcInput<typeof squaresListRpc>) {
  return readWorkspaceSquares(cwd);
}

// Discover also includes the enclosing Git main root. Resolve the linked-worktree
// pointer without requiring Git on PATH or scanning any other repository paths.
async function gitMainRoot(cwd: string, signal: AbortSignal): Promise<string | undefined> {
  for (let dir = cwd; !signal.aborted; dir = dirname(dir)) {
    const entry = join(dir, ".git");
    const stat = await lstat(entry).catch(() => undefined);
    if (stat?.isDirectory()) return dir;
    if (stat?.isFile()) {
      const pointer = await readFile(entry, { encoding: "utf8", signal }).catch(() => "");
      const gitDir = /^gitdir:\s*(.+)$/m.exec(pointer)?.[1].trim();
      if (!gitDir) return undefined;
      const common = (await readFile(resolve(dir, gitDir, "commondir"), { encoding: "utf8", signal }).catch(() => "")).trim();
      if (!common) return dir;
      const shared = resolve(dir, gitDir, common);
      return basename(shared) === ".git" ? realpath(dirname(shared)).catch(() => undefined) : dir;
    }
    if (stat || dirname(dir) === dir) return undefined;
  }
}

type DirectoryWatch = { identity: string; recursive: boolean; children: Set<string> };

function workspaceWatchPlan(roots: Iterable<string>, requested: string) {
  const plan = new Map<string, DirectoryWatch>();
  function add(path: string, ...children: string[]) {
    for (;;) {
      // Discover ignores a .square symlink, but an ancestor of a missing cwd may be a symlink.
      const read = children.length === 0 ? lstatSync : statSync;
      let stat;
      try {
        stat = read(path, { bigint: true, throwIfNoEntry: false });
      } catch {
        // A disappearing or inaccessible directory gets the same ancestor fallback.
      }
      if (stat?.isDirectory()) {
        // Merge the child filters for lexical aliases of the same directory.
        let key: string;
        try { key = realpathSync(path); } catch { return; }
        const target = plan.get(key) ?? {
          identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`, recursive: false, children: new Set<string>(),
        };
        if (children.length === 0) target.recursive = true;
        for (const child of children) target.children.add(child);
        plan.set(key, target);
        return;
      }
      const parent = dirname(path);
      if (parent === path) return;
      children = [basename(path)];
      path = parent;
    }
  }
  for (const root of roots) {
    // Parent hints let us rebind even if the watched root itself disappears.
    if (dirname(root) !== root) add(dirname(root), basename(root));
    add(root, ".square", ".git");
    add(join(root, ".square"));
  }
  // An atomic replacement of an ancestor symlink also changes what cwd means.
  for (let path = dirname(requested); dirname(path) !== path; path = dirname(path)) {
    try {
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) add(dirname(path), basename(path));
    } catch {
      // Missing paths already use the nearest existing ancestor above.
    }
  }
  return plan;
}

export async function watchWorkspaceSquares(
  { cwd }: SubscriptionInput<typeof squaresWatchListSub>,
  { push, signal: subscriber }: Pick<PluginSubscriptionContext<ListEvent>, "push" | "signal">,
) {
  const stop = new AbortController();
  const signal = AbortSignal.any([subscriber, stop.signal]);
  const cleanup = () => stop.abort();
  if (signal.aborted) return cleanup;
  const watchers = new Map<string, DirectoryWatch & { watcher: FSWatcher }>();
  const debounceMs = 350;
  const maxWaitMs = 1_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scanning = false;
  let firstDirtyAt: number | undefined;
  let previous: string | undefined;

  function refresh() {
    void publish().catch(error => {
      if (!signal.aborted) console.error("Square list refresh failed:", error);
    });
  }

  function schedule() {
    if (signal.aborted) return;
    const now = performance.now();
    firstDirtyAt ??= now;
    if (scanning) return;
    clearTimeout(timer);
    timer = setTimeout(refresh, Math.min(debounceMs, Math.max(0, maxWaitMs - (now - firstDirtyAt))));
  }

  function updateWatchers(plan: Map<string, DirectoryWatch>) {
    for (const [path, current] of watchers) {
      const next = plan.get(path);
      if (next?.identity === current.identity && next.recursive === current.recursive) {
        current.children = next.children;
        plan.delete(path);
      } else {
        watchers.delete(path);
        current.watcher.close();
      }
    }
    for (const [path, target] of plan) {
      try {
        const watcher = watch(path, { recursive: target.recursive }, (_event, name) => {
          const current = watchers.get(path);
          if (current?.watcher === watcher && (current.recursive || !name || current.children.has(name))) schedule();
        });
        watcher.on("error", () => {
          if (watchers.get(path)?.watcher !== watcher) return;
          watchers.delete(path);
          watcher.close();
          schedule();
        });
        watchers.set(path, { ...target, watcher });
      } catch {
        // A directory may disappear between planning and watch setup; its parent can reopen it.
      }
    }
  }

  async function publish() {
    if (signal.aborted) return;
    scanning = true;
    firstDirtyAt = undefined;
    try {
      const requested = resolve(cwd);
      const local = await realpath(requested).catch(() => undefined);
      const main = local === undefined ? undefined : await gitMainRoot(local, signal);
      if (signal.aborted) return;
      const roots = new Set([requested, ...(local ? [local] : []), ...(main ? [main] : [])]);
      updateWatchers(workspaceWatchPlan(roots, requested));
      const snapshot = await readWorkspaceSquares(cwd, signal);
      const serialized = JSON.stringify(snapshot);
      if (signal.aborted || serialized === previous) return;
      await push({ type: "list", ...snapshot });
      previous = serialized;
    } finally {
      scanning = false;
      if (firstDirtyAt !== undefined) schedule();
    }
  }

  // Filesystem hints can miss committed SQLite changes.
  const reconciliation = setInterval(() => {
    if (!scanning && firstDirtyAt === undefined) refresh();
  }, 1_500).unref();
  signal.addEventListener("abort", () => {
    clearInterval(reconciliation);
    clearTimeout(timer);
    for (const { watcher } of watchers.values()) watcher.close();
    watchers.clear();
  }, { once: true });
  try {
    await publish();
  } catch (error) {
    if (!signal.aborted) {
      cleanup();
      throw error;
    }
  }
  return cleanup;
}

function historyPage({ activities, totalMatches, continuation }: HistoryResult) {
  return squaresHistoryRpc.output.parse({
    activities, totalMatches, hasMore: continuation !== undefined, oldestId: activities[0]?.id,
  });
}

function viewerError(error: unknown) {
  return error instanceof Error && error.name === "SquareError" ? new Error(error.message) : error;
}

async function drainParticipantUnread(
  participant: Participant,
  pageCap: number,
  signal?: AbortSignal,
): Promise<number> {
  let consumed = 0;
  while (!signal?.aborted) {
    const result = await participant.perceive({ limit: pageCap }, signal ? { signal } : undefined);
    consumed += result.activities.length;
    if (result.remaining === 0 || result.activities.length === 0) break;
  }
  return consumed;
}

async function drainHumanUnread(
  square: Square,
  owner: Owner,
  pageCap: number,
  signal?: AbortSignal,
): Promise<number> {
  const held = (await square.seatsOf(owner)).find(seat => seat.name.toLowerCase() === HUMAN_NAME);
  if (!held) return 0;
  return drainParticipantUnread(await square.participant(held.name, { owner }), pageCap, signal);
}

function collectSendNotices(result: ExpressResult): string[] {
  const notices: string[] = [];
  const notHere = [...(result.unmatchedMentions ?? []), ...(result.replyAuthorNotHere ? [result.replyAuthorNotHere] : [])];
  const uniqueNotHere = notHere.filter((name, index) => notHere.findIndex(other => other.toLowerCase() === name.toLowerCase()) === index);
  for (const name of uniqueNotHere) notices.push(`${formatHandle(name)} is not in this square.`);
  for (const name of result.awayRecipients ?? []) notices.push(`${formatHandle(name)} is away.`);
  for (const name of result.notificationFailures ?? []) notices.push(`Notification failed for ${formatHandle(name)}.`);
  if (result.noAudience) notices.push("No one is listening — @mention someone if you want a reply.");
  return notices;
}

export async function sendSquareMessage({ path, cwd, body, reply }: RpcInput<typeof squaresSendRpc>) {
  if (body.trim().length === 0) throw new Error("Message body must not be blank.");
  const { Square, localUserOwner, PAGE_CAP, parseActivityId } = await squareSdk();
  if (reply !== undefined && parseActivityId(reply) === undefined) {
    throw new Error(`Invalid reply activity id: ${reply}`);
  }
  const replyId = reply as ActivityId | undefined;
  let square: Square | undefined;
  try {
    square = await Square.at({ path: resolveSquarePath(path, cwd) });
    const owner = localUserOwner();
    const held = (await square.seatsOf(owner)).find(seat => seat.name.toLowerCase() === HUMAN_NAME);
    const participant = held
      ? await square.participant(held.name, { owner })
      : (await square.join(HUMAN_NAME, { owner, takeover: true })).participant;
    const consumed = await drainParticipantUnread(participant, PAGE_CAP);
    const sent = await participant.express(body, {
      ...(replyId !== undefined ? { reply: replyId } : {}),
      force: true,
    });
    return {
      activity: squareActivitySchema.parse(sent.activity),
      standingCount: sent.standingCount,
      notices: collectSendNotices(sent),
      consumed,
    };
  } catch (error) {
    throw viewerError(error);
  } finally {
    await square?.close();
  }
}

export async function leaveSquareAsHuman({ path, cwd }: RpcInput<typeof squaresLeaveRpc>) {
  const { Square, localUserOwner } = await squareSdk();
  let square: Square | undefined;
  try {
    square = await Square.at({ path: resolveSquarePath(path, cwd) });
    const owner = localUserOwner();
    const held = (await square.seatsOf(owner)).find(seat => seat.name.toLowerCase() === HUMAN_NAME);
    if (!held) {
      const status = await square.status({});
      return { left: false, standingCount: status.standingCount };
    }
    const participant = await square.participant(held.name, { owner });
    const left = await participant.done();
    return { left: true, standingCount: left.standingCount };
  } catch (error) {
    throw viewerError(error);
  } finally {
    await square?.close();
  }
}

export async function loadOlderHistory({ path, cwd, before, search, from, limit = 50 }: RpcInput<typeof squaresHistoryRpc>) {
  const { Square } = await squareSdk();
  let square: Square | undefined;
  try {
    square = await Square.at({ path: resolveSquarePath(path, cwd) });
    return historyPage(await square.history({
      before, limit, maxChars: 32_000,
      ...(search ? { search } : {}),
      ...(from?.length ? { from } : {}),
    }));
  } catch (error) {
    throw viewerError(error);
  } finally {
    await square?.close();
  }
}

async function readStatus(square: Square, owner: Owner, signal: AbortSignal) {
  const [{ context, standingCount, participants, throttlePerMinute, orderedHereNames, lingeringCount, classificationByName }, seats] = await Promise.all([
    square.status({}, { signal }),
    square.seatsOf(owner),
  ]);
  return {
    context,
    status: {
      standingCount,
      hereCount: orderedHereNames.length,
      lingeringCount,
      awayCount: participants.filter(p => p.presence === "away").length,
      throttlePerMinute,
      humanStanding: seats.some(seat => seat.name.toLowerCase() === HUMAN_NAME),
      participants: participants.map(({ name, presence }) => ({
        name, presence: classificationByName[name] === "lingering" ? "lingering" as const : presence,
      })),
    },
  };
}

type WatchContext = Pick<PluginSubscriptionContext<WatchEvent>, "push" | "signal">;
type Status = Awaited<ReturnType<typeof readStatus>>["status"];

function statusChanged(before: Status, next: Status): boolean {
  if (before.humanStanding !== next.humanStanding || before.standingCount !== next.standingCount ||
    before.hereCount !== next.hereCount || before.lingeringCount !== next.lingeringCount || before.awayCount !== next.awayCount ||
    before.throttlePerMinute !== next.throttlePerMinute ||
    before.participants.length !== next.participants.length) return true;

  // A speaker moving to the front of a recent-activity roster isn't a presence change.
  const byName = new Map(before.participants.map(p => [p.name, p.presence]));
  return next.participants.some(p => byName.get(p.name) !== p.presence);
}

async function pump(
  square: Square,
  start: StreamStart,
  owner: Owner,
  pageCap: number,
  initialStatus: Status,
  { push, signal }: WatchContext,
  stop: AbortController,
  statusRefreshMs: number,
) {
  let status = initialStatus;
  let tail = Promise.resolve();

  // Both sources take the same lane, including the activity push and any drain that
  // changes the status facts. At most one timer refresh waits for that lane.
  function serialize(work: () => Promise<void>) {
    const running = tail.then(async () => { if (!signal.aborted) await work(); });
    tail = running.catch(() => {}); // The caller handles failure; don't poison the lane.
    return running;
  }

  async function refreshStatus() {
    if (signal.aborted) return;
    const { status: next } = await readStatus(square, owner, signal);
    if (!signal.aborted && statusChanged(status, next)) {
      await push({ type: "status", ...next });
      status = next;
    }
  }

  async function refreshPeriodically() {
    while (!signal.aborted) {
      await delay(statusRefreshMs, undefined, { signal });
      try {
        await serialize(refreshStatus);
      } catch (error) {
        if (!signal.aborted) console.error("Square status refresh failed:", viewerError(error));
      }
    }
  }

  const refreshing = refreshPeriodically().catch(error => {
    if (!signal.aborted) console.error("Square status timer stopped:", viewerError(error));
  });
  try {
    for await (const row of square.stream({ start }, { signal })) {
      await serialize(async () => {
        await push({ type: "activity", activity: squareActivitySchema.parse(row) });
        if (!signal.aborted && row.kind === "say" && row.actor.toLowerCase() !== HUMAN_NAME) {
          // Mark live speech read only when @human is already standing in this square.
          await drainHumanUnread(square, owner, pageCap, signal).catch(() => 0);
        }
        await refreshStatus();
      });
    }
  } catch (error) {
    if (!signal.aborted) console.error("Square stream stopped:", viewerError(error));
  } finally {
    stop.abort();
    await refreshing;
  }
}

export async function watchSquare(
  { path, cwd, limit = 50 }: SubscriptionInput<typeof squaresWatchSub>,
  { push, signal }: WatchContext,
  { statusRefreshMs = 30_000, clock }: { statusRefreshMs?: number; clock?: () => number } = {},
) {
  const { Square, localUserOwner, PAGE_CAP } = await squareSdk();
  const owner = localUserOwner();
  const resolved = resolveSquarePath(path, cwd);
  const square = await Square.at({ path: resolved, clock }, { signal }).catch(error => { throw viewerError(error); });
  try {
    // Capture the cursor first so changes during setup can still be replayed.
    const history = await square.history({ limit, maxChars: 32_000 }, { signal });
    const initial = await readStatus(square, owner, signal);
    let status = initial.status;
    await push({
      type: "snapshot", path: resolved, name: shortOrigin(resolved), context: [...initial.context],
      ...status, ...historyPage(history),
    });
    if (!signal.aborted) {
      const drained = await drainHumanUnread(square, owner, PAGE_CAP, signal).catch(() => 0);
      if (drained > 0 && !signal.aborted) {
        const { status: afterDrain } = await readStatus(square, owner, signal);
        if (!signal.aborted && statusChanged(status, afterDrain)) {
          await push({ type: "status", ...afterDrain });
          status = afterDrain;
        }
      }
    }

    const lastId = history.activities.at(-1)?.id;
    const start: StreamStart = lastId ? { kind: "after", after: lastId } : { kind: "tail", last: limit };
    const stop = new AbortController();
    const pumpSignal = AbortSignal.any([signal, stop.signal]);
    const running = pump(square, start, owner, PAGE_CAP, status, { push, signal: pumpSignal }, stop, statusRefreshMs)
      .finally(() => square.close())
      .catch(error => console.error("Square close failed:", viewerError(error)));
    // An async Paseo handler must resolve to cleanup, not void, to stay subscribed.
    return async () => {
      stop.abort();
      await running;
    };
  } catch (error) {
    await square.close();
    throw viewerError(error);
  }
}
