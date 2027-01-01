import {
  SquareError, isSquareError, type SquareErrorCode, type SquareErrorFacts, type ActDraft, type StoredAct, type ActivityMetadata, type JsonValue, sameName, nameKey, validateName, validateActivityMetadata, activityMetadataHasContent,
} from './model.js';
import type { UnreadActivitySummary } from './neutral.js';
import type { ParticipantFact, SquareRead } from './ports.js';
import { participantIdentity } from './square-values.js';
import { DUPLICATE_EXPRESS_WINDOW_MS, UNREAD_BLOCK_GRACE_MS, freshWatchLease, readCursor, THROTTLE_WINDOW_MS } from './runtime.js';
import { formatActivityId, MAX_IDENTITY_SET_SIZE, PAGE_CAP } from './square-core.js';
import { scanMentionCandidates, resolveMention } from './mention-parse.js';

type TimedAct<K extends ActDraft['kind'] = ActDraft['kind']> = Extract<ActDraft, { kind: K }>;

export type ParticipantPresence = 'never-joined' | 'active' | 'watching' | 'away' | 'done';
export interface ParticipantSummary {
  readonly name: string;
  readonly deliveryAvailable: boolean;
  readonly listening: readonly string[];
  readonly ignoring: readonly string[];
  readonly activityCount: number;
  readonly lastActiveAt?: number;
  readonly presence: ParticipantPresence;
  readonly unreadActivityCount: number;
  readonly pendingMentionCount: number;
  /** Active automatic-notification hold for this current owner/join seat. */
  readonly mutedUntil?: number;
}

export function resolveKnownName(facts: SquareRead, name: string): string {
  validateName(name);
  const known = facts.participant(name)?.name;
  if (known === undefined) throw new SquareError('invalid_args', `${participantIdentity(name)} has never stepped into this square`, { reason: 'never_joined' });
  return known;
}
export function decideJoin(facts: SquareRead, name: string, now: number): TimedAct<'join'> | undefined {
  validateName(name);
  const current = facts.participant(name);
  return current?.joined ? undefined : { kind: 'join', actor: current?.name ?? name, at: now };
}
function validateActivityName(name: string): void {
  try { validateName(name); }
  catch (error) {
    if (isSquareError(error)) error.facts = { ...error.facts, activityUnsent: true };
    throw error;
  }
}
function activityRefusal(code: SquareErrorCode, message: string, facts?: SquareErrorFacts): SquareError {
  return new SquareError(code, message, { ...facts, activityUnsent: true });
}
function resolveStanding(facts: SquareRead, name: string, activity = false): ParticipantFact {
  if (activity) validateActivityName(name); else validateName(name);
  const current = facts.participant(name);
  if (current === undefined) {
    const message = `${participantIdentity(name)} has not joined this square`;
    throw activity ? activityRefusal('not_joined', message) : new SquareError('not_joined', message);
  }
  return current;
}
function requireStanding(current: ParticipantFact): void {
  if (current.done) throw new SquareError('already_done', `${participantIdentity(current.name)} is already done`);
  if (!current.joined) throw new SquareError('not_joined', `${participantIdentity(current.name)} has not joined this square`);
}
export type ActDecision =
  | { type: 'sent'; act: TimedAct<'say'>; replyTo?: string; replyAuthorNotHere?: string; unmatchedMentions?: readonly string[] }
  | { type: 'duplicate'; existing: Extract<StoredAct, { kind: 'say' }> }
  | { type: 'blocked'; activitySummaries: UnreadActivitySummary[] }
  | { type: 'throttled'; delayMs: number };

function sameJsonValue(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => sameJsonValue(item, b[index]));
  }
  const aObj = a as Readonly<Record<string, JsonValue>>, bObj = b as Readonly<Record<string, JsonValue>>;
  const aKeys = Object.keys(aObj), bKeys = Object.keys(bObj);
  return aKeys.length === bKeys.length && aKeys.every((key) => Object.hasOwn(bObj, key) && sameJsonValue(aObj[key], bObj[key]));
}
function sameExpressPayload(
  existing: Extract<StoredAct, { kind: 'say' }>,
  candidate: { readonly body?: string; readonly mentions: readonly string[]; readonly reply?: number; readonly metadata?: ActivityMetadata },
): boolean {
  if (existing.reach !== undefined) return false;
  if (existing.body !== candidate.body || existing.reply !== candidate.reply) return false;
  const existingMentions = existing.mentions ?? [];
  if (existingMentions.length !== candidate.mentions.length || existingMentions.some((mention, index) => !sameName(mention, candidate.mentions[index]))) return false;
  return sameJsonValue(existing.metadata, candidate.metadata);
}

/** Count the directed suffix and hydrate only its last activity by index per spelling. */
export function unreadActivitySummaries(
  facts: SquareRead,
  name: string,
  now: number,
  options: { readonly directOnly?: boolean } = {},
): UnreadActivitySummary[] {
  const directOnly = options.directOnly ?? false;
  let afterIndex = readCursor(facts, name);
  const summaries = new Map<string, { count: number; latestAt: number; lastIndex: number }>();
  while (true) {
    const page = facts.directed(
      name,
      { afterIndex, kinds: ['say'], unseenOnly: true, ...(directOnly ? { attentionOnly: true as const } : {}) },
      { edge: 'oldest', limit: PAGE_CAP },
    );
    for (const item of page.items) {
      if (directOnly && item.route !== 'mention' && item.route !== 'reply') continue;
      const summary = summaries.get(item.actor) ?? { count: 0, latestAt: -Infinity, lastIndex: item.index };
      summary.count++;
      summary.latestAt = Math.max(summary.latestAt, item.at);
      summary.lastIndex = item.index;
      summaries.set(item.actor, summary);
    }
    if (!page.hasMore) break;
    afterIndex = page.items.at(-1)!.index;
  }
  const selected = facts.activities([...summaries.values()].map((item) => item.lastIndex));
  const byIndex = new Map(selected.map((item) => [item.index, item]));
  return [...summaries].map(([name, summary]) => {
    const latest = byIndex.get(summary.lastIndex) as Extract<StoredAct, { kind: 'say' }>;
    return { name, count: summary.count, latestActivityId: formatActivityId(summary.lastIndex),
      latestActivityAgeMs: Math.max(0, now - summary.latestAt),
      preview: { ...(latest.body === undefined ? {} : { body: latest.body }), structured: latest.metadata !== undefined } };
  }).sort((a, b) => a.latestActivityAgeMs - b.latestActivityAgeMs || a.name.localeCompare(b.name));
}

export function decideAct(facts: SquareRead, input: { name: string; body?: string; force: boolean; now: number; metadata?: ActivityMetadata; mentions?: readonly string[]; reply?: number }): ActDecision {
  const { now, force, reply } = input;
  let metadata: ActivityMetadata | undefined;
  try { metadata = validateActivityMetadata(input.metadata); }
  catch (error) {
    if (isSquareError(error)) error.facts = { ...error.facts, activityUnsent: true };
    throw error;
  }
  if (input.body !== undefined && typeof input.body !== 'string') throw activityRefusal('invalid_args', 'express body must be a string');
  const body = input.body?.trim() === '' ? undefined : input.body;
  if (body === undefined && !activityMetadataHasContent(metadata)) throw activityRefusal('invalid_args', 'express requires a non-empty body or metadata');
  const current = resolveStanding(facts, input.name, true);
  const name = current.name;
  const roster = facts.roster();
  const joinedNames = roster.filter((participant) => participant.joined).map((participant) => participant.name);
  const mentionNames: string[] = [];
  const unmatchedMentions: string[] = [];
  const addMention = (requested: string, resolved: string | undefined) => {
    const names = resolved === undefined ? unmatchedMentions : mentionNames;
    const name = resolved ?? requested;
    if (names.some((existing) => sameName(existing, name))) return;
    if (resolved !== undefined && names.length >= MAX_IDENTITY_SET_SIZE) throw activityRefusal('invalid_args', `An activity can mention at most ${MAX_IDENTITY_SET_SIZE} participants`);
    names.push(name);
  };
  if (input.mentions === undefined) {
    for (const token of scanMentionCandidates(body ?? '')) addMention(token, resolveMention(token, joinedNames));
  } else for (const requested of input.mentions) {
    validateActivityName(requested);
    addMention(requested, joinedNames.find((candidate) => sameName(candidate, requested)));
  }
  const header = facts.header();
  if (reply !== undefined && (!Number.isSafeInteger(reply) || reply < 0 || reply >= header.nextActIndex)) {
    const label = Number.isSafeInteger(reply) && reply >= 0 ? formatActivityId(reply) : String(reply);
    throw activityRefusal('invalid_args', `Unknown reply activity: ${label}`, { reason: 'invalid_reply', activityId: label, activityExists: false });
  }
  const replyAuthor = reply === undefined ? undefined : facts.activity(reply)?.actor;
  // Preserve admission priority after metadata validation.
  if (current.done) throw activityRefusal('already_done', `${name} is already done`);
  if (!current.joined) throw activityRefusal('not_joined', `${name} has not joined this square`);
  if (current.sayCount > 0) {
    const latestHead = facts.activityHeads(
      { afterIndex: current.lastJoinIndex ?? -1, actors: [name], kinds: ['say'] },
      { edge: 'newest', limit: 1 },
    ).items[0];
    if (latestHead !== undefined && now - latestHead.at >= 0 && now - latestHead.at < DUPLICATE_EXPRESS_WINDOW_MS) {
      const existing = facts.activity(latestHead.index);
      if (existing?.kind === 'say' && sameExpressPayload(existing, { body, mentions: mentionNames, reply, metadata })) {
        return { type: 'duplicate', existing };
      }
    }
  }
  if (header.throttlePerMinute !== undefined) {
    const recent = facts.recentSayTimes(now - THROTTLE_WINDOW_MS, header.throttlePerMinute);
    if (recent.length >= header.throttlePerMinute) return { type: 'throttled', delayMs: Math.max(1, recent[0] + THROTTLE_WINDOW_MS - now) };
  }
  if (!force) {
    const activitySummaries = unreadActivitySummaries(facts, name, now, { directOnly: true });
    if (activitySummaries.length > 0 && activitySummaries[0].latestActivityAgeMs > UNREAD_BLOCK_GRACE_MS) return { type: 'blocked', activitySummaries };
  }
  return { type: 'sent', act: { kind: 'say', actor: name, at: now, ...(body === undefined ? {} : { body }), ...(metadata === undefined ? {} : { metadata }), mentions: mentionNames,
    ...(reply === undefined ? {} : { reply }) },
    ...(unmatchedMentions.length === 0 ? {} : { unmatchedMentions }),
    ...(replyAuthor === undefined || sameName(replyAuthor, name) ? {}
      : facts.participant(replyAuthor)?.joined ? { replyTo: replyAuthor } : { replyAuthorNotHere: replyAuthor }) };
}

export function coreDone(facts: SquareRead, name: string, now: number): TimedAct<'done'> {
  const current = resolveStanding(facts, name);
  requireStanding(current);
  return { kind: 'done', actor: current.name, at: now };
}
export function attentionChange(facts: SquareRead, kind: 'listen' | 'ignore' | 'unlisten', actor: string, target: string, now: number): TimedAct<'listen' | 'ignore' | 'unlisten'> | undefined {
  const current = resolveStanding(facts, actor);
  validateName(target);
  requireStanding(current);
  if (sameName(current.name, target)) throw new SquareError('invalid_args', 'You cannot listen to, ignore, or unlisten yourself.');
  const outgoing = facts.attention(current.name);
  const existing = outgoing.find((item) => sameName(item.target, target));
  if (kind === 'unlisten') return existing === undefined ? undefined : { kind, actor: current.name, target, at: now };
  if (kind === 'listen' && existing?.kind !== 'listen' && outgoing.filter((item) => item.kind === 'listen').length >= MAX_IDENTITY_SET_SIZE) {
    throw new SquareError('invalid_args', `A participant can listen to at most ${MAX_IDENTITY_SET_SIZE} others`);
  }
  return existing?.kind === kind ? undefined : { kind, actor: current.name, target, at: now };
}
export function coreListening(facts: SquareRead, actor: string): readonly string[] {
  const current = resolveStanding(facts, actor);
  return facts.attention(current.name).filter((item) => item.kind === 'listen').map((item) => item.target);
}

export function compareParticipantActivity(a: Pick<ParticipantSummary, 'name' | 'lastActiveAt'>, b: Pick<ParticipantSummary, 'name' | 'lastActiveAt'>): number {
  return (b.lastActiveAt ?? -Infinity) - (a.lastActiveAt ?? -Infinity) || a.name.localeCompare(b.name);
}
export function coreParticipants(facts: SquareRead, now: number): ParticipantSummary[] {
  return facts.roster().map((current): ParticipantSummary => {
    let lastActiveAt = current.lastActiveAt;
    if (current.joined) {
      const seenAt = facts.receiptFacts(current.name, current.lastJoinIndex ?? -1).latestAt;
      if (seenAt !== undefined) lastActiveAt = Math.max(lastActiveAt ?? -Infinity, seenAt);
    }
    const attention = facts.attention(current.name);
    return {
      name: current.name, deliveryAvailable: facts.seat(current.name)?.wakeAddress !== undefined,
      listening: attention.filter((item) => item.kind === 'listen').map((item) => item.target),
      ignoring: attention.filter((item) => item.kind === 'ignore').map((item) => item.target),
      activityCount: current.sayCount, lastActiveAt,
      presence: current.done ? 'done' : !current.joined ? 'never-joined' : facts.seat(current.name)?.attachment === 'detached' ? 'away'
        : freshWatchLease(facts, current.name, now) !== undefined ? 'watching' : 'active',
      unreadActivityCount: current.joined ? facts.directedCount(current.name, { kinds: ['say'], afterIndex: readCursor(facts, current.name), unseenOnly: true }) : 0,
      pendingMentionCount: current.joined ? facts.directedCount(current.name, { kinds: ['say'], afterIndex: current.lastJoinIndex ?? -1, unseenOnly: true }) : 0,
    };
  }).sort(compareParticipantActivity);
}
