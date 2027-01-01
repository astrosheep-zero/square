import { z } from "zod";
import { extractToolEnvelope, stripToolPrefix } from "@astrosheep/paseo-ui/envelope";
import { formatHandle } from "./card-format.ts";

const toolStatusSchema = z.enum(["running", "ok", "error"]);

const expressInputSchema = z.object({
  location: z.string(),
  as: z.string().optional(),
  body: z.string(),
  mentions: z.array(z.string()).optional(),
  reply: z.string().optional(),
});

export const squareOutgoingSchema = expressInputSchema.extend({
  status: toolStatusSchema,
  ref: z.string().optional(),
  error: z.string().optional(),
});
export type SquareOutgoing = z.output<typeof squareOutgoingSchema>;

const buildInputSchema = z.object({
  location: z.string(),
  markdown: z.string(),
  throttlePerMinute: z.number().int().positive().optional(),
  template: z.string().optional(),
});

export const squareBuildSchema = buildInputSchema.extend({
  status: toolStatusSchema,
  error: z.string().optional(),
});
export type SquareBuild = z.output<typeof squareBuildSchema>;

export const perceiveRowSchema = z.object({
  body: z.string(),
  author: z.string().optional(),
  label: z.string().optional(),
  direct: z.boolean(),
  ref: z.string().optional(),
  time: z.string().optional(),
});
export type PerceiveRow = z.output<typeof perceiveRowSchema>;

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

export const squarePerceiveSchema = perceiveInputSchema.extend({
  status: toolStatusSchema,
  rows: z.array(perceiveRowSchema),
  summary: z.string().optional(),
  quietLabel: z.string().optional(),
  stopNotice: z.string().optional(),
  remaining: z.number().int().positive().optional(),
  error: z.string().optional(),
});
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

function squareToolVerb(rawName: string): "express" | "build" | "perceive" | undefined {
  const suffix = stripToolPrefix(rawName, "square_tools") ?? stripToolPrefix(rawName, "square");
  if (suffix === "express" || suffix === "build" || suffix === "perceive") return suffix;
  return undefined;
}

const KNOWN_PERCEIVE_HINTS = new Set([
  "perceive with wait to keep listening",
  "perceive with wait to stay available for new activity",
  "use done to step out",
  "pulled into something you don't need? tell the sender plainly so they leave you out of it next time",
  "no need to speak just to show you heard — the square already remembers",
  "quiet is welcome too — listening is being here",
  "reply to an activity (act/N) to answer its author directly",
  "want to follow one voice without being called over? listen to them; unlisten once you've heard enough",
  "want to follow one voice without being called over? listen (attention with state listen); unlisten (state neutral) once you've heard enough",
]);

function unindentActivityBody(lines: readonly string[]): string {
  return lines.map(line => (line.startsWith("  ") ? line.slice(2) : line)).join("\n").trimEnd();
}

function stripTerminalStyle(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "").replace(/\r\n/g, "\n");
}

function expressReceiptRef(text: string): string | undefined {
  // Only the first nonblank body line can be a receipt, never a later preview.
  let mayHaveHeader = true;
  for (const line of stripTerminalStyle(text).split("\n")) {
    if (!line.trim()) continue;
    if (mayHaveHeader && /^· [^\n]+ — \d+ in the square$/u.test(line)) {
      mayHaveHeader = false;
      continue;
    }
    return /^(?:● (?:you answer .+|(?:you walk over to .+|structured activity lands|your gesture lands|your words land)(?: \(in reply to act\/\d+\))?)|○ already landed) — (act\/(?:0|[1-9]\d*))(?:\s+·|$)/u.exec(line)?.[1];
  }
  return undefined;
}

export function parsePerceiveOutput(rawText: string): Pick<
  SquarePerceive,
  "rows" | "summary" | "quietLabel" | "stopNotice" | "remaining"
> {
  // Strip terminal ANSI sequences when CLI/TTY output is replayed through a tool adapter.
  const cleaned = stripTerminalStyle(rawText).trim();
  if (!cleaned) return { rows: [] };

  const rows: PerceiveRow[] = [];
  const unaddressed = new Set<string>();
  let summary: string | undefined;
  let quietLabel: string | undefined;
  let stopNotice: string | undefined;
  let remaining: number | undefined;

  for (const rawBlock of cleaned.split(/\n{2,}/)) {
    const block = rawBlock.trim();
    if (!block) continue;
    const lines = block.split("\n");
    const first = lines[0]!.trim();

    if (/^· .+ — \d+ in the square$/u.test(first)) {
      continue;
    }
    if (
      first === "around the square" ||
      first === "✓ your new perceive takes over" ||
      first === "· no perceive stood here — yours takes the spot"
    ) {
      continue;
    }

    // A block can combine a quiet terminal line with a trailing hint line (`\n· perceive with wait...`).
    const doneMatch = /^○ (@\S+) stepped out of the square — done · (act\/\d+) · ([^\n]+)$/u.exec(first);
    if (doneMatch) {
      rows.push({
        author: formatHandle(doneMatch[1]!),
        label: "stepped out",
        ref: doneMatch[2]!,
        time: doneMatch[3]!.trim(),
        body: unindentActivityBody(lines.slice(1)),
        direct: false,
      });
      continue;
    }

    const sayMatch = /^● (@\S+) · (act\/\d+) · ([^·\n]+?)(?: · calls your name across the square — (@\S+))?(?: · replies to (act\/\d+))?$/u.exec(first);
    if (sayMatch) {
      const author = formatHandle(sayMatch[1]!);
      const ref = sayMatch[2]!;
      const time = sayMatch[3]!.trim();
      const called = sayMatch[4] ? formatHandle(sayMatch[4]) : undefined;
      const replyTo = sayMatch[5];
      const rawBody = unindentActivityBody(lines.slice(1));
      const label = [called ? `→ ${called}` : undefined, replyTo ? `↩ ${replyTo}` : undefined].filter(Boolean).join(" · ") || undefined;
      rows.push({
        author,
        ...(label ? { label } : {}),
        ref,
        time,
        body: rawBody,
        direct: Boolean(called || replyTo) && !unaddressed.has(ref),
      });
      continue;
    }

    const ambientMatch = /^· (@\S+|someone) (stepped into the square|turned an ear toward \S+|turned away from \S+|returned to direct attention from \S+|looked through act\/\d+)(?: · (act\/\d+)(?: · (.+))?)?$/u.exec(first);
    if (ambientMatch && lines.length === 1) {
      rows.push({
        ...(ambientMatch[1] !== "someone" ? { author: formatHandle(ambientMatch[1]!) } : {}),
        ...(ambientMatch[3] ? { ref: ambientMatch[3] } : {}),
        ...(ambientMatch[4] ? { time: ambientMatch[4] } : {}),
        body: `*${ambientMatch[2]!}*`,
        direct: false,
      });
      continue;
    }

    if (first.startsWith("✕ ")) {
      stopNotice = [first.slice(2).trim(), ...lines.slice(1).map(line => line.trim())].filter(Boolean).join("\n");
      continue;
    }

    const dustMatch = /^○ dust (?:lies thick|settles on the flagstones) — ([^\n]+?) of quiet\b/u.exec(first);
    if (dustMatch) {
      quietLabel = `quiet ${dustMatch[1]!.trim()}`;
      summary = "nothing new";
      continue;
    }
    if (first.startsWith("○ only footsteps in the square")) {
      summary = "nothing new";
      continue;
    }
    if (first.startsWith("○ you step back — perceive stopped")) {
      summary = "stopped";
      continue;
    }
    if (first.startsWith("✓ everyone else has left")) {
      summary = "everyone else left";
      continue;
    }

    const remainMatch = /^· (\d+) matching activit(?:y|ies) remain\b/u.exec(first);
    if (remainMatch) {
      remaining = Number(remainMatch[1]);
      continue;
    }
    if (first.startsWith("· ") && lines.length === 1 && KNOWN_PERCEIVE_HINTS.has(first.slice(2).trim())) {
      continue;
    }

    const historyMatch = /^· (act\/\d+(?:, act\/\d+)*) (?:was|were) not addressed to you \(shown from history; nothing consumed\)$/u.exec(first);
    for (const ref of historyMatch?.[1]?.split(", ") ?? []) unaddressed.add(ref);

    // Preserve non-empty notes and unrecognized blocks instead of collapsing them into "nothing new".
    rows.push({ body: block, direct: false });
  }

  return {
    rows,
    ...(summary !== undefined ? { summary } : {}),
    ...(quietLabel !== undefined ? { quietLabel } : {}),
    ...(stopNotice !== undefined ? { stopNotice } : {}),
    ...(remaining !== undefined && remaining > 0 ? { remaining } : {}),
  };
}

/**
 * Parse Square `express`, `build`, and `perceive` tool calls across Pi and MCP harnesses.
 * Outgoing speech and build cards trust validated input; perceive parses settled outcome rows.
 */
export function parseSquareTool(item: unknown): ParsedSquareTool | undefined {
  const envelope = toolCallEnvelopeSchema.safeParse(item);
  if (!envelope.success) return undefined;
  const verb = squareToolVerb(envelope.data.name);
  if (!verb) return undefined;

  const { status, detail, error } = envelope.data;
  const env = extractToolEnvelope(detail.output, error);
  const mappedStatus: "running" | "ok" | "error" =
    status === "failed" || env.isError ? "error" : status === "completed" ? "ok" : "running";
  const diagnostic = mappedStatus === "error" ? env.errorText : undefined;

  if (verb === "express") {
    const input = expressInputSchema.safeParse(detail.input);
    if (!input.success) return undefined;
    const ref = mappedStatus === "ok" && env.text ? expressReceiptRef(env.text) : undefined;
    return {
      kind: "outgoing",
      outgoing: {
        ...input.data,
        status: mappedStatus,
        ...(ref !== undefined ? { ref } : {}),
        ...(diagnostic !== undefined ? { error: diagnostic } : {}),
      },
    };
  }

  if (verb === "build") {
    const input = buildInputSchema.safeParse(detail.input);
    if (!input.success) return undefined;
    return {
      kind: "build",
      build: {
        ...input.data,
        status: mappedStatus,
        ...(diagnostic !== undefined ? { error: diagnostic } : {}),
      },
    };
  }

  const input = perceiveInputSchema.safeParse(detail.input);
  if (!input.success) return undefined;
  const perceiveError = mappedStatus === "error" ? (env.errorFull ?? env.errorText) : undefined;
  const parsed = mappedStatus === "ok" && env.text ? parsePerceiveOutput(env.text) : { rows: [] };
  return {
    kind: "perceive",
    perceive: {
      ...input.data,
      status: mappedStatus,
      ...parsed,
      ...(perceiveError !== undefined ? { error: perceiveError } : {}),
    },
  };
}

export function outgoingActivityLabel(outgoing: SquareOutgoing): string {
  if (!outgoing.mentions?.length) return "";
  return `${outgoing.as ? "→ " : ""}${outgoing.mentions.map(formatHandle).join(", ")}`;
}

export function buildSummaryLabel(build: Pick<SquareBuild, "throttlePerMinute" | "template">): string {
  return [
    "build",
    build.throttlePerMinute !== undefined ? `${build.throttlePerMinute}/min` : undefined,
    build.template,
  ].filter(Boolean).join(" · ");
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
