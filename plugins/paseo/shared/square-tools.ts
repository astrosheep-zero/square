import { z } from "zod";
import { extractToolEnvelope, stripToolPrefix } from "@astrosheep/paseo-ui/envelope";
import { formatHandle } from "./card-format.ts";

const statusFields = { status: z.enum(["running", "ok", "error"]), error: z.string().optional() };
const outputField = { output: z.string().optional() };
const refSchema = z.string().refine(ref => {
  const index = Number(ref.slice(4));
  return Number.isSafeInteger(index) && index >= 0 && ref === `act/${index}`;
});
const expressCard = z.strictObject({
  ref: refSchema,
  author: z.string().min(1),
  label: z.string().optional(),
  notice: z.string().optional(),
});
const outgoingFields = z.object({
  location: z.string(),
  as: z.string().optional(),
  body: z.string().optional(),
  mentions: z.array(z.string()).optional(),
  reply: z.string().trim().pipe(refSchema).optional(),
});
const expressInputSchema = outgoingFields.extend({ metadata: z.record(z.string(), z.json()).optional() })
  .refine(input => Boolean(input.body?.trim()) || input.metadata !== undefined);

export const squareOutgoingSchema = outgoingFields.extend({
  ...statusFields, ...outputField, ...expressCard.partial().shape,
});
export type SquareOutgoing = z.output<typeof squareOutgoingSchema>;

const buildInputSchema = z.object({
  location: z.string(),
  markdown: z.string(),
  throttlePerMinute: z.number().int().positive().optional(),
});
export const squareBuildSchema = buildInputSchema.extend({ ...statusFields, ...outputField });
export type SquareBuild = z.output<typeof squareBuildSchema>;

const perceiveCard = z.strictObject({
  rows: z.array(z.strictObject({
    body: z.string(),
    author: z.string().min(1),
    label: z.string().optional(),
    direct: z.boolean(),
    ref: refSchema,
    time: z.string().min(1),
  })),
  summary: z.string().optional(),
  quietLabel: z.string().optional(),
  stopNotice: z.string().optional(),
  remaining: z.number().int().positive().optional(),
});
const perceiveInputSchema = z.object({
  location: z.string(),
  as: z.string().optional(),
  ids: z.array(z.string()).optional(),
  from: z.array(z.string()).optional(),
  mention: z.boolean().optional(),
  limit: z.number().int().positive().optional(),
  wait: z.string().optional(),
  replace: z.boolean().optional(),
});
export const squarePerceiveSchema = perceiveInputSchema.extend({ ...statusFields, ...outputField, ...perceiveCard.shape });
export type SquarePerceive = z.output<typeof squarePerceiveSchema>;

const toolCallEnvelopeSchema = z.object({
  type: z.literal("tool_call"),
  name: z.string(),
  status: z.enum(["running", "completed", "failed"]),
  error: z.unknown().optional(),
  detail: z.object({
    type: z.literal("unknown"),
    input: z.unknown(),
    output: z.unknown().optional(),
  }),
});

export type ParsedSquareTool =
  | { kind: "outgoing"; outgoing: SquareOutgoing }
  | { kind: "build"; build: SquareBuild }
  | { kind: "perceive"; perceive: SquarePerceive };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function readResult(output: unknown, error?: unknown, depth = 0): ReturnType<typeof extractToolEnvelope> & { card?: unknown } {
  const env = extractToolEnvelope(output, error);
  const result = record(output);
  const card = result?.structuredContent === undefined ? result?.details : result.structuredContent;
  // Read protocol fields only. A JSON-looking text block is still human output.
  const inner = record(result?.result) ?? record(result?.output);
  if (inner === undefined || depth === 3) return { ...env, card };
  const nested = readResult(inner, undefined, depth + 1);
  return {
    text: env.text ?? nested.text,
    isError: env.isError || nested.isError,
    errorFull: env.errorFull ?? nested.errorFull,
    card: card === undefined ? nested.card : card,
  };
}

export function parseSquareTool(item: unknown): ParsedSquareTool | undefined {
  const envelope = toolCallEnvelopeSchema.safeParse(item);
  if (!envelope.success) return undefined;
  const { name, status, detail, error } = envelope.data;
  const verb = stripToolPrefix(name, "square_tools") ?? stripToolPrefix(name, "square");
  if (verb !== "express" && verb !== "build" && verb !== "perceive") return undefined;

  const env = readResult(detail.output, error);
  const mappedStatus = status === "failed" || env.isError ? "error" : status === "completed" ? "ok" : "running";
  const plain = (text?: string) => text?.replace(/\x1b\[[0-9;]*m/g, "");
  const text = plain(env.text);
  const diagnostic = mappedStatus === "error"
    ? plain(error == null ? env.text ?? env.errorFull : env.errorFull ?? env.text) : undefined;
  const raw = mappedStatus === "ok" && text !== undefined ? { output: text } : {};
  const outcome = { status: mappedStatus, ...(diagnostic === undefined ? {} : { error: diagnostic }) } as const;
  const card = mappedStatus === "ok" ? env.card : undefined;

  if (verb === "express") {
    const input = expressInputSchema.safeParse(detail.input);
    if (!input.success) return undefined;
    const { metadata: _metadata, ...outgoing } = input.data;
    const { mentions: _mentions, ...landed } = outgoing;
    const receipt = expressCard.safeParse(card);
    return { kind: "outgoing", outgoing: receipt.success
      ? { ...landed, ...outcome, ...receipt.data } : { ...outgoing, ...outcome, ...raw } };
  }
  if (verb === "build") {
    const input = buildInputSchema.safeParse(detail.input);
    if (!input.success) return undefined;
    return { kind: "build", build: { ...input.data, ...outcome, ...raw } };
  }
  const input = perceiveInputSchema.safeParse(detail.input);
  if (!input.success) return undefined;
  const perceived = perceiveCard.safeParse(card);
  if (mappedStatus === "ok" && !perceived.success && text === undefined) return undefined;
  return { kind: "perceive", perceive: { ...input.data, ...outcome, ...(perceived.success ? perceived.data : { rows: [], ...raw }) } };
}

export function outgoingActivityLabel(outgoing: SquareOutgoing): string {
  if (outgoing.ref !== undefined) return outgoing.label ?? "";
  if (!outgoing.mentions?.length) return "";
  return `${outgoing.as ? "→ " : ""}${outgoing.mentions.map(formatHandle).join(", ")}`;
}

export function buildSummaryLabel({ throttlePerMinute }: Pick<SquareBuild, "throttlePerMinute">): string {
  return throttlePerMinute === undefined ? "build" : `build · ${throttlePerMinute}/min`;
}

export function perceiveMetaLabel(perceive: Pick<SquarePerceive, "as" | "mention" | "from" | "ids" | "wait">): string {
  return [
    perceive.as ? formatHandle(perceive.as) : undefined,
    perceive.mention ? "mentions" : undefined,
    perceive.from?.length ? `from ${perceive.from.map(formatHandle).join(", ")}` : undefined,
    perceive.ids?.length ? perceive.ids.join(", ") : undefined,
    perceive.wait ? `wait ${perceive.wait}` : undefined,
  ].filter(Boolean).join(" · ");
}
