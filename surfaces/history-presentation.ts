import { parseActivityId } from '../core/square-core.js';
import type { HistoryResult } from '../api/types.js';
import { renderEventCli, renderPresenceAnchor, withPathOutput } from './presentation.js';

export function renderHistoryResult(location: string, data: HistoryResult): string {
  const chunks: string[] = [];
  let previousCompact = false;
  for (const activity of data.activities) {
    const compact = activity.kind !== 'say' && activity.kind !== 'done';
    const line = renderEventCli(activity, { now: data.now });
    if (compact && previousCompact) chunks[chunks.length - 1] += '\n' + line;
    else chunks.push(line);
    const anchors = data.presenceAnchors[parseActivityId(activity.id)!];
    if (anchors?.length) chunks.push(renderPresenceAnchor(anchors));
    previousCompact = compact && !anchors?.length;
  }
  if (chunks.length === 0) chunks.push('○ no activity matches this history query');
  const clipped = Object.entries(data.clipped ?? {});
  if (clipped.length === 1) {
    const [id, total] = clipped[0];
    chunks.push(`· ${id} was clipped at ${data.maxChars} chars — use history for ${id} with maxChars ${total} to read the full body`);
  } else if (clipped.length > 1) {
    const maxTotal = Math.max(...clipped.map(([, total]) => total));
    chunks.push(`· ${clipped.length} activities were clipped at ${data.maxChars} chars — use history with maxChars ${maxTotal} to read full bodies`);
  }
  const next = data.continuation;
  if (next !== undefined) chunks.push(`· more history available — use history with ${next.direction} ${next.cursor}`);
  return withPathOutput(location, chunks.join('\n\n'), { participantCount: data.standingCount });
}
