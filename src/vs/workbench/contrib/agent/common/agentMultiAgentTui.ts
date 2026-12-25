/*---------------------------------------------------------------------------------------------
 *  Multi-Agent TUI layout (pure rendering, no stdout access)
 *
 *  Splits the terminal into one pane per agent so each agent's output is
 *  printed separately, and keeps a status bar at the bottom with the overall
 *  information: working path, isolation root, per-agent status and progress.
 *
 *  The live controller (alternate screen, resize, throttled redraw) lives in
 *  `vs-core/node-runtime/multiAgentTui.ts`; everything here is a pure function
 *  of (state, cols, rows) so the layout can be unit-tested.
 *--------------------------------------------------------------------------------------------*/

import { displayWidth, fitToWidth, padToWidth, stripAnsi, truncateToWidth, wrapToWidth } from './agentTextWidth';
import { renderFooter } from './agentFooter';

export interface IAgentPaneState {
	readonly index: number;
	readonly name: string;
	/** Short status shown in the pane title and the status bar. */
	status: string;
	/** Raw log lines (ANSI stripped at render time). */
	lines: string[];
}

export interface ITuiState {
	title: string;
	round: number;
	worksTotal: number;
	worksDone: number;
	approved: number;
	/** Working directory the workflow was launched from. */
	cwd: string;
	/** Root directory holding the per-agent isolated workspaces. */
	isolationRoot: string;
	agents: IAgentPaneState[];
	footer?: string;
	/** Pinned input line at the very bottom (status + prompt + typed text). */
	input?: {
		prompt: string;
		text: string;
		cursor: number;
	};
}

export interface IGrid {
	cols: number;
	rows: number;
}

// ---------------------------------------------------------------------------
// Width-aware text helpers (re-exported from agentTextWidth.ts)
// ---------------------------------------------------------------------------

export {
	stripAnsi,
	charWidth,
	displayWidth,
	truncateToWidth,
	padToWidth,
	fitToWidth,
	wrapToWidth,
} from './agentTextWidth';

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

/**
 * Choose the pane grid. Three agents side by side need ~100 columns to stay
 * readable; narrower terminals stack the panes vertically instead.
 */
export function computeGrid(agentCount: number, cols: number): IGrid {
	const n = Math.max(1, agentCount);
	if (n === 1) return { cols: 1, rows: 1 };
	if (cols >= 100) return { cols: n, rows: 1 };
	if (cols >= 60 && n <= 2) return { cols: n, rows: 1 };
	return { cols: 1, rows: n };
}

function renderPane(agent: IAgentPaneState | undefined, w: number, h: number): string[] {
	if (w < 4 || h < 3) {
		return Array.from({ length: Math.max(0, h) }, () => ' '.repeat(Math.max(0, w)));
	}
	const innerW = w - 2;
	const innerH = h - 2;
	const name = agent?.name || 'agent';
	const status = agent?.status || 'IDLE';
	const title = `─ ${name} [${status}] `;
	const top = '┌' + fitToWidth(title, innerW, '─') + '┐';
	const bottom = '└' + '─'.repeat(innerW) + '┘';

	// Wrap every log line, then show the tail that fits in the pane.
	const wrapped: string[] = [];
	for (const line of agent?.lines || []) {
		for (const part of wrapToWidth(line, innerW)) wrapped.push(part);
	}
	const visible = wrapped.slice(Math.max(0, wrapped.length - innerH));
	while (visible.length < innerH) visible.push('');

	const body = visible.map(line => '│' + padToWidth(line, innerW) + '│');
	return [top, ...body, bottom];
}

/** One-line status bar: working path + isolation root + per-agent status. */
export function formatStatusBar(state: ITuiState, width: number): string {
	const parts: string[] = [
		`cwd: ${state.cwd}`,
		`root: ${state.isolationRoot}`,
		...state.agents.map(a => `${a.name}: ${a.status}`),
		`approved ${state.approved}/${state.worksTotal}`,
	];
	if (state.footer) parts.push(state.footer);
	return truncateToWidth(parts.join(' | '), width);
}

/**
 * Render the whole screen as an ANSI string positioned at the home cursor.
 * Every line is exactly `cols` display columns wide and clears to end-of-line,
 * so a redraw never leaves stale characters behind.
 *
 * The LAST row is the pinned input line (status + prompt + typed text). It is
 * redrawn on every frame, so agent output in the panes can never scroll it
 * away — the user can always see the status and keep typing.
 */
export function renderScreen(state: ITuiState, cols: number, rows: number): string {
	const safeCols = Math.max(20, cols);
	const safeRows = Math.max(6, rows);
	const headerH = 1;
	const statusH = 2; // separator + status line
	const inputH = 1;  // pinned input line (last row)
	const contentH = Math.max(1, safeRows - headerH - statusH - inputH);

	const grid = computeGrid(state.agents.length, safeCols);
	const cellW = Math.floor(safeCols / grid.cols);
	const cellH = Math.floor(contentH / grid.rows);

	const lines: string[] = [];

	// Header
	const header = ` ${state.title} | round ${state.round} | works ${state.worksDone}/${state.worksTotal} | approved ${state.approved}`;
	lines.push(padToWidth(header, safeCols));

	// Panes
	for (let r = 0; r < grid.rows; r++) {
		const h = r === grid.rows - 1 ? contentH - cellH * (grid.rows - 1) : cellH;
		const rowPanes: string[][] = [];
		for (let c = 0; c < grid.cols; c++) {
			const idx = r * grid.cols + c;
			const w = c === grid.cols - 1 ? safeCols - cellW * (grid.cols - 1) : cellW;
			rowPanes.push(renderPane(state.agents[idx], w, h));
		}
		for (let line = 0; line < h; line++) {
			lines.push(rowPanes.map(p => p[line] || '').join(''));
		}
	}

	// Status bar
	lines.push('─'.repeat(safeCols));
	lines.push(padToWidth(formatStatusBar(state, safeCols), safeCols));

	// Pinned input line (last row)
	const inputState = state.input || { prompt: '> ', text: '', cursor: 0 };
	const rendered = renderFooter({
		status: '',
		prompt: inputState.prompt,
		input: inputState.text,
		cursor: inputState.cursor,
	}, safeCols);
	lines.push(padToWidth(rendered.text, safeCols));

	while (lines.length < safeRows) lines.push(' '.repeat(safeCols));

	const body = '\x1b[H' + lines.slice(0, safeRows).map(l => l + '\x1b[K').join('\r\n');
	// Park the cursor on the input line so the user can see where typing goes.
	const cursorRow = Math.min(safeRows, lines.length);
	return body + `\x1b[${cursorRow};${rendered.cursorCol + 1}H`;
}
