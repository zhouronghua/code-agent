/*---------------------------------------------------------------------------------------------
 *  Unit tests: pinned footer (last terminal row = status + prompt + input)
 *
 *  Covers:
 *    1. renderFooter layout: status | prompt + input, cursor column.
 *    2. Status is dropped when the input area would get too small.
 *    3. Long input scrolls horizontally so the cursor stays visible.
 *    4. CJK width handling (wide chars count as 2 columns).
 *    5. formatFooterStatus vocabulary.
 *    6. renderScreen puts the input line on the LAST row and parks the cursor
 *       there (multi-agent TUI).
 *
 *  Run:
 *    npx esbuild tests/footer.test.ts --bundle --platform=node --target=node18 \
 *      --format=esm --outfile=/tmp/footer.test.mjs --tsconfig=tsconfig.json \
 *    && node /tmp/footer.test.mjs
 *--------------------------------------------------------------------------------------------*/

import {
	renderFooter,
	formatFooterStatus,
	sliceByWidth,
	FOOTER_SEPARATOR,
} from 'vs/workbench/contrib/agent/common/agentFooter';
import {
	displayWidth,
	renderScreen,
	ITuiState,
} from 'vs/workbench/contrib/agent/common/agentMultiAgentTui';

let passed = 0;
let failed = 0;

function ok(cond: boolean, msg: string): void {
	if (cond) {
		console.log(`  PASS: ${msg}`);
		passed++;
	} else {
		console.error(`  FAIL: ${msg}`);
		failed++;
	}
}

function eq(actual: unknown, expected: unknown, msg: string): void {
	ok(actual === expected, `${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}

// ---------------------------------------------------------------------------
// 1. Basic layout
// ---------------------------------------------------------------------------
console.log('\n[footer] basic layout');

{
	const r = renderFooter({ status: 'Agent · idle', prompt: 'Agent> ', input: 'hello', cursor: 5 }, 80);
	ok(r.text.includes('Agent · idle'), 'status is rendered');
	ok(r.text.includes(FOOTER_SEPARATOR), 'separator is rendered');
	ok(r.text.includes('Agent> hello'), 'prompt + input are rendered');
	ok(displayWidth(r.text) <= 80, 'line fits in 80 columns');
	// cursor sits right after "hello"
	const expectedCol = displayWidth('Agent · idle') + displayWidth(FOOTER_SEPARATOR)
		+ displayWidth('Agent> ') + displayWidth('hello');
	eq(r.cursorCol, expectedCol, 'cursor column is after the typed text');
}

{
	const r = renderFooter({ status: '', prompt: '> ', input: '', cursor: 0 }, 40);
	eq(r.text, '> ', 'empty status renders just the prompt');
	eq(r.cursorCol, 2, 'cursor sits after the prompt');
}

// ---------------------------------------------------------------------------
// 2. Status budget
// ---------------------------------------------------------------------------
console.log('\n[footer] status budget');

{
	// A very long status must not squeeze the input out.
	const longStatus = 'Agent · running · run_terminal · step 12 · 345s · extra words here';
	const r = renderFooter({ status: longStatus, prompt: 'Agent> ', input: 'my prompt', cursor: 9 }, 60);
	ok(r.text.includes('my prompt'), 'input survives a long status');
	ok(displayWidth(r.text) <= 60, 'line fits in 60 columns');
	ok(displayWidth(r.text) > 0, 'line is non-empty');
}

{
	// Narrow terminal: the status is dropped entirely, the input keeps the width.
	const r = renderFooter({ status: 'Agent · running · run_terminal', prompt: 'Agent> ', input: 'abcdefghij', cursor: 10 }, 20);
	ok(!r.text.includes('running'), 'status is dropped on a narrow terminal');
	ok(r.text.includes('abcdefghij'), 'input is kept on a narrow terminal');
	ok(displayWidth(r.text) <= 20, 'line fits in 20 columns');
}

// ---------------------------------------------------------------------------
// 3. Horizontal scrolling of long input
// ---------------------------------------------------------------------------
console.log('\n[footer] long input scrolls');

{
	const input = 'x'.repeat(200);
	const r = renderFooter({ status: '', prompt: '> ', input, cursor: 200 }, 40);
	ok(displayWidth(r.text) <= 40, 'long input is clipped to the width');
	ok(r.cursorCol <= 39, 'cursor stays inside the line');
	ok(r.cursorCol >= 30, 'cursor is near the right edge while typing at the end');
}

{
	// Cursor at the start: the window shows the beginning of the text.
	const input = 'START' + 'y'.repeat(200);
	const r = renderFooter({ status: '', prompt: '> ', input, cursor: 0 }, 40);
	ok(r.text.includes('START'), 'window shows the start when the cursor is at 0');
	eq(r.cursorCol, 2, 'cursor is right after the prompt');
}

// ---------------------------------------------------------------------------
// 4. CJK width
// ---------------------------------------------------------------------------
console.log('\n[footer] CJK width');

{
	const r = renderFooter({ status: '状态', prompt: '代理> ', input: '你好世界', cursor: 4 }, 60);
	ok(r.text.includes('你好世界'), 'CJK input is rendered');
	ok(displayWidth(r.text) <= 60, 'CJK line fits in 60 columns');
	const expected = displayWidth('状态') + displayWidth(FOOTER_SEPARATOR)
		+ displayWidth('代理> ') + displayWidth('你好世界');
	eq(r.cursorCol, expected, 'CJK cursor column counts wide chars as 2');
}

{
	eq(sliceByWidth('abcdef', 2, 3), 'cde', 'sliceByWidth takes a middle window');
	eq(sliceByWidth('你好世界', 2, 4), '好世', 'sliceByWidth respects wide chars');
	eq(sliceByWidth('abc', 0, 0), '', 'sliceByWidth with zero width is empty');
}

// ---------------------------------------------------------------------------
// 5. formatFooterStatus
// ---------------------------------------------------------------------------
console.log('\n[footer] status vocabulary');

{
	eq(formatFooterStatus({ mode: 'Agent' }), 'Agent · idle', 'idle status');
	eq(formatFooterStatus({ mode: 'Agent', running: true, tool: 'run_terminal' }),
		'Agent · running · run_terminal', 'running status with tool');
	eq(formatFooterStatus({ mode: 'Agent', running: true, step: 3, elapsedSec: 12 }),
		'Agent · running · step 3 · 12s', 'running status with step + elapsed');
	eq(formatFooterStatus({ mode: 'Agent', error: true, elapsedSec: 5 }),
		'Agent · error · 5s', 'error status');
}

// ---------------------------------------------------------------------------
// 6. Multi-agent TUI: input line is the LAST row
// ---------------------------------------------------------------------------
console.log('\n[multi-agent tui] pinned input row');

{
	const state: ITuiState = {
		title: 'Multi-Agent Workflow',
		round: 1,
		worksTotal: 1,
		worksDone: 0,
		approved: 0,
		cwd: '/work/repo',
		isolationRoot: '/tmp/ma',
		agents: [
			{ index: 0, name: 'agent-1', status: 'WORKING w1', lines: ['working'] },
			{ index: 1, name: 'agent-2', status: 'REVIEWING w1', lines: ['reviewing'] },
			{ index: 2, name: 'agent-3', status: 'IDLE', lines: [] },
		],
		input: { prompt: '> ', text: 'next task', cursor: 9 },
	};
	const screen = renderScreen(state, 100, 30);
	const rows = screen.split('\r\n');
	// The screen starts with a cursor-home escape; strip it from the first row.
	const first = rows[0].replace(/^\x1b\[H/, '');
	ok(first.includes('Multi-Agent Workflow'), 'header is the first row');
	const last = rows[rows.length - 1];
	ok(last.includes('> next task'), 'input line is the LAST row');
	ok(screen.includes('\x1b[30;'), 'cursor is parked on the last row');
	ok(rows.length === 30, 'screen has exactly 30 rows');
}

{
	// Without an input state the last row still renders a prompt (never blank).
	const state: ITuiState = {
		title: 'Multi-Agent Workflow',
		round: 0,
		worksTotal: 0,
		worksDone: 0,
		approved: 0,
		cwd: '/work/repo',
		isolationRoot: '/tmp/ma',
		agents: [{ index: 0, name: 'agent-1', status: 'IDLE', lines: [] }],
	};
	const screen = renderScreen(state, 80, 20);
	const rows = screen.split('\r\n');
	ok(rows[rows.length - 1].includes('> '), 'default input row shows a prompt');
}

// ---------------------------------------------------------------------------
// 7. Mixed CJK + ASCII: moving the cursor must never shift the line
// ---------------------------------------------------------------------------
console.log('\n[footer] mixed CJK/ASCII cursor movement');

{
	/**
	 * Oracle for one (status, prompt, input, cursor, cols) combination.
	 *
	 * The footer prefix (status + separator + prompt) does not depend on the
	 * input, so rendering with an empty input gives the exact prefix. Then:
	 *   - the line never exceeds `cols` (a 1-column overflow wraps the terminal
	 *     row, which is what made the whole footer look shifted);
	 *   - the visible input is a CONTIGUOUS slice of the input, i.e. no wide
	 *     character was cut in half;
	 *   - the cursor column equals the prefix plus the display width of the text
	 *     before the cursor, measured from the SAME window start.
	 * The window start is found by scanning for a witness (not `indexOf`, which
	 * lies when the input repeats a character).
	 */
	const checkMixed = (
		status: string, prompt: string, input: string, cursor: number, cols: number, tag: string,
	): void => {
		const prefix = renderFooter({ status, prompt, input: '', cursor: 0 }, cols).text;
		const prefixW = displayWidth(prefix);
		const r = renderFooter({ status, prompt, input, cursor }, cols);

		if (displayWidth(r.text) > cols) {
			ok(false, `${tag}: line exceeds ${cols} columns (got ${displayWidth(r.text)}) -> ${JSON.stringify(r.text)}`);
			return;
		}
		if (!r.text.startsWith(prefix)) {
			ok(false, `${tag}: prefix changed -> ${JSON.stringify(r.text)}`);
			return;
		}
		const visible = r.text.slice(prefix.length);
		if (displayWidth(visible) > cols - prefixW) {
			ok(false, `${tag}: visible input wider than the input area -> ${JSON.stringify(visible)}`);
			return;
		}

		// Find a window start that explains the render.
		let witness: number | null = null;
		for (let j = 0; j + visible.length <= input.length; j++) {
			if (input.slice(j, j + visible.length) !== visible) continue;
			if (cursor < j || cursor > j + visible.length) continue;
			const expected = Math.min(prefixW + displayWidth(input.slice(j, cursor)), cols - 1);
			if (expected === r.cursorCol) { witness = j; break; }
		}
		if (witness === null) {
			ok(false, `${tag}: cursor column ${r.cursorCol} does not match any window start `
				+ `(visible=${JSON.stringify(visible)}, cursor=${cursor}, prefixW=${prefixW})`);
			return;
		}
		if (cursor < input.length) {
			// The character the cursor sits on must be on screen, never cut off.
			const tail = input.slice(witness, cursor);
			if (!visible.startsWith(tail) || visible.length <= tail.length) {
				ok(false, `${tag}: the cursor's own character is not rendered `
					+ `(visible=${JSON.stringify(visible)}, cursor=${cursor})`);
				return;
			}
		}
	};

	const inputs = ['abc你好', '你好abc', 'a你b好cdefg', 'mix中文 and ascii 混排文字 tail', '你'.repeat(24)];
	let checked = 0;
	for (const input of inputs) {
		for (let cols = 20; cols <= 44; cols++) {
			for (let cursor = 0; cursor <= input.length; cursor++) {
				checkMixed('Agent · 运行中', '代理> ', input, cursor, cols,
					`cols=${cols} cursor=${cursor} input=${JSON.stringify(input)}`);
				checked++;
			}
		}
	}
	ok(checked > 0, `checked ${checked} mixed-width cursor positions, no shift / no overflow / no half char`);
}

{
	// Regression 1: a wide char must not be emitted into a 1-column slot. The
	// line used to come out one column too wide and wrapped the terminal row.
	const r = renderFooter({ status: '', prompt: '> ', input: 'a'.repeat(17) + '你好', cursor: 0 }, 20);
	ok(displayWidth(r.text) <= 20, 'no 1-column overflow when a wide char hits the right edge');
	eq(r.text, '> ' + 'a'.repeat(17), 'the wide char that does not fit is dropped, not half-rendered');
	eq(r.cursorCol, 2, 'cursor still sits right after the prompt');
}

{
	// Regression 2: the window start used to land in the middle of a wide char,
	// so the rendered text shifted one column away from the cursor column.
	const status = 'Agent · 运行中';
	const prompt = '代理> ';
	const prefix = renderFooter({ status, prompt, input: '', cursor: 0 }, 24).text;
	const r = renderFooter({ status, prompt, input: '你好abc', cursor: 4 }, 24);
	const visible = r.text.slice(prefix.length);
	eq(visible, '好abc', 'window starts on a character boundary (the wide char is whole)');
	ok(displayWidth(r.text) <= 24, 'line fits in 24 columns');
	// cursor=4 sits between 'b' and 'c' -> 2 columns for 好 + 'ab'
	eq(r.cursorCol, displayWidth(prefix) + displayWidth('好ab'),
		'cursor column matches the characters rendered before the cursor');
}

{
	// Regression 3: walking the cursor left/right across a mixed line must keep
	// the column consistent at every step — no drift, no backwards jump.
	const status = 'Agent · 运行中';
	const prompt = '代理> ';
	const cols = 40;
	const input = '中文abc中文xyz123中文';
	const prefixW = displayWidth(renderFooter({ status, prompt, input: '', cursor: 0 }, cols).text);
	let drift = 0;
	let prev = -1;
	for (let cursor = 0; cursor <= input.length; cursor++) {
		const r = renderFooter({ status, prompt, input, cursor }, cols);
		// The cursor column must land exactly on a character boundary of the
		// rendered text: the prefix plus the width of what precedes the cursor.
		let hit = false;
		for (let j = 0; j <= input.length; j++) {
			const visible = r.text.slice(renderFooter({ status, prompt, input: '', cursor: 0 }, cols).text.length);
			if (j + visible.length > input.length || input.slice(j, j + visible.length) !== visible) continue;
			if (cursor < j || cursor > j + visible.length) continue;
			if (Math.min(prefixW + displayWidth(input.slice(j, cursor)), cols - 1) === r.cursorCol) { hit = true; break; }
		}
		if (!hit) drift++;
		if (prev >= 0 && r.cursorCol < prev - 1) drift++;
		prev = r.cursorCol;
	}
	eq(drift, 0, 'cursor column never drifts while moving through a mixed line');
}

{
	// Surrogate pairs: readline moves by UTF-16 code unit, so the cursor can land
	// inside a 2-column emoji. It must snap to a real character boundary.
	const r = renderFooter({ status: '', prompt: '> ', input: '😀a', cursor: 1 }, 40);
	eq(r.text, '> 😀a', 'emoji input is rendered');
	eq(r.cursorCol, 2 + 2, 'a cursor inside a surrogate pair snaps to the next boundary');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
