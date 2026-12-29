/*---------------------------------------------------------------------------------------------
 *  Pinned footer line (pure rendering, no stdout access)
 *
 *  THE PROBLEM
 *  The REPL prompt used to be a plain `process.stdout.write("Agent> ")`. Every
 *  line the agent printed (a tool call, a diff card, a streamed token) was
 *  written at the cursor, which pushed the prompt up into the scrollback and
 *  left the user typing into a line that was no longer at the bottom. The
 *  status ("is it still running? which tool?") was nowhere to be seen.
 *
 *  THE CONTRACT
 *  The last terminal row is a PINNED footer: `<status> │ <prompt><input>`.
 *  Agent output is written into a scroll region above it, so the footer is
 *  never scrolled away. This module is the pure half — it turns
 *  (status, prompt, input, cursor, cols) into one line plus the cursor column,
 *  so the layout is unit-testable without a TTY.
 *
 *  The live half (scroll region, output routing, readline sink) lives in
 *  `vs-core/node-runtime/pinnedFooter.ts`.
 *--------------------------------------------------------------------------------------------*/

import { charWidth, displayWidth, padToWidth, stripAnsi, truncateToWidth } from './agentTextWidth';

export interface IFooterState {
	/** Left-hand status: mode, running state, current tool, elapsed time. */
	status: string;
	/** Prompt shown before the input, e.g. `Agent> `. */
	prompt: string;
	/** Current input buffer (what the user has typed). */
	input: string;
	/** Cursor position within `input` (0..input.length). */
	cursor: number;
}

export interface IFooterRender {
	/** The rendered line (plain text, no ANSI), at most `cols` display columns. */
	text: string;
	/** 0-based display column of the cursor within `text`. */
	cursorCol: number;
}

/** Separator between the status and the input area. */
export const FOOTER_SEPARATOR = ' │ ';

/** Minimum columns the input area must keep before the status is dropped. */
const MIN_INPUT_AREA = 12;

/**
 * One character of a rendered line: its text, UTF-16 offset, display column and
 * display width.
 */
interface ICharCell {
	ch: string;
	/** UTF-16 offset of the character inside the source string. */
	u16: number;
	/** Display column where the character starts. */
	col: number;
	/** Display width in columns (0, 1 or 2). */
	width: number;
}

/**
 * Measure `text` into character cells.
 *
 * This is the core of the CJK/mixed-width fix. Every position on the line — the
 * start of the visible window, the cursor, the right edge — is a *column*, but a
 * terminal can only place whole characters. Converting once into cells (and
 * always landing on a cell boundary afterwards) is what stops a wide char from
 * being cut in half, which used to shift the cursor by one column each time it
 * crossed a Chinese character.
 */
function measureCells(text: string): ICharCell[] {
	const cells: ICharCell[] = [];
	let u16 = 0;
	let col = 0;
	for (const ch of text) {
		const width = charWidth(ch.codePointAt(0) || 0);
		cells.push({ ch, u16, col, width });
		u16 += ch.length;
		col += width;
	}
	return cells;
}

/**
 * Slice `text` to the display-column window `[startCol, startCol + width)`.
 *
 * CJK characters count as 2 columns, so a naive `slice()` would cut a wide
 * character in half and shift the rest of the line. A character that straddles
 * either window edge is dropped rather than half-rendered — including the right
 * edge: emitting a 2-column char into a 1-column slot would push the line one
 * column past `width` and wrap the terminal row.
 */
export function sliceByWidth(text: string, startCol: number, width: number): string {
	if (width <= 0) return '';
	const plain = stripAnsi(text);
	let out = '';
	let col = 0;
	for (const ch of plain) {
		const cw = charWidth(ch.codePointAt(0) || 0);
		if (col + cw <= startCol) { col += cw; continue; }   // fully left of window
		if (col < startCol) { col += cw; continue; }         // straddles left edge
		if (col + cw > startCol + width) break;              // would straddle right edge
		out += ch;
		col += cw;
	}
	return out;
}

/**
 * Render the pinned footer as one line.
 *
 * Layout rules (in order):
 *   1. The status gets at most 40% of the width; the input keeps the rest.
 *   2. If the input area would drop below `MIN_INPUT_AREA`, the status is
 *      dropped entirely — the user's own text always wins over the status.
 *   3. When the input is wider than the input area, the visible window scrolls
 *      so the cursor stays in view (the cursor sits at the right edge while
 *      typing at the end, and the window follows it leftwards).
 *   4. Every window edge and the cursor land on CHARACTER boundaries, so a
 *      wide (CJK) character is never cut in half: the emitted line is never
 *      wider than `cols` (a 1-column overflow wraps the terminal row and shows
 *      up as the whole footer shifting) and the cursor column always matches
 *      the character the cursor is actually on.
 */
export function renderFooter(state: IFooterState, cols: number): IFooterRender {
	const safeCols = Math.max(20, Math.floor(cols));
	const statusText = stripAnsi(state.status || '');
	const prompt = stripAnsi(state.prompt || '');
	const input = stripAnsi(state.input || '');
	const cursor = Math.max(0, Math.min(state.cursor ?? input.length, input.length));

	const promptW = displayWidth(prompt);

	// ---- status budget ----
	let statusW = Math.min(displayWidth(statusText), Math.floor(safeCols * 0.4));
	let sep = statusW > 0 ? FOOTER_SEPARATOR : '';
	let sepW = displayWidth(sep);
	let inputAreaW = safeCols - statusW - sepW;
	if (inputAreaW < Math.max(MIN_INPUT_AREA, promptW + 4)) {
		statusW = 0;
		sep = '';
		sepW = 0;
		inputAreaW = safeCols;
	}

	// ---- input window ----
	const visibleW = Math.max(0, inputAreaW - promptW);
	const cells = measureCells(input);
	const lastCell = cells.length ? cells[cells.length - 1] : undefined;
	const inputW = lastCell ? lastCell.col + lastCell.width : 0;

	// `cursor` is a UTF-16 index (readline counts code units). Snap it onto the
	// character boundary that contains it: a cursor sitting inside a surrogate
	// pair would otherwise measure 1 column for a 2-column glyph.
	let cursorCell = 0;
	while (cursorCell < cells.length && cells[cursorCell].u16 < cursor) cursorCell++;
	const cursorColInInput = cursorCell < cells.length ? cells[cursorCell].col : inputW;

	// Pick the first visible CHARACTER. Nothing scrolls while the input (plus the
	// cursor cell) fits; otherwise the window slides just far enough to keep the
	// cursor — and the whole character it sits on — on the row, always landing on
	// a character boundary so no wide char is cut at the left edge.
	let startIdx = 0;
	if (inputW > visibleW || cursorColInInput > visibleW - 1) {
		const cursorEnd = cursorCell < cells.length
			? cells[cursorCell].col + cells[cursorCell].width
			: cursorColInInput;
		const floor = Math.max(cursorColInInput - (visibleW - 1), cursorEnd - visibleW);
		const maxStart = Math.max(0, Math.min(cursorCell, cells.length - 1));
		while (startIdx < maxStart && cells[startIdx].col < floor) startIdx++;
	}
	const windowStart = cells.length ? cells[startIdx].col : 0;

	// Take whole characters only: every emitted cell must still fit the row.
	let endIdx = startIdx;
	while (endIdx < cells.length && cells[endIdx].col + cells[endIdx].width - windowStart <= visibleW) {
		endIdx++;
	}
	const visibleInput = cells.slice(startIdx, endIdx).map(c => c.ch).join('');

	const statusPart = statusW > 0 ? padToWidth(truncateToWidth(statusText, statusW), statusW) : '';
	const text = statusPart + sep + prompt + visibleInput;

	const cursorCol = Math.max(0, Math.min(
		statusW + sepW + promptW + (cursorColInInput - windowStart),
		safeCols - 1,
	));

	return { text, cursorCol };
}

/**
 * Compact status string for the footer.
 *
 * Kept pure so the REPL and the multi-agent TUI show the same vocabulary:
 * `idle`, `running · <tool>`, `running · step N`, `done · 12s`, `error`.
 */
export function formatFooterStatus(parts: {
	mode?: string;
	running?: boolean;
	tool?: string;
	step?: number;
	elapsedSec?: number;
	error?: boolean;
}): string {
	const out: string[] = [];
	if (parts.mode) out.push(parts.mode);
	if (parts.error) out.push('error');
	else if (parts.running) out.push('running');
	else out.push('idle');
	if (parts.running && parts.tool) out.push(parts.tool);
	if (parts.running && typeof parts.step === 'number' && parts.step > 0) out.push(`step ${parts.step}`);
	if (typeof parts.elapsedSec === 'number' && parts.elapsedSec >= 0) out.push(`${parts.elapsedSec}s`);
	return out.join(' · ');
}
