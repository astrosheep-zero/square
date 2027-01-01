import path from 'node:path';
import { z } from 'zod/v4';
import { parseActivityId, PAGE_CAP, ACTIVITY_ID_PATTERN, MAX_LIST_DEPTH, type ActivityId } from './square-core.js';
import { parseDurationMs, parseTimeOrRelative } from './time.js';
import { compileSearchPattern, historySearch } from './search.js';
import { SquareError, type ActivityMetadata, type Owner, type WakeAddress } from './model.js';

export function stripLeadingAt(value: string): string { return value.startsWith('@') ? value.slice(1) : value; }

const requiredString = () => z.string({ error: issue => issue.input === undefined ? 'is required' : undefined });
export const location = requiredString().describe('Path to the .square file.');
export const requiredParticipant = requiredString().describe('Your name in the square.');
export const participant = requiredParticipant.optional().describe(requiredParticipant.description!);
const activityId = z.string().regex(ACTIVITY_ID_PATTERN, { error: 'must be an activity id like act/12', abort: true })
  .refine(id => parseActivityId(id) !== undefined, 'must be a representable activity id') as z.ZodType<ActivityId>;
const from = z.array(z.string()).optional().describe('Only what these participants said.');
export const buildShape = {
  markdown: requiredString().refine(text => text.trim() !== '', 'must not be blank').describe('Markdown context for the new square.'),
  throttlePerMinute: z.int().positive().optional().describe('Maximum public activities per minute.'),
};
const ids = z.array(activityId).optional().describe('Only these activity IDs, like act/12.');
const pageLimit = z.number().int().min(1).max(PAGE_CAP).optional();
const duration = z.string().refine(value => parseDurationMs(value) !== undefined, 'must be a positive duration like 30s');
export const listShape = {
  depth: z.number().int().min(0).max(MAX_LIST_DEPTH).optional().describe('How many directory levels inside .square/ to explore (default 4).'),
  limit: pageLimit.describe('How many squares per page (default 20).'),
  after: z.string().min(1).optional().describe('Continue after this square path, as listed.'),
  joined: z.boolean().optional().describe('Only squares where you are currently standing.'),
  unread: z.boolean().optional().describe('Only squares with unread activity waiting for you.'),
};
export const viewer = z.string().optional().describe('Show the latest activity as this participant sees it, plus their unread counts and attention. Defaults to your sole held name or an ambient overview.');
const doneBody = z.literal('').optional();
export const joinShape = { takeover: z.boolean().optional().describe('Claim this name from another session.') };
// Validate without rebuilding the object: every JSON key is activity content.
export const expressMetadata = (z.unknown().refine(value => value !== null && typeof value === 'object' && !Array.isArray(value),
  'must be a non-null JSON object.').meta({ type: 'object', additionalProperties: true }) as z.ZodType<ActivityMetadata>)
  .optional().describe('Attach a JSON object to the activity. A non-empty object can land without a body.');
export const expressShape = {
  body: z.string().optional().describe('What you say or do. Markdown works; *asterisks* mark an action.'),
  metadata: expressMetadata,
  mentions: z.array(z.string()).optional().describe('Who you are speaking to. If omitted, standing @names in the body count; an empty list leaves them literal.'),
  reply: activityId.optional().describe('The activity you are answering, like act/12.'),
  force: z.boolean().optional().describe('Speak now, even if a direct mention or reply reached you that you have not perceived yet.'),
  noWait: z.boolean().optional().describe('If you are speaking too fast, return at once instead of waiting.'),
};
export const perceiveShape = {
  ids, from,
  mention: z.boolean().optional().describe('Only what was addressed to you.'),
  limit: pageLimit.describe('At most this many at once (default 10).'),
  wait: duration.optional().describe('If nothing matches, wait this long for new activity, like 30s.'),
  replace: z.boolean().optional().describe('Replace another perceive already waiting for this participant.'),
};
export function checkReplace(input: { replace?: boolean; wait?: string }, issue: (field: string, message: string) => void) {
  if (input.replace !== undefined && input.wait === undefined) issue('replace', 'requires wait');
}
const bound = z.string().refine(text => parseActivityId(text) !== undefined || Number.isFinite(parseTimeOrRelative(text, 0)),
  'must be an activity ID, ISO timestamp or relative duration').optional();
export const historyShape = {
  from, to: z.string().optional().describe('Only activity that reached this participant.'),
  search: z.string().min(1).refine(value => {
    const { text, mode } = historySearch(value);
    try { compileSearchPattern(text, mode === 'literal'); return true; } catch { return false; }
  }, 'must be valid search text or a /regular expression/').optional().describe('Match names, IDs or words literally, or wrap a regular expression in slashes.'),
  ids,
  after: bound.describe('Exclusive lower bound: act/N, ISO timestamp or lookback (e.g. 30m). Take the oldest matches first, even with before.'),
  before: bound.describe('Exclusive upper bound: act/N, ISO timestamp or lookback (e.g. 30m). Without after, take the newest matching page.'),
  context: z.number().int().min(0).max(PAGE_CAP).optional().describe('Activities before and after each match.'),
  limit: pageLimit.describe('Matches per page (default 10); ignored with ids.'),
  maxChars: z.number().int().min(0).optional().describe('Characters per body (default 8192).'),
};
export const listenerShape = { target: requiredString().describe('The other participant.') };
export const muteShape = {
  duration: requiredString().refine(value => value === 'off' || parseDurationMs(value) !== undefined,
    'must be a positive duration or off').describe('Pause for a duration like 30m, or use off to resume.'),
};
const sdkSchemas = {
  list: z.strictObject({ ...listShape, owner: z.custom<Owner>().optional(), ledgerLocation: z.string().optional(), clock: z.custom<() => number>().optional(),
    worldRoot: z.string().refine(value => path.isAbsolute(value) && path.resolve(value) === value && !value.includes('\0'),
      'must be a canonical absolute path').optional() }),
  status: z.strictObject({ viewer }),
  done: z.strictObject({ body: doneBody }),
  join: z.strictObject({ ...joinShape, owner: z.custom<Owner>(), wakeAddress: z.custom<WakeAddress>().optional() }),
  express: z.strictObject(expressShape),
  perceive: z.strictObject(perceiveShape).superRefine((input, ctx) =>
    checkReplace(input, (field, message) => ctx.addIssue({ code: 'custom', path: [field], message }))),
  history: z.strictObject(historyShape),
  listener: z.strictObject(listenerShape),
  mute: z.strictObject(muteShape),
};
type SdkInput<K extends keyof typeof sdkSchemas> = z.output<(typeof sdkSchemas)[K]>;
type ReadonlyInput<T> = { readonly [K in keyof T]: T[K] extends infer V ? V extends unknown[] ? Readonly<V> : V : never };
export type DiscoveryOptions = Readonly<SdkInput<'list'>>;
export type StatusOptions = Readonly<SdkInput<'status'>>;
export type JoinOptions = SdkInput<'join'>;
export type ExpressInput = ReadonlyInput<SdkInput<'express'>>;
export type ExpressOptions = Omit<ExpressInput, 'body'>;
export type PerceiveOptions = ReadonlyInput<SdkInput<'perceive'>>;
export type HistoryQuery = ReadonlyInput<SdkInput<'history'>>;
export type ListenerInput = SdkInput<'listener'>;
export type MuteInput = SdkInput<'mute'>;

export function parseOperation<K extends keyof typeof sdkSchemas>(operation: K, input: unknown): SdkInput<K> {
  const result = sdkSchemas[operation].safeParse(input);
  if (!result.success) {
    if (operation === 'done' && result.error.issues.some(issue => issue.path[0] === 'body'))
      throw new SquareError('invalid_args', 'done only leaves the square and does not accept a message; use express before leaving', { reason: 'invalid_done_body' });
    const issues = result.error.issues.filter(issue => operation !== 'express' || issue.path[0] !== 'metadata');
    if (issues.length === 0)
      throw new SquareError('invalid_args', `Activity ${issueText(result.error.issues)}`, { activityUnsent: true });
    throw new SquareError('invalid_args', issueText(issues));
  }
  return result.data as SdkInput<K>;
}
export function issueText(issues: readonly z.ZodIssue[], metadataField = 'metadata'): string {
  return issues.map(issue => {
    const field = issue.path[0] === 'metadata' ? metadataField : issue.path.join('.');
    switch (issue.code) {
      case 'invalid_type': return issue.message === 'is required' ? `${field} ${issue.message}`
        : `${field} must be ${issue.expected === 'int' ? 'an integer' : issue.expected === 'array' ? 'an array' : `a ${issue.expected}`}`;
      case 'too_big': return `${field} must be at most ${issue.maximum}`;
      case 'too_small': return issue.origin === 'string' && issue.minimum === 1
        ? `${field} must not be empty` : `${field} must be at least ${issue.minimum}`;
      case 'invalid_value': return `${field} must be one of ${issue.values.join(', ')}`;
      case 'unrecognized_keys': return `unknown ${issue.keys.length === 1 ? 'field' : 'fields'}: ${issue.keys.join(', ')}`;
      default: return `${field} ${issue.message}`;
    }
  }).join('\n');
}
