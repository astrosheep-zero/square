import fs from 'node:fs';
import path from 'node:path';
import { nameKey } from '../core/model.js';
import { truncateChars } from '../core/neutral.js';
import { participantIdentity } from '../core/square-values.js';
import { MAX_IDENTITY_SET_SIZE, type Perception } from '../core/square-core.js';
import { formatRelativeTime } from '../core/time.js';
import type { Activity, ActivityId, DirectedNotificationRoute, UnreadActivitySummary } from '../api/types.js';
import type { PeoplePreview, PresencePerson, VisiblePresence } from '../core/observations.js';
import { style } from './tty-style.js';

export function displayPath(squarePath: string): string {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(squarePath)) return squarePath;
  if (!path.isAbsolute(squarePath)) return squarePath.split(path.sep).join('/');
  const comparableCwd = fs.realpathSync.native(process.cwd());
  let comparableSquarePath = squarePath;
  try {
    comparableSquarePath = fs.realpathSync.native(squarePath);
  } catch {
    // Some error outputs name a path before it exists; lexical comparison remains useful there.
  }
  const relative = path.relative(comparableCwd, comparableSquarePath);
  return (relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) ? relative : squarePath).split(path.sep).join('/');
}

interface HeaderOptions {
  participantCount?: number;
  /** Refusal bodies go to stderr, which stays literal even when it is a TTY. */
  plain?: boolean;
}

export function withPathOutput(squarePath: string, body = '', opts: HeaderOptions = {}): string {
  const count = opts.participantCount ?? 0;
  const line = `· ${displayPath(squarePath)} — ${count} in the square`;
  return [opts.plain === true ? line : style('dim', line), ...(body === '' ? [] : ['', body])].join('\n') + '\n';
}

/** The same header/blank/body layout as withPathOutput, for refusal bodies written to stderr. */
export function formatRefusal(
  squarePath: string,
  bodyLines: string[],
  opts: { participantCount?: number } = {}
): string {
  const body = bodyLines.join('\n');
  // A refusal with no known count stays bare rather than claiming "0 in the square".
  if (opts.participantCount === undefined) return body === '' ? '' : `${body}\n`;
  return withPathOutput(squarePath, body, { ...opts, plain: true });
}

function formatAge(ms: number | undefined): string {
  if (ms === undefined) return '(none)';
  if (ms < 10_000) return 'just now';
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s ago`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  return `${Math.floor(ms / 86_400_000)}d ago`;
}

export function renderParticipantLine(person: PresencePerson, classification: VisiblePresence, now: number, suffix = ''): string {
  const watching = person.presence === 'watching';
  const glyph = classification !== 'here' ? '○' : watching ? '◎' : person.activityCount > 0 ? '●' : '○';
  const state = classification === 'here' ? ' is nearby' + (watching ? ' · perceiving' : person.activityCount === 0 ? ' · quiet' : '') : ` · ${classification}`;
  const age = classification === 'away' || person.lastActiveAt === undefined ? '' : ` · ${formatRelativeTime(person.lastActiveAt, now)}`;
  return `  ${glyph} ${participantIdentity(person.name)}${style('dim', state + age + suffix)}`;
}

export function renderPeoplePreview({ people, remaining }: PeoplePreview, now: number): string[] {
  return ['', style('dim', 'around the square'),
    ...(people.length === 0 ? [style('dim', '  ○ nobody nearby')]
      : people.map(person => renderParticipantLine(person, person.classification, now))),
    ...(remaining === 0 ? [] : [style('dim', `  ○ … ${remaining} more in the square`)])];
}

const BODY_PREVIEW_LENGTH = 200;
const AMBIENT_PRESENCE_PREVIEW_CHARS = 100;

export function previewBodyFacts(body: string, maxLen = BODY_PREVIEW_LENGTH): { text: string; clipped: boolean } {
  const preview = truncateChars(body, maxLen);
  return {
    text: preview.remaining === 0 ? preview.text : `${preview.text}\n${style('dim', `… ${preview.remaining} more chars`)}`,
    clipped: preview.remaining > 0,
  };
}

const UNREAD_PREVIEW_CHARS = 400;

function renderedBody(body: string | undefined, maxChars: number | undefined): { text: string; clipped: boolean } {
  if (!body) return { text: '', clipped: false };
  return maxChars === undefined ? { text: body, clipped: false } : previewBodyFacts(body, maxChars);
}

function bodySuffix(body: string): string {
  if (body === '') return '';
  return `\n${body.split('\n').map((line) => `  ${line}`).join('\n')}`;
}

type ActivityRow = {
  author: string;
  ref: ActivityId;
  time: string;
  body: string;
  direct: boolean;
  label?: string;
};

interface RenderedEvent {
  text: string;
  bodyClipped: boolean;
  row: ActivityRow;
}

function speechAddressing({ actor, mentions, reach, reply, replyTo }: Activity): string {
  const seen = new Set([nameKey(actor), nameKey(replyTo ?? actor)]);
  const targets: string[] = [];
  for (const mention of mentions) {
    const key = nameKey(mention);
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(participantIdentity(mention));
  }
  const hidden = targets.length - MAX_IDENTITY_SET_SIZE;
  const directed = targets.length === 0 ? reach ?? '' : `→ ${targets.slice(0, MAX_IDENTITY_SET_SIZE).join(' ')}${hidden > 0 ? ` +${hidden} others` : ''}`;
  const response = reply === undefined ? '' : `↩ ${replyTo === undefined ? '' : `${participantIdentity(replyTo)} `}${reply}`;
  return [response, directed].filter(Boolean).join(directed === 'bell' ? ' · ' : ' ');
}

function activityByline(event: Activity, now?: number) {
  return { author: participantIdentity(event.actor), ref: event.id, time: formatRelativeTime(event.at, now) };
}

export function renderSpeechHeader(event: Activity, now?: number) {
  const row = activityByline(event, now);
  const label = speechAddressing(event);
  const addressing = label ? (label === 'bell' ? ' · ' : ' ') + label : '';
  const text = `● ${row.author}${style('dim', `${addressing} · ${row.ref} · ${row.time}`)}`;
  return { text, row: { ...row, ...(label === '' ? {} : { label }) } };
}

export function renderEventCliFacts(
  event: Activity & { readonly via?: DirectedNotificationRoute },
  opts: { now?: number; preview?: number; perception?: Perception } = {}
): RenderedEvent {
  if (event.kind === 'say') {
    const { text, row } = renderSpeechHeader(event, opts.now);
    const presence = opts.perception === 'presence';
    const content = event.body?.trim() ? event.body : event.metadata === undefined ? '' : '(structured activity)';
    const body = presence ? renderPresenceOnlySay(content) : renderedBody(content, opts.preview);
    return { text: text + bodySuffix(body.text), bodyClipped: body.clipped,
      row: { ...row, body: body.text, direct: !presence && event.via !== undefined && event.via !== 'attention' } };
  }
  const row = { ...activityByline(event, opts.now), body: '', direct: false };
  const meta = ` · ${row.ref} · ${row.time}`;
  switch (event.kind) {
    case 'read':
      return { text: `· ${row.author} looked through ${event.through} · ${row.ref}`, bodyClipped: false,
        row: { ...row, body: `*looked through ${event.through}*` } };
    case 'join':
    case 'listen':
    case 'ignore':
    case 'unlisten': {
      const identity = event.actor === 'someone' ? event.actor : row.author;
      const action = event.kind === 'join' ? 'stepped into the square'
        : event.kind === 'listen' ? `turned an ear toward ${participantIdentity(event.target ?? 'someone')}`
          : event.kind === 'ignore' ? `turned away from ${participantIdentity(event.target ?? 'someone')}`
            : `returned to direct attention from ${participantIdentity(event.target ?? 'someone')}`;
      return { text: `· ${identity} ${action}${style('dim', meta)}`, bodyClipped: false,
        row: { ...row, author: identity, body: `*${action}*` } };
    }
    case 'done': {
      const body = renderedBody(event.body, opts.preview);
      return {
        text: `${style('dim', '○')} ${row.author} stepped out of the square — done${style('dim', meta)}${bodySuffix(body.text)}`,
        bodyClipped: body.clipped, row: { ...row, body: body.text, label: 'stepped out' },
      };
    }
  }
}

export function renderEventCli(event: Activity, opts: { now?: number; preview?: number } = {}): string {
  return renderEventCliFacts(event, opts).text;
}

function renderPresenceOnlySay(body: string) {
  const { text, remaining } = truncateChars(body.replace(/\s+/g, ' ').trim(), AMBIENT_PRESENCE_PREVIEW_CHARS);
  return { text: remaining === 0 ? text : `${text}…`, clipped: remaining > 0 };
}

export function renderAmbientEventFacts(
  event: Activity & { readonly via?: DirectedNotificationRoute },
  opts: { now?: number; preview?: number; perception?: Perception }
): RenderedEvent {
  if (event.kind === 'say' && opts.perception === undefined) throw new Error('Ambient say rendering requires a settled perception');
  return renderEventCliFacts(event, opts);
}

export function renderUnreadSummary(activitySummaries: readonly UnreadActivitySummary[]): string[] {
  const visibleSummaries = activitySummaries.slice(0, MAX_IDENTITY_SET_SIZE);
  const remainingSummaries = activitySummaries.length - visibleSummaries.length;
  return [
    ...visibleSummaries.map((item) => {
      const compact = (item.preview.body ?? '').replace(/\s+/g, ' ').trim();
      const bodyPreview = compact === ''
        ? { text: item.preview.structured ? '(structured activity)' : '(empty)', remaining: 0 }
        : truncateChars(compact, UNREAD_PREVIEW_CHARS);
      const bodyText = bodyPreview.remaining === 0 ? bodyPreview.text : `${bodyPreview.text}${style('dim', `… (+${bodyPreview.remaining} chars)`)}`;
      const { count, latestActivityId: id } = item;
      const detail = count > 1 ? `${count} messages${id === undefined ? '' : `, latest ${id}`}` : id;
      return style('dim', `  · ${participantIdentity(item.name)} spoke${detail === undefined ? '' : ` (${detail})`} — ${formatAge(item.latestActivityAgeMs)} · "${bodyText}"`);
    }),
    ...(remainingSummaries === 0 ? [] : [style('dim', `  · ${remainingSummaries} more participants have unread activity`)]),
  ];
}


export function renderPresenceAnchor(names: readonly string[]): string {
  const visibleNames = names.slice(0, MAX_IDENTITY_SET_SIZE);
  const participants = visibleNames.map((name) => participantIdentity(name)).join(', ');
  const remaining = names.length - visibleNames.length;
  const suffix = remaining === 0 ? '' : ` and ${remaining} more`;
  return style('dim', `→ ${participants}${suffix} heard up to here`);
}
