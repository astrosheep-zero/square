import { type BuildOptions, type HardCap } from '../core/model.js';
import { buildShape } from '../core/operation-inputs.js';
import { buildSquare } from '../surfaces/operations.js';
import { renderBuildResult } from '../surfaces/operation-presentation.js';
import * as api from '../api/square-api.js';
import { type CommandSpec, squareInput, fail, parseHardCap, parsePositiveInteger, readStdin, requireValue } from './context.js';

interface BuildIntent {
  options: BuildOptions & { hardCap: HardCap };
}

export const buildCommand: CommandSpec<BuildIntent, string> = {
  parse(argv) {
    const options: BuildIntent['options'] = { force: false, hardCap: null };
    for (let index = 0; index < argv.length; index++) {
      const flag = argv[index];
      switch (flag) {
        case '--cap':
          options.hardCap = parseHardCap(requireValue(argv, index, flag));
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
          fail(`Unknown build option: ${flag}`);
      }
    }
    if (options.template !== undefined && !/^[a-zA-Z0-9-]+$/.test(options.template)) {
      fail('Invalid template name: only letters, digits, and hyphens allowed.');
    }
    return { options };
  },
  async execute(intent, context) {
    const markdown = await readStdin();
    if (!buildShape.markdown.safeParse(markdown).success) fail('Missing Markdown body snippet on stdin.');
    return renderBuildResult(await buildSquare(api, { ...squareInput(context), ...intent.options, markdown }));
  },
  present: (result) => process.stdout.write(result),
};
