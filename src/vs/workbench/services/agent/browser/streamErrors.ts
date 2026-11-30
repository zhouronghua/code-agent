/*---------------------------------------------------------------------------------------------
 *  Stream error classification - an SSE body can fail with HTTP 200
 *
 *  Ported from codex `codex-rs/codex-api/src/sse/responses.rs`
 *  (commit `Classify streaming rate-limit errors`) and deepseek-harness
 *  `packages/llm/llm/src/error.ts`.
 *
 *  THE BUG THIS FIXES
 *  `stream()` only looked at `choices[0].delta.content` and swallowed everything
 *  else:
 *
 *      try { const parsed = JSON.parse(payload); … } catch { /* skip malformed *\/ }
 *
 *  OpenAI-compatible gateways report overload, quota and safety failures by
 *  sending an `error` object INSIDE an HTTP 200 event stream:
 *
 *      data: {"error":{"message":"Rate limit reached for … try again in 11.054s",
 *                      "type":"rate_limit_exceeded","code":"rate_limit_exceeded"}}
 *
 *  code-agent therefore saw `[]` tokens and an empty answer — reported to the user
 *  as "the model said nothing", with no retry, no delay and no mention of the rate
 *  limit. Classifying the payload turns that into the failure it actually is.
 *
 *  WHY THE CLASSIFICATION USES THE STRUCTURED CODE FIRST
 *  Matching on message text is what breaks: the same condition is phrased
 *  differently by every gateway (and localized), while `code`/`type` are from the
 *  OpenAI error schema. The text is only a fallback for gateways that send a bare
 *  string, and the retry delay is parsed out of the message because it is the one
 *  piece of information the server gives about WHEN to come back.
 *--------------------------------------------------------------------------------------------*/

/** Failure code for a server-reported error that arrived inside a 200 stream. */
export const STREAM_SERVICE_ERROR_CODE = 'STREAM_SERVICE_ERROR';

/** Structured error codes that describe a transient condition worth retrying. */
const RETRYABLE_CODES = new Set([
	'rate_limit_exceeded',
	'rate_limit',
	'rate_limit_error',
	'insufficient_quota',
	'server_error',
	'overloaded',
	'overloaded_error',
	'timeout',
	'api_error',
	'connection_error',
]);

/** Structured error codes that mean "this request will never succeed as-is". */
const NON_RETRYABLE_CODES = new Set([
	'invalid_request_error',
	'invalid_api_key',
	'authentication_error',
	'permission_error',
	'content_policy_violation',
	'content_filter',
]);

/** Context-window codes; these must become a compaction signal, not a retry. */
const CONTEXT_CODES = new Set([
	'context_length_exceeded',
	'context_window_exceeded',
]);

/**
 * One classified in-stream failure.
 *
 * `retryable` is a statement about the CAUSE (a throttle or an overload passes),
 * not about whether this call may retry: a stream that already emitted tokens
 * cannot be re-issued without duplicating them, and the caller decides that.
 */
export interface IStreamFailure {
	/** Structured code from the payload (`rate_limit_exceeded`, …), if the server sent one. */
	readonly code: string;
	/** Human-readable message from the server. */
	readonly message: string;
	readonly retryable: boolean;
	/** Server-suggested delay, when the message states one ("try again in 11.054s"). */
	readonly retryAfterMs?: number;
	/** True when the message/code names a context-window bound (agent must compact). */
	readonly contextOverflow: boolean;
}

/**
 * Parse a server-suggested retry delay out of an error message.
 *
 * Handles the shapes actually seen from OpenAI-compatible gateways:
 * `try again in 11.054s`, `retry in 2 seconds`, `in 350ms`, `after 3s`.
 */
export function parseRetryAfterMs(message: string): number | undefined {
	if (!message) return undefined;
	const match = /(?:try again|retry|available)\s+(?:in|after)\s+([0-9]*\.?[0-9]+)\s*(ms|s|seconds?|sec|minutes?|m)\b/i.exec(message);
	if (!match) return undefined;
	const value = Number(match[1]);
	if (!Number.isFinite(value) || value < 0) return undefined;
	const unit = match[2].toLowerCase();
	let ms: number;
	if (unit === 'ms') ms = value;
	else if (unit.startsWith('m') && unit !== 'ms') ms = value * 60_000;
	else ms = value * 1000;
	// A server asking for an hour is a misconfiguration, not a wait: cap it so a
	// single call cannot sleep the job past its own timeout.
	return Math.min(Math.round(ms), 5 * 60_000);
}

/** True when a code/message names a context-window overflow. */
function looksLikeContextOverflow(code: string, message: string): boolean {
	if (CONTEXT_CODES.has(code)) return true;
	const lower = message.toLowerCase();
	return lower.includes('maximum context length')
		|| lower.includes('context length exceeded')
		|| lower.includes('context_window_exceeded')
		|| (lower.includes('reduce the length of the messages'));
}

/**
 * Extract a failure from one decoded SSE payload.
 *
 * @returns the classified failure, or `undefined` for a normal delta chunk.
 */
export function extractStreamError(payload: unknown): IStreamFailure | undefined {
	if (!payload || typeof payload !== 'object') return undefined;
	const record = payload as Record<string, unknown>;
	// `{"error": …}` (OpenAI-compatible) and `{"type":"error","error":…}`
	// (Anthropic-style) are the two shapes seen in practice.
	if (!('error' in record)) return undefined;
	const raw = record.error;
	if (raw === undefined || raw === null) return undefined;

	let code = '';
	let message = '';
	if (typeof raw === 'string') {
		message = raw;
	} else if (typeof raw === 'object') {
		const err = raw as Record<string, unknown>;
		if (typeof err.code === 'string') code = err.code.toLowerCase();
		if (!code && typeof err.type === 'string') code = err.type.toLowerCase();
		if (typeof err.message === 'string') message = err.message;
		if (!message && typeof err.type === 'string') message = err.type;
	} else {
		message = String(raw);
	}
	if (!message && !code) return undefined;

	const retryable = RETRYABLE_CODES.has(code)
		|| (!NON_RETRYABLE_CODES.has(code) && /rate.?limit|overloaded|temporarily unavailable|try again/i.test(message));

	return {
		code: code || 'unknown_error',
		message: message || code,
		retryable,
		retryAfterMs: parseRetryAfterMs(message),
		contextOverflow: looksLikeContextOverflow(code, message),
	};
}

/** A classified in-stream failure, as a throwable. */
export class StreamServiceError extends Error {
	readonly code = STREAM_SERVICE_ERROR_CODE;

	constructor(readonly failure: IStreamFailure) {
		super(`Stream error (${failure.code}): ${failure.message}`);
		this.name = 'StreamServiceError';
	}

	get retryable(): boolean {
		return this.failure.retryable;
	}

	get retryAfterMs(): number | undefined {
		return this.failure.retryAfterMs;
	}
}

/** True for {@link StreamServiceError}, including across bundled copies. */
export function isStreamServiceError(err: unknown): err is StreamServiceError {
	return !!err && typeof err === 'object'
		&& (err as { code?: unknown }).code === STREAM_SERVICE_ERROR_CODE;
}
