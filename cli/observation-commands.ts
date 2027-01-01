import { once } from 'node:events';
import { runAntigravityHook, type AntigravityBoundary } from '../hosts/antigravity-hook.js';
import { runClaudeMod } from '../hosts/claude-mod.js';
import { runCodexHook, runCodexInterrupt } from '../hosts/codex-hook.js';
import { runCodexWatch } from '../hosts/codex-watch.js';
import { isSquareError, validateName } from '../core/model.js';
import { stripLeadingAt } from '../core/operation-inputs.js';
import { truncateChars } from '../core/neutral.js';
import type { ActivityId, StreamStart } from '../api/types.js';
import { inbox, PAGE_CAP, formatActivityId, parseActivityId } from '../api/square-api.js';
import { markFailureLines } from '../surfaces/operation-presentation.js';
import { type CommandSpec, withSquare, squareInput, fail, parseBoundedLimit, parseNonNegativeInteger, readStdin, requireSquarePath, requireValue, uniqueOption, usage } from './context.js';

interface StreamIntent { ndjson: boolean; forName?: string; start: StreamStart; }

export const streamCommand: CommandSpec<StreamIntent> = {
  parse(argv, context) {
    const seen = new Set<string>();
    let ndjson = false, forName: string | undefined, last = 10, after: ActivityId | undefined;
    for (let index = 0; index < argv.length; index++) {
      const flag = argv[index];
      if (flag === '--ndjson') { uniqueOption(seen, 'ndjson', context.command); ndjson = true; }
      else if (flag === '--for') {
        uniqueOption(seen, 'for', context.command);
        forName = stripLeadingAt(requireValue(argv, index++, flag));
        validateName(forName);
      } else if (flag === '--last') {
        uniqueOption(seen, 'last', context.command);
        if (after !== undefined) fail('Invalid stream options: last and after cannot be combined.');
        last = parseNonNegativeInteger(requireValue(argv, index++, flag), 'last');
        if (last > PAGE_CAP) fail(`Invalid last: maximum is ${PAGE_CAP}.`);
      } else if (flag === '--after') {
        uniqueOption(seen, 'after', context.command);
        if (seen.has('last')) fail('Invalid stream options: last and after cannot be combined.');
        const cursor = parseActivityId(requireValue(argv, index++, flag));
        if (cursor === undefined) fail('Invalid after: expected an activity id like act/12');
        after = formatActivityId(cursor);
      } else usage(context.command);
    }
    if (!ndjson && argv.length > 0) usage(context.command);
    return { ndjson, forName, start: after === undefined ? { kind: 'tail', last } : { kind: 'after', after } };
  },
  async execute(intent, context) {
    if (!intent.ndjson) {
      fail('✕ interactive stream was removed\n· use tui --plain for live readable output, or stream with --ndjson for structured output');
    }
    const squarePath = requireSquarePath(context);
    const controller = new AbortController();
    const interrupt = () => controller.abort();
    process.once('SIGINT', interrupt);
    try {
      await withSquare(context, async (square) => {
        for await (const record of square.stream({ recipient: intent.forName, start: intent.start }, { signal: controller.signal })) {
          if (!process.stdout.write(`${JSON.stringify(record)}\n`)) await once(process.stdout, 'drain', { signal: controller.signal });
        }
      }, { signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) process.exitCode = 130;
      else if (isSquareError(error) && error.code === 'unavailable') {
        process.stderr.write(`${markFailureLines(`square not found: ${squarePath}`).join('\n')}\n`);
        process.exitCode = 2;
      } else throw error;
    } finally { process.off('SIGINT', interrupt); }
  },
  present: () => {},
};

const INBOX_DEFAULT_LIMIT = 20;
const INBOX_DISPLAY_CHARS = 160;

function inboxDisplay(value: string): string {
  const truncated = truncateChars(value, INBOX_DISPLAY_CHARS - 1);
  return truncated.remaining === 0 ? truncated.text : `${truncated.text}…`;
}

interface InboxIntent { owner: string; limit: number; }
export const inboxCommand: CommandSpec<InboxIntent, string> = {
  parse(argv, context) {
    const seen = new Set<string>();
    let owner: string | undefined, limitValue: string | undefined, hasLimit = false, duplicateLimit = false;
    for (let index = 0; index < argv.length; index++) {
      if (argv[index] === '--for-owner') {
        uniqueOption(seen, 'for-owner', context.command);
        owner = requireValue(argv, index++, '--for-owner');
      } else if (argv[index] === '--limit') {
        if (hasLimit) duplicateLimit = true;
        hasLimit = true;
        const value = argv[index + 1];
        if (value !== undefined && !value.startsWith('--')) { limitValue = value; index += 1; }
      } else usage(context.command);
    }
    if (!owner) fail('inbox requires --for-owner.');
    const hint = `· use inbox with a single --limit up to ${PAGE_CAP}`;
    if (duplicateLimit) fail(`✕ inbox accepts one limit\n${hint}`);
    const limit = hasLimit ? parseBoundedLimit(limitValue, PAGE_CAP, hint) : INBOX_DEFAULT_LIMIT;
    return { owner, limit };
  },
  async execute(intent, context) {
    const data = await inbox(squareInput(context), intent.owner, { limit: intent.limit });
    return [
      ...data.rows.map((row) => `${inboxDisplay(row.name)}\t${inboxDisplay(row.squarePath)}\t${row.pending}\n`),
      ...(data.rows.length < data.total ? [`${data.rows.length} of ${data.total} memberships shown\n`] : []),
    ].join('');
  },
  present: (result) => process.stdout.write(result),
};

function hookCommand(runHook: (input: string) => Promise<unknown>): CommandSpec<undefined, void> {
  return {
    parse(argv, context) { if (argv.length > 0) usage(context.command); return undefined; },
    async execute() { await runHook(await readStdin()); },
    present: () => {},
  };
}

export const claudeModCommand = hookCommand(input => runClaudeMod(input, process.env));
export const codexHookCommand = hookCommand(input => runCodexHook(input, process.env, text => new Promise<void>((resolve, reject) => {
  process.stdout.write(text, error => error ? reject(error) : resolve());
})));
export const codexWatchCommand = hookCommand(input => runCodexWatch(input, process.env));
export const codexInterruptCommand = hookCommand(input => runCodexInterrupt(input, process.env));

export const antigravityHookCommand: CommandSpec<AntigravityBoundary> = {
  parse(argv, context) {
    const [boundary] = argv;
    if (argv.length !== 1 || (boundary !== 'pre-invocation' && boundary !== 'stop')) usage(context.command);
    return boundary;
  },
  async execute(boundary, { env }) {
    await runAntigravityHook(boundary, await readStdin(), env, text => new Promise<void>((resolve, reject) => {
      const { stdout } = process;
      // A failed write also emits an error event; leave that event to the sink's rejection.
      stdout.once('error', reject);
      stdout.write(text, error => {
        if (error) reject(error);
        else { stdout.off('error', reject); resolve(); }
      });
    }));
  },
  present() {},
};
