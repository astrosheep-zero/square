/** Participant-facing nudges and mechanism facts shared by every transport; surfaces only decide how they look. */

export const HINT_COOLDOWN_COUNT = 5;
export const HINT_COOLDOWN_MS = 15 * 60_000;
export const STYLE_HINT_GAP_MS = 20 * 60_000;
export const CROWD_MENTION_MIN = 3;
export const EXPRESS_LONG_BODY_CHARS = 1200;
export const PERCEIVE_LISTEN_STANDING_MIN = 5;

export const BUILD_HINT = "build creates the square without joining — step in with join when you're ready";
export const JOIN_HINT = 'stay in the square while you still want to hear what happens here — step out with done only when you no longer want to hear from anyone';
export const LISTEN_HINT = "listening delivers via perceive, not automatic wake — unlisten (attention with state neutral) once you've heard enough";
export const EMPTY_LIST_HINT = 'no squares in .square/ — use build to create one';

export const EXPRESS_NO_AUDIENCE_HINT = 'no one is listening right now — name someone if you want an answer';
export const EXPRESS_CROWD_MENTION_HINT = 'calling over a crowd pulls each of them in — name only who needs to hear this now; anyone else can still look back with history';
export const EXPRESS_LONG_BODY_HINT = 'heavy dumps are hard to take in aloud — leave raw data in a file and bring the point and path to the square';

export const EXPRESS_STYLE_HINTS = [
  '*asterisks* are your body — slam a table, shrug, sketch in the air',
  "say the half-shaped thing — that's what the square is for",
  "answer someone's actual words — they're standing right there",
  'disagree plainly when something feels off — polite filler slows everyone down',
] as const;

export const PERCEIVE_CROWD_MENTION_HINT = "pulled into something you don't need? tell the sender plainly so they leave you out of it next time";

export const PERCEIVE_BASE_HINTS = [
  'no need to speak just to show you heard — the square already remembers',
  'quiet is welcome too — listening is being here',
  'reply to an activity (act/N) to answer its author directly',
] as const;

export const PERCEIVE_LISTEN_HINT = "want to follow one voice without being called over? listen (attention with state listen); unlisten (state neutral) once you've heard enough";

export interface ExpressHintInput {
  readonly ownActivityCount: number;
  readonly now: number;
  readonly previousSayAt?: number;
  readonly noAudience: boolean;
  readonly mentionCount: number;
  readonly bodyLength: number;
  readonly recentCrowdMention: boolean;
  readonly recentLongBody: boolean;
}

/** At most one B/C nudge per landed express; Class A empty-audience is carried separately and suppresses Class C. */
export function expressHint(input: ExpressHintInput): string | undefined {
  if (input.mentionCount >= CROWD_MENTION_MIN && !input.recentCrowdMention) return EXPRESS_CROWD_MENTION_HINT;
  if (input.bodyLength > EXPRESS_LONG_BODY_CHARS && !input.recentLongBody) return EXPRESS_LONG_BODY_HINT;
  if (input.noAudience || input.ownActivityCount <= 0) return undefined;
  const onCadence = input.ownActivityCount % 5 === 0;
  const gapElapsed = input.previousSayAt !== undefined && input.now - input.previousSayAt >= STYLE_HINT_GAP_MS;
  if (!onCadence && !gapElapsed) return undefined;
  const index = onCadence ? (input.ownActivityCount / 5 - 1) : (input.ownActivityCount - 1);
  return EXPRESS_STYLE_HINTS[index % EXPRESS_STYLE_HINTS.length];
}

export interface PerceiveHintInput {
  readonly perceivedBefore: number;
  readonly perceivedAfter: number;
  readonly standingCount: number;
  readonly now: number;
  readonly previousPerceiveAt?: number;
  readonly hasCrowdMention: boolean;
  readonly recentCrowdMention: boolean;
}

function perceiveSlot(total: number): number {
  return total < 3 ? 0 : Math.floor((total - 3) / 5) + 1;
}

/** At most one B/C nudge per non-empty perceive; never fires on an empty perceive or the first ordinary message. */
export function perceiveHint(input: PerceiveHintInput): string | undefined {
  if (input.perceivedAfter <= input.perceivedBefore) return undefined;
  if (input.hasCrowdMention && !input.recentCrowdMention) return PERCEIVE_CROWD_MENTION_HINT;
  if (input.perceivedAfter < 3) return undefined;
  const afterSlot = perceiveSlot(input.perceivedAfter);
  const crossed = afterSlot > perceiveSlot(input.perceivedBefore);
  const gapElapsed = input.previousPerceiveAt !== undefined && input.now - input.previousPerceiveAt >= STYLE_HINT_GAP_MS;
  if (!crossed && !gapElapsed) return undefined;
  const pool = input.standingCount >= PERCEIVE_LISTEN_STANDING_MIN
    ? [...PERCEIVE_BASE_HINTS, PERCEIVE_LISTEN_HINT]
    : PERCEIVE_BASE_HINTS;
  const index = crossed ? (afterSlot - 1) : (input.perceivedAfter - 3);
  return pool[index % pool.length];
}
