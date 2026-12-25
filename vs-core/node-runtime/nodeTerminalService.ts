/*---------------------------------------------------------------------------------------------
 *  Node.js implementation of ITerminalService (uses child_process)
 *
 *  ONE-SHOT COMMANDS, KILLED AS A TREE
 *  `run_terminal` and `poll` each spawn `sh -c <command>` and then drop the
 *  instance on completion, on timeout and on `/cancel`. Disposal used to send
 *  SIGTERM to that `sh` process alone (`proc.kill()`), which is not the command:
 *  a pipeline, a backgrounded job, or a build's compiler children all outlive
 *  the wrapper. The tool then reported "Command timed out" while the work kept
 *  running — leaked compilers, half-written build trees, and ports/locks the
 *  next command trips over. `poll` multiplied it: every timed-out attempt left
 *  another live check behind.
 *
 *  Mechanism ported from codex `142cc38efc` (`Clean up local stdio MCP
 *  descendants on Unix`): put the child in its own process group, signal the
 *  GROUP, and escalate to SIGKILL after a grace period so a descendant that
 *  ignores SIGTERM cannot survive. `detached` is what creates the group; with
 *  piped stdio nothing else about the run changes (there is no TTY to detach
 *  from).
 *--------------------------------------------------------------------------------------------*/

import { spawn, ChildProcess } from 'node:child_process';
import { Emitter } from '../base/common/event';
import { ITerminalService, ITerminalInstance, ICreateTerminalOptions } from '../workbench/contrib/terminal/browser/terminal';

/** How long a signalled process group gets to exit before SIGKILL. */
export const DEFAULT_KILL_GRACE_MS = 2000;

const IS_WINDOWS = process.platform === 'win32';

/**
 * Signal a whole process group. Returns false when the group cannot be
 * addressed (already gone, or on Windows where there are no such groups).
 */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
	if (IS_WINDOWS || !pid) return false;
	try {
		process.kill(-pid, signal);
		return true;
	} catch {
		return false;
	}
}

/**
 * Signal a child's whole process group.
 *
 * On POSIX the child is spawned `detached`, which makes it the leader of a new
 * group whose id equals its pid — so `-pid` addresses the wrapper AND everything
 * it started. On Windows there are no process groups to address this way, so the
 * direct child is all that can be signalled.
 */
function signalTree(proc: ChildProcess, signal: NodeJS.Signals): void {
	const pid = proc.pid;
	if (!pid) return;

	// The FALLBACK is only for the leader itself: use it when the group could not
	// be addressed at all, or on Windows.
	if (signalGroup(pid, signal)) return;
	try { proc.kill(signal); } catch { /* already exited */ }
}

/** Has this child already finished? Signalling a re-used pid must be impossible. */
function finished(proc: ChildProcess): boolean {
	return proc.exitCode !== null || proc.signalCode !== null;
}

/**
 * One-shot commands that are still running.
 *
 * WHY THIS EXISTS. `detached` moves the child into its OWN session, which is what
 * makes the process group addressable — and also means it no longer receives the
 * SIGINT that the terminal sends to the CLI's foreground group. Ctrl-C during a
 * long `run_terminal` would therefore orphan the command instead of stopping it.
 * The registry is drained synchronously from the process `exit` event (which also
 * covers `process.exit(130)` paths and batch mode), so the CLI never leaves a
 * running tree behind.
 */
const LIVE_COMMANDS = new Set<ChildProcess>();
let exitHookInstalled = false;

function trackCommand(child: ChildProcess): void {
	LIVE_COMMANDS.add(child);
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	// `exit` handlers must be synchronous: SIGKILL is.
	process.once('exit', () => { killTrackedCommandTrees(); });
}

/** SIGKILL every command tree the CLI started. Exported for the exit hook's test. */
export function killTrackedCommandTrees(): void {
	for (const child of LIVE_COMMANDS) {
		if (finished(child)) continue;
		// Group first (the whole tree), the leader only as a fallback.
		if (!signalGroup(child.pid || 0, 'SIGKILL')) {
			try { child.kill('SIGKILL'); } catch { /* already gone */ }
		}
	}
	LIVE_COMMANDS.clear();
}

export class NodeTerminalService implements ITerminalService {
	readonly _serviceBrand: undefined;

	private readonly _defaultCwd: string;

	/**
	 * @param cwd default working directory.
	 * @param _killGraceMs how long a signalled group may take to exit before it is
	 * SIGKILLed. Configurable so a test can prove the escalation quickly.
	 * @param _defaultEnv environment layered over `process.env` for every command
	 * (used by the multi-agent framework to isolate each agent's terminal).
	 */
	constructor(
		cwd: string,
		private readonly _killGraceMs = DEFAULT_KILL_GRACE_MS,
		private readonly _defaultEnv?: Record<string, string>,
	) {
		this._defaultCwd = cwd;
	}

	createTerminal(options?: ICreateTerminalOptions): ITerminalInstance {
		const cwd = options?.config?.cwd || this._defaultCwd;
		const env = options?.config?.env || this._defaultEnv;
		// Captured here: the methods of the returned literal run with `this` bound
		// to that literal, not to this service — reading `this._killGraceMs` inside
		// `dispose()` yields undefined, and setTimeout(fn, undefined) is 0 ms, i.e.
		// an immediate SIGKILL with no grace at all.
		const killGraceMs = this._killGraceMs;

		const onDataEmitter = new Emitter<string>();
		const onExitEmitter = new Emitter<{ code?: number } | undefined>();

		let proc: ChildProcess | null = null;
		let escalation: NodeJS.Timeout | undefined;

		const clearEscalation = () => {
			if (escalation) {
				clearTimeout(escalation);
				escalation = undefined;
			}
		};

		return {
			onData: onDataEmitter.event,
			onExit: onExitEmitter.event,
			sendText(text: string, addNewLine?: boolean) {
				const cmd = addNewLine !== false ? text : text;
				const child = spawn('sh', ['-c', cmd], {
					cwd,
					env,
					stdio: ['pipe', 'pipe', 'pipe'],
					// New process group (POSIX) so the whole command tree can be
					// signalled. stdio is piped, so nothing else changes.
					detached: !IS_WINDOWS,
				});
				proc = child;
				trackCommand(child);

				child.stdout?.on('data', (data: Buffer) => {
					onDataEmitter.fire(data.toString());
				});

				child.stderr?.on('data', (data: Buffer) => {
					onDataEmitter.fire(data.toString());
				});

				child.on('exit', (code) => {
					LIVE_COMMANDS.delete(child);
					// The LEADER exiting does not mean the group is empty: a
					// backgrounded grandchild can still be running. Only drop a
					// pending escalation when the group itself is gone.
					if (escalation && !signalGroup(child.pid || 0, 0)) clearEscalation();
					onExitEmitter.fire({ code: code ?? undefined });
				});

				child.on('error', (err) => {
					LIVE_COMMANDS.delete(child);
					clearEscalation();
					onDataEmitter.fire(`Error: ${err.message}\n`);
					onExitEmitter.fire({ code: 1 });
				});
			},
			dispose() {
				const child = proc;
				if (child && !finished(child)) {
					// Grace first (a shell and its children get to clean up), then
					// SIGKILL the group: a descendant that ignores SIGTERM otherwise
					// outlives the tool call that "cancelled" it.
					signalTree(child, 'SIGTERM');
					clearEscalation();
					escalation = setTimeout(() => {
						escalation = undefined;
						// The group can outlive its leader, so the leader's exit is
						// not a reason to skip this.
						if (IS_WINDOWS) {
							if (!finished(child)) signalTree(child, 'SIGKILL');
						} else {
							signalGroup(child.pid || 0, 'SIGKILL');
						}
					}, killGraceMs);
					// Never keep the CLI alive just to escalate a kill.
					escalation.unref?.();
				}
				proc = null;
				onDataEmitter.dispose();
				onExitEmitter.dispose();
			},
		};
	}
}
