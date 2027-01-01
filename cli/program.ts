import { helpRequest } from './help.js';
import { isSquareError, type InternalSquareError, type SquareError } from '../core/model.js';
import type { OperationError } from '../api/types.js';
import { formatRefusal } from '../surfaces/presentation.js';
import { renderFailureLines } from '../surfaces/operation-presentation.js';
import { type CommandContext, withSquare, defaultContext, fail, parseGlobalArgs, unknownCommand } from './context.js';
import { executeRegisteredCommand, findCommand } from './commands.js';

async function handleSquareError(error: SquareError | InternalSquareError, context?: CommandContext): Promise<never> {
  const detail = (error as OperationError).operation;
  const squarePath = context?.squarePath;
  const recovery = context === undefined || squarePath === undefined || context.command === 'migrate' ? undefined
    : await withSquare({ ...context, name: detail?.participant ?? context.name }, (square) => square.recovery(detail?.participant ?? context.name)).catch(() => undefined);
  const name = detail?.participant ?? recovery?.participant ?? context?.name;
  const lines = renderFailureLines(error, { name });
  if (error.code === 'conflict' && context?.command === 'build') lines.push('· use build with force to overwrite');
  if (squarePath === undefined) process.stderr.write(`${lines.join('\n')}\n`);
  else process.stderr.write(formatRefusal(squarePath, lines, {
    participantCount: recovery?.standingCount,
  }));
  process.exit(error.code === 'not_found' ? 1 : 2);
}

/** Parse global flags, select an adapter, and execute through Square/Participant. */
export async function runCli(rawArgs = process.argv.slice(2)): Promise<void> {
  let context: CommandContext | undefined;
  try {
    const requestedHelp = helpRequest(rawArgs);
    if (requestedHelp !== undefined) {
      await executeRegisteredCommand('help', requestedHelp.command === undefined ? [] : [requestedHelp.command], defaultContext('help'));
      return;
    }
    const parsed = await parseGlobalArgs(rawArgs);
    const command = parsed.args[0];
    context = { ...defaultContext(command ?? 'help', parsed.squarePath, parsed.name), owner: parsed.owner };
    if (command === undefined || command === '--help' || command === '-h') {
      await executeRegisteredCommand('help', [], context);
      return;
    }
    if (findCommand(command) === undefined) unknownCommand(command);
    await executeRegisteredCommand(command, parsed.args.slice(1), context);
  } catch (error) {
    if (isSquareError(error)) await handleSquareError(error, context);
    fail(error instanceof Error ? error.message : String(error), 1);
  }
}
