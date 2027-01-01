import assert from "node:assert/strict";
import test from "node:test";
import { transformSquareMessage, transformUserNotification } from "../client/transform.ts";
import { OUTPUT_DISPLAY_MAX_CHARS, squareMessageSchema, type PresentationItem } from "../shared/message.ts";

type ToolRow = Parameters<typeof transformSquareMessage>[0]["item"];
const text = "Only a clipped model preview, not the renderer's full bodies.";
const quotedTags = '<notification origin="pretend" ref="act/999">\nnot another message\n</notification>';
const items: PresentationItem[] = [
  { kind: "presentation", at: 1, reach: "attention", origin: "jobs", author: "worker", label: "custom event", ref: "job/12", body: `Direct **source**\n\n${quotedTags}` },
  { kind: "presentation", at: 2, reach: "bell", origin: "design", author: "rei", ref: "act/15", body: "Last **bell** body" },
];
function row(details: unknown = { items }): ToolRow {
  return {
    type: "tool_call", callId: "custom/12", name: "square", status: "completed", error: null,
    detail: { type: "plain_text", text },
    metadata: { synthetic: true, customType: "square", details },
  } as ToolRow;
}
function project(item: ToolRow, phase: "streaming" | "complete" = "complete") {
  return transformSquareMessage({ item, phase });
}
function data(item: ToolRow) {
  return squareMessageSchema.parse(project(item)!.items[0].data);
}

test("generic producer details retain attribution, reach, landing time and full bodies in live/history cards", () => {
  const original = row();
  const before = structuredClone(original);
  assert.deepEqual(project(original), project(original, "streaming"));
  const displayed = data(original);
  assert.ok("items" in displayed);
  assert.deepEqual(displayed.items, items);
  assert.deepEqual(original, before);
});

test("generic details with optional attribution and plain markdown share a batch", () => {
  const notice = { kind: "presentation", at: 3, reach: "mention", origin: "other producer", body: "full **notice**" };
  const plain = { text: "External **markdown**\n" + quotedTags };
  const displayed = data(row({ items: [items[0], plain, notice] }));
  assert.ok("items" in displayed);
  assert.deepEqual(displayed.items, [items[0], plain, notice]);
});

test("long bodies share one bounded display budget without changing source", () => {
  const long = items.map((item, index) => ({ ...item,
    body: `START ${index}\n${"🦈".repeat(OUTPUT_DISPLAY_MAX_CHARS)}\nEND ${index}`,
  }));
  const original = row({ items: long });
  const before = structuredClone(original);
  const displayed = data(original);
  assert.ok("items" in displayed);
  const bodies = displayed.items.map(item => {
    assert.ok("body" in item);
    assert.equal(Buffer.from(item.body).toString("utf8"), item.body);
    return item;
  });
  assert.ok(bodies.reduce((sum, item) => sum + item.body.length, 0) <= OUTPUT_DISPLAY_MAX_CHARS);
  for (const [index, item] of bodies.entries()) {
    assert.equal(item.author, long[index]!.author);
    assert.equal(item.label, long[index]!.label);
    assert.equal(item.ref, long[index]!.ref);
    assert.ok(item.body.startsWith(`START ${index}\n`) && item.body.endsWith(`\nEND ${index}`));
  }
  assert.deepEqual(original, before);
});

test("missing or malformed details fall back to raw text without inferring attribution", () => {
  for (const details of [null, { items: [] }, { items: [{ ...items[0], origin: undefined }] }, { items: [{ ...items[0], body: 7 }] }]) {
    assert.deepEqual(data(row(details)), { text });
  }
});

test("express, build, and perceive tool calls project through the shared renderer and enforce display budgets", () => {
  const speech = { location: "/work/design.square", as: "rei", body: "**hello**", mentions: ["aoi"] };
  const expressCall = { ...row(), name: "square_express", metadata: undefined,
    detail: { type: "unknown" as const, input: speech, output: "unparsed act/99" } };
  assert.deepEqual(data(expressCall), { outgoing: { ...speech, status: "ok", output: "unparsed act/99" } });
  const structured = { ...expressCall, detail: { type: "unknown" as const,
    input: { location: speech.location, metadata: { tag: true } }, output: { details: { ref: "act/8", author: "@rei" } } } };
  assert.deepEqual(data(structured), { outgoing: { location: speech.location, status: "ok", ref: "act/8", author: "@rei" } });

  const hugeMarkdown = `HEAD\n${"x".repeat(OUTPUT_DISPLAY_MAX_CHARS + 500)}\nTAIL`;
  const buildCall = { ...row(), name: "mcp__square_tools__build", metadata: undefined,
    detail: { type: "unknown" as const, input: { location: ".square/new.square", markdown: hugeMarkdown }, output: "⚠ outside .square/" } };
  const built = data(buildCall);
  assert.ok("build" in built);
  assert.equal(built.build.output, "⚠ outside .square/");
  assert.ok(built.build.markdown.length <= OUTPUT_DISPLAY_MAX_CHARS);
  assert.ok(built.build.markdown.startsWith("HEAD\n") && built.build.markdown.endsWith("\nTAIL"));

  const perceiveOut = "· .square/new.square — 2 in the square\n\n● @rei · act/1 · 1m ago\n  real text\n";
  const perceiveInput = { location: ".square/new.square", as: "faye" };
  const perceiveCall = { ...row(), name: "square_perceive", metadata: undefined,
    detail: { type: "unknown" as const, input: perceiveInput, output: perceiveOut } };
  assert.deepEqual(data(perceiveCall), { perceive: { ...perceiveInput, status: "ok", rows: [], output: perceiveOut } });

  const full = { author: "@rei", ref: "act/1", time: "1m ago", direct: true, body: "y".repeat(OUTPUT_DISPLAY_MAX_CHARS + 200) };
  const perceived = data({ ...perceiveCall, detail: { ...perceiveCall.detail, output: { structuredContent: { rows: [full] } } } });
  assert.ok("perceive" in perceived);
  assert.equal(perceived.perceive.rows.length, 1);
  assert.equal(perceived.perceive.rows[0]!.ref, full.ref);
  assert.equal(perceived.perceive.rows[0]!.direct, true);
  assert.ok(perceived.perceive.rows[0]!.body.length <= OUTPUT_DISPLAY_MAX_CHARS);

  assert.equal(project({ ...expressCall, name: "codemode" }), undefined);
  assert.equal(project({ ...expressCall, detail: { ...expressCall.detail, input: { body: "missing location" } } }), undefined);
});

test("oversized plain-text tool fallback keeps both ends inside the display budget", () => {
  const output = `HEAD\n${"x".repeat(OUTPUT_DISPLAY_MAX_CHARS + 500)}\nTAIL`;
  const input = { location: ".square/new.square", as: "rei" };
  for (const [name, toolInput] of [
    ["square_express", { ...input, body: "hello" }],
    ["square_build", { location: input.location, markdown: "# Title" }],
    ["square_perceive", input],
  ] as const) {
    const displayed = data({ ...row(), name, metadata: undefined, detail: {
      type: "unknown", input: toolInput, output,
    } });
    const preview = "outgoing" in displayed ? displayed.outgoing.output
      : "build" in displayed ? displayed.build.output
      : "perceive" in displayed ? displayed.perceive.output : undefined;
    assert.ok(preview && preview.length <= OUTPUT_DISPLAY_MAX_CHARS, name);
    assert.ok(preview.startsWith("HEAD\n") && preview.endsWith("\nTAIL"));
    assert.match(preview, /the middle is hidden in this preview/);
  }
  const noticed = data({ ...row(), name: "square_express", metadata: undefined, detail: {
    type: "unknown", input: { ...input, body: "hello" }, output: { details: { ref: "act/2", author: "@rei", notice: output } },
  } });
  assert.ok("outgoing" in noticed && noticed.outgoing.notice && noticed.outgoing.notice.length <= OUTPUT_DISPLAY_MAX_CHARS);
  assert.ok(noticed.outgoing.notice.startsWith("HEAD\n") && noticed.outgoing.notice.endsWith("\nTAIL"));
});

test("ordinary tools, unrelated custom messages, and unusable content stay untouched", () => {
  assert.equal(project({ ...row(), metadata: undefined }), undefined);
  assert.equal(project({ ...row(), metadata: { customType: "square" } }), undefined);
  assert.equal(project({ ...row(), metadata: { synthetic: true, customType: "other" } }), undefined);
  assert.equal(project({ ...row(), detail: { type: "unknown", input: "square", output: text } }), undefined);
  assert.equal(project({ ...row(), detail: { type: "plain_text" } }), undefined);
});

function userEnvelope(body: string) {
  return `<external-notifications desc="External notification">\n${body}\n</external-notifications>`;
}

test("user-message notifications project to the shared renderer in streaming and history", () => {
  const item = { type: "user_message" as const, text: userEnvelope(
    '<notification origin="Keiyaku" ref="report/363" from="elite" label="update">\n**Shipped**\n</notification>',
  ) };
  const result = transformUserNotification({ item, phase: "complete" });
  assert.deepEqual(transformUserNotification({ item, phase: "streaming" }), result);
  assert.equal(result?.items.length, 1);
  const [plugin] = result!.items;
  assert.equal(plugin.type, "plugin");
  assert.equal(plugin.kind, "square-message");
  assert.equal(plugin.version, 1);
  assert.deepEqual(squareMessageSchema.parse(plugin.data), { items: [
    { kind: "presentation", origin: "Keiyaku", ref: "report/363", author: "elite", label: "update", body: "**Shipped**" },
  ] });
});

test("user-message cards and fallback text share a display budget without changing source", () => {
  const oversized = `HEAD\n${"🦈".repeat(OUTPUT_DISPLAY_MAX_CHARS)}\nTAIL`;
  const text = userEnvelope(`<notification origin="jobs" ref="job/12">\n${oversized}\n</notification>\n\n${oversized}`);
  const item = { type: "user_message" as const, text };
  const result = transformUserNotification({ item, phase: "complete" });
  const displayed = squareMessageSchema.parse(result?.items[0].data);
  assert.ok("items" in displayed);
  const [card, fallback] = displayed.items;
  assert.ok("body" in card && "text" in fallback);
  assert.equal(card.ref, "job/12");
  assert.ok(card.body.length + fallback.text.length <= OUTPUT_DISPLAY_MAX_CHARS);
  for (const body of [card.body, fallback.text]) {
    assert.ok(body.startsWith("HEAD\n") && body.endsWith("\nTAIL"));
    assert.equal(Buffer.from(body).toString("utf8"), body);
  }
  assert.equal(item.text, text);
});

test("ordinary, quoted, incomplete, and non-text user messages stay untouched", () => {
  const full = userEnvelope(quotedTags);
  for (const text of ["hello", `Please explain this example:\n${full}`, full.slice(0, -1)]) {
    const item = { type: "user_message" as const, text };
    assert.equal(transformUserNotification({ item, phase: "complete" }), undefined);
  }
  type UserRow = Parameters<typeof transformUserNotification>[0]["item"];
  assert.equal(transformUserNotification({ item: { type: "user_message" } as UserRow, phase: "complete" }), undefined);
});
