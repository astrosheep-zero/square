import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { harnessTargets } from '../dist/hosts/harness.js';
import { SQUARE_IDENTITY } from '../dist/hosts/identity.js';

const root = path.join(import.meta.dirname, '..');
const pluginSkillPaths = ['antigravity', 'claude', 'codex'].map((host) => `plugins/${host}/skills/square/SKILL.md`);

test('generated release artifacts expose the current identity and supported hosts', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const antigravityPlugin = JSON.parse(fs.readFileSync(path.join(root, 'plugins/antigravity/plugin.json'), 'utf8'));
  const claudePlugin = JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'claude', '.claude-plugin', 'plugin.json'), 'utf8'));
  const claudeHooks = JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'claude', 'hooks', 'hooks.json'), 'utf8'));
  const claudeMcp = JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'claude', '.mcp.json'), 'utf8'));
  const codexPlugin = JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'codex', '.codex-plugin', 'plugin.json'), 'utf8'));
  const codexHooks = JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'codex', 'hooks', 'hooks.json'), 'utf8'));
  const codexMcp = JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'codex', '.mcp.json'), 'utf8'));
  assert.equal(codexPlugin.mcpServers, './.mcp.json');
  assert.deepEqual(codexMcp, { mcpServers: { square: {
    command: 'square', args: ['mcp-server'], env_vars: [
      'CODEX_HOME', 'SQUARE_CODEX_ENDPOINT', 'SQUARE_DELIVERY', 'SQUARE_HOST_LEDGER_ROOT', 'SQUARE_OWNER', 'SQUARE_TOOLS',
    ],
  } } });
  assert.deepEqual(Object.keys(codexHooks.hooks).sort(), ['Interrupt', 'PostToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  for (const event of ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PostToolUse']) {
    const hook = codexHooks.hooks[event][0].hooks[0];
    assert.equal(hook.command, 'square codex-hook');
    assert.equal(hook.statusMessage, 'Square');
  }
  assert.equal(codexHooks.hooks.Stop[0].hooks.length, 1);
  const watch = codexHooks.hooks.Stop[0].hooks[0];
  assert.equal(watch.command, 'square codex-watch');
  assert.equal(watch.async, true);
  assert.equal(watch.timeout, 86400);
  assert.equal(codexHooks.hooks.Interrupt[0].hooks[0].command, 'square codex-interrupt');
  const paseoPlugin = JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'paseo', 'paseo-plugin.json'), 'utf8'));

  assert.equal(packageJson.name, '@astrosheep/square');
  assert.equal(packageJson.dependencies['@getpaseo/client'], undefined);
  assert.equal(packageJson.dependencies.ws, undefined);
  assert.equal(packageJson.devDependencies['@getpaseo/client'], '0.22.4');
  assert.equal(packageJson.peerDependencies['@getpaseo/client'], '0.22.4');
  // Square compiles the shared package source, including its OpenCode leaf, so the
  // SDK must resolve at build time; it is never a runtime dependency of Square.
  assert.equal(packageJson.devDependencies['@opencode/client'], '2.0.20');
  assert.deepEqual(packageJson.exports['./delivery-ledger'], {
    types: './dist/ledger/delivery-ledger.d.ts',
    default: './dist/ledger/delivery-ledger.js',
  });
  assert.deepEqual(packageJson.exports['./paseo'], {
    types: './dist/paseo.d.ts',
    default: './dist/paseo.js',
  });
  assert.deepEqual(packageJson.exports['./keiyaku'], {
    types: './dist/plugins/keiyaku/index.d.ts',
    default: './dist/plugins/keiyaku/index.js',
  });
  assert.deepEqual(packageJson.exports['./server'], {
    types: './dist/plugins/opencode/index.d.ts',
    default: './dist/plugins/opencode/index.js',
  });
  assert.deepEqual(packageJson.exports['./opencode-v1'], {
    types: './dist/plugins/opencode-v1/index.d.ts',
    default: './dist/plugins/opencode-v1/index.js',
  });
  assert.equal(packageJson.peerDependenciesMeta['@getpaseo/client'].optional, true);
  assert.equal(packageJson.peerDependenciesMeta.ws.optional, true);
  assert.equal(SQUARE_IDENTITY.packageName, packageJson.name);
  assert.equal(SQUARE_IDENTITY.packageVersion, packageJson.version);
  assert.equal(packageJson.files.includes('plugins'), true);
  assert.equal(antigravityPlugin.version, packageJson.version);
  assert.equal(claudePlugin.version, packageJson.version);
  assert.equal(codexPlugin.version, packageJson.version);
  assert.equal(paseoPlugin.requirements.paseo, '>=0.22.4');
  assert.equal(fs.existsSync(path.join(root, 'skills', 'square', '.claude-plugin')), false);
  assert.equal(fs.existsSync(path.join(root, 'skills', 'square', 'hooks')), false);
  assert.deepEqual(claudeHooks, { modules: ['./register.js'] });
  assert.equal(fs.existsSync(path.join(root, 'plugins/claude/hooks/register.js')), true);
  assert.deepEqual(claudeMcp, { mcpServers: { square: {
    command: 'square', args: ['mcp-server'], env: { SQUARE_CLAUDE_MCP_CONTEXT: '1' },
  } } });
  assert.equal(fs.existsSync(path.join(root, 'dist', 'hosts', 'claude-mod.js')), true);

  const entry = path.join(root, 'dist', 'packages', 'agent-delivery', 'src', 'index.js');
  assert.equal(fs.existsSync(entry), true);
  assert.match(fs.readFileSync(path.join(root, 'dist', 'hosts', 'wake-sink.js'), 'utf8'), /\.\.\/packages\/agent-delivery\/src\/index\.js/);
  assert.equal(packageJson.dependencies['@astrosheep/agent-delivery'], undefined);
  assert.equal(packageJson.dependencies['@opencode/client'], undefined);
  const openCodeLeaf = path.join(root, 'dist/packages/agent-delivery/src/opencode-native.js');
  assert.equal(fs.existsSync(openCodeLeaf), true);
  assert.match(fs.readFileSync(path.join(root, 'dist', 'plugins', 'opencode', 'index.js'), 'utf8'), /\.\.\/\.\.\/packages\/agent-delivery\/src\/opencode-native\.js/);
  const squareSkill = fs.readFileSync(path.join(root, 'skills', 'square', 'SKILL.md'));
  for (const file of pluginSkillPaths) {
    assert.ok(squareSkill.equals(fs.readFileSync(path.join(root, file))), `outdated Square skill: ${file}`);
  }
  const skillText = squareSkill.toString('utf8');
  assert.match(skillText, /history.*only way to look back/i);
  assert.match(skillText, /Never read or parse the binary Square artifact directly/);
  assert.match(codexPlugin.interface.defaultPrompt, /join.*perceive.*express.*done/i);
  assert.deepEqual(
    harnessTargets().map(({ name, capabilities }) => [name, capabilities]),
    [
      ['claude', ['install', 'uninstall', 'doctor']],
      ['codex', ['install', 'uninstall', 'doctor']],
      ['opencode', ['install', 'uninstall', 'doctor']],
      ['pi', ['install', 'uninstall', 'doctor']],
      ['delivery', ['doctor']],
    ]
  );
});

// An actual root tarball, outside the checkout, must contain the same leaf that
// its coordinator imports. This is transport/pack evidence, not live scheduling.
test('packed root ships its plugin entries and SDK-free shared transports', async (t) => {
  const run = promisify(execFile);
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'square-pack-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const { stdout } = await run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', fixture], { cwd: root, timeout: 60000 });
  const [packed] = JSON.parse(stdout);
  const leafPath = 'dist/packages/agent-delivery/src/opencode-native.js';
  const entryPath = 'dist/packages/agent-delivery/src/index.js';
  assert.ok(packed.files.some((entry) => entry.path === leafPath));
  assert.ok(packed.files.some((entry) => entry.path === leafPath.replace(/\.js$/, '.d.ts')));
  assert.ok(packed.files.some((entry) => entry.path === entryPath));
  for (const file of [
    ...pluginSkillPaths,
    'plugins/antigravity/plugin.json',
    'plugins/antigravity/mcp_config.json',
    'plugins/antigravity/hooks.json',
    'dist/hosts/antigravity-hook.js',
    'plugins/claude/.mcp.json',
    'plugins/claude/hooks/hooks.json',
    'plugins/claude/hooks/register.js',
    'dist/hosts/claude-mod.js',
    'plugins/claude/.claude-plugin/plugin.json',
    'plugins/codex/.codex-plugin/plugin.json',
    'plugins/codex/.mcp.json',
    'plugins/codex/hooks/hooks.json',
    'dist/hosts/codex-hook.js',
    'dist/hosts/codex-watch.js',
    'dist/ledger/delivery-ledger.js',
    'dist/ledger/delivery-ledger.d.ts',
    ...['codex', 'codex-cli', 'codex-hook', 'codex-boundary', 'codex-endpoint', 'codex-queue', 'file-lock']
      .flatMap((name) => ['js', 'd.ts'].map((ext) => `dist/packages/agent-delivery/src/${name}.${ext}`)),
    'plugins/pi/square-pi.js',
    'plugins/paseo/paseo-plugin.json',
    'plugins/paseo/index.client.tsx',
    'plugins/paseo/index.server.ts',
    'plugins/paseo/client/square-message.tsx',
    'dist/plugins/keiyaku/index.js',
    'dist/plugins/keiyaku/index.d.ts',
    'dist/plugins/opencode/index.js',
    'dist/plugins/opencode/index.d.ts',
    'dist/plugins/opencode-v1/index.js',
    'dist/plugins/opencode-v1/index.d.ts',
  ]) assert.ok(packed.files.some((entry) => entry.path === file), `missing packed plugin: ${file}`);
  assert.equal(packed.files.some((entry) => entry.path.includes('/node_modules/')), false);
  assert.equal(packed.files.some((entry) => /^(?:claude-plugin|codex-plugin|extensions)\//.test(entry.path)), false);
  assert.equal(packed.files.some((entry) => entry.path === 'dist/opencode.js' || entry.path === 'dist/opencode-delivery.js'), false);
  assert.ok(packed.files.some((entry) => entry.path === 'dist/hosts/claude-mod.d.ts'));
  await run('tar', ['-xzf', path.join(fixture, packed.filename), '-C', fixture]);
  const shipped = path.join(fixture, 'package');
  assert.equal(fs.readFileSync(path.join(shipped, 'dist/hosts/claude-mod.js'), 'utf8'), fs.readFileSync(path.join(root, 'dist/hosts/claude-mod.js'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(shipped, 'plugins/claude/hooks/register.js'), 'utf8'), fs.readFileSync(path.join(root, 'plugins/claude/hooks/register.js'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(shipped, leafPath), 'utf8'), fs.readFileSync(path.join(root, leafPath), 'utf8'));
  // Neither the packed public entry nor the internal OpenCode leaf may initialize the
  // OpenCode SDK; this guard fails the child process if either does.
  fs.writeFileSync(path.join(fixture, 'no-sdk.mjs'), `export async function resolve(specifier,context,next) {
if(specifier.includes('@opencode/') || context.parentURL?.includes('/@opencode/')) throw new Error('SDK initialized');
return next(specifier,context);
}`);
  fs.writeFileSync(path.join(fixture, 'register.mjs'), `import {register} from 'node:module';register('./no-sdk.mjs',import.meta.url);`);
  // Supply the declared validator to the packed consumer, without installing any harness SDK.
  fs.mkdirSync(path.join(fixture, 'node_modules', '@astrosheep'), { recursive: true });
  fs.symlinkSync(shipped, path.join(fixture, 'node_modules', '@astrosheep', 'square'), 'dir');
  fs.symlinkSync(path.join(root, 'node_modules', 'zod'), path.join(fixture, 'node_modules', 'zod'), 'dir');
  fs.writeFileSync(path.join(fixture, 'ledger.mjs'), `import {DeliveryLedger as RootLedger} from '@astrosheep/square';
import {DeliveryLedger} from '@astrosheep/square/delivery-ledger';
if (RootLedger !== DeliveryLedger) throw new Error('root and subpath differ');
const ledger = await DeliveryLedger.open({location: ${JSON.stringify(path.join(fixture, 'delivery.sqlite'))}});
try {
  const session = await ledger.attach({owner:'pi:packed',expectedGeneration:null,routes:[]});
  if (!session) throw new Error('attach failed');
  const sent = await ledger.post({owner:'pi:packed',key:['producer','1'],text:'packed card'});
  const pending = await ledger.pending('pi:packed',{generation:session.generation});
  console.log(JSON.stringify({sent,pending}));
} finally {await ledger.close();}`);
  const ledger = JSON.parse((await run(process.execPath, ['--import', './register.mjs', 'ledger.mjs'], { cwd: fixture, timeout: 5000 })).stdout);
  assert.equal(ledger.sent.status, 'posted');
  assert.equal(ledger.pending[0].text, 'packed card');
  const nativePath = 'dist/packages/agent-delivery/src/opencode-native.js';
  assert.ok(packed.files.some((entry) => entry.path === nativePath));
  assert.ok(packed.files.some((entry) => entry.path === 'dist/plugins/opencode-shared/delivery.js'));
  fs.writeFileSync(path.join(fixture, 'native.mjs'), `import {connectNative,sendNativeText} from './package/${nativePath}';
const session={async get({sessionID}){return {id:sessionID}},async prompt(input){return {id:input.id,sessionID:input.sessionID,type:'user',delivery:input.delivery,payload:{text:input.text},time:{created:Date.now()}}}};
const target=await connectNative({sessionId:'root-packed-native',session});
console.log(JSON.stringify(await sendNativeText(target,'packed native',{inputId:'msg_root_pack'})));`);
  const native = await run(process.execPath, ['--import', './register.mjs', 'native.mjs'], { cwd: fixture, timeout: 5000 });
  assert.equal(JSON.parse(native.stdout).state, 'accepted');

  assert.match(fs.readFileSync(path.join(shipped, 'dist/hosts/codex-hook.js'), 'utf8'), /\.\.\/packages\/agent-delivery\/src\/codex-hook\.js/);
  fs.writeFileSync(path.join(fixture, 'queue.cjs'), "require('node:fs').writeFileSync('cli.json',JSON.stringify(process.argv.slice(2)))");
  fs.writeFileSync(path.join(fixture, 'codex.mjs'), `import {connect} from './package/${entryPath}';
import {createCodexBoundaryStore,handleCodexHook} from './package/dist/packages/agent-delivery/src/codex-hook.js';
const boundaries=createCodexBoundaryStore('./codex-boundaries.json');
await handleCodexHook({session_id:'root-packed-codex',hook_event_name:'Stop',turn_id:'first'},{boundaries});
const eligible=await boundaries.queueEligible('root-packed-codex');
const hook=await handleCodexHook({session_id:'root-packed-codex',hook_event_name:'PostToolUse'},{boundaries,pull:async()=>'/packed Codex 字'});
const stillEligible=await boundaries.queueEligible('root-packed-codex');
await handleCodexHook({session_id:'root-packed-codex',hook_event_name:'Stop',turn_id:'second'},{boundaries});
const cli=await connect({harness:'codex',transport:'cli',sessionId:'root-packed-codex',boundaries,bin:process.execPath,args:['./queue.cjs'],codexHome:process.cwd()});
const receipt=await cli.queue('/packed CLI 字');
await handleCodexHook({session_id:'root-packed-codex',hook_event_name:'SessionEnd'},{boundaries});
let endCode;
try {await cli.queue('must not send');} catch(error) {endCode=error.code;}
console.log(JSON.stringify({eligible,hook,stillEligible,receipt,endCode}));`);
  const codex = JSON.parse((await run(process.execPath, ['--import', './register.mjs', 'codex.mjs'], { cwd: fixture, timeout: 5000 })).stdout);
  assert.equal(codex.eligible, true);
  assert.equal(codex.hook.hookSpecificOutput.additionalContext, '/packed Codex 字');
  assert.equal(codex.stillEligible, false);
  assert.equal(codex.receipt.proof, 'admitted');
  assert.equal(codex.endCode, 'session_inactive');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixture, 'cli.json'), 'utf8')), ['queue', '--thread', 'root-packed-codex', '--message', '/packed CLI 字']);
});
