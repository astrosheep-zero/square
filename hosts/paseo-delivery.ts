import { renderDeliveryReminder } from './boundary-presentation.js';
import type { DeliveryCard, DeliveryPreflightContext, DeliveryTransport, DeliveryTransportContext, PreflightOutcome, TransportOutcome } from '../ledger/delivery-ledger.js';
import { DeliveryError } from '../packages/agent-delivery/src/index.js';
import { deadline } from '../packages/agent-delivery/src/deadline.js';
import { discoverPaseoAgents, waitForPaseoWakeBoundary } from './paseo-state.js';
import { sendPaseoWake } from './wake-sink.js';

export interface PaseoWakeTransportOptions {
  discover?: typeof discoverPaseoAgents;
  waitForBoundary?: typeof waitForPaseoWakeBoundary;
  sendWake?: typeof sendPaseoWake;
}
// Finish preflight before the ledger deadline even when discovery or the boundary stalls.
const PRESEND_MARGIN_MS = 25;

export class PaseoWakeTransport implements DeliveryTransport {
  readonly kind = 'paseo';
  constructor(private readonly opts: PaseoWakeTransportOptions = {}) {}

  async preflight(address: Readonly<Record<string, string>>, context: DeliveryPreflightContext): Promise<PreflightOutcome> {
    const agentId = address.agentId?.trim();
    const remaining = () => context.deadline - Date.now() - PRESEND_MARGIN_MS;
    const budget = remaining();
    if (!agentId || context.signal.aborted || budget <= 0) return 'not-capable';
    const scope = deadline(budget, context.signal);
    const stopped = () => scope.signal.aborted || remaining() <= 0;
    try {
      const discovery = await scope.wait((this.opts.discover ?? discoverPaseoAgents)(budget, { signal: scope.signal }));
      if (stopped() || discovery.interrupted) return 'not-capable';
      if (discovery.error !== undefined) return 'failed';
      const agent = discovery.agents.find(candidate => candidate.id === agentId);
      if (agent?.status === 'running') return 'not-capable';
      if (agent?.status !== 'idle') return 'failed';
      const ready = await scope.wait((this.opts.waitForBoundary ?? waitForPaseoWakeBoundary)(agent, remaining()));
      return stopped() ? 'not-capable' : ready ? 'ready' : 'failed';
    } catch {
      return stopped() ? 'not-capable' : 'failed';
    } finally {
      scope.close();
    }
  }

  send(card: DeliveryCard, address: Readonly<Record<string, string>>, context: DeliveryTransportContext): Promise<TransportOutcome> {
    return this.sendBatch([card], address, context);
  }
  async sendBatch(cards: readonly DeliveryCard[], address: Readonly<Record<string, string>>, context: DeliveryTransportContext): Promise<TransportOutcome> {
    const agentId = address.agentId?.trim();
    const remaining = () => context.deadline - Date.now();
    if (!agentId || context.signal.aborted || remaining() <= 0) return 'not-capable';
    const prompt = renderDeliveryReminder(cards);
    if (!await context.prepare({ messageId: context.token })) return 'not-capable';
    const timeoutMs = remaining();
    if (context.signal.aborted || timeoutMs <= 0) return 'not-capable';
    try {
      await (this.opts.sendWake ?? sendPaseoWake)({ agentId, prompt, messageId: context.token },
        { timeoutMs, beforeSend: context.beforeSend, signal: context.signal });
      return 'accepted';
    } catch (error) {
      if (context.signal.aborted || remaining() <= 0 || !(error instanceof DeliveryError) || error.maybeDelivered || error.code === 'timeout') return 'unknown';
      return error.code === 'aborted' ? 'not-capable' : 'failed';
    }
  }
}
