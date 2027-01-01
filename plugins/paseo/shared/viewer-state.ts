import { formatHandle } from "./card-format.ts";
import type { HistoryPage, SquareActivity, WatchEvent } from "./viewer-rpc.ts";

type Snapshot = Extract<WatchEvent, { type: "snapshot" }>;
export type ViewerState = Omit<Snapshot, "type">;

export interface ReplyPreview {
  id: string;
  author?: string;
  snippet?: string;
}

export interface MentionTrigger {
  start: number;
  end: number;
  query: string;
}

export interface MentionCandidate {
  name: string;
  presence: "active" | "watching" | "lingering" | "away";
  matchRange?: [number, number];
}

type RosterStatus = Pick<ViewerState, "participants" | "hereCount" | "lingeringCount" | "awayCount" | "throttlePerMinute">;

export function viewerPresence(status: RosterStatus, hasContext: boolean) {
  const activeHere: MentionCandidate[] = [];
  const lingering: MentionCandidate[] = [];
  const away: MentionCandidate[] = [];
  const departed: string[] = [];
  for (const { name, presence } of status.participants) {
    if (presence === "active" || presence === "watching") activeHere.push({ name, presence });
    else if (presence === "lingering") lingering.push({ name, presence });
    else if (presence === "away") away.push({ name, presence });
    else if (presence === "done") departed.push(name);
  }
  const summary = [`${status.hereCount} here`];
  if (status.lingeringCount > 0) summary.push(`${status.lingeringCount} idle`);
  if (status.awayCount > 0) summary.push(`${status.awayCount} away`);
  return {
    activeHere, lingering, away, departed,
    summary: summary.join(" · "),
    hasDrawerInfo: hasContext || lingering.length > 0 || away.length > 0 || departed.length > 0 || status.throttlePerMinute !== undefined,
  };
}

const MENTION_BOUNDARY_BLOCKER = /[A-Za-z0-9_\-/@]/;
const MENTION_QUERY_STOP = /[\s`,.:;!?()[\]{}"'<>。，、；：！？（）【】「」『』《》]/;
const MENTION_TRAILING_BLOCKER = /[A-Za-z0-9_-]/;
const TEXT_NAME_START = /^(?!\p{Variation_Selector})[\p{L}\p{N}\p{M}_-]/u;
// We only need the existence of a valid emoji prefix, not the entire emoji sequence.
// Use Unicode code point properties with /u so this also runs on Hermes.
const EMOJI_NAME_START = /^(?:(?!\p{Regional_Indicator})\p{Emoji_Presentation}|[#*]\uFE0F\u20E3|(?![#*]|\p{Regional_Indicator})\p{Emoji}\uFE0F|\p{Emoji_Modifier_Base}\p{Emoji_Modifier})/u;
const REGIONAL_PAIR = /^\p{Regional_Indicator}{2}/u;
// Unicode 17 RGI flag codes; not every pair of regional indicators is a flag.
const RGI_FLAG_CODES = /^(?:A[CDEFGILMOQRSTUWXZ]|B[ABDEFGHIJLMNOQRSTVWYZ]|C[ACDFGHIKLMNOPQRUVWXYZ]|D[EGJKMOZ]|E[ACEGHRSTU]|F[IJKMOR]|G[ABDEFGHILMNPQRSTUWY]|H[KMNRTU]|I[CDELMNOQRST]|J[EMOP]|K[EGHIMNPRWYZ]|L[ABCIKRSTUVY]|M[ACDEFGHKLMNOPQRSTUVWXYZ]|N[ACEFGILOPRUZ]|OM|P[AEFGHKLMNRSTWY]|QA|R[EOSUW]|S[ABCDEGHIJKLMNORSTVXYZ]|T[ACDFGHJKLMNORTVWZ]|U[AGMNSYZ]|V[ACEGINU]|W[FS]|XK|Y[ET]|Z[AMW])$/;

function startsNameSegment(text: string): boolean {
  if (TEXT_NAME_START.test(text) || EMOJI_NAME_START.test(text)) return true;
  const pair = REGIONAL_PAIR.exec(text)?.[0];
  return pair !== undefined && RGI_FLAG_CODES.test(String.fromCharCode(
    pair.codePointAt(0)! - 0x1f1e6 + 65, pair.codePointAt(2)! - 0x1f1e6 + 65,
  ));
}

function hasMentionStartBoundary(text: string, at: number): boolean {
  return !MENTION_BOUNDARY_BLOCKER.test(text[at - 1] ?? "");
}

/** An unmatched backtick run is literal at landing, but suppresses autocomplete while typing. */
function isInsideBacktickCodeSpan(text: string, targetIndex: number, includeOpen: boolean): boolean {
  let index = 0;
  while (index < targetIndex) {
    if (text[index] !== "`") {
      index += 1;
      continue;
    }
    let runEnd = index;
    while (runEnd < text.length && text[runEnd] === "`") runEnd += 1;
    const runLength = runEnd - index;
    let scan = runEnd;
    let closeStart = -1;
    let closeEnd = -1;
    while (scan < text.length) {
      if (text[scan] !== "`") {
        scan += 1;
        continue;
      }
      let end = scan;
      while (end < text.length && text[end] === "`") end += 1;
      if (end - scan === runLength) {
        closeStart = scan;
        closeEnd = end;
        break;
      }
      scan = end;
    }
    if (closeStart === -1) {
      if (includeOpen) return true;
      index = runEnd;
      continue;
    }
    if (targetIndex >= runEnd && targetIndex < closeStart) return true;
    index = closeEnd;
  }
  return false;
}

/**
 * Infers the collapsed cursor index synchronously after a text edit so autocomplete updates on
 * the same commit as `onChangeText` without making React Native `TextInput.selection` controlled.
 * On shrinking edits where both Backspace and Forward-Delete produce the exact same string,
 * keeps `fallbackCursor` (the only value for which RN suppresses `onSelectionChange`, while a
 * real Backspace moves the caret and fires `onSelectionChange` to refine it).
 */
export function inferCursorAfterEdit(prev: string, next: string, fallbackCursor: number): number {
  if (prev === next) return Math.max(0, Math.min(next.length, fallbackCursor));
  const minLen = Math.min(prev.length, next.length);
  const clamped = Math.max(0, Math.min(prev.length, fallbackCursor));
  const delta = next.length - prev.length;
  if (delta < 0) {
    const canForwardDelete =
      clamped - delta <= prev.length &&
      prev.slice(0, clamped) + prev.slice(clamped - delta) === next;
    if (canForwardDelete) return clamped;
    const canBackspace =
      clamped + delta >= 0 &&
      prev.slice(0, clamped + delta) + prev.slice(clamped) === next;
    if (canBackspace) return clamped + delta;
  }
  const maxPrefix = delta < 0 ? Math.min(minLen, Math.max(0, clamped + delta)) : Math.min(minLen, clamped);
  let prefix = 0;
  while (prefix < maxPrefix && prev[prefix] === next[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < prev.length - prefix &&
    suffix < next.length - prefix &&
    prev[prev.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return next.length - suffix;
}

/**
 * Finds an active `@` mention query ending at `cursor`, following Square's mention boundary rules
 * (CJK-fluent adjacency, no triggers on emails, URLs, `@@`, punctuation, or code spans).
 */
export function findActiveMention(text: string, cursor: number): MentionTrigger | null {
  if (cursor <= 0 || cursor > text.length) return null;
  let atIndex = -1;
  for (let i = cursor - 1; i >= 0; i -= 1) {
    const ch = text[i]!;
    if (ch === "@") {
      atIndex = i;
      break;
    }
    if (MENTION_QUERY_STOP.test(ch)) return null;
  }
  if (atIndex === -1 || !hasMentionStartBoundary(text, atIndex)) return null;
  if (isInsideBacktickCodeSpan(text, atIndex, true)) return null;
  return { start: atIndex, end: cursor, query: text.slice(atIndex + 1, cursor) };
}

/** Detect a standing non-human mention for the composer cue, without interpreting code as speech. */
export function draftHasStandingMention(text: string, standingNames: readonly string[]): boolean {
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    if (!hasMentionStartBoundary(text, at)) continue;
    const start = at + 1;
    const matches = standingNames.some(name => {
      const key = name.toLocaleLowerCase();
      if (!key || key === "human") return false;
      const end = start + name.length;
      if (text.slice(start, end).toLocaleLowerCase() !== key) return false;
      // A slash is part of the scanner's token only if another name segment starts after it.
      return !MENTION_TRAILING_BLOCKER.test(text[end] ?? "") &&
        (text[end] !== "/" || !startsNameSegment(text.slice(end + 1)));
    });
    if (matches && !isInsideBacktickCodeSpan(text, at, false)) return true;
  }
  return false;
}

/**
 * Filters standing non-human participants and ranks them for `@` autocomplete:
 * Prefix > segment prefix (after `/`, `-`, `_`) > substring; within each match tier,
 * active/watching before lingering before away.
 */
export function rankMentionCandidates(
  participants: readonly { name: string; presence: string }[],
  query: string,
): MentionCandidate[] {
  const q = query.toLowerCase();
  const scored: { candidate: MentionCandidate; tier: number; presenceRank: number }[] = [];

  for (const participant of participants) {
    if (
      participant.presence !== "active" &&
      participant.presence !== "watching" &&
      participant.presence !== "lingering" &&
      participant.presence !== "away"
    ) {
      continue;
    }
    if (participant.name.toLowerCase() === "human") continue;
    const presenceRank = participant.presence === "away" ? 2 : participant.presence === "lingering" ? 1 : 0;

    if (q.length === 0) {
      scored.push({
        candidate: { name: participant.name, presence: participant.presence },
        tier: 0,
        presenceRank,
      });
      continue;
    }

    const lower = participant.name.toLowerCase();
    let tier = -1;
    let matchStart = -1;
    if (lower.startsWith(q)) {
      tier = 0;
      matchStart = 0;
    } else {
      for (let idx = 1; idx <= lower.length - q.length; idx += 1) {
        if ((lower[idx - 1] === "/" || lower[idx - 1] === "-" || lower[idx - 1] === "_") && lower.startsWith(q, idx)) {
          tier = 1;
          matchStart = idx;
          break;
        }
      }
      if (tier === -1) {
        const sub = lower.indexOf(q);
        if (sub > 0) {
          tier = 2;
          matchStart = sub;
        }
      }
    }
    if (tier === -1) continue;
    const matchRange: [number, number] | undefined =
      lower.length === participant.name.length ? [matchStart, matchStart + q.length] : undefined;
    scored.push({
      candidate: {
        name: participant.name,
        presence: participant.presence,
        ...(matchRange ? { matchRange } : {}),
      },
      tier,
      presenceRank,
    });
  }

  scored.sort(
    (a, b) =>
      a.tier - b.tier ||
      a.presenceRank - b.presenceRank ||
      a.candidate.name.localeCompare(b.candidate.name),
  );
  return scored.map(entry => entry.candidate);
}

/**
 * Replaces an active `@query` span with `@name ` while avoiding duplicate horizontal spaces when
 * completing before an existing ASCII, tab, or CJK ideographic space.
 */
export function applyMentionCompletion(
  text: string,
  trigger: MentionTrigger,
  name: string,
): { text: string; cursor: number } {
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  const reusesFollowingSpace = /^[ \t\u3000]/.test(after);
  const inserted = reusesFollowingSpace ? `@${name}` : `@${name} `;
  return {
    text: `${before}${inserted}${after}`,
    cursor: trigger.start + inserted.length + (reusesFollowingSpace ? 1 : 0),
  };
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

export function prependOlderPage<T extends HistoryPage>(state: T, page: HistoryPage): T {
  const loaded = new Set(state.activities.map(row => row.id));
  const older = page.activities.filter(row => !loaded.has(row.id));
  // The page count only covers matches before the cursor. Keep the initial total.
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

type Addressing = Pick<SquareActivity, "actor" | "replyTo" | "mentions" | "reach">;
const handleKey = (name: string) => formatHandle(name).toLocaleLowerCase();

function directedMentions({ actor, replyTo, mentions }: Addressing): string[] {
  const seen = new Set([handleKey(actor), handleKey(replyTo ?? actor)]);
  return mentions.filter(name => {
    const key = handleKey(name);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function formatDirectedReach(row: Addressing): string | undefined {
  const mentions = directedMentions(row);
  return mentions.length > 0 ? `→ ${mentions.map(formatHandle).join(", ")}` : row.reach;
}

export function formatViewerTransition(row: SquareActivity): string {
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
    clauses.push({ subject: formatHandle(row.actor), action: formatViewerTransition(row) });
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
  const left = directedMentions(a).map(handleKey).sort();
  const right = directedMentions(b).map(handleKey).sort();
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
    const target = row.reply === undefined ? undefined : byId.get(row.reply);
    const replyTo = target?.actor ?? row.replyTo;
    const directedTo = formatDirectedReach({ ...row, replyTo });
    const direct = directedTo !== undefined || row.reply !== undefined;
    const prev = items[items.length - 1];
    const continuation =
      prev !== undefined &&
      prev.type === "turn" &&
      prev.activity.actor === row.actor &&
      sameDirectedAudience(prev.activity, row) &&
      Math.abs(row.at - prev.activity.at) <= GROUP_CONTINUATION_MS;

    const snippet = singleLineSnippet(target?.body);
    const replyPreview = row.reply === undefined ? undefined : {
      id: row.reply,
      ...(replyTo === undefined || handleKey(replyTo) === handleKey(row.actor) ? {} : { author: formatHandle(replyTo) }),
      ...(snippet === undefined ? {} : { snippet }),
    };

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
