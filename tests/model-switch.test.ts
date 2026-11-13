/*---------------------------------------------------------------------------------------------
 *  Unit tests: model switching (保底模型), switch reporting, recovery probing,
 *  and the context hygiene that keeps a switched conversation coherent.
 *
 *  Run:
 *    npx esbuild tests/model-switch.test.ts --bundle --platform=node --target=node18 \
 *      --format=esm --outfile=/tmp/model-switch.test.mjs --tsconfig=tsconfig.json \
 *    && node /tmp/model-switch.test.mjs
 *--------------------------------------------------------------------------------------------*/

import {
	AgentLoop,
	isDegenerateReasoning,
	countRepeatedReasoningLines,
	formatModelSwitch,
	formatReasoningForLog,
	isApiRateLimitError,
	isApiTimeoutError,
	isApiFallbackTrigger,
	classifyApiFallback,
} from 'vs/workbench/contrib/agent/common/agent';
import { AgentContext } from 'vs/workbench/contrib/agent/common/agentContext';
import { AgentModeManager } from 'vs/workbench/contrib/agent/common/agentModes';
import { AgentCheckpointManager } from 'vs/workbench/contrib/agent/common/agentCheckpoint';
import { ToolRegistry } from 'vs/workbench/contrib/agent/common/agentTools';
import { ModelRouter } from 'vs/workbench/contrib/agent/common/agentModelRouter';
import {
	createMessage,
	MessageRole,
	IAgentConfig,
	IAgentMessage,
	IModelSwitchEvent,
	IToolSchema,
} from 'vs/workbench/services/agent/common/agentModels';
import { ILLMProvider, IHealthCheckOptions } from 'vs/workbench/services/agent/browser/llmProvider';
import { OpenAIProvider, isUnknownThinkingParamError } from 'vs/workbench/services/agent/browser/llmOpenai';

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

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function makeConfig(model: string, over: Partial<IAgentConfig> = {}): IAgentConfig {
	return {
		provider: 'openai',
		model,
		apiKey: 'test-key',
		apiBase: 'http://127.0.0.1:9/v1',
		maxSteps: 20,
		maxContextTokens: 1_000_000,
		maxOutputTokens: 100_000,
		temperature: 0,
		stepTimeout: 5_000,
		taskTimeout: 60_000,
		...over,
	};
}

type Behavior =
	| { kind: 'ok'; text?: string; reasoning?: string }
	| { kind: 'timeout' }
	| { kind: 'rate-limit'; message?: string }
	| { kind: 'loop' };

/** The quota error observed verbatim in the run history (api.enflame.cn). */
function tpmError(): Error {
	return new Error(
		'OpenAI API error 429: {"error":{"message":"Token usage exceeds the current model TPM '
		+ '(tokens per minute) limit 6000000. Please reduce the request frequency or contact the '
		+ 'administrator.","type":"invalid_request_error","code":"rate_limit_exceeded"}}',
	);
}

/** The observed hy3 failure: a 98k-char reasoning block stuck on one line. */
function degenerateReasoning(): string {
	return Array.from({ length: 1500 }, (_, i) =>
		i % 2 === 0 ? 'Hmm — let me find lit.' : 'Let me do it.').join('\n');
}

class FakeProvider implements ILLMProvider {
	readonly name = 'fake';
	healthChecks = 0;
	calls = 0;
	/** Probe options of the last health check (throttle-aware recovery). */
	lastHealthCheckOpts: IHealthCheckOptions | undefined;
	constructor(
		behaviors: Behavior[],
		public healthy = true,
		public thinks = false,
		/** Answers the probe with 429 (throttled) instead of a real answer. */
		public throttled = false,
		/**
		 * Scripted health answers, consumed one per probe (the last one repeats).
		 * Lets a test make the primary flap: answer once, then fail again.
		 */
		public healthSequence: boolean[] = [],
	) {
		// The last behavior repeats once the queue is exhausted.
		this._queue = behaviors.length > 0 ? [...behaviors] : [{ kind: 'ok' }];
	}

	private _next(): Behavior {
		this.calls++;
		if (this._queue.length > 1) return this._queue.shift()!;
		return this._queue[0];
	}

	async complete(): Promise<IAgentMessage> {
		const behavior = this._next();
		if (behavior.kind === 'timeout') {
			const err = new Error('request timed out') as Error & { code?: string };
			err.code = 'ETIMEDOUT';
			throw err;
		}
		if (behavior.kind === 'rate-limit') {
			throw behavior.message ? new Error(behavior.message) : tpmError();
		}
		if (behavior.kind === 'loop') {
			// Empty answer + no tool calls + runaway thinking.
			return createMessage(MessageRole.Assistant, '', { reasoningContent: degenerateReasoning() });
		}
		return createMessage(MessageRole.Assistant, behavior.text ?? 'done', {
			reasoningContent: behavior.reasoning,
		});
	}

	async *stream(): AsyncIterableIterator<string> {
		yield 'x';
	}

	countTokens(text: string): number {
		return Math.ceil((text || '').length / 4);
	}

	supportsStreaming(): boolean {
		return false;
	}

	supportsReasoning(): boolean {
		return this.thinks;
	}

	async healthCheck(_timeoutMs?: number, opts?: IHealthCheckOptions): Promise<boolean> {
		this.healthChecks++;
		this.lastHealthCheckOpts = opts;
		if (this.healthSequence.length > 0) {
			return this.healthSequence.length > 1 ? this.healthSequence.shift()! : this.healthSequence[0];
		}
		// A throttled endpoint answers 429: that means "reachable" unless the
		// agent fell back because of throttling.
		if (this.throttled) return opts?.throttleSensitive !== true;
		return this.healthy;
	}
}

function makeAgent(config: IAgentConfig, provider: ILLMProvider): AgentLoop {
	const registry = new ToolRegistry();
	const modeManager = new AgentModeManager();
	const checkpoint = new AgentCheckpointManager({} as never);
	const agent = new AgentLoop(config, provider, registry, modeManager, checkpoint, '/tmp');
	// Silence the default console renderer; tests assert on the event stream.
	agent.setModelSwitchLogger(() => { /* handled via onDidSwitchModel */ });
	return agent;
}

async function testDegenerateReasoningDetection(): Promise<void> {
	console.log('\n[1] degenerate reasoning loop detection');

	// Reproduces the observed hy3 failure: 98k chars, one plan line on repeat.
	const loopLine = 'Let me do it.';
	const looping = Array.from({ length: 1600 }, (_, i) =>
		i % 2 === 0 ? 'Hmm — let me find lit.' : loopLine).join('\n');
	ok(looping.length > 20_000, `synthetic loop block is large (${looping.length} chars)`);
	ok(countRepeatedReasoningLines(looping) >= 800, 'repeated-line counter finds the loop line');
	ok(isDegenerateReasoning(looping), 'a 1600x repeated reasoning line is flagged as a loop');

	const normal = `I will inspect the IR first.\n${Array.from({ length: 60 }, (_, i) => `Step ${i}: read file ${i} and compare the layout.`).join('\n')}`;
	ok(!isDegenerateReasoning(normal), 'a normal multi-step plan is NOT flagged');

	ok(!isDegenerateReasoning('Let me do it.\nLet me do it.\nLet me do it.'),
		'a short block with repeats is NOT flagged');
	ok(!isDegenerateReasoning(''), 'empty reasoning is NOT flagged');
}

function testReportFormatting(): void {
	console.log('\n[2] model switch reporting');

	const toFallback: IModelSwitchEvent = {
		from: 'deepseek-flash', to: 'gpt-5.6-luna', reason: 'fallback-timeout',
		toFallback: true, detail: 'timeout: request timed out',
	};
	const line = formatModelSwitch(toFallback);
	ok(line.includes('deepseek-flash') && line.includes('gpt-5.6-luna'), 'timeout line names both models');
	ok(line.includes('保底模型'), 'timeout line says which model is the 保底 model');

	const back: IModelSwitchEvent = {
		from: 'gpt-5.6-luna', to: 'deepseek-flash', reason: 'primary-recovered', toFallback: false,
	};
	const backLine = formatModelSwitch(back);
	ok(backLine.includes('switched back'), 'recovery line says it switched back');
	ok(backLine.startsWith('[MODEL]'), 'every switch line is prefixed with [MODEL]');

	const routed = formatModelSwitch({
		from: 'a', to: 'b', reason: 'routing', toFallback: false,
	});
	ok(routed.includes('routed'), 'routing switches are announced too');

	// Reasoning dump bounding — the "pile of filler" must not reach the console raw.
	const huge = Array.from({ length: 5000 }, () => 'Let me do it.').join('\n');
	const shown = formatReasoningForLog(huge);
	ok(shown.length < 4200, `logged reasoning is bounded (${shown.length} chars of ${huge.length})`);
	ok(shown.includes('reasoning elided'), 'the elided amount is disclosed');
	eq(formatReasoningForLog('short thinking'), 'short thinking', 'short reasoning is logged verbatim');
}

async function testContextHygieneOnSwitch(): Promise<void> {
	console.log('\n[3] context hygiene across a model switch');

	const big = makeConfig('wide-model', { maxContextTokens: 1_000_000, maxOutputTokens: 100_000 });
	const narrow = makeConfig('narrow-model', { maxContextTokens: 10_000, maxOutputTokens: 2_000 });
	const wide = new FakeProvider([{ kind: 'ok' }]);
	const agent = makeAgent(big, wide);

	// History that carries the previous model's chain-of-thought, plus enough real
	// content that it cannot fit the narrower model's window.
	agent.context.setSystemPrompt('system');
	agent.context.addMessage(createMessage(MessageRole.User, 'do the thing'));
	agent.context.addMessage(createMessage(MessageRole.User, 'x'.repeat(60_000)));
	agent.context.addMessage(createMessage(MessageRole.Assistant, 'working on it', {
		reasoningContent: 'the previous model plan. '.repeat(80),
	}));

	eq(agent.context.inputBudget, 900_000, 'primary model input budget');
	ok(!agent.context.isOverBudget, 'history fits the primary model window');

	const events: IModelSwitchEvent[] = [];
	agent.onDidSwitchModel(e => events.push(e));
	agent.swapProvider(narrow, new FakeProvider([{ kind: 'ok' }]), 'profile');

	eq(agent.context.inputBudget, 8_000, 'input budget follows the new (smaller) model');
	ok(agent.context.isOverBudget, 'history is detected as over the new model window');

	const assistant = agent.context.messages.find(m => m.role === MessageRole.Assistant)!;
	eq(assistant.reasoningContent, undefined, 'reasoning_content is dropped when switching to a non-thinking model');
	eq(assistant.content, 'working on it', 'assistant content is preserved on switch');
	agent.context.addMessage(createMessage(MessageRole.Tool, 'result', { toolCallId: 'c1' }));
	eq(
		agent.context.messages.filter(m => m.role === MessageRole.Tool).length,
		1,
		'tool result messages survive the switch (no orphans introduced)',
	);

	eq(events.length, 1, 'a model switch is reported once');
	eq(events[0].reason, 'profile', 'the switch reason is carried');
	eq(events[0].from, 'wide-model', 'switch reports the previous model');
	eq(events[0].to, 'narrow-model', 'switch reports the new model');

	// Thinking → thinking switch: the provider already normalizes missing
	// reasoning_content, so the history is left intact (no new failure mode).
	const agent2 = makeAgent(big, new FakeProvider([{ kind: 'ok' }], true, true));
	agent2.context.addMessage(createMessage(MessageRole.Assistant, 'thought', { reasoningContent: 'keep me' }));
	agent2.swapProvider(narrow, new FakeProvider([{ kind: 'ok' }], true, true), 'routing');
	eq(
		agent2.context.messages.find(m => m.role === MessageRole.Assistant)!.reasoningContent,
		'keep me',
		'reasoning_content survives a switch between two thinking models',
	);
	agent2.dispose();

	// Same model → no spurious "switch" notification.
	agent.swapProvider(narrow, new FakeProvider([{ kind: 'ok' }]), 'routing');
	eq(events.length, 1, 'swapping to the same model reports nothing');
	agent.dispose();
}

async function testFallbackAndRecoveryProbe(): Promise<void> {
	console.log('\n[4] 保底 fallback + background recovery probe');

	// --- 4a: primary stays down → the agent keeps running on the 保底 model ---
	const primaryCfg = makeConfig('primary-model');
	const fallbackCfg = makeConfig('gpt-5.6-luna', { maxContextTokens: 256_000, maxOutputTokens: 32_768 });
	const downPrimary = new FakeProvider([{ kind: 'timeout' }], false);

	const agent = makeAgent(primaryCfg, downPrimary);
	agent.setFallback(fallbackCfg, new FakeProvider([{ kind: 'ok', text: 'answered by 保底' }]));
	agent.setProbeSchedule(60, 120);

	const events: IModelSwitchEvent[] = [];
	agent.onDidSwitchModel(e => events.push(e));

	await agent.run('please answer');
	eq(agent.activeModel, 'gpt-5.6-luna', 'request is retried on the 保底 model');
	ok(agent.usingFallback, 'agent reports it is running on the 保底 model');
	eq(events.length, 1, 'one fallback switch reported');
	eq(events[0].reason, 'fallback-timeout', 'switch reason is the timeout');
	ok(events[0].detail!.includes('timed out'), 'the timeout reason is surfaced');
	eq(agent.lastTaskError, undefined, 'the task itself still succeeds');

	await sleep(300);
	ok(downPrimary.healthChecks >= 1, `background probe ran while on the 保底 model (${downPrimary.healthChecks} checks)`);
	eq(agent.activeModel, 'gpt-5.6-luna', 'unreachable primary → stay on the 保底 model');
	eq(events.length, 1, 'no recovery switch while the primary is down');
	agent.dispose();

	// --- 4b: primary flaps (one good answer, then down again) → stay on 保底 ---
	const flappy = new FakeProvider([{ kind: 'ok', text: 'primary is back' }], true, false, false, [true, false]);
	const agent2 = makeAgent(primaryCfg, new FakeProvider([{ kind: 'timeout' }], false));
	agent2.setFallback(fallbackCfg, new FakeProvider([{ kind: 'ok' }]));
	agent2.setProbeSchedule(60, 120);
	const events2: IModelSwitchEvent[] = [];
	agent2.onDidSwitchModel(e => events2.push(e));

	await agent2.run('please answer');
	eq(agent2.activeModel, 'gpt-5.6-luna', 'started on the 保底 model');

	// Primary answers the first probe and fails the next one — a single success
	// must NOT be enough to leave the 保底 model (that is what caused flapping).
	(agent2 as unknown as { _primaryProvider: ILLMProvider })._primaryProvider = flappy;
	await sleep(500);

	eq(agent2.activeModel, 'gpt-5.6-luna', 'a lone healthy probe does not switch back');
	ok(agent2.usingFallback, 'the agent stays on the 保底 model while the primary flaps');
	ok(flappy.healthChecks >= 2, `recovery needs more than one probe (${flappy.healthChecks} checks)`);
	eq(events2.filter(e => e.reason === 'primary-recovered').length, 0, 'no recovery was reported');
	agent2.dispose();

	// --- 4c: primary stays healthy → switch back after the threshold probes ---
	const recovered = new FakeProvider([{ kind: 'ok', text: 'primary is back' }]);
	const agent3 = makeAgent(primaryCfg, new FakeProvider([{ kind: 'timeout' }], false));
	agent3.setFallback(fallbackCfg, new FakeProvider([{ kind: 'ok' }]));
	agent3.setProbeSchedule(60, 120);
	const events3: IModelSwitchEvent[] = [];
	agent3.onDidSwitchModel(e => events3.push(e));

	await agent3.run('please answer');
	eq(agent3.activeModel, 'gpt-5.6-luna', 'started on the 保底 model');

	// Primary becomes reachable — swap the provider the probe will call.
	(agent3 as unknown as { _primaryProvider: ILLMProvider })._primaryProvider = recovered;
	await sleep(500);

	eq(agent3.activeModel, 'primary-model', 'primary model is re-adopted after it recovers');
	ok(!agent3.usingFallback, 'fallback flag cleared after recovery');
	ok(recovered.healthChecks >= 2, `recovery was confirmed by consecutive probes (${recovered.healthChecks} checks)`);
	const recovery = events3.find(e => e.reason === 'primary-recovered');
	ok(!!recovery, 'recovery is reported as a model switch');
	eq(recovery?.to, 'primary-model', 'recovery reports the model it returned to');
	ok(
		(recovery?.detail ?? '').includes('consecutive health probes'),
		'the switch-back detail states the confirmation requirement',
	);
	agent3.dispose();
}

async function testFallbackConfigResolution(): Promise<void> {
	console.log('\n[5] 保底 model resolution from routing config');

	const profiles: Record<string, IAgentConfig> = {
		'deepseek-flash': makeConfig('deepseek-flash'),
		'deepseek-v4-pro': makeConfig('deepseek-v4-pro'),
		'gpt-5.6-luna': makeConfig('gpt-5.6-luna'),
	};
	const router = new ModelRouter(
		{ enabled: true, defaultModel: 'deepseek-flash', fallbackModel: 'gpt-5.6-luna', scenarios: { fast: 'deepseek-flash' } },
		profiles,
		profiles['deepseek-flash'],
	);

	eq(router.fallbackModelId, 'gpt-5.6-luna', 'routing exposes the configured 保底 model id');
	eq(router.fallbackConfig()?.model, 'gpt-5.6-luna', 'the 保底 model resolves to a usable config');
	eq(router.describe('继续').model, 'deepseek-flash', 'a simple prompt still routes to the fast model');

	const disabled = new ModelRouter(
		{ enabled: false, fallbackModel: 'gpt-5.6-luna', scenarios: {} }, profiles, profiles['deepseek-flash'],
	);
	eq(disabled.fallbackConfig(), undefined, 'routing disabled → no 保底 model');
}

async function testOpenAiHealthCheck(): Promise<void> {
	console.log('\n[6] provider health check is cheap and fail-safe');

	const provider = new OpenAIProvider(makeConfig('gpt-5.6-luna'));
	const start = Date.now();
	const reachable = await provider.healthCheck(1000);
	const elapsed = Date.now() - start;
	eq(reachable, false, 'an unreachable endpoint reports unhealthy instead of throwing');
	ok(elapsed < 5_000, `health check fails fast (${elapsed}ms)`);

	const noKey = new OpenAIProvider(makeConfig('gpt-5.6-luna', { apiKey: '' }));
	eq(await noKey.healthCheck(500), false, 'a provider without an API key reports unhealthy');

	// Status policy, verified against a local endpoint. Measured on the real
	// gateway: unknown model → 503, max_tokens too small → 400, healthy → 200.
	const http = await import('node:http');
	let status = 200;
	let body = '{}';
	let hang = false;
	const server = http.createServer((_req, res) => {
		if (hang) return; // never answer → exercises the probe timeout
		res.writeHead(status, { 'Content-Type': 'application/json' });
		res.end(body);
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const port = (server.address() as { port: number }).port;
	const base = `http://127.0.0.1:${port}/v1`;
	const cases: Array<[number, boolean, string]> = [
		[200, true, 'a healthy model is reachable'],
		[400, true, 'a 400 (probe rejected, e.g. max_tokens floor) still counts as reachable'],
		[429, true, 'a throttled but answering model counts as reachable'],
		[500, false, 'a 500 keeps the agent on the 保底 model'],
		[503, false, 'a 503 model_not_found keeps the agent on the 保底 model'],
		[404, false, 'a 404 keeps the agent on the 保底 model'],
		[401, false, 'an auth failure keeps the agent on the 保底 model'],
	];
	for (const [code, expected, msg] of cases) {
		status = code;
		body = code === 503 ? '{"error":{"code":"model_not_found"}}' : '{}';
		const p = new OpenAIProvider(makeConfig('primary-model', { apiBase: base }));
		eq(await p.healthCheck(3000), expected, msg);
	}

	// Throttle-aware probing (used when the agent fell back because of a quota
	// error): a 429 means "still throttled", so the agent must stay on the
	// 保底 model until the model really answers.
	status = 429;
	const throttled = new OpenAIProvider(makeConfig('primary-model', { apiBase: base }));
	eq(await throttled.healthCheck(3000, { throttleSensitive: true }), false,
		'a 429 is NOT recovery when the fallback was caused by throttling');
	status = 400;
	eq(await throttled.healthCheck(3000, { throttleSensitive: true }), true,
		'a real answer (400 = probe rejected) is recovery even for a throttled primary');
	status = 200;
	eq(await throttled.healthCheck(3000, { throttleSensitive: true }), true,
		'a 200 is recovery for a throttled primary');

	hang = true;
	const hangStart = Date.now();
	const hung = await new OpenAIProvider(makeConfig('primary-model', { apiBase: base })).healthCheck(400);
	eq(hung, false, 'a model that stops answering is reported unhealthy');
	ok(Date.now() - hangStart < 3_000, 'the probe gives up on its own timeout, it does not hang the agent');

	await new Promise<void>(resolve => server.close(() => resolve()));
}

async function testReasoningLoopRecovery(): Promise<void> {
	console.log('\n[7] degenerate reasoning loop must not end the task with an empty answer');

	// First turn: the model burns its budget repeating itself and answers nothing.
	// Afterwards it behaves and produces a real summary.
	const provider = new FakeProvider([{ kind: 'loop' }, { kind: 'ok', text: 'final summary' }]);
	const agent = makeAgent(makeConfig('looping-model'), provider);

	const userMessages: string[] = [];
	agent.onDidReceiveMessage(m => {
		if (m.role === MessageRole.User) userMessages.push(m.content);
	});

	await agent.run('please answer');

	ok(provider.calls >= 2, `the degenerate turn was retried instead of accepted (${provider.calls} calls)`);
	ok(
		userMessages.some(m => m.includes('Stop repeating yourself')),
		'a corrective instruction was injected',
	);
	const assistant = agent.context.messages.filter(m => m.role === MessageRole.Assistant);
	ok(
		!assistant.some(m => m.reasoningContent && m.reasoningContent.includes('Let me do it.')),
		'the runaway reasoning block was dropped from the context',
	);
	const last = assistant[assistant.length - 1];
	eq(last?.content, 'final summary', 'the task ends with a real answer, not an empty reply');
	eq(agent.lastTaskError, undefined, 'the loop recovery does not fail the task');
	agent.dispose();
}

async function testThinkingEchoBackOnRecovery(): Promise<void> {
	console.log('\n[8] thinking-mode echo-back survives a 保底-model recovery');

	// Emulates the gateway rule measured on api.enflame.cn: a model that answers in
	// thinking mode rejects any request whose assistant messages do NOT all carry
	// reasoning_content (an EMPTY string is accepted) while the request itself ends
	// with tool results. Verified requests against the real gateway:
	//   assistant(tool_calls) + tool, no reasoning content on ANY assistant → 400
	//   same history with reasoning_content:"" on ALL assistant messages   → 200
	const http = await import('node:http');
	type SentBody = {
		messages: Array<{ role: string; reasoning_content?: string }>;
		thinking?: unknown;
	};
	const sent: SentBody[] = [];
	const server = http.createServer((req, res) => {
		let raw = '';
		req.on('data', chunk => { raw += chunk; });
		req.on('end', () => {
			const body = JSON.parse(raw) as SentBody;
			sent.push(body);
			const msgs = body.messages || [];
			const assistants = msgs.filter(m => m.role === 'assistant');
			const endsWithToolResult = msgs.length > 0 && msgs[msgs.length - 1].role === 'tool';
			const missingEcho = assistants.some(m => !('reasoning_content' in m));
			if (endsWithToolResult && assistants.length > 0 && missingEcho) {
				res.writeHead(400, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: {
					message: 'The `reasoning_content` in the thinking mode must be passed back to the API.',
					type: 'invalid_request_error', param: '', code: 'invalid_request_error',
				} }));
				return;
			}
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({
				choices: [{ message: { role: 'assistant', reasoning_content: 'thinking…', content: 'ok' } }],
				usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
			}));
		});
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

	// The history a recovered session hands back to the primary model: the last
	// turns belong to the non-thinking 保底 model, and the chain-of-thought of the
	// earlier turns was dropped on the switch — so NO assistant message has it.
	const recoveredHistory: IAgentMessage[] = [
		createMessage(MessageRole.User, 'run ls'),
		createMessage(MessageRole.Assistant, 'I ran ls and got three entries.', {
			toolCalls: [{ id: 'call_1', name: 'run_terminal', arguments: { command: 'ls' } }],
		}),
		createMessage(MessageRole.Tool, 'a b c', { toolCallId: 'call_1' }),
	];

	// Thinking mode is controlled by the model configuration, never inferred from
	// the model id. Verify both sides with arbitrary names.
	const configuredThinking = new OpenAIProvider(makeConfig('arbitrary-model-name', {
		apiBase: base,
		thinking: { type: 'enabled' },
	}));
	await configuredThinking.complete([createMessage(MessageRole.User, 'config-driven thinking')]);
	eq(JSON.stringify(sent[0].thinking), JSON.stringify({ type: 'enabled' }),
		'the configured thinking payload is sent unchanged');
	sent.length = 0;
	const unconfiguredThinking = new OpenAIProvider(makeConfig('glm-5.3', { apiBase: base }));
	await unconfiguredThinking.complete([createMessage(MessageRole.User, 'no implicit thinking')]);
	eq(sent[0].thinking, undefined, 'thinking is not inferred from a model name');
	sent.length = 0;

	// ---- (a) The model already answered in thinking mode before the swap ----
	const primary = new OpenAIProvider(makeConfig('deepseek-flash', { apiBase: base }));
	await primary.complete([createMessage(MessageRole.User, 'ping')]);
	ok(primary.supportsReasoning(), 'a model that answered with reasoning_content is known to think');

	sent.length = 0;
	await primary.complete(recoveredHistory);
	eq(sent.length, 1, 'no repair round-trip is needed once the model is known to think');
	const echoed = sent[0].messages.filter(m => m.role === 'assistant');
	ok(echoed.length > 0 && echoed.every(m => 'reasoning_content' in m),
		'the request to the thinking model echoes reasoning_content on EVERY assistant message');

	// ---- (b) Fresh process resuming a session whose reasoning was stripped ----
	const resumed = new OpenAIProvider(makeConfig('deepseek-flash', { apiBase: base }));
	ok(!resumed.supportsReasoning(), 'a fresh provider has no evidence yet');
	sent.length = 0;
	const answer = await resumed.complete(recoveredHistory);
	eq(sent.length, 2, 'the rejected request is resent once with reasoning_content restored');
	ok((answer.content || '') === 'ok' || !!answer, 'the retry succeeds instead of failing the task');
	ok(resumed.supportsReasoning(), 'the model is remembered as a thinking model after the repair');

	await new Promise<void>(resolve => server.close(() => resolve()));
}

/**
 * Rate-limit (429 / TPM-RPM quota) must behave exactly like an access timeout:
 * switch to the 保底 model, retry the SAME request, and keep the task alive.
 * Measured motivation: "OpenAI API error 429: Token usage exceeds the current
 * model TPM (tokens per minute) limit 6000000" failed 13 tasks in one 14-day
 * window because only timeouts were treated as a fallback trigger.
 */
async function testRateLimitFallback(): Promise<void> {
	console.log('\n[9] rate limit (429 / TPM quota) also falls back to the 保底 model');

	// ---- (a) detection ----
	const tpm = tpmError();
	ok(isApiRateLimitError(tpm), 'the observed TPM quota error is detected as a rate limit');
	ok(isApiRateLimitError(new Error('HTTP 429 Too Many Requests')), 'a bare 429 is detected');
	ok(isApiRateLimitError(new Error('{"error":"requests per minute limit exceeded"}')),
		'an RPM-limit message is detected');
	const asStatus = new Error('throttled') as Error & { status?: number };
	asStatus.status = 429;
	ok(isApiRateLimitError(asStatus), 'a structured status=429 is detected');
	ok(!isApiRateLimitError(new Error('OpenAI API error 4290: nope')),
		'an unrelated number that merely contains 429 is NOT a rate limit');

	// Not a rate limit: request-shape and server errors must keep their own paths.
	const reasoning400 = new Error(
		'OpenAI API error 400: {"error":{"message":"The `reasoning_content` in the thinking mode '
		+ 'must be passed back to the API.","type":"invalid_request_error"}}',
	);
	ok(!isApiRateLimitError(reasoning400), 'the reasoning_content 400 is NOT a rate limit');
	ok(!isApiFallbackTrigger(reasoning400), 'the reasoning_content 400 does not burn the 保底 model');

	// An UNREACHABLE primary is the same condition as a timeout: the request cannot
	// be served, so the 保底 model must take over. Node reports these as
	// `fetch failed` / ECONNREFUSED / ENOTFOUND, not as the word "timeout" —
	// leaving them unclassified killed tasks with a bare "fetch failed".
	eq(classifyApiFallback(new Error('fetch failed')), 'timeout',
		'a dead endpoint (fetch failed) falls back like a timeout');
	eq(classifyApiFallback(new TypeError('fetch failed')), 'timeout',
		'the fetch TypeError shape also falls back');
	{
		const connErr = new Error('fetch failed') as Error & { cause?: unknown };
		connErr.cause = { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:9' };
		eq(classifyApiFallback(connErr), 'timeout', 'a refused port falls back');
		const dnsErr = new Error('fetch failed') as Error & { cause?: unknown };
		dnsErr.cause = { code: 'ENOTFOUND' };
		eq(classifyApiFallback(dnsErr), 'timeout', 'a DNS failure falls back');
	}
	ok(!isApiRateLimitError(new Error('OpenAI API error 500: internal error')), 'a 500 is not a rate limit');
	ok(!isApiTimeoutError(tpm), 'a rate limit is not a timeout (the two triggers stay distinguishable)');
	eq(classifyApiFallback(tpm), 'rate-limit', 'classification: quota error → rate-limit');
	eq(classifyApiFallback(new Error('request timed out')), 'timeout', 'classification: timeout → timeout');
	eq(classifyApiFallback(reasoning400), undefined, 'classification: neither → no fallback');

	// ---- (b) the loop retries the same request on the 保底 model ----
	const primaryCfg = makeConfig('deepseek-flash');
	const fallbackCfg = makeConfig('gpt-5.6-luna', { maxContextTokens: 256_000, maxOutputTokens: 32_768 });
	const throttledPrimary = new FakeProvider([{ kind: 'rate-limit' }], true, false, true);

	const agent = makeAgent(primaryCfg, throttledPrimary);
	agent.setFallback(fallbackCfg, new FakeProvider([{ kind: 'ok', text: 'answered by 保底' }]));
	agent.setProbeSchedule(60, 120);
	const events: IModelSwitchEvent[] = [];
	agent.onDidSwitchModel(e => events.push(e));

	await agent.run('please answer');
	eq(agent.activeModel, 'gpt-5.6-luna', 'the request is retried on the 保底 model');
	eq(events.length, 1, 'exactly one fallback switch is reported');
	eq(events[0].reason, 'fallback-rate-limit', 'the switch is reported as a rate-limit fallback');
	ok(events[0].detail!.includes('rate limit'), 'the reason is surfaced in the switch detail');
	ok(events[0].detail!.includes('TPM'), 'the offending quota message is preserved');
	eq(agent.lastTaskError, undefined, 'the task survives instead of ending with the 429');

	// ---- (c) a throttled primary is NOT "recovered" just because it answers 429 ----
	await sleep(300);
	ok(throttledPrimary.healthChecks >= 1, 'the recovery probe ran');
	eq(throttledPrimary.lastHealthCheckOpts?.throttleSensitive, true,
		'the probe asks for throttle-aware health (429 ≠ recovered after a quota fallback)');
	eq(agent.activeModel, 'gpt-5.6-luna', 'still throttled → stay on the 保底 model');
	eq(events.length, 1, 'no switch-back while the quota window is still closed');

	// The window rolls over: the probe gets a real answer → switch back.
	throttledPrimary.throttled = false;
	await sleep(500);
	eq(agent.activeModel, 'deepseek-flash', 'the primary is re-adopted once it really answers');
	ok(!agent.usingFallback, 'fallback flag cleared after the quota recovery');
	agent.dispose();

	// ---- (d) a timeout fallback keeps the old, permissive probe policy ----
	const timingOutPrimary = new FakeProvider([{ kind: 'timeout' }], true, false, true);
	const agent2 = makeAgent(primaryCfg, timingOutPrimary);
	agent2.setFallback(fallbackCfg, new FakeProvider([{ kind: 'ok' }]));
	agent2.setProbeSchedule(60, 120);
	await agent2.run('please answer');
	await sleep(300);
	ok(timingOutPrimary.healthChecks >= 1, 'the timeout fallback also probes the primary');
	eq(timingOutPrimary.lastHealthCheckOpts?.throttleSensitive, false,
		'a timeout fallback does not make the probe throttle-sensitive');
	agent2.dispose();
}

/**
 * A gateway that does NOT implement the `thinking` parameter answers
 *
 *   400 {"error":{"message":"Unknown parameter: 'thinking'.","type":"invalid_request_error",
 *        "param":"thinking","code":"unknown_parameter"}}
 *
 * This was observed verbatim on api.enflame.cn for `gpt-5.6-luna` — the very model
 * configured as the 保底 model. Because `thinking` was enabled in models.json, every
 * request after a fallback switch earned this 400, which is not retryable, so the
 * task DIED instead of being rescued: 7 task logs (10-27, 10-30 and 5x on 11-05)
 * ended with status=failed and exactly this error, all of them right after a
 * `deepseek-flash → gpt-5.6-luna` switch.
 *
 * The provider already self-heals the same shape for `temperature` (a 400 about an
 * unsupported sampling param ⇒ drop it and resend). `thinking` is likewise an
 * OPTIONAL accelerator the endpoint may not implement, so it must degrade the same
 * way instead of failing the run.
 */
async function testUnsupportedThinkingParam(): Promise<void> {
	console.log("\n[10] a gateway without the 'thinking' param must not fail the task");

	const http = await import('node:http');
	type SentBody = { messages: Array<{ role: string; content: string | null }>; thinking?: unknown };
	const sent: SentBody[] = [];
	// Set to reproduce the gateway that rejects `thinking` outright.
	let rejectsThinking = true;
	const server = http.createServer((req, res) => {
		let raw = '';
		req.on('data', chunk => { raw += chunk; });
		req.on('end', () => {
			const body = JSON.parse(raw) as SentBody;
			sent.push(body);
			if (rejectsThinking && body.thinking !== undefined) {
				res.writeHead(400, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: {
					message: "Unknown parameter: 'thinking'.",
					type: 'invalid_request_error', param: 'thinking', code: 'unknown_parameter',
				} }));
				return;
			}
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({
				choices: [{ message: { role: 'assistant', content: 'ok' } }],
				usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
			}));
		});
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

	const cfg = makeConfig('gpt-5.6-luna', { apiBase: base, thinking: { type: 'enabled' } });

	// ---- (a) the request is repaired instead of thrown ----
	const provider = new OpenAIProvider(cfg);
	const history: IAgentMessage[] = [
		createMessage(MessageRole.User, 'run ls'),
		createMessage(MessageRole.Assistant, 'ran ls', {
			toolCalls: [{ id: 'call_1', name: 'run_terminal', arguments: { command: 'ls' } }],
		}),
		createMessage(MessageRole.Tool, 'a b c', { toolCallId: 'call_1' }),
	];
	let answer: IAgentMessage | undefined;
	let failure: string | undefined;
	try {
		answer = await provider.complete(history);
	} catch (err) {
		failure = (err as Error).message;
	}
	eq(failure, undefined, 'the 400 unknown_parameter reply does not fail the task');
	eq(answer?.content, 'ok', 'the task gets its answer from the same call');
	ok(sent.length >= 2, `the request is resent without 'thinking' (${sent.length} attempts)`);

	// ---- (b) the rejection is remembered: later requests never resend it ----
	ok(sent.length === 2 && sent[0].thinking !== undefined && sent[1].thinking === undefined,
		"only the first attempt carries 'thinking'; the repair resends without it");
	const before = sent.length;
	await provider.complete([createMessage(MessageRole.User, 'again')]);
	eq(sent.length, before + 1, 'the next turn needs exactly one request (no second 400 round-trip)');
	eq(sent[sent.length - 1].thinking, undefined, "the follow-up turn no longer sends 'thinking'");

	// ---- (c) no behaviour change for a gateway that accepts it ----
	rejectsThinking = false;
	sent.length = 0;
	const accepting = new OpenAIProvider(cfg);
	await accepting.complete([createMessage(MessageRole.User, 'hello')]);
	eq(sent.length, 1, 'a gateway that accepts the param still gets exactly one request');
	ok(JSON.stringify(sent[0].thinking) === JSON.stringify({ type: 'enabled' }),
		"the configured thinking payload is still sent when the endpoint supports it");

	// ---- (d) streaming path degrades the same way ----
	sent.length = 0;
	const streamRejecting = new OpenAIProvider(cfg);
	rejectsThinking = true;
	let streamText = '';
	let streamFailure: string | undefined;
	try {
		for await (const chunk of streamRejecting.stream([createMessage(MessageRole.User, 'hi')])) {
			streamText += chunk;
		}
	} catch (err) {
		streamFailure = (err as Error).message;
	}
	eq(streamFailure, undefined, 'the streaming path also survives a rejected thinking param');
	ok(sent.length >= 2, 'the streaming request is resent without the rejected param');

	// ---- (e) the two 400s that mention `thinking` must not be confused ----
	// The thinking-mode echo-back 400 also contains the word `thinking`, and it is
	// already covered by test [8] (its own repair path). What matters here is that
	// the new detector only fires on the explicit "unknown/unrecognized" wording,
	// so the two repairs can never be conflated.
	const echoMessage = 'The `reasoning_content` in the thinking mode must be passed back to the API.';
	eq(isUnknownThinkingParamError(echoMessage), false,
		'the echo-back 400 is NOT treated as an unknown-parameter 400');
	eq(isUnknownThinkingParamError('Unknown parameter: \'thinking\'.'), true,
		'the observed gateway reply is detected');

	await new Promise<void>(resolve => server.close(() => resolve()));
}

/**
 * Anthropic provider: endpoint derivation + deep-thinking payload.
 *
 * Regression guard for the Claude entries in models.json: the provider used to
 * append `/v1/messages` unconditionally, so a config that already pointed at
 * `.../v1/messages` produced `.../v1/messages/v1/messages` → 404. It also
 * hard-coded `max_tokens: 4096` and never sent `thinking`, so "deep thinking"
 * was configured but never requested.
 */
async function testAnthropicEndpointAndThinking(): Promise<void> {
	console.log('\n[anthropic endpoint + thinking]');

	const { AnthropicProvider } = await import('vs/workbench/services/agent/browser/llmAnthropic');

	const mk = (over: Partial<IAgentConfig> = {}) => new AnthropicProvider({
		...makeConfig('claude-opus-4-8'),
		provider: 'anthropic',
		...over,
	} as IAgentConfig);

	eq(mk({ apiBase: 'https://api.anthropic.com' }).messagesUrl,
		'https://api.anthropic.com/v1/messages', 'a bare host gets /v1/messages appended');
	eq(mk({ apiBase: 'https://testapi2.enflame.cn/v1/messages' }).messagesUrl,
		'https://testapi2.enflame.cn/v1/messages', 'a full /v1/messages base is not doubled');
	eq(mk({ apiBase: 'https://testapi2.enflame.cn/v1' }).messagesUrl,
		'https://testapi2.enflame.cn/v1/messages', 'a /v1 base gets /messages appended');
	eq(mk({ apiBase: 'https://testapi2.enflame.cn/v1/messages/' }).messagesUrl,
		'https://testapi2.enflame.cn/v1/messages', 'a trailing slash is tolerated');

	// Deep thinking is on by default and carries a real budget_tokens, which the
	// Messages API requires (a bare {"type":"enabled"} is silently ignored).
	const thinkingProvider = mk({ thinking: { type: 'enabled' }, maxOutputTokens: 64000 });
	const body = (thinkingProvider as unknown as {
		_buildBody: (o: Record<string, unknown>, c: boolean) => Record<string, unknown>;
	})._buildBody({ messages: [createMessage(MessageRole.User, 'hi')], temperature: 0 }, false);
	const thinking = body.thinking as { type: string; budget_tokens?: number } | undefined;
	eq(thinking?.type, 'enabled', 'thinking is sent when models.json enables it');
	ok(typeof thinking?.budget_tokens === 'number' && thinking.budget_tokens >= 1024,
		`thinking carries a budget_tokens >= 1024 (got ${thinking?.budget_tokens})`);
	ok((body.max_tokens as number) > (thinking?.budget_tokens ?? 0),
		'max_tokens exceeds the thinking budget');
	eq(body.max_tokens, 64000, 'max_tokens follows maxOutputTokens instead of a hard-coded 4096');

	const explicit = mk({ thinking: { type: 'enabled', budget_tokens: 2048 }, maxOutputTokens: 64000 });
	const explicitBody = (explicit as unknown as {
		_buildBody: (o: Record<string, unknown>, c: boolean) => Record<string, unknown>;
	})._buildBody({ messages: [createMessage(MessageRole.User, 'hi')], temperature: 0 }, false);
	eq((explicitBody.thinking as { budget_tokens?: number }).budget_tokens, 2048,
		'an explicit budget_tokens from models.json is respected');

	const noThinking = mk({ maxOutputTokens: 8000 });
	const plainBody = (noThinking as unknown as {
		_buildBody: (o: Record<string, unknown>, c: boolean) => Record<string, unknown>;
	})._buildBody({ messages: [createMessage(MessageRole.User, 'hi')], temperature: 0 }, false);
	eq(plainBody.thinking, undefined, 'no thinking block when models.json does not enable it');
	eq(plainBody.max_tokens, 8000, 'max_tokens still follows the config without thinking');
}

/**
 * Anthropic provider degradation: a gateway that rejects an optional extension
 * must not fail the task. Each repair is independent:
 *   - `thinking` rejected        → retry without extended thinking;
 *   - `temperature` + thinking   → retry with temperature=1 (spec requires it);
 *   - `cache_control` rejected   → retry without cache breakpoints.
 */
async function testAnthropicDegradation(): Promise<void> {
	console.log('\n[anthropic degradation]');
	const http = await import('node:http');
	const { AnthropicProvider } = await import('vs/workbench/services/agent/browser/llmAnthropic');

	const run = async (
		label: string,
		reject: (body: Record<string, unknown>) => string | undefined,
		expect: (bodies: Array<Record<string, unknown>>, provider: InstanceType<typeof AnthropicProvider>) => void,
	) => {
		const bodies: Array<Record<string, unknown>> = [];
		const server = http.createServer((req, res) => {
			let raw = '';
			req.on('data', c => { raw += c; });
			req.on('end', () => {
				let body: Record<string, unknown> = {};
				try { body = JSON.parse(raw); } catch { /* ignore */ }
				bodies.push(body);
				const err = reject(body);
				if (err) {
					res.writeHead(400, { 'Content-Type': 'application/json' });
					res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: err } }));
					return;
				}
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({
					id: 'msg_mock', type: 'message', role: 'assistant', model: body.model,
					content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
					usage: { input_tokens: 10, output_tokens: 5 },
				}));
			});
		});
		await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
		const port = (server.address() as { port: number }).port;
		const provider = new AnthropicProvider({
			...makeConfig('claude-opus-4-8'),
			provider: 'anthropic',
			apiBase: `http://127.0.0.1:${port}`,
			maxOutputTokens: 64000,
			thinking: { type: 'enabled' },
		} as IAgentConfig);
		const reply = await provider.complete([createMessage(MessageRole.User, 'hi')]);
		eq(reply.content, 'ok', `${label}: the task still gets its answer`);
		expect(bodies, provider);
		await new Promise<void>(r => server.close(() => r()));
	};

	await run(
		'a gateway without the thinking param',
		b => (b.thinking ? "Unknown parameter: 'thinking'." : undefined),
		(bodies, provider) => {
			eq(bodies.length, 2, 'the request is resent once without thinking');
			ok(bodies[0].thinking !== undefined, 'the first attempt carries thinking');
			eq(bodies[1].thinking, undefined, 'the retry drops thinking');
			eq(provider.thinkingDisabled, true, 'thinking is remembered as unsupported');
		},
	);

	await run(
		'a gateway that rejects temperature with thinking',
		b => (b.thinking && b.temperature !== 1
			? 'temperature may only be set to 1 when thinking is enabled'
			: undefined),
		bodies => {
			eq(bodies.length, 2, 'the request is resent once');
			eq(bodies[1].temperature, 1, 'the retry pins temperature to 1');
			ok(bodies[1].thinking !== undefined, 'deep thinking is kept, not dropped');
		},
	);

	await run(
		'a gateway without prompt caching',
		b => (JSON.stringify(b).includes('cache_control') ? 'unexpected field cache_control' : undefined),
		(bodies, provider) => {
			eq(bodies.length, 2, 'the request is resent once without cache breakpoints');
			ok(!JSON.stringify(bodies[1]).includes('cache_control'), 'the retry has no cache_control');
			eq(provider.promptCachingDisabled, true, 'caching is remembered as unsupported');
		},
	);
}

async function main(): Promise<void> {
	await testDegenerateReasoningDetection();
	testReportFormatting();
	await testContextHygieneOnSwitch();
	await testFallbackAndRecoveryProbe();
	await testFallbackConfigResolution();
	await testOpenAiHealthCheck();
	await testReasoningLoopRecovery();
	await testThinkingEchoBackOnRecovery();
	await testRateLimitFallback();
	await testUnsupportedThinkingParam();
	await testAnthropicEndpointAndThinking();
	await testAnthropicDegradation();

	console.log(`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: ${passed} passed, ${failed} failed`);
	process.exit(failed === 0 ? 0 : 1);
}

void main();
