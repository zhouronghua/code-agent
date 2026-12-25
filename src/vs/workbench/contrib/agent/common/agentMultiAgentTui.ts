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
}

export interface IGrid {
	cols: number;
	rows: number;
}

// ---------------------------------------------------------------------------
// Width-aware text helpers (CJK counts as 2 columns)
// ---------------------------------------------------------------------------

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(s: string): string {
	return String(s ?? '').replace(ANSI_RE, '');
}

function charWidth(cp: number): number {
	if (cp === 0) return 0;
	if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		cp === 0x2329 || cp === 0x232a ||
		(cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1f64f) ||
		(cp >= 0x1f900 && cp <= 0x1f9ff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	) return 2;
	return 1;
}

export function displayWidth(s: string): number {
	let w = 0;
	for (const ch of stripAnsi(s)) w += charWidth(ch.codePointAt(0) || 0);
	return w;
}

/** Truncate to at most `width` display columns, appending `…` when cut. */
export function truncateToWidth(s: string, width: number): string {
	const text = stripAnsi(s);
	if (width <= 0) return '';
	if (displayWidth(text) <= width) return text;
	let out = '';
	let w = 0;
	for (const ch of text) {
		const cw = charWidth(ch.codePointAt(0) || 0);
		if (w + cw > width - 1) break;
		out += ch;
		w += cw;
	}
	return out + '…';
}

/** Truncate then pad with spaces to exactly `width` display columns. */
export function padToWidth(s: string, width: number): string {
	const t = truncateToWidth(s, width);
	const w = displayWidth(t);
	return t + ' '.repeat(Math.max(0, width - w));
}

/** Truncate then pad with `fill` to exactly `width` display columns. */
export function fitToWidth(s: string, width: number, fill: string): string {
	const t = truncateToWidth(s, width);
	const w = displayWidth(t);
	return t + fill.repeat(Math.max(0, width - w));
}

/** Hard-wrap a line to `width` display columns (no word breaking). */
export function wrapToWidth(s: string, width: number): string[] {
	const text = stripAnsi(s);
	if (width <= 0) return [''];
	if (text.length === 0) return [''];
	const out: string[] = [];
	let cur = '';
	let w = 0;
	for (const ch of text) {
		const cw = charWidth(ch.codePointAt(0) || 0);
		if (w + cw > width && cur.length > 0) {
			out.push(cur);
			cur = '';
			w = 0;
		}
		cur += ch;
		w += cw;
	}
	if (cur.length > 0 || out.length === 0) out.push(cur);
	return out;
}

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
 */
export function renderScreen(state: ITuiState, cols: number, rows: number): string {
	const safeCols = Math.max(20, cols);
	const safeRows = Math.max(6, rows);
	const headerH = 1;
	const statusH = 2; // separator + status line
	const contentH = Math.max(1, safeRows - headerH - statusH);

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

	while (lines.length < safeRows) lines.push(' '.repeat(safeCols));

	return '\x1b[H' + lines.slice(0, safeRows).map(l => l + '\x1b[K').join('\r\n');
}
