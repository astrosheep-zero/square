import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Akuma, AkumaTellResult } from '@astrosheep/keiyaku';
import type { DeliveryCard, DeliveryTransport, DeliveryTransportContext, TransportOutcome } from '../ledger/delivery-ledger.js';
import { akumaDeliveryOwner, requireAkumaActor } from '../core/owner.js';
import { formatActivityId } from '../core/square-core.js';
import { parseSquarePostKey } from '../core/delivery-key.js';
import { formatSquareActivityNotification, STRUCTURED_ACTIVITY_PREVIEW } from '../core/notification-text.js';

type KeiyakuSdk = typeof import('@astrosheep/keiyaku');
export type KeiyakuWakeProblem = 'unavailable' | 'undelivered';

/** Node resolves from this installed module, never the sender's working directory. */
export async function loadKeiyaku(): Promise<KeiyakuSdk | undefined> {
  const override = process.env.SQUARE_KEIYAKU_SDK;
  if (override !== undefined && !path.isAbsolute(override)) throw new Error('Expected an absolute Keiyaku SDK entry point');
  let sdk: Partial<KeiyakuSdk>;
  try {
    // Keep the optional SDK a runtime import even when a CommonJS host bundles Square.
    const entry = override === undefined ? '@astrosheep/keiyaku' : pathToFileURL(override).href;
    sdk = await import(entry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ERR_MODULE_NOT_FOUND') return;
    throw error;
  }
  if (typeof sdk.World?.prove !== 'function' || typeof sdk.World.established !== 'function'
    || typeof sdk.Akumas?.of !== 'function' || typeof sdk.isKeiyakuError !== 'function') return;
  return sdk as KeiyakuSdk;
}

function wakePrompt(card: DeliveryCard, location: string, recipient: string, id: string): string {
  const { kind, author, reach, body } = card.details ?? {};
  if (kind === 'presentation' && typeof author === 'string' && author.trim()
    && (reach === 'mention' || reach === 'reply' || reach === 'attention' || reach === 'bell')) {
    const text = typeof body === 'string' ? body : '';
    const metadataOnly = !text.trim() && card.text.includes(`\n\n${STRUCTURED_ACTIVITY_PREVIEW}\n\n`);
    return formatSquareActivityNotification({
      square: location, recipient, id, from: author, reach, body: text, metadataOnly, clipMode: 'codepoint',
      closingNote: full => (full
        ? `Use perceive for ${id} to mark it read before expressing`
        : `Use perceive for ${id} to take in the ${metadataOnly ? 'structured' : 'full'} activity`)
        + ` (or history for ${id} if already perceived).`,
    }).text;
  }
  return `Someone addressed you in Square (${location}, as ${recipient}, ${id}). `
    + `Use perceive for ${id} if unread, or history for ${id} if already perceived.`;
}

/** Only Square's producer loop authorizes this route, from landed mentions and replies. */
export class KeiyakuWakeTransport implements DeliveryTransport {
  readonly kind = 'keiyaku';
  private sdk?: Promise<KeiyakuSdk | undefined>;
  constructor(private readonly observeProblem?: (problem: KeiyakuWakeProblem) => void) {}

  async send(card: DeliveryCard, address: Readonly<Record<string, string>>, context: DeliveryTransportContext): Promise<TransportOutcome> {
    const location = card.key[1];
    const post = location && path.isAbsolute(location) ? parseSquarePostKey(location, card.key) : undefined;
    if (post?.kind !== 'activity') return 'not-capable';
    const namedRecipient = card.details?.recipient;
    const recipient = typeof namedRecipient === 'string' && namedRecipient.trim() ? namedRecipient : post.recipientKey;
    const prompt = wakePrompt(card, location, recipient, formatActivityId(post.index));
    const current = () => !context.signal.aborted && Date.now() < context.deadline;
    let sdk: KeiyakuSdk, target: Akuma;
    try {
      const actor = requireAkumaActor(address);
      if (card.owner !== akumaDeliveryOwner(actor) || !current()) return 'not-capable';
      const loaded = await (this.sdk ??= loadKeiyaku());
      if (!loaded) {
        if (this.observeProblem && current() && await context.beforeSend() && current()) this.observeProblem('unavailable');
        return 'not-capable';
      }
      sdk = loaded;
      if (!current()) return 'not-capable';
      const world = await sdk.World.prove(actor.world);
      if (!current() || world !== actor.world || !await sdk.World.established(world) || !current()) return 'not-capable';
      target = sdk.Akumas.of(world).akuma(actor.akuId);
      if (target.id !== actor.akuId || typeof target.tell !== 'function') return 'not-capable';
      // 4.6.41 can throw an untyped error for a missing Heart during tell().
      // This read proves birth without observing (and acknowledging) an outcome as status() would.
      try { await target.surveillants(); }
      catch (error) {
        if (sdk.isKeiyakuError(error, 'akuma-not-born'))
          return current() && await context.beforeSend() && current() ? 'failed' : 'not-capable';
        // Inconclusive: only native Tell can decide whether this target accepts input.
      }
      if (!current() || !await context.prepare({ payloadHash: createHash('sha256').update(prompt).digest('hex') }) || !current()
        || !await context.beforeSend() || !current()) return 'not-capable';
    } catch { return 'not-capable'; }
    let receipt: AkumaTellResult;
    try {
      receipt = await target.tell(prompt, { wait: false, signal: context.signal });
    } catch (error) {
      if (!sdk.isKeiyakuError(error)) return 'unknown';
      if (!error.tell) {
        return sdk.isKeiyakuError(error, 'akuma-not-born') || sdk.isKeiyakuError(error, 'akuma-workdir-missing')
          ? 'failed' : 'unknown';
      }
      receipt = error.tell;
    }
    if ((receipt?.kind !== 'told' && receipt?.kind !== 'failed') || receipt.akumaId !== target.id
      || typeof receipt.tellId !== 'string' || receipt.tellId.length === 0) return 'unknown';
    // Even an undelivered wake can have a durable Tell. Hold custody, never claim presentation.
    if (receipt.kind === 'failed' && receipt.undelivered === true) this.observeProblem?.('undelivered');
    return 'accepted';
  }
}
