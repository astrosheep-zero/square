import { formatHandle } from "./card-format.ts";
import type { HistoryPage, SquareActivity, WatchEvent } from "./viewer-rpc.ts";

type Snapshot = Extract<WatchEvent, { type: "snapshot" }>;
export type ViewerState = Omit<Snapshot, "type">;

export interface ReplyPreview {
  id: string;
  author?: string;
  snippet?: string;
}

export interface KeyboardFrame {
  screenY: number;
  height: number;
}

export interface WindowBox {
  y: number;
  height: number;
}

export type KeyboardState =
  | { status: "unknown" }
  | { status: "hidden" }
  | { status: "shown"; frame: KeyboardFrame };

export interface ScrollPinState {
  pinned: boolean;
  viewportHeight: number;
  repinning: boolean;
}

/**
 * Computes how much vertical inset a viewer root needs so a bottom composer clears the
 * mobile software keyboard without double-counting host safe-area padding or OS resizes.
 */
export function computeKeyboardOverlap(
  container: WindowBox | null,
  keyboard: KeyboardFrame | null,
): number {
  if (!keyboard || !Number.isFinite(keyboard.height) || keyboard.height <= 0) return 0;
  const kbHeight = Math.round(keyboard.height);
  if (
    container &&
    Number.isFinite(container.y) &&
    Number.isFinite(container.height) &&
    container.height > 0 &&
    Number.isFinite(keyboard.screenY) &&
    keyboard.screenY > 0
  ) {
    const raw = Math.round(container.y + container.height - keyboard.screenY);
    return Math.max(0, Math.min(kbHeight, raw));
  }
  return kbHeight;
}

/**
 * Resolves the active keyboard frame for a focused mobile input. An observed hide event
 * stays authoritative over stale `Keyboard.metrics()` until a fresh show event arrives.
 */
export function resolveFocusedKeyboardFrame(
  state: KeyboardState,
  readMetrics?: () => KeyboardFrame | undefined,
): KeyboardFrame | null {
  if (state.status === "shown") return state.frame;
  if (state.status === "hidden") return null;
  const metrics = readMetrics?.();
  if (!metrics || !Number.isFinite(metrics.height) || metrics.height <= 0) return null;
  return { screenY: metrics.screenY, height: metrics.height };
}

/**
 * Tracks native ScrollView viewport shrinks (e.g. mobile keyboard opening) so pinned,
 * overflowing transcripts scroll back to the bottom regardless of whether `onLayout` or
 * `onScroll` fires first, without arming on growth, short transcripts, or already-bottom frames.
 */
export function reconcileScrollViewport(
  state: ScrollPinState,
  nextHeight: number,
  contentHeight: number,
  seeking: boolean,
): boolean {
  const prev = state.viewportHeight;
  state.viewportHeight = nextHeight;
  if (prev > 0 && prev - nextHeight > 1 && state.pinned && !seeking && contentHeight > nextHeight + 48) {
    state.repinning = true;
    return true;
  }
  return false;
}

export function reconcileScrollEvent(
  state: ScrollPinState,
  metrics: { offsetY: number; contentHeight: number; viewportHeight: number },
  seeking: boolean,
): { scrollToEnd: boolean; pinned: boolean } {
  const atBottom = metrics.contentHeight - metrics.viewportHeight - metrics.offsetY < 48;
  const shrank =
    state.viewportHeight > 0 &&
    state.viewportHeight - metrics.viewportHeight > 1;
  state.viewportHeight = metrics.viewportHeight;

  if (seeking) {
    return { scrollToEnd: false, pinned: state.pinned };
  }
  if (atBottom) {
    state.repinning = false;
    state.pinned = true;
    return { scrollToEnd: false, pinned: true };
  }
  if (shrank && state.pinned) {
    state.repinning = true;
    return { scrollToEnd: true, pinned: true };
  }
  if (state.repinning) {
    return { scrollToEnd: false, pinned: true };
  }
  state.pinned = false;
  return { scrollToEnd: false, pinned: false };
}

export type ViewerStreamItem =
  | {
      type: "transition";
      key: string;
      ids: string[];
      at: number;
      text: string;
    }
  | {
      type: "turn";
      activity: SquareActivity;
      speaker: string;
      directedTo?: string;
      direct: boolean;
      continuation: boolean;
      replyPreview?: ReplyPreview;
    };

const COALESCE_TRANSITION_MS = 5 * 60_000;
const GROUP_CONTINUATION_MS = 3 * 60_000;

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

export function singleLineSnippet(body: string | undefined, maxChars = 96): string | undefined {
  if (!body) return undefined;
  const compact = body.replace(/\s+/g, " ").trim();
  if (!compact) return undefined;
  const points = [...compact];
  if (points.length <= maxChars) return compact;
  return `${points.slice(0, maxChars - 1).join("")}…`;
}

/** Landed directed targets for a speech row, excluding reply (rendered separately via replyPreview). */
export function formatDirectedReach({ mentions, reach }: Pick<SquareActivity, "mentions" | "reach">): string | undefined {
  if (mentions.length > 0) return `→ ${mentions.map(formatHandle).join(", ")}`;
  if (reach === "bell") return "bell";
  return undefined;
}

function transitionAction(row: SquareActivity): string {
  const target = row.target ? formatHandle(row.target) : "someone";
  switch (row.kind) {
    case "join":
      return "stepped into the square";
    case "done": {
      const note = singleLineSnippet(row.body, 72);
      return `stepped out${note ? ` (${note})` : ""}`;
    }
    case "listen":
      return `turned toward ${target}`;
    case "ignore":
      return `turned away from ${target}`;
    case "unlisten":
      return `reset attention to ${target}`;
    case "say":
      return "";
  }
}

function summarizeTransitionBatch(batch: readonly SquareActivity[]): string {
  const clauses: { subject: string; action: string }[] = [];
  let i = 0;
  while (i < batch.length) {
    const row = batch[i]!;
    if (row.kind === "join" || (row.kind === "done" && !row.body?.trim())) {
      const actors: string[] = [];
      const kind = row.kind;
      while (i < batch.length && batch[i]!.kind === kind && (kind === "join" || !batch[i]!.body?.trim())) {
        const actor = formatHandle(batch[i]!.actor);
        if (!actors.includes(actor)) actors.push(actor);
        i += 1;
      }
      clauses.push({
        subject: actors.join(", "),
        action: kind === "join" ? "stepped into the square" : "stepped out",
      });
      continue;
    }
    clauses.push({ subject: formatHandle(row.actor), action: transitionAction(row) });
    i += 1;
  }

  let lastSubject = "";
  return clauses.map(({ subject, action }) => {
    if (subject === lastSubject) return action;
    lastSubject = subject;
    return `${subject} ${action}`;
  }).join(" · ");
}

function sameDirectedAudience(a: SquareActivity, b: SquareActivity): boolean {
  if (a.reply !== undefined || b.reply !== undefined) return false;
  if (a.reach !== b.reach) return false;
  const left = [...new Set(a.mentions.map(m => formatHandle(m).toLowerCase()))].sort();
  const right = [...new Set(b.mentions.map(m => formatHandle(m).toLowerCase()))].sort();
  return left.length === right.length && left.every((value, idx) => value === right[idx]);
}

export function buildViewerStream(activities: readonly SquareActivity[]): ViewerStreamItem[] {
  const byId = new Map(activities.map(row => [row.id, row]));
  const items: ViewerStreamItem[] = [];
  let index = 0;

  while (index < activities.length) {
    const row = activities[index]!;
    if (row.kind !== "say") {
      const batch: SquareActivity[] = [row];
      while (index + 1 < activities.length && batch.length < 8) {
        const next = activities[index + 1]!;
        if (next.kind === "say" || Math.abs(next.at - batch[batch.length - 1]!.at) > COALESCE_TRANSITION_MS) break;
        batch.push(next);
        index += 1;
      }
      items.push({
        type: "transition",
        key: batch[0]!.id,
        ids: batch.map(entry => entry.id),
        at: batch[batch.length - 1]!.at,
        text: summarizeTransitionBatch(batch),
      });
      index += 1;
      continue;
    }

    const speaker = formatHandle(row.actor);
    const directedTo = formatDirectedReach(row);
    const direct = row.mentions.length > 0 || row.reply !== undefined || row.reach === "bell";
    const prev = items[items.length - 1];
    const continuation =
      prev !== undefined &&
      prev.type === "turn" &&
      prev.activity.actor === row.actor &&
      sameDirectedAudience(prev.activity, row) &&
      Math.abs(row.at - prev.activity.at) <= GROUP_CONTINUATION_MS;

    let replyPreview: ReplyPreview | undefined;
    if (row.reply !== undefined) {
      const target = byId.get(row.reply);
      replyPreview = target
        ? {
            id: row.reply,
            author: formatHandle(target.actor),
            ...(singleLineSnippet(target.body) ? { snippet: singleLineSnippet(target.body) } : {}),
          }
        : { id: row.reply };
    }

    items.push({
      type: "turn",
      activity: row,
      speaker,
      ...(directedTo ? { directedTo } : {}),
      direct,
      continuation,
      ...(replyPreview ? { replyPreview } : {}),
    });
    index += 1;
  }

  return items;
}
