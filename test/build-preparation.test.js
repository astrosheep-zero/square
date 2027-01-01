import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { prepareSquareBuild, readSquareSnapshot } from '../dist/artifact/artifact.js';
import { Square } from '../dist/api/square-api.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('file and memory builds share configuration and guide preparation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'square-build-preparation-'));
  const markdown = '  context\r\nsecond line  ';
  const options = { markdown, throttlePerMinute: 3 };
  const expected = prepareSquareBuild(options, markdown);
  assert.deepEqual(expected.preamble, ['context', 'second line']);
  assert.equal(Object.hasOwn(prepareSquareBuild({}, ''), 'throttlePerMinute'), false);
  const memory = Square.inMemory(options);
  const filePath = path.join(dir, 'sdk.square');
  let file;
  try {
    file = await Square.build({ path: filePath, ...options });
    assert.equal((await memory.status()).throttlePerMinute, (await file.status()).throttlePerMinute);
    assert.deepEqual((await readSquareSnapshot(filePath)).state, expected);
    const warmup = fs.readFileSync(path.join(root, 'guides/participant.md'), 'utf8').trim();
    for (const square of [memory, file]) {
      const joined = await square.join('rei', { owner: 'test:build-preparation' });
      assert.equal(joined.entry.scene, warmup);
      assert.equal(joined.entry.joinContext, 'context\nsecond line');
    }
    await assert.rejects(Square.build({ path: filePath, ...options }), {
      message: `Refusing to overwrite existing square: ${filePath}`, code: 'conflict',
    });
    const invalid = { markdown, throttlePerMinute: 0 };
    assert.throws(() => Square.inMemory(invalid), { code: 'invalid_args' });
    await assert.rejects(Square.build({ path: path.join(dir, 'invalid.square'), ...invalid }), { code: 'invalid_args' });
    await assert.rejects(Square.build({ path: filePath, ...invalid, force: true }), { code: 'invalid_args' });
  } finally {
    await memory.close();
    if (file) await file.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ordinary storage and resource imports do not read the participant guide; builds load it once synchronously', () => {
  const script = `
    import fs from 'node:fs';
    import assert from 'node:assert/strict';
    const read = fs.readFileSync;
    const readAsync = fs.promises.readFile;
    const guides = [];
    fs.readFileSync = function(file, ...args) {
      if (String(file).includes('/guides/')) guides.push({ file: String(file), mode: 'sync' });
      return read.call(this, file, ...args);
    };
    fs.promises.readFile = function(file, ...args) {
      if (String(file).includes('/guides/')) guides.push({ file: String(file), mode: 'async' });
      return readAsync.call(this, file, ...args);
    };
    await import('./dist/artifact/square-store.js');
    const { prepareSquareBuild } = await import('./dist/artifact/artifact.js');
    const { Square } = await import('./dist/api/square-api.js');
    assert.deepEqual(guides, []);
    const memory = Square.inMemory({ markdown: '' });
    assert.equal(guides.length, 1);
    assert.match(guides[0].file, /participant\\.md$/);
    assert.equal(guides[0].mode, 'sync');
    prepareSquareBuild({}, '');
    assert.equal(guides.length, 1);
    await memory.close();
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
