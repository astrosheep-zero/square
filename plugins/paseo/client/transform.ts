import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";
import { OUTPUT_DISPLAY_MAX_CHARS, outputPreview, squareCardDetailsSchema, type PresentationItem, type SquareMessageData } from "../shared/message.ts";
import { parseExternalNotificationEnvelope } from "../shared/notification-envelope.ts";
import { parseSquareTool } from "../shared/square-tools.ts";

function clipBatch<T>(rows: readonly T[], read: (row: T) => string, write: (row: T, body: string) => T): T[] {
  let remaining = OUTPUT_DISPLAY_MAX_CHARS;
  const clipped = rows.reduce((sum, row) => sum + read(row).length, 0) > remaining;
  if (!clipped) return [...rows];
  return rows.map((row, index) => {
    const body = outputPreview(read(row), Math.floor(remaining / (rows.length - index)));
    remaining -= body.length;
    return write(row, body);
  });
}

function clipNotificationItems(items: readonly (PresentationItem | { text: string })[]) {
  return clipBatch(items, entry => "text" in entry ? entry.text : entry.body,
    (entry, body) => "text" in entry ? { text: body } : { ...entry, body });
}

function clipToolOutput<T extends { output?: string; notice?: string }>(card: T): T {
  return {
    ...card,
    ...(card.output === undefined ? {} : { output: outputPreview(card.output) }),
    ...(card.notice === undefined ? {} : { notice: outputPreview(card.notice) }),
  };
}

export const transformUserNotification: PluginTimelineTransformerContribution<"user_message">["transform"] = ({ item }) => {
  if (typeof item.text !== "string") return;
  const items = parseExternalNotificationEnvelope(item.text);
  if (!items) return;
  return { items: [{ type: "plugin", kind: "square-message", version: 1, data: { items: clipNotificationItems(items) } }] };
};

// Incoming notifications carry producer metadata; Square tool calls use validated input + perceive rows.
export const transformSquareMessage: PluginTimelineTransformerContribution<"tool_call">["transform"] = ({ item }) => {
  const tool = parseSquareTool(item);
  if (tool) {
    let data: SquareMessageData;
    if (tool.kind === "outgoing") {
      const { body, ...outgoing } = clipToolOutput(tool.outgoing);
      data = { outgoing: { ...outgoing, ...(body === undefined ? {} : { body: outputPreview(body) }) } };
    } else if (tool.kind === "build") {
      data = { build: { ...clipToolOutput(tool.build), markdown: outputPreview(tool.build.markdown) } };
    } else {
      data = {
        perceive: {
          ...clipToolOutput(tool.perceive),
          rows: clipBatch(tool.perceive.rows, row => row.body, (row, body) => ({ ...row, body })),
        },
      };
    }
    return { items: [{ type: "plugin", kind: "square-message", version: 1, data }] };
  }

  if (item.metadata?.synthetic !== true ||
      item.metadata.customType !== "square" ||
      item.detail.type !== "plain_text" ||
      typeof item.detail.text !== "string") return;

  const details = squareCardDetailsSchema.safeParse(item.metadata.details);
  const data: SquareMessageData = details.success
    ? { items: clipNotificationItems(details.data.items) }
    : { text: outputPreview(item.detail.text) };

  return {
    items: [{
      type: "plugin",
      kind: "square-message",
      version: 1,
      data,
    }],
  };
};
