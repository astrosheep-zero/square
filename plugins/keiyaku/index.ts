import { stat } from 'node:fs/promises';
import type { KeiyakuPlugin, PluginInstance, PluginSignalMap } from '@astrosheep/keiyaku/plugin';
import { harnessOwner, requireOwner, type Owner } from '../../api/square-api.js';
import { akumaDeliveryOwner } from '../../core/owner.js';
import { loadKeiyaku } from '../../hosts/keiyaku-delivery.js';
import { postAndDispatch, dispatchEligibleCards } from '../../hosts/notifications.js';
import { DeliveryLedger, deliveryLedgerLocation, type HandoffResult } from '../../ledger/delivery-ledger.js';
import type { CardPresentation } from '../paseo/shared/card-presentation.js';

const TURN_HISTORY = /^turn\/[1-9]\d*$/u;
const WAIT_TTL_MS = 5 * 60_000;
const WAIT_RENEW_MS = 2 * 60_000;

async function retireDeliveryOwner(world: string, akuId: string, location: string, signal?: AbortSignal): Promise<void> {
  const owner = akumaDeliveryOwner({ world, akuId });
  try {
    await stat(location);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  signal?.throwIfAborted();
  const ledger = await DeliveryLedger.open({ location, ...(signal === undefined ? {} : { signal }) });
  try {
    const session = await ledger.session(owner, signal);
    if (session !== undefined && session.state !== 'deleted') {
      signal?.throwIfAborted();
      await ledger.markDeleted({ owner, generation: session.generation }, signal);
    }
  } finally {
    await ledger.close();
  }
}

function localOwner(environment: NodeJS.ProcessEnv): Owner | undefined {
  const explicit = environment.KEIYAKU_INITIATOR?.trim();
  if (explicit) return requireOwner(explicit);
  if (environment.CLAUDE_CODE_CHILD_SESSION === '1' && !environment.CLAUDE_CODE_SESSION_ID?.trim()) return undefined;
  const coordinates = [
    ['CLAUDE_CODE_SESSION_ID', 'claude-code'],
    ['CODEX_THREAD_ID', 'codex'],
    ['OPENCODE_SESSION_ID', 'opencode'],
    ['PI_SESSION_ID', 'pi'],
    ['ANTIGRAVITY_CONVERSATION_ID', 'antigravity'],
  ].flatMap(([variable, channel]) => {
    const session = environment[variable!]?.trim();
    return session ? [{ channel: channel!, session }] : [];
  });
  if (coordinates.length > 1) return undefined;
  const paseo = environment.PASEO_AGENT_ID?.trim();
  const coordinate = coordinates[0] ?? (paseo ? { channel: 'paseo', session: paseo } : undefined);
  return coordinate === undefined ? undefined : harnessOwner(coordinate);
}

/** Bound an operation without abandoning the connection its late work still owns. */
async function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** An invoked external effect may settle after the bounded handler has retired. */
function ledgerLifetime(ledger: DeliveryLedger) {
  const pending = new Set<Promise<unknown>>();
  let retired = false;
  let closing: Promise<void> | undefined;
  const closeOnce = () => (closing ??= ledger.close());
  const own = <T>(work: Promise<T>): Promise<T> => {
    pending.add(work);
    const settled = () => {
      pending.delete(work);
      if (retired && pending.size === 0) void closeOnce().catch(console.error);
    };
    void work.then(settled, settled);
    return work;
  };
  return {
    own,
    track(result: HandoffResult) {
      if (result.lateSettlement !== undefined) own(result.lateSettlement);
    },
    async close() {
      retired = true;
      if (pending.size === 0) await closeOnce();
    },
  };
}

function turnOutcomeResult(signal: PluginSignalMap['akuma.turn-outcome']): string {
  return signal.outcome.kind === 'failed'
    ? signal.outcome.reason
    : signal.outcome.kind === 'answered'
      ? signal.outcome.text
      : '';
}

function turnOutcomeContent(signal: PluginSignalMap['akuma.turn-outcome']): string {
  const { kind } = signal.outcome;
  const verdict = kind === 'failed' ? '× failed' : kind === 'canceled' ? '○ canceled' : '✓ done';
  const result = turnOutcomeResult(signal);
  return result.trim() === '' ? verdict : `${verdict}\n${result}`;
}

function bodyEndContent(signal: PluginSignalMap['akuma.body-ended']): string {
  const diagnostic = signal.diagnostic === undefined ? '' : `: ${signal.diagnostic}`;
  return `× interrupted\n${signal.end}${diagnostic}`;
}

type BodyNotificationState = { tail: Promise<void>; terminalRecipients: Set<string> };
const bodyKey = (signal: { akumaId: string; bodySequence: number }) => `${signal.akumaId}/body/${signal.bodySequence}`;

const plugin: KeiyakuPlugin = {
  manifest: { id: 'square', apiVersion: 1 },
  async activate(context) {
    const world = context.world;
    const environment = { ...process.env };
    const location = deliveryLedgerLocation(environment);
    const bodyNotifications = new Map<string, BodyNotificationState>();
    const serialize = (
      signal: { akumaId: string; bodySequence: number },
      operation: (state: BodyNotificationState) => Promise<void>,
    ) => {
      const key = bodyKey(signal);
      const state = bodyNotifications.get(key) ?? { tail: Promise.resolve(), terminalRecipients: new Set<string>() };
      bodyNotifications.set(key, state);
      const result = state.tail.then(() => operation(state));
      state.tail = result.catch(() => {});
      return result;
    };
    const sendNotice = async (
      akumaId: string,
      kind: 'report' | 'turn' | 'body',
      sequence: number,
      notice: Readonly<{ content: string; contractId?: string; label: string; body: string; at?: number }>,
      recipients: readonly string[] | undefined,
      cancellation?: AbortSignal,
      committed?: (recipient: string) => void,
    ) => {
      cancellation?.throwIfAborted();
      if (!recipients?.length) return;
      let label = akumaId;
      try {
        const sdk = await loadKeiyaku();
        const bindings = sdk === undefined ? [] : await sdk.Akumas.of(world).aliases({ akumaIds: [akumaId] });
        if (bindings.length) label = bindings.map((binding) => binding.alias).join(', ');
      } catch (error) {
        console.warn(`Keiyaku notice alias lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      cancellation?.throwIfAborted();
      const ref = `${kind}/${sequence}`;
      const { content, contractId, ...presentation } = notice;
      const footer = [
        ...(label === akumaId ? [] : [`\`${akumaId}\``]),
        `\`${ref}\``,
        ...(contractId === undefined ? [] : [`\`${contractId}\``]),
        'unsurveil to stop notifications',
      ].join(' · ');
      const text = `\`${label}\` ${content}\n\n---\n\n${footer}`;
      const ledger = await DeliveryLedger.open({
        location,
        ...(cancellation === undefined ? {} : { signal: cancellation }),
      });
      const lifetime = ledgerLifetime(ledger);
      try {
        const details: CardPresentation = {
          kind: 'presentation',
          origin: 'Keiyaku',
          author: label,
          ref,
          ...presentation,
        };
        const results = await Promise.allSettled(
          recipients.map(async (recipient) => {
            cancellation?.throwIfAborted();
            const result = await postAndDispatch(
              ledger,
              {
                owner: requireOwner(recipient),
                key: ['keiyaku', akumaId, kind, String(sequence)],
                text,
                details,
              },
              {
                ...(cancellation === undefined ? {} : { signal: cancellation }),
                track: lifetime.track,
              },
            );
            cancellation?.throwIfAborted();
            if (['posted', 'duplicate', 'suppressed'].includes(result.status)) committed?.(recipient);
            else if (result.status === 'conflict') throw new Error(`Keiyaku card conflict: ${akumaId}/${ref}`);
          }),
        );
        const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failed) throw failed.reason;
      } finally {
        await lifetime.close();
      }
    };
    const waitDeferral: NonNullable<PluginInstance['waitDeferral']> = async (input, cancellation) => {
      cancellation?.throwIfAborted();
      const owner = localOwner(environment);
      if (owner === undefined || input.akumaIds.length === 0) return undefined;
      const ledger = await DeliveryLedger.open({
        location,
        ...(cancellation === undefined ? {} : { signal: cancellation }),
      });
      const lifetime = ledgerLifetime(ledger);
      const acquired: string[] = [];
      const expired = new Set<string>();
      let closing: Promise<void> | undefined;
      let timer: NodeJS.Timeout | undefined;
      let renewal: Promise<void> | undefined;
      let renewalDiagnostic: unknown;
      let stopped = false;
      const cleanup = (signal = AbortSignal.timeout(5_000)): Promise<void> => {
        if (closing !== undefined) return closing;
        stopped = true;
        if (timer !== undefined) clearTimeout(timer);
        closing = (async () => {
          let failure: unknown;
          try {
            try {
              await bounded(renewal ?? Promise.resolve(), signal);
            } catch (error) {
              failure = error;
            }
            // Even an expired cleanup budget starts release; late work retains the ledger.
            const releases = acquired.map((id) => lifetime.own(ledger.releaseSuppression({ owner, id })));
            try {
              await bounded(Promise.all(releases), signal);
            } catch (error) {
              failure ??= error;
            }
            if (!signal.aborted) {
              await bounded(
                lifetime.own(
                  dispatchEligibleCards(ledger, owner, {
                    signal,
                    track: lifetime.track,
                  }),
                ),
                signal,
              );
            }
            if (failure !== undefined) throw failure;
            if (renewalDiagnostic !== undefined) throw renewalDiagnostic;
          } finally {
            await lifetime.close();
          }
        })();
        return closing;
      };
      try {
        await Promise.all(
          [...new Set(input.akumaIds)].map((id) =>
            lifetime.own(
              (async () => {
                cancellation?.throwIfAborted();
                const result = await ledger.suppress({
                  owner,
                  key: ['keiyaku', id, 'turn'],
                  scope: 'prefix',
                  expiresAt: Date.now() + WAIT_TTL_MS,
                });
                if (stopped || cancellation?.aborted) {
                  await ledger.releaseSuppression({ owner, id: result.id });
                  cancellation?.throwIfAborted();
                  return;
                }
                acquired.push(result.id);
              })(),
            ),
          ),
        );
        cancellation?.throwIfAborted();
        const renew = () => {
          if (stopped) return;
          renewal = Promise.allSettled(
            acquired
              .filter((id) => !expired.has(id))
              .map(async (id) => {
                if (
                  !(await bounded(
                    lifetime.own(ledger.renewSuppression({ owner, id, expiresAt: Date.now() + WAIT_TTL_MS })),
                    AbortSignal.timeout(5_000),
                  ))
                ) {
                  expired.add(id);
                  throw new Error(`Keiyaku wait suppression ${id} expired before renewal`);
                }
              }),
          )
            .then((results) => {
              const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
              if (failure) renewalDiagnostic ??= failure.reason;
            })
            .finally(() => {
              if (!stopped && expired.size < acquired.length) timer = setTimeout(renew, WAIT_RENEW_MS);
            });
        };
        timer = setTimeout(renew, WAIT_RENEW_MS);
        return { close: cleanup };
      } catch (error) {
        await cleanup().catch(() => {});
        throw error;
      }
    };
    return {
      waitDeferral,
      signals: {
        async 'akuma.retired'(signal, cancellation) {
          await retireDeliveryOwner(world, signal.akumaId, location, cancellation);
        },
        async 'akuma.reported'(signal, cancellation) {
          await sendNotice(
            signal.akumaId,
            'report',
            signal.reportSequence,
            { content: `▸ update\n${signal.text}`, label: 'update', body: signal.text, at: Date.parse(signal.at) },
            signal.audience,
            cancellation,
          );
        },
        async 'akuma.outcome-observed'(signal, cancellation) {
          cancellation?.throwIfAborted();
          if (!TURN_HISTORY.test(signal.historyId)) return;
          const owner = signal.observer === undefined ? localOwner(environment) : requireOwner(signal.observer);
          if (owner === undefined) return;
          const ledger = await DeliveryLedger.open({
            location,
            ...(cancellation === undefined ? {} : { signal: cancellation }),
          });
          try {
            cancellation?.throwIfAborted();
            await ledger.suppress({
              owner,
              key: ['keiyaku', signal.akumaId, 'turn', signal.historyId.slice('turn/'.length)],
              scope: 'exact',
            });
          } finally {
            await ledger.close();
          }
        },
        async 'akuma.turn-outcome'(signal, cancellation) {
          await serialize(signal, async (state) => {
            await sendNotice(
              signal.akumaId,
              'turn',
              signal.turnSequence,
              {
                content: turnOutcomeContent(signal),
                label: signal.outcome.kind === 'answered' ? 'done' : signal.outcome.kind,
                body: turnOutcomeResult(signal),
                ...(signal.contractId === undefined ? {} : { contractId: signal.contractId }),
                ...(signal.at === undefined ? {} : { at: Date.parse(signal.at) }),
              },
              signal.audience,
              cancellation,
              (recipient) => {
                if (signal.outcome.kind !== 'answered') state.terminalRecipients.add(recipient);
              },
            );
          });
        },
        async 'akuma.body-ended'(signal, cancellation) {
          await serialize(signal, async (state) => {
            try {
              if (signal.end === 'exited' || signal.end === 'put-down') return;
              await sendNotice(
                signal.akumaId,
                'body',
                signal.bodySequence,
                {
                  content: bodyEndContent(signal),
                  label: signal.end,
                  body: signal.diagnostic ?? '',
                  ...(signal.contractId === undefined ? {} : { contractId: signal.contractId }),
                  ...(signal.at === undefined ? {} : { at: Date.parse(signal.at) }),
                },
                signal.audience?.filter((recipient) => !state.terminalRecipients.has(recipient)),
                cancellation,
              );
            } finally {
              if (bodyNotifications.get(bodyKey(signal)) === state) bodyNotifications.delete(bodyKey(signal));
            }
          });
        },
      },
    };
  },
};

export default plugin;
