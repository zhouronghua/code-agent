/*---------------------------------------------------------------------------------------------
 *  Tool-call argument parsing - invalid arguments are a MODEL failure, not a transport one
 *
 *  Ported from deepseek-harness `packages/llm/llm-pi-ai` + `packages/llm/llm`
 *  (commit `fix(llm-pi-ai): report invalid tool arguments as a retryable
 *  INVALID_TOOL_ARGUMENTS failure`).
 *
 *  THE BUG THIS FIXES
 *  `JSON.parse(tc.function.arguments)` sat unguarded inside the request `try`, and
 *  the only handler that named it was
 *
 *      if (err.message?.includes('JSON.parse') && attempt < MAX_RETRIES)
 *
 *  which never matched: V8's message is "Unexpected end of JSON input" /
 *  "Expected ',' or '}' after property value in JSON at position 41", never
 *  "JSON.parse". So a model that emitted broken arguments was retried only by
 *  accident (the generic network branch) and logged as
 *
 *      [LLM Retry] Network error (attempt 1/4)
 *
 *  — a wrong diagnosis for the one case where the user must be told "the model
 *  produced bad arguments", and, worse, a lost distinction at the end of the
 *  budget: the run died with a raw `SyntaxError` that no caller could recognize
 *  as retryable.
 *
 *  THE RULE
 *  Completed-but-invalid arguments are a model-output failure: the request is
 *  re-issued and a fresh sample is drawn, so it IS retryable. A response that was
 *  cut off (`finish_reason: "length"`) is NOT invalid in the same sense — its tool
 *  call is incomplete by construction, and retrying would truncate it again. The
 *  caller must drop such a call instead of retrying the request.
 *--------------------------------------------------------------------------------------------*/

/** Failure code carried by {@link InvalidToolArgumentsError}. */
export const INVALID_TOOL_ARGUMENTS_CODE = 'INVALID_TOOL_ARGUMENTS';

/** How much of the raw argument string is quoted in the error message. */
const RAW_PREVIEW_CHARS = 120;

/** Parsed arguments of one tool call. */
export interface ToolArgumentsParseResult {
	readonly ok: boolean;
	/** The decoded arguments; `{}` when parsing failed. */
	readonly value: Record<string, unknown>;
	/** Why parsing failed; empty string on success. */
	readonly reason: string;
}

/** Short, single-line excerpt of the model's raw argument text, for the message. */
function previewRaw(raw: string): string {
	const oneLine = raw.replace(/\s+/g, ' ').trim();
	return oneLine.length > RAW_PREVIEW_CHARS ? `${oneLine.slice(0, RAW_PREVIEW_CHARS)}…` : oneLine;
}

/**
 * Parse the arguments a model produced for one tool call.
 *
 * Accepted forms:
 *   - an object (already decoded by a provider that sends structured input);
 *   - a JSON object string (the OpenAI-compatible `function.arguments`);
 *   - an EMPTY / whitespace-only string, which is how several OpenAI-compatible
 *     gateways encode "this tool takes no parameters" — treated as `{}` rather
 *     than as a malformed call, because the intent is unambiguous.
 *
 * Everything else (broken JSON, a bare array/number/string, `null`) is rejected
 * with a reason the caller can put into a retry log and into the next attempt's
 * diagnostics.
 */
export function parseToolArguments(raw: unknown): ToolArgumentsParseResult {
	if (raw === undefined || raw === null) return { ok: true, value: {}, reason: '' };
	if (typeof raw === 'object') {
		if (Array.isArray(raw)) {
			return { ok: false, value: {}, reason: 'expected a JSON object but received an array' };
		}
		return { ok: true, value: raw as Record<string, unknown>, reason: '' };
	}
	if (typeof raw !== 'string') {
		return { ok: false, value: {}, reason: `expected a JSON object but received a ${typeof raw}` };
	}
	const trimmed = raw.trim();
	if (trimmed === '') return { ok: true, value: {}, reason: '' };

	let decoded: unknown;
	try {
		decoded = JSON.parse(trimmed);
	} catch (err) {
		return { ok: false, value: {}, reason: `invalid JSON (${(err as Error).message}): ${previewRaw(trimmed)}` };
	}
	if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
		const kind = decoded === null ? 'null' : Array.isArray(decoded) ? 'an array' : `a ${typeof decoded}`;
		return { ok: false, value: {}, reason: `arguments must be a JSON object, got ${kind}: ${previewRaw(trimmed)}` };
	}
	return { ok: true, value: decoded as Record<string, unknown>, reason: '' };
}

/**
 * A completed response whose tool-call arguments could not be used.
 *
 * Carries `code` so every caller (retry loop, agent loop, tracing) can recognize
 * the case without string-matching a provider's message.
 */
export class InvalidToolArgumentsError extends Error {
	readonly code = INVALID_TOOL_ARGUMENTS_CODE;

	constructor(readonly toolName: string, readonly reason: string) {
		super(`Tool call "${toolName}": ${reason}`);
		this.name = 'InvalidToolArgumentsError';
	}
}

/** True for {@link InvalidToolArgumentsError}, including across bundled copies. */
export function isInvalidToolArgumentsError(err: unknown): err is InvalidToolArgumentsError {
	return !!err && typeof err === 'object'
		&& (err as { code?: unknown }).code === INVALID_TOOL_ARGUMENTS_CODE;
}
