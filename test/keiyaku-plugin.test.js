import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { World } from '@astrosheep/keiyaku';
import { DeliveryLedger, akumaDeliveryOwner, deliveryKeyEqual, harnessOwner, isCardPresentation } from '../dist/index.js';
import squarePlugin from '../dist/plugins/keiyaku/index.js';

const identityNames = [
  'PI_SESSION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
  'CODEX_THREAD_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'OPENCODE_SESSION_ID',
  'PASEO_AGENT_ID',
  'KEIYAKU_INITIATOR',
  'SQUARE_DELIVERY',
  'SQUARE_KEIYAKU_SDK',
];

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function restoreEnvironmentValues(previous) {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function writeAliases(world, entries) {
  const dir = join(world, '.keiyaku', 'akuma');
  mkdirSync(dir, { recursive: true });
  const sorted = Object.fromEntries(
    Object.entries(entries).sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right))),
  );
  writeFileSync(join(dir, 'alias.json'), `${JSON.stringify({ version: 1, aliases: sorted })}\n`);
}

async function fixture(t, artifact = true) {
  const root = await World.at(mkdtempSync(join(tmpdir(), 'square-keiyaku-plugin-')));
  const prior = Object.fromEntries(identityNames.map((name) => [name, process.env[name]]));
  for (const name of identityNames) delete process.env[name];
  process.env.PI_SESSION_ID = 'requester';
  process.env.SQUARE_DELIVERY = join(root, 'delivery.sqlite');
  const artifactPath = join(root, '.square', 'KEIYAKU.square');
  const bytes = Buffer.from('arbitrary historical artifact\u0000\xff');
  if (artifact) {
    mkdirSync(join(root, '.square'));
    writeFileSync(artifactPath, bytes);
  }
  const alice = harnessOwner({ channel: 'pi', session: 'requester' });
  const bob = harnessOwner({ channel: 'pi', session: 'peer' });
  const ledger = await DeliveryLedger.open({ location: process.env.SQUARE_DELIVERY, clock: () => Date.now() });
  for (const owner of [alice, bob]) assert.ok(await ledger.attach({ owner, expectedGeneration: null, routes: [] }));
  const activate = () =>
    squarePlugin.activate({
      world: root,
      config: undefined,
      writablePath: () => assert.fail('direct producer requires no World writable capability'),
    });
  const plugin = await activate();
  t.after(async () => {
    await ledger.close();
    if (artifact) assert.deepEqual(readFileSync(artifactPath), bytes);
    else assert.equal(existsSync(join(root, '.square')), false);
    restoreEnvironmentValues(prior);
    rmSync(root, { recursive: true, force: true });
  });
  const cards = async (owner = alice) => {
    const session = await ledger.session(owner);
    assert.ok(session);
    return await ledger.pending(owner, { generation: session.generation });
  };
  const turn = async (id, sequence, audience = [alice]) => {
    await plugin.signals['akuma.turn-outcome']({
      kind: 'akuma.turn-outcome',
      akumaId: id,
      bodySequence: 1,
      turnSequence: sequence,
      at: '2026-11-09T00:00:00Z',
      audience,
      outcome: { kind: 'answered', text: `answer ${id} ${sequence}` },
    });
  };
  const observe = async (id, sequence, observer) => {
    await plugin.signals['akuma.outcome-observed']({
      kind: 'akuma.outcome-observed',
      akumaId: id,
      historyId: `turn/${sequence}`,
      ...(observer === undefined ? {} : { observer }),
    });
  };
  return { root, path: artifactPath, ledger, plugin, alice, bob, activate, cards, turn, observe };
}

const key = (id, ref) => ['keiyaku', id, ...ref.split('/')];

test('Square loads the Keiyaku public entry only for an addressed notice, using Node module cache', async (t) => {
  const f = await fixture(t);
  const entry = import.meta.resolve('@astrosheep/keiyaku');
  const plugin = new URL('../dist/plugins/keiyaku/index.js', import.meta.url).href;
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
        import assert from 'node:assert/strict';
        import { registerHooks } from 'node:module';
        const entry = ${JSON.stringify(entry)};
        let rootLoads = 0;
        registerHooks({
          resolve(specifier, context, nextResolve) {
            return specifier === '@astrosheep/keiyaku' ? { url: entry, shortCircuit: true } : nextResolve(specifier, context);
          },
          load(url, context, nextLoad) {
            if (url === entry) rootLoads++;
            return nextLoad(url, context);
          },
        });
        const { default: plugin } = await import(${JSON.stringify(plugin)});
        const instance = await plugin.activate({ world: ${JSON.stringify(f.root)}, config: undefined,
          writablePath() { throw Error('no storage'); } });
        await instance.signals['akuma.born']?.({ kind: 'akuma.born', akumaId: 'aku/worker/1234abcd', bodySequence: 1,
          origin: { kind: 'direct' }, caller: { kind: 'unknown' } });
        const outcome = { kind: 'akuma.turn-outcome', akumaId: 'aku/worker/1234abcd', bodySequence: 1,
          turnSequence: 1, outcome: { kind: 'answered', text: 'done' } };
        await instance.signals['akuma.turn-outcome']({ ...outcome, audience: [] });
        assert.equal(rootLoads, 0, 'activation, birth and unaddressed notices must not load the public root');
        await instance.signals['akuma.turn-outcome']({ ...outcome, audience: [${JSON.stringify(f.alice)}] });
        await instance.signals['akuma.turn-outcome']({ ...outcome, turnSequence: 2, audience: [${JSON.stringify(f.alice)}] });
        assert.equal(rootLoads, 1, 'addressed notices load the actual public entry once through Node');
      `,
    ],
    { encoding: 'utf8' },
  );
  assert.equal((await f.cards()).length, 2);
});

test('direct cards preserve exact full content and the captured audience without artifacts', async (t) => {
  const f = await fixture(t, false);
  await f.plugin.signals['akuma.born']?.({
    kind: 'akuma.born',
    akumaId: 'aku/forms/1234abcd',
    bodySequence: 1,
    origin: { kind: 'direct' },
    caller: { kind: 'unknown' },
    initiator: f.alice,
  });
  await f.plugin.signals['akuma.turn-outcome']({
    kind: 'akuma.turn-outcome',
    akumaId: 'aku/forms/1234abcd',
    bodySequence: 1,
    turnSequence: 9,
    outcome: { kind: 'answered', text: 'silent' },
  });
  assert.deepEqual(await f.cards(), []);
  const answer = 'full answer\n'.repeat(2000);
  for (const [turnSequence, outcome] of [
    [1, { kind: 'answered', text: answer }],
    [2, { kind: 'failed', reason: 'failure detail' }],
    [3, { kind: 'canceled' }],
  ]) {
    await f.plugin.signals['akuma.turn-outcome']({
      kind: 'akuma.turn-outcome',
      akumaId: 'aku/forms/1234abcd',
      bodySequence: 1,
      turnSequence,
      at: '2026-11-09T00:00:00Z',
      audience: [f.alice, f.bob],
      ...(turnSequence === 2 ? {} : { contractId: 'kei/example' }),
      outcome,
    });
  }
  const rows = await f.cards();
  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows.map((row) => row.text),
    [
      `<notification origin="Keiyaku" ref="turn/1" from="aku/forms/1234abcd" label="done" contract="kei/example">\n${answer}\n</notification>`,
      '<notification origin="Keiyaku" ref="turn/2" from="aku/forms/1234abcd" label="failed">\nfailure detail\n</notification>',
      '<notification origin="Keiyaku" ref="turn/3" from="aku/forms/1234abcd" label="canceled" contract="kei/example">\n</notification>',
    ],
  );
  assert.deepEqual(
    rows.map((row) => row.key),
    [1, 2, 3].map((n) => key('aku/forms/1234abcd', `turn/${n}`)),
  );
  const presentations = [
    { label: 'done', body: answer },
    { label: 'failed', body: 'failure detail' },
    { label: 'canceled', body: '' },
  ];
  for (const [index, row] of rows.entries()) {
    assert.ok(isCardPresentation(row.details));
    const at = row.details.at;
    assert.equal(at, Date.parse('2026-11-09T00:00:00Z'));
    assert.deepEqual(row.details, {
      kind: 'presentation',
      origin: 'Keiyaku',
      author: 'aku/forms/1234abcd',
      ref: row.key.slice(2).join('/'),
      at,
      ...presentations[index],
    });
  }
  assert.deepEqual(
    (await f.cards(f.bob)).map((card) => card.text),
    rows.map((card) => card.text),
  );
  await f.turn('aku/repeat/1234abcd', 1);
  await f.turn('aku/repeat/1234abcd', 1);
  assert.equal(
    (await f.cards()).filter((card) => deliveryKeyEqual(card.key, key('aku/repeat/1234abcd', 'turn/1'))).length,
    1,
  );
});

test('alias-first card snapshots keep identity keys and do not follow later alias moves', async (t) => {
  const f = await fixture(t);
  const id = 'aku/worker/1234abcd';
  const other = 'aku/worker/8765abcd';
  const aliases = {};
  const bind = (name, akumaId = id) => {
    aliases[`@${name}`] = akumaId;
    writeAliases(f.root, aliases);
  };
  bind('reviewer');
  await f.plugin.signals['akuma.reported']({
    kind: 'akuma.reported',
    akumaId: id,
    bodySequence: 1,
    turnSequence: 1,
    reportSequence: 1,
    text: 'progress',
    at: '2026-11-09T00:00:00Z',
    audience: [f.alice],
  });
  bind('audit');
  await f.turn(id, 1, [f.alice, f.bob]);
  await f.plugin.signals['akuma.body-ended']({
    kind: 'akuma.body-ended',
    akumaId: id,
    bodySequence: 1,
    end: 'broke-off',
    diagnostic: 'provider disappeared',
    at: '2026-11-09T00:00:00Z',
    audience: [f.alice],
  });
  const before = await f.cards();
  assert.deepEqual(
    before.map((card) => card.key),
    [key(id, 'report/1'), key(id, 'turn/1'), key(id, 'body/1')],
  );
  const presentations = [
    { label: 'update', body: 'progress' },
    { label: 'done', body: `answer ${id} 1` },
    { label: 'broke-off', body: 'provider disappeared' },
  ];
  for (const [index, card] of before.entries()) {
    const label = index === 0 ? '@reviewer' : '@audit, @reviewer';
    assert.ok(isCardPresentation(card.details));
    assert.equal(card.details.author, label);
    assert.equal(card.details.label, presentations[index].label);
    assert.equal(card.details.body, presentations[index].body);
    assert.equal(card.details.at, Date.parse('2026-11-09T00:00:00Z'));
    assert.equal(card.text, `<notification origin="Keiyaku" ref="${card.details.ref}" from="${label}" label="${card.details.label}" akuma="${id}">\n${card.details.body}\n</notification>`);
  }
  assert.equal((await f.cards(f.bob))[0]?.text, before[1].text);
  bind('reviewer', other);
  bind('audit', other);
  await f.turn(id, 2);
  await f.turn(other, 1);
  const after = await f.cards();
  assert.deepEqual(after.slice(0, 3), before, 'published cards keep their event-time label');
  assert.equal(after[3]?.details.author, id);
  assert.equal(after[4]?.details.author, '@audit, @reviewer');
  await f.observe(id, 1);
  assert.equal((await f.cards()).some((card) => deliveryKeyEqual(card.key, key(id, 'turn/1'))), false);
  assert.deepEqual((await f.cards(f.bob))[0]?.key, key(id, 'turn/1'), 'alias moves do not change exact Owner suppression');
});

test('alias corruption diagnoses only addressed notices and still posts a bare identity card', async (t) => {
  const f = await fixture(t);
  const id = 'aku/worker/1234abcd';
  mkdirSync(join(f.root, '.keiyaku', 'akuma'), { recursive: true });
  writeFileSync(join(f.root, '.keiyaku', 'akuma', 'alias.json'), 'corrupt\n');
  const warnings = t.mock.method(console, 'warn', () => {});
  await f.turn(id, 1, []);
  assert.equal(warnings.mock.callCount(), 0, 'unaddressed notices do not read aliases');
  await f.turn(id, 2);
  assert.equal(warnings.mock.callCount(), 1);
  assert.match(String(warnings.mock.calls[0]?.arguments[0]), /notice alias lookup failed/u);
  const [card] = await f.cards();
  assert.ok(card && isCardPresentation(card.details));
  assert.deepEqual(card.key, key(id, 'turn/2'));
  assert.equal(card.details.author, id);
  assert.equal(card.text, `<notification origin="Keiyaku" ref="turn/2" from="${id}" label="done">\nanswer ${id} 2\n</notification>`);
});

test('early and late exact suppression survive producer restart and remain Owner/event specific', async (t) => {
  const f = await fixture(t);
  await f.observe('aku/early/1234abcd', 1);
  const reopened = await f.activate();
  await reopened.signals['akuma.turn-outcome']({
    kind: 'akuma.turn-outcome',
    akumaId: 'aku/early/1234abcd',
    bodySequence: 1,
    turnSequence: 1,
    audience: [f.alice, f.bob],
    outcome: { kind: 'answered', text: 'exact' },
  });
  assert.equal((await f.cards()).length, 0);
  assert.equal((await f.cards(f.bob)).length, 1);
  await f.turn('aku/early/1234abcd', 2);
  const report = '✓ done\nThis is report content, not the report label.\n' + 'progress\n'.repeat(2000);
  await f.plugin.signals['akuma.reported']({
    kind: 'akuma.reported',
    akumaId: 'aku/early/1234abcd',
    bodySequence: 1,
    turnSequence: 1,
    reportSequence: 1,
    text: report,
    at: '2026-11-04T00:00:00Z',
    audience: [f.alice],
  });
  const reportCard = (await f.cards()).find((card) => deliveryKeyEqual(card.key, key('aku/early/1234abcd', 'report/1')));
  assert.ok(reportCard);
  assert.equal(
    reportCard.text,
    `<notification origin="Keiyaku" ref="report/1" from="aku/early/1234abcd" label="update">\n${report}\n</notification>`,
  );
  const at = reportCard.details.at;
  assert.equal(at, Date.parse('2026-11-04T00:00:00Z'));
  assert.deepEqual(reportCard.details, {
    kind: 'presentation',
    origin: 'Keiyaku',
    author: 'aku/early/1234abcd',
    ref: 'report/1',
    at,
    label: 'update',
    body: report,
  });
  assert.equal((await f.cards(f.bob)).some((card) => deliveryKeyEqual(card.key, reportCard.key)), false);
  assert.equal((await f.cards()).length, 2);
  await f.observe('aku/early/1234abcd', 2);
  assert.deepEqual(
    (await f.cards()).map((card) => card.key),
    [key('aku/early/1234abcd', 'report/1')],
  );
  const later = Date.now() + 365 * 24 * 60 * 60_000;
  t.mock.method(Date, 'now', () => later);
  await f.turn('aku/early/1234abcd', 1);
  assert.deepEqual(
    (await f.cards()).map((card) => card.key),
    [key('aku/early/1234abcd', 'report/1')],
  );
});

test('Antigravity shell observation suppresses only its own conversation card', async (t) => {
  const f = await fixture(t);
  delete process.env.PI_SESSION_ID;
  process.env.ANTIGRAVITY_CONVERSATION_ID = '8626cb66-f010-4d82-90b9-50e40452f8fd';
  const owner = harnessOwner({ channel: 'antigravity', session: process.env.ANTIGRAVITY_CONVERSATION_ID });
  assert.ok(await f.ledger.attach({ owner, expectedGeneration: null, routes: [] }));
  const plugin = await f.activate();
  const akumaId = 'aku/scoped/1234abcd';
  await f.turn(akumaId, 1, [owner, f.alice]);
  assert.equal((await f.cards(owner)).length, 1);
  await plugin.signals['akuma.outcome-observed']({ kind: 'akuma.outcome-observed', akumaId, historyId: 'turn/1' });
  assert.equal((await f.cards(owner)).length, 0);
  assert.equal((await f.cards()).length, 1);
});

test('overlapping prefix scopes release independently; exact observation survives both releases', async (t) => {
  const f = await fixture(t);
  const first = await f.plugin.waitDeferral({ akumaIds: ['aku/scoped/1234abcd'] });
  const second = await f.plugin.waitDeferral({ akumaIds: ['aku/scoped/1234abcd'] });
  assert.ok(first && second);
  try {
    await f.turn('aku/scoped/1234abcd', 1, [f.alice, f.bob]);
    await f.turn('aku/scoped/1234abcd', 2);
    await f.turn('aku/other/1234abcd', 1);
    await f.plugin.signals['akuma.reported']({
      kind: 'akuma.reported',
      akumaId: 'aku/scoped/1234abcd',
      bodySequence: 1,
      turnSequence: 1,
      reportSequence: 1,
      text: 'progress',
      at: '2026-11-04T00:00:00Z',
      audience: [f.alice],
    });
    assert.deepEqual(
      (await f.cards()).map((card) => card.key),
      [key('aku/other/1234abcd', 'turn/1'), key('aku/scoped/1234abcd', 'report/1')],
    );
    assert.equal((await f.cards(f.bob)).length, 1);
    await first.close();
    assert.equal((await f.cards()).length, 2);
    await f.observe('aku/scoped/1234abcd', 1);
    await second.close();
    assert.deepEqual(
      (await f.cards()).map((card) => card.key),
      [key('aku/scoped/1234abcd', 'turn/2'), key('aku/other/1234abcd', 'turn/1'), key('aku/scoped/1234abcd', 'report/1')],
    );
  } finally {
    await first.close();
    await second.close();
  }
});

test('unobserved timeout release and TTL expiry make retained outcomes eligible', async (t) => {
  const f = await fixture(t);
  const scope = await f.plugin.waitDeferral({ akumaIds: ['aku/expires/1234abcd'] });
  assert.ok(scope);
  t.after(async () => {
    await scope.close();
  });
  await f.turn('aku/expires/1234abcd', 1);
  assert.deepEqual(await f.cards(), []);
  const later = Date.now() + 6 * 60_000;
  t.mock.method(Date, 'now', () => later);
  assert.equal((await f.cards()).length, 1);
  await scope.close();
  const other = await f.plugin.waitDeferral({ akumaIds: ['aku/released/1234abcd'] });
  assert.ok(other);
  await f.turn('aku/released/1234abcd', 1);
  assert.equal((await f.cards()).length, 1);
  await other.close();
  assert.equal((await f.cards()).length, 2);
});

for (const route of ['notice', 'wait deferral', 'exact observation']) {
  test(`${route} passes cancellation through ledger opening before acquiring custody`, async (t) => {
    const f = await fixture(t);
    const controller = new AbortController();
    const entered = deferred();
    const resume = deferred();
    const open = DeliveryLedger.open;
    t.mock.method(DeliveryLedger, 'open', async (options) => {
      entered.resolve();
      await resume.promise;
      assert.equal(options?.signal, controller.signal);
      return await open.call(DeliveryLedger, options);
    });
    const id = 'aku/open/1234abcd';
    const operation =
      route === 'wait deferral'
        ? f.plugin.waitDeferral({ akumaIds: [id] }, controller.signal)
        : route === 'exact observation'
          ? f.plugin.signals['akuma.outcome-observed'](
              { kind: 'akuma.outcome-observed', akumaId: id, historyId: 'turn/1', observer: f.alice },
              controller.signal,
            )
          : f.plugin.signals['akuma.turn-outcome'](
              {
                kind: 'akuma.turn-outcome',
                akumaId: id,
                bodySequence: 1,
                turnSequence: 1,
                audience: [f.alice],
                outcome: { kind: 'answered', text: 'done' },
              },
              controller.signal,
            );
    const reason = new Error('ledger open canceled');
    const pending = assert.rejects(Promise.resolve(operation), (error) => error === reason);
    await entered.promise;
    controller.abort(reason);
    resume.resolve();
    await pending;
    t.mock.restoreAll();
    assert.deepEqual(await f.cards(), []);
    await f.turn(id, 1);
    assert.deepEqual(
      (await f.cards()).map((card) => card.key),
      [key(id, 'turn/1')],
    );
  });
}

test('partial acquisition cleans late allocated suppression when its peer fails', async (t) => {
  const f = await fixture(t);
  const suppress = DeliveryLedger.prototype.suppress;
  const release = DeliveryLedger.prototype.releaseSuppression;
  const late = deferred();
  const failed = deferred();
  const released = [];
  const lateReleased = deferred();
  let allocated;
  let count = 0;
  t.mock.method(DeliveryLedger.prototype, 'suppress', async function (...args) {
    if (++count === 2) {
      failed.resolve();
      throw new Error('acquisition failed');
    }
    await late.promise;
    const result = await suppress.apply(this, args);
    allocated = result.id;
    return result;
  });
  t.mock.method(DeliveryLedger.prototype, 'releaseSuppression', async function (...args) {
    released.push(args[0].id);
    const result = await release.apply(this, args);
    lateReleased.resolve();
    return result;
  });
  const result = assert.rejects(
    Promise.resolve(f.plugin.waitDeferral({ akumaIds: ['aku/one/1234abcd', 'aku/two/1234abcd'] })),
    /acquisition failed/u,
  );
  await failed.promise;
  await result;
  assert.deepEqual(released, [], 'failure returns before an unrelated acquisition settles');
  late.resolve();
  await lateReleased.promise;
  assert.ok(allocated);
  assert.deepEqual(released, [allocated]);
  await f.turn('aku/one/1234abcd', 1);
  assert.equal((await f.cards()).length, 1);
});

test('cancellation after late acquisition releases only its own suppression', async (t) => {
  const f = await fixture(t);
  const external = await f.ledger.suppress({ owner: f.alice, key: key('aku/external/1234abcd', 'turn'), scope: 'prefix' });
  const suppress = DeliveryLedger.prototype.suppress;
  const entered = deferred();
  const late = deferred();
  t.mock.method(DeliveryLedger.prototype, 'suppress', async function (...args) {
    entered.resolve();
    await late.promise;
    return await suppress.apply(this, args);
  });
  const controller = new AbortController();
  const pending = assert.rejects(
    Promise.resolve(f.plugin.waitDeferral({ akumaIds: ['aku/cancel/1234abcd'] }, controller.signal)),
    /canceled/u,
  );
  await entered.promise;
  controller.abort(new Error('canceled'));
  late.resolve();
  await pending;
  await f.turn('aku/cancel/1234abcd', 1);
  await f.turn('aku/external/1234abcd', 1);
  assert.deepEqual(
    (await f.cards()).map((card) => card.key),
    [key('aku/cancel/1234abcd', 'turn/1')],
  );
  await f.ledger.releaseSuppression({ owner: f.alice, id: external.id });
});

test('lost renewal is diagnostic and never resurrects the expired id', async (t) => {
  const f = await fixture(t);
  const suppress = DeliveryLedger.prototype.suppress;
  const renew = DeliveryLedger.prototype.renewSuppression;
  const allocated = [];
  const renewed = [];
  const first = deferred();
  const second = deferred();
  t.mock.method(DeliveryLedger.prototype, 'suppress', async function (...args) {
    const result = await suppress.apply(this, args);
    allocated.push(result.id);
    return result;
  });
  t.mock.method(DeliveryLedger.prototype, 'renewSuppression', async function (input) {
    renewed.push(input.id);
    if (input.id === allocated[0]) {
      await this.releaseSuppression(input);
      return false;
    }
    const result = await renew.call(this, input);
    if (renewed.length === 2) first.resolve();
    if (renewed.length === 3) second.resolve();
    return result;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const scope = await f.plugin.waitDeferral({ akumaIds: ['aku/lost/1234abcd', 'aku/live/1234abcd'] });
  assert.ok(scope);
  t.mock.timers.tick(120_000);
  await first.promise;
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(120_000);
  await second.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(renewed, [allocated[0], allocated[1], allocated[1]]);
  await assert.rejects(Promise.resolve(scope.close()), /expired before renewal/u);
  await f.turn('aku/live/1234abcd', 1);
  assert.equal((await f.cards()).length, 1);
});

test('Body dedup tracks committed recipients independently and reports retain exact opening Owner', async (t) => {
  const f = await fixture(t);
  const post = DeliveryLedger.prototype.post;
  const fault = t.mock.method(DeliveryLedger.prototype, 'post', async function (input) {
    if (input.owner === f.bob && input.key.slice(2).join('/') === 'turn/1') throw new Error('post failed');
    return await post.call(this, input);
  });
  await assert.rejects(
    Promise.resolve(
      f.plugin.signals['akuma.turn-outcome']({
        kind: 'akuma.turn-outcome',
        akumaId: 'aku/body/1234abcd',
        bodySequence: 1,
        turnSequence: 1,
        audience: [f.alice, f.bob],
        outcome: { kind: 'failed', reason: 'failed' },
      }),
    ),
    /post failed/u,
  );
  fault.mock.restore();
  await f.plugin.signals['akuma.body-ended']({
    kind: 'akuma.body-ended',
    akumaId: 'aku/body/1234abcd',
    bodySequence: 1,
    end: 'hung',
    audience: [f.alice, f.bob],
  });
  assert.deepEqual(
    (await f.cards()).map((card) => card.key),
    [key('aku/body/1234abcd', 'turn/1')],
  );
  assert.deepEqual(
    (await f.cards(f.bob)).map((card) => card.key),
    [key('aku/body/1234abcd', 'body/1')],
  );
  const bodyCard = (await f.cards(f.bob))[0];
  assert.deepEqual(bodyCard.details, {
    kind: 'presentation',
    origin: 'Keiyaku',
    author: 'aku/body/1234abcd',
    ref: 'body/1',
    label: 'hung',
    body: '',
  });
  await f.plugin.signals['akuma.reported']({
    kind: 'akuma.reported',
    akumaId: 'aku/body/1234abcd',
    bodySequence: 1,
    turnSequence: 1,
    reportSequence: 1,
    text: 'report',
    at: '2026-11-04T00:00:00Z',
    audience: [f.bob],
  });
  assert.equal((await f.cards(f.bob)).length, 2);
  assert.equal((await f.cards()).length, 1);
});

test('explicit opaque observer overrides local identity while another Owner stays independent', async (t) => {
  const f = await fixture(t);
  const opaque = 'integration-owned-opaque-value';
  assert.ok(await f.ledger.attach({ owner: opaque, expectedGeneration: null, routes: [] }));
  await f.observe('aku/opaque/1234abcd', 1, opaque);
  await f.turn('aku/opaque/1234abcd', 1, [opaque, f.alice]);
  assert.equal((await f.cards(opaque)).length, 0);
  assert.equal((await f.cards()).length, 1);
  await f.plugin.signals['akuma.outcome-observed']({
    kind: 'akuma.outcome-observed',
    akumaId: 'aku/opaque/1234abcd',
    historyId: 'body/1',
  });
  assert.equal((await f.cards()).length, 1);
});

test('unknown and deleted sessions remain undeliverable without registration', async (t) => {
  const f = await fixture(t);
  const unknown = harnessOwner({ channel: 'pi', session: 'unknown' });
  const session = await f.ledger.session(f.bob);
  assert.ok(session);
  await f.ledger.markDeleted({ owner: f.bob, generation: session.generation });
  await f.turn('aku/missing/1234abcd', 1, [unknown, f.bob]);
  assert.equal(await f.ledger.session(unknown), undefined);
  assert.equal((await f.ledger.session(f.bob))?.state, 'deleted');
  assert.deepEqual(await f.cards(), []);
});

test('confirmed retirement deletes only the addressed actor owner and is idempotent', async (t) => {
  const f = await fixture(t);
  const id = 'aku/retire/1234abcd';
  const sibling = 'aku/retire/8765abcd';
  const owner = akumaDeliveryOwner({ world: f.root, akuId: id });
  const other = akumaDeliveryOwner({ world: f.root, akuId: sibling });
  for (const target of [owner, other]) {
    assert.ok(await f.ledger.attach({ owner: target, expectedGeneration: null, routes: [] }));
  }
  await f.plugin.signals['akuma.retired']({ kind: 'akuma.retired', akumaId: id });
  assert.equal((await f.ledger.session(owner))?.state, 'deleted');
  for (const retained of [other, f.alice, f.bob]) {
    assert.equal((await f.ledger.session(retained))?.state, 'attached');
  }
  await f.plugin.signals['akuma.retired']({ kind: 'akuma.retired', akumaId: id });
  assert.equal((await f.ledger.session(owner))?.state, 'deleted');
  assert.equal((await f.ledger.session(other))?.state, 'attached');
});

test('retirement is fenced by the generation it observed, not a later replacement', async (t) => {
  const f = await fixture(t);
  const id = 'aku/fence/1234abcd';
  const owner = akumaDeliveryOwner({ world: f.root, akuId: id });
  const original = await f.ledger.attach({ owner, expectedGeneration: null, routes: [] });
  assert.ok(original);
  const session = DeliveryLedger.prototype.session;
  let rotated;
  t.mock.method(DeliveryLedger.prototype, 'session', async function (...args) {
    const observed = await session.apply(this, args);
    if (args[0] === owner && observed?.generation === original.generation) {
      const next = await f.ledger.attach({ owner, expectedGeneration: original.generation, routes: [] });
      assert.ok(next);
      rotated = next.generation;
    }
    return observed;
  });
  await f.plugin.signals['akuma.retired']({ kind: 'akuma.retired', akumaId: id });
  assert.ok(rotated && rotated !== original.generation);
  const current = await f.ledger.session(owner);
  assert.equal(current?.generation, rotated);
  assert.equal(current?.state, 'attached');
});

test('native non-Codex push honors prefix release and accepted custody cannot be recalled', async (t) => {
  const f = await fixture(t);
  const session = await f.ledger.session(f.alice);
  assert.ok(session);
  const delivered = [];
  const receiver = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    delivered.push(JSON.parse(Buffer.concat(chunks).toString()).key);
    response.writeHead(202).end();
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    receiver.closeAllConnections();
    await new Promise((resolve, reject) => receiver.close((error) => (error ? reject(error) : resolve())));
  });
  const address = receiver.address();
  assert.ok(address && typeof address !== 'string');
  await f.ledger.updateRoutes({
    owner: f.alice,
    generation: session.generation,
    routes: [{ kind: 'http', address: { url: `http://127.0.0.1:${address.port}/` } }],
  });
  const scope = await f.plugin.waitDeferral({ akumaIds: ['aku/push/1234abcd'] });
  assert.ok(scope);
  await f.turn('aku/push/1234abcd', 1);
  assert.deepEqual(delivered, []);
  await scope.close();
  assert.deepEqual(delivered, [key('aku/push/1234abcd', 'turn/1')]);
  await f.observe('aku/push/1234abcd', 1);
  await f.turn('aku/push/1234abcd', 1);
  assert.equal(delivered.length, 1);
  const handoffs = await f.ledger.handoffs(f.alice, { generation: session.generation });
  assert.ok(handoffs.some((attempt) => attempt.outcome === 'accepted'));
});

test('scope cleanup is bounded while late renewal and release retain their ledger until settlement', async (t) => {
  const f = await fixture(t);
  const renew = DeliveryLedger.prototype.renewSuppression;
  const release = DeliveryLedger.prototype.releaseSuppression;
  const close = DeliveryLedger.prototype.close;
  const renewing = deferred();
  const renewalGate = deferred();
  const releasing = deferred();
  const releaseGate = deferred();
  const released = deferred();
  const closed = deferred();
  let scopeLedger;
  let retired = false;
  t.mock.method(DeliveryLedger.prototype, 'renewSuppression', async function (input) {
    scopeLedger = this;
    renewing.resolve();
    await renewalGate.promise;
    return await renew.call(this, input);
  });
  t.mock.method(DeliveryLedger.prototype, 'releaseSuppression', async function (input) {
    releasing.resolve();
    await releaseGate.promise;
    const result = await release.call(this, input);
    released.resolve();
    return result;
  });
  t.mock.method(DeliveryLedger.prototype, 'close', async function () {
    await close.call(this);
    if (this === scopeLedger) {
      retired = true;
      closed.resolve();
    }
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const scope = await f.plugin.waitDeferral({ akumaIds: ['aku/late-cleanup/1234abcd'] });
  assert.ok(scope);
  t.mock.timers.tick(120_000);
  await renewing.promise;
  const cancellation = new AbortController();
  const cleanup = assert.rejects(Promise.resolve(scope.close(cancellation.signal)), /cleanup expired/u);
  cancellation.abort(new Error('cleanup expired'));
  await cleanup;
  await releasing.promise;
  assert.equal(retired, false, 'late resource operations still own the connection');
  releaseGate.resolve();
  await released.promise;
  assert.equal(retired, false, 'release cannot retire a pending renewal');
  renewalGate.resolve();
  await closed.promise;
  await f.turn('aku/late-cleanup/1234abcd', 1);
  assert.equal((await f.cards()).length, 1, 'late renewal did not recreate released suppression');
});

test('a native receiver claims full text and receipts prevent idempotent replay', async (t) => {
  const f = await fixture(t);
  await f.turn('aku/receiver/1234abcd', 1);
  const session = await f.ledger.session(f.alice);
  assert.ok(session);
  const claim = await f.ledger.claimPresentation(f.alice, { generation: session.generation, budgetChars: 100_000 });
  assert.ok(claim);
  assert.equal(await claim.current(), true);
  assert.deepEqual(claim.cards[0]?.key, key('aku/receiver/1234abcd', 'turn/1'));
  assert.ok(claim.cards[0]?.text.includes('answer aku/receiver/1234abcd 1'));
  assert.equal(await claim.settle('presented'), true);
  assert.deepEqual(
    (await f.ledger.receipts(f.alice)).map((receipt) => receipt.key),
    [key('aku/receiver/1234abcd', 'turn/1')],
  );
  await f.turn('aku/receiver/1234abcd', 1);
  assert.deepEqual(await f.cards(), []);
});

test('unknown handoff retains producer connection until late accepted settlement without recall', async (t) => {
  const f = await fixture(t);
  const plugin = await f.activate();
  const session = await f.ledger.session(f.alice);
  assert.ok(session);
  await f.ledger.updateRoutes({
    owner: f.alice,
    generation: session.generation,
    routes: [{ kind: 'http', address: { url: 'http://isolated-fake.invalid/' } }],
  });
  const accepted = deferred();
  const closed = deferred();
  const dispatch = DeliveryLedger.prototype.dispatchHandoff;
  const close = DeliveryLedger.prototype.close;
  let producer;
  let retired = false;
  let sent = 0;
  let lateSettlement;
  t.mock.method(DeliveryLedger.prototype, 'dispatchHandoff', async function (...args) {
    producer = this;
    const result = dispatch.call(
      this,
      args[0],
      args[1],
      {
        kind: 'http',
        async send(_card, _address, context) {
          assert.equal(await context.beforeSend(), true);
          sent += 1;
          await accepted.promise;
          return 'accepted';
        },
      },
      { ...args[3], timeoutMs: 10 },
    );
    lateSettlement = result;
    return await result;
  });
  t.mock.method(DeliveryLedger.prototype, 'close', async function () {
    await close.call(this);
    if (this === producer) {
      retired = true;
      closed.resolve();
    }
  });
  const signal = {
    kind: 'akuma.turn-outcome',
    akumaId: 'aku/late/1234abcd',
    bodySequence: 1,
    turnSequence: 1,
    audience: [f.alice],
    outcome: { kind: 'answered', text: 'late result' },
  };
  await plugin.signals['akuma.turn-outcome'](signal);
  assert.equal(retired, false);
  assert.equal((await f.ledger.handoffs(f.alice, { generation: session.generation }))[0]?.outcome, 'unknown');
  await f.observe('aku/late/1234abcd', 1);
  const result = await lateSettlement;
  assert.ok(result?.lateSettlement);
  accepted.resolve();
  assert.deepEqual(await result.lateSettlement, { outcome: 'accepted', persistence: { status: 'recorded' } });
  await closed.promise;
  assert.equal((await f.ledger.handoffs(f.alice, { generation: session.generation }))[0]?.outcome, 'accepted');
  await plugin.signals['akuma.turn-outcome'](signal);
  assert.equal(sent, 1, 'exact observation and repeat posting never recall or repeat accepted custody');
});
