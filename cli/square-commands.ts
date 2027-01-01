import { type BuildOptions, type HardCap } from '../core/model.js';
import { buildShape } from '../core/operation-inputs.js';
import { buildSquare } from '../surfaces/operations.js';
import { renderBuildResult } from '../surfaces/operation-presentation.js';
import * as api from '../api/square-api.js';
import { type CommandSpec, squareInput, fail, isFlagShaped, parseHardCap, parsePositiveInteger, readStdin, requireValue, usage } from './context.js';

interface BuildIntent {
  options: BuildOptions & { hardCap: HardCap };
  markdown?: string;
}

export const buildCommand: CommandSpec<BuildIntent, string> = {
  parse(argv, context) {
    const options: BuildIntent['options'] = { force: false, hardCap: null };
    let markdown: string | undefined;
    let literal = false;
    for (let index = 0; index < argv.length; index++) {
      const flag = argv[index];
      switch (literal ? undefined : flag) {
        case '--':
          literal = true;
          break;
        case '--cap':
        case '--hard-cap':
          options.hardCap = parseHardCap(requireValue(argv, index, flag), flag);
          index += 1;
          break;
        case '--template':
          options.template = requireValue(argv, index, flag);
          index += 1;
          break;
        case '--throttle':
        case '--throttle-per-minute':
          options.throttlePerMinute = parsePositiveInteger(requireValue(argv, index, flag), flag);
          index += 1;
          break;
        case '--force':
        case '-f':
          options.force = true;
          break;
        default:
          if (!literal && isFlagShaped(flag)) usage(context.command, `Unknown build option: ${flag}\n· pass -- before text starting with -`);
          if (markdown !== undefined) usage(context.command, 'build accepts one Markdown argument');
          markdown = flag;
      }
    }
    if (options.template !== undefined && !/^[a-zA-Z0-9-]+$/.test(options.template)) {
      fail('Invalid template name: only letters, digits, and hyphens allowed.');
    }
    return { options, markdown };
  },
  async execute(intent, context) {
    if (intent.markdown === undefined && process.stdin.isTTY === true) {
      fail('✕ Missing Markdown context — pass text as an argument or pipe stdin');
    }
    const inline = intent.markdown === '-' ? undefined : intent.markdown;
    const markdown = inline ?? await readStdin();
    if (!buildShape.markdown.safeParse(markdown).success) {
      fail(inline === undefined ? 'Missing Markdown body snippet on stdin.' : '✕ Markdown context must not be blank');
    }
    return renderBuildResult(await buildSquare(api, { ...squareInput(context), ...intent.options, markdown }));
  },
  present: (result) => process.stdout.write(result),
};
