/*---------------------------------------------------------------------------------------------
 *  Multi-Agent TUI controller (live terminal)
 *
 *  Splits the CLI into one pane per agent (alternate screen) and keeps a status
 *  bar at the bottom with the working path, isolation root and per-agent
 *  status. Falls back to plain line logging when stdout is not a TTY (piped /
 *  CI), so the same code path works in both environments.
 *--------------------------------------------------------------------------------------------*/

import {
	IAgentPaneState,
	ITuiState,
	renderScreen,
} from 'vs/workbench/contrib/agent/common/agentMultiAgentTui';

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
	/** Plain fallback logger used when the TUI is disabled / not a TTY. */
	fallbackLog?: (agentIndex: number, agentName: string, line: string) => void;
}

const MAX_LINES_PER_PANE = 2000;
const RENDER_THROTTLE_MS = 30;

export class MultiAgentTui {
	private readonly _out: NodeJS.WriteStream;
	private readonly _state: ITuiState;
	private _started = false;
	private _renderTimer?: NodeJS.Timeout;
	private _resizeHandler?: () => void;

	constructor(private readonly _opts: IMultiAgentTuiOptions) {
		this._out = _opts.out || process.stdout;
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
		};
	}

	/** True when the split-screen UI is actually active. */
	get enabled(): boolean {
		return this._opts.enabled && !!this._out.isTTY;
	}

	start(): void {
		if (!this.enabled || this._started) return;
		this._started = true;
		// Alternate screen + hidden cursor: the normal scrollback is untouched.
		this._out.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H');
		this._resizeHandler = () => this._render();
		this._out.on('resize', this._resizeHandler);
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
		// Restore cursor + main screen buffer.
		this._out.write('\x1b[?25h\x1b[?1049l');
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
		this._out.write(renderScreen(this._state, cols, rows));
	}
}
