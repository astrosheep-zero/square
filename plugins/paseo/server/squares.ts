import { homedir } from "node:os";
import { relative, resolve } from "node:path";
import type { ActivityId, ExpressResult, HistoryResult, Owner, Participant, Square, StreamStart } from "@astrosheep/square";
import type { RpcInput, SubscriptionInput } from "@getpaseo/plugin";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import { formatHandle, shortOrigin } from "../shared/card-format.ts";
import {
  squareActivitySchema,
  type squaresHistoryRpc,
  type squaresLeaveRpc,
  type squaresListRpc,
  type squaresSendRpc,
  type squaresWatchSub,
  type WatchEvent,
} from "../shared/viewer-rpc.ts";
import { squareSdk } from "./sdk.ts";

const HUMAN_NAME = "human";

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

async function readStatus(square: Square, owner: Owner, signal: AbortSignal) {
  const [{ standingCount, participants, hardCap, throttlePerMinute }, seats] = await Promise.all([
    square.status({}, { signal }),
    square.seatsOf(owner),
  ]);
  return {
    standingCount,
    hardCap,
    throttlePerMinute,
    humanStanding: seats.some(seat => seat.name.toLowerCase() === HUMAN_NAME),
    participants: participants.map(({ name, presence }) => ({ name, presence })),
  };
}

type WatchContext = Pick<PluginSubscriptionContext<WatchEvent>, "push" | "signal">;

async function pump(
  square: Square,
  start: StreamStart,
  owner: Owner,
  pageCap: number,
  { push, signal }: WatchContext,
) {
  for await (const row of square.stream({ start }, { signal })) {
    const activity = squareActivitySchema.parse(row);
    await push({ type: "activity", activity });
    if (row.kind !== "say" && !signal.aborted) {
      await push({ type: "status", ...await readStatus(square, owner, signal) });
    } else if (row.kind === "say" && row.actor.toLowerCase() !== HUMAN_NAME && !signal.aborted) {
      // Mark live speech read only when @human is already standing in this square.
      await drainHumanUnread(square, owner, pageCap, signal).catch(() => 0);
    }
  }
}

export async function watchSquare(
  { path, cwd, limit = 50 }: SubscriptionInput<typeof squaresWatchSub>,
  { push, signal }: WatchContext,
) {
  const { Square, localUserOwner, PAGE_CAP } = await squareSdk();
  const owner = localUserOwner();
  const resolved = resolveSquarePath(path, cwd);
  const square = await Square.at({ path: resolved }, { signal }).catch(error => { throw viewerError(error); });
  try {
    // Capture the cursor first: any concurrent change to presence will also be replayed.
    const history = await square.history({ limit, maxChars: 32_000 }, { signal });
    const status = await readStatus(square, owner, signal);
    await push({ type: "snapshot", path: resolved, name: shortOrigin(resolved), ...status, ...historyPage(history) });
    if (!signal.aborted) {
      await drainHumanUnread(square, owner, PAGE_CAP, signal).catch(() => 0);
    }

    const lastId = history.activities.at(-1)?.id;
    const start: StreamStart = lastId ? { kind: "after", after: lastId } : { kind: "tail", last: limit };
    const stop = new AbortController();
    const pumpSignal = AbortSignal.any([signal, stop.signal]);
    const running = pump(square, start, owner, PAGE_CAP, { push, signal: pumpSignal })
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
