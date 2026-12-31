import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const manifests = [
  'plugins/antigravity/plugin.json',
  'plugins/claude/.claude-plugin/plugin.json',
  'plugins/codex/.codex-plugin/plugin.json',
];

const changed = [];
for (const rel of manifests) {
  const file = path.join(root, rel);
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (json.version === version) continue;
  json.version = version;
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + '\n');
  changed.push(rel);
  console.log(`${rel} -> ${version}`);
}

const skillPath = 'skills/square/SKILL.md';
const skill = fs.readFileSync(path.join(root, skillPath));
for (const host of ['antigravity', 'claude', 'codex']) {
  const rel = `plugins/${host}/${skillPath}`;
  const file = path.join(root, rel);
  if (fs.existsSync(file) && skill.equals(fs.readFileSync(file))) continue;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, skill);
  changed.push(rel);
  console.log(`${rel} <- ${skillPath}`);
}

if (changed.length === 0) {
  console.log(`plugin manifests and skills already synced for ${version}`);
}

if (process.argv.includes('--commit') && changed.length > 0) {
  execFileSync('git', ['add', ...changed], { stdio: 'inherit', cwd: root });
  execFileSync('git', ['commit', '-m', `Sync plugin manifests and skills for ${version}`], { stdio: 'inherit', cwd: root });
}
