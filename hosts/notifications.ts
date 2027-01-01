import { copyDeliveryKey, type DeliveryKey } from '../core/delivery-key.js';
import type { DeliveryLedger, DeliveryRoute, DeliverySession, DeliveryTransport, HandoffResult, PostResult } from '../ledger/delivery-ledger.js';
import { isProducerDispatchRoute } from '../ledger/session-lifecycle.js';
import type { Owner } from '../core/owner.js';
import { KeiyakuWakeTransport, type KeiyakuWakeProblem } from './keiyaku-delivery.js';
import { BOUNDARY_CONTEXT_MAX, deliveryFrameOverhead, renderedDeliveryCardLength } from './boundary-presentation.js';

const DEFAULT_DELIVERY_WAIT_MS = 5000;
const BATCH_BUDGET = { budgetChars: BOUNDARY_CONTEXT_MAX - deliveryFrameOverhead(), measureCard: renderedDeliveryCardLength };

interface DispatchOptions {
  readonly signal?: AbortSignal;
  readonly track?: (result: HandoffResult) => void;
  readonly transports?: readonly DeliveryTransport[];
}
interface PostedCardOptions extends DispatchOptions {
  readonly squareDirected?: boolean;
  readonly observeFailure?: boolean;
  readonly sweep?: DeliverySession;
}

// A fresh attachment snapshot identifies each owner’s flush; the host owns its dispatch state.
const postedSweeps = new WeakMap<DeliverySession, { stopped: Set<string>; transports?: Promise<readonly DeliveryTransport[]> }>();

/** Native receivers own their effects; producers never target Claude's private helper. */
async function createDefaultDeliveryTransports(): Promise<readonly DeliveryTransport[]> {
  const [{ HttpWakeTransport }, { PaseoWakeTransport }] = await Promise.all([
    import('./http-delivery.js'), import('./paseo-delivery.js'),
  ]);
  return [new HttpWakeTransport(), new PaseoWakeTransport(), new KeiyakuWakeTransport()];
}

function canDispatch(route: DeliveryRoute, squareDirected: boolean): boolean {
  return isProducerDispatchRoute(route) && (route.kind !== 'keiyaku' || squareDirected);
}

function tookCustody({ outcome }: HandoffResult): boolean {
  return outcome === 'accepted' || outcome === 'presented' || outcome === 'unknown';
}

function stopBatch({ outcome }: HandoffResult): boolean {
  return outcome === 'failed' || outcome === 'accepted' || outcome === 'not-capable' || outcome === 'unknown';
}

/** Best-effort dispatch for currently eligible cards, including cards restored by release. */
export async function dispatchEligibleCards(ledger: DeliveryLedger, owner: Owner, options: DispatchOptions = {}): Promise<void> {
  const signal = options.signal ?? AbortSignal.timeout(DEFAULT_DELIVERY_WAIT_MS);
  const session = await ledger.session(owner, signal);
  if (!session || session.state !== 'attached' || signal.aborted) return;
  const routes = session.routes.filter(route => canDispatch(route, false));
  if (!routes.length) return;
  const handoff = { generation: session.generation, timeoutMs: DEFAULT_DELIVERY_WAIT_MS, signal };
  let remaining = await ledger.pending(owner, handoff, signal);
  if (!remaining.length || signal.aborted) return;
  const transports = options.transports ?? await createDefaultDeliveryTransports();
  for (const route of routes) {
    if (!remaining.length || signal.aborted) return;
    const transport = transports.find(candidate => candidate.kind === route.kind);
    if (!transport) continue;
    if (!transport.sendBatch) {
      const next = [];
      for (const card of remaining) {
        if (signal.aborted) return;
        const result = await ledger.dispatchHandoff(owner, card.key, transport, handoff);
        options.track?.(result);
        if (!tookCustody(result)) next.push(card);
      }
      remaining = next;
      continue;
    }
    while (remaining.length && !signal.aborted) {
      // A later route cannot take cards that arrived while a higher-priority route was awaiting I/O.
      const candidateSeqs = new Set(remaining.map(card => card.seq));
      const result = await ledger.dispatchHandoffBatch(owner, transport, { ...handoff, ...BATCH_BUDGET, candidateSeqs });
      options.track?.(result);
      const acquired = tookCustody(result) ? result.claimedSeqs : undefined;
      if (!acquired?.length) break;
      const claimed = new Set(acquired);
      remaining = remaining.filter(card => !claimed.has(card.seq));
      // Only successful presentation can make progress without stopping this batch route.
      if (result.outcome !== 'presented') break;
    }
  }
}

/** Post, then best-effort dispatch without consulting producer storage. */
export async function postAndDispatch(ledger: DeliveryLedger, input: { readonly owner: Owner; readonly key: DeliveryKey; readonly text: string; readonly details?: Readonly<Record<string, unknown>> }, options: DispatchOptions = {}): Promise<PostResult> {
  const signal = options.signal ?? AbortSignal.timeout(DEFAULT_DELIVERY_WAIT_MS);
  const result = await ledger.post(input, signal);
  if (result.status === 'posted' || result.status === 'duplicate') {
    try { await dispatchEligibleCards(ledger, input.owner, { ...options, signal }); } catch { /* Posting is already committed. */ }
  }
  return result;
}

/** Best-effort dispatch after a card has been posted; never inspect producer storage. */
export async function dispatchPostedCard(ledger: DeliveryLedger, owner: Owner, key: DeliveryKey, options: PostedCardOptions): Promise<'failed' | void> {
  key = copyDeliveryKey(key);
  const { sweep: scope } = options, signal = options.signal ?? AbortSignal.timeout(DEFAULT_DELIVERY_WAIT_MS);
  if (signal.aborted) return;
  const session = await ledger.session(owner, signal);
  if (!session || session.state !== 'attached' || (scope && (scope.owner !== owner || scope.generation !== session.generation))) return;
  // Native receiver custody belongs to the receiver, including when callers supply transports.
  const routes = session.routes.filter(route => canDispatch(route, options.squareDirected === true));
  if (!routes.length) return;
  // A receiver-owned route, an interrupted attempt, or an unfenced route cannot prove failure.
  let conclusive = options.observeFailure === true && routes.length === session.routes.length;
  let sweep = scope && postedSweeps.get(scope);
  if (scope && !sweep) postedSweeps.set(scope, sweep = { stopped: new Set() });
  const transports = options.transports ?? await (sweep ? sweep.transports ??= createDefaultDeliveryTransports() : createDefaultDeliveryTransports());
  // Other cards may qualify for a higher-priority producer route this card cannot use.
  const firstProducerKind = session.routes.find(isProducerDispatchRoute)?.kind;
  const handoff = { generation: session.generation, timeoutMs: DEFAULT_DELIVERY_WAIT_MS, signal };
  for (const route of routes) {
    if (signal.aborted) return;
    const transport = transports.find(candidate => candidate.kind === route.kind);
    if (!transport || sweep?.stopped.has(route.kind)) { conclusive = false; continue; }
    const batchRoute = transport.sendBatch !== undefined;
    let problem: KeiyakuWakeProblem | undefined;
    const single = options.observeFailure && transport instanceof KeiyakuWakeTransport
      ? { kind: transport.kind, send: (...args: Parameters<DeliveryTransport['send']>) => transport.send(...args, value => { problem = value; }) }
      : transport;
    const result = batchRoute && route.kind === firstProducerKind
      ? await ledger.dispatchHandoffBatch(owner, transport, { ...handoff, ...BATCH_BUDGET, requireKey: key })
      : await ledger.dispatchHandoff(owner, key, single, handoff);
    options.track?.(result);
    if (batchRoute && stopBatch(result)) sweep?.stopped.add(route.kind);
    if ('requiredKeyClaimed' in result && result.requiredKeyClaimed === false) { conclusive = false; continue; }
    if (result.outcome === 'accepted') {
      // A Tell can be admitted even when its wake failed. Never try a fallback after custody.
      conclusive = result.persistence === 'recorded' && problem === 'undelivered';
      break;
    }
    if (tookCustody(result)) return;
    if (conclusive) conclusive = result.persistence === 'recorded' && (result.outcome === 'failed'
      || result.outcome === 'not-capable' && problem === 'unavailable');
  }
  if (!conclusive || signal.aborted) return;
  const current = await ledger.session(owner, signal).catch(() => undefined);
  if (!signal.aborted && current?.state === 'attached' && current.generation === session.generation
    && JSON.stringify(current.routes) === JSON.stringify(session.routes)) return 'failed';
}
