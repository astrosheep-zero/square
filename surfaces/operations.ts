import path from 'node:path';
import { z } from 'zod/v4';
import { attentionShape, body, buildShape, checkReplace, expressShape, historyShape, issueText, joinShape, listShape, location, muteShape,
  participant, perceiveShape, requiredParticipant, stripLeadingAt, viewer, type AttentionInput, type ExpressInput, type PerceiveOptions } from '../core/operation-inputs.js';
import { parseParticipantList, SquareError, validateName, type Owner, type WakeAddress } from '../core/model.js';
import { BUILD_HINT } from '../core/hints.js';
import { enclosingSquareDir } from '../core/neutral.js';
import { akumaDeliveryOwner, requireAkumaActor } from '../core/owner.js';
import { requireOwner } from '../core/runtime.js';
import { isReservedHumanName } from '../core/square-values.js';
import type { Square } from '../api/square-api.js';
import type { DiscoveryResult, ExpressResult, HistoryResult, JoinResult, LifecycleResult, ListenerChangeResult, MuteResult, OperationControl, Participant, PerceiveResult, SquareBuildInput, StatusResult } from '../api/types.js';

export type Input = Record<string, unknown>;
interface OperationText {
  build(result: Awaited<ReturnType<typeof buildSquare>>): string;
  list(result: DiscoveryResult, options: { now: number; cwd?: string; joined?: boolean; unread?: boolean; after?: string }): string;
  join(result: JoinResult): string;
  express(result: ExpressResult): string;
  perceive(result: PerceiveResult, options: PerceiveOptions, host?: StatusResult): string;
  history(location: string, result: HistoryResult): string;
  attention(location: string, state: AttentionInput['state'], result: ListenerChangeResult): string | undefined;
  done(result: LifecycleResult): string;
  status(location: string, result: StatusResult): string;
  mute(location: string | undefined, result: MuteResult | Pick<MuteResult, 'mutedUntil'>): string;
  perceiveProgress(replaced: boolean): string;
  perceiveStopped(location: string): string;
}
type Identity = () => { owner?: Owner; wakeAddress?: WakeAddress };
type OpenSquare = (control?: OperationControl) => Promise<Square>;
export type ExpressFromCli = (open: OpenSquare, input: ExpressionInput, identity: Identity, invalidReply?: SquareError) => Promise<string>;
export interface OperationBinding {
  api: typeof import('../api/square-api.js');
  surface: 'cli' | 'tool';
  identity: Identity;
  text: OperationText;
  expressFromCli?: ExpressFromCli;
  stdin?: { tty: boolean; read: () => Promise<string> };
  cwd?: string;
  ledgerLocation?: string;
  clock: () => number;
  exit?: (code: number) => void;
  progress?: (text: string) => void;
}

type Coordinates = { location?: string; as?: string };
type FieldHint = { short?: string; flag?: string; positional?: boolean; value?: string; repeat?: boolean; split?: (value: string) => string[]; once?: boolean; hidden?: boolean };
interface CliHints {
  fields?: Record<string, FieldHint>;
  prepare?: (input: Input, stdinIsTTY: boolean) => void;
  invalid?: (input: Input, error: SquareError, binding: OperationBinding) => Promise<string> | undefined;
  interrupted?: (location: string, text: OperationText) => string;
}
interface Projection {
  name: string;
  aliases?: readonly string[];
  summary?: string;
  fixed?: Input;
}
interface Operation extends CliHints {
  name: string;
  summary: string;
  group: 'participant' | 'host';
  inputSchema: z.ZodObject;
  cliSchema: z.ZodObject;
  projections: readonly Projection[];
  run(binding: OperationBinding, args: Input, control: OperationControl): Promise<string>;
}

const fromHint = { split: parseParticipantList, value: 'names' };
const bodyHint = { positional: true, value: 'body | -' };
const idHint = { value: 'activity-ids' };

function operation<S extends z.ZodRawShape, C extends z.ZodRawShape = {}>(
  name: string, summary: string, shape: S, hints: CliHints & {
    location?: false | string; as?: z.ZodType<string | undefined>; group?: Operation['group']; aliases?: readonly string[];
    projections?: readonly Projection[]; cliShape?: C;
    check?: (input: Coordinates & z.output<z.ZodObject<S>>, issue: (field: string, message: string) => void) => void;
    cliCheck?: (input: Coordinates & z.output<z.ZodObject<C>>, issue: (field: string, message: string) => void) => void;
  },
  run: (binding: OperationBinding, input: Coordinates & Omit<z.output<z.ZodObject<S>>, keyof C> & z.output<z.ZodObject<C>>, control: OperationControl) => Promise<string | undefined>,
): Operation {
  const fields = { ...shape, ...(hints.as === undefined ? {} : { as: hints.as }),
    ...(hints.location === false ? {} : { location: hints.location === undefined ? location : location.optional().describe(hints.location) }) };
  const check = (cli: boolean) => (input: Input, ctx: z.RefinementCtx) => {
    const issue = (field: string, message: string) => ctx.addIssue({ code: 'custom', path: [field], message });
    hints.check?.(input as Coordinates & z.output<z.ZodObject<S>>, issue);
    if (cli) hints.cliCheck?.(input as Coordinates & z.output<z.ZodObject<C>>, issue);
  };
  const inputSchema = z.strictObject(fields).superRefine(check(false));
  const cliSchema = z.strictObject({ ...fields, ...hints.cliShape }).superRefine(check(true));
  return { name, summary, group: hints.group ?? 'participant', ...hints, inputSchema, cliSchema,
    projections: hints.projections ?? [{ name, aliases: hints.aliases }],
    async run(binding, args, control) {
      const input = args as Parameters<typeof run>[1];
      // The CLI has already normalized its global --as flag.
      return await run(binding, binding.surface === 'tool' && input.as !== undefined
        ? { ...input, as: stripLeadingAt(input.as) } : input, control) ?? '';
    } };
}

export function inputFailure(error: z.ZodError): SquareError {
  const [issue] = error.issues;
  if (error.issues.length === 1 && issue.path[0] === 'reply')
    return new SquareError('invalid_args', issue.message, { reason: 'invalid_reply', activityUnsent: true });
  return new SquareError('invalid_args', issueText(error));
}

function open(binding: OperationBinding, location: string | undefined, control?: OperationControl) {
  return binding.api.Square.at({ cwd: binding.cwd, path: location, ledgerLocation: binding.ledgerLocation, clock: binding.clock }, control);
}
async function inSquare(binding: OperationBinding, args: Coordinates, control: OperationControl,
  work: (square: Square, location: string) => Promise<string | undefined>,
) {
  const square = await open(binding, args.location, control);
  try { return await work(square, binding.surface === 'cli' ? args.location! : square.location); }
  finally { await square.close(); }
}

type ExpressionInput = Coordinates & Omit<ExpressInput, 'metadata' | 'reply'> & { metadata?: string; reply?: string };
function cliExpression(binding: OperationBinding, input: ExpressionInput, invalidReply?: SquareError): Promise<string> {
  return binding.expressFromCli!(control => open(binding, input.location, control), input, binding.identity, invalidReply);
}

export async function buildSquare(api: OperationBinding['api'], input: SquareBuildInput, control?: OperationControl) {
  const square = await api.Square.build(input, control);
  try {
    // These settings were validated and committed by build. No status read is needed.
    return {
      location: square.location,
      hardCap: input.hardCap ?? null,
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

export const OPERATIONS: readonly Operation[] = [
  operation('list', 'Find squares in .square/ (including the enclosing git repo or Keiyaku world). See your joined names and what is waiting for them.', { ...listShape, cwd: listCwd },
  { location: false, group: 'host', aliases: ['ls'], fields: { after: { once: true, value: 'path' }, cwd: { once: true, value: 'dir' } } }, async (binding, { cwd: requestedCwd, ...options }, control) => {
    const { joined, unread, after } = options;
    let identity: ReturnType<Identity> = {};
    try { identity = binding.identity(); }
    catch (error) { if (binding.surface !== 'cli' || joined || unread) throw error; }
    const { cwd: bindingCwd, ledgerLocation, clock } = binding;
    const cwd = requestedCwd === undefined ? bindingCwd : path.resolve(bindingCwd ?? process.cwd(), requestedCwd);
    const result = await binding.api.discover({ cwd }, { ...options, owner: identity.owner, worldRoot: discoveryWorldRoot(identity), ledgerLocation, clock }, control);
    return binding.text.list(result, { now: clock(), cwd: requestedCwd === undefined ? undefined : cwd, joined, unread, after });
  }),
  // The dedicated CLI build keeps stdin and CLI-only --force.
  operation('build', 'Create a new square from Markdown without joining or replacing anything. Prefer .square/<name>.square so list discovers it.', buildShape,
  { group: 'host', projections: [] }, async (binding, { location, markdown, hardCap, throttlePerMinute, template }, control) =>
    binding.text.build(await buildSquare(binding.api, {
      cwd: binding.cwd, path: location, ledgerLocation: binding.ledgerLocation, clock: binding.clock,
      markdown, hardCap, throttlePerMinute, template,
    }, control))),
  operation('join', 'Step into the square under your name and see what was said most recently.', joinShape,
  { as: requiredParticipant }, (binding, { as, location, ...options }, control) =>
    inSquare(binding, { location }, control, async square => {
      const name = binding.api.requireJoinName(as);
      if (isReservedHumanName(name)) {
        throw new SquareError('invalid_name', RESERVED_HUMAN_SURFACE_ERROR);
      }
      const identity = binding.identity();
      const result = await square.join(name, { ...identity, owner: binding.api.requireOwner(identity.owner), ...options }, control);
      return binding.text.join(result);
    })),
  operation('express', 'Speak or act in the square. Plain words, half-formed ideas and *actions* all belong here. Said to no one in particular, your words reach those who listen to you.', expressShape,
  { as: participant, fields: { body: bodyHint, mentions: { flag: '--mention', repeat: true, value: 'names', split: parseParticipantList }, reply: { value: 'activity-id' }, force: { short: '-f' }, metadata: { value: 'json' } },
    cliShape: { body: body.optional().describe(body.description!), metadata: z.string().refine(text => { try { JSON.parse(text); return true; } catch { return false; } }, 'must be JSON').optional().describe('Attach a JSON object to the activity.') },
    prepare(input, tty) { if (input.body === undefined && input.metadata === undefined && !tty) input.body = '-'; },
    cliCheck(input, issue) { if (input.body === undefined && input.metadata === undefined) issue('body', 'is required unless metadata is supplied'); },
    invalid(input, error, binding) {
      // Preserve the raw draft even when the reply fails schema validation.
      if (error.facts?.reason === 'invalid_reply') return cliExpression(binding, input, error);
    },
  }, (binding, input, control) => {
    input = { ...input, mentions: input.mentions?.map(stripLeadingAt) };
    if (binding.surface === 'cli') return cliExpression(binding, input);
    const { body, as, location, metadata: _metadata, ...options } = input;
    return inSquare(binding, { location }, control, async square => binding.text.express(
      await (await selectAgentSeat(square, binding.identity().owner, as)).express(body, options, control)));
  }),
  operation('perceive', 'Take in what reached you since you last looked: mentions, replies, and words from those you listen to.', perceiveShape,
  { as: participant, fields: { ids: idHint, from: fromHint, wait: { value: 'duration' } }, check: checkReplace,
    interrupted: (location, text) => text.perceiveStopped(location),
  }, (binding, { location, as, from, ...input }, control) =>
    inSquare(binding, { location }, control, async square => {
      const options = { ...input, from: from?.map(stripLeadingAt) };
      const result = await (await selectAgentSeat(square, binding.identity().owner, as)).perceive(options, {
        ...control, onProgress(progress) {
          control.onProgress?.(progress);
          if (progress.kind === 'perceive-started' && progress.replacementRequested)
            binding.progress?.(binding.text.perceiveProgress(progress.replaced));
        },
      });
      binding.exit?.(result.reason === 'already-active' || result.reason === 'capped' ? 1 : 0);
      const host = await square.status({}, control).catch(() => undefined);
      return binding.text.perceive(result, options, host);
    })),
  operation('history', 'Look back at what was said without taking anything in.', historyShape,
  { fields: { ids: idHint, context: { short: '-C' }, from: fromHint,
    after: { value: 'id-or-time' }, before: { value: 'id-or-time' }, to: { value: 'name' } } },
  (binding, { location, as: _as, from, to, ...query }, control) => inSquare(binding, { location }, control, async (square, location) => {
    const senders = from?.map(stripLeadingAt);
    senders?.forEach(validateName);
    return binding.text.history(location, await square.history({ ...query, from: senders, to: to === undefined ? undefined : stripLeadingAt(to) }, control));
  })),
  operation('attention', 'Listen to, ignore, or return to neutral (unlisten) for one participant.', attentionShape,
  { as: participant, fields: { target: { positional: true, value: 'participant' } }, projections: [
    { name: 'listen', fixed: { state: 'listen' }, summary: "Turn an ear toward one participant's future activity." },
    { name: 'unlisten', fixed: { state: 'neutral' }, summary: "Return to direct attention from one participant." },
    { name: 'ignore', fixed: { state: 'ignore' }, summary: "Stop hearing one participant's future activity." },
  ] }, (binding, { location, as, ...input }, control) => inSquare(binding, { location }, control, async (square, location) =>
    binding.text.attention(location, input.state, await (await selectAgentSeat(square, binding.identity().owner, as)).attention({ ...input, target: stripLeadingAt(input.target) }, control)))),
  operation('done', 'Step out of the square.', {}, {
    as: participant, cliShape: { body: z.string().optional() }, fields: { body: { ...bodyHint, hidden: true } },
  }, async (binding, { location, as, body }, control) => {
    if (binding.stdin && (body === '-' || (!body && !binding.stdin.tty))) body = await binding.stdin.read();
    return inSquare(binding, { location }, control, async square =>
      binding.text.done(await (await selectAgentSeat(square, binding.identity().owner, as)).done(body, control)));
  }),
  operation('status', 'Look around the square: who is here, the latest activity, and who you listen to.', {}, {
    as: viewer,
  }, (binding, { location, as }, control) => inSquare(binding, { location }, control, async (square, location) => {
    const viewer = await selectStatusViewer(square, binding.identity, as);
    return binding.text.status(location, await square.status({ viewer }, control));
  })),
  operation('mute', 'Pause or resume automatic notifications. Whatever reaches you stays waiting for perceive.', muteShape,
  { location: 'Path to the .square file. Omit to set the hold for the entire ledger.', as: participant,
    fields: { duration: { positional: true, value: 'duration | off' } },
    check({ location, as }, issue) { if (location === undefined && as !== undefined) issue('as', 'needs a square location for mute'); },
  }, async (binding, { location, as, duration }, control) => {
    if (location === undefined) return binding.text.mute(undefined,
      await binding.api.muteDeliveryLedger({ duration, ledgerLocation: binding.ledgerLocation, clock: binding.clock }, control));
    return inSquare(binding, { location }, control, async (square, location) => binding.text.mute(location,
      await (await selectAgentSeat(square, binding.identity().owner, as)).mute({ duration }, control)));
  }),
];

function fieldFlag(field: string): string {
  return `--${field.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`;
}

export const CLI_OPERATIONS = OPERATIONS.flatMap(operation => operation.projections.map(projection => {
  const fields = Object.entries(operation.cliSchema.shape).filter(([key]) => !Object.hasOwn(projection.fixed ?? {}, key)).map(([key, schema]) => {
    const hint = operation.fields?.[key];
    const bareSchema = schema instanceof z.ZodOptional ? schema.unwrap() : schema;
    return { key, schema, required: !(schema instanceof z.ZodOptional), flag: hint?.flag ?? fieldFlag(key), ...hint,
      kind: bareSchema instanceof z.ZodBoolean ? 'boolean' : bareSchema instanceof z.ZodNumber ? 'number' : bareSchema instanceof z.ZodArray ? 'array' : 'string',
      value: hint?.value ?? (bareSchema instanceof z.ZodEnum ? bareSchema.options.join('|') : bareSchema instanceof z.ZodNumber ? 'N' : key === 'location' ? 'square' : key === 'as' ? 'name' : key),
    } as const;
  });
  return { ...projection, names: [projection.name, ...projection.aliases ?? []], summary: projection.summary ?? operation.summary, operation, fields };
}));