import { truncateExternalDiagnostic } from '../hosts/boundary-presentation.js';
import { diagnoseSquare, migrateSquare, type MigrateSquareResult } from '../api/square-api.js';
import { displayPath, withPathOutput } from '../surfaces/presentation.js';

import { requireSquarePath, squareInput, type CommandSpec, usage } from './context.js';

interface DoctorResult {
  output: string;
  exitCode?: number;
}

export const migrateCommand: CommandSpec<undefined, MigrateSquareResult> = {
  parse(argv, context) {
    if (argv.length > 0) usage(context.command);
    return undefined;
  },
  execute(_intent, context) { return migrateSquare(squareInput(context)); },
  present(result) {
    process.stdout.write(`${displayPath(result.location)}\nformat ${result.fromVersion} → ${result.toVersion}${result.changed ? '' : ' (unchanged)'}\n`);
  },
};

export const doctorCommand: CommandSpec<undefined, DoctorResult> = {
  parse(argv, context) {
    if (argv.length > 0) usage(context.command);
    return undefined;
  },
  async execute(_intent, context) {
    const squarePath = requireSquarePath(context);
    const diagnosis = await diagnoseSquare(squareInput(context));
    if (diagnosis.unfixable !== undefined || diagnosis.standingCount === undefined) {
      return {
        output: withPathOutput(
          squarePath,
          ['✕ unreadable artifact', `  · ${truncateExternalDiagnostic(diagnosis.unfixable ?? 'the artifact could not be decoded')}`].join('\n'),
        ),
        exitCode: 2,
      };
    }
    return {
      output: withPathOutput(squarePath, '✓ no problems found', {
        participantCount: diagnosis.standingCount,
      }),
    };
  },
  present(result) {
    process.stdout.write(result.output);
    if (result.exitCode !== undefined) process.exit(result.exitCode);
  },
};
