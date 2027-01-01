import assert from "node:assert/strict";
import test from "node:test";
import { squareMessageSchema } from "../shared/message.ts";
import {
  buildSummaryLabel,
  outgoingActivityLabel,
  parsePerceiveOutput,
  parseSquareTool,
  perceiveMetaLabel,
} from "../shared/square-tools.ts";

const expressInput = {
  location: "/work/design.square",
  as: "rei",
  body: "**hello** @aoi",
  mentions: ["aoi", "kei"],
  reply: "act/14",
  force: true,
  noWait: true,
};

const toolCall = (name: string, input: unknown, status = "running", output: unknown = "ok") => ({
  type: "tool_call",
  name,
  status,
  detail: { type: "unknown", input, output },
});

test("express across Pi and MCP prefixes preserves input attribution and maps timeline status", () => {
  for (const name of [
    "square_express",
    "mcp__square__express",
    "square.express",
    "square_tools.express",
    "mcp__square_tools__express",
  ]) {
    for (const [status, expected] of [["running", "running"], ["completed", "ok"], ["failed", "error"]] as const) {
      const item = status === "failed"
        ? { ...toolCall(name, expressInput, status), error: { content: [{ type: "text", text: "your words stay unsent" }] } }
        : toolCall(name, expressInput, status);
      const before = structuredClone(item);
      const parsed = parseSquareTool(item);
      assert.deepEqual(parsed, {
        kind: "outgoing",
        outgoing: {
          location: expressInput.location,
          as: "rei",
          body: expressInput.body,
          mentions: ["aoi", "kei"],
          reply: "act/14",
          status: expected,
          ...(expected === "error" ? { error: "your words stay unsent" } : {}),
        },
      });
      assert.deepEqual(squareMessageSchema.parse({ outgoing: parsed!.outgoing }), { outgoing: parsed!.outgoing });
      assert.deepEqual(item, before);
    }
  }

  // Soft tool errors (`output.isError === true` on completed MCP/Pi calls) surface as error cards.
  const softError = parseSquareTool(toolCall("mcp__square_tools__express", expressInput, "completed", {
    isError: true,
    content: [{ type: "text", text: "✕ your words stay unsent — someone spoke while you were away\n· perceive first" }],
  }));
  assert.equal(softError?.kind, "outgoing");
  assert.equal(softError.outgoing.status, "error");
  assert.equal(softError.outgoing.error, "✕ your words stay unsent — someone spoke while you were away");
});

test("only a successful express receipt supplies an outgoing activity reference", () => {
  const header = "· .square/design.square — 3 in the square\n\n";
  const landed = "● you walk over to @aoi, @kei — act/37";
  const preview = "Unread context · preview only, not consumed\n· @aoi · act/15\n  first line\n● your words land — act/999";
  const parse = (status: string, output: unknown) => {
    const parsed = parseSquareTool(toolCall("square_express", expressInput, status, output));
    assert.equal(parsed?.kind, "outgoing");
    const { outgoing } = parsed;
    assert.deepEqual(squareMessageSchema.parse({ outgoing }), { outgoing });
    return outgoing;
  };
  assert.equal(parse("completed", { content: [{ type: "text", text:
    `\x1b[2m${header}\x1b[0m${landed}\x1b[2m · 2/5\x1b[0m\n\n${preview}`,
  }] })?.ref, "act/37");
  assert.equal(parse("completed", `\r\n \t\r\n${landed}`)?.ref, "act/37");
  assert.equal(parse("completed", `\n${header} \t\n\n${landed}`)?.ref, "act/37");
  assert.equal(parse("completed", `${header}○ already landed — act/37 · not sent again`)?.ref, "act/37");
  assert.equal(parse("completed", "● structured activity lands — act/0")?.ref, "act/0");
  assert.equal(parse("completed", "● you answer @aoi (act/14) and walk over to @kei — act/37")?.ref, "act/37");
  assert.equal(parse("completed", "● your words land (in reply to act/14) — act/37")?.ref, "act/37");
  for (const text of [
    preview, `\n${header}\n${preview}`, `${header}✕ your words stay unsent\n\n${preview}`,
    `${header}Arbitrary output mentions act/37\n\n${landed}`, `${header}${header}${landed}`,
    "● your words land — act/037",
    "● your words land — act/37 trailing text",
  ]) assert.equal(parse("completed", text)?.ref, undefined);
  assert.equal(parse("running", landed)?.ref, undefined);
  assert.equal(parse("failed", landed)?.ref, undefined);
  assert.equal(parse("completed", { isError: true, text: landed })?.ref, undefined);
});

test("outgoingActivityLabel reflects only validated input without inferring from output", () => {
  const parsed = parseSquareTool(
    toolCall("square_express", { location: "design", body: "" }, "completed", "✕ act/999 from rei @aoi"),
  );
  assert.deepEqual(parsed, { kind: "outgoing", outgoing: { location: "design", body: "", status: "ok" } });
  assert.equal(outgoingActivityLabel(parsed!.outgoing), "");
  const base = { location: "design", body: "hello", status: "running" as const };
  assert.equal(outgoingActivityLabel({ ...base, as: "rei", mentions: ["aoi", "@kei"] }), "→ @aoi, @kei");
  assert.equal(outgoingActivityLabel({ ...base, mentions: ["rei"] }), "@rei");
  assert.equal(outgoingActivityLabel({ ...base, reply: "act/14" }), "");
});

test("build cards retain warmup and throttle but ignore a saved hard cap", () => {
  const buildInput = {
    location: ".square/zone1.square",
    markdown: "# Zone 1\nCoordinate tolerances.",
    throttlePerMinute: 12,
    template: "brainstorm",
  };
  const parsed = parseSquareTool(toolCall("mcp__square_tools__build", { ...buildInput, hardCap: 100 }, "completed"));
  assert.deepEqual(parsed, {
    kind: "build",
    build: { ...buildInput, status: "ok" },
  });
  assert.equal(buildSummaryLabel(parsed!.build), "build · 12/min · brainstorm");
  assert.equal(buildSummaryLabel({}), "build");
  assert.deepEqual(squareMessageSchema.parse({ build: parsed!.build }), { build: parsed!.build });
});

test("perceive parses live activity rows, presence-only speech, quiet waits, and blocked stops", () => {
  const activeOutput = [
    "· .square/zone1.square — 4 in the square",
    "● @builder · act/18 · 2m ago · calls your name across the square — @faye · replies to act/17\n  *pins controls* starting contours\n  line two",
    "● @rei · act/19 · 1m ago\n  talked to @scout and @builder",
    "○ @scout stepped out of the square — done · act/20 · just now",
    "· act/21, act/22 were not addressed to you (shown from history; nothing consumed)",
    "· @aoi stepped into the square · act/21 · just now",
    "● @aoi · act/22 · just now · replies to act/18\n  reply from history",
    "· quiet is welcome too — listening is being here",
    "· 2 matching activities remain — perceive again to take in more",
  ].join("\n\n");

  const perceived = parseSquareTool(
    toolCall("square_perceive", { location: ".square/zone1.square", as: "faye", mention: true, wait: "30s" }, "completed", activeOutput),
  );
  assert.equal(perceived?.kind, "perceive");
  assert.equal(perceiveMetaLabel(perceived.perceive), "@faye · mentions · wait 30s");
  assert.equal(perceived.perceive.remaining, 2);
  assert.deepEqual(perceived.perceive.rows, [
    {
      author: "@builder",
      label: "→ @faye · ↩ act/17",
      ref: "act/18",
      time: "2m ago",
      body: "*pins controls* starting contours\nline two",
      direct: true,
    },
    {
      author: "@rei",
      ref: "act/19",
      time: "1m ago",
      body: "talked to @scout and @builder",
      direct: false,
    },
    {
      author: "@scout",
      label: "stepped out",
      ref: "act/20",
      time: "just now",
      body: "",
      direct: false,
    },
    { body: "· act/21, act/22 were not addressed to you (shown from history; nothing consumed)", direct: false },
    {
      author: "@aoi",
      ref: "act/21",
      time: "just now",
      body: "*stepped into the square*",
      direct: false,
    },
    { author: "@aoi", label: "↩ act/18", ref: "act/22", time: "just now", body: "reply from history", direct: false },
  ]);
  assert.deepEqual(squareMessageSchema.parse({ perceive: perceived.perceive }), { perceive: perceived.perceive });

  const quiet = parsePerceiveOutput([
    "· .square/zone1.square — 2 in the square",
    "○ dust settles on the flagstones — 30s of quiet\n· perceive with wait to keep listening",
    "around the square\n  ● @rei is nearby · 2m ago",
  ].join("\n\n"));
  assert.deepEqual(quiet, { rows: [], summary: "nothing new", quietLabel: "quiet 30s" });

  const blocked = parsePerceiveOutput("· .square/zone1.square — 2 in the square\n\n✕ you are already perceiving\n  · use perceive with wait and replace to take over");
  assert.deepEqual(blocked, {
    rows: [],
    stopNotice: "you are already perceiving\n· use perceive with wait and replace to take over",
  });

  // Unknown non-empty blocks beneath a square path heading (including unrecognized `· ` lines) surface verbatim.
  const unknownBlock = parsePerceiveOutput("· .square/zone1.square — 2 in the square\n\n· unexpected host diagnostic");
  assert.deepEqual(unknownBlock, {
    rows: [{ body: "· unexpected host diagnostic", direct: false }],
  });
});

test("unrelated tools, invalid inputs, non-unknown details, and unknown statuses stay native", () => {
  for (const name of ["codemode", "square_join", "express", "other_square_express", "mcp__other__build"]) {
    assert.equal(parseSquareTool(toolCall(name, expressInput)), undefined);
  }
  for (const bad of [null, {}, { body: "hi" }, { location: "design" }, { ...expressInput, body: 1 }, { ...expressInput, mentions: "aoi" }]) {
    assert.equal(parseSquareTool(toolCall("square_express", bad)), undefined);
  }
  assert.equal(parseSquareTool(toolCall("square_build", { location: ".square/a.square" })), undefined);
  assert.equal(parseSquareTool(toolCall("square_perceive", { as: "faye" })), undefined);
  assert.equal(parseSquareTool({ ...toolCall("square_express", expressInput), type: "assistant_message" }), undefined);
  assert.equal(parseSquareTool({ ...toolCall("square_express", expressInput), detail: { type: "plain_text", text: "hi" } }), undefined);
  assert.equal(parseSquareTool(toolCall("square_express", expressInput, "queued")), undefined);
});
