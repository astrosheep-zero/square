import { sameName } from '../core/model.js';
import { participantIdentity } from '../core/square-values.js';
import { formatDuration, parseDurationMs } from '../core/time.js';
import type { PerceiveOptions, PerceiveResult, StatusResult } from '../api/types.js';
import { previewOthers } from '../core/observations.js';
import { style } from './tty-style.js';
import { renderPeoplePreview, renderAmbientEventFacts, renderEventCliFacts, withPathOutput } from './presentation.js';

function alreadyActiveNotice(name: string): string {
  return [
    'you are already perceiving',
    `  · an active perceive is already running for ${participantIdentity(name)}`,
    '  · use perceive with wait and replace to take over',
  ].join('\n');
}

export function renderWatchReplacement(replaced: boolean): string {
  return replaced ? '✓ your new perceive takes over' : '· no perceive stood here — yours takes the spot';
}

function watchStatus(status: 'idle' | 'drained' | 'quorum', { name, host, showPerceiveHint, idleMs = 0, drainedNote }: {
  name: string; host?: StatusResult; showPerceiveHint: boolean; idleMs?: number; drainedNote?: string;
}) {
  if (status === 'quorum') {
    const summary = 'everyone else has left';
    return { summary, text: `${style('release', '✓')} ${summary} — the square is yours alone\n· use done to step out` };
  }
  const presenceLines = host === undefined ? [] : renderPeoplePreview(previewOthers(host, name), host.now);
  const duration = idleMs >= 60_000 ? formatDuration(idleMs) : undefined;
  const summary = 'nothing new';
  const quiet = duration === undefined ? `○ only footsteps in the square — ${summary} for you`
    : `○ dust ${idleMs >= 3_600_000 ? 'lies thick' : 'settles on the flagstones'} — ${duration} of quiet`;
  const text = [
    drainedNote ?? style('dim', quiet),
    ...(showPerceiveHint ? [...(drainedNote === undefined ? [] : ['']), '· perceive with wait to keep listening'] : []),
    ...presenceLines,
  ].join('\n');
  return drainedNote !== undefined ? { text } : { text, summary, ...(duration === undefined ? {} : { quietLabel: `quiet ${duration}` }) };
}

/** Render settled perceive facts; no selection, terminal decisions, receipts or wait machinery. */
export function renderPerceiveTool(data: PerceiveResult, options: PerceiveOptions = {}, host?: StatusResult) {
  const { location, participant: name } = data;
  const needsPerceive = host?.participants.find(person => sameName(person.name, name))?.deliveryAvailable === false;
  const stop = data.reason === 'drained' && data.activities.length > 0 ? undefined : data.reason;
  const header = { participantCount: data.standingCount };
  if (stop === 'already-active' || stop === 'replaced') {
    const stopNotice = stop === 'already-active' ? alreadyActiveNotice(name) : 'a newer perceive took over';
    const glyph = stop === 'already-active' ? style('blocked', '✕') : '✕';
    return { text: withPathOutput(location, `${glyph} ${stopNotice}`, header), card: { rows: [], stopNotice } };
  }
  const activities = data.activities.map(activity => renderAmbientEventFacts(activity, {
    now: data.now, perception: activity.perception,
  }));
  const remaining = data.remaining || undefined;
  const more = remaining === undefined ? ''
    : `· ${remaining} matching ${remaining === 1 ? 'activity remains' : 'activities remain'} — perceive again to take in more`;
  const ids = data.alreadyPerceivedIds?.join(', ');
  const alreadyPerceived = ids ? `${ids} already perceived — use history for ${ids} to reread` : undefined;
  const unaddressed = data.unaddressedActivities ?? [];
  const archive = unaddressed.map(activity => renderEventCliFacts(activity, { now: data.now }));
  const archiveNotice = archive.length === 0 ? undefined
    : `${unaddressed.map(activity => activity.id).join(', ')} ${archive.length === 1 ? 'was' : 'were'} not addressed to you (shown from history; nothing consumed)`;
  const history = archiveNotice === undefined ? '' : [`· ${archiveNotice}`, ...archive.map(event => event.text)].join('\n\n');
  const already = alreadyPerceived === undefined ? '' : `· ${alreadyPerceived}`;
  const { text: terminal, ...status } = stop === undefined ? { text: '' } : watchStatus(stop, {
    name, host, showPerceiveHint: needsPerceive,
    drainedNote: stop === 'drained' ? [already, history].filter(Boolean).join('\n\n') || undefined : undefined,
    ...(stop === 'idle' && options.wait !== undefined ? { idleMs: parseDurationMs(options.wait) } : {}),
  });
  const fallback = stop === undefined && needsPerceive && remaining === undefined
    ? '· perceive with wait to stay available for new activity' : '';
  const hint = data.hint === undefined ? '' : style('dim', `· ${data.hint}`);
  const text = withPathOutput(location, [terminal, ...activities.map(event => event.text),
    ...(stop === 'drained' ? [] : [history, already]), hint, more, fallback].filter(Boolean).join('\n\n'), header);
  const rows = [...activities, ...archive].map(event => event.row);
  const stopNotice = [archiveNotice, alreadyPerceived].filter(Boolean).join('\n');
  return { text, card: { rows, ...status, ...(stopNotice ? { stopNotice } : {}), ...(remaining === undefined ? {} : { remaining }) } };
}
