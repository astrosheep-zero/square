import { formatActivityId, PAGE_CAP, parseActivityId, type ActivityId, type Perception, type Reach } from './square-core.js';
import { compareParticipantActivity, coreParticipants, resolveKnownName, unreadActivitySummaries, type ParticipantSummary } from './decisions.js';
import { SquareError, nameKey, sameName, type ActivityMetadata, type DirectedNotificationRoute, type HydratedAct, type Owner, type StoredAct } from './model.js';
import { truncateChars } from './neutral.js';
import type { ActivityFilter, SquareRead } from './ports.js';
import { inSquareCount } from './runtime.js';
import { historySearch } from './search.js';
import { parseTimeOrRelative } from './time.js';
import type { HistoryQuery } from './operation-inputs.js';

export interface Activity {
  readonly id: ActivityId;
  readonly at: number;
  readonly kind: StoredAct['kind'];
  readonly actor: string;
  readonly body?: string;
  readonly metadata?: ActivityMetadata;
  readonly mentions: readonly string[];
  readonly reach?: Reach;
  readonly target?: string;
  readonly reply?: ActivityId;
  readonly replyTo?: string;
  readonly through?: ActivityId;
}
export interface PerceivedActivity extends Activity {
  readonly perception: Perception;
  readonly via?: DirectedNotificationRoute;
}
export interface EntryPresentation {
  readonly joinedBefore: boolean;
  readonly scene: string;
  readonly joinContext: string;
  readonly others: PeoplePreview;
  readonly recentActivities: readonly PerceivedActivity[];
}
export interface PresenceClassification {
  readonly orderedHereNames: readonly string[];
  readonly lingeringCount: number;
  readonly classificationByName: Readonly<Record<string, 'here' | 'lingering' | 'away' | 'done' | 'not-joined'>>;
}
export interface StatusResult extends ParticipantsResult {
  readonly context: readonly string[];
  /** Present when a viewer resolves; empty lists mean no such relations. */
  readonly listening?: readonly string[];
  readonly ignoring?: readonly string[];
  readonly now: number;
  readonly throttlePerMinute?: number;
  readonly latestActivity?: Activity;
  readonly latestPerception?: Perception;
  /** Active all-owner delivery hold; seats may still have independent holds. */
  readonly ledgerMutedUntil?: number;
  readonly knownParticipantCount: number;
  readonly joins: readonly { readonly activity: Activity; readonly rejoined: boolean }[];
  readonly joinCount: number;
  readonly attentionNames: readonly string[];
  readonly viewer: string;
}
export interface ParticipantsResult extends PresenceClassification {
  readonly participants: readonly ParticipantSummary[];
  readonly standingCount: number;
}
export interface HistoryContinuation {
  readonly direction: 'before' | 'after';
  readonly cursor: ActivityId;
  readonly limit: number;
}

export const HISTORY_DEFAULT_LIMIT = 10;
export const HISTORY_DEFAULT_MAX_CHARS = 1024 * 8;
const STATUS_HERE_WINDOW_MS = 30 * 60_000;
const NON_READ = ['join', 'done', 'say', 'listen', 'ignore', 'unlisten'] as const;

function perceptionOf(activity: StoredAct, viewer: string, via?: DirectedNotificationRoute): Perception {
  return via !== undefined || activity.kind !== 'say' || sameName(activity.actor, viewer) ? 'full' : 'presence';
}

export function resolveReplyAuthors(facts: SquareRead, batch: readonly StoredAct[]): ReadonlyMap<number, string> {
  const indexes = new Set<number>();
  for (const act of batch) if (act.kind === 'say' && act.reply !== undefined) indexes.add(act.reply);
  return new Map(indexes.size === 0 ? [] : facts.activities([...indexes]).map(act => [act.index, act.actor]));
}

export function toPublicActivity(stored: HydratedAct, authors?: ReadonlyMap<number, string>): Activity {
  const reply = stored.kind === 'say' ? stored.reply : undefined;
  const replyTo = reply === undefined ? undefined : authors?.get(reply);
  return { id: formatActivityId(stored.index), at: stored.at, kind: stored.kind, actor: stored.actor,
    ...(stored.kind === 'say' && stored.reach !== undefined ? { reach: stored.reach } : {}),
    ...('body' in stored && stored.body !== undefined ? { body: stored.body } : {}),
    ...('metadata' in stored && stored.metadata !== undefined ? { metadata: stored.metadata } : {}),
    mentions: stored.kind === 'say' ? stored.mentions ?? [] : [], ...('target' in stored ? { target: stored.target } : {}),
    ...(reply === undefined ? {} : { reply: formatActivityId(reply) }),
    ...(replyTo === undefined || sameName(replyTo, stored.actor) ? {} : { replyTo }),
    ...(stored.kind === 'read' ? { through: formatActivityId(stored.through) } : {}) };
}
export function toPerceivedActivity(facts: SquareRead, stored: HydratedAct, viewer: string, authors: ReadonlyMap<number, string>): PerceivedActivity {
  const via = stored.kind === 'say' ? facts.directedAt(viewer, stored.index)?.route : undefined;
  return { ...toPublicActivity(stored, authors), perception: perceptionOf(stored, viewer, via), ...(via === undefined ? {} : { via }) };
}
export function parseRequiredActivityId(id: ActivityId): number {
  const index = parseActivityId(id);
  if (index === undefined) throw new SquareError('invalid_args', `Invalid activity id: ${id}`);
  return index;
}

function archiveBound(bound: string | undefined, now: number): [index?: number, time?: number] {
  if (bound === undefined) return [];
  const index = parseActivityId(bound);
  return index === undefined ? [undefined, parseTimeOrRelative(bound, now)] : [index];
}

export function selectHistory(facts: SquareRead, query: HistoryQuery, now: number) {
  const [afterIndex, afterAt] = archiveBound(query.after, now);
  const [beforeIndex, beforeAt] = archiveBound(query.before, now);
  const range = { afterIndex, afterAt, beforeIndex, beforeAt };
  const indexes = query.ids?.map(id => parseActivityId(id)!);
  const filter: ActivityFilter = { ...range, indexes, actors: query.from,
    search: query.search === undefined ? undefined : historySearch(query.search),
    kinds: query.ids !== undefined ? undefined : query.search === undefined ? NON_READ : ['say', 'done'] };
  const recipient = query.to === undefined ? undefined : resolveKnownName(facts, query.to);
  const limit = query.limit ?? HISTORY_DEFAULT_LIMIT;
  const direction = query.after === undefined ? 'before' : 'after';
  const page = { edge: direction === 'before' ? 'newest' as const : 'oldest' as const, limit: Math.max(1, indexes?.length ?? limit) };
  const directedFilter = { ...filter, senders: filter.actors };
  const selected = recipient === undefined ? facts.activityHeads(filter, page) : facts.directed(recipient, directedFilter, page);
  const matches = selected.items.map(head => head.index);
  const context = query.context ?? 0;
  const expanded = context === 0 ? matches : facts.contextIndexes(matches, context, context);
  const maxChars = query.maxChars ?? HISTORY_DEFAULT_MAX_CHARS;
  const clipped: Record<ActivityId, number> = {};
  const activities = facts.activities(expanded).filter(activity => (query.ids !== undefined || activity.kind !== 'read')
    && (afterIndex === undefined || activity.index > afterIndex) && (beforeIndex === undefined || activity.index < beforeIndex)
    && (afterAt === undefined || activity.at > afterAt) && (beforeAt === undefined || activity.at < beforeAt))
    .map(activity => {
      if (!('body' in activity) || activity.body === undefined || activity.body.length <= maxChars) return activity;
      const { text, remaining } = truncateChars(activity.body, maxChars);
      if (remaining === 0) return activity;
      const total = maxChars + remaining;
      clipped[formatActivityId(activity.index)] = total;
      return { ...activity, body: `${text}\n… ${total} characters total` };
    });
  const anchor = direction === 'before' ? matches[0] : matches.at(-1);
  const continuation: HistoryContinuation | undefined = selected.hasMore && indexes === undefined && anchor !== undefined
    ? { direction, cursor: formatActivityId(anchor), limit } : undefined;
  const totalMatches = recipient === undefined ? facts.activityCount(filter) : facts.directedCount(recipient, directedFilter);
  const authors = resolveReplyAuthors(facts, activities);
  return { activities: activities.map(act => toPublicActivity(act, authors)), indexes: activities.map(act => act.index),
    totalMatches, maxChars, ...(Object.keys(clipped).length === 0 ? {} : { clipped }),
    ...(continuation === undefined ? {} : { continuation }) };
}
export function recoveryObservation(facts: SquareRead, name: string, now: number) {
  const known = resolveKnownName(facts, name);
  return { participant: known, activitySummaries: unreadActivitySummaries(facts, known, now), standingCount: inSquareCount(facts),
    ownActivityCount: facts.participant(known)!.sayCount };
}
export function entryPresentation(facts: SquareRead, name: string, now: number): EntryPresentation {
  const header = facts.header();
  const heads = facts.activityHeads({ kinds: ['say', 'done'] }, { edge: 'newest', limit: HISTORY_DEFAULT_LIMIT }).items;
  const recent = facts.activities(heads.map(head => head.index));
  const authors = resolveReplyAuthors(facts, recent);
  return { joinedBefore: facts.activityCount({ kinds: ['join'], actors: [name] }) > 1,
    scene: header.warmup.join('\n').trim(),
    joinContext: header.preamble.join('\n').trim(),
    others: previewOthers(queryParticipants(facts, now), name),
    recentActivities: recent.map(activity => toPerceivedActivity(facts, activity, name, authors)) };
}
function classifyPresence(participants: readonly ParticipantSummary[], now: number): PresenceClassification {
  const standing = (participant: ParticipantSummary) => participant.presence === 'active' || participant.presence === 'watching';
  const here = participants.filter((participant) => standing(participant) && (participant.presence === 'watching'
    || (participant.lastActiveAt !== undefined && now - participant.lastActiveAt <= STATUS_HERE_WINDOW_MS)));
  const hereNames = new Set(here.map((participant) => participant.name));
  return { orderedHereNames: [...here.filter((participant) => participant.presence === 'watching'), ...here.filter((participant) => participant.presence !== 'watching')].map((participant) => participant.name),
    lingeringCount: participants.filter((participant) => standing(participant) && !hereNames.has(participant.name)).length,
    classificationByName: Object.fromEntries(participants.map((participant) => [participant.name, participant.presence === 'done' ? 'done'
      : participant.presence === 'never-joined' ? 'not-joined' : participant.presence === 'away' ? 'away' : hereNames.has(participant.name) ? 'here' : 'lingering'])) };
}
export function queryParticipants(facts: SquareRead, now: number): ParticipantsResult {
  const participants = coreParticipants(facts, now);
  return { participants, ...classifyPresence(participants, now), standingCount: inSquareCount(facts) };
}
export const VISIBLE_PRESENCE = ['here', 'lingering', 'away'] as const;
export type VisiblePresence = typeof VISIBLE_PRESENCE[number];
export type PresencePerson = Pick<ParticipantSummary, 'name' | 'presence' | 'lastActiveAt' | 'activityCount'>;
export interface PeoplePreview {
  readonly people: readonly (PresencePerson & { readonly classification: VisiblePresence })[];
  readonly remaining: number;
}
export function groupPresence({ participants, orderedHereNames, classificationByName }: ParticipantsResult) {
  const byName = new Map(participants.map(person => [person.name, person]));
  return { here: orderedHereNames.map(name => byName.get(name)!),
    lingering: participants.filter(person => classificationByName[person.name] === 'lingering'),
    away: participants.filter(person => classificationByName[person.name] === 'away') };
}
export function previewOthers(result: ParticipantsResult, name: string): PeoplePreview {
  const groups = groupPresence(result);
  const people = VISIBLE_PRESENCE.flatMap(classification => groups[classification]
    .filter(person => !sameName(person.name, name))
    .map(({ name, presence, lastActiveAt, activityCount }) => ({ name, presence, lastActiveAt, activityCount, classification })));
  return { people: people.slice(0, 5), remaining: Math.max(0, people.length - 5) };
}
export function listPresentation(facts: SquareRead, owner?: Owner) {
  const participants = facts.roster().filter((p) => p.joined).map((p) => {
    const receiptAt = facts.receiptFacts(p.name, p.lastJoinIndex ?? -1).latestAt;
    return { name: p.name, lastActiveAt: receiptAt === undefined ? p.lastActiveAt : Math.max(p.lastActiveAt ?? -Infinity, receiptAt) };
  }).sort(compareParticipantActivity).map((p) => p.name);
  return { context: facts.header().preamble, participants, activities: facts.activityCount({ kinds: ['say'] }),
    ...(owner === undefined ? {} : { joined: facts.seatsForOwner(owner)
      .filter(seat => facts.participant(seat.participant)?.joined)
      .map(seat => ({ name: seat.participant, pending: facts.directedCount(seat.participant, { unseenOnly: true, currentGeneration: true }),
        seat: { owner: seat.owner, generation: seat.generation } })) }) };
}
export function queryStatus(facts: SquareRead, now: number, viewer = ''): StatusResult {
  const { participants, ...presence } = queryParticipants(facts, now);
  const header = facts.header();
  const listener = participants.find((p) => p.presence !== 'never-joined' && nameKey(p.name) === nameKey(viewer));
  const latest = facts.activityHeads({ kinds: ['say', 'done'] }, { edge: 'newest', limit: 1 }).items[0];
  const afterIndex = latest?.index ?? -1;
  const joinHeads = facts.activityHeads({ kinds: ['join'], afterIndex }, { edge: 'newest', limit: 3 }).items;
  const indexes = [...(latest === undefined ? [] : [latest.index]), ...joinHeads.map(head => head.index)];
  const hydrated = facts.activities(indexes);
  const authors = resolveReplyAuthors(facts, hydrated);
  const latestAct = hydrated.find(activity => activity.index === latest?.index);
  const joins = hydrated.filter(activity => activity.kind === 'join').map(activity => ({
    rejoined: facts.activityCount({ kinds: ['done'], actors: [activity.actor], actorMatch: 'exact', beforeIndex: activity.index }) > 0,
    activity: toPublicActivity(activity),
  }));
  const canonicalViewer = facts.participant(viewer)?.name ?? viewer;
  return {
    ...presence, now, context: header.preamble,
    ...(header.throttlePerMinute === undefined ? {} : { throttlePerMinute: header.throttlePerMinute }),
    ...(listener === undefined ? {} : { listening: listener.listening, ignoring: listener.ignoring }),
    participants: participants.filter((p) => p.presence !== 'never-joined'),
    knownParticipantCount: participants.length, viewer: canonicalViewer,
    joins, joinCount: facts.activityCount({ kinds: ['join'], afterIndex }),
    attentionNames: participants.filter((p) => canonicalViewer === '' || nameKey(p.name) === nameKey(canonicalViewer)).map((p) => p.name),
    ...(latestAct === undefined || latestAct.kind === 'read' ? {} : {
      latestActivity: toPublicActivity(latestAct, authors),
      latestPerception: perceptionOf(latestAct, canonicalViewer, latestAct.kind === 'say' ? facts.directedAt(canonicalViewer, latestAct.index)?.route : undefined),
    }),
  };
}
function streamActivities(facts: SquareRead, indexes: readonly number[], recipient?: string) {
  const batch = facts.activities(indexes);
  const authors = resolveReplyAuthors(facts, batch);
  return batch.map(activity => recipient === undefined ? toPublicActivity(activity, authors) : toPerceivedActivity(facts, activity, recipient, authors));
}
export function streamProjection(facts: SquareRead, cursor: number, recipient?: string) {
  const page = facts.activityHeads({ afterIndex: cursor, kinds: NON_READ }, { edge: 'oldest', limit: PAGE_CAP });
  const heads = recipient === undefined ? page.items : page.items.filter((head) => facts.directedAt(recipient, head.index) !== undefined);
  return { activities: streamActivities(facts, heads.map(head => head.index), recipient), cursor: page.items.at(-1)?.index ?? cursor, hasMore: page.hasMore };
}
export function streamTailProjection(facts: SquareRead, last = HISTORY_DEFAULT_LIMIT, recipient?: string) {
  if (!Number.isSafeInteger(last) || last < 0 || last > PAGE_CAP) throw new SquareError('invalid_args', `Invalid stream tail: expected a non-negative safe integer no greater than ${PAGE_CAP}.`);
  const heads = last === 0 ? [] : recipient === undefined
    ? facts.activityHeads({ kinds: NON_READ }, { edge: 'newest', limit: last }).items
    : facts.directed(recipient, { kinds: ['say'] }, { edge: 'newest', limit: last }).items;
  return { activities: streamActivities(facts, heads.map(head => head.index), recipient), cursor: facts.header().lastActIndex, hasMore: false };
}
