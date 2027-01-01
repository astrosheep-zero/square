import {
  executeHarnessTarget,
  harnessTargets,
  type HarnessAction,
  type HarnessTargetResult,
} from '../hosts/harness.js';

import { type CommandSpec, uniqueOption, usage } from './context.js';

export type HarnessCommandAction = HarnessAction;
export interface ParsedHarnessCommand {
  target?: string;
}

export interface ParsedInstallCommand {
  targets: string[];
  all: boolean;
  force: boolean;
}

export interface HarnessCommandResult {
  lines: string[];
  notes: string[];
  failures: string[];
}

type HarnessTargetExecutor = typeof executeHarnessTarget;

function installTargets(intent: ParsedInstallCommand, action: 'install' | 'uninstall'): string[] {
  const available = harnessTargets().filter((target) => target.capabilities.includes(action));
  const names = intent.all ? available.map((target) => target.name) : [...new Set(intent.targets)];
  if (names.length === 0) usage(action, `${action} requires one or more targets, or --all`);
  for (const name of names) {
    if (!available.some((target) => target.name === name)) {
      usage(action, `Unknown ${action} target: ${name}`);
    }
  }
  return names;
}

function parseInstall(argv: string[], action: 'install' | 'uninstall'): ParsedInstallCommand {
  const seen = new Set<string>(), targets: string[] = [];
  for (const argument of argv) {
    if (argument === '--all') uniqueOption(seen, 'all', action);
    else if (action === 'install' && (argument === '-f' || argument === '--force')) uniqueOption(seen, 'force', action);
    else if (argument.startsWith('-')) usage(action, `Unknown ${action} option: ${argument}`);
    else targets.push(argument);
  }
  const all = seen.has('all');
  if (all && targets.length > 0) usage(action, `Cannot combine ${action} --all with named targets`);
  return { targets, all, force: seen.has('force') };
}

export async function executeTargetBatch(
  targets: string[],
  action: 'install' | 'uninstall',
  context: { homeDir: string; squarePath?: string; force: boolean },
  executeTarget: HarnessTargetExecutor = executeHarnessTarget
): Promise<HarnessCommandResult> {
  const results: HarnessTargetResult[] = [];
  const failures: string[] = [];
  for (const target of targets) {
    try {
      results.push(await executeTarget(target, action, context));
    } catch (error) {
      failures.push(`✕ ${target} ${action} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return {
    notes: results.flatMap((result) => result.notes),
    lines: results.flatMap((result) => result.lines),
    failures,
  };
}

function targetCommand(action: 'install' | 'uninstall'): CommandSpec<ParsedInstallCommand, HarnessCommandResult> {
  return {
    parse(argv) { return parseInstall(argv, action); },
    async execute(intent, context) {
      return executeTargetBatch(installTargets(intent, action), action, {
        homeDir: context.homeDir,
        squarePath: context.squarePath,
        force: intent.force,
      });
    },
    present(result) {
      process.stdout.write(formatHarnessResult(result));
      if (result.failures.length > 0) process.exitCode = 1;
    },
  };
}

export const installCommand = targetCommand('install');
export const uninstallCommand = targetCommand('uninstall');

export const harnessCommand: CommandSpec<ParsedHarnessCommand, HarnessCommandResult> = {
  parse(argv, { command }) {
    const [action, ...targets] = argv;
    if (action !== 'doctor') usage(command, 'harness only supports doctor');
    const option = targets.find(argument => argument.startsWith('-'));
    if (option !== undefined) usage(command, `Unknown harness option: ${option}`);
    if (targets.length > 1) usage(command, 'harness doctor accepts at most one target');
    return { target: targets[0] };
  },
  async execute(intent, context) {
    const available = harnessTargets().filter(target => target.capabilities.includes('doctor'));
    if (intent.target !== undefined && !available.some(target => target.name === intent.target)) {
      usage(context.command, `Unknown harness doctor target: ${intent.target}`);
    }
    const targetNames = intent.target === undefined ? available.map(target => target.name) : [intent.target];
    const results: HarnessTargetResult[] = [];
    for (const target of targetNames) {
      results.push(await executeHarnessTarget(target, 'doctor', {
        homeDir: context.homeDir,
        squarePath: context.squarePath,
        force: false,
      }));
    }
    return {
      notes: results.flatMap((result) => result.notes),
      lines: results.flatMap((result) => result.lines),
      failures: [],
    };
  },
  present(result) {
    process.stdout.write(formatHarnessResult(result));
  },
};

export function formatHarnessResult(result: HarnessCommandResult): string {
  return `${[...result.notes, ...result.lines, ...result.failures].join('\n')}\n`;
}
