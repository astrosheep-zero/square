import { truncateExternalDiagnostic } from '../hosts/boundary-presentation.js';
import { formatDuration } from '../core/time.js';
import { style } from '../surfaces/tty-style.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSquareError, SquareError } from '../core/model.js';
import type { Square } from '../api/square-api.js';
import type { ActivityId, OperationError, OperationControl, ExpressOptions, Owner } from '../api/types.js';
import { expressMetadata } from '../core/operation-inputs.js';
import { formatRefusal, withPathOutput } from '../surfaces/presentation.js';
import { isExpressGate, renderExpression, renderFailureLines } from '../surfaces/operation-presentation.js';
import { selectAgentSeat, type ExpressFromCli } from '../surfaces/operations.js';
import { readStdin } from './context.js';

function saveActivityDraft(squarePath: string, name: string, body: string, opened: boolean): string | undefined {
  const uri = path.win32.parse(squarePath).root === '' && /^[A-Za-z][A-Za-z0-9+.-]*:/.test(squarePath);
  if (!uri) {
    const stat = fs.statSync(path.resolve(squarePath), { throwIfNoEntry: false });
    if (stat?.isDirectory() || (!opened && !stat?.isFile())) return;
  }
  const draftDir = path.join(uri ? process.cwd() : path.dirname(path.normalize(squarePath)), 'drafts');
  // Do not create a missing parent, even if it disappeared since the square was opened.
  try { fs.mkdirSync(draftDir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const hash = crypto.createHash('sha256').update(body).digest('hex').slice(0, 8);
  const stamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[:.]/g, '-');
  const namePart = name.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '') || 'participant';
  const base = `${stamp}-${namePart}-${hash}`;
  for (let index = 0; ; index++) {
    const target = path.join(draftDir, `${base}${index === 0 ? '' : `-${index}`}.md`);
    try { fs.writeFileSync(target, body, { flag: 'wx' }); return target; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
}

export const expressFromCli: ExpressFromCli = async (open, { location, as, body, ...options }, identity, invalidReply) =>
  executeExpression(open, location!, as, body === '-' ? await readStdin() : body, options, () => identity().owner, invalidReply);

/** Terminal IO and drafts only; Participant owns every attempt and wait. */
export async function executeExpression(open: (control?: OperationControl) => Promise<Square>, squarePath: string, requestedName: string | undefined, rawInput: string | undefined, opts: Omit<ExpressOptions, 'metadata'> & { metadata?: unknown }, resolveOwner: () => Owner | undefined, invalidReply?: SquareError): Promise<string> {
  let square: Square | undefined;
  let attempted = false;
  let announcedWait: 'throttled' | undefined;
  let landedId: ActivityId | undefined;
  let name = requestedName;
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  try {
    const owner = resolveOwner();
    if (invalidReply !== undefined) throw invalidReply;
    square = await open({ signal: controller.signal });
    const participant = await selectAgentSeat(square, owner, requestedName);
    name = participant.name;
    const metadata = expressMetadata.safeParse(opts.metadata);
    if (!metadata.success) throw new SquareError('invalid_args', `--metadata ${metadata.error.issues[0].message}`);
    attempted = true;
    const outcome = await participant.express(rawInput?.replace(/\r\n/g, '\n').trim(), { ...opts, metadata: metadata.data }, {
      signal: controller.signal,
      onProgress(progress) {
        if (progress.kind !== 'waiting' || announcedWait === progress.reason) return;
        process.stdout.write(renderExpressWaiting(progress) + '\n');
        announcedWait = progress.reason;
      },
    });
    landedId = outcome.activity.id;
    return renderExpression(outcome);
  } catch (error) {
    const detail = (error as OperationError | undefined)?.operation;
    name = detail?.participant ?? name ?? 'participant';
    // Save before observing recovery; neither draft IO nor recovery can replace the refusal.
    let draftPath: string | undefined;
    if (rawInput?.trim() && !(square === undefined && isSquareError(error) && error.code === 'unavailable')) {
      try { draftPath = saveActivityDraft(squarePath, name, rawInput, square !== undefined); }
      catch { /* Best effort: keep the original failure. */ }
    }
    if (square === undefined) square = await open().catch(() => undefined);
    const fresh = await square?.recovery(name).catch(() => undefined);
    const output = { squarePath, draftPath, participantCount: fresh?.standingCount };
    const confirmedUnsent = landedId === undefined && detail?.landedId === undefined
      && detail?.expressEffect !== 'landed' && detail?.expressEffect !== 'unknown'
      && (!attempted || detail?.expressEffect === 'unsent' || (isSquareError(error) && error.facts?.activityUnsent === true));
    const exitCode = (code: number) => { process.exitCode = controller.signal.aborted ? 130 : code; };
    if (!confirmedUnsent) {
      process.stderr.write(renderActivityUncertain({ ...output, landedId: landedId ?? detail?.landedId,
        detail: error instanceof Error ? error.message : String(error) }));
      exitCode(1);
      return '';
    }
    const failure = isSquareError(error) ? error : { code: '', message: error instanceof Error ? error.message : String(error) };
    const lines = renderFailureLines(failure, { name: fresh?.participant ?? name, draftPath });
    if (isExpressGate(failure.code)) {
      exitCode(1);
      return withPathOutput(squarePath, lines.join('\n'), output);
    }
    process.stderr.write(formatRefusal(squarePath, lines, output));
    exitCode(2);
    return '';
  } finally { process.off('SIGINT', interrupt); await square?.close(); }
}

/** An indeterminate or already-committed send only points to inspection, never resend. */
export function renderActivityUncertain(opts: { squarePath: string; participantCount?: number; draftPath?: string; landedId?: string; detail?: string }): string {
  return formatRefusal(opts.squarePath, [
    opts.landedId === undefined
      ? '✕ your activity may have landed'
      : `✕ your activity landed · ${opts.landedId} — the confirmation could not finish`,
    ...(opts.detail === undefined ? [] : [`  · ${truncateExternalDiagnostic(opts.detail)}`]),
    ...(opts.draftPath === undefined ? [] : [style('dim', `· draft kept: ${opts.draftPath}`),
      '  · the draft is a saved copy; sending it again could repeat your activity']),
    opts.landedId === undefined ? '  · check recent history before sending again' : `  · check history for ${opts.landedId}`,
  ], opts);
}

export function renderExpressWaiting(opts: { reason: 'throttled'; delayMs?: number }): string {
  return [
    '· the square is packed — your activity is waiting',
    `  · a lull opens in ${formatDuration(opts.delayMs)}`,
    '  · pass --no-wait to save a draft and return immediately',
  ].join('\n');
}
