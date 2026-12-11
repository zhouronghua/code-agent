/*---------------------------------------------------------------------------------------------
 *  Unit tests: one-shot command termination kills the PROCESS TREE
 *
 *  PORTED FROM codex `142cc38efc` `Clean up local stdio MCP descendants on Unix`
 *  (mechanism: signal the process GROUP, give it a grace period, escalate to
 *  SIGKILL) — applied here to `run_terminal` / `poll`, which is where code-agent
 *  spawns one-shot commands.
 *
 *  THE DEFECT THIS PINS
 *  `NodeTerminalService.dispose()` did `proc.kill()`, i.e. SIGTERM to the `sh -c`
 *  wrapper only. Everything that wrapper started — a pipeline stage, a build's
 *  compiler children, anything the command backgrounded — kept running after
 *  `run_terminal` had already reported `[Command timed out after 30000ms]` or
 *  after `/cancel`. So the tool told the model (and the human) that the command
 *  stopped while the work continued: leaked compilers burn the machine, keep
 *  writing into the workspace, and hold ports/locks that the NEXT command then
 *  trips over. `poll` makes it worse — every timed-out attempt leaves another
 *  live check behind.
 *
 *  A descendant can also ignore SIGTERM; the group needs the SIGKILL escalation,
 *  otherwise the leak survives the fix.
 *
 *  Run:
 *    npx esbuild tests/terminal-tree-kill.test.ts --bundle --platform=node --target=node18 \
 *      --format=esm --outfile=/tmp/terminal-tree.mjs --tsconfig=tsconfig.json \
 *    && node /tmp/terminal-tree.mjs
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { NodeTerminalService, killTrackedCommandTrees } from '../vs-core/node-runtime/nodeTerminalService';
import { RunTerminalTool } from 'vs/workbench/contrib/agent/common/tools/runTerminal';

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

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function tmpDir(tag: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), `ca-term-${tag}-`));
}

/**
 * Is this pid still a RUNNING process?
 *
 * A zombie (state `Z`) is already dead — it cannot run code, write files or hold
 * a port; it is only waiting for its parent (or PID 1 in a non-reaping
 * container) to be reaped, and `kill(pid, 0)` still succeeds for it. Counting a
 * zombie as "alive" would make this suite claim a leak that does not exist.
 */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
		// `pid (comm) STATE ...` — comm may contain spaces/parens, so read after the last ')'.
		const state = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[0];
		return state !== 'Z';
	} catch {
		// No procfs (non-Linux): the signal-0 probe is all we have.
		return true;
	}
}

function readPid(file: string): number {
	try {
		return parseInt(fs.readFileSync(file, 'utf-8').trim(), 10) || 0;
	} catch {
		return 0;
	}
}

const HAS_POSIX = process.platform !== 'win32';

/** Start a command on an instance and hand back the instance + collected output. */
function start(service: NodeTerminalService, cwd: string, command: string) {
	const instance = service.createTerminal({ config: { name: 'test', cwd, isFeatureTerminal: true } });
	const chunks: string[] = [];
	let exited = false;
	instance.onData(data => chunks.push(data));
	instance.onExit(() => { exited = true; });
	instance.sendText(command, true);
	return {
		instance,
		output: () => chunks.join(''),
		hasExited: () => exited,
	};
}

// ---------------------------------------------------------------------------
// 1. the happy path must survive the change
// ---------------------------------------------------------------------------
console.log('\n[terminal] happy path is unchanged');

async function happyPath(): Promise<void> {
	const dir = tmpDir('ok');
	const service = new NodeTerminalService(dir);
	const run = start(service, dir, 'echo hello-tree');
	await sleep(400);
	ok(run.hasExited(), 'the command exits normally');
	ok(run.output().includes('hello-tree'), 'stdout is captured from the detached child');
	// A dispose AFTER the process exited must be a no-op (it must not signal a
	// group id that the OS may already have re-used).
	let threw = false;
	try { run.instance.dispose(); run.instance.dispose(); } catch { threw = true; }
	ok(!threw, 'disposing an already-finished instance is safe (and idempotent)');
	fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 2. dispose() must kill descendants, not just the `sh -c` wrapper
// ---------------------------------------------------------------------------
console.log('\n[terminal] dispose kills the whole process tree');

async function disposeKillsTree(): Promise<void> {
	if (!HAS_POSIX) { console.log('  SKIP: POSIX only'); return; }
	const dir = tmpDir('tree');
	const marker = path.join(dir, 'leaked.txt');
	const service = new NodeTerminalService(dir);

	// Outer `sh -c` runs the inner one, so the writer is a GRANDCHILD and the
	// outer shell cannot `exec` it away. Killing only the wrapper leaves the
	// grandchild running long enough to write the marker.
	const run = start(service, dir, `sh -c "sleep 0.7; echo leaked > '${marker}'"; sleep 5`);
	await sleep(200);
	run.instance.dispose();

	await sleep(1200);
	ok(!fs.existsSync(marker), 'the descendant did not survive dispose() — the process GROUP was signalled');
	fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 3. a SIGTERM-ignoring descendant needs the SIGKILL escalation
// ---------------------------------------------------------------------------
console.log('\n[terminal] TERM-ignoring descendant is escalated to SIGKILL');

async function escalation(): Promise<void> {
	if (!HAS_POSIX) { console.log('  SKIP: POSIX only'); return; }
	const dir = tmpDir('esc');
	const pidFile = path.join(dir, 'pid');
	const service = new NodeTerminalService(dir, 250);

	// The descendant ignores SIGTERM and keeps re-spawning `sleep`, so only
	// SIGKILL ends it.
	const run = start(service, dir, `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; while :; do sleep 0.1; done' & wait`);
	await sleep(400);

	const pid = readPid(pidFile);
	ok(pid > 0, 'the descendant reported its pid');
	ok(alive(pid), 'the descendant is running before dispose');

	run.instance.dispose();
	await sleep(120); // < grace: still alive only because it ignores SIGTERM
	ok(alive(pid), 'SIGTERM alone does not stop a TERM-ignoring descendant (so the escalation is required)');

	await sleep(700); // > grace
	ok(!alive(pid), 'the descendant is gone after the SIGKILL escalation');

	fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 4. run_terminal's timeout path kills descendants too
// ---------------------------------------------------------------------------
console.log('\n[terminal] run_terminal timeout kills descendants');

async function timeoutKillsTree(): Promise<void> {
	if (!HAS_POSIX) { console.log('  SKIP: POSIX only'); return; }
	const dir = tmpDir('timeout');
	const marker = path.join(dir, 'leaked.txt');
	const service = new NodeTerminalService(dir);
	const tool = new RunTerminalTool(service, dir);

	const result = await tool.execute({
		command: `sh -c "sleep 0.8; echo leaked > '${marker}'"; sleep 5`,
		timeout: 250,
		_toolCallId: 'timeout-1',
	});

	eq(result.success, true, 'a timed-out command is still reported (unchanged contract)');
	ok(result.output.includes('timed out'), 'the timeout is stated in the output');

	await sleep(1300);
	ok(!fs.existsSync(marker), 'nothing the timed-out command spawned is still running');

	fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 5. /cancel (abort) path kills descendants too
// ---------------------------------------------------------------------------
console.log('\n[terminal] abort path kills descendants');

async function abortKillsTree(): Promise<void> {
	if (!HAS_POSIX) { console.log('  SKIP: POSIX only'); return; }
	const dir = tmpDir('abort');
	const marker = path.join(dir, 'leaked.txt');
	const service = new NodeTerminalService(dir);
	const tool = new RunTerminalTool(service, dir);

	const controller = new AbortController();
	const pending = tool.execute({
		command: `sh -c "sleep 0.8; echo leaked > '${marker}'"; sleep 5`,
		timeout: 30000,
		_toolCallId: 'abort-1',
	}, controller.signal);

	await sleep(250);
	controller.abort();

	const result = await pending;
	eq(result.success, false, 'a cancelled call is reported as cancelled');
	ok(!!result.error && /cancel/i.test(result.error), 'the error says it was cancelled');

	await sleep(1300);
	ok(!fs.existsSync(marker), 'nothing the cancelled command spawned is still running');

	fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 6. the CLI exiting must not orphan a running command tree
// ---------------------------------------------------------------------------
console.log('\n[terminal] exit hook drains live command trees');

async function exitHook(): Promise<void> {
	if (!HAS_POSIX) { console.log('  SKIP: POSIX only'); return; }
	const dir = tmpDir('exit');
	const marker = path.join(dir, 'leaked.txt');
	const pidFile = path.join(dir, 'pid');
	const service = new NodeTerminalService(dir);

	// A `detached` child no longer receives the terminal's SIGINT, so the CLI's
	// own exit has to stop it; otherwise Ctrl-C during run_terminal would orphan
	// the command it was running.
	start(service, dir, `sh -c "echo \\$\\$ > '${pidFile}'; sleep 0.8; echo leaked > '${marker}'"; sleep 5`);
	await sleep(300);

	const pid = readPid(pidFile);
	ok(pid > 0, 'the command tree reported a pid');
	ok(alive(pid), 'it is running before the exit hook');
	killTrackedCommandTrees();
	await sleep(100);
	ok(!alive(pid), 'the running tree is gone after the exit hook');

	await sleep(900);
	ok(!fs.existsSync(marker), 'nothing it scheduled still runs (no orphan on CLI exit)');
	fs.rmSync(dir, { recursive: true, force: true });
}

(async () => {
	await happyPath();
	await disposeKillsTree();
	await escalation();
	await timeoutKillsTree();
	await abortKillsTree();
	await exitHook();

	console.log(`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: ${passed} passed, ${failed} failed\n`);
	process.exit(failed === 0 ? 0 : 1);
})().catch(err => {
	console.error('UNEXPECTED FAILURE:', err);
	process.exit(1);
});
