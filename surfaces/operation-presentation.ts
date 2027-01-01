// Shared scenes and next steps for settled operations.
import path from 'node:path';
import { sameName } from '../core/model.js';
import { EMPTY_LIST_HINT, EXPRESS_NO_AUDIENCE_HINT } from '../core/hints.js';
import { truncateChars } from '../core/neutral.js';
import { groupPresence, HISTORY_DEFAULT_MAX_CHARS, VISIBLE_PRESENCE } from '../core/observations.js';
import { participantIdentity } from '../core/square-values.js';
import type {
  ExpressResult,
  JoinResult, LifecycleResult, ListenerChangeResult, OperationFailureDetail, SquareErrorFacts,
  StatusResult, DiscoveryResult, MuteResult,
} from '../api/types.js';
import { displayPath, renderAmbientEventFacts, renderParticipantLine, renderPeoplePreview, renderSpeechHeader, renderUnreadSummary, withPathOutput } from './presentation.js';
import { formatDuration, formatRelativeTime, formatTimestamp } from '../core/time.js';
import { style } from './tty-style.js';
import type { AttentionVerb } from '../core/decisions.js';

function listDisplay(value: string): string {
  const truncated = truncateChars(value, 159);
  return truncated.remaining === 0 ? truncated.text : `${truncated.text}…`;
}

function contextSummary(context: readonly string[]): string[] {
  const nonEmpty = context.map(line => line.trim()).filter(Boolean);
  const hidden = nonEmpty.length - 2;
  const lines = nonEmpty.slice(0, 2).map((line, index) => `  ${index === 0 ? style('dim', 'context') : '       '} · ${listDisplay(line)}`);
  if (hidden > 0) lines.push(style('dim', `          · … ${hidden} more ${hidden === 1 ? 'line' : 'lines'}`));
  return lines;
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
    const context = contextSummary(item.context);
    lines.push(...(context.length === 0 ? [`  ${style('dim', 'context')} · (none)`] : context));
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
  const entryScene = data.kind !== 'joined' ? '' : entry.joinedBefore
    ? '*the flagstones are where you left them. so is your shadow.*' : entry.scene;
  const context = !entry.joinContext ? [] : data.kind === 'joined'
    ? [style('dim', 'context'), entry.joinContext] : contextSummary(entry.joinContext.split('\n'));
  return withPathOutput(data.location, [
    entryLine,
    ...(entryScene === '' ? [] : ['', entryScene]),
    ...(context.length === 0 ? [] : ['', ...context]),
    ...(entry.others.people.length === 0 ? [] : renderPeoplePreview(entry.others, data.now)),
    ...(activities === '' ? [] : ['', style('dim', 'recent activity'), activities]),
    '', notificationGuidance,
    ...(data.hint === undefined ? [] : ['', style('dim', `· ${data.hint}`)]),
  ].join('\n'), { participantCount: data.standingCount });
}

export function renderExpression(data: ExpressResult): string {
  return renderExpressTool(data).text;
}

export function renderExpressTool(data: ExpressResult) {
  const { activity, context } = data;
  const ref = activity.id;
  const header = renderSpeechHeader(activity, data.now);
  const pending = context.activities.length === 0 ? '' : '\n\n' + [
    'Unread context · preview only, not consumed',
    ...context.activities.map(item => `· ${participantIdentity(item.actor)} · ${item.id}\n  ${item.preview}${item.truncated ? '… (truncated)' : ''}`),
    ...(context.remaining === 0 ? [] : [`· ${context.remaining} more unread activities`]),
    '· perceive to take in unread activity',
  ].join('\n');
  const notReached = [...(data.unmatchedMentions ?? []), ...(data.replyAuthorNotHere === undefined ? [] : [data.replyAuthorNotHere])]
    .filter((name, index, names) => names.findIndex((other) => sameName(name, other)) === index);
  const dedup = data.deduplicated ? '○ already landed · not sent again' : undefined;
  const warnings = [
    ...notReached.map(name => `⚠ ${participantIdentity(name)} is not in this square.`),
    ...(data.awayRecipients ?? []).map(name => `⚠ ${participantIdentity(name)} is away.`),
    ...(data.notificationFailures ?? []).map(name => `⚠ Automatic notification attempt failed for ${participantIdentity(name)}.`),
  ];
  const notice = [dedup, ...warnings].filter(Boolean).join('\n');
  const lines = [
    header.text, ...(dedup ? [dedup] : []),
    ...(data.noAudience ? [style('dim', `· ${EXPRESS_NO_AUDIENCE_HINT}`)] : []),
    ...(data.hint ? [style('dim', `· ${data.hint}`)] : []), ...warnings,
  ];
  const text = withPathOutput(data.location, lines.join('\n') + pending, { participantCount: data.standingCount });
  return { text, card: {
    ref, author: header.row.author,
    ...(header.row.label === undefined ? {} : { label: header.row.label }),
    ...(notice === '' ? {} : { notice }),
  } };
}

export function renderStatusResult(squarePath: string, data: StatusResult): string {
  const groups = groupPresence(data);
  const { here, lingering, away } = groups;
  const viewer = data.viewer === '' ? undefined : data.participants.find(participant => sameName(participant.name, data.viewer));
  const viewerNote = data.viewer === '' ? undefined : viewer === undefined
    ? `· ${participantIdentity(data.viewer)} has not joined this square`
    : viewer.presence === 'done' ? `· ${participantIdentity(viewer.name)} has left this square` : undefined;
  const people = data.standingCount === 0 ? ['  ○ nobody in the square'] : here.length === 0 ? ['  ○ nobody here right now'] : [];
  for (const classification of VISIBLE_PRESENCE) {
    const group = groups[classification];
    for (const person of group.slice(0, STATUS_PARTICIPANT_PREVIEW_LIMIT)) {
      const { pendingMentionCount: mentions, unreadActivityCount: unread, mutedUntil } = person;
      const muted = mutedUntil === undefined ? '' : ` · muted until ${formatTimestamp(mutedUntil)}`;
      const attention = !data.attentionNames.includes(person.name) ? '' : mentions > 0
        ? ` · ${mentions} ${mentions === 1 ? 'mention' : 'mentions'} waiting` : unread > 0
          ? ` · ${unread} change${unread === 1 ? '' : 's'} waiting` : ' · up to date';
      people.push(renderParticipantLine(person, classification, data.now, muted + attention));
    }
    const remaining = group.length - STATUS_PARTICIPANT_PREVIEW_LIMIT;
    if (remaining > 0) people.push(`  ○ … ${remaining} more ${classification}`);
  }
  const visible = data.latestActivity === undefined
    ? undefined
    : renderAmbientEventFacts(data.latestActivity, {
        now: data.now,
        preview: 200,
        perception: data.latestPerception,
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
    `${here.length} here`,
    ...(away.length > 0 ? [`${away.length} away`] : []),
    ...(lingering.length > 0 ? [`${lingering.length} lingering`] : []),
    `${data.participants.filter((participant) => participant.presence === 'done').length} done`,
    `throttle ${data.throttlePerMinute === undefined ? 'none' : `${data.throttlePerMinute}/min`}`,
  ].join(' · ');
  const context = contextSummary(data.context);
  const output = [
    style('dim', counts),
    ...(viewerNote === undefined ? [] : [style('dim', viewerNote)]),
    ...(data.ledgerMutedUntil === undefined ? [] : [style('dim', `  · notifications paused until ${formatTimestamp(data.ledgerMutedUntil)}`)]),
    ...(context.length === 0 ? [] : ['', ...context]),
    '', style('dim', 'around the square'), ...people, '', style('dim', 'latest'), ...latest,
    ...(data.listening === undefined ? [] : [
      '', style('dim', 'you listen to'),
      ...(data.listening.length === 0 ? ['  ○ not turned toward anyone'] : data.listening.map((name) => `  · ${participantIdentity(name)}`)),
    ]),
    ...(data.ignoring?.length ? ['', style('dim', 'you ignore'), ...data.ignoring.map(name => `  · ${participantIdentity(name)}`)] : []),
  ].join('\n');
  return withPathOutput(squarePath, output, { participantCount: data.standingCount });
}

export function renderListenerChange(squarePath: string, verb: AttentionVerb, data: ListenerChangeResult): string {
  const actor = participantIdentity(data.participant);
  const target = participantIdentity(data.target);
  const action = data.activity !== null
    ? verb === 'listen' ? `${actor} turns an ear toward ${target}`
      : verb === 'ignore' ? `${actor} turns away from ${target}`
        : `${actor} returns to direct mentions and replies from ${target}`
    : verb === 'listen' ? `${actor} already turns an ear toward ${target}`
      : verb === 'ignore' ? `${actor} already ignores ${target}`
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

export function renderBuildResult({ location, throttlePerMinute, discoverable, hint }: {
  location: string; throttlePerMinute?: number; discoverable: boolean; hint?: string;
}): string {
  const address = displayPath(location);
  return [
    style('dim', `· ${address} — 0 in the square`), '', '✓ square built',
    ...(throttlePerMinute === undefined ? [] : [`  · throttle ${throttlePerMinute}/min`]),
    ...(discoverable ? [] : ['', `⚠ built outside .square/ — list will not discover it; pass ${address} explicitly`]),
    ...(hint === undefined ? [] : ['', style('dim', `· ${hint}`)]),
    '',
  ].join('\n');
}
