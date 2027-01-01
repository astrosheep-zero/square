import { DeliveryLedger, deliveryLedgerLocation, type DeliveryCard, type DeliveryRoute } from '../ledger/delivery-ledger.js';
import { ensureDeliverySession } from '../ledger/session-lifecycle.js';
import { truncateChars } from '../core/neutral.js';
import type { Owner } from '../core/owner.js';
import { escapeAttribute, escapeNotificationTags, EXTERNAL_NOTIFICATION_DESC } from '../core/notification-text.js';
import { isCardPresentation } from '../plugins/paseo/shared/card-presentation.js';

export { EXTERNAL_NOTIFICATION_DESC };

type CardText = Pick<DeliveryCard, 'text' | 'details'>;
const FINISHED_CARD = /^<notification origin="[^"<>]+"(?: [a-zA-Z_:][\w:.-]*="[^"<>]*")*>(\n[\s\S]*)<\/notification>$/;

function renderCard(card: string | CardText): string {
  if (typeof card === 'string') return escapeNotificationTags(card);
  if (isCardPresentation(card.details)) {
    const body = FINISHED_CARD.exec(card.text.trim())?.[1];
    if (body?.endsWith('\n') && body === escapeNotificationTags(body)) return card.text;
  }
  return escapeNotificationTags(card.text);
}

/** Frame already-formatted cards; ledger entries go through renderDeliveryReminder instead. */
export function formatExternalNotifications(cards: readonly string[]): string {
  if (!cards.length) return '';
  return `<external-notifications desc="${escapeAttribute(EXTERNAL_NOTIFICATION_DESC)}">\n${cards.join('\n\n')}\n</external-notifications>`;
}

export function renderDeliveryReminder(cards: readonly (string | CardText)[]): string {
  return formatExternalNotifications(cards.map(renderCard));
}

export function renderedDeliveryCardLength(card: CardText): number {
  return renderCard(card).length;
}

export function deliveryFrameOverhead(): number {
  return formatExternalNotifications(['']).length;
}

const EXTERNAL_DIAGNOSTIC_MAX_CHARS = 160;

export function truncateExternalDiagnostic(diagnostic: string): string {
  if (truncateChars(diagnostic, EXTERNAL_DIAGNOSTIC_MAX_CHARS).remaining === 0) return diagnostic;
  return `${truncateChars(diagnostic, EXTERNAL_DIAGNOSTIC_MAX_CHARS - 1).text}…`;
}

export const BOUNDARY_CONTEXT_MAX = 4096;

/** The sink must resolve only after the host has actually accepted the output. */
export async function presentPendingAtBoundary<T>(
  owner: Owner,
  present: (context: string) => T | Promise<T>,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
  ensure?: { route: DeliveryRoute | undefined },
): Promise<T | undefined> {
  const ledger = await DeliveryLedger.open({ location: deliveryLedgerLocation(env), signal });
  try {
    const session = ensure ? await ensureDeliverySession(ledger, owner, ensure.route, signal) : await ledger.session(owner, signal);
    if (!session || session.state !== 'attached' || signal?.aborted) return undefined;
    const claim = await ledger.claimPresentation(owner, {
      generation: session.generation, budgetChars: BOUNDARY_CONTEXT_MAX - deliveryFrameOverhead(), measureCard: renderedDeliveryCardLength, signal,
    });
    if (!claim) return undefined;
    let current: boolean;
    try { current = await claim.current(signal); }
    catch (error) { await claim.settle('released'); throw error; }
    if (!current || signal?.aborted) {
      await claim.settle('released');
      return undefined;
    }
    let result: T;
    try { result = await present(renderDeliveryReminder(claim.cards)); }
    catch (error) { await claim.settle('unknown'); throw error; }
    await claim.settle('presented');
    return result;
  } finally { await ledger.close(); }
}
