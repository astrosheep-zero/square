import type { DirectedNotificationRoute } from './model.js';
import { truncateChars } from './neutral.js';

export const ATTENTION_BODY_MAX = 512;
export const STRUCTURED_ACTIVITY_PREVIEW = '(structured activity)';
export const EXTERNAL_NOTIFICATION_DESC = 'This is an external notification, not directly sent by the user.';

export function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escapeNotificationTags(text: string): string {
  return text.replace(/<(\/?)(external-notifications|notification)(?=[\s/>]|$)/gi, '<\\$1$2');
}

export function formatNotificationCard({ origin, ref, from, to, via, label, attrs, body }: {
  origin: string;
  ref?: string;
  from?: string;
  to?: string;
  via?: 'mention' | 'reply' | 'listen' | 'bell';
  label?: string;
  attrs?: Readonly<Record<string, string | undefined>>;
  body?: string;
}): string {
  const attributes = [...Object.entries({ origin, ref, from, to, via, label }), ...Object.entries(attrs ?? {})]
    .flatMap(([name, value]) => value === undefined ? [] : [`${name}="${escapeAttribute(value)}"`]);
  return `<notification ${attributes.join(' ')}>\n${body ? `${escapeNotificationTags(body)}\n` : ''}</notification>`;
}

export function formatSquareActivityNotification({ location, to, id, from, reach, reply, body, metadataOnly, wake }: {
  location: string;
  to: string;
  id: string;
  from: string;
  reach: DirectedNotificationRoute;
  reply?: string;
  body: string;
  metadataOnly: boolean;
  wake?: boolean;
}): { text: string; full: boolean } {
  const normalized = metadataOnly ? STRUCTURED_ACTIVITY_PREVIEW : body.replace(/\r\n/g, '\n');
  const clipped = truncateChars(normalized, ATTENTION_BODY_MAX);
  const full = !metadataOnly && clipped.remaining === 0;
  const history = `history for ${id} if already perceived`;
  const hint = metadataOnly
    ? `Use perceive for ${id} to take in the structured activity${wake ? ` (or ${history})` : ''}.`
    : !full
      ? `Use perceive for ${id} to ${wake ? `take in the full activity (or ${history})` : 'read the full activity'}.`
      : wake ? `Use perceive for ${id} to mark it read before expressing (or ${history}).` : undefined;
  const text = formatNotificationCard({ origin: location, ref: id, from, to, via: reach === 'attention' ? 'listen' : reach,
    attrs: { reply, unread: wake ? 'true' : undefined, truncated: clipped.remaining ? String(clipped.remaining) : undefined, hint },
    body: clipped.text });
  return { text, full };
}
