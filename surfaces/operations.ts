import path from 'node:path';
import { z } from 'zod/v4';
import { buildShape, checkReplace, expressShape, historyShape, issueText, joinShape, listShape, listenerShape, location, muteShape,
  participant, perceiveShape, requiredParticipant, stripLeadingAt, viewer, type ExpressInput } from '../core/operation-inputs.js';
import type { AttentionVerb } from '../core/decisions.js';
import { parseParticipantList, SquareError, validateName, type Owner, type WakeAddress } from '../core/model.js';
import { BUILD_HINT } from '../core/hints.js';
import { enclosingSquareDir } from '../core/neutral.js';
import { akumaDeliveryOwner, requireAkumaActor } from '../core/owner.js';
import { isReservedHumanName } from '../core/square-values.js';
import { discover, muteDeliveryLedger, requireJoinName, requireOwner, Square } from '../api/square-api.js';
import type { OperationControl, Participant, SquareBuildInput } from '../api/types.js';
import { renderBuildResult, renderExpressTool, renderJoinResult, renderLifecycleResult, renderListenerChange, renderMuteResult,
  renderSquareList, renderStatusResult } from './operation-presentation.js';
import { renderHistoryResult } from './history-presentation.js';
import { renderPerceiveTool, renderWatchReplacement } from './perceive-presentation.js';
import { withPathOutput } from './presentation.js';

export type Input = Record<string, unknown>;
type Identity = () => { owner?: Owner; wakeAddress?: WakeAddress };
type OpenSquare = (control?: OperationControl) => Promise<Square>;
export type ExpressFromCli = (open: OpenSquare, input: ExpressionInput, identity: Identity, invalidReply?: SquareError) => Promise<string>;
export interface OperationBinding {
  surface: 'cli' | 'tool';
  identity: Identity;
  expressFromCli?: ExpressFromCli;
  stdin?: { tty: boolean; read: () => Promise<string> };
  cwd?: string;
  ledgerLocation?: string;
  clock: () => number;
  exit?: (code: number) => void;
  progress?: (text: string) => void;
}

type Coordinates = { location?: string; as?: string };
type FieldHint = { alias?: string; flag?: string; positional?: boolean; value?: string; required?: boolean; allowEmpty?: boolean; split?: (value: string) => string[]; hidden?: boolean };
interface CliHints {
  fields?: Record<string, FieldHint>;
  prepare?: (input: Input, stdinIsTTY: boolean) => void;
  invalid?: (input: Input, error: SquareError, binding: OperationBinding) => Promise<string> | undefined;
  interrupted?: (location: string) => string;
}
type ToolPresentation = ReturnType<typeof renderExpressTool> | ReturnType<typeof renderPerceiveTool> | { text: string; card?: never };
interface Operation extends CliHints {
  name: string;
  aliases?: readonly string[];
  summary: string;
  group: 'participant' | 'host';
  inputSchema: z.ZodObject;
  cliSchema: z.ZodObject;
  run(binding: OperationBinding, args: Input, control: OperationControl): Promise<string>;
  runTool(binding: OperationBinding, args: Input, control: OperationControl): Promise<ToolPresentation>;
}

const fromHint = { split: parseParticipantList, value: 'names' };
const bodyHint = { positional: true, value: 'body | -' };
const idHint = { value: 'activity-ids' };

function operation<S extends z.ZodRawShape, C extends z.ZodRawShape = {}>(
  name: string, summary: string, shape: S, hints: CliHints & {
    location?: false | string; as?: z.ZodType<string | undefined>; group?: Operation['group']; aliases?: readonly string[];
    cliShape?: C;
    check?: (input: Coordinates & z.output<z.ZodObject<S>>, issue: (field: string, message: string) => void, cli: boolean) => void;
  },
  run: (binding: OperationBinding, input: Coordinates & Omit<z.output<z.ZodObject<S>>, keyof C> & z.output<z.ZodObject<C>>, control: OperationControl) => Promise<string | ToolPresentation>,
): Operation {
  const fields = { ...shape, ...(hints.as === undefined ? {} : { as: hints.as }),
    ...(hints.location === false ? {} : { location: hints.location === undefined ? location : location.optional().describe(hints.location) }) };
  const check = (cli: boolean) => (input: Input, ctx: z.RefinementCtx) => {
    const issue = (field: string, message: string) => ctx.addIssue({ code: 'custom', path: [field], message });
    hints.check?.(input as Coordinates & z.output<z.ZodObject<S>>, issue, cli);
  };
  const inputSchema = z.strictObject(fields).superRefine(check(false));
  const cliSchema = z.strictObject({ ...fields, ...hints.cliShape }).superRefine(check(true));
  return { name, summary, group: hints.group ?? 'participant', ...hints, inputSchema, cliSchema,
    async run(binding, args, control) {
      const output = await run(binding, args as Parameters<typeof run>[1], control);
      return typeof output === 'string' ? output : output.text;
    },
    async runTool(binding, args, control) {
      const input = args as Parameters<typeof run>[1];
      const output = await run(binding, input.as === undefined ? input : { ...input, as: stripLeadingAt(input.as) }, control);
      return typeof output === 'string' ? { text: output } : output;
    } };
}

export const expressNeedsBody = ({ body, metadata }: Input): boolean => body === undefined && metadata === undefined;

export function inputFailure(error: z.ZodError, metadataField?: string, needsBody = false): SquareError {
  // Keep the required-body refusal even when another invalid field stops schema refinements.
  if (needsBody) return new SquareError('invalid_args', ['body is required', issueText(error.issues.filter(issue => issue.path[0] !== 'body'))].filter(Boolean).join('\n'));
  const [issue] = error.issues;
  if (error.issues.length === 1 && issue.path[0] === 'reply')
    return new SquareError('invalid_args', issue.message, { reason: 'invalid_reply', activityUnsent: true });
  return new SquareError('invalid_args', issueText(error.issues, metadataField));
}

function open(binding: OperationBinding, location: string | undefined, control?: OperationControl) {
  return Square.at({ cwd: binding.cwd, path: location, ledgerLocation: binding.ledgerLocation, clock: binding.clock }, control);
}
async function inSquare<T>(binding: OperationBinding, args: Coordinates, control: OperationControl,
  work: (square: Square, location: string) => Promise<T>,
) {
  const square = await open(binding, args.location, control);
  try { return await work(square, binding.surface === 'cli' ? args.location! : square.location); }
  finally { await square.close(); }
}

type ExpressionInput = Coordinates & Omit<ExpressInput, 'metadata'> & { metadata?: unknown };
function cliExpression(binding: OperationBinding, input: ExpressionInput, invalidReply?: SquareError): Promise<string> {
  return binding.expressFromCli!(control => open(binding, input.location, control), input, binding.identity, invalidReply);
}

export async function buildSquare(input: SquareBuildInput, control?: OperationControl) {
  const square = await Square.build(input, control);
  try {
    // These settings were validated and committed by build. No status read is needed.
    return {
      location: square.location,
      throttlePerMinute: input.throttlePerMinute,
      discoverable: enclosingSquareDir(square.location) !== undefined,
      hint: BUILD_HINT,
    };
  } finally { await square.close(); }
}

function discoveryWorldRoot({ owner, wakeAddress }: ReturnType<Identity>): string | undefined {
  if (owner === undefined || wakeAddress?.kind !== 'keiyaku') return undefined;
  try {
    const actor = requireAkumaActor(wakeAddress.address);
    if (akumaDeliveryOwner(actor) === owner) return actor.world;
  } catch { /* A malformed route is not an actor binding. */ }
}

const RESERVED_HUMAN_SURFACE_ERROR = 'The participant name @human is reserved for the human and cannot be used from MCP or CLI.';

export async function selectAgentSeat(
  square: Pick<Square, 'participant' | 'seatsOf'>,
  owner: Owner | undefined,
  requested?: string,
): Promise<Participant> {
  if (requested !== undefined) {
    if (isReservedHumanName(requested)) {
      throw new SquareError('invalid_name', RESERVED_HUMAN_SURFACE_ERROR);
    }
    return square.participant(requested, { owner: requireOwner(owner) });
  }
  const caller = requireOwner(owner);
  const seats = await square.seatsOf(caller);
  const nonHuman = seats.filter(seat => !isReservedHumanName(seat.name));
  if (nonHuman.length === 1) return square.participant(nonHuman[0].name, { owner: caller });
  if (seats.length > 0 && nonHuman.length === 0) {
    throw new SquareError('invalid_name', RESERVED_HUMAN_SURFACE_ERROR);
  }
  throw new SquareError('invalid_args', nonHuman.length > 1
    ? 'Square needs an explicit participant name: this owner holds multiple names'
    : 'Square needs one unambiguous participant name');
}

async function selectStatusViewer(
  square: Pick<Square, 'seatsOf'>,
  identity: Identity,
  requested?: string,
): Promise<string | undefined> {
  if (requested !== undefined) {
    validateName(requested);
    return requested;
  }
  const owner = identity().owner;
  if (owner === undefined) return undefined;
  const seats = await square.seatsOf(requireOwner(owner));
  return seats.length === 1 ? seats[0].name : undefined;
}

const listCwd = z.string().min(1).optional().describe('Directory to search for squares (defaults to the current workspace).');

function listenerOperation(verb: AttentionVerb, summary: string): Operation {
  return operation(verb, summary, listenerShape, { as: participant, fields: { target: { positional: true, value: 'participant' } } },
    (binding, { location, as, target }, control) => inSquare(binding, { location }, control, async (square, location) => {
      const seat = await selectAgentSeat(square, binding.identity().owner, as);
      return renderListenerChange(location, verb, await seat[verb]({ target: stripLeadingAt(target) }, control));
    }));
}

export const OPERATIONS: readonly Operation[] = [
  operation('list', 'Find squares in .square/ (including the enclosing git repo or Keiyaku world). See your joined names and what is waiting for them.', { ...listShape, cwd: listCwd },
  { location: false, group: 'host', aliases: ['ls'], fields: { after: { value: 'path' }, cwd: { value: 'dir' } } }, async (binding, { cwd: requestedCwd, ...options }, control) => {
    const { joined, unread, after } = options;
    let identity: ReturnType<Identity> = {};
    try { identity = binding.identity(); }
    catch (error) { if (binding.surface !== 'cli' || joined || unread) throw error; }
    const { cwd: bindingCwd, ledgerLocation, clock } = binding;
    const cwd = requestedCwd === undefined ? bindingCwd : path.resolve(bindingCwd ?? process.cwd(), requestedCwd);
    const result = await discover({ cwd }, { ...options, owner: identity.owner, worldRoot: discoveryWorldRoot(identity), ledgerLocation, clock }, control);
    return renderSquareList(result, { now: clock(), cwd: requestedCwd === undefined ? undefined : cwd, joined, unread, after });
  }),
  operation('build', 'Create a square from Markdown without joining. Prefer .square/<name>.square so list discovers it.', buildShape,
  { group: 'host', fields: { markdown: { positional: true, required: false, value: 'markdown | -' }, throttlePerMinute: { alias: '--throttle' }, force: { alias: '-f' } },
    cliShape: {
      markdown: buildShape.markdown.describe('Markdown context. Use - or pipe stdin with no argument; use -- before text that looks like a flag.'),
      force: z.boolean().optional().describe('Replace an existing artifact.'),
    },
    prepare(input, tty) { if (input.markdown === undefined && !tty) input.markdown = '-'; },
  }, async (binding, { location, markdown, throttlePerMinute, force }, control) => {
    if (binding.stdin && markdown === '-') {
      const read = buildShape.markdown.safeParse(await binding.stdin.read());
      if (!read.success) throw new SquareError('invalid_args', `markdown ${read.error.issues[0].message}`);
      markdown = read.data;
    }
    return renderBuildResult(await buildSquare({
      cwd: binding.cwd, path: location, ledgerLocation: binding.ledgerLocation, clock: binding.clock,
      markdown, throttlePerMinute, force,
    }, control));
  }),
  operation('join', 'Step into the square under your name and see what was said most recently.', joinShape,
  { as: requiredParticipant }, (binding, { as, location, ...options }, control) =>
    inSquare(binding, { location }, control, async square => {
      const name = requireJoinName(as);
      if (isReservedHumanName(name)) {
        throw new SquareError('invalid_name', RESERVED_HUMAN_SURFACE_ERROR);
      }
      const identity = binding.identity();
      const result = await square.join(name, { ...identity, owner: requireOwner(identity.owner), ...options }, control);
      return renderJoinResult(result);
    })),
  operation('express', 'Speak or act in the square. Plain words, half-formed ideas and *actions* all belong here. Said to no one in particular, your words reach those who listen to you.', expressShape,
  { as: participant, fields: { body: bodyHint, mentions: { flag: '--mention', allowEmpty: true, value: 'names', split: parseParticipantList }, reply: { value: 'activity-id' }, force: { alias: '-f' }, metadata: { value: 'json' } },
    cliShape: { metadata: z.string().transform((text, ctx): unknown => {
      try { return JSON.parse(text); }
      catch { ctx.addIssue({ code: 'custom', message: 'must be JSON' }); return z.NEVER; }
    }).optional().describe(expressShape.metadata.description!) },
    prepare(input, tty) { if (!tty && expressNeedsBody(input)) input.body = '-'; },
    check(input, issue, cli) {
      if (expressNeedsBody(input)) issue('body', cli ? 'is required unless metadata is supplied' : 'is required');
    },
    invalid(input, error, binding) {
      // Preserve the raw draft even when the reply fails schema validation.
      if (error.facts?.reason === 'invalid_reply') return cliExpression(binding, input, error);
    },
  }, (binding, input, control) => {
    input = { ...input, mentions: input.mentions?.map(stripLeadingAt) };
    if (binding.surface === 'cli') return cliExpression(binding, input);
    const { as, location, ...options } = input as Coordinates & ExpressInput;
    return inSquare(binding, { location }, control, async square => renderExpressTool(
      await (await selectAgentSeat(square, binding.identity().owner, as)).express(options, control)));
  }),
  operation('perceive', 'Take in what reached you since you last looked: mentions, replies, and words from those you listen to.', perceiveShape,
  { as: participant, fields: { ids: idHint, from: fromHint, wait: { value: 'duration' } }, check: checkReplace,
    interrupted: location => withPathOutput(location, '○ you step back — perceive stopped'),
  }, (binding, { location, as, from, ...input }, control) =>
    inSquare(binding, { location }, control, async square => {
      const options = { ...input, from: from?.map(stripLeadingAt) };
      const result = await (await selectAgentSeat(square, binding.identity().owner, as)).perceive(options, {
        ...control, onProgress(progress) {
          control.onProgress?.(progress);
          if (progress.kind === 'perceive-started' && progress.replacementRequested)
            binding.progress?.(renderWatchReplacement(progress.replaced));
        },
      });
      binding.exit?.(result.reason === 'already-active' ? 1 : 0);
      const host = await square.status({}, control).catch(() => undefined);
      return renderPerceiveTool(result, options, host);
    })),
  operation('history', 'Look back at what was said without taking anything in.', historyShape,
  { fields: { ids: idHint, context: { alias: '-C' }, from: fromHint, search: { value: 'text' },
    after: { value: 'id-or-time' }, before: { value: 'id-or-time' }, to: { value: 'name' } } },
  (binding, { location, as: _as, from, to, ...query }, control) => inSquare(binding, { location }, control, async (square, location) => {
    const senders = from?.map(stripLeadingAt);
    senders?.forEach(validateName);
    return renderHistoryResult(location, await square.history({ ...query, from: senders, to: to === undefined ? undefined : stripLeadingAt(to) }, control));
  })),
  listenerOperation('listen', "Turn an ear toward one participant's future activity."),
  listenerOperation('unlisten', 'Hear only direct mentions and replies from one participant again.'),
  listenerOperation('ignore', "Stop hearing one participant's future activity."),
  operation('done', 'Step out of the square.', {}, {
    as: participant, cliShape: { body: z.string().optional() }, fields: { body: { ...bodyHint, hidden: true } },
  }, async (binding, { location, as, body }, control) => {
    if (binding.stdin && (body === '-' || (!body && !binding.stdin.tty))) body = await binding.stdin.read();
    return inSquare(binding, { location }, control, async square =>
      renderLifecycleResult(await (await selectAgentSeat(square, binding.identity().owner, as)).done(body, control)));
  }),
  operation('status', 'Look around the square: who is here, the latest activity, and your attention.', {}, {
    as: viewer,
  }, (binding, { location, as }, control) => inSquare(binding, { location }, control, async (square, location) => {
    const viewer = await selectStatusViewer(square, binding.identity, as);
    return renderStatusResult(location, await square.status({ viewer }, control));
  })),
  operation('mute', 'Pause or resume automatic notifications. Whatever reaches you stays waiting for perceive.', muteShape,
  { location: 'Path to the .square file. Omit to set the hold for the entire ledger.', as: participant,
    fields: { duration: { positional: true, value: 'duration | off' } },
    check({ location, as }, issue) { if (location === undefined && as !== undefined) issue('as', 'needs a square location for mute'); },
  }, async (binding, { location, as, duration }, control) => {
    if (location === undefined) return renderMuteResult(undefined,
      await muteDeliveryLedger({ duration, ledgerLocation: binding.ledgerLocation, clock: binding.clock }, control));
    return inSquare(binding, { location }, control, async (square, location) => renderMuteResult(location,
      await (await selectAgentSeat(square, binding.identity().owner, as)).mute({ duration }, control)));
  }),
];

function fieldFlag(field: string): string {
  return `--${field.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`;
}

export const CLI_OPERATIONS = OPERATIONS.map(operation => {
  const fields = Object.entries(operation.cliSchema.shape).map(([key, schema]) => {
    const hint = operation.fields?.[key];
    const bareSchema = schema instanceof z.ZodOptional ? schema.unwrap() : schema;
    return { key, schema, required: !(schema instanceof z.ZodOptional), flag: hint?.flag ?? fieldFlag(key), ...hint,
      kind: bareSchema instanceof z.ZodBoolean ? 'boolean' : bareSchema instanceof z.ZodNumber ? 'number' : bareSchema instanceof z.ZodArray ? 'array' : 'string',
      value: hint?.value ?? (bareSchema instanceof z.ZodNumber ? 'N' : key === 'location' ? 'square' : key === 'as' ? 'name' : key),
    } as const;
  });
  return { names: [operation.name, ...operation.aliases ?? []], summary: operation.summary, operation, fields };
});