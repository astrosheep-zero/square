import { defineRpc, defineSubscription, type SubscriptionEvent } from "@getpaseo/plugin";
import { z } from "zod";

export const squareWorkspaceParamsSchema = z.object({
  path: z.string().optional(),
  cwd: z.string().optional(),
  focusId: z.string().optional(),
});
export type SquareWorkspaceParams = z.infer<typeof squareWorkspaceParamsSchema>;

const summary = z.object({
  path: z.string(),
  displayPath: z.string(),
  name: z.string(),
  lastActiveAt: z.number(),
  context: z.array(z.string()),
  participants: z.array(z.string()),
  activities: z.number(),
  humanJoined: z.boolean(),
  humanPending: z.number().int().nonnegative(),
});

export const squaresListRpc = defineRpc({
  name: "squares.list",
  input: z.object({ cwd: z.string() }),
  output: z.object({ items: z.array(summary), total: z.number(), stopped: z.boolean() }),
});

export type SquareList = z.infer<typeof squaresListRpc.output>;

export const squaresWatchListSub = defineSubscription({
  name: "squares.watch-list",
  input: squaresListRpc.input,
  event: squaresListRpc.output.extend({ type: z.literal("list") }),
});
export type ListEvent = SubscriptionEvent<typeof squaresWatchListSub>;

export const squareActivitySchema = z.object({
  id: z.string(),
  at: z.number(),
  kind: z.enum(["join", "say", "done", "listen", "ignore", "unlisten"]),
  actor: z.string(),
  body: z.string().optional(),
  mentions: z.array(z.string()),
  reach: z.literal("bell").optional(),
  reply: z.string().optional(),
  replyTo: z.string().optional(),
  target: z.string().optional(),
});
export type SquareActivity = z.infer<typeof squareActivitySchema>;

const watchInput = z.object({
  path: z.string(),
  cwd: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
const page = z.object({
  activities: z.array(squareActivitySchema),
  totalMatches: z.number(),
  hasMore: z.boolean(),
  oldestId: z.string().optional(),
});
export type HistoryPage = z.infer<typeof page>;

export const squaresHistoryRpc = defineRpc({
  name: "squares.history",
  input: watchInput.extend({
    before: z.string().optional(),
    search: z.string().min(1).optional(),
    from: z.array(z.string().min(1)).optional(),
  }),
  output: page,
});

const status = z.object({
  standingCount: z.number(),
  hereCount: z.number().int().nonnegative(),
  lingeringCount: z.number().int().nonnegative(),
  awayCount: z.number().int().nonnegative(),
  participants: z.array(z.object({
    name: z.string(),
    presence: z.enum(["active", "watching", "lingering", "away", "done", "never-joined"]),
  })),
  humanStanding: z.boolean().optional(),
  throttlePerMinute: z.number().optional(),
});
export const squaresWatchSub = defineSubscription({
  name: "squares.watch",
  input: watchInput,
  event: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("snapshot"), path: z.string(), name: z.string(), context: z.array(z.string()),
      ...status.shape, ...page.shape,
    }),
    z.object({ type: z.literal("activity"), activity: squareActivitySchema }),
    status.extend({ type: z.literal("status") }),
  ]),
});
export type WatchEvent = SubscriptionEvent<typeof squaresWatchSub>;

export const squaresSendRpc = defineRpc({
  name: "squares.send",
  input: z.object({
    path: z.string(),
    cwd: z.string().optional(),
    body: z.string(),
    reply: z.string().regex(/^act\/\d+$/).optional(),
  }),
  output: z.object({
    activity: squareActivitySchema,
    standingCount: z.number(),
    notices: z.array(z.string()),
    consumed: z.number(),
  }),
});

export const squaresLeaveRpc = defineRpc({
  name: "squares.leave",
  input: z.object({
    path: z.string(),
    cwd: z.string().optional(),
  }),
  output: z.object({
    left: z.boolean(),
    standingCount: z.number(),
  }),
});
