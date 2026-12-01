// Run explicitly, with agy installed. All host state and model traffic are disposable.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const agy = process.env.SQUARE_AGY_BIN ?? 'agy';
const checkout = path.resolve(import.meta.dirname, '..');
const cli = path.join(checkout, 'dist/square.js');
fs.accessSync(cli, fs.constants.X_OK);
const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'square-agy-native-')));
const home = path.join(root, 'home'), cwd = path.join(root, 'work');
const bin = path.join(root, 'bin'), tmp = path.join(root, 'tmp');
const settings = path.join(home, '.gemini/antigravity-cli/settings.json');
const square = path.join(bin, 'square'), location = path.join(cwd, 'smoke.square');
const env = {
  HOME: home, TMPDIR: tmp,
  XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'),
  XDG_DATA_HOME: path.join(home, '.local/share'), XDG_STATE_HOME: path.join(home, '.local/state'),
  PATH: [bin, path.dirname(process.execPath), process.env.PATH ?? ''].filter(Boolean).join(path.delimiter),
  GEMINI_API_KEY: 'square-local-dummy-key', SQUARE_DELIVERY: path.join(root, 'delivery.sqlite'),
};
const run = promisify(execFile);
const command = (executable, args, timeout = 20_000) => run(executable, args, {
  cwd, env, timeout, killSignal: 'SIGKILL', encoding: 'utf8',
});
const sender = (...args) => command(square, ['--location', location, '--owner', 'test:sender', '--as', 'sender', ...args]);
const post = marker => sender('express', '--force', '--mention', 'probe', marker);
const preMarker = 'SQUARE_NATIVE_PRE_MARKER';
const stopMarker = 'SQUARE_NATIVE_STOP_MARKER';
const requests = [];
let phase, endpointError;

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    const operation = url.pathname.split(':').at(-1);
    if (operation === 'countTokens') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"totalTokens":1}');
      return;
    }
    if (operation !== 'streamGenerateContent' && operation !== 'generateContent') {
      res.writeHead(404).end();
      return;
    }
    let raw = '';
    for await (const chunk of req.setEncoding('utf8')) raw += chunk;
    const data = JSON.parse(raw);
    const joined = (data.contents ?? []).flatMap(item => item.parts ?? []).some(part =>
      part.functionResponse && JSON.stringify(part.functionResponse).includes('you stepped into the square'));
    requests.push({ joined, pre: raw.includes(preMarker), stop: raw.includes(stopMarker) });
    const first = requests.length === 1;
    // Publish only after the first model request, before replying with normal completion.
    // Only Stop can make the real runtime send another request in this phase.
    if (phase === 'stop' && first) await post(stopMarker);
    let part = { text: 'Fixture complete.' };
    if (phase === 'join' && first) {
      assert.ok((data.tools ?? []).flatMap(tool => tool.functionDeclarations ?? []).some(tool => tool.name === 'call_mcp_tool'),
        'agy must offer its MCP dispatcher to the model');
      part = { functionCall: { name: 'call_mcp_tool', args: {
        ServerName: 'square_tools', ToolName: 'join', Arguments: { location, as: 'probe' },
      } }, thoughtSignature: 'dGVzdA==' };
    }
    const payload = JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
    });
    const streaming = operation === 'streamGenerateContent' || url.searchParams.get('alt') === 'sse';
    res.writeHead(200, { 'content-type': streaming ? 'text/event-stream' : 'application/json' });
    res.end(streaming ? `data: ${payload}\n\n` : payload);
  } catch (error) {
    endpointError ??= error;
    res.writeHead(500).end();
  }
});

async function turn(label, conversationId) {
  phase = label;
  requests.length = 0;
  const { stdout } = await command(agy, ['--output-format', 'stream-json', '--print-timeout', '30s',
    '-p', `Square fixture ${label}`, ...(conversationId ? ['--conversation', conversationId] : [])], 40_000);
  if (endpointError) throw endpointError;
  const result = stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
    .findLast(event => event.event === 'result')?.result;
  assert.equal(result?.status, 'SUCCESS', `agy ${label} did not report success: ${JSON.stringify(result)}`);
  return result.conversation_id;
}

try {
  for (const dir of [path.dirname(settings), cwd, bin, tmp]) fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(cli, square);
  fs.writeFileSync(settings, JSON.stringify({ modelProvider: 'gemini', permissions: { allow: ['mcp(square_tools/join)'] } }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  env.GOOGLE_GEMINI_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  const { stdout: version } = await command(agy, ['--version']);
  await command(agy, ['plugin', 'install', path.join(checkout, 'plugins/antigravity')]);
  execFileSync(square, ['--location', location, 'build'], { cwd, env, input: 'Antigravity fixture', timeout: 10_000, killSignal: 'SIGKILL' });
  await sender('join');

  const id = await turn('join');
  assert.match(id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  assert.ok(requests.some(request => request.joined), 'native MCP join must reach the model as a tool result');
  await post(preMarker);
  assert.equal(await turn('pre', id), id);
  assert.equal(requests[0]?.pre, true, 'PreInvocation must put the first card in the first resumed model request');
  assert.equal(await turn('stop', id), id);
  assert.deepEqual(requests.map(request => request.stop), [false, true], 'Stop must make exactly one extra request, carrying the second card');
  console.log(`agy ${version.trim()}: plugin install and MCP join passed; PreInvocation marker in request 1, Stop marker only in request 2 (loopback Gemini).`);
} catch (error) {
  throw endpointError ?? error;
} finally {
  if (server.listening) {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
  fs.rmSync(root, { recursive: true, force: true });
}
