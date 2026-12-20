/*---------------------------------------------------------------------------------------------
 *  MCP request budgets — bounded metadata lookups, separate from tool calls
 *
 *  PORTED FROM codex `baea587286` `Bound remote metadata lookups during executor and MCP
 *  discovery (#69297)`. Mechanism: a metadata lookup (handshake, list, discovery) gets its
 *  OWN small deadline — covering connection setup + the RPC itself — while ordinary
 *  requests keep their existing, much longer budget. A timeout must say WHICH stage and
 *  WHICH budget it exceeded instead of surfacing as a bare "operation was aborted".
 *
 *  WHY THIS EXISTS IN code-agent
 *  `agentMcp.ts` discovers every configured MCP server at STARTUP, sequentially, and
 *  neither transport bounded that phase:
 *
 *    - HttpMcpTransport passed the 5-minute per-TOOL budget to `initialize()` and
 *      `tools/list()` too, so a gateway that accepted the TCP connection and then
 *      stalled held the CLI for up to 10 minutes per server (initialize + tools/list),
 *      one stalled server after another.
 *    - StdioMcpTransport had no timer at all: an MCP child that spawned but never
 *      answered `initialize` hung the CLI forever — no message, no error, no way out
 *      but Ctrl-C. The same unbounded promise hit every later `tools/call`.
 *
 *  Measured on this machine: real discovery (dolphin 206 tools, opendisplay 33,
 *  weknora 11) finishes in 34–231 ms, so a 10 s discovery deadline has ~40x headroom
 *  and can only fire on a genuinely stalled server.
 *--------------------------------------------------------------------------------------------*/

/** Deadline for ONE MCP metadata lookup (initialize / tools/list). codex: 10 s. */
export const DEFAULT_MCP_DISCOVERY_TIMEOUT_MS = 10_000;

/** Budget for ONE MCP tool call — unchanged from the pre-existing 5 minutes. */
export const DEFAULT_MCP_TOOL_TIMEOUT_MS = 300_000;

/** Which budget applies: metadata lookups vs actual work. */
export type McpStageKind = 'discovery' | 'call';

export interface IMcpBudgets {
	readonly discoveryTimeoutMs: number;
	readonly toolTimeoutMs: number;
}

export interface IMcpBudgetInput {
	/** Per-tool-call budget (old `McpLoadOptions.timeoutMs`). */
	timeoutMs?: number;
	/** Per-metadata-lookup deadline; defaults to 10 s. */
	discoveryTimeoutMs?: number;
}

/** What timed out: the JSON-RPC stage, the budget it exceeded, and which budget. */
export interface IMcpDeadline {
	/** JSON-RPC method, e.g. `initialize`, `tools/list`, `tools/call`. */
	stage: string;
	kind: McpStageKind;
	timeoutMs: number;
}

/**
 * A bounded MCP lookup exceeded its budget.
 *
 * Carries the stage and the budget so the caller (and the startup log) can tell
 * "the gateway never answered the handshake" from "the gateway hung mid-call" —
 * the distinction the old bare abort message could not make.
 */
export class McpTimeoutError extends Error {
	constructor(
		readonly stage: string,
		readonly timeoutMs: number,
		readonly kind: McpStageKind,
	) {
		super(`${kind} "${stage}" timed out after ${timeoutMs}ms`);
		this.name = 'McpTimeoutError';
	}
}

export function isMcpTimeoutError(e: unknown): e is McpTimeoutError {
	if (e instanceof McpTimeoutError) return true;
	return !!e && typeof e === 'object' && (e as { name?: string }).name === 'McpTimeoutError'
		&& typeof (e as { stage?: unknown }).stage === 'string';
}

function positiveInt(value: unknown, fallback: number): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
	return Math.floor(value);
}

/**
 * Resolve the two independent budgets.
 *
 * Deliberately separate: passing a long `timeoutMs` (the old single knob) must
 * NOT widen the discovery deadline — that single shared knob is exactly the bug.
 * Invalid / non-positive / non-finite values fall back to the defaults so a
 * misconfiguration can never disable the bound.
 */
export function resolveMcpBudgets(input: IMcpBudgetInput = {}): IMcpBudgets {
	return {
		discoveryTimeoutMs: positiveInt(input.discoveryTimeoutMs, DEFAULT_MCP_DISCOVERY_TIMEOUT_MS),
		toolTimeoutMs: positiveInt(input.timeoutMs, DEFAULT_MCP_TOOL_TIMEOUT_MS),
	};
}

export function budgetFor(budgets: IMcpBudgets, kind: McpStageKind): number {
	return kind === 'discovery' ? budgets.discoveryTimeoutMs : budgets.toolTimeoutMs;
}

/**
 * Settle `promise`, or reject with {@link McpTimeoutError} once the budget is spent.
 *
 * Two details that matter:
 *   - the losing promise gets a rejection handler attached, so a late failure
 *     cannot become an `unhandledRejection` (fatal under Node's strict mode);
 *   - the timer stays `ref`'d (and is cleared on settle): an `unref`'d deadline
 *     never fires when the underlying promise holds no handle of its own — Node
 *     would simply exit silently instead of reporting the timeout.
 */
export async function withMcpDeadline<T>(promise: Promise<T>, deadline: IMcpDeadline): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expiry = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new McpTimeoutError(deadline.stage, deadline.timeoutMs, deadline.kind)),
			deadline.timeoutMs,
		);
	});
	try {
		return await Promise.race([promise, expiry]);
	} finally {
		if (timer) clearTimeout(timer);
		promise.catch(() => { /* settled or lost the race — handled above */ });
	}
}
