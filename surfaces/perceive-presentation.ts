import { sameName } from '../core/model.js';
import { participantIdentity } from '../core/square-values.js';
import { formatDuration, parseDurationMs } from '../core/time.js';
import type { ParticipantSummary, PerceiveOptions, PerceiveResult, StatusResult } from '../api/types.js';
import { style } from './tty-style.js';
import { renderPresenceLines, renderAmbientEventFacts, renderEventCli, withPathOutput } from './presentation.js';

type WatchStatus = 'idle' | 'drained' | 'quorum';

interface WatchStatusOptions {
  name: string;
  status: WatchStatus;
  idleMs?: number;
  presence?: { participants: readonly ParticipantSummary[]; now: number };
  showPerceiveHint?: boolean;
  drainedNote?: string;
}

export function renderWatchAlreadyActive({ name }: { name: string }): string {
  return [
    `${style('blocked', '✕')} you are already perceiving`,
    `  · an active perceive is already running for ${participantIdentity(name)}`,
    '  · use perceive with wait and replace to take over',
  ].join('\n');
}

export function renderWatchForceTakeover(): string {
  return '✓ your new perceive takes over';
}

export function renderWatchReplaceMissing(): string {
  return '· no perceive stood here — yours takes the spot';
}

export function renderWatchStatus(opts: WatchStatusOptions): string {
  const presence = opts.presence;
  const presenceLines = presence === undefined ? [] : ['', 'around the square', ...renderPresenceLines(
    presence.participants.filter(person => !sameName(person.name, opts.name) && (person.presence !== 'active'
      || (person.lastActiveAt !== undefined && presence.now - person.lastActiveAt <= 8 * 60 * 60_000))), presence.now,
  )];
  switch (opts.status) {
    case 'idle':
    case 'drained': {
      // Quiet graduates with the idle length; an empty perceive has no idle budget to report.
      const idleMs = opts.idleMs;
      const quiet = idleMs !== undefined && idleMs >= 60 * 60 * 1000
        ? style('dim', `○ dust lies thick — ${formatDuration(idleMs)} of quiet`)
        : idleMs !== undefined && idleMs >= 60 * 1000
          ? style('dim', `○ dust settles on the flagstones — ${formatDuration(idleMs)} of quiet`)
          : style('dim', '○ only footsteps in the square — nothing new for you');
      return [
        opts.drainedNote ?? quiet,
        ...(opts.showPerceiveHint === false ? [] : [
          ...(opts.drainedNote === undefined ? [] : ['']), '· perceive with wait to keep listening',
        ]),
        ...presenceLines,
      ].join('\n');
    }
    case 'quorum':
      return [`${style('release', '✓')} everyone else has left — the square is yours alone`, '· use done to step out'].join('\n');
  }
}

/** Render settled perceive facts; no selection, terminal decisions, receipts or wait machinery. */
export function renderPerceiveOutcome(
  data: PerceiveResult,
  options: PerceiveOptions = {},
  host?: StatusResult,
): string {
  const { location, participant: name } = data;
  const needsPerceive = host?.participants.find(person => sameName(person.name, name))?.deliveryAvailable === false;
  const stop = data.reason === 'drained' && data.activities.length > 0 ? undefined : data.reason;
  const header = { participantCount: data.standingCount };
  if (stop === 'already-active' || stop === 'replaced') {
    return withPathOutput(location, stop === 'already-active'
      ? renderWatchAlreadyActive({ name }) : '✕ a newer perceive took over', header);
  }
  const rendered = data.activities.map((activity) => renderAmbientEventFacts(activity, {
    now: data.now, perception: activity.perception, mention: options.mention ? name : undefined,
  }).text).filter(Boolean).join('\n\n');
  const remaining = data.remaining === 0 ? ''
    : `· ${data.remaining} matching ${data.remaining === 1 ? 'activity remains' : 'activities remain'} — perceive again to take in more`;
  const ids = data.alreadyPerceivedIds?.join(', ');
  const alreadyPerceived = ids ? `· ${ids} already perceived — use history for ${ids} to reread` : undefined;
  const unaddressed = data.unaddressedActivities ?? [];
  const history = unaddressed.length === 0 ? '' : [
    `· ${unaddressed.map(activity => activity.id).join(', ')} ${unaddressed.length === 1 ? 'was' : 'were'} not addressed to you (shown from history; nothing consumed)`,
    ...unaddressed.map(activity => renderEventCli(activity, { now: data.now })),
  ].join('\n\n');
  const terminal = stop === undefined ? '' : renderWatchStatus({
    name, status: stop, presence: host, showPerceiveHint: needsPerceive,
    drainedNote: stop === 'drained' ? [alreadyPerceived, history].filter(Boolean).join('\n\n') || undefined : undefined,
    ...(stop === 'idle' && options.wait !== undefined ? { idleMs: parseDurationMs(options.wait) } : {}),
  });
  const fallback = stop === undefined && needsPerceive && data.remaining === 0
    ? '· perceive with wait to stay available for new activity' : '';
  const hint = data.hint === undefined ? '' : style('dim', `· ${data.hint}`);
  return withPathOutput(location, [terminal, rendered, ...(stop === 'drained' ? [] : [history, alreadyPerceived]), hint, remaining, fallback]
    .filter(Boolean).join('\n\n'), header);
}
