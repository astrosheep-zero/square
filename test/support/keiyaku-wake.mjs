// Run in a fresh private HOME only (see keiyaku-delivery.test.js).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Akumas, World } from '@astrosheep/keiyaku';
import { akumaDeliveryOwner, DeliveryLedger, Square } from '@astrosheep/square';
import { witnessModel } from '../fixtures/keiyaku-witness-model.mjs';

const pair = process.argv[2] && await import('./keiyaku-wake-pair.mjs');
const home = process.cwd();
const { PI_CODING_AGENT_DIR: pi, SQUARE_DELIVERY: ledgerLocation } = process.env;
assert.equal(home, process.env.HOME);
assert.equal(pi, join(home, 'pi'));
assert.equal(ledgerLocation, join(home, 'delivery.sqlite'));
assert.equal(process.env.SQUARE_KEIYAKU_SDK, undefined);
const project = join(home, 'world');
await mkdir(project);
execFileSync('git', ['init', '-q'], { cwd: project });
await mkdir(join(project, '.keiyaku', 'akumas'), { recursive: true });
const world = await World.prove(project);
const group = Akumas.of(world);
const file = join(world, 'wake.square');
const log = join(home, 'model.ndjson');
const model = witnessModel(file, log).listen(0, '127.0.0.1');
await once(model, 'listening');
const baseUrl = `http://127.0.0.1:${model.address().port}/v1`;
const square = await Square.build({ path: file, markdown: 'Wake witness', ledgerLocation });
const ledger = await DeliveryLedger.open({ location: ledgerLocation });
const entry = new URL(import.meta.resolve('@astrosheep/square'));
const extension = fileURLToPath(new URL('../plugins/pi/square-pi.js', entry));
const writeJson = (file, value) => writeFile(file, JSON.stringify(value, null, 2));

async function joinSeat(lane) {
  const name = `${lane}-seat`, akumaName = `witness-${lane}`;
  await writeFile(join(world, '.keiyaku', 'akumas', `${akumaName}.md`),
    `---\nprovider: ${lane === 'mcp' ? 'opencode-sdk' : 'pi'}\nmodel: witness/${akumaName}\n---\nUse Square tools.\n`);
  const birth = await group.spawn({ akumaName, cwd: world, prompt: `Square witness join ${name}`, mode: 'wait', timeoutMs: 45000 });
  assert.equal(birth.answerState, 'answered', JSON.stringify(birth));
  const aku = group.akuma(birth.akumaId);
  const owner = akumaDeliveryOwner({ world, akuId: aku.id });
  const seat = await square.participant(name, { owner });
  const session = await ledger.session(owner);
  assert.deepEqual(session.routes, [{ kind: 'keiyaku', address: { world, akuId: aku.id } }]);
  await asleep(aku);
  return { name, seat, owner, aku, generation: session.generation, count: 1 }; // join prompt
}

async function asleep(aku) {
  const signal = AbortSignal.timeout(30000);
  while ((await aku.status()).life !== 'asleep') await delay(100, undefined, { signal });
}

async function timeline(aku) {
  for await (const snapshot of aku.stream()) {
    assert.equal(snapshot.omitted, 0);
    return snapshot.rows;
  }
}

try {
  await mkdir(pi);
  await writeJson(join(pi, 'settings.json'), { extensions: [extension], defaultTools: ['+codemode'] });
  await writeJson(join(pi, 'models.json'), { providers: { witness: {
    baseUrl, api: 'openai-completions', apiKey: 'fixture',
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    models: ['witness-pi', 'witness-observer'].map(id => ({ id, contextWindow: 32768, maxTokens: 2048,
      reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
  } } });
  await pair?.configurePair(world, entry, process.argv[2], baseUrl);
  const { participant: sender } = await square.join('sender', { owner: 'test:sender' });
  const target = await joinSeat('pi');
  const observer = await joinSeat('observer');
  const seats = [target, observer];
  if (pair) seats.push(await joinSeat('mcp'));
  await pair?.checkExits(seats, 'baseline', ledger, timeline);
  async function wake(recipient, attention) {
    const { seat, aku, name, owner, generation } = recipient;
    const nonce = randomUUID();
    const body = `${nonce} </notification>`;
    const id = pair ? pair.express(entry, file, body, attention)
      : (await sender.express(body, { ...attention, force: true })).activity.id;
    const attempt = (await ledger.handoffs(owner, { generation })).at(-1);
    assert.equal(attempt?.outcome, 'accepted');
    assert.equal(attempt.routeKind, 'keiyaku');
    const waited = await aku.wait({ timeoutMs: 45000 });
    assert.equal(waited.status.state, 'done', JSON.stringify(waited));
    await asleep(aku);
    const rows = await timeline(aku);
    const tells = rows.filter(row => row.kind === 'tell');
    assert.equal(tells.length, ++recipient.count, JSON.stringify(tells));
    const tell = tells.at(-1);
    assert.equal(tell.state, 'told');
    assert.equal(tell.deliveries.length, 1);
    assert.ok(tell.tellId);
    const via = attention.mentions ? 'mention' : 'reply';
    const reply = attention.reply ? ` reply="${attention.reply}"` : '';
    assert.equal(tell.text, [
      '<external-notifications desc="This is an external notification, not directly sent by the user.">',
      `<notification origin="${file}" ref="${id}" from="sender" to="${name}" via="${via}"${reply} unread="true" `
        + `hint="Use perceive for ${id} to mark it read before expressing (or history for ${id} if already perceived).">`,
      `${nonce} <\\/notification>`,
      '</notification>', '</external-notifications>',
    ].join('\n'));
    const coordinates = { location: file, as: name, ids: [id] };
    const trace = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(trace.at(-2).args, coordinates);
    assert.equal(trace.at(-2).tool, name === 'pi-seat' ? 'codemode' : 'square_perceive');
    assert.ok(trace.at(-1).result.includes(nonce), JSON.stringify(trace));
    assert.equal(new Set(rows.filter(row => row.kind === 'turn').map(row => row.bodySequence)).size, recipient.count);
    assert.deepEqual((await seat.pending()).activities, []);
    assert.equal((await square.participant(name, { owner })).generation, seat.generation);
    assert.equal((await ledger.session(owner)).generation, generation);
    assert.deepEqual(await ledger.receipts(owner), []);
    assert.deepEqual(await ledger.cards({ owner, keyPrefix: ['keiyaku'] }), []);
    await pair?.checkExits(seats, name + '-' + recipient.count, ledger, timeline);
  }
  const { seat, aku, name } = target;
  await wake(target, { mentions: [name] });
  if (pair) await wake(seats[2], { mentions: ['mcp-seat'] });
  const { activity: question } = await seat.express('question', { force: true });
  await wake(target, { reply: question.id });
  await wake(target, { reply: question.id, mentions: [name] });
  await seat.express(`@${name}`, { reply: question.id, force: true });
  await observer.seat.attention({ state: 'listen', target: 'sender' });
  await sender.express('listen only', { force: true });
  assert.equal((await observer.seat.pending()).activities.length, 1);
  assert.equal((await timeline(observer.aku)).filter(row => row.kind === 'tell').length, 1);
  process.env.SQUARE_KEIYAKU_SDK = join(home, 'absent.mjs');
  const missing = await sender.express(`@${name} still here`, { force: true });
  assert.equal((await ledger.handoffs(target.owner, { generation: target.generation })).at(-1)?.outcome, 'released');
  const { activities } = await seat.perceive({ ids: [missing.activity.id] });
  assert.equal(activities[0].body, `@${name} still here`);
  assert.equal((await timeline(aku)).filter(row => row.kind === 'tell').length, target.count);

  delete process.env.SQUARE_KEIYAKU_SDK;
  const address = { world, akuId: 'aku/unborn/11223344' };
  const unborn = akumaDeliveryOwner(address);
  const { participant } = await square.join('unborn', { owner: unborn, wakeAddress: { kind: 'keiyaku', address } });
  const directed = await sender.express('for @unborn', { force: true });
  const session = await ledger.session(unborn);
  assert.deepEqual((await ledger.handoffs(unborn, session)).map(row => row.outcome), ['failed']);
  assert.equal((await participant.perceive({ ids: [directed.activity.id] })).activities[0].body, 'for @unborn');
} finally {
  model.close();
  await square.close();
  await ledger.close();
}
