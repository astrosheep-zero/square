import { formatActivityId, PAGE_CAP, parseActivityId, PERCEIVE_DEFAULT_LIMIT, type ActivityId } from './square-core.js';
import { terminalStatusFor } from './runtime.js';
import { SquareError, type HydratedAct } from './model.js';
import { resolveKnownName } from './decisions.js';
import type { DirectedFilter, SquareRead, SquareWrite } from './ports.js';
import { toPerceivedActivity, type PerceivedActivity } from './observations.js';
import { CROWD_MENTION_MIN, HINT_COOLDOWN_COUNT, HINT_COOLDOWN_MS, perceiveHint } from './hints.js';
import type { PerceiveOptions } from './operation-inputs.js';

export type PerceiveReason = 'drained' | 'idle' | 'capped' | 'quorum' | 'replaced' | 'already-active';

export interface PerceiveSelection {
  readonly participant: string;
  readonly activities: readonly PerceivedActivity[];
  readonly alreadyPerceivedIds?: readonly ActivityId[];
  readonly remaining: number;
  readonly standingCount: number;
  readonly now: number;
  readonly ownActivityCount: number;
  readonly hardCap: number | null;
  readonly terminalStatus: Extract<PerceiveReason, 'capped' | 'quorum'> | undefined;
  readonly hint?: string;
}

export function perceiveFilter(options: PerceiveOptions): DirectedFilter {
  return { kinds: ['say'], unseenOnly: true, indexes: options.ids?.map(id => parseActivityId(id)!),
    senders: options.from, attentionOnly: options.mention || undefined };
}

export function observePerceiveSelection(facts: SquareRead, participant: string, activities: readonly HydratedAct[], filter: DirectedFilter, at: number): PerceiveSelection {
  if (!Number.isFinite(at)) throw new SquareError('invalid_args', 'Perceive time must be a finite number.');
  const counts = facts.participantCounts(), header = facts.header(), current = facts.participant(participant)!;
  let alreadyPerceivedIds: ActivityId[] | undefined;
  if (filter.indexes?.length) {
    const returned = new Set(activities.map(activity => activity.index));
    alreadyPerceivedIds = [...new Set(filter.indexes)].filter(index =>
      !returned.has(index) && facts.receipt(participant, index) !== undefined).map(formatActivityId);
  }
  return {
    participant, activities: activities.map(activity => toPerceivedActivity(facts, activity, participant)),
    ...(alreadyPerceivedIds?.length ? { alreadyPerceivedIds } : {}),
    remaining: facts.directedCount(participant, filter), standingCount: counts.joined, now: at,
    ownActivityCount: current.sayCount, hardCap: header.hardCap,
    terminalStatus: terminalStatusFor(current, header.hardCap, counts),
  };
}

/** Select unread coordinates without hydrating bodies or recording receipts. */
export function selectPerceivePage(facts: SquareRead, requestedName: string, options: PerceiveOptions) {
  const participant = resolveKnownName(facts, requestedName);
  const filter = perceiveFilter(options);
  const { items } = facts.directed(participant, filter, { edge: 'oldest', limit: options.limit ?? PERCEIVE_DEFAULT_LIMIT });
  return { participant, indexes: items.map(item => item.index), filter };
}

/** Check whether any of the participant's last 5 already-seen directed says was a crowd mention within the cooldown window. */
function hasRecentSeenCrowdMention(facts: SquareRead, participant: string, at: number): boolean {
  let seenCount = 0;
  let beforeIndex: number | undefined;
  while (seenCount < HINT_COOLDOWN_COUNT) {
    const page = facts.directed(
      participant,
      { kinds: ['say'], ...(beforeIndex === undefined ? {} : { beforeIndex }) },
      { edge: 'newest', limit: PAGE_CAP },
    );
    for (let index = page.items.length - 1; index >= 0 && seenCount < HINT_COOLDOWN_COUNT; index--) {
      const head = page.items[index];
      const receipt = facts.receipt(participant, head.index);
      if (receipt === undefined) continue;
      seenCount++;
      if (at - receipt.at < 0 || at - receipt.at >= HINT_COOLDOWN_MS) continue;
      const prior = facts.activity(head.index);
      if (prior?.kind === 'say' && (prior.mentions?.length ?? 0) >= CROWD_MENTION_MIN) return true;
    }
    if (!page.hasMore) break;
    beforeIndex = page.items[0].index;
  }
  return false;
}

/** Selection, receipts and remaining count share the write transaction. */
export function decidePerceive(facts: SquareWrite, requestedName: string, options: PerceiveOptions, at: number): PerceiveSelection {
  const { participant, indexes, filter } = selectPerceivePage(facts, requestedName, options);
  const delivered = facts.activities(indexes);
  if (delivered.length !== indexes.length) throw new SquareError('invalid_args', 'Invalid square artifact: addressed activity is missing.');
  const previousPerceiveAt = facts.receiptFacts(participant, -1).latestAt;
  const hasCrowdMention = delivered.some(act => act.kind === 'say' && (act.mentions?.length ?? 0) >= CROWD_MENTION_MIN);
  const recentCrowdMention = hasCrowdMention && previousPerceiveAt !== undefined
    && at - previousPerceiveAt >= 0 && at - previousPerceiveAt < HINT_COOLDOWN_MS
    && hasRecentSeenCrowdMention(facts, participant, at);
  const newlyConsumed = facts.markSeen(participant, indexes, at);
  const observed = observePerceiveSelection(facts, participant, delivered, filter, at);
  if (newlyConsumed === 0 || observed.terminalStatus === 'capped') return observed;
  const perceivedAfter = facts.directedCount(participant, { kinds: ['say'] }) - facts.directedCount(participant, { kinds: ['say'], unseenOnly: true });
  const hint = perceiveHint({
    perceivedBefore: perceivedAfter - newlyConsumed,
    perceivedAfter,
    standingCount: observed.standingCount,
    now: at,
    previousPerceiveAt,
    hasCrowdMention,
    recentCrowdMention,
  });
  return hint === undefined ? observed : { ...observed, hint };
}
