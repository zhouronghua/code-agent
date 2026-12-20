/*---------------------------------------------------------------------------------------------
 *  Unit tests: MCP lookups are BOUNDED
 *
 *  PORTED FROM codex `baea587286` `Bound remote metadata lookups during executor and
 *  MCP discovery (#69297)` (mechanism: give every metadata lookup a single, small
 *  deadline that is SEPARATE from the ordinary per-request timeout; keep ordinary
 *  reads on their own budget; report which stage timed out).
 *
 *  THE DEFECT THIS PINS
 *  `agentMcp.ts` discovered servers at STARTUP, one after another, and neither
 *  transport bounded that phase:
 *
 *    - HttpMcpTransport passed the 5-minute per-TOOL budget
 *      (`DEFAULT_MCP_TOOL_TIMEOUT_MS = 300000`) to `initialize()` and
 *      `tools/list()` as well, so a gateway that accepts the TCP connection and
 *      then stalls held the CLI for up to 10 minutes per server
 *      (initialize + tools/list), sequentially for every configured server.
 *    - StdioMcpTransport had NO timer at all (`_request` is a bare promise), so an
 *      MCP child that spawned but never answered `initialize` hung the CLI
 *      FOREVER — no message, no error, no way out but Ctrl-C. The same unbounded
 *      promise hit every later `tools/call`.
 *    - `dispose()` cleared `_pending` without settling it, so a request in flight
 *      when the transport was torn down could never resolve either.
 *
 *  The measurements on this machine: real MCP discovery (dolphin 206 tools,
 *  opendisplay 33, weknora 11) completes in 34–231 ms, so a 10 s discovery
 *  deadline has ~40x headroom and can only misfire on a genuinely stalled server.
 *
 *  Run:
 *    npx esbuild tests/mcp-deadlines.test.ts --bundle --platform=node --target=node18 \
 *      --format=esm --outfile=/tmp/mcp-deadlines.mjs --tsconfig=tsconfig.json \
 *    && node /tmp/mcp-deadlines.mjs
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import {
	DEFAULT_MCP_DISCOVERY_TIMEOUT_MS,
	DEFAULT_MCP_TOOL_TIMEOUT_MS,
	McpTimeoutError,
	isMcpTimeoutError,
	resolveMcpBudgets,
	withMcpDeadline,
} from 'vs/workbench/contrib/agent/common/mcpRequestBudget';
import { createMcpTools } from 'vs/workbench/contrib/agent/common/agentMcp';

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
	return fs.mkdtempSync(path.join(os.tmpdir(), `ca-mcp-${tag}-`));
}

// ---------------------------------------------------------------------------
// 1. budgets: pure resolution + validation
// ---------------------------------------------------------------------------
console.log('\n[budgets] defaults and validation');

function budgetTests(): void {
	const d = resolveMcpBudgets({});
	eq(d.discoveryTimeoutMs, DEFAULT_MCP_DISCOVERY_TIMEOUT_MS, 'discovery deadline defaults to the shared constant');
	eq(d.toolTimeoutMs, DEFAULT_MCP_TOOL_TIMEOUT_MS, 'tool budget keeps its old 5-minute value');
	eq(DEFAULT_MCP_DISCOVERY_TIMEOUT_MS, 10_000, 'discovery deadline is the 10 s one codex picked');
	ok(d.discoveryTimeoutMs < d.toolTimeoutMs, 'discovery is far tighter than the per-tool budget');

	// An ordinary `timeoutMs` must NOT leak into the discovery deadline (this is
	// the exact bug in the old code: one budget was used for both phases).
	const custom = resolveMcpBudgets({ timeoutMs: 60_000 });
	eq(custom.toolTimeoutMs, 60_000, 'timeoutMs sets the tool budget');
	eq(custom.discoveryTimeoutMs, DEFAULT_MCP_DISCOVERY_TIMEOUT_MS,
		'a custom tool budget does not widen the discovery deadline');

	const both = resolveMcpBudgets({ timeoutMs: 60_000, discoveryTimeoutMs: 2_500 });
	eq(both.discoveryTimeoutMs, 2_500, 'discoveryTimeoutMs is honored');
	eq(both.toolTimeoutMs, 60_000, 'both budgets are kept independent');

	for (const bad of [0, -1, NaN, Infinity, undefined, null as any]) {
		const r = resolveMcpBudgets({ discoveryTimeoutMs: bad as any, timeoutMs: bad as any });
		eq(r.discoveryTimeoutMs, DEFAULT_MCP_DISCOVERY_TIMEOUT_MS,
			`invalid discoveryTimeoutMs (${String(bad)}) falls back to the default`);
		eq(r.toolTimeoutMs, DEFAULT_MCP_TOOL_TIMEOUT_MS,
			`invalid timeoutMs (${String(bad)}) falls back to the default`);
	}
}

// ---------------------------------------------------------------------------
// 2. withMcpDeadline: the pure primitive
// ---------------------------------------------------------------------------
console.log('\n[deadline] withMcpDeadline semantics');

async function deadlineTests(): Promise<void> {
	// A fast promise passes its value straight through.
	const value = await withMcpDeadline(Promise.resolve(42), {
		stage: 'tools/list', kind: 'discovery', timeoutMs: 200,
	});
	eq(value, 42, 'a promise that settles in time returns its value');

	// A fast rejection keeps its ORIGINAL error (not a timeout).
	let caught: unknown;
	try {
		await withMcpDeadline(Promise.reject(new Error('boom')), {
			stage: 'tools/list', kind: 'discovery', timeoutMs: 200,
		});
	} catch (e) {
		caught = e;
	}
	ok(caught instanceof Error && caught.message === 'boom', 'a fast rejection keeps its own error');
	ok(!isMcpTimeoutError(caught), 'a fast rejection is not reported as a timeout');

	// A stalled promise turns into a typed timeout that names the stage + budget.
	caught = undefined;
	const t0 = Date.now();
	try {
		await withMcpDeadline(new Promise(() => { /* never settles */ }), {
			stage: 'initialize', kind: 'discovery', timeoutMs: 120,
		});
	} catch (e) {
		caught = e;
	}
	const elapsed = Date.now() - t0;
	ok(isMcpTimeoutError(caught), 'a stalled promise rejects with McpTimeoutError');
	const err = caught as McpTimeoutError;
	eq(err.stage, 'initialize', 'the timeout names the stage that stalled');
	eq(err.kind, 'discovery', 'the timeout names the phase kind');
	eq(err.timeoutMs, 120, 'the timeout carries the budget that was exceeded');
	ok(err.message.includes('initialize') && err.message.includes('120'),
		'the message states the stage and the budget, not a bare "aborted"');
	ok(elapsed >= 100 && elapsed < 2000, `the deadline fires near its budget (took ${elapsed}ms)`);

	// A late rejection from the losing promise must not become an unhandled
	// rejection (that would crash Node with --unhandled-rejections=strict).
	let unhandled = 0;
	const onUnhandled = () => { unhandled++; };
	process.on('unhandledRejection', onUnhandled);
	let late: (e: Error) => void = () => { /* set below */ };
	const slow = new Promise<never>((_, reject) => { late = reject; });
	try {
		await withMcpDeadline(slow, { stage: 'tools/call', kind: 'call', timeoutMs: 60 });
	} catch { /* expected */ }
	late(new Error('late failure'));
	await sleep(60);
	process.off('unhandledRejection', onUnhandled);
	eq(unhandled, 0, 'a rejection that arrives after the deadline is swallowed, not unhandled');

	// The timer must not keep the loop alive after a fast settle.
	const fast = await withMcpDeadline(Promise.resolve('ok'), {
		stage: 'tools/call', kind: 'call', timeoutMs: 60_000,
	});
	eq(fast, 'ok', 'a long budget does not delay a fast result');
}

// ---------------------------------------------------------------------------
// 3. HTTP discovery: the startup hang
// ---------------------------------------------------------------------------
console.log('\n[http] discovery is bounded; tool calls keep their own budget');

interface HttpMock {
	url: string;
	calls: string[];
	close(): Promise<void>;
}

/**
 * Minimal streamable-HTTP MCP server.
 *   - `stall: 'all'`         → accepts the request and never answers
 *   - `stall: 'tools/list'`  → answers initialize, then stalls tools/list
 *   - `callDelayMs`          → delay before answering tools/call
 */
async function startHttpMock(opts: { stall?: 'all' | 'tools/list'; callDelayMs?: number }): Promise<HttpMock> {
	const calls: string[] = [];
	const server = http.createServer((req, res) => {
		let body = '';
		req.on('data', c => { body += c; });
		req.on('end', () => {
			let msg: any = {};
			try { msg = JSON.parse(body); } catch { /* ignore */ }
			const method = String(msg.method || 'unknown');
			calls.push(method);

			if (opts.stall === 'all') return;                       // never respond
			if (opts.stall === 'tools/list' && method === 'tools/list') return;

			if (method === 'notifications/initialized') {
				res.writeHead(202, { 'Content-Type': 'application/json' }).end('');
				return;
			}
			if (method === 'initialize') {
				res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'sess-1' });
				res.end(JSON.stringify({
					jsonrpc: '2.0', id: msg.id,
					result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock', version: '1' } },
				}));
				return;
			}
			if (method === 'tools/list') {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({
					jsonrpc: '2.0', id: msg.id,
					result: {
						tools: [
							{ name: 'fast', description: 'fast tool', inputSchema: { type: 'object', properties: {} } },
							{ name: 'slow', description: 'slow tool', inputSchema: { type: 'object', properties: {} } },
						],
					},
				}));
				return;
			}
			if (method === 'tools/call') {
				const delay = opts.callDelayMs ?? 0;
				const name = String(msg.params?.name ?? '');
				setTimeout(() => {
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({
						jsonrpc: '2.0', id: msg.id,
						result: { content: [{ type: 'text', text: `ok:${name}` }] },
					}));
				}, delay);
				return;
			}
			res.writeHead(404).end('');
		});
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
	const addr = server.address() as { port: number };
	return {
		url: `http://127.0.0.1:${addr.port}/mcp`,
		calls,
		close: () => new Promise<void>(resolve => {
			server.closeAllConnections?.();
			server.close(() => resolve());
		}),
	};
}

async function httpTests(): Promise<void> {
	// --- 3a. a gateway that accepts the connection and never answers ---------
	const stalled = await startHttpMock({ stall: 'all' });
	const logs: string[] = [];
	let t0 = Date.now();
	const stalledResult = await createMcpTools(
		[{ name: 'stalled', url: stalled.url }],
		m => logs.push(m),
		{ discoveryTimeoutMs: 250, timeoutMs: 30_000 },
	);
	let elapsed = Date.now() - t0;
	eq(stalledResult.tools.length, 0, 'a stalled server contributes no tools');
	ok(elapsed < 5_000, `discovery of a stalled server is bounded (took ${elapsed}ms, tool budget was 30s)`);
	ok(logs.some(l => l.includes('stalled') && l.includes('timed out')),
		'the log says the server TIMED OUT instead of reporting an empty success');
	ok(logs.some(l => l.includes('initialize')),
		'the log names the stalled stage (initialize)');
	ok(stalled.calls.includes('initialize'), 'the handshake was actually attempted');
	await stalled.close();

	// --- 3b. answers initialize, stalls tools/list ---------------------------
	const halfDead = await startHttpMock({ stall: 'tools/list' });
	const logs2: string[] = [];
	t0 = Date.now();
	const halfResult = await createMcpTools(
		[{ name: 'half', url: halfDead.url }],
		m => logs2.push(m),
		{ discoveryTimeoutMs: 250, timeoutMs: 30_000 },
	);
	elapsed = Date.now() - t0;
	eq(halfResult.tools.length, 0, 'a server stalled in tools/list contributes no tools');
	ok(elapsed < 5_000, `tools/list is bounded by the discovery deadline (took ${elapsed}ms)`);
	ok(logs2.some(l => l.includes('tools/list')),
		'the second stage reports tools/list specifically, not initialize');
	await halfDead.close();

	// --- 3c. sequential servers: N stalled servers cost N * deadline --------
	const s1 = await startHttpMock({ stall: 'all' });
	const s2 = await startHttpMock({ stall: 'all' });
	t0 = Date.now();
	await createMcpTools(
		[{ name: 's1', url: s1.url }, { name: 's2', url: s2.url }],
		() => { /* quiet */ },
		{ discoveryTimeoutMs: 200, timeoutMs: 30_000 },
	);
	elapsed = Date.now() - t0;
	ok(elapsed < 5_000,
		`two stalled servers cost ~2 deadlines, not 2 tool budgets (took ${elapsed}ms)`);
	await s1.close();
	await s2.close();

	// --- 3d. happy path still works ----------------------------------------
	const healthy = await startHttpMock({});
	const logs3: string[] = [];
	const healthyResult = await createMcpTools(
		[{ name: 'healthy', url: healthy.url }],
		m => logs3.push(m),
		{ discoveryTimeoutMs: 2_000, timeoutMs: 30_000 },
	);
	eq(healthyResult.tools.length, 2, 'a responsive server still registers all its tools');
	ok(logs3.some(l => l.includes('2/2 tools loaded')), 'the success line is unchanged');
	const fastTool = healthyResult.tools.find(t => t.name === 'fast')!;
	const fastOut = await fastTool.execute({});
	ok(fastOut.success && fastOut.output === 'ok:fast', 'a tool call returns the server result');
	await healthy.close();

	// --- 3e. a slow TOOL CALL is not killed by the discovery deadline --------
	// (codex: "Ordinary metadata reads keep their existing timeouts".)
	const slowServer = await startHttpMock({ callDelayMs: 600 });
	const slowResult = await createMcpTools(
		[{ name: 'slow-server', url: slowServer.url }],
		() => { /* quiet */ },
		{ discoveryTimeoutMs: 200, timeoutMs: 10_000 },
	);
	eq(slowResult.tools.length, 2, 'the slow-call server still discovers its tools');
	const slowTool = slowResult.tools.find(t => t.name === 'slow')!;
	const slowOut = await slowTool.execute({});
	ok(slowOut.success && slowOut.output === 'ok:slow',
		'a 600ms tools/call survives a 200ms discovery deadline (separate budgets)');
	await slowServer.close();
}

// ---------------------------------------------------------------------------
// 4. stdio: the infinity hang
// ---------------------------------------------------------------------------
console.log('\n[stdio] requests are bounded; a stalled child is killed');

/** Write a fake stdio MCP server to disk and return its path. */
function writeFakeStdioServer(dir: string, mode: 'stall' | 'serve', pidFile?: string): string {
	const file = path.join(dir, `server-${mode}.cjs`);
	if (mode === 'stall') {
		fs.writeFileSync(file, `
${pidFile ? `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));` : ''}
// Spawns fine, reads stdin forever, never answers a JSON-RPC request.
process.stdin.resume();
`);
		return file;
	}
	fs.writeFileSync(file, `
${pidFile ? `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));` : ''}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
	buf += d;
	let nl;
	while ((nl = buf.indexOf('\\n')) >= 0) {
		const line = buf.slice(0, nl);
		buf = buf.slice(nl + 1);
		if (!line.trim()) continue;
		let msg;
		try { msg = JSON.parse(line); } catch { continue; }
		const send = (result) => console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
		if (msg.method === 'initialize') {
			send({ protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake', version: '1' } });
		} else if (msg.method === 'tools/list') {
			send({ tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} } }] });
		} else if (msg.method === 'tools/call') {
			const name = (msg.params && msg.params.name) || '';
			const args = (msg.params && msg.params.arguments) || {};
			if (args.stall === true) continue;   // never answer
			setTimeout(() => send({ content: [{ type: 'text', text: 'stdio:' + name }] }), args.delayMs || 0);
		}
	}
});
process.stdin.resume();
`);
	return file;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
		const state = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[0];
		return state !== 'Z';
	} catch {
		return true;
	}
}

async function stdioTests(): Promise<void> {
	const dir = tmpDir('stdio');
	const pidFile = path.join(dir, 'stalled.pid');
	const stalledScript = writeFakeStdioServer(dir, 'stall', pidFile);

	// --- 4a. a child that never answers initialize ---------------------------
	const logs: string[] = [];
	const t0 = Date.now();
	const stalledResult = await createMcpTools(
		[{ name: 'stalled-stdio', command: process.execPath, args: [stalledScript] }],
		m => logs.push(m),
		{ discoveryTimeoutMs: 300, timeoutMs: 30_000 },
	);
	const elapsed = Date.now() - t0;
	eq(stalledResult.tools.length, 0, 'a stalled stdio server contributes no tools');
	ok(elapsed < 5_000,
		`a stdio child that never answers is bounded instead of hanging forever (took ${elapsed}ms)`);
	ok(logs.some(l => l.includes('timed out') && l.includes('initialize')),
		'the stdio log names the stalled stage and the timeout');
	const pid = parseInt(fs.readFileSync(pidFile, 'utf-8').trim(), 10);
	await sleep(200);
	ok(pid > 0 && !alive(pid), `the stalled child is reaped, not left running (pid ${pid})`);

	// --- 4b. responsive stdio server: discovery + a call slower than the
	//         discovery deadline -------------------------------------------
	const serveScript = writeFakeStdioServer(dir, 'serve');
	const okLogs: string[] = [];
	const served = await createMcpTools(
		[{ name: 'fake-stdio', command: process.execPath, args: [serveScript] }],
		m => okLogs.push(m),
		{ discoveryTimeoutMs: 1_000, timeoutMs: 10_000 },
	);
	eq(served.tools.length, 1, 'a responsive stdio server registers its tool');
	const echo = served.tools.find(t => t.name === 'echo')!;
	const out = await echo.execute({});
	ok(out.success && out.output === 'stdio:echo', 'the stdio tool call returns the server result');

	// A call on a 300ms discovery deadline still gets its own (tool) budget:
	// the fake server takes 500ms to answer this one.
	const slowServed = await createMcpTools(
		[{ name: 'fake-stdio-slow', command: process.execPath, args: [serveScript] }],
		() => { /* quiet */ },
		{ discoveryTimeoutMs: 300, timeoutMs: 10_000 },
	);
	const echo2 = slowServed.tools.find(t => t.name === 'echo')!;
	const callStart = Date.now();
	const slowOut = await echo2.execute({ delayMs: 500 });
	const callElapsed = Date.now() - callStart;
	ok(slowOut.success && slowOut.output === 'stdio:echo',
		'a stdio tools/call slower than the discovery deadline still completes');
	ok(callElapsed >= 400,
		`the slow call really did outlast the 300ms discovery deadline (took ${callElapsed}ms)`);

	// ... and a call the child NEVER answers is bounded by the tool budget
	// instead of hanging the agent loop forever.
	const stallServed = await createMcpTools(
		[{ name: 'fake-stdio-stall-call', command: process.execPath, args: [serveScript] }],
		() => { /* quiet */ },
		{ discoveryTimeoutMs: 1_000, timeoutMs: 300 },
	);
	const echo3 = stallServed.tools.find(t => t.name === 'echo')!;
	const stallStart = Date.now();
	const stallOut = await echo3.execute({ stall: true });
	const stallElapsed = Date.now() - stallStart;
	ok(!stallOut.success, 'a tools/call the child never answers fails instead of hanging');
	ok(`${stallOut.error}`.includes('timed out') && `${stallOut.error}`.includes('tools/call'),
		`the failure names the stalled call and the budget (${stallOut.error})`);
	ok(stallElapsed >= 250 && stallElapsed < 5_000,
		`the call timeout fires near the 300ms tool budget (took ${stallElapsed}ms)`);
	for (const t of stallServed.transports as any[]) t.dispose();

	for (const t of served.transports as any[]) t.dispose();
	for (const t of slowServed.transports as any[]) t.dispose();
	fs.rmSync(dir, { recursive: true, force: true });
}

(async () => {
	budgetTests();
	await deadlineTests();
	await httpTests();
	await stdioTests();

	console.log(`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: ${passed} passed, ${failed} failed\n`);
	process.exit(failed === 0 ? 0 : 1);
})().catch(err => {
	console.error('UNEXPECTED FAILURE:', err);
	process.exit(1);
});
