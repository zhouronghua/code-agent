/*---------------------------------------------------------------------------------------------
 *  Pinned footer controller (live terminal)
 *
 *  Keeps the LAST terminal row as a footer that agent output can never scroll
 *  away:
 *
 *      ┌──────────────────────────────────────────────────────────┐
 *      │  agent output (normal terminal scrolling)                 │
 *      │  ...                                                     │
 *      ├──────────────────────────────────────────────────────────┤
 *      │ Agent · running · run_terminal │ Agent> typed input█     │  <- pinned
 *      └──────────────────────────────────────────────────────────┘
 *
 *  HOW IT WORKS
 *    - Output is written at the bottom row and scrolls NORMALLY, so every line
 *      that leaves the screen stays in the terminal's scrollback buffer — the
 *      mouse wheel keeps showing the history.
 *      (An earlier version confined output to a DECSTBM region
 *      `\x1b[1;<rows-1>r`; terminals discard lines scrolled out of a region, so
 *      the scrollback was empty and the wheel only ever showed the last page.)
 *    - `process.stdout.write` is routed through `write()`, which splits the
 *      text into complete lines and a trailing partial line. The partial line
 *      is displayed on the row above the footer; the next flush erases that
 *      block (`ESC [ J`) and rewrites it, so in-place streaming does not leak
 *      half-lines and repeated progress text overwrites instead of piling up.
 *    - Input is read by a `readline` interface whose `output` is a SINK: the
 *      line editing / completion state machine still runs, but its own
 *      rendering is discarded. The footer renders `rl.line` / `rl.cursor`
 *      itself — and repositions the terminal cursor on the caret after every
 *      render, showing it (`ESC [ ?25h`) in case a full-screen UI left it
 *      hidden.
 *    - Up/Down walk the submitted-input history (bash semantics, always — not
 *      readline's prefix-filtered search); the mouse wheel belongs to the
 *      terminal's scrollback, which is why output must scroll normally.
 *
 *  When stdout or stdin is not a TTY (piped / CI), the footer is disabled and
 *  every write passes straight through — the same code path works headless.
 *--------------------------------------------------------------------------------------------*/

import * as readline from 'node:readline';
import { renderFooter } from 'vs/workbench/contrib/agent/common/agentFooter';
import { displayWidth, stripAnsi } from 'vs/workbench/contrib/agent/common/agentTextWidth';
import { markTerminalOwned } from './terminalState';

export interface IPinnedFooterOptions {
	/** Output stream (defaults to process.stdout; injectable for tests). */
	out?: NodeJS.WriteStream;
	/** Input stream (defaults to process.stdin; injectable for tests). */
	input?: NodeJS.ReadStream;
	/** Tab completer forwarded to readline. */
	completer?: (line: string) => [string[], string] | Promise<[string[], string]>;
	/** Throttle for footer redraws (ms). */
	renderThrottleMs?: number;
}

/** A writable that swallows everything readline renders. */
function createSink(out: NodeJS.WriteStream): any {
	const sink: any = {
		columns: out.columns || 80,
		rows: out.rows || 24,
		isTTY: true,
		write: () => true,
		end: () => sink,
		on: () => sink,
		once: () => sink,
		off: () => sink,
		addListener: () => sink,
		removeListener: () => sink,
		emit: () => false,
	};
	return sink;
}

/** Show the cursor (a crashed full-screen UI may have hidden it). */
export const SHOW_CURSOR = '\x1b[?25h';

export class PinnedFooter {
	/** The readline interface the REPL attaches `line` / `SIGINT` to. */
	readonly rl: readline.Interface;

	private readonly _out: NodeJS.WriteStream;
	private readonly _input: NodeJS.ReadStream;
	private readonly _sink: any;
	private readonly _throttleMs: number;

	private _origWrite?: typeof process.stdout.write;
	private _active = false;
	private _writing = false;
	private _rows = 24;
	private _cols = 80;

	private _status = '';
	private _prompt = '';
	private _inputText = '';
	private _cursor = 0;
	private _cursorCol = 0;

	/** Trailing output line that has not been terminated by a newline yet. */
	private _partial = '';
	/** Screen rows the displayed partial line occupies (0 = none). */
	private _partialRows = 0;
	/** Output queued while a flush is in progress. */
	private _pending = '';

	private _renderTimer?: ReturnType<typeof setTimeout>;
	private _resizeHandler?: () => void;
	private readonly _keypressHandler = (_s: string, key: any) => this._onKeypress(key);

	/** Submitted input lines, oldest → newest (bash-style Up/Down history). */
	private _history: string[] = [];
	/** Index into `_history` while browsing; -1 = editing a fresh line. */
	private _historyIdx = -1;
	/** Text that was being typed before the user started browsing history. */
	private _historyDraft = '';

	constructor(options: IPinnedFooterOptions = {}) {
		this._out = options.out || process.stdout;
		this._input = options.input || process.stdin;
		this._throttleMs = options.renderThrottleMs ?? 16;
		this._sink = createSink(this._out);
		this.rl = readline.createInterface({
			input: this._input,
			output: this._sink,
			terminal: true,
			completer: options.completer,
			// The footer owns Up/Down (see `_browseHistory`). readline's own
			// history must be OFF: its keypress handler is registered first, so
			// it replaced `rl.line` with the recalled entry BEFORE the footer's
			// handler ran — the footer then captured that entry as the "draft"
			// and Down at the bottom of the history restored the last prompt
			// instead of an empty line (you had to delete it before typing a
			// new prompt). With historySize 0 readline's `_historyPrev` /
			// `_historyNext` are no-ops and `rl.line` is still the user's draft.
			historySize: 0,
		});
		this.rl.on('line', (line: string) => this._rememberLine(line));
		this._input.on('keypress', this._keypressHandler);
	}

	/** True when the pinned footer is actually driving the terminal. */
	get enabled(): boolean {
		return this._active;
	}

	/** Current input buffer (mirrors `rl.line`). */
	get inputText(): string {
		return this._inputText;
	}

	start(): void {
		if (this._active) return;
		if (!this._out.isTTY || !this._input.isTTY) return;
		this._rows = this._out.rows || 24;
		this._cols = this._out.columns || 80;
		if (this._rows < 4) return;

		this._active = true;
		// The footer owns the terminal (raw mode + the last row) until stop():
		// an exit that skips dispose() has to be undone by the exit hook.
		markTerminalOwned(true);
		// The footer's readline needs raw mode for per-key editing. A full-screen
		// UI that ran on top of the footer (the multi-agent TUI) closes its own
		// readline on exit, which restores the ORIGINAL termios (canonical +
		// echo). Re-assert raw mode here so the footer keeps working after such a
		// UI hands the screen back.
		if (this._input.isTTY && !(this._input as any).isRaw) {
			try { this._input.setRawMode(true); } catch { /* best effort */ }
		}
		// Drop text that was typed into the other UI: both readlines consume the
		// same stdin, so it also landed in this buffer and would show up as stale
		// input on the footer row.
		if (this.rl.line) {
			(this.rl as any).line = '';
			(this.rl as any).cursor = 0;
			this._inputText = '';
			this._cursor = 0;
		}
		this._origWrite = this._out.write.bind(this._out);
		// Route every stdout write (console.log included) through the footer.
		(this._out as any).write = (chunk: any, encoding?: any, cb?: any) => {
			if (this._writing) return this._origWrite!(chunk, encoding, cb);
			const text = typeof chunk === 'string'
				? chunk
				: Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
			this.write(text);
			if (typeof encoding === 'function') encoding();
			else if (typeof cb === 'function') cb();
			return true;
		};

		this._resizeHandler = () => this._onResize();
		this._out.on('resize', this._resizeHandler);

		this._partial = '';
		this._partialRows = 0;
		// A UI that crashed or was killed can leave the cursor hidden; the footer
		// is the thing the user types into, so make sure it is visible again.
		this._rawWrite(SHOW_CURSOR);
		this._renderFooter();
	}

	stop(): void {
		if (!this._active) return;
		this._active = false;
		markTerminalOwned(false);
		if (this._renderTimer) {
			clearTimeout(this._renderTimer);
			this._renderTimer = undefined;
		}
		if (this._resizeHandler) {
			this._out.off('resize', this._resizeHandler);
			this._resizeHandler = undefined;
		}
		// Flush a dangling partial line so it is not lost when the footer goes.
		if (this._partial) {
			this._rawWrite('\r\n' + this._partial + '\r\n');
			this._partial = '';
		} else if (this._pending) {
			this._rawWrite(this._pending);
			this._pending = '';
		}
		// Clear the footer row and make sure the scroll region is the whole
		// screen (an older version set DECSTBM here; a leftover region would stop
		// the shell from scrolling).
		this._rawWrite(`\x1b[r\x1b[${this._rows};1H\x1b[2K${SHOW_CURSOR}`);
		this._partialRows = 0;
		if (this._origWrite) {
			(this._out as any).write = this._origWrite;
			this._origWrite = undefined;
		}
	}

	dispose(): void {
		this.stop();
		this._input.off('keypress', this._keypressHandler);
		try { this.rl.close(); } catch { /* already closed */ }
	}

	/** Write agent output above the footer. */
	write(text: string): void {
		if (!this._active) {
			this._rawWrite(text);
			return;
		}
		this._pending += text;
		this._flushOutput();
	}

	setStatus(status: string): void {
		if (status === this._status) return;
		this._status = status;
		this._scheduleRender();
	}

	setPrompt(prompt: string): void {
		if (prompt === this._prompt) return;
		this._prompt = prompt;
		this._scheduleRender();
	}

	/** Force a redraw (e.g. after another full-screen UI restored the screen). */
	refresh(): void {
		if (!this._active) return;
		this._rawWrite(SHOW_CURSOR);
		this._renderFooter();
	}

	// -----------------------------------------------------------------------
	// Internals
	// -----------------------------------------------------------------------

	private _rawWrite(text: string): void {
		if (!this._origWrite) {
			// Not active: write straight to the stream.
			try { this._out.write(text); } catch { /* ignore */ }
			return;
		}
		this._writing = true;
		try { this._origWrite(text); } finally { this._writing = false; }
	}

	/**
	 * Rows the displayed partial line occupies.
	 *
	 * The partial line is wrapped by the terminal, so the next flush has to
	 * erase every row it touched (one `ESC [ J` from its first row does that).
	 */
	private _measurePartialRows(partial: string): number {
		if (!partial) return 0;
		const cols = Math.max(1, this._cols);
		const width = displayWidth(stripAnsi(partial));
		const rows = Math.max(1, Math.ceil(width / cols));
		return Math.min(rows, Math.max(1, this._rows - 1));
	}

	private _flushOutput(): void {
		if (!this._pending) return;
		const text = this._pending;
		this._pending = '';

		const combined = this._partial + text;
		const parts = combined.split('\n');
		let partial = parts.pop() ?? '';
		// `\r` without `\n` is an in-place progress update: only the text after
		// the last carriage return is visible.
		const lastCr = partial.lastIndexOf('\r');
		if (lastCr >= 0) partial = partial.slice(lastCr + 1);

		// Erase the previous partial block (it sits immediately above the footer
		// row) together with the footer row itself, then write the new output on
		// the bottom row: normal scrolling, so lines leaving the screen land in
		// the terminal's scrollback.
		const eraseRow = Math.max(1, this._rows - this._partialRows);
		let buf = `\x1b[${eraseRow};1H\x1b[J`;
		buf += `\x1b[${this._rows};1H`;
		for (const line of parts) {
			buf += line.replace(/\r$/, '') + '\r\n';
		}
		this._partial = partial;
		this._partialRows = this._measurePartialRows(partial);
		if (partial) {
			// Display the partial line and push it up one row, so the footer
			// still owns the last row.
			buf += partial + '\r\n';
			if (this._partialRows >= this._rows - 1) {
				// A partial that fills the whole screen: commit it instead of
				// letting it swallow the footer.
				this._partial = '';
				this._partialRows = 0;
			}
		}
		// Put the cursor back on the footer so the user can keep typing.
		buf += `${SHOW_CURSOR}\x1b[${this._rows};${this._cursorCol + 1}H`;
		this._rawWrite(buf);
	}

	private _renderFooter(): void {
		if (!this._active) return;
		const { text, cursorCol } = renderFooter({
			status: this._status,
			prompt: this._prompt,
			input: this._inputText,
			cursor: this._cursor,
		}, this._cols);
		this._cursorCol = cursorCol;
		const row = this._rows;
		// `ESC [?25h` keeps the caret visible even when a full-screen UI (or a
		// killed process) left the terminal with the cursor hidden.
		this._rawWrite(`${SHOW_CURSOR}\x1b[${row};1H\x1b[2K${text}\x1b[${row};${cursorCol + 1}H`);
	}

	private _scheduleRender(): void {
		if (!this._active || this._renderTimer) return;
		this._renderTimer = setTimeout(() => {
			this._renderTimer = undefined;
			this._renderFooter();
		}, this._throttleMs);
	}

	private _syncInput(): void {
		const line = this.rl.line ?? '';
		const cursor = this.rl.cursor ?? 0;
		if (line === this._inputText && cursor === this._cursor) return;
		this._inputText = line;
		this._cursor = cursor;
		this._scheduleRender();
	}

	/** Remember a submitted line for Up/Down recall. */
	private _rememberLine(line: string): void {
		const text = line ?? '';
		if (text.trim().length > 0 && this._history[this._history.length - 1] !== text) {
			this._history.push(text);
			if (this._history.length > 200) this._history.shift();
		}
		this._historyIdx = -1;
		this._historyDraft = '';
	}

	/** Handle a keypress: Up/Down walk the input history, anything else edits. */
	private _onKeypress(key: any): void {
		const isHistoryKey = !!key && (key.name === 'up' || key.name === 'down') && !key.ctrl && !key.meta && !key.shift;
		if (isHistoryKey) {
			this._browseHistory(key.name === 'up' ? -1 : 1);
		} else if (key && key.name !== 'return' && key.name !== 'enter') {
			// Editing breaks out of the history browse.
			this._historyIdx = -1;
			this._historyDraft = '';
		}
		this._syncInput();
	}

	/**
	 * Walk the submitted input history.
	 *
	 * Deliberately classic (bash) semantics: Up always recalls the previous
	 * line even when text is already typed. Node's readline treats Up as a
	 * prefix-filtered substring search, so typing `fix` and pressing Up showed
	 * nothing at all — which reads as "Up does not show the input history".
	 * `delta` is -1 for Up (older) and +1 for Down (newer).
	 */
	private _browseHistory(delta: -1 | 1): void {
		if (this._history.length === 0) return;
		if (delta < 0) {
			if (this._historyIdx === -1) {
				this._historyDraft = this.rl.line ?? '';
				this._historyIdx = this._history.length - 1;
			} else if (this._historyIdx > 0) {
				this._historyIdx--;
			} else {
				return; // already at the oldest entry
			}
			this._setLine(this._history[this._historyIdx]);
			return;
		}
		// Down: back towards the draft line.
		if (this._historyIdx === -1) return;
		if (this._historyIdx < this._history.length - 1) {
			this._historyIdx++;
			this._setLine(this._history[this._historyIdx]);
			return;
		}
		this._historyIdx = -1;
		this._setLine(this._historyDraft);
	}

	/** Replace the current input line and put the caret at its end. */
	private _setLine(text: string): void {
		(this.rl as any).line = text;
		(this.rl as any).cursor = text.length;
		this._inputText = text;
		this._cursor = text.length;
		this._scheduleRender();
	}

	private _onResize(): void {
		this._rows = this._out.rows || 24;
		this._cols = this._out.columns || 80;
		this._sink.columns = this._cols;
		this._sink.rows = this._rows;
		this._partialRows = this._measurePartialRows(this._partial);
		this._renderFooter();
	}
}
