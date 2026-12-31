import type { DirectedNotificationRoute } from './model.js';
import { truncateChars } from './neutral.js';

export const ATTENTION_BODY_MAX = 512;
export const STRUCTURED_ACTIVITY_PREVIEW = '(structured activity)';

export function activityDescription(actor: string, route: DirectedNotificationRoute): string {
  switch (route) {
    case 'mention': return `${actor} spoke your name`;
    case 'reply': return `${actor} answered you`;
    case 'attention': return `${actor} spoke · you’re listening`;
    case 'bell': return `${actor} rang the bell`;
  }
}
export function escapeSquareTags(text: string): string {
  return text.replace(/<(\/?)(square-|channel-|system-reminder)/gi, '<\\$1$2');
}
export function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function formatSquareActivityNotification({ square, recipient, id, from, reach, body, metadataOnly, clipMode, closingNote }: {
  square: string;
  recipient: string;
  id: string;
  from: string;
  reach: DirectedNotificationRoute;
  body: string;
  metadataOnly: boolean;
  clipMode: 'legacy-utf16' | 'codepoint';
  closingNote: (full: boolean) => string;
}): { text: string; full: boolean } {
  const normalized = metadataOnly ? STRUCTURED_ACTIVITY_PREVIEW : body.replace(/\r\n/g, '\n');
  // Historical wire bytes: the first pass can expose an adjacent CRLF pair, so the preview repeats it.
  const previewBody = normalized.replace(/\r\n/g, '\n');
  const legacy = clipMode === 'legacy-utf16';
  let remaining: number, preview: string;
  if (legacy) {
    // Replays must match both the persisted card bytes and its original receipt coverage.
    remaining = normalized.length - ATTENTION_BODY_MAX;
    preview = previewBody.length <= ATTENTION_BODY_MAX ? previewBody : `${previewBody.slice(0, ATTENTION_BODY_MAX).trimEnd()}…`;
  } else {
    const clipped = truncateChars(previewBody, ATTENTION_BODY_MAX);
    remaining = clipped.remaining;
    preview = remaining > 0 ? `${clipped.text}…` : clipped.text;
  }
  const full = !metadataOnly && remaining <= 0;
  const attributes = [
    `square="${escapeAttribute(square)}"`,
    `as="${escapeAttribute(recipient)}"`,
    `id="${escapeAttribute(id)}"`,
    `from="${escapeAttribute(from)}"`,
    ...(remaining > 0 ? [`truncated="${remaining} more chars"`] : []),
  ];
  const description = activityDescription(from, reach);
  const text = [`<square-activity ${attributes.join(' ')}>`, `${legacy ? description : escapeSquareTags(description)}.`, '', escapeSquareTags(preview),
    '', closingNote(full), '</square-activity>'].join('\n');
  return { text, full };
}
