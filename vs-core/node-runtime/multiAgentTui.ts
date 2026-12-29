/*---------------------------------------------------------------------------------------------
 *  Multi-Agent TUI controller (live terminal)
 *
 *  Splits the CLI into one pane per agent (alternate screen) and keeps a status
 *  bar at the bottom with the working path, isolation root and per-agent
 *  status. Falls back to plain line logging when stdout is not a TTY (piped /
 *  CI), so the same code path works in both environments.
 *--------------------------------------------------------------------------------------------*/

import * as readline from 'node:readline';
import {
	IAgentPaneState,
	ITuiState,
	renderScreen,
} from 'vs/workbench/contrib/agent/common/agentMultiAgentTui';
import { markTerminalOwned } from './terminalState';

export interface IMultiAgentTuiOptions {
	/** Enable the split-screen UI (only takes effect on a TTY). */
	enabled: boolean;
	agentCount: number;
	cwd: string;
	isolationRoot: string;
	worksTotal: number;
	title?: string;
	/** Output stream (defaults to process.stdout; injectable for tests). */
	out?: NodeJS.WriteStream;
	/** Input stream (defaults to process.stdin; injectable for tests). */
	input?: NodeJS.ReadStream;
	/** Plain fallback logger used when the TUI is disabled / not a TTY. */
	fallbackLog?: (agentIndex: number, agentName: string, line: string) => void;
	/** Called when the user submits a line in the pinned input row. */
	onSubmit?: (line: string) => void;
	/**
	 * Called when the user presses Ctrl+C.
	 *
	 * readline in terminal mode swallows Ctrl+C: with no `SIGINT` listener it
	 * just CLOSES the interface, which leaves the input row dead while the
	 * workflow keeps running — the exact "cannot exit" symptom. The owner must
	 * therefore always pass a handler that tears the run down.
	 */
	onInterrupt?: () => void;
}

const MAX_LINES_PER_PANE = 2000;
const RENDER_THROTTLE_MS = 30;

/** A writable that swallows everything readline renders. */
function createSink(out: NodeJS.WriteStream): any {
	const sink: any = {
		columns: out.columns || 120,
		rows: out.rows || 40,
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

export class MultiAgentTui {
	private readonly _out: NodeJS.WriteStream;
	private readonly _input: NodeJS.ReadStream;
	private readonly _sink: any;
	private readonly _state: ITuiState;
	private _started = false;
	private _renderTimer?: NodeJS.Timeout;
	private _resizeHandler?: () => void;
	private _rl?: readline.Interface;
	private readonly _keypressHandler = () => this._syncInput();
	/**
	 * Raw-mode state of the input stream BEFORE the TUI took it over.
	 *
	 * `readline.close()` restores the ORIGINAL termios (canonical + echo), which
	 * is right for a standalone run but wrong when the TUI was started on top of
	 * an owner that already had raw mode on (the REPL's pinned footer): that
	 * owner's readline is still alive and needs raw mode, so closing ours left
	 * the terminal echoing input itself and the owner's line editing dead.
	 */
	private _prevRaw = false;

	constructor(private readonly _opts: IMultiAgentTuiOptions) {
		this._out = _opts.out || process.stdout;
		this._input = _opts.input || process.stdin;
		this._sink = createSink(this._out);
		this._state = {
			title: _opts.title || 'Multi-Agent Workflow',
			round: 0,
			worksTotal: _opts.worksTotal,
			worksDone: 0,
			approved: 0,
			cwd: _opts.cwd,
			isolationRoot: _opts.isolationRoot,
			agents: Array.from({ length: Math.max(1, _opts.agentCount) }, (_, i) => ({
				index: i,
				name: `agent-${i + 1}`,
				status: 'IDLE',
				lines: [],
			})),
			input: { prompt: '> ', text: '', cursor: 0 },
		};
	}

	/** True when the split-screen UI is actually active. */
	get enabled(): boolean {
		return this._opts.enabled && !!this._out.isTTY;
	}

	start(): void {
		if (!this.enabled || this._started) return;
		this._started = true;
		markTerminalOwned(true);
		// Alternate screen + hidden cursor: the normal scrollback is untouched.
		this._out.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H');
		this._resizeHandler = () => this._render();
		this._out.on('resize', this._resizeHandler);
		// Input: readline owns line editing / history, its rendering goes to a
		// sink and the pinned input row draws `rl.line` / `rl.cursor` itself.
		if (this._input.isTTY) {
			this._prevRaw = (this._input as any).isRaw === true;
			this._rl = readline.createInterface({
				input: this._input,
				output: this._sink,
				terminal: true,
			});
			this._input.on('keypress', this._keypressHandler);
			this._rl.on('line', (line: string) => {
				this._state.input = { prompt: '> ', text: '', cursor: 0 };
				this._scheduleRender();
				this._opts.onSubmit?.(line);
			});
			// Ctrl+C: readline emits 'SIGINT' only when a listener exists —
			// without one it silently closes the interface and the workflow
			// keeps running with a dead input row. Always handle it.
			this._rl.on('SIGINT', () => {
				if (this._opts.onInterrupt) {
					this._opts.onInterrupt();
					return;
				}
				// No owner handler: restore the terminal and let the process-level
				// SIGINT handler (or the default kill) take over.
				this.stop();
				process.kill(process.pid, 'SIGINT');
			});
		}
		this._render();
	}

	stop(): void {
		if (!this._started) return;
		this._started = false;
		if (this._renderTimer) {
			clearTimeout(this._renderTimer);
			this._renderTimer = undefined;
		}
		if (this._resizeHandler) {
			this._out.off('resize', this._resizeHandler);
			this._resizeHandler = undefined;
		}
		if (this._rl) {
			this._input.off('keypress', this._keypressHandler);
			try { this._rl.close(); } catch { /* already closed */ }
			this._rl = undefined;
			// `rl.close()` restored the ORIGINAL termios (canonical + echo). If the
			// owner had raw mode on before we started (REPL footer), put it back:
			// otherwise the terminal echoes input itself and the owner's readline
			// (still alive) stops receiving per-key events — the "typing in the
			// terminal no longer wraps / echoes properly" symptom after Ctrl+C.
			if (this._prevRaw && this._input.isTTY) {
				try { this._input.setRawMode(true); } catch { /* best effort */ }
			}
			this._prevRaw = false;
			// `rl.close()` also PAUSES the shared stdin stream (readline's
			// close() → pause() → input.pause()). Without resuming it the owner
			// that handed the terminal over (the REPL footer's readline) never
			// receives another keypress: the prompt is on screen but Enter does
			// nothing, and with nothing else ref'd node exits right after the run.
			try { this._input.resume(); } catch { /* best effort */ }
		}
		// Restore cursor + main screen buffer.
		this._out.write('\x1b[?25h\x1b[?1049l');
		markTerminalOwned(false);
	}

	/** Append a log line to one agent's pane (or the plain fallback). */
	log(agentIndex: number, line: string): void {
		const agent = this._state.agents[agentIndex];
		if (!agent) return;
		if (!this.enabled) {
			this._opts.fallbackLog?.(agentIndex, agent.name, line);
			return;
		}
		for (const part of String(line).split('\n')) agent.lines.push(part);
		if (agent.lines.length > MAX_LINES_PER_PANE) {
			agent.lines.splice(0, agent.lines.length - MAX_LINES_PER_PANE);
		}
		this._scheduleRender();
	}

	setStatus(agentIndex: number, status: string): void {
		const agent = this._state.agents[agentIndex];
		if (!agent) return;
		agent.status = status;
		this._scheduleRender();
	}

	setRound(round: number): void {
		this._state.round = round;
		this._scheduleRender();
	}

	setProgress(worksDone: number, approved: number): void {
		this._state.worksDone = worksDone;
		this._state.approved = approved;
		this._scheduleRender();
	}

	setFooter(footer: string | undefined): void {
		this._state.footer = footer;
		this._scheduleRender();
	}

	/** Snapshot of the current state (used by tests). */
	get state(): ITuiState {
		return this._state;
	}

	private _syncInput(): void {
		if (!this._rl) return;
		const text = this._rl.line ?? '';
		const cursor = this._rl.cursor ?? 0;
		const cur = this._state.input;
		if (cur && cur.text === text && cur.cursor === cursor) return;
		this._state.input = { prompt: '> ', text, cursor };
		this._scheduleRender();
	}

	private _scheduleRender(): void {
		if (!this._started || this._renderTimer) return;
		this._renderTimer = setTimeout(() => {
			this._renderTimer = undefined;
			this._render();
		}, RENDER_THROTTLE_MS);
	}

	private _render(): void {
		if (!this._started) return;
		const cols = this._out.columns || 120;
		const rows = this._out.rows || 40;
		this._sink.columns = cols;
		this._sink.rows = rows;
		this._out.write(renderScreen(this._state, cols, rows));
	}
}
