/*---------------------------------------------------------------------------------------------
 *  Unit tests: model-output failures and in-stream failures
 *  (`toolArguments.ts`, `streamErrors.ts`, and the OpenAI provider paths that use them)
 *
 *  Ported from deepseek-harness (`INVALID_TOOL_ARGUMENTS`) and codex
 *  (`Classify streaming rate-limit errors`).
 *
 *  Three behaviours are pinned here, each one a bug that was observable before:
 *
 *    1. Invalid completed tool arguments are a MODEL failure → retried, and labelled
 *       as such. The old handler matched `err.message.includes('JSON.parse')`, which
 *       V8 never produces, so the case was silently retried as a "network error".
 *    2. A TRUNCATED response (`finish_reason: "length"`) is not retried: its tool
 *       call is an incomplete prefix of JSON by construction. It is dropped instead,
 *       so retrying cannot truncate again in a loop.
 *    3. An `error` object inside an HTTP 200 event stream is a failure, not an empty
 *       answer. It is classified by the structured code, retried while nothing has
 *       been emitted, and honored with the server's own "try again in Xs" delay.
 *
 *  Run:
 *    npx esbuild tests/tool-arguments.test.ts --bundle --platform=node --target=node18 \
 *      --format=esm --outfile=/tmp/tool-arguments.mjs --tsconfig=tsconfig.json \
 *    && node /tmp/tool-arguments.mjs
 *--------------------------------------------------------------------------------------------*/

import * as http from 'node:http';
import {
	IAgentConfig,
	IAgentMessage,
	MessageRole,
	createMessage,
} from 'vs/workbench/services/agent/common/agentModels';
import {
	INVALID_TOOL_ARGUMENTS_CODE,
	InvalidToolArgumentsError,
	isInvalidToolArgumentsError,
	parseToolArguments,
} from 'vs/workbench/services/agent/browser/toolArguments';
import {
	STREAM_SERVICE_ERROR_CODE,
	StreamServiceError,
	extractStreamError,
	isStreamServiceError,
	parseRetryAfterMs,
} from 'vs/workbench/services/agent/browser/streamErrors';
import { OpenAIProvider } from 'vs/workbench/services/agent/browser/llmOpenai';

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

function truthy(value: unknown, msg: string): void {
	ok(!!value, msg);
}

// ---------------------------------------------------------------------------
// 1. parseToolArguments
// ---------------------------------------------------------------------------
console.log('\n[tool-arguments] parsing');

{
	const good = parseToolArguments('{"path":"a.ts","content":"x"}');
	ok(good.ok, 'a JSON object string parses');
	eq(good.value.path, 'a.ts', 'the decoded value keeps its fields');
	eq(good.reason, '', 'a successful parse carries no reason');
}

{
	// Gateways send "" for a tool that takes no parameters; that is unambiguous
	// intent, not malformed JSON.
	const empty = parseToolArguments('');
	ok(empty.ok, 'an empty string means "no arguments", not a failure');
	eq(Object.keys(empty.value).length, 0, 'an empty string decodes to {}');

	const blank = parseToolArguments('   \n\t ');
	ok(blank.ok, 'a whitespace-only string decodes to {}');

	const missing = parseToolArguments(undefined);
	ok(missing.ok, 'undefined decodes to {}');
}

{
	const broken = parseToolArguments('{"path": "a.ts", "content": ');
	ok(!broken.ok, 'truncated JSON is rejected');
	truthy(broken.reason.includes('invalid JSON'), 'the reason says the JSON is invalid');
	truthy(broken.reason.includes('a.ts'), 'the reason quotes the offending text so the retry log is diagnosable');
}

{
	ok(!parseToolArguments('[1,2,3]').ok, 'a bare array is rejected (tool arguments are an object)');
	ok(!parseToolArguments('"a string"').ok, 'a bare string is rejected');
	ok(!parseToolArguments('null').ok, 'null is rejected');
	ok(!parseToolArguments('42').ok, 'a bare number is rejected');
	truthy(parseToolArguments('[1]').reason.includes('array'), 'the array rejection names the shape');
}

{
	const obj = parseToolArguments({ already: 'decoded' });
	ok(obj.ok, 'an already-decoded object is accepted as-is');
	eq(obj.value.already, 'decoded', 'the decoded object is passed through');
}

{
	const err = new InvalidToolArgumentsError('write_file', 'invalid JSON');
	eq(err.code, INVALID_TOOL_ARGUMENTS_CODE, 'the error carries the documented code');
	truthy(err.message.includes('write_file'), 'the message names the tool');
	ok(isInvalidToolArgumentsError(err), 'the error is recognized by its code');
	ok(!isInvalidToolArgumentsError(new SyntaxError('x')),
		'a raw SyntaxError is NOT treated as a retryable model failure');
}

// ---------------------------------------------------------------------------
// 2. Stream error classification
// ---------------------------------------------------------------------------
console.log('\n[stream-errors] classification');

{
	const failure = extractStreamError({
		error: {
			message: 'Rate limit reached for gpt-5.1 on tokens per min (TPM): Limit 30000. Please try again in 11.054s.',
			type: 'rate_limit_exceeded',
			code: 'rate_limit_exceeded',
		},
	});
	truthy(failure, 'a rate-limit payload is recognized');
	eq(failure?.code, 'rate_limit_exceeded', 'the structured code is kept');
	ok(failure?.retryable, 'a rate limit is retryable');
	eq(failure?.retryAfterMs, 11054, 'the server-provided delay is parsed');
	ok(!failure?.contextOverflow, 'a rate limit is not a context overflow');
}

{
	eq(extractStreamError({ choices: [{ delta: { content: 'hi' } }] }), undefined,
		'a normal delta chunk is not an error');
	eq(extractStreamError(null), undefined, 'null is not an error payload');
	eq(extractStreamError('a string'), undefined, 'a non-object payload is not an error');
	eq(extractStreamError({ error: null }), undefined, 'an explicit null error is not a failure');
}

{
	const anthropicStyle = extractStreamError({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
	eq(anthropicStyle?.code, 'overloaded_error', 'an Anthropic-style overload is classified');
	ok(anthropicStyle?.retryable, 'an overload is retryable');
}

{
	const bare = extractStreamError({ error: 'Rate limit exceeded, try again in 2s' });
	truthy(bare, 'a bare-string error is recognized');
	ok(bare?.retryable, 'message text is the fallback when no code is sent');
	eq(bare?.retryAfterMs, 2000, 'the delay is parsed from the message text');
}

{
	const hard = extractStreamError({ error: { code: 'invalid_request_error', message: 'bad request' } });
	ok(!hard?.retryable, 'an invalid request is NOT retryable');
}

{
	const overflow = extractStreamError({
		error: { code: 'context_length_exceeded', message: "This model's maximum context length is 128000 tokens." },
	});
	ok(overflow?.contextOverflow, 'a context-window failure is reported as an overflow (agent must compact)');
}

{
	eq(parseRetryAfterMs('try again in 350ms'), 350, 'milliseconds are parsed');
	eq(parseRetryAfterMs('please retry in 2 seconds'), 2000, 'seconds are parsed');
	eq(parseRetryAfterMs('available after 1 minutes'), 60000, 'minutes are parsed');
	eq(parseRetryAfterMs('come back later'), undefined, 'no stated delay → undefined');
	eq(parseRetryAfterMs('try again in 99999s'), 300000, 'an absurd delay is capped at 5 minutes');
}

{
	const err = new StreamServiceError({
		code: 'rate_limit_exceeded', message: 'slow down', retryable: true, retryAfterMs: 5000,
	});
	eq(err.code, STREAM_SERVICE_ERROR_CODE, 'the throwable carries the documented code');
	ok(isStreamServiceError(err), 'the throwable is recognized by its code');
	eq(err.retryAfterMs, 5000, 'the suggested delay rides on the throwable');
	ok(!isStreamServiceError(new Error('rate_limit_exceeded in the text')),
		'a plain Error mentioning the text is not a stream failure');
}

// ---------------------------------------------------------------------------
// helpers: a mock OpenAI-compatible endpoint
// ---------------------------------------------------------------------------

interface Req { body: Record<string, unknown> }

async function withServer(
	handler: (body: Record<string, unknown>, attempt: number) => {
		status?: number;
		headers?: Record<string, string>;
		body: string;
		events?: string[];
	},
	run: (base: string, requests: Req[]) => Promise<void>,
): Promise<void> {
	const requests: Req[] = [];
	const server = http.createServer((req, res) => {
		let raw = '';
		req.on('data', c => { raw += c; });
		req.on('end', () => {
			let body: Record<string, unknown> = {};
			try { body = JSON.parse(raw) as Record<string, unknown>; } catch { /* keep {} */ }
			requests.push({ body });
			const reply = handler(body, requests.length);
			if (reply.events) {
				res.writeHead(reply.status ?? 200, {
					'Content-Type': 'text/event-stream',
					'Cache-Control': 'no-cache',
					...reply.headers,
				});
				for (const event of reply.events) res.write(event);
				res.end();
				return;
			}
			res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json', ...reply.headers });
			res.end(reply.body);
		});
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const port = (server.address() as { port: number }).port;
	try {
		await run(`http://127.0.0.1:${port}/v1`, requests);
	} finally {
		await new Promise<void>(resolve => server.close(() => resolve()));
	}
}

function provider(apiBase: string): OpenAIProvider {
	const config: IAgentConfig = {
		provider: 'openai',
		model: 'mock-model',
		apiKey: 'test-key',
		apiBase,
		maxSteps: 10,
		maxContextTokens: 200000,
		maxOutputTokens: 8192,
		temperature: 0,
		stepTimeout: 5000,
		taskTimeout: 20000,
	};
	return new OpenAIProvider(config);
}

const userTurn: IAgentMessage[] = [createMessage(MessageRole.User, 'fix the parser')];
const toolSchema = [{
	type: 'function' as const,
	function: { name: 'write_file', description: 'write', parameters: { type: 'object', properties: {} } },
}];

// ---------------------------------------------------------------------------
// 3. Invalid tool arguments are retried and labelled
// ---------------------------------------------------------------------------
console.log('\n[tool-arguments] complete() retries invalid arguments');

await withServer((_body, attempt) => {
	if (attempt === 1) {
		return {
			body: JSON.stringify({
				choices: [{
					message: {
						content: '',
						tool_calls: [{
							id: 'call_1',
							type: 'function',
							function: { name: 'write_file', arguments: '{"path": "a.ts", "content": ' },
						}],
					},
					finish_reason: 'tool_calls',
				}],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
			}),
		};
	}
	return {
		body: JSON.stringify({
			choices: [{
				message: {
					content: '',
					tool_calls: [{
						id: 'call_2',
						type: 'function',
						function: { name: 'write_file', arguments: '{"path":"a.ts","content":"ok"}' },
					}],
				},
				finish_reason: 'tool_calls',
			}],
			usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
		}),
	};
}, async (base, requests) => {
	const reply = await provider(base).complete(userTurn, toolSchema, 0);
	eq(requests.length, 2, 'the request was re-issued exactly once after invalid arguments');
	eq(reply.toolCalls?.[0]?.arguments.path, 'a.ts', 'the retried attempt decoded cleanly');
	eq(reply.toolCalls?.[0]?.id, 'call_2', 'the answer comes from the retry, not the broken attempt');
});

// ---------------------------------------------------------------------------
// 4. A truncated response is NOT retried; the broken call is dropped
// ---------------------------------------------------------------------------
console.log('\n[tool-arguments] truncated output is dropped, not retried');

await withServer(() => ({
	body: JSON.stringify({
		choices: [{
			message: {
				content: 'partial answer because the budget ran out',
				tool_calls: [{
					id: 'call_trunc',
					type: 'function',
					function: { name: 'write_file', arguments: '{"path":"a.ts","cont' },
				}],
			},
			finish_reason: 'length',
		}],
		usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
	}),
}), async (base, requests) => {
	const reply = await provider(base).complete(userTurn, toolSchema, 0);
	eq(requests.length, 1, 'a length-truncated response is not retried (retrying truncates again)');
	eq(reply.toolCalls, undefined, 'the incomplete tool call is dropped');
	truthy(reply.content.includes('partial answer'), 'the text that did arrive is kept');
});

// ---------------------------------------------------------------------------
// 5. Invalid arguments exhaust the budget with a TYPED error
// ---------------------------------------------------------------------------
console.log('\n[tool-arguments] an exhausted budget reports the typed failure');

await withServer(() => ({
	body: JSON.stringify({
		choices: [{
			message: {
				content: '',
				tool_calls: [{
					id: 'call_bad', type: 'function',
					function: { name: 'write_file', arguments: 'not json at all' },
				}],
			},
			finish_reason: 'tool_calls',
		}],
	}),
}), async (base, requests) => {
	let caught: unknown;
	try {
		await provider(base).complete(userTurn, toolSchema, 0);
	} catch (err) {
		caught = err;
	}
	eq(requests.length, 4, 'all attempts were used (1 + MAX_RETRIES)');
	ok(isInvalidToolArgumentsError(caught),
		'the final failure is INVALID_TOOL_ARGUMENTS, not a raw SyntaxError a caller cannot classify');
});

// ---------------------------------------------------------------------------
// 6. An error inside a 200 stream is classified, not swallowed
// ---------------------------------------------------------------------------
console.log('\n[stream-errors] stream() retries a rate-limited stream before any token');

await withServer((_body, attempt) => {
	if (attempt === 1) {
		return {
			events: [
				'data: {"error":{"message":"Rate limit reached. Please try again in 0.01s.","type":"rate_limit_exceeded","code":"rate_limit_exceeded"}}\n\n',
			],
		};
	}
	return {
		events: [
			'data: {"choices":[{"delta":{"role":"assistant","content":"hello "}}]}\n\n',
			'data: {"choices":[{"delta":{"content":"world"}}]}\n\n',
			'data: [DONE]\n\n',
		],
	};
}, async (base, requests) => {
	const chunks: string[] = [];
	for await (const token of provider(base).stream(userTurn)) chunks.push(token);
	eq(requests.length, 2, 'the stream was re-issued after the in-band rate-limit error');
	eq(chunks.join(''), 'hello world', 'the retried stream produced the whole answer exactly once');
});

console.log('\n[stream-errors] a non-retryable in-band error surfaces');

await withServer(() => ({
	events: [
		'data: {"error":{"message":"Invalid request: temperature unsupported","code":"invalid_request_error"}}\n\n',
	],
}), async (base, requests) => {
	let caught: unknown;
	try {
		for await (const _token of provider(base).stream(userTurn)) { /* consume */ }
	} catch (err) {
		caught = err;
	}
	eq(requests.length, 1, 'a non-retryable in-band error is not retried');
	ok(isStreamServiceError(caught), 'it surfaces as a classified StreamServiceError');
	ok(String((caught as Error)?.message).includes('invalid_request_error'),
		'the message keeps the server classification for the user');
});

console.log('\n[stream-errors] an error AFTER tokens throws instead of duplicating text');

await withServer(() => ({
	events: [
		'data: {"choices":[{"delta":{"content":"partial "}}]}\n\n',
		'data: {"error":{"message":"Rate limit reached. Please try again in 0.01s.","code":"rate_limit_exceeded"}}\n\n',
	],
}), async (base, requests) => {
	const chunks: string[] = [];
	let caught: unknown;
	try {
		for await (const token of provider(base).stream(userTurn)) chunks.push(token);
	} catch (err) {
		caught = err;
	}
	eq(requests.length, 1, 'the stream is NOT re-issued after tokens were already yielded');
	eq(chunks.join(''), 'partial ', 'the tokens already delivered are not duplicated');
	ok(isStreamServiceError(caught), 'the failure is still reported as a classified stream error');
});

console.log('\n[stream-errors] a context-window error becomes a compaction signal');

await withServer(() => ({
	events: [
		'data: {"error":{"message":"This model\'s maximum context length is 128000 tokens.","code":"context_length_exceeded"}}\n\n',
	],
}), async (base, requests) => {
	let caught: unknown;
	try {
		for await (const _token of provider(base).stream(userTurn)) { /* consume */ }
	} catch (err) {
		caught = err;
	}
	eq(requests.length, 1, 'a context overflow is not retried as a transient error');
	eq((caught as Error)?.name, 'ContextOverflowError',
		'a context overflow reaches the agent loop as ContextOverflowError (so it compacts)');
});

console.log(`\n${failed === 0 ? 'ALL PASSED' : 'FAILED'}: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
