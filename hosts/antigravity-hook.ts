import { presentPendingAtBoundary } from './boundary-presentation.js';
import { antigravityIdentity } from './participant-identity.js';

export type AntigravityBoundary = 'pre-invocation' | 'stop';
const HOOK_BUDGET_MS = 2000;

function eligibleIdentity(boundary: AntigravityBoundary, text: string, env: NodeJS.ProcessEnv) {
  let input: Record<string, unknown> | null;
  try { input = JSON.parse(text); } catch { return; }
  if (!input || typeof input !== 'object') return;
  const { conversationId, rootConversationId, parentConversationId, fullyIdle, terminationReason } = input;
  // The CLI reports NO_TOOL_CALL; the hooks reference calls this model_stop.
  if (boundary === 'stop' && (fullyIdle !== true || (terminationReason !== 'NO_TOOL_CALL' && terminationReason !== 'model_stop'))) return;
  const rootId = typeof parentConversationId === 'string' && parentConversationId ? undefined
    : typeof rootConversationId === 'string' && rootConversationId ? rootConversationId
      : env.ANTIGRAVITY_ROOT_CONVERSATION_ID?.trim() || undefined;
  return antigravityIdentity(conversationId, rootId, env);
}

/** The sink must confirm its write before the shared receiver confirms presentation. */
export async function runAntigravityHook(boundary: AntigravityBoundary, input: string, env: NodeJS.ProcessEnv,
  sink: (text: string) => Promise<void>,
): Promise<void> {
  let attempted = false;
  const write = (result: object) => {
    const line = `${JSON.stringify(result)}\n`;
    attempted = true;
    return sink(line);
  };
  try {
    try {
      const identity = eligibleIdentity(boundary, input, env);
      if (identity !== undefined) {
        await presentPendingAtBoundary(identity.owner, context => write(boundary === 'pre-invocation'
          ? { injectSteps: [{ systemMessage: { systemMessage: context } }] }
          : { decision: 'continue', reason: context }), env, AbortSignal.timeout(HOOK_BUDGET_MS), { route: identity.wakeAddress });
      }
    } finally {
      // Once stdout was attempted, even an uncertain write must never be followed by another result.
      if (!attempted) await write({});
    }
  } catch {
    process.stderr.write('square-antigravity-hook: presentation unavailable\n');
  }
}
