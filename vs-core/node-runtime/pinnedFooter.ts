/*---------------------------------------------------------------------------------------------
 *  Pinned footer controller (live terminal)
 *
 *  Keeps the LAST terminal row as a footer that agent output can never scroll
 *  away:
 *
 *      ┌──────────────────────────────────────────────────────────┐
 *      │  agent output scrolls here (DECSTBM scroll region)       │
 *      │  ...                                                     │
 *      ├──────────────────────────────────────────────────────────┤
 *      │ Agent · running · run_terminal │ Agent> typed input█     │  <- pinned
 *      └──────────────────────────────────────────────────────────┘
 *
 *  HOW IT WORKS
 *    - `\x1b[1;<rows-1>r` confines scrolling to rows 1..rows-1. The last row is
 *      outside the scroll region, so a line feed at the bottom of the region
 *      scrolls the output and leaves the footer untouched.
 *    - `process.stdout.write` is routed through `write()`, which splits the
 *      text into complete lines (written into the scroll region) and a trailing
 *      partial line (kept on the region's last row). The cursor is then put
 *      back on the footer.
 *    - Input is read by a `readline` interface whose `output` is a SINK: the
 *      line editing / history / completion state machine still runs, but its
 *      own rendering is discarded. The footer renders `rl.line` / `rl.cursor`
 *      itself, so the input line is always the pinned row.
 *
 *  When stdout or stdin is not a TTY (piped / CI), the footer is disabled and
 *  every write passes straight through — the same code path works headless.
 *--------------------------------------------------------------------------------------------*/

import * as readline from 'node:readline';
import { renderFooter } from 'vs/workbench/contrib/agent/common/agentFooter';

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
	/** Output queued while a flush is in progress. */
	private _pending = '';

	private _renderTimer?: ReturnType<typeof setTimeout>;
	private _resizeHandler?: () => void;
	private readonly _keypressHandler = () => this._syncInput();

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
		});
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

		this._applyScrollRegion();
		this._renderFooter();
	}

	stop(): void {
		if (!this._active) return;
		this._active = false;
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
			this._rawWrite(this._partial + '\r\n');
			this._partial = '';
		}
		// Reset the scroll region and clear the footer row.
		this._rawWrite(`\x1b[r\x1b[${this._rows};1H\x1b[2K`);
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
		this._applyScrollRegion();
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

	private _applyScrollRegion(): void {
		const bottom = Math.max(1, this._rows - 1);
		this._rawWrite(`\x1b[1;${bottom}r`);
	}

	private _flushOutput(): void {
		if (!this._pending) return;
		const text = this._pending;
		this._pending = '';

		const combined = this._partial + text;
		const parts = combined.split('\n');
		this._partial = parts.pop() ?? '';
		const complete = parts;

		const regionBottom = Math.max(1, this._rows - 1);
		let buf = `\x1b[${regionBottom};1H\x1b[2K`;
		for (const line of complete) {
			buf += line.replace(/\r$/, '') + '\r\n';
		}
		buf += this._partial;
		// Put the cursor back on the footer so the user can keep typing.
		buf += `\x1b[${this._rows};${this._cursorCol + 1}H`;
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
		this._rawWrite(`\x1b[${row};1H\x1b[2K${text}\x1b[${row};${cursorCol + 1}H`);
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

	private _onResize(): void {
		this._rows = this._out.rows || 24;
		this._cols = this._out.columns || 80;
		this._sink.columns = this._cols;
		this._sink.rows = this._rows;
		this._applyScrollRegion();
		this._renderFooter();
	}
}
