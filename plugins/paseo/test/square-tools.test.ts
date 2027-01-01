import assert from "node:assert/strict";
import test from "node:test";
import { squareMessageSchema } from "../shared/message.ts";
import { buildSummaryLabel, outgoingActivityLabel, parseSquareTool, perceiveMetaLabel } from "../shared/square-tools.ts";

const location = "/work/design.square";
const speech = { location, as: "rei", body: "**hello** @aoi", mentions: ["aoi"], reply: "act/14" };
const sense = { location, as: "aoi", wait: "30s" };
const content = (text: string) => [{ type: "text", text }];
const toolCall = (name: string, input: unknown, output?: unknown, status = "completed") => ({
  type: "tool_call",
  name,
  status,
  detail: { type: "unknown", input, output },
});

function outgoing(output: unknown, input: unknown = speech, status = "completed", name = "square_express") {
  const parsed = parseSquareTool(toolCall(name, input, output, status));
  assert.equal(parsed?.kind, "outgoing");
  return parsed.outgoing;
}
function perceive(output: unknown, name = "square_perceive") {
  const parsed = parseSquareTool(toolCall(name, sense, output));
  assert.equal(parsed?.kind, "perceive");
  return parsed.perceive;
}

const row = { author: "@rei", ref: "act/12", time: "just now", body: "**hello**\n\n  second line", direct: true };

test("known provider envelopes retain validated receipt and perceive card facts", () => {
  const receipt = {
    ref: "act/0",
    author: "@rei",
    label: "↩ @aoi act/14 → @faye",
    notice: "⚠ @ghost is not in this square.",
  };
  const messySpeech = { ...speech, mentions: ["rei", "aoi", "faye", "faye", "ghost"], force: true, noWait: true };
  for (const [prefix, wrap] of [
    ["square_", (card: unknown) => ({ details: card, content: content("Pi words") })],
    ["square.", (card: unknown) => ({ structuredContent: card, content: content("Codex words") })],
    ["mcp__square_tools__", (card: unknown) => ({ result: { structuredContent: card, content: content("MCP words") } })],
  ] as const) {
    const sent = outgoing(wrap(receipt), messySpeech, "completed", `${prefix}express`);
    const { mentions: _submitted, ...expectedInput } = speech;
    assert.deepEqual(sent, { ...expectedInput, status: "ok", ...receipt });
    assert.equal(outgoingActivityLabel(sent), receipt.label);
    const plain = outgoing(wrap({ ref: "act/1", author: "@rei", notice: receipt.notice }),
      { location, as: "rei", body: "hi", mentions: ["ghost"] }, "completed", `${prefix}express`);
    assert.equal(plain.mentions, undefined);
    assert.equal(outgoingActivityLabel(plain), "");
    assert.equal(plain.notice, receipt.notice);
    const facts = { rows: [row], stopNotice: "notice", remaining: 2 };
    const received = perceive(wrap(facts), `${prefix}perceive`);
    assert.deepEqual(received, { ...sense, status: "ok", ...facts });
    assert.deepEqual(squareMessageSchema.parse({ perceive: received }), { perceive: received });
    assert.equal(perceiveMetaLabel(received), "@aoi · wait 30s");
  }
  const quiet = { rows: [], summary: "nothing new", quietLabel: "quiet 2m" };
  assert.deepEqual(perceive({ details: quiet }), { ...sense, status: "ok", ...quiet });
});

test("legacy, stripped and invalid results retain verbatim text without deriving card facts", () => {
  const raw = "  → @ghost\r\n● your words land — act/37\n\n○ dust lies thick — 2h of quiet\n";
  const styled = `\x1b[38;5;244m${raw}\x1b[0m`;
  for (const output of [raw, { content: content(styled) }, { result: { output: raw } },
    { structuredContent: { ref: "act/037", author: "@rei" }, content: content(raw) },
    { details: { ref: "act/37" }, text: raw },
    { details: { ref: "act/37", author: "@rei", recipient: "ghost" }, text: raw },
  ]) assert.deepEqual(outgoing(output, { location, body: "hello" }), { location, body: "hello", status: "ok", output: raw });

  for (const output of [raw, { content: content(styled) }, { result: { output: raw } },
    { structuredContent: { rows: [row], remaining: 0 }, content: content(raw) },
    { details: { rows: [{ ...row, ref: "act/9007199254740992" }] }, text: raw },
    { details: { rows: [{ ...row, fullBody: "hidden data" }] }, text: raw },
  ]) assert.deepEqual(perceive(output), { ...sense, status: "ok", rows: [], output: raw });

  // Machine-looking plain text cannot be promoted to a structured payload.
  assert.equal(outgoing('{"ref":"act/37"}').ref, undefined);
  assert.deepEqual(perceive('{"rows":[],"summary":"made up"}').rows, []);
  assert.equal(parseSquareTool(toolCall("square_perceive", sense, { details: {} })), undefined);
});

test("errors and running calls never gain activity references from payloads", () => {
  const text = "✕ your words stay unsent\n· perceive first";
  assert.equal(outgoing({ details: { ref: "act/37", author: "@rei" } }, speech, "running").ref, undefined);
  assert.deepEqual(outgoing({ isError: true, structuredContent: { ref: "act/37", author: "@rei" }, content: content(text) }), {
    ...speech, status: "error", error: text,
  });
  assert.deepEqual(perceive({ result: { isError: true, details: { rows: [row] }, content: content(text) } }), {
    ...sense, status: "error", rows: [], error: text,
  });
});

test("metadata-only express uses input without exposing metadata as a body", () => {
  const metadata = { tag: [1, null] };
  for (const body of [undefined, ""]) {
    const input = { location, metadata, ...(body === undefined ? {} : { body }) };
    assert.deepEqual(outgoing("structured activity lands — act/37", input), {
      location, ...(body === undefined ? {} : { body }), status: "ok", output: "structured activity lands — act/37",
    });
    assert.equal(outgoing({ details: { ref: "act/37", author: "@rei" } }, input).ref, "act/37");
  }
});

test("build cards retain context, throttle, and real output text while ignoring legacy template input", () => {
  const input = { location, markdown: "# Design", throttlePerMinute: 12 };
  const warning = "✓ built\n⚠ not inside .square/ — list will not discover it";
  const parsed = parseSquareTool(toolCall("mcp__square__build", { ...input, template: "old" }, { content: content(warning) }));
  assert.equal(parsed?.kind, "build");
  assert.deepEqual(parsed.build, { ...input, status: "ok", output: warning });
  assert.equal(buildSummaryLabel(parsed.build), "build · 12/min");
});

test("unrelated tools or invalid inputs stay native", () => {
  for (const name of ["codemode", "square_join", "express", "other_square_express"]) {
    assert.equal(parseSquareTool(toolCall(name, speech)), undefined);
  }
  for (const bad of [null, {}, { body: "hi" }, { location }, { location, metadata: [] }, { ...speech, body: 1 }]) {
    assert.equal(parseSquareTool(toolCall("square_express", bad)), undefined);
  }
  assert.equal(parseSquareTool(toolCall("square_perceive", { as: "aoi" })), undefined);
});
