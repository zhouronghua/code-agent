/*---------------------------------------------------------------------------------------------
 *  Terminal state restoration (shell context after a full-screen UI)
 *
 *  Two UIs take over the terminal: the pinned footer (DECSTBM scroll region on
 *  rows 1..rows-1 + raw mode) and the multi-agent TUI (alternate screen +
 *  hidden cursor + raw mode). Each restores what it changed when it stops, but
 *  a process can exit WITHOUT unwinding them:
 *
 *    - the stdin stream is left PAUSED by the TUI's `readline.close()`, so the
 *      owner readline never receives another keypress and the event loop
 *      drains: node exits right after the run, straight out of the footer;
 *    - Ctrl+C / SIGTERM, `holdExit()`'s backstop `process.exit()`, and the
 *      fatal-error path never reach `footer.dispose()`.
 *
 *  What the user then inherits is not raw mode (libuv restores the termios on
 *  exit) but the DECSTBM scroll region: the last row stays outside the region,
 *  so pressing Enter in the shell no longer scrolls/prints a newline — the
 *  "Enter does not newline after the multi-agent run finished" symptom reported
 *  from session session_1798521883223_hnuj9u.
 *
 *  `installTerminalRestore()` registers one synchronous hook on process exit
 *  that puts the terminal back to a plain shell: full-screen scroll region,
 *  cursor visible, alternate screen left, bracketed paste off, and raw mode
 *  disabled when it is still on.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';

/**
 * Escape sequences that undo everything the two UIs change.
 *
 * Order matters: leave the alternate screen first (it switches buffers), then
 * reset the scroll region on the normal screen, then show the cursor.
 * `?2004l` is defensive (bracketed paste is never enabled here, and a no-op
 * when it already is off).
 */
export const TERMINAL_RESTORE_SEQUENCE = '\x1b[?1049l\x1b[r\x1b[?25h\x1b[?2004l';

let _installed = false;
/** Set by the UIs while they own the terminal (footer active / TUI started). */
let _terminalOwned = false;

/** The owner (footer or TUI) took the terminal: exit must restore it. */
export function markTerminalOwned(owned: boolean): void {
	_terminalOwned = owned;
}

export function terminalOwned(): boolean {
	return _terminalOwned;
}

/**
 * Write the restore sequence synchronously and leave raw mode.
 *
 * Synchronous on purpose: `fs.writeSync` still works inside a `process.on('exit')`
 * handler, where async stdout writes are dropped.
 */
export function restoreTerminalSync(
	out: NodeJS.WriteStream = process.stdout,
	input: NodeJS.ReadStream = process.stdin,
): void {
	try {
		if (input && (input as any).isTTY && (input as any).isRaw) input.setRawMode(false);
	} catch { /* best effort */ }
	try {
		if (!(out as any).isTTY) return;
		const fd = (out as any).fd;
		if (typeof fd === 'number') fs.writeSync(fd, TERMINAL_RESTORE_SEQUENCE);
	} catch { /* best effort */ }
}

/**
 * Install the process-exit restore hook (idempotent).
 *
 * Called once from `main()` for an interactive run; the hook is a no-op when
 * no UI ever owned the terminal, so piped/batch runs are unaffected.
 */
export function installTerminalRestore(): void {
	if (_installed) return;
	_installed = true;
	process.on('exit', () => {
		if (!_terminalOwned) return;
		_terminalOwned = false;
		restoreTerminalSync();
	});
}

/**
 * Restore the terminal when the process is killed by a signal.
 *
 * Node does NOT run `exit` handlers for a signal-terminated process, and with
 * tracing disabled nothing else installs a SIGINT/SIGTERM handler — so `kill`
 * (or a Ctrl+C on a cooked terminal) left the alternate screen up, the cursor
 * hidden and the scroll region from the pinned footer. Install our own handler
 * for the signals nobody else listens to; when tracing is enabled its handler
 * is registered first and already exits through `process.exit()`, which does
 * fire the `exit` hook above.
 */
export function installSignalTerminalRestore(): void {
	const signals: Array<[NodeJS.Signals, number]> = [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]];
	for (const [sig, code] of signals) {
		if (process.listenerCount(sig) > 0) continue;
		process.once(sig, () => {
			if (_terminalOwned) {
				_terminalOwned = false;
				restoreTerminalSync();
			}
			process.exit(code);
		});
	}
}
