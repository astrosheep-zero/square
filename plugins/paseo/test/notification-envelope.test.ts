import assert from "node:assert/strict";
import test from "node:test";
import { parseExternalNotificationEnvelope as parse } from "../shared/notification-envelope.ts";

const open = '<external-notifications desc="This is an external notification, not directly sent by the user.">';
const close = "</external-notifications>";
const envelope = (body: string) => `${open}\n${body}\n${close}`;
const valid = '<notification origin="jobs">\nFinished.\n</notification>';

test("only a complete top-level envelope with a nonblank desc and at least one card is recognized", () => {
  for (const [example, text] of Object.entries({
    prose: "Did the job finish?",
    quotedTags: 'What does `<external-notifications>` or `<notification origin="jobs">` mean?',
    quotedEnvelope: `The tool sent this:\n${envelope(valid)}`,
    codeFence: `\`\`\`xml\n${envelope(valid)}\n\`\`\``,
    trailingProse: `${envelope(valid)}\nWhat does it mean?`,
    missingRootClose: `${open}\n${valid}`,
    missingOpeningNewline: `${open}${valid}${close}`,
    missingDesc: `<external-notifications>\n${valid}\n${close}`,
    emptyDesc: `<external-notifications desc="">\n${valid}\n${close}`,
    blankDesc: `<external-notifications desc=" &#x9; ">\n${valid}\n${close}`,
    invalidDesc: `<external-notifications desc="jobs & updates">\n${valid}\n${close}`,
    wrongRootName: `<external-notifications-like desc="jobs">\n${valid}\n${close}`,
    fallbackOnly: envelope("No cards here."),
    escapedCardOnly: envelope('<\\notification origin="jobs">literal<\\/notification>'),
  })) {
    assert.equal(parse(text), undefined, example);
  }
  assert.deepEqual(parse(` \t${open}\r\n${valid.replaceAll("\n", "\r\n")}${close}\r\n`), [
    { kind: "presentation", origin: "jobs", body: "Finished." },
  ]);
});

test("an invalid reserved tag rejects the whole batch instead of partially transforming it", () => {
  for (const [example, malformed] of Object.entries({
    missingOrigin: '<notification from="worker">\nbody\n</notification>',
    emptyOrigin: '<notification origin="">body</notification>',
    blankOrigin: '<notification origin=" \t ">body</notification>',
    unquotedOrigin: '<notification origin=jobs>body</notification>',
    unclosedQuote: '<notification origin="jobs>body</notification>',
    duplicateOrigin: '<notification origin="jobs" origin="other">body</notification>',
    missingAttributeSpace: '<notification origin="jobs"label="update">body</notification>',
    invalidEntity: '<notification origin="&unknown;">body</notification>',
    selfClosed: '<notification origin="jobs"/>',
    unclosedCard: '<notification origin="jobs">\nbody',
    strayClose: "</notification>",
    malformedAttributes: '<notification / bad="jobs">',
    nestedCard: `<notification origin="jobs">\n${valid}\n</notification>`,
    nestedEnvelope: envelope(valid),
  })) {
    assert.equal(parse(envelope(`${valid}\n\n${malformed}`)), undefined, example);
  }
  assert.equal(parse(`${envelope(valid)}\n${envelope(valid)}`), undefined);
});

test("Square routes map to reach while reply IDs stay out of author metadata", () => {
  for (const [via, reach] of [["mention", "mention"], ["reply", "reply"], ["listen", "attention"], ["bell", "bell"]]) {
    const attributes = `origin="~/work/A &amp; B.square" ref="act/18" from="rei" to="aoi" via="${via}" reply="act/17" unread="true"`;
    const literal = "<notification-like> and <notification=example> are not reserved.";
    const raw = `<\\notification> and <\\/notification>; <\\EXTERNAL-NOTIFICATIONS> and <\\/external-notifications>. ${literal}`;
    const restored = `<notification> and </notification>; <EXTERNAL-NOTIFICATIONS> and </external-notifications>. ${literal}`;
    assert.deepEqual(parse(envelope(`<notification ${attributes}>\n \n${raw}\n\n</notification>`)), [{
      kind: "presentation", origin: "~/work/A & B.square", ref: "act/18", author: "rei", recipient: "aoi",
      reach, label: "express", body: restored,
    }]);
  }
});

test("authored Markdown stays intact; only a positive truncation attribute adds an ellipsis", () => {
  const authored = "Complete activity.\n\nUse perceive for the second check.";
  const hint = 'hint="Use perceive for act/18 to read the full activity."';
  for (const [attrs, raw, body] of [
    ["", authored, authored],
    [`truncated="36" ${hint}`, "**Preview**", "**Preview**\n\n…"],
    [`truncated="7" ${hint}`, " ".repeat(512), "…"],
    [`truncated="7" ${hint}`, "", "…"],
    [`unread="true" ${hint}`, authored, authored],
    [hint, "(structured activity)", "(structured activity)"],
    ['truncated="0"', authored, authored],
  ]) {
    const xml = envelope(`<notification origin="~/x.square" ${attrs}>\n${raw}\n</notification>`);
    assert.deepEqual(parse(xml), [{ kind: "presentation", origin: "~/x.square", label: "express", body }], attrs);
  }
});

test("mixed batches keep fallback Markdown and render Keiyaku and third-party cards in order", () => {
  const batch = [
    "    <\\notification> literal code",
    '<notification origin="Keiyaku" ref="report/363" from="&quot;Elite&quot; &lt;east&gt;" label="update" akuma="aku/elite/123" contract="kei/ship-123">\n**Progress**\n</notification>',
    "External **Markdown** with <\\/external-notifications> and &amp; left literal.",
    '<notification origin="Keiyaku" label="canceled">\n</notification>',
    "<notification origin='jobs' ref='job/12' from='worker&#x2F;dawn&apos;s' via='queued' label='failed' vendor:code='E&gt;1'>Job failed: &quot;timeout&quot;.</notification>",
    "End of batch.",
  ];
  assert.deepEqual(parse(envelope(batch.join("\n\n"))), [
    { text: "    <notification> literal code" },
    { kind: "presentation", origin: "Keiyaku", ref: "report/363", author: '"Elite" <east>', label: "update", body: "**Progress**" },
    { text: "External **Markdown** with </external-notifications> and &amp; left literal." },
    { kind: "presentation", origin: "Keiyaku", label: "canceled", body: "" },
    { kind: "presentation", origin: "jobs", ref: "job/12", author: "worker/dawn's", label: "failed", body: 'Job failed: &quot;timeout&quot;.' },
    { text: "End of batch." },
  ]);
});
