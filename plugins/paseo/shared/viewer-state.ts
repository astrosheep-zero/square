import { formatHandle } from "./card-format.ts";
import type { HistoryPage, SquareActivity, WatchEvent } from "./viewer-rpc.ts";

type Snapshot = Extract<WatchEvent, { type: "snapshot" }>;
export type ViewerState = Omit<Snapshot, "type">;

export function applySnapshot({ type, ...state }: Snapshot): ViewerState {
  return state;
}

export function appendLiveActivity(state: ViewerState, activity: SquareActivity): ViewerState {
  if (state.activities.some(row => row.id === activity.id)) return state;
  return {
    ...state,
    activities: [...state.activities, activity],
    totalMatches: state.totalMatches + 1,
    oldestId: state.oldestId ?? activity.id,
  };
}

export function prependOlderPage(state: ViewerState, page: HistoryPage): ViewerState {
  const loaded = new Set(state.activities.map(row => row.id));
  const older = page.activities.filter(row => !loaded.has(row.id));
  // The page count only covers matches before the cursor. Keep the live total.
  return {
    ...state,
    activities: [...older, ...state.activities],
    oldestId: older[0]?.id ?? state.oldestId,
    hasMore: page.hasMore && older.length > 0,
  };
}

export function formatActivityMeta({ mentions, reply, reach }: SquareActivity) {
  const label = [
    mentions.length ? `→ ${mentions.map(formatHandle).join(", ")}` : undefined,
    reply && `reply → ${reply}`,
    reach,
  ].filter(Boolean).join(" · ");
  return { label: label || undefined, direct: mentions.length > 0 || reply !== undefined || reach === "bell" };
}
