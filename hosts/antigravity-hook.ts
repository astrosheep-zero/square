import { presentPendingAtBoundary } from './boundary-presentation.js';
import { antigravityOwner } from './participant-identity.js';
import type { Owner } from '../core/owner.js';

export type AntigravityBoundary = 'pre-invocation' | 'stop';
const HOOK_BUDGET_MS = 2000;

function eligibleOwner(boundary: AntigravityBoundary, text: string): Owner | undefined {
  let input: { conversationId?: unknown; fullyIdle?: unknown; terminationReason?: unknown } | null;
  try { input = JSON.parse(text); } catch { return; }
  if (!input || typeof input !== 'object') return;
  const { conversationId, fullyIdle, terminationReason } = input;
  // The CLI reports NO_TOOL_CALL; the hooks reference calls this model_stop.
  if (boundary === 'stop' && (fullyIdle !== true || (terminationReason !== 'NO_TOOL_CALL' && terminationReason !== 'model_stop'))) return;
  return antigravityOwner(conversationId);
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
      const owner = eligibleOwner(boundary, input);
      if (owner !== undefined) {
        await presentPendingAtBoundary(owner, context => write(boundary === 'pre-invocation'
          ? { injectSteps: [{ systemMessage: { systemMessage: context } }] }
          : { decision: 'continue', reason: context }), env, AbortSignal.timeout(HOOK_BUDGET_MS));
      }
    } finally {
      // Once stdout was attempted, even an uncertain write must never be followed by another result.
      if (!attempted) await write({});
    }
  } catch {
    process.stderr.write('square-antigravity-hook: presentation unavailable\n');
  }
}
