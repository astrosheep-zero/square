import { copyDeliveryKey, type DeliveryKey } from '../core/delivery-key.js';
import type { DeliveryLedger, DeliveryRoute, DeliveryTransport, HandoffResult, PostResult } from '../ledger/delivery-ledger.js';
import { isProducerDispatchRoute } from '../ledger/session-lifecycle.js';
import type { Owner } from '../core/owner.js';
import type { KeiyakuWakeProblem } from './keiyaku-delivery.js';

const DEFAULT_DELIVERY_WAIT_MS = 5000;

/** Native receivers own their effects; producers never target Claude's private helper. */
async function createDefaultDeliveryTransports(observeProblem?: (problem: KeiyakuWakeProblem) => void): Promise<readonly DeliveryTransport[]> {
  const [{ HttpWakeTransport }, { PaseoWakeTransport }, { KeiyakuWakeTransport }] = await Promise.all([
    import('./http-delivery.js'),
    import('./paseo-delivery.js'),
    import('./keiyaku-delivery.js'),
  ]);
  return [new HttpWakeTransport(), new PaseoWakeTransport(), new KeiyakuWakeTransport(observeProblem)];
}

function canDispatch(route: DeliveryRoute, squareDirected: boolean): boolean {
  return isProducerDispatchRoute(route) && (route.kind !== 'keiyaku' || squareDirected);
}

/** Best-effort dispatch for currently eligible cards, including cards restored by release. */
export async function dispatchEligibleCards(ledger: DeliveryLedger, owner: Owner, options: {
  readonly signal?: AbortSignal; readonly track?: (result: HandoffResult) => void;
  readonly transports?: readonly DeliveryTransport[];
} = {}): Promise<void> {
  const signal = options.signal ?? AbortSignal.timeout(DEFAULT_DELIVERY_WAIT_MS);
  const session = await ledger.session(owner, signal);
  if (!session || session.state !== 'attached' || signal.aborted || !session.routes.some(route => canDispatch(route, false))) return;
  const pending = await ledger.pending(owner, { generation: session.generation }, signal);
  for (const card of pending) await dispatchPostedCard(ledger, owner, card.key, { signal, track: options.track, transports: options.transports });
}

/** Post, then best-effort dispatch without consulting producer storage. */
export async function postAndDispatch(ledger: DeliveryLedger, input: { readonly owner: Owner; readonly key: DeliveryKey; readonly text: string; readonly details?: Readonly<Record<string, unknown>> }, options: {
  readonly signal?: AbortSignal; readonly track?: (result: HandoffResult) => void;
  readonly transports?: readonly DeliveryTransport[];
} = {}): Promise<PostResult> {
  const signal = options.signal ?? AbortSignal.timeout(DEFAULT_DELIVERY_WAIT_MS);
  const result = await ledger.post(input, signal);
  if (result.status === 'posted' || result.status === 'duplicate') {
    try { await dispatchEligibleCards(ledger, input.owner, { ...options, signal }); } catch { /* Posting is already committed. */ }
  }
  return result;
}

/** Best-effort dispatch after a card has been posted; never inspect producer storage. */
export async function dispatchPostedCard(ledger: DeliveryLedger, owner: Owner, key: DeliveryKey, options: {
  readonly signal?: AbortSignal;
  readonly track?: (result: HandoffResult) => void;
  readonly transports?: readonly DeliveryTransport[];
  readonly squareDirected?: boolean;
  readonly observeFailure?: boolean;
}): Promise<'failed' | void> {
  key = copyDeliveryKey(key);
  const signal = options.signal ?? AbortSignal.timeout(DEFAULT_DELIVERY_WAIT_MS);
  if (signal.aborted) return;
  const session = await ledger.session(owner, signal);
  if (!session || session.state !== 'attached') return;
  // Native receiver custody belongs to the receiver itself, including for
  // callers that supply transports explicitly to the producer API.
  const routes = session.routes.filter(route => canDispatch(route, options.squareDirected === true));
  if (!routes.length) return;
  // A receiver-owned route, an interrupted attempt, or an unfenced route cannot prove failure.
  let conclusive = options.observeFailure === true && routes.length === session.routes.length;
  const observation: { problem?: KeiyakuWakeProblem } | undefined = options.observeFailure ? {} : undefined;
  const transports = options.transports ?? await createDefaultDeliveryTransports(observation
    ? problem => { observation.problem = problem; } : undefined);
  for (const route of routes) {
    if (signal.aborted) return;
    const transport = transports.find(candidate => candidate.kind === route.kind);
    if (!transport) { conclusive = false; continue; }
    const result = await ledger.dispatchHandoff(owner, key, transport, { generation: session.generation, timeoutMs: DEFAULT_DELIVERY_WAIT_MS, signal });
    options.track?.(result);
    const problem = route.kind === 'keiyaku' ? observation?.problem : undefined;
    if (result.outcome === 'accepted') {
      // The Tell was admitted even though the wake failed. Never try a fallback after custody.
      conclusive = result.persistence === 'recorded' && problem === 'undelivered';
      break;
    }
    if (result.outcome === 'presented' || result.outcome === 'unknown') return;
    if (conclusive) conclusive = result.persistence === 'recorded' && (result.outcome === 'failed'
      || result.outcome === 'not-capable' && problem === 'unavailable');
  }
  if (!conclusive || signal.aborted) return;
  const current = await ledger.session(owner, signal).catch(() => undefined);
  if (!signal.aborted && current?.state === 'attached' && current.generation === session.generation
    && JSON.stringify(current.routes) === JSON.stringify(session.routes)) return 'failed';
}
