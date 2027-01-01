import { once } from 'node:events';
import path from 'node:path';
import { emitKeypressEvents, type Key } from 'node:readline';
import { discover, PAGE_CAP, type Activity, type Square } from '../api/square-api.js';
import { isSquareError } from '../core/model.js';
import { squareLocation } from '../core/neutral.js';
import { renderEventCli, withPathOutput } from '../surfaces/presentation.js';
import { markFailureLines } from '../surfaces/operation-presentation.js';
import { appendTuiActivity, applyTuiSnapshot, applyTuiStatus, createTuiState, renderTuiFrame,
  scrollTui, selectTuiSquare, tuiText, type TuiSquareEntry } from '../surfaces/tui-view.js';
import { commandClock, fail, parseNonNegativeInteger, requireValue, uniqueOption, usage, withSquare,
  type CommandContext, type CommandSpec } from './context.js';

interface TuiIntent { last: number; plain: boolean; cwd?: string }
const empty = '○ no squares found in .square/\n';

async function squares({ cwd, squarePath }: CommandContext, signal?: AbortSignal): Promise<TuiSquareEntry[]> {
  const entry = (file: string) => ({ path: file, name: path.basename(file, '.square') });
  if (squarePath !== undefined) return [entry(squareLocation({ cwd, path: squarePath }))];
  const { items } = await discover({ cwd }, { limit: 20 }, { signal });
  return items.map(item => entry(path.resolve(cwd, item.path)));
}

async function feed(square: Square, signal: AbortSignal, last: number, previous: readonly Activity[] = []) {
  const history = last > 0 && !previous.length ? await square.history({ limit: last, maxChars: 32_000 }, { signal }) : undefined;
  const activities = history?.activities ?? previous;
  const after = activities.at(-1)?.id;
  const live = square.stream({ start: after ? { kind: 'after', after } : { kind: 'tail', last: 0 } }, { signal });
  return { activities, live, standingCount: history?.standingCount };
}

async function plainStream(context: CommandContext, last: number): Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  const interrupt = () => controller.abort();
  const now = commandClock(context);
  async function write(text: string) {
    if (!process.stdout.write(tuiText(text))) await once(process.stdout, 'drain', { signal });
  }
  process.on('SIGINT', interrupt);
  try {
    await withSquare(context, async square => {
      const { activities, live, standingCount } = await feed(square, signal, last);
      const participantCount = standingCount ?? (await square.status({}, { signal })).standingCount;
      const at = now();
      const body = activities.map(activity => renderEventCli(activity, { now: at })).join('\n\n');
      await write(withPathOutput(square.location, body, { participantCount, plain: true }));
      for await (const activity of live) await write(`\n${renderEventCli(activity, { now: now() })}\n`);
    }, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
    process.exitCode = 130;
  } finally { process.off('SIGINT', interrupt); }
}

async function interactive(context: CommandContext, entries: TuiSquareEntry[], last: number): Promise<void> {
  const { stdin, stdout } = process;
  const wasRaw = stdin.isRaw;
  const now = commandClock(context);
  const frame = () => ({ cols: stdout.columns || 80, rows: stdout.rows || 24, now: now(), isTTY: context.env.NO_COLOR === undefined });
  let state = createTuiState(entries);
  let current = new AbortController();
  let refresh = false, stopped = false;
  let failure: unknown;
  const stop = () => { stopped = true; current.abort(); };
  const interrupt = () => { process.exitCode = 130; stop(); };
  const terminate = () => { process.exitCode = 143; stop(); };
  const onError = (error: unknown) => { failure = error; stop(); };
  const draw = () => stdout.write(`\x1b[H\x1b[2J${renderTuiFrame(state, frame()).replaceAll('\n', '\r\n')}`);

  function scroll(delta: number) {
    try {
      state = scrollTui(state, delta, frame());
      draw();
    } catch (error) { onError(error); }
  }
  const resize = () => scroll(0);
  function keypress(text: string, key: Key) {
    if (key.ctrl && key.name === 'c') return interrupt();
    if (key.name === 'q') return stop();
    if (key.name === 'r') { refresh = true; return current.abort(); }
    const count = state.squares.length;
    if (key.name === 'tab' || /^[1-9]$/.test(text)) {
      const index = key.name === 'tab' ? (state.selectedIndex + (key.shift ? -1 : 1) + count) % count : Number(text) - 1;
      const next = selectTuiSquare(state, index);
      if (next !== state) { state = next; current.abort(); }
      return;
    }
    const page = Math.max(1, frame().rows - 4);
    switch (key.name) {
      case 'up': case 'k': return scroll(1);
      case 'down': case 'j': return scroll(-1);
      case 'pageup': return scroll(page);
      case 'pagedown': return scroll(-page);
      case 'g': return scroll(key.shift ? -Infinity : Infinity);
    }
  }

  async function watch(signal: AbortSignal) {
    draw();
    const squarePath = state.squares[state.selectedIndex].path;
    await withSquare({ ...context, squarePath }, async square => {
      const { activities, live } = await feed(square, signal, last, state.activities);
      const status = await square.status({}, { signal });
      signal.throwIfAborted();
      state = state.activities.length ? applyTuiStatus(state, status) : applyTuiSnapshot(state, status, activities);
      draw();
      for await (const activity of live) {
        const status = await square.status({}, { signal });
        signal.throwIfAborted();
        state = appendTuiActivity(applyTuiStatus(state, status), activity, frame());
        draw();
      }
    }, { signal });
  }

  process.on('SIGINT', interrupt).on('SIGTERM', terminate);
  stdout.on('resize', resize).on('error', onError);
  stdin.on('end', stop).on('error', onError);
  try {
    stdout.write('\x1b[?1049h\x1b[?25l');
    if (stdin.isTTY) stdin.setRawMode(true);
    emitKeypressEvents(stdin);
    stdin.on('keypress', keypress);
    stdin.resume();
    // Switching aborts the active pull. Let withSquare close it before opening the next one.
    while (!stopped) {
      if (current.signal.aborted) current = new AbortController();
      const { signal } = current;
      try {
        if (refresh) {
          refresh = false;
          entries = await squares(context, signal);
          signal.throwIfAborted();
          if (!entries.length) break;
          const index = entries.findIndex(entry => entry.path === state.squares[state.selectedIndex].path);
          state = index < 0 ? createTuiState(entries) : { ...state, squares: entries, selectedIndex: index };
        }
        await watch(signal);
      } catch (error) {
        if (!signal.aborted) {
          state = { ...state, connection: 'error' };
          draw();
          throw error;
        }
      }
    }
    if (failure) throw failure;
  } finally {
    current.abort();
    stdin.off('keypress', keypress).off('end', stop).off('error', onError);
    stdout.off('resize', resize).off('error', onError);
    process.off('SIGINT', interrupt).off('SIGTERM', terminate);
    stdin.pause();
    try { if (stdin.isTTY) stdin.setRawMode(wasRaw); }
    finally { stdout.write('\x1b[?25h\x1b[?1049l'); }
  }
  if (!entries.length) stdout.write(empty);
}

export const tuiCommand: CommandSpec<TuiIntent> = {
  parse(argv, context) {
    const seen = new Set<string>();
    let last = 30, cwd: string | undefined;
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--plain') uniqueOption(seen, 'plain', context.command);
      else if (argv[i] === '--cwd') {
        uniqueOption(seen, 'cwd', context.command);
        cwd = requireValue(argv, i++, '--cwd');
      } else if (argv[i] === '--last') {
        uniqueOption(seen, 'last', context.command);
        last = parseNonNegativeInteger(requireValue(argv, i++, '--last'), 'last');
        if (last > PAGE_CAP) fail(`Invalid last: maximum is ${PAGE_CAP}.`);
      } else usage(context.command);
    }
    return { last, plain: seen.has('plain'), cwd };
  },
  async execute({ last, plain, cwd }, context) {
    if (cwd !== undefined) context = { ...context, cwd: path.resolve(context.cwd, cwd) };
    const entries = await squares(context);
    if (!entries.length) { process.stdout.write(empty); return; }
    if (!plain && process.stdout.isTTY) return interactive(context, entries, last);
    const squarePath = entries[0].path;
    try { await plainStream({ ...context, squarePath }, last); }
    catch (error) {
      if (!isSquareError(error) || error.code !== 'unavailable') throw error;
      process.stderr.write(`${markFailureLines(`square not found: ${squarePath}`).join('\n')}\n`);
      process.exitCode = 2;
    }
  },
  present() {},
};
