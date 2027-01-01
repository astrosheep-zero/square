import os from 'node:os';
import { harnessOwner, localUserOwner, type Owner } from '../api/square-api.js';
import { akumaActorFromEnvironment, antigravityIdentity, harnessSessionSources, resolveParticipantIdentity } from '../hosts/participant-identity.js';
import { codexWakeAddress } from '../hosts/codex-address.js';

import { SquareError, type HardCap, type WakeAddress, validateName } from '../core/model.js';
import { Square } from '../api/square-api.js';
import { stripLeadingAt } from '../core/operation-inputs.js';
import type { OperationControl } from '../api/types.js';
import { CLI_OPERATIONS } from '../surfaces/operations.js';

function squareClock(env: NodeJS.ProcessEnv, clock?: () => number): () => number {
  if (clock !== undefined) return clock;
  if (env.SQUARE_NOW_MS === undefined) return Date.now;
  const value = Number.parseInt(env.SQUARE_NOW_MS, 10);
  if (!Number.isFinite(value)) throw new SquareError('invalid_args', 'Invalid SQUARE_NOW_MS: expected integer milliseconds.');
  return () => value;
}

export interface CommandContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  squarePath?: string;
  name?: string;
  owner?: Owner;
  homeDir: string;
  command: string;
}

export interface CommandSpec<Intent = unknown, Result = void> {
  parse(argv: string[], context: CommandContext): Intent;
  execute(intent: Intent, context: CommandContext): Promise<Result> | Result;
  present(result: Result, context: CommandContext): void;
}

export async function readStdin(): Promise<string> {
  try {
    let content = '';
    for await (const chunk of process.stdin.setEncoding('utf8')) content += chunk;
    return content;
  } catch {
    return '';
  }
}

export function fail(message: string, exitCode = 2): never {
  process.stderr.write(`${message}\n`);
  process.exit(exitCode);
}

export function usage(command: string, message = `invalid arguments for ${command}`): never {
  fail(`✕ ${message}\n· check help for ${command}`);
}

export function unknownCommand(command: string): never {
  fail(`unknown command: ${command}\n· use help to list available commands`);
}

export function missingLocation(command: string): string {
  return `✕ ${command} needs a square location\n· use list to find available squares`;
}

export function requireValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) fail(`✕ missing value for ${flag}`);
  return value;
}

export function parsePositiveInteger(value: string, flag: string): number {
  if (!/^[1-9]\d*$/.test(value)) fail(`✕ invalid ${flag}: expected a positive integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) fail(`✕ invalid ${flag}: value is too large`);
  return parsed;
}

export function parseBoundedLimit(value: string | undefined, max: number, hint: string): number {
  if (value === undefined || value.startsWith('--') || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    fail(`✕ limit needs a positive integer\n${hint}`);
  }
  const parsed = Number(value);
  if (parsed > max) fail(`✕ limit is capped at ${max}\n${hint}`);
  return parsed;
}

export function parseNonNegativeInteger(value: string, flag: string): number {
  if (!/^\d+$/.test(value)) fail(`✕ invalid ${flag}: expected a non-negative integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) fail(`✕ invalid ${flag}: value is too large`);
  return parsed;
}

export function parseHardCap(value: string, flag: string): HardCap {
  if (value === 'unlimited') return null;
  const parsed = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(parsed)) fail(`✕ invalid build option: ${flag} must be a positive integer or unlimited`);
  return parsed;
}

export const LOCATION_REQUIRED_COMMANDS = new Set(['build', 'stream', 'doctor', 'migrate']);
export const GLOBAL_OPTIONS = new Set(['--location', '--as', '--owner']);
export const SUBCOMMAND_VALUE_OPTIONS = new Set([
  ...CLI_OPERATIONS.flatMap(({ fields }) => fields.flatMap(({ kind, positional, flag, short }) =>
    kind === 'boolean' || positional || GLOBAL_OPTIONS.has(flag) ? [] : short === undefined ? [flag] : [flag, short])),
  '--cap', '--hard-cap', '--template', '--throttle', '--throttle-per-minute',
  '--cwd', '--last', '--for', '--after', '--for-owner', '--limit',
]);

export function isFlagShaped(word: string): boolean {
  return /^--?[A-Za-z][A-Za-z0-9-]*(?:=|$)/.test(word);
}

export interface ParsedGlobalArgs {
  squarePath?: string;
  name?: string;
  owner?: Owner;
  args: string[];
}

export async function parseGlobalArgs(rawArgs: string[]): Promise<ParsedGlobalArgs> {
  const args: string[] = [];
  let requestedPath: string | undefined;
  let name: string | undefined;
  let owner: Owner | undefined;
  for (let index = 0; index < rawArgs.length; index++) {
    const arg = rawArgs[index];
    if (arg === '--') { args.push(...rawArgs.slice(index)); break; }
    if (GLOBAL_OPTIONS.has(arg)) {
      const value = requireValue(rawArgs, index, arg);
      index++;
      if (arg === '--location') requestedPath = value;
      else if (arg === '--as') name = stripLeadingAt(value);
      else owner = value;
    } else {
      args.push(arg);
      if (args.length > 1 && SUBCOMMAND_VALUE_OPTIONS.has(arg) && index + 1 < rawArgs.length) args.push(rawArgs[++index]);
    }
  }
  const command = args[0];
  if (name !== undefined) validateName(name);
  // Stream requires a location only after selecting NDJSON mode.
  if (command !== 'stream' && LOCATION_REQUIRED_COMMANDS.has(command) && requestedPath === undefined) fail(missingLocation(command));
  return { squarePath: requestedPath, name, owner, args };
}

export function defaultContext(command: string, squarePath?: string, name?: string): CommandContext {
  return { command, cwd: process.cwd(), env: { ...process.env }, squarePath, name, owner: undefined, homeDir: os.homedir() };
}

export function squareInput(context: CommandContext) {
  return { cwd: context.cwd, path: context.squarePath, clock: squareClock(context.env) };
}

export function commandIdentity(env: NodeJS.ProcessEnv, explicit?: Owner): { owner: Owner; wakeAddress?: WakeAddress } {
  const selected = explicit ?? env.SQUARE_OWNER;
  if (selected !== undefined) return { owner: selected };
  return resolveParticipantIdentity(akumaActorFromEnvironment(env), () => nativeCommandIdentity(env));
}

export function nativeCommandIdentity(env: NodeJS.ProcessEnv): { owner: Owner; wakeAddress?: WakeAddress } {
  if (env.CLAUDE_CODE_CHILD_SESSION === '1') throw new Error('Harness identity is incomplete; provide an explicit owner.');
  const selected = harnessSessionSources.flatMap(({ variable, channel }) => env[variable]?.trim() ? [{ channel, session: env[variable]!.trim() }] : []);
  const native = selected.filter(source => source.channel !== 'paseo');
  if (native.length > 1) throw new Error('Multiple harness execution coordinates are present; select one explicit owner.');
  const coordinate = native[0] ?? selected[0];
  if (coordinate === undefined) return { owner: localUserOwner(env.USER || env.LOGNAME) };
  if (coordinate.channel === 'antigravity') {
    const identity = antigravityIdentity(coordinate.session, env.ANTIGRAVITY_ROOT_CONVERSATION_ID?.trim(), env);
    if (identity === undefined) throw new Error('Antigravity conversation identity is invalid; provide an explicit owner.');
    return identity;
  }
  const owner = harnessOwner({ channel: coordinate.channel, session: coordinate.session });
  const wakeAddress = coordinate.channel === 'codex' ? { ...codexWakeAddress(coordinate.session, env), kind: 'codex-queue' as const }
    : coordinate.channel === 'paseo' ? { kind: 'paseo' as const, address: { agentId: coordinate.session } } : undefined;
  return { owner, ...(wakeAddress === undefined ? {} : { wakeAddress }) };
}

/** Adapter lifetime only; each callback uses the actual public resource API. */
export async function withSquare<T>(context: CommandContext, run: (square: Square) => Promise<T>, control?: OperationControl): Promise<T> {
  const square = await Square.at(squareInput(context), control);
  try { return await run(square); }
  finally { await square.close(); }
}

export function commandClock(context: CommandContext): () => number { return squareClock(context.env); }

export function requireSquarePath(context: CommandContext): string {
  if (context.squarePath === undefined) fail(missingLocation(context.command));
  return context.squarePath;
}
