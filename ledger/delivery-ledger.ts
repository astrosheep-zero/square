import os from 'node:os';
import path from 'node:path';
import { validateOwner, type Owner } from '../core/neutral.js';
import { observeFileMetadata, type VersionObserver } from '../storage/file-changes.js';
import { LedgerStore } from './delivery-ledger-sqlite.js';
import type { DeliveryAttempt, DeliveryCard, DeliveryCorrelation, DeliveryHandoffRef, DeliveryHealth, DeliveryOutcome, DeliveryReceipt, DeliveryRoute, DeliverySession, PostResult, SuppressionResult, DeliverySuppression } from './delivery-ledger-sqlite.js';
export { migrateDeliveryLedger } from './delivery-ledger-sqlite.js';
export type { DeliveryRoute, DeliverySession, DeliveryCard, DeliveryCorrelation, DeliveryHandoffRef, DeliveryOutcome, DeliveryAttempt, DeliveryReceipt,
  PostResult, SuppressionResult, DeliverySuppression, DeliveryHealth, MigrateDeliveryLedgerInput, MigrateDeliveryLedgerResult } from './delivery-ledger-sqlite.js';
import { copyDeliveryKey, deliveryKeyEqual, type DeliveryKey } from '../core/delivery-key.js';
export { copyDeliveryKey, encodeDeliveryKey, deliveryKeyEqual, deliveryKeyPrefix, type DeliveryKey } from '../core/delivery-key.js';
import { redactCurrentDiagnostic } from '../core/diagnostic-redaction.js';
import { muteDeadline } from '../core/time.js';

export type PresentationOutcome = 'presented' | 'failed' | 'unknown' | 'released';
export interface PresentationClaim {
  readonly cards: readonly DeliveryCard[];
  readonly attempts: readonly DeliveryAttempt[];
  /** Recheck immediately before handing text to the external receiver. */
  current(signal?: AbortSignal): Promise<boolean>;
  /** Captured custody survives attachment rotation; errors propagate without a false receipt. */
  settle(outcome: PresentationOutcome): Promise<boolean>;
}
export interface DeliveryPreflightContext {
  readonly deadline: number;
  readonly signal: AbortSignal;
}
export interface DeliveryTransportContext extends DeliveryPreflightContext {
  readonly token: string;
  prepare(correlation: DeliveryCorrelation): Promise<boolean>;
  /** Adapters with awaits before I/O recheck here, then check signal/deadline synchronously. */
  beforeSend(): Promise<boolean>;
}
export type PreflightOutcome = 'ready' | 'not-capable' | 'failed';
export type TransportOutcome = 'accepted' | 'presented' | 'failed' | 'unknown' | 'not-capable';
export interface DeliveryTransport {
  readonly kind: string;
  /** Checks readiness without starting an external delivery effect or taking card custody. */
  preflight?(address: Readonly<Record<string, string>>, context: DeliveryPreflightContext): Promise<PreflightOutcome>;
  send(card: DeliveryCard, address: Readonly<Record<string, string>>, context: DeliveryTransportContext): Promise<TransportOutcome>;
  sendBatch?(cards: readonly DeliveryCard[], address: Readonly<Record<string, string>>, context: DeliveryTransportContext): Promise<TransportOutcome>;
}
export interface LateHandoffSettlement {
  readonly outcome: TransportOutcome | 'released';
  readonly persistence:
    | { readonly status: 'recorded' | 'not-recorded' }
    | { readonly status: 'error'; readonly error: unknown };
}
export interface HandoffResult {
  readonly outcome: TransportOutcome | 'released' | 'not-invoked';
  readonly token?: string;
  readonly persistence?: 'recorded' | 'not-recorded';
  /** Interrupted effects may complete later; this handle never rejects and may stay pending. */
  readonly lateSettlement?: Promise<LateHandoffSettlement>;
}
export interface HandoffBatchResult extends HandoffResult {
  /** The FIFO prefix claimed by this dispatch, if a claim was made. */
  readonly claimedSeqs?: readonly number[];
  /** When requireKey is supplied and a batch claimed, whether that key fit in the FIFO prefix. */
  readonly requiredKeyClaimed?: boolean;
}
interface HandoffOptions {
  readonly generation: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}
interface HandoffClaim {
  readonly cards: readonly DeliveryCard[];
  readonly attempts: readonly DeliveryAttempt[];
  readonly route: DeliveryRoute;
}

function nonempty(value: string): void {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('Expected a nonempty string');
}
function positive(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError('Expected a positive safe integer');
}
function routes(value: readonly DeliveryRoute[]): void {
  if (!Array.isArray(value)) throw new TypeError('Expected routes');
  const kinds = new Set<string>();
  for (const route of value) {
    nonempty(route.kind);
    if (kinds.has(route.kind)) throw new TypeError('Duplicate route kind');
    kinds.add(route.kind);
    if (route.address === null || typeof route.address !== 'object' || Array.isArray(route.address)
      || !Object.values(route.address).every(item => typeof item === 'string')) throw new TypeError('Expected string address fields');
    if (Object.keys(route).some(key => key !== 'kind' && key !== 'address')) throw new TypeError('Unexpected route field');
  }
}
function correlation(value: DeliveryCorrelation): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !Object.entries(value).every(([key, item]) => ['token', 'messageId', 'payloadHash'].includes(key) && typeof item === 'string'))
    throw new TypeError('Invalid correlation');
}

/** Shared by host and producer callers; an explicit delivery override always wins. */
export function deliveryLedgerLocation(env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string {
  return env.SQUARE_DELIVERY ?? path.join(homeDir, '.square', 'delivery.v5.sqlite');
}

/** One user-owned ledger; producers supply finished text and callers choose routes. */
export class DeliveryLedger {
  private readonly settlements = new Set<Promise<unknown>>();
  private retired = false;
  private constructor(private readonly store: LedgerStore, private readonly leaseMs: number, private readonly clock: () => number) {}
  static async open(options: { readonly location?: string; readonly clock?: () => number; readonly leaseMs?: number; readonly signal?: AbortSignal; readonly readOnly?: boolean } = {}): Promise<DeliveryLedger> {
    const location = options.location ?? deliveryLedgerLocation();
    if (!path.isAbsolute(location)) throw new TypeError('Delivery location must be absolute');
    const leaseMs = options.leaseMs ?? 30_000, clock = options.clock ?? Date.now;
    positive(leaseMs);
    return new DeliveryLedger(await LedgerStore.open(location, clock, options.signal, options.readOnly === true), leaseMs, clock);
  }
  close(): Promise<void> {
    this.retired = true;
    this.store.retire();
    return this.settlements.size ? Promise.resolve() : this.store.close();
  }
  private retainSettlement(handle: Promise<unknown>): void {
    this.settlements.add(handle);
    void handle.then(() => {
      this.settlements.delete(handle);
      if (this.retired && !this.settlements.size)
        void this.store.close().catch(() => this.diagnose('delivery-ledger-deferred-close-error'));
    });
  }
  private diagnose(event: string, token?: string, persistence?: string): void {
    try {
      const diagnostic = redactCurrentDiagnostic({ event, token, persistence });
      try { console.warn(diagnostic); }
      catch { process.stderr.write(`${JSON.stringify(diagnostic)}\n`); }
    } catch { /* Diagnostics cannot prevent resource retirement. */ }
  }
  attach(input: { readonly owner: Owner; readonly expectedGeneration: string | null; readonly routes: readonly DeliveryRoute[] }, signal?: AbortSignal): Promise<DeliverySession | false> {
    validateOwner(input.owner); routes(input.routes);
    if (input.expectedGeneration !== null) nonempty(input.expectedGeneration);
    return this.store.attach(input, signal);
  }
  updateRoutes(input: { readonly owner: Owner; readonly generation: string; readonly routes: readonly DeliveryRoute[] }, signal?: AbortSignal): Promise<boolean> {
    validateOwner(input.owner); nonempty(input.generation); routes(input.routes);
    return this.store.updateRoutes(input, signal);
  }
  detach(input: { readonly owner: Owner; readonly generation: string }, signal?: AbortSignal): Promise<boolean> { return this.lifecycle(input, 'detached', signal); }
  markDeleted(input: { readonly owner: Owner; readonly generation: string }, signal?: AbortSignal): Promise<boolean> { return this.lifecycle(input, 'deleted', signal); }
  private lifecycle(input: { readonly owner: Owner; readonly generation: string }, state: 'detached' | 'deleted', signal?: AbortSignal): Promise<boolean> {
    validateOwner(input.owner); nonempty(input.generation);
    return this.store.lifecycle(input, state, signal);
  }
  session(owner: Owner, signal?: AbortSignal): Promise<DeliverySession | undefined> { validateOwner(owner); return this.store.session(owner, signal); }
  sessions(signal?: AbortSignal): Promise<readonly DeliverySession[]> { return this.store.sessions(signal); }
  /** Owner-scoped outbox identities in canonical key order. */
  cards(options: { readonly owner: Owner; readonly keyPrefix: DeliveryKey }, signal?: AbortSignal): Promise<readonly { readonly owner: Owner; readonly key: DeliveryKey }[]> {
    validateOwner(options.owner);
    return this.store.cards({ ...options, keyPrefix: copyDeliveryKey(options.keyPrefix, true) }, signal);
  }
  pending(owner: Owner, options: { readonly generation: string }, signal?: AbortSignal): Promise<readonly DeliveryCard[]> {
    validateOwner(owner); nonempty(options.generation); return this.store.pendingCards(owner, options.generation, signal);
  }
  handoffs(owner: Owner, options: { readonly generation: string }, signal?: AbortSignal): Promise<readonly DeliveryAttempt[]> {
    validateOwner(owner); nonempty(options.generation); return this.store.handoffs(owner, options.generation, signal);
  }
  post(input: { readonly owner: Owner; readonly key: DeliveryKey; readonly text: string; readonly details?: Readonly<Record<string, unknown>> }, signal?: AbortSignal): Promise<PostResult> {
    validateOwner(input.owner);
    const key = copyDeliveryKey(input.key);
    if (typeof input.text !== 'string') throw new TypeError('Expected card text');
    return this.store.post({ ...input, key }, signal);
  }
  suppress(input: { readonly owner: Owner; readonly key: DeliveryKey; readonly scope: 'exact' | 'prefix'; readonly expiresAt?: number }, signal?: AbortSignal): Promise<SuppressionResult> {
    validateOwner(input.owner);
    const key = copyDeliveryKey(input.key, input.scope === 'prefix');
    if (!['exact', 'prefix'].includes(input.scope) || input.expiresAt !== undefined && !Number.isFinite(input.expiresAt)) throw new TypeError('Invalid suppression');
    return this.store.suppress({ ...input, key }, signal);
  }
  /** Permanently withdraw exact card keys in one transaction; captured custody survives. */
  suppressExact(owner: Owner, keys: readonly DeliveryKey[], signal?: AbortSignal): Promise<void> {
    validateOwner(owner);
    return this.store.suppressExact(owner, keys.map(key => copyDeliveryKey(key)), signal);
  }
  setSuppression(input: { readonly owner: Owner | null; readonly id: string; readonly key: DeliveryKey; readonly scope: 'exact' | 'prefix'; readonly expiresAt: number }, signal?: AbortSignal): Promise<SuppressionResult> {
    if (input.owner !== null) validateOwner(input.owner);
    nonempty(input.id);
    const key = copyDeliveryKey(input.key, input.scope === 'prefix');
    if (!['exact', 'prefix'].includes(input.scope) || !Number.isFinite(input.expiresAt)
      || (input.owner === null ? input.id !== 'ledger-mute' || input.scope !== 'prefix' || key.length !== 0 : input.id === 'ledger-mute'))
      throw new TypeError('Invalid named suppression');
    return this.store.setSuppression({ ...input, key }, signal);
  }
  suppression(input: { readonly owner: Owner | null; readonly id: string }, signal?: AbortSignal): Promise<DeliverySuppression | undefined> {
    if (input.owner !== null) validateOwner(input.owner);
    nonempty(input.id);
    return this.store.suppression(input, signal);
  }
  renewSuppression(input: { readonly owner: Owner | null; readonly id: string; readonly expiresAt: number }, signal?: AbortSignal): Promise<boolean> {
    if (input.owner !== null) validateOwner(input.owner);
    nonempty(input.id);
    if (!Number.isFinite(input.expiresAt)) throw new TypeError('Expected finite suppression expiry');
    return this.store.renewSuppression(input, signal);
  }
  releaseSuppression(input: { readonly owner: Owner | null; readonly id: string }, signal?: AbortSignal): Promise<boolean> {
    if (input.owner !== null) validateOwner(input.owner);
    nonempty(input.id); return this.store.releaseSuppression(input, signal);
  }
  /** One named all-owner hold; no producer or seat layer is released. */
  async mute(options: { readonly durationMs: number }, signal?: AbortSignal): Promise<{ readonly mutedUntil: number | null }> {
    const expiresAt = muteDeadline(this.clock(), options?.durationMs);
    await this.store.setSuppression({ owner: null, id: 'ledger-mute', key: [], scope: 'prefix', expiresAt }, signal);
    return { mutedUntil: expiresAt };
  }
  /** Idempotent release of only the all-owner hold; it never dispatches. */
  async unmute(signal?: AbortSignal): Promise<{ readonly mutedUntil: number | null }> {
    await this.store.releaseSuppression({ owner: null, id: 'ledger-mute' }, signal);
    return { mutedUntil: null };
  }
  async mutedUntil(signal?: AbortSignal): Promise<number | null> {
    return (await this.store.suppression({ owner: null, id: 'ledger-mute' }, signal))?.expiresAt ?? null;
  }
  cancel(input: { readonly owner: Owner; readonly generation: string }, signal?: AbortSignal): Promise<boolean> {
    validateOwner(input.owner); nonempty(input.generation); return this.store.cancel(input, signal);
  }
  receipts(owner: Owner, options: { readonly afterSeq?: number; readonly keys?: readonly DeliveryKey[]; readonly since?: number } = {}, signal?: AbortSignal): Promise<readonly DeliveryReceipt[]> {
    validateOwner(owner);
    if (options.afterSeq !== undefined && (!Number.isSafeInteger(options.afterSeq) || options.afterSeq < 0)) throw new RangeError('Expected a nonnegative safe receipt sequence');
    const keys = options.keys?.map(key => copyDeliveryKey(key));
    if (options.since !== undefined && !Number.isFinite(options.since)) throw new TypeError('Expected finite receipt time');
    return this.store.receipts(owner, { ...options, keys }, signal);
  }
  async claimPresentation(owner: Owner, options: {
    readonly generation: string; readonly budgetChars: number; readonly signal?: AbortSignal;
    /** Synchronous presentation length, excluding any separators and batch framing. */
    readonly measureCard?: (card: DeliveryCard) => number;
  }): Promise<PresentationClaim | undefined> {
    validateOwner(owner); nonempty(options.generation); positive(options.budgetChars);
    const { measureCard } = options;
    if (measureCard !== undefined && typeof measureCard !== 'function') throw new TypeError('Expected a card measurement function');
    if (options.signal?.aborted) return undefined;
    const claim = await this.store.claimPresentation(owner, options.generation, options.budgetChars, this.leaseMs, measureCard, options.signal);
    if (!claim) return undefined;
    const tokens = claim.attempts.map(attempt => attempt.token);
    return { ...claim,
      current: signal => this.store.current(tokens, signal ?? options.signal),
      settle: outcome => {
        if (!['presented', 'failed', 'unknown', 'released'].includes(outcome)) throw new TypeError('Invalid presentation outcome');
        return this.store.settle(tokens, outcome, AbortSignal.timeout(5000));
      },
    };
  }
  /** Resolve the original prepared handoff, including its stored route kind. */
  handoff(token: string, signal?: AbortSignal): Promise<DeliveryHandoffRef | undefined> {
    nonempty(token); return this.store.handoff(token, signal);
  }
  guardHandoff(ref: DeliveryHandoffRef, signal?: AbortSignal): Promise<boolean> { return this.store.guardHandoff(ref, signal); }
  acceptHandoff(ref: DeliveryHandoffRef, signal?: AbortSignal): Promise<boolean> { return this.store.acceptHandoff(ref, signal); }
  /** Confirms the exact existing external effect; never sends or returns text. */
  observePresentation(handoff: string | DeliveryHandoffRef, options?: { readonly requireCurrent?: boolean }, signal?: AbortSignal): Promise<boolean> {
    if (typeof handoff === 'string') nonempty(handoff);
    return this.store.observePresentation(handoff, options, signal);
  }
  health(owner?: Owner, signal?: AbortSignal): Promise<DeliveryHealth> {
    if (owner !== undefined) validateOwner(owner);
    return this.store.health(owner, signal);
  }
  /** Subscribe first; read the returned version, inspect state, then await changed(version,...). */
  observe(owner: Owner): Promise<VersionObserver<string>> {
    validateOwner(owner); return observeFileMetadata(this.store.location);
  }
  async dispatchHandoff(owner: Owner, key: DeliveryKey, transport: DeliveryTransport, options: HandoffOptions): Promise<HandoffResult> {
    validateOwner(owner); key = copyDeliveryKey(key); nonempty(options.generation); positive(options.timeoutMs);
    if (options.signal?.aborted) return { outcome: 'not-invoked' };
    const selection = { ...options, requireKey: key };
    return this.runHandoff(owner, transport, selection,
      (kind, leaseMs, signal, address) => this.store.claimHandoff(owner, key, options.generation, kind, leaseMs, signal, address),
      (cards, address, context) => transport.send(cards[0], address, context));
  }
  async dispatchHandoffBatch(owner: Owner, transport: DeliveryTransport, options: HandoffOptions & {
    readonly budgetChars: number;
    readonly requireKey?: DeliveryKey;
    /** Restricts the FIFO selection to a previously evaluated set of card sequences. */
    readonly candidateSeqs?: ReadonlySet<number>;
    /** Synchronous card length, excluding any separators and batch framing. */
    readonly measureCard?: (card: DeliveryCard) => number;
  }): Promise<HandoffBatchResult> {
    validateOwner(owner); nonempty(options.generation); positive(options.timeoutMs); positive(options.budgetChars);
    const { measureCard } = options;
    if (measureCard !== undefined && typeof measureCard !== 'function') throw new TypeError('Expected a card measurement function');
    const requireKey = options.requireKey === undefined ? undefined : copyDeliveryKey(options.requireKey);
    const candidateSeqs = options.candidateSeqs === undefined ? undefined : new Set(options.candidateSeqs);
    if (candidateSeqs) for (const seq of candidateSeqs) positive(seq);
    if (options.signal?.aborted || !transport.sendBatch) return { outcome: 'not-invoked' };
    const selection = { ...options, requireKey, candidateSeqs };
    return this.runHandoff(owner, transport, selection,
      (kind, leaseMs, signal, address) => this.store.claimHandoffBatch(owner, kind, leaseMs, selection, signal, address),
      transport.sendBatch.bind(transport), true);
  }
  private async runHandoff(owner: Owner, transport: DeliveryTransport, options: HandoffOptions & {
    readonly requireKey?: DeliveryKey; readonly candidateSeqs?: ReadonlySet<number>;
  }, acquire: (kind: string, leaseMs: number, signal: AbortSignal, address?: DeliveryRoute['address']) => Promise<HandoffClaim | undefined>,
  send: NonNullable<DeliveryTransport['sendBatch']>, batch = false): Promise<HandoffBatchResult> {
    const kind = transport.kind;
    nonempty(kind);
    const lifetime = Promise.withResolvers<void>();
    // One deadline includes acquisition, validation, preparation and the external effect.
    const deadline = Date.now() + options.timeoutMs;
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(new Error('Delivery deadline elapsed')), options.timeoutMs);
    const { requireKey } = options;
    const { promise: aborted, resolve: finishAbort } = Promise.withResolvers<void>();
    const onAbort = () => finishAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    try {
      let address: DeliveryRoute['address'] | undefined;
      if (transport.preflight) {
        const readRoute = (expected?: DeliveryRoute['address']) => this.store.preflightRoute(owner, kind, options, signal, expected);
        const notCapable = { outcome: 'not-capable' as const };
        try {
          const route = await readRoute();
          if (!route || this.retired) return { outcome: 'not-invoked' };
          if (signal.aborted || Date.now() >= deadline) return notCapable;
          address = Object.freeze(route.address);
          const readiness = await Promise.race([transport.preflight(address, { deadline, signal }), aborted.then(() => 'not-capable' as const)]);
          if (this.retired) return { outcome: 'not-invoked' };
          if (signal.aborted || Date.now() >= deadline || readiness === 'not-capable') return notCapable;
          if (readiness === 'failed') {
            // Prove the failure still belongs to this route and candidate, without claiming either.
            const current = await readRoute(address);
            if (signal.aborted || Date.now() >= deadline) return notCapable;
            return current ? { outcome: 'failed', persistence: 'recorded' } : { outcome: 'not-invoked' };
          }
          if (readiness !== 'ready') throw new TypeError('Invalid preflight outcome');
        } catch (error) {
          if (this.retired) return { outcome: 'not-invoked' };
          if (signal.aborted && error === signal.reason) return notCapable;
          throw error;
        }
      }
      this.retainSettlement(lifetime.promise);
      let claim;
      try {
        claim = await acquire(kind, Math.max(this.leaseMs, options.timeoutMs), signal, address);
      } catch (error) {
        if (signal.aborted && error === signal.reason) return { outcome: 'not-invoked' };
        throw error;
      }
      if (!claim) return { outcome: 'not-invoked' };
      const tokens = claim.attempts.map(attempt => attempt.token), token = tokens[0];
      const membership = !batch ? {} : {
        claimedSeqs: claim.cards.map(card => card.seq),
        ...(requireKey === undefined ? {} : { requiredKeyClaimed: claim.cards.some(card => deliveryKeyEqual(card.key, requireKey)) }),
      };
      let persistenceFailure: { error: unknown } | undefined;
      const persist = async <T>(operation: Promise<T>): Promise<T> => {
        try { return await operation; }
        catch (error) { if (!signal.aborted || error !== signal.reason) persistenceFailure = { error }; throw error; }
      };
      const current = () => persist(this.store.current(tokens, signal, claim.route));
      const finish = async (outcome: TransportOutcome | 'released') => {
        if (!['accepted', 'presented', 'failed', 'unknown', 'not-capable', 'released'].includes(outcome)) throw new TypeError('Invalid transport outcome');
        const recorded = await this.store.settle(tokens, outcome === 'not-capable' ? 'released' : outcome, AbortSignal.timeout(5000));
        return { outcome, token, persistence: recorded ? 'recorded' as const : 'not-recorded' as const, ...membership };
      };
      let eligible: boolean;
      try { eligible = await current(); }
      catch (error) {
        const released = await finish('released');
        if (signal.aborted && error === signal.reason) return released;
        throw error;
      }
      if (this.retired || !eligible || signal.aborted || Date.now() >= deadline) return await finish('released');
      // No await separates the final fence from invocation. Adapters fence their own awaits.
      const effect = (async () => send(claim.cards, claim.route.address, { token, deadline, signal,
        beforeSend: current,
        prepare: value => {
          correlation(value);
          return persist(this.store.prepare(tokens, batch ? { ...value, messageId: token } : value, signal));
        },
      }))().catch(() => 'unknown' as const);
      const first = await Promise.race([
        effect.then(outcome => ({ outcome, interrupted: false as const })),
        aborted.then(() => ({ outcome: 'unknown' as const, interrupted: true as const })),
      ]);
      if (!first.interrupted) {
        const result = await finish(first.outcome);
        if (persistenceFailure) throw persistenceFailure.error;
        return result;
      }
      // Register the effect followup even if the initial unknown write fails. Its
      // captured connection survives caller close; no new send authority is granted.
      const unknown = finish('unknown');
      let unknownRecorded = false;
      const initial = unknown.then(result => { unknownRecorded = result.persistence === 'recorded'; return result; });
      const lateSettlement: Promise<LateHandoffSettlement> = initial.catch(() => undefined).then(async () => {
        const outcome = await effect;
        try {
          // A late negative cannot release an interrupted effect whose unknown
          // evidence failed to persist. Keep conservative custody in that case.
          const negative = ['failed', 'not-capable', 'released'].includes(outcome);
          const result = await finish(!unknownRecorded && negative ? 'unknown' : outcome);
          return { outcome, persistence: { status: !unknownRecorded && negative ? 'not-recorded' : result.persistence } };
        } catch (error) { return { outcome, persistence: { status: 'error', error } }; }
      });
      // The ledger owns retention on rejection too: callers cannot track a result
      // they never received. Surface the original error while retaining late evidence.
      this.retainSettlement(lateSettlement);
      try {
        const result = await initial;
        if (persistenceFailure) throw persistenceFailure.error;
        return { ...result, lateSettlement };
      } catch (error) {
        void lateSettlement.then(result => {
          if (result.persistence.status !== 'recorded') this.diagnose('delivery-late-settlement', token, result.persistence.status);
        });
        throw error;
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      lifetime.resolve();
    }
  }
}
