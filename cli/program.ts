import { isSquareError, type InternalSquareError, type SquareError } from '../core/model.js';
import type { OperationError } from '../api/types.js';
import { formatRefusal } from '../surfaces/presentation.js';
import { renderFailureLines } from '../surfaces/operation-presentation.js';
import { type CommandContext, withSquare, defaultContext, fail, parseCliArgs, unknownCommand } from './context.js';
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
    const { args: [command = 'help', ...argv], squarePath, name, owner } = parseCliArgs(rawArgs);
    context = { ...defaultContext(command, squarePath, name), owner };
    if (findCommand(command) === undefined) unknownCommand(command);
    await executeRegisteredCommand(command, argv, context);
  } catch (error) {
    if (isSquareError(error)) await handleSquareError(error, context);
    fail(error instanceof Error ? error.message : String(error), 1);
  }
}
