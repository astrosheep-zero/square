import os from 'node:os';
import { harnessOwner, localUserOwner, type Owner } from '../api/square-api.js';
import { akumaActorFromEnvironment, antigravityIdentity, harnessSessionSources, resolveParticipantIdentity } from '../hosts/participant-identity.js';
import { codexWakeAddress } from '../hosts/codex-address.js';

import { SquareError, type WakeAddress, validateName } from '../core/model.js';
import { Square } from '../api/square-api.js';
import { stripLeadingAt } from '../core/operation-inputs.js';
import type { OperationControl } from '../api/types.js';
import { CLI_OPERATIONS } from '../surfaces/operations.js';
import { markFailureLines } from '../surfaces/operation-presentation.js';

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
  process.stderr.write(`${markFailureLines(message).join('\n')}\n`);
  process.exit(exitCode);
}

export function usage(command: string, message = `invalid arguments for ${command}`): never {
  fail(`✕ ${message}\n· check help for ${command}`);
}

export function uniqueOption(seen: Set<string>, key: string, command: string): void {
  if (seen.has(key)) usage(command, `${command} accepts one ${key}`);
  seen.add(key);
}

export function unknownCommand(command: string): never {
  fail(`unknown command: ${command}\n· use help to list available commands`);
}

export function missingLocation(command: string): string {
  return `✕ ${command} needs a square location\n· use list to find available squares`;
}

export function requireValue(args: string[], index: number, flag: string, fields?: readonly CliField[]): string {
  const value = args[index + 1];
  if (value === undefined || (flag !== '--search' && (value.startsWith('--') || cliOption(fields, value) !== undefined)))
    fail(`✕ missing value for ${flag}`);
  return value;
}

export function parseBoundedLimit(value: string | undefined, max: number, hint: string): number {
  if (value === undefined || value.startsWith('--') || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    fail(`✕ limit needs a positive integer\n${hint}`);
  }
  const parsed = Number(value);
  if (parsed > max) fail(`✕ limit must be at most ${max}\n${hint}`);
  return parsed;
}

export function parseNonNegativeInteger(value: string, flag: string): number {
  if (!/^\d+$/.test(value)) fail(`✕ invalid ${flag}: expected a non-negative integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) fail(`✕ invalid ${flag}: value is too large`);
  return parsed;
}

const GLOBAL_OPTIONS = new Set(['--location', '--as', '--owner']);
const UTILITY_VALUE_OPTIONS = new Map([
  ['tui', ['--cwd', '--last']], ['stream', ['--for', '--last', '--after']], ['inbox', ['--for-owner', '--limit']],
]);

type CliField = typeof CLI_OPERATIONS[number]['fields'][number];
export function cliOption(fields: readonly CliField[] | undefined, arg: string): CliField | undefined {
  return fields?.find(field => !field.positional && (field.flag === arg || field.alias === arg));
}

export function isFlagShaped(word: string): boolean {
  return /^--?[A-Za-z][A-Za-z0-9-]*(?:=|$)/.test(word);
}

export function parseCliArgs(rawArgs: string[]) {
  const args: string[] = [];
  const globals = new Map<string, string>();
  let help: string[] | undefined;
  for (let index = 0; index < rawArgs.length; index++) {
    const arg = rawArgs[index];
    if (arg === '--') { args.push(...rawArgs.slice(index)); break; }
    if (isFlagShaped(arg) && arg.includes('=')) fail(`✕ attached option values are not accepted: ${arg.split('=', 1)[0]}`);
    if (arg === '--help' || arg === '-h') {
      help ??= ['help', ...args.slice(0, 1)];
    } else if (GLOBAL_OPTIONS.has(arg)) {
      if (globals.has(arg)) usage(args[0] ?? 'help', `${args[0] ?? 'square'} accepts one ${arg.slice(2)}`);
      globals.set(arg, requireValue(rawArgs, index++, arg));
    } else {
      const command = args[0];
      args.push(arg);
      if (command === undefined) continue;
      const fields = CLI_OPERATIONS.find(cli => cli.names.includes(command))?.fields;
      const field = cliOption(fields, arg);
      if (field !== undefined && field.kind !== 'boolean') args.push(requireValue(rawArgs, index++, arg, fields));
      // These adapters own their value diagnostics (notably inbox's limit recovery).
      else if (UTILITY_VALUE_OPTIONS.get(command)?.includes(arg) && index + 1 < rawArgs.length) args.push(rawArgs[++index]);
    }
  }
  if (help !== undefined) return { args: help };
  const command = args[0], squarePath = globals.get('--location'), requestedName = globals.get('--as');
  const name = requestedName === undefined ? undefined : stripLeadingAt(requestedName);
  if (name !== undefined && command !== 'help') validateName(name);
  if ((command === 'doctor' || command === 'migrate') && squarePath === undefined) fail(missingLocation(command));
  return { squarePath, name, owner: globals.get('--owner'), args };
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
