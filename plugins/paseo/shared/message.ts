import { z } from "zod";
import { isCardPresentation, type CardPresentation } from "./card-presentation.ts";
import { squareBuildSchema, squareOutgoingSchema, squarePerceiveSchema } from "./square-tools.ts";

/** Aggregate client display budget, including omission lines; source history stays unchanged. */
export const OUTPUT_DISPLAY_MAX_CHARS = 32_000;
export function outputPreview(text: string, maxChars = OUTPUT_DISPLAY_MAX_CHARS): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const middle = "\n\n… Showing the beginning and end; the middle is hidden in this preview. …\n\n";
  if (maxChars <= middle.length) return text.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
  const headChars = Math.floor((maxChars - middle.length) / 2);
  const head = text.slice(0, headChars).replace(/[\uD800-\uDBFF]$/, "");
  const tail = text.slice(-(maxChars - middle.length - headChars)).replace(/^[\uDC00-\uDFFF]/, "");
  return head + middle + tail;
}

const presentationItemSchema = z.custom<CardPresentation>(isCardPresentation);
export const squareCardDetailsSchema = z.object({
  items: z.array(z.union([presentationItemSchema, z.object({ text: z.string() })])).min(1),
});
export const squareMessageSchema = z.union([
  z.object({ outgoing: squareOutgoingSchema }),
  z.object({ build: squareBuildSchema }),
  z.object({ perceive: squarePerceiveSchema }),
  squareCardDetailsSchema,
  z.object({ text: z.string() }),
]);
export type SquareMessageData = z.output<typeof squareMessageSchema>;
export type PresentationItem = z.output<typeof presentationItemSchema>;
