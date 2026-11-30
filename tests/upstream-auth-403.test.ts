/*---------------------------------------------------------------------------------------------
 *  Unit tests: the gateway's INTERMITTENT upstream-auth 403 must be retried
 *
 *  Measured on api.enflame.cn (2026-11-30) for the Claude/Bedrock routes: the
 *  identical request with the identical key alternates between 200 and
 *
 *    403 {"error":{"message":"InvokeModel: operation error Bedrock Runtime:
 *         InvokeModel, https response error StatusCode: 403, RequestID: ...,
 *         api error UnrecognizedClientException: The security token included in
 *         the request is invalid.","type":"aws_invoke_error"}}
 *
 *  10 sequential probes per model, 1s apart:
 *    claude-opus-5-5   10/10 ok      claude-sonnet-5-5 10/10 ok
 *    claude-haiku-5-5  10/10 ok      claude-opus-4-7    6/10 ok (4x 403)
 *    claude-opus-4-8    7/10 ok (3x 403)
 *    claude-opus-4-6    0/10 ok      claude-sonnet-5    0/10 ok
 *
 *  The very next probe after a 403 succeeded, so this is a rotating/expiring
 *  credential on the gateway side — not our key, not our request. Before this
 *  fix a single bad roll killed the whole task: 3 tasks died on 11-30 with
 *  "OpenAI API error 403" and zero steps.
 *
 *  A 403 is normally FATAL (bad key / no permission), so the retry must be
 *  gated on the upstream-auth signature: a plain `invalid api key` 403 has to
 *  keep failing immediately.
 *
 *  Run:
 *    npx esbuild tests/upstream-auth-403.test.ts --bundle --platform=node \
 *      --target=node18 --format=esm --outfile=/tmp/ua.mjs --tsconfig=tsconfig.json \
 *    && node /tmp/ua.mjs
 *--------------------------------------------------------------------------------------------*/

import * as http from 'node:http';
import { OpenAIProvider, isTransientUpstreamAuthError } from 'vs/workbench/services/agent/browser/llmOpenai';
import { IAgentConfig, IAgentMessage, MessageRole, createMessage } from 'vs/workbench/services/agent/common/agentModels';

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

/** The exact 403 body the gateway returns when its Bedrock credential is rejected. */
const UPSTREAM_AUTH_403 = JSON.stringify({
	error: {
		message: 'InvokeModel: operation error Bedrock Runtime: InvokeModel, https response error '
			+ 'StatusCode: 403, RequestID: 092080b2-49fc-41fc-a881-269478ae86d1, api error '
			+ 'UnrecognizedClientException: The security token included in the request is invalid.',
		type: 'aws_invoke_error',
		param: '',
		code: 'aws_invoke_error',
	},
});

/** A genuine "your key is wrong" 403 — must stay fatal. */
const INVALID_KEY_403 = JSON.stringify({
	error: { code: 'unauthorized', message: 'invalid api key', request_id: 'req_3d22b6cc' },
});

/**
 * A mock gateway that fails the first `failures` requests with `body`, then
 * answers 200. Records how many requests it received.
 */
async function flakyGateway(opts: {
	failures: number;
	body: string;
	status?: number;
}): Promise<{ base: string; count: () => number; close: () => Promise<void> }> {
	let seen = 0;
	const server = http.createServer((req, res) => {
		req.on('data', () => { /* drain */ });
		req.on('end', () => {
			seen++;
			if (seen <= opts.failures) {
				res.writeHead(opts.status ?? 403, { 'Content-Type': 'application/json' });
				res.end(opts.body);
				return;
			}
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({
				choices: [{ message: { role: 'assistant', content: 'OK' } }],
				usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
			}));
		});
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const port = (server.address() as { port: number }).port;
	return {
		base: `http://127.0.0.1:${port}/v1`,
		count: () => seen,
		close: () => new Promise<void>(resolve => server.close(() => resolve())),
	};
}

function claudeConfig(apiBase: string): IAgentConfig {
	return {
		provider: 'openai',
		model: 'claude-opus-4-8',
		apiKey: 'test-key',
		apiBase,
		maxContextTokens: 1_000_000,
		maxOutputTokens: 64_000,
		supportsReasoning: true,
		thinking: { type: 'enabled' },
		maxSteps: 4,
		temperature: 0,
	} as IAgentConfig;
}

function shortHistory(): IAgentMessage[] {
	return [createMessage(MessageRole.User, 'say OK')];
}

// ---------------------------------------------------------------------------
// 1. The matcher: only the upstream-auth signature counts
// ---------------------------------------------------------------------------
console.log('\n[upstream-403] error recognition');

{
	ok(isTransientUpstreamAuthError(403, UPSTREAM_AUTH_403),
		'the real Bedrock 403 is recognised as transient');
	ok(!isTransientUpstreamAuthError(403, INVALID_KEY_403),
		'a plain "invalid api key" 403 is NOT treated as transient');
	ok(!isTransientUpstreamAuthError(401, UPSTREAM_AUTH_403),
		'the signature only applies to 403');
	ok(!isTransientUpstreamAuthError(500, UPSTREAM_AUTH_403),
		'a 5xx is left to the normal retry path');
}

// ---------------------------------------------------------------------------
// 2. A single intermittent 403 must be retried, not fatal
// ---------------------------------------------------------------------------
console.log('\n[upstream-403] one bad roll is retried');

{
	const gw = await flakyGateway({ failures: 1, body: UPSTREAM_AUTH_403 });
	try {
		const provider = new OpenAIProvider(claudeConfig(gw.base));
		let error: string | undefined;
		let reply: IAgentMessage | undefined;
		try {
			reply = await provider.complete(shortHistory(), undefined, 0);
		} catch (err) {
			error = (err as Error).message;
		}
		ok(error === undefined, `the call succeeds instead of dying (${error ?? 'no error'})`);
		eq(reply?.content, 'OK', 'the answer arrives after the retry');
		eq(gw.count(), 2, 'exactly one retry was needed');
	} finally {
		await gw.close();
	}
}

// ---------------------------------------------------------------------------
// 3. Two consecutive 403s (the observed worst case) must still recover
// ---------------------------------------------------------------------------
console.log('\n[upstream-403] two consecutive bad rolls still recover');

{
	const gw = await flakyGateway({ failures: 2, body: UPSTREAM_AUTH_403 });
	try {
		const provider = new OpenAIProvider(claudeConfig(gw.base));
		let error: string | undefined;
		try {
			await provider.complete(shortHistory(), undefined, 0);
		} catch (err) {
			error = (err as Error).message;
		}
		ok(error === undefined, `two 403s in a row are survived (${error ?? 'no error'})`);
		eq(gw.count(), 3, 'it took three requests');
	} finally {
		await gw.close();
	}
}

// ---------------------------------------------------------------------------
// 4. A genuine auth failure must still fail fast (no retry storm)
// ---------------------------------------------------------------------------
console.log('\n[upstream-403] a real auth failure still fails immediately');

{
	const gw = await flakyGateway({ failures: 99, body: INVALID_KEY_403 });
	try {
		const provider = new OpenAIProvider(claudeConfig(gw.base));
		let error: string | undefined;
		try {
			await provider.complete(shortHistory(), undefined, 0);
		} catch (err) {
			error = (err as Error).message;
		}
		ok(error !== undefined, 'an invalid-key 403 still fails the call');
		ok((error ?? '').includes('403'), 'the failure names the status');
		eq(gw.count(), 1, 'it was NOT retried');
	} finally {
		await gw.close();
	}
}

// ---------------------------------------------------------------------------
// 5. The retry budget is finite: a permanently broken upstream still fails
// ---------------------------------------------------------------------------
console.log('\n[upstream-403] a permanently broken upstream still fails');

{
	const gw = await flakyGateway({ failures: 99, body: UPSTREAM_AUTH_403 });
	try {
		const provider = new OpenAIProvider(claudeConfig(gw.base));
		let error: string | undefined;
		try {
			await provider.complete(shortHistory(), undefined, 0);
		} catch (err) {
			error = (err as Error).message;
		}
		ok(error !== undefined, 'a never-recovering upstream fails the call');
		ok((error ?? '').includes('403'), 'the failure names the status');
		ok(gw.count() <= 4, `the retry budget is bounded (${gw.count()} requests)`);
	} finally {
		await gw.close();
	}
}

// ---------------------------------------------------------------------------
console.log(`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: ${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
