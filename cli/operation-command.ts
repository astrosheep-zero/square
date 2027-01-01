import * as api from '../api/square-api.js';
import { inputFailure, type CLI_OPERATIONS, type Input, type OperationBinding } from '../surfaces/operations.js';
import { operationText } from '../surfaces/operation-presentation.js';
import { type CommandSpec, commandClock, commandIdentity, fail, isFlagShaped, missingLocation, readStdin, usage } from './context.js';
import { expressFromCli } from './express-presentation.js';

type CliOperation = typeof CLI_OPERATIONS[number];

export function operationCommand({ operation, fields, fixed }: CliOperation): CommandSpec<Input, string> {
  const positional = fields.find(field => field.positional);
  const options = fields.filter(field => field !== positional && field.key !== 'location' && field.key !== 'as');
  return {
    parse(argv, context) {
      const input: Input = { ...fixed };
      if (context.squarePath !== undefined && operation.cliSchema.shape.location) input.location = context.squarePath;
      if (context.name !== undefined && operation.cliSchema.shape.as) input.as = context.name;
      let literal = false;
      for (let index = 0; index < argv.length; index++) {
        const word = argv[index];
        if (!literal && word === '--') { literal = true; continue; }
        const equals = word.indexOf('=');
        const flag = equals < 0 ? word : word.slice(0, equals);
        const field = literal ? undefined : options.find(field => field.flag === flag || field.short === flag);
        if (field === undefined) {
          const unknownFlag = !literal && isFlagShaped(word);
          if (unknownFlag || positional === undefined || Object.hasOwn(input, positional.key)) {
            const hint = unknownFlag && positional?.key === 'body' ? '\n· pass -- before text starting with -' : '';
            usage(context.command, `${context.command} does not know ${word}${hint}`);
          }
          input[positional.key] = word;
          continue;
        }
        if (field.once && Object.hasOwn(input, field.key)) usage(context.command, `${context.command} accepts one ${field.key}`);
        if (field.kind === 'boolean' && equals < 0) { input[field.key] = true; continue; }
        const value = equals < 0 ? argv[++index] : word.slice(equals + 1);
        if (value === undefined || (equals < 0 && field.key !== 'search' && (value.startsWith('--') || options.some(field => field.short === value.split('=', 1)[0]))))
          usage(context.command, `missing value for ${field.key}`);
        if (field.kind === 'array') {
          const values = field.split?.(value) ?? value.split(',');
          if (values.length === 0 && !field.repeat) usage(context.command, `${field.key} needs at least one value`);
          input[field.key] = [...(input[field.key] as string[] | undefined ?? []), ...values];
        } else input[field.key] = field.kind === 'number' && /^-?\d+$/.test(value) ? Number(value) : value;
      }
      operation.prepare?.(input, process.stdin.isTTY === true);
      return input;
    },
    async execute(input, context) {
      const binding: OperationBinding = { api, surface: 'cli', text: operationText, expressFromCli, cwd: context.cwd,
        stdin: { tty: process.stdin.isTTY === true, read: readStdin },
        identity: () => commandIdentity(context.env, context.owner), clock: () => commandClock(context)(),
        ledgerLocation: api.deliveryLedgerLocation(context.env, context.homeDir),
        exit: code => { process.exitCode = code; }, progress: text => { process.stderr.write(`${text}\n`); } };
      const parsed = operation.cliSchema.safeParse(input);
      if (!parsed.success) {
        if (context.squarePath === undefined && parsed.error.issues.some(issue => issue.path[0] === 'location'))
          fail(missingLocation(context.command));
        const error = inputFailure(parsed.error);
        const recovery = operation.invalid?.(input, error, binding);
        if (recovery !== undefined) return recovery;
        fail(error.message);
      }
      const args = parsed.data;
      if (operation.interrupted === undefined) return operation.run(binding, args, {});
      const controller = new AbortController();
      const interrupt = () => controller.abort();
      process.once('SIGINT', interrupt);
      try { return await operation.run(binding, args, { signal: controller.signal }); }
      catch (error) {
        if (!controller.signal.aborted) throw error;
        process.exitCode = 130;
        return operation.interrupted(context.squarePath!, binding.text);
      } finally { process.off('SIGINT', interrupt); }
    },
    present(result) { if (result !== '') process.stdout.write(result); },
  };
}
