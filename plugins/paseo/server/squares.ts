import { homedir } from "node:os";
import { relative, resolve } from "node:path";
import type { Square, HistoryResult, StreamStart } from "@astrosheep/square";
import type { RpcInput, SubscriptionInput } from "@getpaseo/plugin";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import { shortOrigin } from "../shared/card-format.ts";
import {
  squareActivitySchema,
  type squaresHistoryRpc,
  type squaresListRpc,
  type squaresWatchSub,
  type WatchEvent,
} from "../shared/viewer-rpc.ts";
import { squareSdk } from "./sdk.ts";

export function resolveSquarePath(rawPath: string, cwd?: string): string {
  const path = rawPath.replace(/^~(?=\/|$)/, () => homedir());
  return resolve(cwd ?? ".", path);
}

export async function listWorkspaceSquares({ cwd }: RpcInput<typeof squaresListRpc>) {
  const { discover } = await squareSdk();
  const { items, total, stopped } = await discover({ cwd }, { limit: 100 });
  const summaries = items.map(item => {
    const path = resolveSquarePath(item.path, cwd);
    return {
      path, displayPath: relative(cwd, path), name: shortOrigin(path), lastActiveAt: item.lastActiveAt,
      context: [...item.context], participants: [...item.participants], activities: item.activities,
    };
  });
  return { items: summaries.sort((a, b) => b.lastActiveAt - a.lastActiveAt), total, stopped };
}

function historyPage({ activities, totalMatches, continuation }: HistoryResult) {
  return {
    activities: activities.map(row => squareActivitySchema.parse(row)),
    totalMatches,
    hasMore: continuation !== undefined,
    oldestId: activities[0]?.id,
  };
}

function viewerError(error: unknown) {
  return error instanceof Error && error.name === "SquareError" ? new Error(error.message) : error;
}

export async function loadOlderHistory({ path, cwd, before, limit = 50 }: RpcInput<typeof squaresHistoryRpc>) {
  const { Square } = await squareSdk();
  let square: Square | undefined;
  try {
    square = await Square.at({ path: resolveSquarePath(path, cwd) });
    return historyPage(await square.history({ before, limit, maxChars: 32_000 }));
  } catch (error) {
    throw viewerError(error);
  } finally {
    await square?.close();
  }
}

async function readStatus(square: Square, signal: AbortSignal) {
  const { standingCount, participants, hardCap, throttlePerMinute } = await square.status({}, { signal });
  return {
    standingCount, hardCap, throttlePerMinute,
    participants: participants.map(({ name, presence }) => ({ name, presence })),
  };
}

type WatchContext = Pick<PluginSubscriptionContext<WatchEvent>, "push" | "signal">;

async function pump(square: Square, start: StreamStart, { push, signal }: WatchContext) {
  for await (const row of square.stream({ start }, { signal })) {
    await push({ type: "activity", activity: squareActivitySchema.parse(row) });
    if (row.kind !== "say" && !signal.aborted) {
      await push({ type: "status", ...await readStatus(square, signal) });
    }
  }
}

export async function watchSquare(
  { path, cwd, limit = 50 }: SubscriptionInput<typeof squaresWatchSub>,
  { push, signal }: WatchContext,
) {
  const { Square } = await squareSdk();
  const resolved = resolveSquarePath(path, cwd);
  const square = await Square.at({ path: resolved }, { signal }).catch(error => { throw viewerError(error); });
  try {
    // Capture the cursor first: any concurrent change to presence will also be replayed.
    const history = await square.history({ limit, maxChars: 32_000 }, { signal });
    const status = await readStatus(square, signal);
    await push({ type: "snapshot", path: resolved, name: shortOrigin(resolved), ...status, ...historyPage(history) });

    const lastId = history.activities.at(-1)?.id;
    const start: StreamStart = lastId ? { kind: "after", after: lastId } : { kind: "tail", last: limit };
    const stop = new AbortController();
    const pumpSignal = AbortSignal.any([signal, stop.signal]);
    const running = pump(square, start, { push, signal: pumpSignal })
      .finally(() => square.close())
      .catch(error => {
        if (!pumpSignal.aborted) console.error("Square stream stopped:", viewerError(error));
      });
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
