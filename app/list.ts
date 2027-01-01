import fs from 'node:fs';
import path from 'node:path';
import { SquareError, squareLocation, type OperationControl, type SquareLocation } from '../core/neutral.js';
import { deliveryLedgerLocation } from '../ledger/delivery-ledger.js';

import { createArtifactPort } from '../artifact/artifact.js';
import { nameKey, type Seat } from '../core/model.js';
import type { SquareRead } from '../core/ports.js';
import { listPresentation } from '../core/observations.js';
import { DEFAULT_LIST_DEPTH, DEFAULT_LIST_LIMIT } from '../core/square-core.js';
import { canonicalPath } from '../storage/canonical-path.js';
import { parseOperation, type DiscoveryOptions } from '../core/operation-inputs.js';
import { readLedgerMutedUntil, readSquareSeatMutes, seatMuteKey } from './square-notification-mute.js';

export interface SquareListItem {
  readonly joined?: readonly { readonly name: string; readonly pending: number; readonly mutedUntil?: number }[];
  readonly path: string;
  readonly lastActiveAt: number;
  readonly context: readonly string[];
  readonly participants: readonly string[];
  readonly activities: number;
}
export interface DiscoveryResult {
  readonly items: readonly SquareListItem[];
  readonly stopped: boolean;
  readonly total: number;
  readonly remaining: number;
  readonly next?: string;
  readonly unreadableCount?: number;
  /** Active all-owner delivery hold, when an explicit ledger was read. */
  readonly ledgerMutedUntil?: number;
}
const LIST_DISCOVERY_BUDGET = 10_000;
const SQUARE_DIR_NAME = '.square';
const comparePath = (a: string, b: string) => a.localeCompare(b) || (a < b ? -1 : a === b ? 0 : 1);
type DiscoveredSquare = { readonly item: SquareListItem; readonly mtimeNs: bigint };
const compareDiscovered = (a: DiscoveredSquare, b: DiscoveredSquare) =>
  b.mtimeNs > a.mtimeNs ? 1 : b.mtimeNs < a.mtimeNs ? -1 : comparePath(a.item.path, b.item.path);

/** Locate the enclosing git main repository root using pure filesystem inspection. */
async function findGitMainRoot(startDir: string, signal?: AbortSignal): Promise<string | undefined> {
  let dir: string;
  try {
    signal?.throwIfAborted();
    dir = await fs.promises.realpath(path.resolve(startDir));
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
  while (true) {
    signal?.throwIfAborted();
    const gitEntry = path.join(dir, '.git');
    try {
      const stat = await fs.promises.lstat(gitEntry);
      if (stat.isDirectory()) return await fs.promises.realpath(dir);
      if (stat.isFile()) {
        const content = await fs.promises.readFile(gitEntry, 'utf8');
        const match = /^gitdir:\s*(.+)$/m.exec(content);
        if (match === null) return undefined;
        const gitDir = path.resolve(dir, match[1].trim());
        try {
          const commonRaw = (await fs.promises.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim();
          if (commonRaw !== '') {
            const commonDir = path.resolve(gitDir, commonRaw);
            if (path.basename(commonDir) === '.git') return await fs.promises.realpath(path.dirname(commonDir));
          }
        } catch (error) {
          signal?.throwIfAborted();
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
        }
        return await fs.promises.realpath(dir);
      }
      return undefined;
    } catch (error) {
      signal?.throwIfAborted();
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM') return undefined;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

async function resolveSquareDir(baseDir: string, signal?: AbortSignal): Promise<{ readonly dir: string; readonly realDir: string } | undefined> {
  try {
    signal?.throwIfAborted();
    const realBase = await fs.promises.realpath(baseDir);
    const dir = path.join(baseDir, SQUARE_DIR_NAME);
    const stat = await fs.promises.lstat(dir);
    if (!stat.isDirectory()) return undefined;
    const realDir = await fs.promises.realpath(dir);
    if (realDir !== path.join(realBase, SQUARE_DIR_NAME)) return undefined;
    return { dir, realDir };
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

async function readSquareListItem(filePath: string, expectedRealPath: string, relativeTo: string | undefined, seen: Set<string>,
  options: DiscoveryOptions, signal?: AbortSignal): Promise<DiscoveredSquare | 'unreadable' | null> {
  if (!filePath.endsWith('.square')) return null;
  try {
    signal?.throwIfAborted();
    const stat = await fs.promises.lstat(filePath, { bigint: true });
    const identity = `${stat.dev}:${stat.ino}`;
    if (!stat.isFile() || seen.has(identity)) return null;
    if (await fs.promises.realpath(filePath) !== expectedRealPath) return null;
    async function sameFile() {
      const current = await fs.promises.lstat(filePath, { bigint: true });
      signal?.throwIfAborted();
      return current.isFile() && current.dev === stat.dev && current.ino === stat.ino;
    }
    const artifact = createArtifactPort(filePath, undefined, signal);
    const read = async <T>(project: (facts: SquareRead) => T) => {
      try { return (await artifact.read(project, signal)).value; }
      catch {
        signal?.throwIfAborted();
        return 'unreadable' as const;
      }
    };
    async function readItem() {
      const projection = await read(facts => listPresentation(facts, options.owner));
      if (projection === 'unreadable') return projection;
      const joined = projection.joined;
      let current = new Map<string, Seat | undefined>(), mutes = new Map<string, number>();
      if (joined?.length && options.ledgerLocation !== undefined) {
        const location = await canonicalPath(filePath);
        const captured: Seat[] = joined.map(item => ({ participant: item.name, owner: item.seat.owner,
          generation: item.seat.generation, attachment: 'attached' }));
        mutes = new Map(await readSquareSeatMutes(location, captured, options.clock ?? Date.now, signal, options.ledgerLocation));
        const seats = await read(facts => new Map(captured.map(seat => [nameKey(seat.participant), facts.seat(seat.participant)] as const)));
        if (seats === 'unreadable') return seats;
        current = seats;
      }
      return {
        mtimeNs: stat.mtimeNs,
        item: {
          path: relativeTo === undefined ? filePath : path.relative(relativeTo, filePath),
          lastActiveAt: Number(stat.mtimeNs) / 1_000_000,
          context: [...projection.context].map((line) => line.trim()).filter(Boolean),
          participants: [...projection.participants],
          activities: projection.activities,
          ...(joined === undefined ? {} : { joined: joined.map(item => {
            const seat = current.get(nameKey(item.name));
            const mutedUntil = seat?.owner === item.seat.owner && seat.generation === item.seat.generation
              ? mutes.get(seatMuteKey(seat)) : undefined;
            return { name: item.name, pending: item.pending, ...(mutedUntil === undefined ? {} : { mutedUntil }) };
          }) }),
        },
      };
    }
    const item = await readItem().finally(() => artifact.close());
    if (!await sameFile()) return null;
    seen.add(identity);
    return item;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

/** Single bounded deterministic walk restricted to `.square/` directories, sorted newest first. */
async function collectSquares(root: string, options: DiscoveryOptions = {}, control?: OperationControl): Promise<
  Pick<DiscoveryResult, 'items' | 'stopped' | 'ledgerMutedUntil' | 'unreadableCount'>
> {
  const depth = options.depth ?? DEFAULT_LIST_DEPTH;
  const resolvedRoot = path.resolve(root);
  const realRoot = await fs.promises.realpath(resolvedRoot).catch(() => undefined);
  control?.signal?.throwIfAborted();

  const supplementaryBase = options.worldRoot !== undefined
    ? options.worldRoot
    : await findGitMainRoot(resolvedRoot, control?.signal);
  const supplementaryRealBase = supplementaryBase === undefined
    ? undefined
    : await fs.promises.realpath(supplementaryBase).catch(() => undefined);
  const hasDistinctSupplementaryBase = supplementaryBase !== undefined
    && (realRoot === undefined || supplementaryRealBase !== realRoot);

  if (options.worldRoot === undefined && !hasDistinctSupplementaryBase
    && options.after !== undefined && path.isAbsolute(options.after)) {
    throw new SquareError('invalid_args', 'after must be a relative path');
  }

  const localSquare = await resolveSquareDir(resolvedRoot, control?.signal);
  const supplementarySquare = supplementaryBase === undefined
    ? undefined
    : await resolveSquareDir(supplementaryBase, control?.signal);
  const distinctSupplementary = supplementarySquare !== undefined && supplementarySquare.realDir !== localSquare?.realDir
    ? supplementarySquare : undefined;

  const items: DiscoveredSquare[] = [];
  const seen = new Set<string>();
  let examined = 0;
  let unreadableCount = 0;
  let stopped = false;
  control?.signal?.throwIfAborted();
  const ledgerMutedUntil = options.ledgerLocation === undefined ? undefined
    : await readLedgerMutedUntil(options.ledgerLocation, options.clock ?? Date.now, control?.signal);

  async function walk(dir: string, expectedRealDir: string, level: number, relativeTo: string | undefined): Promise<void> {
    control?.signal?.throwIfAborted();
    if (stopped) return;
    let entries: fs.Dirent[];
    try {
      if (await fs.promises.realpath(dir) !== expectedRealDir) return;
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    }
    catch { control?.signal?.throwIfAborted(); return; }
    entries.sort((left, right) => comparePath(left.name, right.name));
    for (const entry of entries) {
      control?.signal?.throwIfAborted();
      if (stopped) return;
      if (++examined === LIST_DISCOVERY_BUDGET) stopped = true;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!stopped && level < depth) await walk(fullPath, path.join(expectedRealDir, entry.name), level + 1, relativeTo);
      } else if (entry.isFile()) {
        const item = await readSquareListItem(fullPath, path.join(expectedRealDir, entry.name), relativeTo, seen, options, control?.signal);
        if (item === 'unreadable') unreadableCount++;
        else if (item !== null) items.push(item);
      }
    }
  }

  // Keep the local spelling on overlap, and spend the same budget on both passes.
  if (localSquare !== undefined) await walk(localSquare.dir, localSquare.realDir, 0, resolvedRoot);
  if (distinctSupplementary !== undefined) await walk(distinctSupplementary.dir, distinctSupplementary.realDir, 0, undefined);
  control?.signal?.throwIfAborted();
  return {
    items: items.sort(compareDiscovered).map(entry => entry.item),
    stopped,
    ...(unreadableCount === 0 ? {} : { unreadableCount }),
    ...(ledgerMutedUntil === undefined ? {} : { ledgerMutedUntil }),
  };
}

/** Internal single-pass discovery for inbox snapshots without multi-page recency drift. */
export async function discoverAllSquares(root: string, options: Omit<DiscoveryOptions, 'limit' | 'after'> = {}, control?: OperationControl): Promise<readonly SquareListItem[]> {
  return (await collectSquares(root, options, control)).items;
}

/** Bounded deterministic discovery restricted to `.square/` directories. */
export async function discoverSquares(root: string, options: DiscoveryOptions = {}, control?: OperationControl): Promise<DiscoveryResult> {
  if ((options.joined || options.unread) && options.owner === undefined)
    throw new SquareError('invalid_args', 'list with joined or unread requires an owner identity');
  const limit = options.limit ?? DEFAULT_LIST_LIMIT;
  const { items, ...discovery } = await collectSquares(root, options, control);
  const anchor = options.after === undefined ? -1 : items.findIndex(item => item.path === options.after);
  const matches = (item: SquareListItem) => options.unread ? Boolean(item.joined?.some(seat => seat.pending > 0))
    : options.joined ? (item.joined?.length ?? 0) > 0 : true;
  const total = items.filter(matches).length;
  const page = (options.after === undefined ? items : anchor === -1 ? [] : items.slice(anchor + 1)).filter(matches);
  const selected = page.slice(0, limit);
  const remaining = page.length - selected.length;
  return { ...discovery, items: selected, total, remaining,
    ...(remaining > 0 ? { next: selected.at(-1)!.path } : {}) };
}

export async function discover(input: SquareLocation, options: DiscoveryOptions = {}, control?: OperationControl) {
  options = parseOperation('list', options);
  if (input.path !== undefined) squareLocation(input);
  return discoverSquares(input.cwd ?? process.cwd(), {
    ...options,
    ledgerLocation: options.ledgerLocation ?? deliveryLedgerLocation(),
    clock: options.clock ?? Date.now,
  }, control);
}
