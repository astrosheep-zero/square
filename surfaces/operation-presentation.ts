// Shared scenes and next steps for settled operations.
import path from 'node:path';
import { sameName } from '../core/model.js';
import { EMPTY_LIST_HINT, EXPRESS_NO_AUDIENCE_HINT } from '../core/hints.js';
import { truncateChars } from '../core/neutral.js';
import { HISTORY_DEFAULT_MAX_CHARS } from '../core/observations.js';
import { participantIdentity } from '../core/square-values.js';
import type {
  ExpressResult,
  JoinResult, LifecycleResult, ListenerChangeResult, OperationFailureDetail, SquareErrorFacts,
  StatusResult, DiscoveryResult, MuteResult,
} from '../api/types.js';
import { displayPath, renderAmbientEventFacts, renderUnreadSummary, withPathOutput } from './presentation.js';
import { formatDuration, formatRelativeTime, formatTimestamp } from '../core/time.js';
import { style } from './tty-style.js';
import type { AttentionInput } from '../core/operation-inputs.js';
import type { OperationBinding } from './operations.js';
import { renderHistoryResult } from './history-presentation.js';
import { renderPerceiveOutcome, renderWatchForceTakeover, renderWatchReplaceMissing } from './perceive-presentation.js';

function listDisplay(value: string): string {
  const truncated = truncateChars(value, 159);
  return truncated.remaining === 0 ? truncated.text : `${truncated.text}…`;
}

export function renderSquareList(data: DiscoveryResult, { now, cwd, joined, unread, after }: {
  now: number; cwd?: string; joined?: boolean; unread?: boolean; after?: string;
}): string {
  const { items, stopped, remaining, next, unreadableCount = 0 } = data;
  const filter = joined || unread ? ' matching' : '';
  const lines = items.length > 0 ? ['squares'] : [`(no${filter} squares ${after === undefined ? 'found' : `after ${after}`})`];
  if (items.length === 0 && after === undefined && filter === '') lines.push(style('dim', `· ${EMPTY_LIST_HINT}`));
  if (data.ledgerMutedUntil !== undefined)
    lines.push(style('dim', `  · notifications paused until ${formatTimestamp(data.ledgerMutedUntil)}`));
  for (const item of items) {
    const glyph = item.activities > 0 ? '●' : style('dim', '○');
    const address = path.isAbsolute(item.path) ? item.path : listDisplay(item.path);
    lines.push(`${glyph} ${address}${style('dim', ` · ${formatRelativeTime(item.lastActiveAt, now)} · ${item.participants.length} in the square · ${item.activities} ${item.activities === 1 ? 'activity' : 'activities'}`)}`);
    const context = item.context.slice(0, 2);
    if (context.length === 0) lines.push(`  ${style('dim', 'context')} · (none)`);
    else {
      context.forEach((line, index) => lines.push(`  ${index === 0 ? style('dim', 'context') : '       '} · ${listDisplay(line)}`));
      const hidden = item.context.length - context.length;
      if (hidden > 0) lines.push(style('dim', `          · … ${hidden} more ${hidden === 1 ? 'line' : 'lines'}`));
    }
    const participants = item.participants.slice(0, 3);
    const hidden = item.participants.length - participants.length;
    const names = participants.length === 0 ? 'nobody' : participants.map((name) => participantIdentity(listDisplay(name))).join(' · ');
    lines.push(`  ${style('dim', 'participants')} · ${names}${hidden > 0 ? style('dim', ` · … ${hidden} more`) : ''}`);
    if (item.joined?.length) lines.push(`  ${style('dim', 'joined')} · ${item.joined.map(seat => {
      const state = [seat.pending > 0 ? `${seat.pending} waiting` : undefined,
        seat.mutedUntil === undefined ? undefined : `muted until ${formatTimestamp(seat.mutedUntil)}`].filter(Boolean).join(' · ');
      return `${participantIdentity(listDisplay(seat.name))}${state === '' ? '' : style('dim', ` (${state})`)}`;
    }).join(' · ')}`);
  }
  if (remaining > 0) {
    const more = stopped ? 'more squares' : `${remaining} more ${remaining === 1 ? 'square' : 'squares'}`;
    const continuation = next === undefined ? '' : ' — use list with ' + [
      cwd === undefined ? undefined : `cwd ${cwd}`, joined ? 'joined' : undefined, unread ? 'unread' : undefined, `after ${next}`,
    ].filter(Boolean).join(' and ');
    lines.push(`· ${more}${continuation}`);
  }
  if (stopped) lines.push(style('dim', '○ the walk stopped early — deeper squares may still be hiding'));
  if (unreadableCount > 0) lines.push(style('dim', `· ${unreadableCount} unreadable or legacy .square ${unreadableCount === 1 ? 'file' : 'files'} skipped`));
  return lines.join('\n') + '\n';
}

const STATUS_PARTICIPANT_PREVIEW_LIMIT = 10;

/** A join receipt, rendered from the observer's own participant name. */
export function renderJoinResult(data: JoinResult): string {
  const { entry } = data;
  const name = data.participant.name;
  const activities = entry.recentActivities.map((event) => renderAmbientEventFacts(event, {
    now: data.now, preview: 200, perception: event.perception,
  }).text).filter(Boolean).join('\n\n');
  const notificationGuidance = data.notificationMode === 'directed-wake'
    ? '· mentions and replies can request a Keiyaku wake. Use perceive for activity you listen for or when no notification arrives.'
    : data.notificationMode === 'configured'
      ? '· automatic notifications may arrive. Use perceive for anything you haven’t taken in.'
      : '· perceive with wait to take in new activity.';
  const entryLine = data.kind === 'joined' ? '● you stepped into the square'
    : data.kind === 'reconnected' ? '● you are already in the square'
      : `✓ you banished the original ${participantIdentity(name)} — the name is yours`;
  const isRejoin = data.kind !== 'joined';
  const entryScene = isRejoin ? '' : entry.joinedBefore
    ? '*the flagstones are where you left them. so is your shadow.*' : entry.scene;
  return withPathOutput(data.location, [
    entryLine,
    ...(entryScene === '' ? [] : ['', entryScene]),
    ...(isRejoin || !entry.joinContext ? [] : ['', style('dim', 'context'), entry.joinContext]),
    ...(isRejoin || activities === '' ? [] : ['', style('dim', 'recent activity'), activities]),
    '', notificationGuidance,
    ...(data.hint === undefined ? [] : ['', style('dim', `· ${data.hint}`)]),
  ].join('\n'), { participantCount: data.standingCount });
}

function isGestureOnly(body: string): boolean {
  return /\*[^*]*\*/.test(body) && body.replace(/\*[^*]*\*/g, '').trim() === '';
}

export function renderExpression(data: ExpressResult): string {
  const { activity, context, replyTo } = data;
  const pending = context.activities.length === 0 ? '' : '\n\n' + [
    'Unread context · preview only, not consumed',
    ...context.activities.map(item => `· ${participantIdentity(item.actor)} · ${item.id}\n  ${item.preview}${item.truncated ? '… (truncated)' : ''}`),
    ...(context.remaining === 0 ? [] : [`· ${context.remaining} more unread activities`]),
    '· perceive to take in unread activity',
  ].join('\n');
  const baseAction = activity.metadata !== undefined && (activity.body ?? '').trim() === ''
    ? 'structured activity lands' : isGestureOnly(activity.body ?? '') ? 'your gesture lands' : 'your words land';
  const others = activity.mentions.filter(name => replyTo === undefined || !sameName(name, replyTo));
  const walk = others.length === 0 ? '' : `walk over to ${others.map(participantIdentity).join(', ')}`;
  const action = replyTo === undefined
    ? (walk === '' ? baseAction : `you ${walk}`) + (activity.reply === undefined ? '' : ` (in reply to ${activity.reply})`)
    : `you answer ${participantIdentity(replyTo)} (${activity.reply})${walk === '' ? '' : ` and ${walk}`}`;
  const confirmation = data.deduplicated
    ? `○ already landed — ${activity.id}${style('dim', ' · not sent again')}`
    : `● ${action} — ${activity.id}`;
  const notReached = [...(data.unmatchedMentions ?? []), ...(data.replyAuthorNotHere === undefined ? [] : [data.replyAuthorNotHere])]
    .filter((name, index, names) => names.findIndex((other) => sameName(name, other)) === index);
  const reachNotice = notReached.map(name => `\n⚠ ${participantIdentity(name)} is not in this square.`).join('');
  const awayNotice = (data.awayRecipients ?? []).map(name => `\n⚠ ${participantIdentity(name)} is away.`).join('');
  const notificationNotice = (data.notificationFailures ?? []).map(name => `\n⚠ Automatic notification attempt failed for ${participantIdentity(name)}.`).join('');
  const noAudienceNotice = data.noAudience ? `\n${style('dim', `· ${EXPRESS_NO_AUDIENCE_HINT}`)}` : '';
  return withPathOutput(data.location,
    confirmation + noAudienceNotice + (data.hint ? `\n${style('dim', `· ${data.hint}`)}` : '') + reachNotice + awayNotice + notificationNotice + pending,
    { participantCount: data.standingCount });
}

export function renderStatusResult(squarePath: string, data: StatusResult): string {
  const participantsByName = new Map(data.participants.map((participant) => [participant.name, participant]));
  const orderedHere = data.orderedHereNames.map((name) => participantsByName.get(name)!);
  const lingering = data.participants.filter(participant => data.classificationByName[participant.name] === 'lingering');
  const away = data.participants.filter(participant => participant.presence === 'away');
  const viewer = data.viewer === '' ? undefined : data.participants.find(participant => sameName(participant.name, data.viewer));
  const viewerNote = data.viewer === '' ? undefined : viewer === undefined
    ? `· ${participantIdentity(data.viewer)} has not joined this square`
    : viewer.presence === 'done' ? `· ${participantIdentity(viewer.name)} has left this square` : undefined;
  const people: string[] = [];
  if (data.standingCount === 0) {
    people.push('  ○ nobody in the square');
  } else {
    if (orderedHere.length === 0) people.push('  ○ nobody here right now');
    people.push(...orderedHere.slice(0, STATUS_PARTICIPANT_PREVIEW_LIMIT).map((participant) => {
      const glyph = participant.presence === 'watching'
        ? '◎'
        : participant.activityCount > 0 ? '●' : '○';
      const summary = participant.presence === 'watching'
        ? 'is nearby · perceiving'
        : participant.activityCount > 0
          ? `is nearby · ${formatRelativeTime(participant.lastActiveAt ?? data.now, data.now)}`
          : `is nearby · quiet · ${participant.lastActiveAt === undefined ? 'just now' : formatRelativeTime(participant.lastActiveAt, data.now)}`;
      const showAttention = data.attentionNames.includes(participant.name);
      const attention = !showAttention
        ? ''
        : participant.pendingMentionCount > 0
          ? `${participant.pendingMentionCount} ${participant.pendingMentionCount === 1 ? 'mention' : 'mentions'} waiting`
          : participant.unreadActivityCount > 0
            ? `${participant.unreadActivityCount} change${participant.unreadActivityCount === 1 ? '' : 's'} waiting`
            : 'up to date';
      const muted = participant.mutedUntil === undefined ? '' : ` · muted until ${formatTimestamp(participant.mutedUntil)}`;
      return `  ${glyph} ${participantIdentity(participant.name)}${style('dim', ` ${summary}${muted}${attention === '' ? '' : ` · ${attention}`}`)}`;
    }));
    if (orderedHere.length > STATUS_PARTICIPANT_PREVIEW_LIMIT)
      people.push(`  ○ … ${orderedHere.length - STATUS_PARTICIPANT_PREVIEW_LIMIT} more here`);
    people.push(...lingering.slice(0, STATUS_PARTICIPANT_PREVIEW_LIMIT).map(participant => {
      const time = participant.lastActiveAt === undefined ? '' : ` · ${formatRelativeTime(participant.lastActiveAt, data.now)}`;
      return `  ○ ${participantIdentity(participant.name)}${style('dim', ` · lingering${time}`)}`;
    }));
    if (lingering.length > STATUS_PARTICIPANT_PREVIEW_LIMIT) people.push(`  ○ … ${lingering.length - STATUS_PARTICIPANT_PREVIEW_LIMIT} more lingering`);
    people.push(...away.slice(0, STATUS_PARTICIPANT_PREVIEW_LIMIT).map(participant => `  ○ ${participantIdentity(participant.name)}${style('dim', ' · away')}`));
    if (away.length > STATUS_PARTICIPANT_PREVIEW_LIMIT) people.push(`  ○ … ${away.length - STATUS_PARTICIPANT_PREVIEW_LIMIT} more away`);
  }
  const visible = data.latestActivity === undefined
    ? undefined
    : renderAmbientEventFacts(data.latestActivity, {
        now: data.now,
        preview: 200,
        perception: data.latestPerception,
        replyTo: data.latestReplyTo,
      });
  const latest = visible === undefined
    ? ['  ○ no public activity yet']
    : [`  ${visible.text.replace(/\n/g, '\n  ')}`];
  // Presence events after the latest public act: otherwise the roster can say someone is
  // here while the latest line shows them leaving, with nothing to reconcile the two.
  for (const { activity, rejoined } of data.joins) {
    latest.push(style('dim', `  → ${participantIdentity(activity.actor)} ${rejoined ? 'stepped back in' : 'stepped in'} · ${formatRelativeTime(activity.at, data.now)}`));
  }
  if (data.joinCount > 3) latest.push(style('dim', `  → … ${data.joinCount - 3} more stepped in`));
  if (visible?.bodyClipped && data.latestActivity !== undefined) {
    const { id, body = '' } = data.latestActivity;
    const fullLen = [...body].length;
    const limit = fullLen > HISTORY_DEFAULT_MAX_CHARS ? ` with maxChars ${fullLen}` : '';
    latest.push(`  · use history for ${id}${limit} to read the full body`);
  }
  const counts = [
    `${orderedHere.length} here`,
    ...(away.length > 0 ? [`${away.length} away`] : []),
    ...(lingering.length > 0 ? [`${lingering.length} lingering`] : []),
    `${data.participants.filter((participant) => participant.presence === 'done').length} done`,
    `throttle ${data.throttlePerMinute === undefined ? 'none' : `${data.throttlePerMinute}/min`}`,
  ].join(' · ');
  const output = [
    style('dim', counts),
    ...(viewerNote === undefined ? [] : [style('dim', viewerNote)]),
    ...(data.ledgerMutedUntil === undefined ? [] : [style('dim', `  · notifications paused until ${formatTimestamp(data.ledgerMutedUntil)}`)]),
    '', style('dim', 'around the square'), ...people, '', style('dim', 'latest'), ...latest,
    ...(data.listening === undefined ? [] : [
      '', style('dim', 'you listen to'),
      ...(data.listening.length === 0 ? ['  ○ not turned toward anyone'] : data.listening.map((name) => `  · ${participantIdentity(name)}`)),
    ]),
    ...(data.ignoring?.length ? ['', style('dim', 'you ignore'), ...data.ignoring.map(name => `  · ${participantIdentity(name)}`)] : []),
  ].join('\n');
  return withPathOutput(squarePath, output, { participantCount: data.standingCount });
}

export function renderListenerChange(squarePath: string, state: AttentionInput['state'], data: ListenerChangeResult): string {
  const actor = participantIdentity(data.participant);
  const target = participantIdentity(data.target);
  const action = data.activity !== null
    ? state === 'listen' ? `${actor} turns an ear toward ${target}`
      : state === 'ignore' ? `${actor} turns away from ${target}`
        : `${actor} returns to direct mentions and replies from ${target}`
    : state === 'listen' ? `${actor} already turns an ear toward ${target}`
      : state === 'ignore' ? `${actor} already ignores ${target}`
        : `${actor} already hears only direct attention from ${target}`;
  const body = `${data.activity === null ? '○' : '·'} ${action}${data.hint === undefined ? '' : `\n${style('dim', `· ${data.hint}`)}`}`;
  return withPathOutput(squarePath, body, {
    participantCount: data.standingCount,
  });
}

export function renderMuteResult(squarePath: string | undefined, data: MuteResult | Pick<MuteResult, 'mutedUntil'>): string {
  const name = 'participant' in data ? data.participant : undefined;
  const until = data.mutedUntil === null ? '' : ` until ${formatTimestamp(data.mutedUntil)}`;
  const line = data.mutedUntil !== null
    ? name === undefined ? `○ notifications pause${until}` : `○ ${participantIdentity(name)} steps back from notifications${until}`
    : name === undefined ? '● the notification hold ends' : `● ${participantIdentity(name)} ends their notification hold`;
  return squarePath === undefined ? `${line}\n`
    : withPathOutput(squarePath, line, { participantCount: 'standingCount' in data ? data.standingCount : undefined });
}

export function renderLifecycleResult(data: LifecycleResult): string {
  return withPathOutput(data.location, `○ you stepped out — your footsteps fade · ${data.activity.id}`, {
    participantCount: data.standingCount,
  });
}

/** The refusal facts a transport has after normalizing a failure, without the live error. */
export interface FailureReport {
  readonly code: string;
  readonly message: string;
  readonly facts?: SquareErrorFacts;
  readonly operation?: OperationFailureDetail;
}

export function isExpressGate(code: string): boolean {
  return code === 'behind' || code === 'throttled';
}

export function markFailureLines(message: string): string[] {
  return message.split('\n').map(line => /^(?:✕|·|⚠) /u.test(line) ? line : `✕ ${line}`);
}

export function renderFailureLines(
  { code, message, facts, operation }: FailureReport,
  { name = operation?.participant, draftPath }: { name?: string; draftPath?: string } = {},
): string[] {
  const draft = draftPath === undefined ? [] : [`· draft kept: ${draftPath}`];
  if (code === 'behind') return [
    '✕ your words stay unsent — someone spoke while you were away',
    ...renderUnreadSummary(facts?.activitySummaries ?? []), ...draft,
    '· perceive to take it in, then express again (or express with force to send now)',
  ];
  if (code === 'throttled') return [
    '✕ the square is packed — shoulder to shoulder', `  · a lull opens in ${formatDuration(facts?.retryAfterMs ?? 1)}`, ...draft,
  ];
  if (code === 'conflict') return ['✕ this square already exists', ...draft];
  const reason = facts?.reason;
  if (reason === 'invalid_reply') {
    const detail = facts?.activityExists === false ? `${facts.activityId ?? 'that activity'} is not in this square's history` : message;
    return [`✕ Invalid reply: ${detail}`, ...draft, '· check history to find a valid activity ID, or resend without a reply'];
  }
  if (reason === 'needs_seat') return [`✕ ${message}`, ...draft, '· join this square first'];
  if (code === 'already_joined' && name !== undefined) return [
    `✕ ${participantIdentity(name)} shoos you out of the square`,
    `  · ${participantIdentity(name)} already stands here — another session holds the name`, ...draft,
    'If this is your name to reclaim, join with takeover to banish the one standing here.',
  ];
  const lines = [...markFailureLines(message), ...draft];
  if (reason === 'not_standing' || (reason === 'never_joined' && (operation?.subject === 'filter' || name === undefined)))
    lines.push('· check status to see who is in the square');
  else if (reason === 'never_joined' || code === 'unknown_participant' || code === 'not_joined')
    lines.push('· join this square first');
  else if (draftPath !== undefined) lines.push('· correct the problem above before retrying');
  return lines;
}

export const renderBuildResult: OperationBinding['text']['build'] = ({ location, throttlePerMinute, discoverable, hint }) => {
  const address = displayPath(location);
  return [
    style('dim', `· ${address} — 0 in the square`), '', '✓ square built',
    ...(throttlePerMinute === undefined ? [] : [`  · throttle ${throttlePerMinute}/min`]),
    ...(discoverable ? [] : ['', `⚠ built outside .square/ — list will not discover it; pass ${address} explicitly`]),
    ...(hint === undefined ? [] : ['', style('dim', `· ${hint}`)]),
    '',
  ].join('\n');
};

export const operationText: OperationBinding['text'] = {
  build: renderBuildResult,
  list: renderSquareList, join: renderJoinResult, express: renderExpression, perceive: renderPerceiveOutcome,
  history: renderHistoryResult, attention: renderListenerChange, done: renderLifecycleResult, status: renderStatusResult,
  mute: renderMuteResult,
  perceiveProgress: replaced => replaced ? renderWatchForceTakeover() : renderWatchReplaceMissing(),
  perceiveStopped: location => withPathOutput(location, '○ you step back — perceive stopped'),
};
