import { renderGlobalHelp, renderSubcommandHelp } from './help.js';
import { SQUARE_IDENTITY } from '../hosts/identity.js';

import { type CommandSpec, fail, unknownCommand, usage } from './context.js';

export const helpCommand: CommandSpec<{ command?: string }, string> = {
  parse(argv) {
    if (argv.length > 1) fail('✕ help takes at most one command');
    return { command: argv[0] };
  },
  execute(intent) {
    if (intent.command === undefined) return renderGlobalHelp();
    const rendered = renderSubcommandHelp(intent.command);
    if (rendered === undefined) unknownCommand(intent.command);
    return rendered;
  },
  present: (result) => process.stdout.write(result),
};

export const versionCommand: CommandSpec<undefined, string> = {
  parse(argv) {
    if (argv.length > 0) usage('version', `version does not know ${argv[0]}`);
    return undefined;
  },
  execute() {
    return `${SQUARE_IDENTITY.packageVersion}\n`;
  },
  present: (result) => process.stdout.write(result),
};
