import { deliveryLedgerLocation } from '../api/square-api.js';
import { inputFailure, type CLI_OPERATIONS, type Input, type OperationBinding } from '../surfaces/operations.js';
import { type CommandSpec, cliOption, commandClock, commandIdentity, fail, isFlagShaped, missingLocation, readStdin, requireValue, usage } from './context.js';
import { expressFromCli } from './express-presentation.js';

type CliOperation = typeof CLI_OPERATIONS[number];

export function operationCommand({ operation, fields }: CliOperation): CommandSpec<Input, string> {
  const positional = fields.find(field => field.positional);
  const locationRequired = fields.some(field => field.key === 'location' && field.required);
  return {
    parse(argv, context) {
      const input: Input = {};
      if (context.squarePath !== undefined && operation.cliSchema.shape.location) input.location = context.squarePath;
      if (context.name !== undefined && operation.cliSchema.shape.as) input.as = context.name;
      let literal = false;
      for (let index = 0; index < argv.length; index++) {
        const word = argv[index];
        if (!literal && word === '--') { literal = true; continue; }
        const field = literal ? undefined : cliOption(fields, word);
        if (field === undefined) {
          const unknownFlag = !literal && isFlagShaped(word);
          if (unknownFlag || positional === undefined || Object.hasOwn(input, positional.key)) {
            const hint = unknownFlag && positional !== undefined ? '\n· pass -- before text starting with -' : '';
            usage(context.command, `${context.command} does not know ${word}${hint}`);
          }
          input[positional.key] = word;
          continue;
        }
        if (field.kind !== 'array' && Object.hasOwn(input, field.key)) usage(context.command, `${context.command} accepts one ${field.key}`);
        if (field.kind === 'boolean') { input[field.key] = true; continue; }
        const value = requireValue(argv, index++, word, fields);
        if (field.kind === 'array') {
          const values = field.split?.(value) ?? value.split(',').map(part => part.trim());
          if (!field.allowEmpty && (values.length === 0 || values.includes(''))) usage(context.command, `${word} needs a value in every comma-separated slot`);
          input[field.key] = [...(input[field.key] as string[] | undefined ?? []), ...values];
        } else input[field.key] = field.kind === 'number' && /^-?\d+$/.test(value) ? Number(value) : value;
      }
      operation.prepare?.(input, process.stdin.isTTY === true);
      return input;
    },
    async execute(input, context) {
      if (locationRequired && context.squarePath === undefined) fail(missingLocation(context.command));
      const binding: OperationBinding = { surface: 'cli', expressFromCli, cwd: context.cwd,
        stdin: { tty: process.stdin.isTTY === true, read: readStdin },
        identity: () => commandIdentity(context.env, context.owner), clock: () => commandClock(context)(),
        ledgerLocation: deliveryLedgerLocation(context.env, context.homeDir),
        exit: code => { process.exitCode = code; }, progress: text => { process.stderr.write(`${text}\n`); } };
      const parsed = operation.cliSchema.safeParse(input);
      if (!parsed.success) {
        const error = inputFailure(parsed.error, '--metadata');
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
        return operation.interrupted(context.squarePath!);
      } finally { process.off('SIGINT', interrupt); }
    },
    present(result) { if (result !== '') process.stdout.write(result); },
  };
}
