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
 * Slice `text` to the display-column window `[startCol, startCol + width)`.
 *
 * CJK characters count as 2 columns, so a naive `slice()` would cut a wide
 * character in half and shift the rest of the line. A character that straddles
 * the window edge is dropped rather than half-rendered.
 */
export function sliceByWidth(text: string, startCol: number, width: number): string {
	if (width <= 0) return '';
	const plain = stripAnsi(text);
	let out = '';
	let col = 0;
	for (const ch of plain) {
		const cw = charWidth(ch.codePointAt(0) || 0);
		if (col + cw <= startCol) { col += cw; continue; }
		if (col >= startCol + width) break;
		if (col < startCol) { col += cw; continue; }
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
	const visibleW = Math.max(1, inputAreaW - promptW);
	const inputW = displayWidth(input);
	const cursorColInInput = displayWidth(input.slice(0, cursor));
	let windowStart = 0;
	if (inputW > visibleW) {
		// Keep the cursor at the right edge of the window, clamped to the text.
		windowStart = Math.max(0, Math.min(cursorColInInput - visibleW + 1, inputW - visibleW));
	}
	const visibleInput = sliceByWidth(input, windowStart, visibleW);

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
