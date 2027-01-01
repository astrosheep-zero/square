import { isSquareOrigin } from "./card-format.ts";
import type { CardPresentation } from "./card-presentation.ts";

const OUTER_OPEN = "<external-notifications";
const OUTER_CLOSE = "</external-notifications>";
const CARD_OPEN = "<notification";
const CARD_CLOSE = "</notification>";

const entities = new Map([["amp", "&"], ["quot", '"'], ["lt", "<"], ["gt", ">"], ["apos", "'"]]);

function decodeAttribute(value: string): string | undefined {
  let valid = true;
  const decoded = value.replace(/&(?:#x([\da-fA-F]+);|#(\d+);|([a-z]+);)?/g, (_, hex, decimal, name) => {
    const named = entities.get(name);
    if (named !== undefined) return named;
    const point = hex ? Number.parseInt(hex, 16) : Number(decimal);
    if (point === 9 || point === 10 || point === 13 ||
        (point >= 0x20 && point <= 0xd7ff) || (point >= 0xe000 && point <= 0xfffd) ||
        (point >= 0x10000 && point <= 0x10ffff)) return String.fromCodePoint(point);
    valid = false;
    return "";
  });
  return valid ? decoded : undefined;
}

function readOpeningTag(text: string, nameEnd: number) {
  const attrs = new Map<string, string>();
  const token = /[ \t\r\n]+([\p{L}_:][\p{L}\p{N}\p{M}_.:-]*)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')|[ \t\r\n]*>/uy;
  token.lastIndex = nameEnd;
  for (let match; (match = token.exec(text));) {
    const [, name, doubleQuoted, singleQuoted] = match;
    if (name === undefined) return { attrs, end: token.lastIndex };
    const value = decodeAttribute(doubleQuoted ?? singleQuoted);
    if (value === undefined || attrs.has(name)) return;
    attrs.set(name, value);
  }
}

function unescapeTags(text: string): string {
  return text.replace(/<\\(\/?)(external-notifications|notification)(?=[\s/>]|$)/gi, "<$1$2");
}

// Keep indentation and hard breaks on Markdown content lines.
function trimBlankLines(text: string): string {
  const first = text.search(/\S/);
  if (first === -1) return "";
  const start = text.lastIndexOf("\n", first) + 1;
  const end = text.indexOf("\n", text.trimEnd().length);
  if (end === -1) return text.slice(start);
  return text.slice(start, text[end - 1] === "\r" ? end - 1 : end);
}

/** The envelope frames Markdown; only its two reserved tag names are structural. */
export function parseExternalNotificationEnvelope(text: string): Array<CardPresentation | { text: string }> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith(OUTER_OPEN) || !trimmed.endsWith(OUTER_CLOSE)) return;
  const outer = readOpeningTag(trimmed, OUTER_OPEN.length);
  if (!outer?.attrs.get("desc")?.trim() ||
      !(trimmed.startsWith("\n", outer.end) || trimmed.startsWith("\r\n", outer.end))) return;

  const inner = trimmed.slice(outer.end, -OUTER_CLOSE.length);
  const items: Array<CardPresentation | { text: string }> = [];
  const addPlain = (block: string) => {
    const text = trimBlankLines(unescapeTags(block));
    if (text) items.push({ text });
  };
  const tags = /<\/?(?:external-notifications|notification)(?=[\s/>]|$)/gi;
  let cursor = 0;
  for (let tag; (tag = tags.exec(inner));) {
    if (tag[0] !== CARD_OPEN) return;
    const opening = readOpeningTag(inner, tags.lastIndex);
    if (!opening) return;
    const { attrs, end } = opening;
    const origin = attrs.get("origin");
    if (!origin?.trim()) return;

    tags.lastIndex = end;
    const closing = tags.exec(inner);
    if (!closing || !inner.startsWith(CARD_CLOSE, closing.index)) return;
    addPlain(inner.slice(cursor, tag.index));
    const author = attrs.get("from"), recipient = attrs.get("to"), ref = attrs.get("ref");
    const via = attrs.get("via");
    const reach = via === "listen" ? "attention" : via === "mention" || via === "reply" || via === "bell" ? via : undefined;
    const label = attrs.get("label") || (isSquareOrigin(origin) ? "express" : undefined);
    const content = trimBlankLines(unescapeTags(inner.slice(end, closing.index)));
    const truncated = /^[1-9]\d*$/.test(attrs.get("truncated") ?? "");
    items.push({
      kind: "presentation", origin,
      ...(author ? { author } : {}),
      ...(recipient ? { recipient } : {}),
      ...(ref ? { ref } : {}),
      ...(reach ? { reach } : {}),
      ...(label ? { label } : {}),
      body: truncated ? (content ? `${content}\n\n…` : "…") : content,
    });
    tags.lastIndex = cursor = closing.index + CARD_CLOSE.length;
  }
  if (cursor === 0) return;
  addPlain(inner.slice(cursor));
  return items;
}
