import { z } from "zod";
import { extractToolEnvelope, stripToolPrefix } from "@astrosheep/paseo-ui/envelope";
import { formatHandle } from "./card-format.ts";

const expressInputSchema = z.object({
  location: z.string(),
  as: z.string().optional(),
  body: z.string(),
  mentions: z.array(z.string()).optional(),
  reply: z.string().optional(),
});

export const squareOutgoingSchema = expressInputSchema.extend({
  status: z.enum(["running", "ok", "error"]),
  error: z.string().optional(),
});
export type SquareOutgoing = z.output<typeof squareOutgoingSchema>;

const expressCallSchema = z.object({
  type: z.literal("tool_call"),
  name: z.string(),
  status: z.enum(["running", "completed", "failed"]),
  error: z.unknown().optional(),
  detail: z.object({
    type: z.literal("unknown"),
    input: expressInputSchema,
    output: z.unknown().optional(),
  }),
});

/**
 * An outgoing card describes the attempted speech from input, plus diagnostic text
 * when delivery fails (`status === "failed"`). It never infers attribution from success output.
 */
export function parseSquareExpress(item: unknown): SquareOutgoing | undefined {
  const parsed = expressCallSchema.safeParse(item);
  if (!parsed.success) return undefined;
  if (
    stripToolPrefix(parsed.data.name, "square_tools") !== "express" &&
    stripToolPrefix(parsed.data.name, "square") !== "express"
  ) {
    return undefined;
  }
  const { status, detail, error } = parsed.data;
  const mappedStatus = status === "completed" ? "ok" : status === "failed" ? "error" : "running";
  let diagnostic: string | undefined;
  if (mappedStatus === "error") {
    const env = extractToolEnvelope(detail.output, error);
    diagnostic = env.errorText;
  }
  return {
    ...detail.input,
    status: mappedStatus,
    ...(diagnostic !== undefined ? { error: diagnostic } : {}),
  };
}

export function outgoingActivityLabel(outgoing: SquareOutgoing, roomName?: string): string {
  const actions = [
    outgoing.mentions?.length
      ? `${outgoing.as ? "→ " : ""}${outgoing.mentions.map(formatHandle).join(", ")}`
      : undefined,
    outgoing.reply === undefined ? undefined : `reply ${outgoing.reply}`,
  ].filter(Boolean);
  if (actions.length > 0) return actions.join(" · ");
  return roomName ? `in ${roomName}` : "";
}
