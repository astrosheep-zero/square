import { stripVTControlCharacters } from 'node:util';
import type { Activity, StatusResult } from '../api/types.js';
import { formatRelativeTime } from '../core/time.js';
import { renderEventCli } from './presentation.js';
import { style } from './tty-style.js';

export interface TuiSquareEntry { readonly path: string; readonly name: string }
export interface TuiFrameOptions { cols: number; rows: number; now: number; isTTY: boolean }

type Presence = Pick<StatusResult, 'participants'>
  & Partial<Pick<StatusResult, 'orderedHereNames' | 'lingeringCount' | 'classificationByName'>>;
export interface TuiState extends Presence {
  readonly squares: readonly TuiSquareEntry[];
  readonly selectedIndex: number;
  readonly connection: 'connecting' | 'live' | 'error';
  readonly activities: readonly Activity[];
  readonly scrollOffset: number;
  readonly unseen: number;
}

export function createTuiState(squares: readonly TuiSquareEntry[], selectedIndex = 0): TuiState {
  return { squares, selectedIndex, connection: 'connecting', participants: [],
    activities: [], scrollOffset: 0, unseen: 0 };
}

export function selectTuiSquare(state: TuiState, index: number): TuiState {
  return index === state.selectedIndex || !state.squares[index] ? state : createTuiState(state.squares, index);
}

export function applyTuiStatus(state: TuiState, { participants, orderedHereNames, lingeringCount, classificationByName }: Presence): TuiState {
  return { ...state, orderedHereNames, lingeringCount, classificationByName,
    participants: participants.filter(p => p.presence !== 'done' && p.presence !== 'never-joined') };
}

export function applyTuiSnapshot(state: TuiState, status: Presence, activities: readonly Activity[]): TuiState {
  return { ...applyTuiStatus(state, status), connection: 'live', activities, scrollOffset: 0, unseen: 0 };
}

// Strip terminal controls from content (and any ambient CLI styling) before measuring.
// Only the frame itself may introduce escapes, after clipping, from its explicit palette.
export function tuiText(text: string): string {
  return stripVTControlCharacters(text).replace(/\t/g, '  ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
}

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
// Wide CJK, Hangul, fullwidth forms and emoji occupy two cells per grapheme.
const wide = /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1b000}-\u{1b2ff}\u{20000}-\u{3fffd}]|\p{RGI_Emoji}/v;

function wrap(line: string, cols: number, clip = false): string[] {
  const lines: string[] = [];
  let row = '', width = 0;
  for (const { segment } of graphemes.segment(line)) {
    const size = wide.test(segment) ? 2 : /^[\p{Mark}\p{Cf}]+$/u.test(segment) ? 0 : 1;
    if (width + size > cols) {
      if (clip) break;
      if (row) lines.push(row);
      row = '';
      width = 0;
    }
    row += size > cols ? '�' : segment;
    width += Math.min(size, cols);
  }
  lines.push(row);
  return lines;
}

function activityLines(activity: Activity, { now, cols }: TuiFrameOptions): string[] {
  return tuiText(renderEventCli(activity, { now })).split('\n').flatMap(line => wrap(line, Math.max(1, cols)));
}

export function appendTuiActivity(state: TuiState, activity: Activity, frame: TuiFrameOptions): TuiState {
  if (state.activities.some(previous => previous.id === activity.id)) return state;
  const pinned = state.scrollOffset === 0;
  return { ...state, activities: [...state.activities, activity], unseen: pinned ? 0 : state.unseen + 1,
    scrollOffset: pinned ? 0 : state.scrollOffset + activityLines(activity, frame).length + 1 };
}

// Work backwards only as far as needed, counting the blank line between activities.
function viewport(state: TuiState, frame: TuiFrameOptions, requested: number) {
  const height = Math.max(1, frame.rows - 4);
  const lines: string[] = [];
  for (let i = state.activities.length - 1; i >= 0 && lines.length < height + requested; i--) {
    if (lines.length) lines.push('');
    const block = activityLines(state.activities[i], frame);
    for (let j = block.length - 1; j >= 0; j--) lines.push(block[j]);
  }
  const offset = Math.max(0, Math.min(requested, lines.length - height));
  const visible = lines.slice(offset, offset + height).reverse();
  return { offset, visible };
}

export function scrollTui(state: TuiState, delta: number, frame: TuiFrameOptions): TuiState {
  const { offset } = viewport(state, frame, Math.max(0, state.scrollOffset + delta));
  return { ...state, scrollOffset: offset, unseen: offset === 0 ? 0 : state.unseen };
}

export function renderTuiFrame(state: TuiState, frame: TuiFrameOptions): string {
  const { isTTY, now } = frame;
  const palette = { stream: { isTTY }, env: {} };
  const cols = Math.max(1, frame.cols);
  const clip = (text: string) => wrap(text, cols, true)[0];
  const tabs = state.squares.map(({ name }, i) => {
    const label = tuiText(name).replaceAll('\n', ' ');
    return state.squares.length === 1 ? label : `${i === state.selectedIndex ? '● ' : ''}[${i + 1}] ${label}`;
  });
  const participants = new Map(state.participants.map(p => [p.name, p]));
  const hereNames = state.orderedHereNames ?? state.participants.filter(p => {
    const classification = state.classificationByName?.[p.name];
    return classification === undefined ? p.presence === 'watching' || p.presence === 'active' : classification === 'here';
  }).map(p => p.name);
  const here = hereNames.flatMap(name => {
    const p = participants.get(name);
    return p?.presence === 'watching' ? [`◎ ${name}`] : p?.presence === 'active' ? [`● ${name}`] : [];
  });
  const idle = state.lingeringCount ?? state.participants.filter(p => state.classificationByName?.[p.name] === 'lingering').length;
  const away = state.participants.filter(p => (state.classificationByName?.[p.name] ?? p.presence) === 'away').length;
  const status = ` — ${here.length} here` + (idle ? ` · ${idle} idle` : '')
    + (away ? ` · ${away} away` : '') + ` · ${state.connection}`;
  const strip = tabs.join('  ') + status;
  const selected = tabs[state.selectedIndex] ?? '';
  const latest = state.activities.at(-1);
  const age = latest ? ` · last activity ${formatRelativeTime(latest.at, now)}` : '';
  const header = [strip + age, strip, selected + status, `${selected} · ${state.connection}`]
    .find(line => clip(line) === line) ?? clip(selected);
  const presence = here.join('  ') || '○ nobody active right now';
  const { offset, visible } = viewport(state, frame, state.scrollOffset);
  const unseen = offset && state.unseen ? `↓ ${state.unseen} new · ` : '';
  const footer = `${unseen}↑/↓ scroll · tab switch · r refresh · q quit`;
  return [
    header, style('dim', clip(presence), palette),
    ...Array(Math.max(0, frame.rows - visible.length - 3)).fill(''), ...visible,
    style('dim', clip(footer), palette),
  ].slice(0, Math.max(1, frame.rows)).join('\n');
}
