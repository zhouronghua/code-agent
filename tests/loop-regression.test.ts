/*---------------------------------------------------------------------------------------------
 *  Regression tests: the two real loops from the task logs must now terminate.
 *
 *  These drive the REAL AgentLoop with a fake provider that reproduces the exact
 *  shapes found in ~/.agents/tasks:
 *
 *    A. verification ping-pong — answer, get verified, re-run the SAME command,
 *       answer again (task_1794379217529_33a0i2: 2109 rounds / 4723 steps / 8.28 h)
 *    B. identical repeated action — the same command with identical output
 *       (task_1794379217529_33a0i2: 451x; task_1794074673304_1rst2o: 308x)
 *
 *  Before the fix both ran until maxSteps. Now they must stop early.
 *
 *  Run:
 *    npm run test:loop-regression
 *--------------------------------------------------------------------------------------------*/

import {
	createMessage,
	MessageRole,
	IAgentConfig,
	IAgentMessage,
	IToolResult,
} from 'vs/workbench/services/agent/common/agentModels';
import { ILLMProvider } from 'vs/workbench/services/agent/browser/llmProvider';
import { AgentLoop } from 'vs/workbench/contrib/agent/common/agent';
import { AgentModeManager } from 'vs/workbench/contrib/agent/common/agentModes';
import { AgentCheckpointManager } from 'vs/workbench/contrib/agent/common/agentCheckpoint';
import { AgentTool, ToolRegistry } from 'vs/workbench/contrib/agent/common/agentTools';
import { MAX_STAGNATION_NUDGES, MAX_TOTAL_VERIFICATION_ROUNDS, STAGNATION_MIN_REPEATS } from 'vs/workbench/contrib/agent/common/agentProgressGuard';
import fs from 'fs';
import os from 'os';
import path from 'path';

// The DoD guard writes its handoff under the agent home; point that at a throwaway
// directory so the test never touches the real `~/.agents/handoffs`.
const TEST_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-regression-home-'));
process.env.AGENT_HOME = TEST_AGENT_HOME;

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

function makeConfig(over: Partial<IAgentConfig> = {}): IAgentConfig {
	return {
		provider: 'openai',
		model: 'test-model',
		apiKey: 'test-key',
		apiBase: 'http://127.0.0.1:9/v1',
		maxSteps: 400,
		maxContextTokens: 200_000,
		maxOutputTokens: 8_000,
		temperature: 0,
		stepTimeout: 5_000,
		taskTimeout: 120_000,
		...over,
	};
}

/** A tool that always returns the same output (like a verify script). */
class FixedOutputTool extends AgentTool {
	readonly name = 'run_terminal';
	readonly description = 'runs a command';
	readonly parameters = { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] };
	executions = 0;
	constructor(private readonly _output: string) { super(); }
	async execute(): Promise<IToolResult> {
		this.executions++;
		return { toolCallId: '', success: true, output: this._output };
	}
}

/**
 * Reproduces the ping-pong: alternate "answer text" and "call the same tool".
 *
 * This is exactly the shape in the logs:
 *   step N   : run_terminal (verify script)
 *   step N+1 : "## 验证结论（第 2/2 轮）…"
 *   step N+2 : "## 最终总结 …"
 *   step N+3 : run_terminal (the SAME script)   <- used to reset the budget
 */
class PingPongProvider implements ILLMProvider {
	readonly name = 'ping-pong';
	calls = 0;
	constructor(private readonly _command: string) { }

	async complete(messages: IAgentMessage[]): Promise<IAgentMessage> {
		this.calls++;
		// Every third call re-runs the same verification command.
		if (this.calls % 3 === 1) {
			return createMessage(MessageRole.Assistant, '', {
				toolCalls: [{ id: `c${this.calls}`, name: 'run_terminal', arguments: { command: this._command } }],
			});
		}
		return createMessage(MessageRole.Assistant, '## 验证结论（第 2/2 轮）\npipeline_rc=0 verify: OK dirty=0');
	}

	async *stream(): AsyncIterableIterator<string> { yield ''; }
	countTokens(t: string): number { return Math.ceil((t || '').length / 4); }
	supportsStreaming(): boolean { return false; }
}

/** Always calls the same tool with the same args (the 451x loop). */
class SameCallProvider implements ILLMProvider {
	readonly name = 'same-call';
	calls = 0;
	constructor(private readonly _command: string) { }

	async complete(): Promise<IAgentMessage> {
		this.calls++;
		return createMessage(MessageRole.Assistant, 'checking again', {
			toolCalls: [{ id: `c${this.calls}`, name: 'run_terminal', arguments: { command: this._command } }],
		});
	}

	async *stream(): AsyncIterableIterator<string> { yield ''; }
	countTokens(t: string): number { return Math.ceil((t || '').length / 4); }
	supportsStreaming(): boolean { return false; }
}

function makeAgent(provider: ILLMProvider, tool: AgentTool, maxSteps = 400): AgentLoop {
	const registry = new ToolRegistry();
	registry.register(tool);
	return new AgentLoop(
		makeConfig({ maxSteps }),
		provider,
		registry,
		new AgentModeManager(),
		new AgentCheckpointManager({} as never),
		'/tmp',
	);
}

function signals(agent: AgentLoop): string[] {
	const log = agent.exportTaskLog('completed');
	return (log.issueSignals ?? []).map(s => s.kind);
}

// ---------------------------------------------------------------------------
// A. verification ping-pong must terminate
// ---------------------------------------------------------------------------
async function testPingPong(): Promise<void> {
	console.log('\n[loop-regression] A. verification ping-pong terminates');

	const cmd = 'cd ~/.agents/skills/gcu500-simt && bash run.sh && python3 scripts/verify.py';
	const provider = new PingPongProvider(cmd);
	const tool = new FixedOutputTool('pipeline_rc=0 verify: OK (0 warning(s)) dirty=0');
	const agent = makeAgent(provider, tool, 400);

	// The task text must contain a COMPLEX_TASK_KEYWORD ("优化"), because
	// `skipSelfVerification = !isComplex`: a simple task skips verification
	// rounds entirely and would never reproduce the ping-pong. The real task
	// (task_1794379217529_33a0i2) said "…方便后面gcu500编程优化时可以参考…".
	const started = Date.now();
	await agent.run('生成 gcu500 simt 全局 skills，方便后面 gcu500 编程优化时参考');
	const elapsed = Date.now() - started;

	console.log(`    provider calls: ${provider.calls}, tool executions: ${tool.executions}, ${elapsed}ms`);
	ok(provider.calls < 400, `the run stopped before maxSteps (calls=${provider.calls} < 400)`);
	ok(tool.executions <= STAGNATION_MIN_REPEATS + 2,
		`the identical verify command ran at most ~${STAGNATION_MIN_REPEATS} times (got ${tool.executions})`);
	ok(provider.calls < 60, `the run is bounded by the guards, not by maxSteps (calls=${provider.calls})`);
	// The decisive assertion: the verification budget was NOT re-armed by the
	// repeated tool call, so the run concluded after the 2-round budget.
	ok(provider.calls <= 8,
		`the verification budget was not re-armed by the repeat (calls=${provider.calls} <= 8)`);

	agent.dispose();
}

// ---------------------------------------------------------------------------
// B. identical repeated action must be nudged, then bounded
// ---------------------------------------------------------------------------
async function testSameCallLoop(): Promise<void> {
	console.log('\n[loop-regression] B. identical repeated action is nudged, then bounded');

	const cmd = 'cd /work/ronghua.zhou/code/agent_bm && printf "tree_dirty=%s HEAD=%s"';
	const provider = new SameCallProvider(cmd);
	const tool = new FixedOutputTool('tree_dirty=0 HEAD=abc123');
	const agent = makeAgent(provider, tool, 400);
	const seen: string[] = [];
	agent.onDidReceiveMessage(m => { if (m.content) seen.push(m.content); });

	await agent.run('check the tree state');
	console.log(`    provider calls: ${provider.calls}, tool executions: ${tool.executions}`);

	// A repeat is a MODEL failure, not a reason to abandon the task: the run is
	// nudged to change approach (session_1797813385597_ds3x31 stopped on the very
	// first verdict and delivered nothing).
	const nudges = seen.filter(m => m.includes('repeated the same action') && m.includes('Do something DIFFERENT'));
	eq(nudges.length, MAX_STAGNATION_NUDGES,
		`the model was nudged ${MAX_STAGNATION_NUDGES} times before the run gave up`);
	ok(seen.some(m => m.includes('which path should I take next')),
		'the final stop asks the user for a decision instead of silently walking away');
	ok(tool.executions <= STAGNATION_MIN_REPEATS * (MAX_STAGNATION_NUDGES + 1),
		`the identical command is bounded by the nudge budget (got ${tool.executions})`);
	ok(provider.calls < 40, `the run did not burn 400 steps (calls=${provider.calls})`);

	agent.dispose();
}

/**
 * The regression for session_1797813385597_ds3x31.
 *
 * The model re-ran `git diff --stat && git diff | head -200` six times in a row
 * (it had already made the edits and never pushed them to Gerrit / triggered
 * CI). The stagnation guard printed "Stopping here…" and the run ended with the
 * requested work undone.
 *
 * Contract: a repeated call must NUDGE the model and keep the run alive. The
 * task may only stop when the work is done, or when the model is genuinely
 * blocked on a decision.
 */
class StuckThenWorksProvider implements ILLMProvider {
	readonly name = 'stuck-then-works';
	calls = 0;

	async complete(messages: IAgentMessage[]): Promise<IAgentMessage> {
		this.calls++;
		const nudged = messages.some(m => m.role === MessageRole.User && m.content.includes('Do something DIFFERENT'));
		if (!nudged) {
			// the degenerate loop: the same call, over and over
			return createMessage(MessageRole.Assistant, 'let me look at the diff again', {
				toolCalls: [{ id: `c${this.calls}`, name: 'run_terminal', arguments: { command: 'git diff --stat' } }],
			});
		}
		// after the nudge: do the actual work, then finish
		if (this.calls < 12) {
			return createMessage(MessageRole.Assistant, 'pushing the patch', {
				toolCalls: [{ id: `c${this.calls}`, name: 'run_terminal', arguments: { command: `git push origin HEAD~${this.calls}` } }],
			});
		}
		return createMessage(MessageRole.Assistant, 'patch pushed to gerrit and CI triggered');
	}

	async *stream(): AsyncIterableIterator<string> { yield ''; }
	countTokens(t: string): number { return Math.ceil((t || '').length / 4); }
	supportsStreaming(): boolean { return false; }
}

/** Echoes the command, so different commands produce different results. */
class EchoTool extends AgentTool {
	readonly name = 'run_terminal';
	readonly description = 'runs a command';
	readonly parameters = { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] };
	executions = 0;
	readonly commands: string[] = [];
	async execute(args: Record<string, unknown>): Promise<IToolResult> {
		this.executions++;
		this.commands.push(String(args.command));
		return { toolCallId: '', success: true, output: `ran: ${String(args.command)}` };
	}
}

/**
 * The regression for the RETRY of session_1797813385597_ds3x31.
 *
 * The model (deepseek, thinking mode) re-emitted the SAME reasoning paragraph
 * on every step and re-issued the same `git log` command 24 times. The
 * stagnation nudge was read ("I need to stop repeating") and then ignored,
 * because the anchor was the model's OWN reasoning — the thinking-mode API
 * requires reasoning_content to be echoed back on every assistant message, so
 * each step continued the stuck paragraph instead of reading the tool result.
 * The run stopped after 3 nudges with the requested work undone.
 *
 * Contract: a cross-step reasoning repeat is detected on the SECOND identical
 * block (long before the 6-repeat stagnation threshold), the repeated reasoning
 * is dropped from the context, the repeated call is not executed again, and the
 * run keeps going until the work is done.
 */
const STUCK_REASONING = [
	'The build dir `cmake_build_gcu500_37` is stale — it was configured against an older source tree.',
	'Wait — actually the errors are in ConvertLayoutOpToLLVM.cpp which is a source file in the current tree.',
	'Let me check whether the build dir is actually usable.',
	'Let me check the git log for the triton submodule pointer.',
].join('\n');

class ReasoningLoopProvider implements ILLMProvider {
	readonly name = 'reasoning-loop';
	calls = 0;

	async complete(messages: IAgentMessage[]): Promise<IAgentMessage> {
		this.calls++;
		// The anchor is the model's own echoed reasoning: while it is still in the
		// history the model keeps continuing it, whatever the tool result said.
		const anchored = this.calls === 1 || messages.some(m =>
			m.role === MessageRole.Assistant && (m.reasoningContent || '').includes('cmake_build_gcu500_37'));
		if (anchored) {
			return createMessage(MessageRole.Assistant, '', {
				reasoningContent: STUCK_REASONING,
				toolCalls: [{
					id: `c${this.calls}`, name: 'run_terminal',
					arguments: { command: 'git log --oneline -3 -- ConvertLayoutOpToLLVM.cpp' },
				}],
			});
		}
		// anchor dropped -> the model re-derives from the tool results and works
		if (this.calls < 8) {
			return createMessage(MessageRole.Assistant, 'reconfiguring the build dir', {
				reasoningContent: `step ${this.calls}: the build dir is stale, so configure a fresh one.`,
				toolCalls: [{
					id: `c${this.calls}`, name: 'run_terminal',
					arguments: { command: `cmake -B build-${this.calls}` },
				}],
			});
		}
		return createMessage(MessageRole.Assistant, 'patch pushed to gerrit and CI triggered');
	}

	async *stream(): AsyncIterableIterator<string> { yield ''; }
	countTokens(t: string): number { return Math.ceil((t || '').length / 4); }
	supportsStreaming(): boolean { return false; }
}

async function testReasoningLoopIsBroken(): Promise<void> {
	console.log('\n[loop-regression] B3. a cross-step reasoning loop is broken, not stopped');

	const provider = new ReasoningLoopProvider();
	const tool = new EchoTool();
	const agent = makeAgent(provider, tool, 400);
	const seen: string[] = [];
	agent.onDidReceiveMessage(m => { if (m.content) seen.push(m.content); });

	await agent.run('整理 patch 推到 gerrit 并触发 ci');

	console.log(`    provider calls: ${provider.calls}, tool executions: ${tool.executions}`);
	ok(seen.some(m => m.includes('VERBATIM')), 'the reasoning loop was detected and named');
	ok(seen.some(m => m.includes('[skipped] your reasoning repeated')),
		'the repeated call was not executed again');
	ok(seen.some(m => m.includes('patch pushed to gerrit and CI triggered')),
		'the run went on to finish the requested work instead of stopping');
	const repeated = tool.commands.filter(c => c.includes('ConvertLayoutOpToLLVM.cpp')).length;
	ok(repeated < STAGNATION_MIN_REPEATS,
		`the repeated call was not re-run to the stagnation threshold (ran ${repeated}x)`);
	ok(!seen.some(m => m.includes('Stopping here')), 'the run never printed the give-up message');

	agent.dispose();
}

async function testStagnationNudgeKeepsWorking(): Promise<void> {
	console.log('\n[loop-regression] B2. a stuck model is nudged, not abandoned');

	const provider = new StuckThenWorksProvider();
	const tool = new EchoTool();
	const agent = makeAgent(provider, tool, 400);
	const seen: string[] = [];
	agent.onDidReceiveMessage(m => { if (m.content) seen.push(m.content); });

	await agent.run('整理 patch 推到 gerrit 并触发 ci');

	console.log(`    provider calls: ${provider.calls}, tool executions: ${tool.executions}`);
	ok(seen.some(m => m.includes('Do something DIFFERENT')), 'the stuck model was nudged to change approach');
	ok(seen.some(m => m.includes('patch pushed to gerrit and CI triggered')),
		'the run went on to finish the requested work instead of stopping');
	ok(tool.executions > STAGNATION_MIN_REPEATS,
		`work continued after the repeat threshold (executions=${tool.executions})`);
	ok(!seen.some(m => m.includes('Stopping here')), 'the run never printed the give-up message');

	agent.dispose();
}

// ---------------------------------------------------------------------------
// C. a genuinely progressing run is NOT stopped
// ---------------------------------------------------------------------------
async function testRealWorkNotStopped(): Promise<void> {
	console.log('\n[loop-regression] C. real work is not mistaken for a loop');

	// Each call returns a DIFFERENT result, like a build that keeps producing new
	// errors, or a poll whose status advances.
	class ProgressProvider implements ILLMProvider {
		readonly name = 'progress';
		calls = 0;
		async complete(): Promise<IAgentMessage> {
			this.calls++;
			if (this.calls > 12) return createMessage(MessageRole.Assistant, 'all done');
			return createMessage(MessageRole.Assistant, `step ${this.calls}`, {
				toolCalls: [{ id: `c${this.calls}`, name: 'run_terminal', arguments: { command: `make step-${this.calls}` } }],
			});
		}
		async *stream(): AsyncIterableIterator<string> { yield ''; }
		countTokens(t: string): number { return Math.ceil((t || '').length / 4); }
		supportsStreaming(): boolean { return false; }
	}

	class VaryingTool extends AgentTool {
		readonly name = 'run_terminal';
		readonly description = 'runs a command';
		readonly parameters = { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] };
		executions = 0;
		async execute(args: Record<string, unknown>): Promise<IToolResult> {
			this.executions++;
			return { toolCallId: '', success: true, output: `output for ${String(args.command)}` };
		}
	}

	const provider = new ProgressProvider();
	const tool = new VaryingTool();
	const agent = makeAgent(provider, tool, 400);
	await agent.run('do real work');

	console.log(`    provider calls: ${provider.calls}, tool executions: ${tool.executions}`);
	eq(tool.executions, 12, 'all 12 genuinely different steps ran');
	ok(provider.calls >= 13, 'the run reached its own conclusion instead of being cut off');

	agent.dispose();
}

// ---------------------------------------------------------------------------
// D. the run-wide verification ceiling exists and is looser than the per-round one
// ---------------------------------------------------------------------------
console.log('\n[loop-regression] D. verification ceiling');

ok(MAX_TOTAL_VERIFICATION_ROUNDS > 2,
	`the run-wide ceiling (${MAX_TOTAL_VERIFICATION_ROUNDS}) does not break the normal 2-round flow`);
ok(MAX_TOTAL_VERIFICATION_ROUNDS < 400,
	`the run-wide ceiling (${MAX_TOTAL_VERIFICATION_ROUNDS}) is far below maxSteps, so it actually bounds the loop`);

// ---------------------------------------------------------------------------
// E. THE 377036 WALK-AWAY: "push + trigger CI + one poll saying running" then a
//    final answer must NOT end the run while the user asked for "直到 ci pass"
// ---------------------------------------------------------------------------
/* eslint-disable @typescript-eslint/no-explicit-any */

const PUSH_CMD = 'cd /work/ronghua.zhou/code/kurama && git commit --amend && git push --no-thin origin HEAD:refs/for/main';
const TRIGGER_CMD = 'python3 ~/.agents/skills/dolphin-mcp/mcp.py call add_gerrit_review \'{"change_id":"377036","comments":{"/PATCHSET_LEVEL":[{"message":"ci all build"}]}}\'';
const POLL_CMD = 'python3 ~/.agents/skills/dolphin-mcp/mcp.py call list_pipeline_runs \'{"pipeline_uuid":"p-x"}\' | grep 377036';

/** Echoes a canned output per command, so the loop sees real trigger/poll evidence. */
class CannedTool extends AgentTool {
	readonly parameters = { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] };
	executions: string[] = [];
	constructor(readonly name: string, private readonly _outputs: Array<(cmd: string) => string>) {
		super();
	}
	readonly description = 'canned';
	async execute(args: Record<string, unknown>): Promise<IToolResult> {
		const cmd = String(args.command ?? '');
		this.executions.push(cmd);
		for (const f of this._outputs) {
			const out = f(cmd);
			if (out) return { toolCallId: '', success: true, output: out };
		}
		return { toolCallId: '', success: true, output: 'ok' };
	}
}

/**
 * Replays task_1796814593078_00a5jh step-by-step: push, trigger, ONE poll that says
 * "running", then the walk-away answer. Only after the guard has refused it does the
 * CI finally report a verdict.
 */
class WalkAwayProvider implements ILLMProvider {
	readonly name = 'walk-away';
	calls = 0;
	constructor(private readonly _script: Array<() => IAgentMessage>) { }

	async complete(): Promise<IAgentMessage> {
		const i = this.calls++;
		const step = this._script[Math.min(i, this._script.length - 1)];
		return step();
	}

	async *stream(): AsyncIterableIterator<string> { yield ''; }
	countTokens(t: string): number { return Math.ceil((t || '').length / 4); }
	supportsStreaming(): boolean { return false; }
}

function toolCall(id: string, name: string, args: Record<string, unknown>): IAgentMessage {
	return createMessage(MessageRole.Assistant, '', { toolCalls: [{ id, name, arguments: args }] });
}

async function testWalkAwayIsRefused(): Promise<void> {
	console.log('\n[loop-regression] E. "trigger CI then conclude" is refused until a verdict exists');

	// NOTE: the task text carries NO COMPLEX_TASK_KEYWORD, exactly like the real one
	// ("修复之后重新更新patch，并触发ci，直到ci pass") — the guard must still run.
	const task = '修复之后重新更新patch，并触发ci，直到ci pass';

	const script: Array<() => IAgentMessage> = [
		() => toolCall('c1', 'run_terminal', { command: PUSH_CMD }),
		() => toolCall('c2', 'run_terminal', { command: TRIGGER_CMD }),
		() => toolCall('c3', 'poll', { command: POLL_CMD }),
		// the walk-away answer, verbatim in spirit
		() => createMessage(MessageRole.Assistant, 'ps22 已推送并触发 CI（run 4004 正在跑）。编译+测试约 40–70 分钟，超出本会话剩余时间，后续需跟进。'),
		// after being refused: look again — this time CI has a verdict
		() => toolCall('c4', 'poll', { command: POLL_CMD }),
		() => createMessage(MessageRole.Assistant, 'CI 已通过（CI-Test+1），任务完成。'),
	];

	const provider = new WalkAwayProvider(script);
	const terminal = new CannedTool('run_terminal', [
		cmd => (cmd.includes('add_gerrit_review') ? '{"success": true, "message": "review added"}' : ''),
		cmd => (cmd.includes('git push') ? 'remote: ps22 pushed' : ''),
	]);
	const poll = new CannedTool('poll', [
		cmd => (cmd.includes('list_pipeline_runs') && pollCount++ === 0
			? 'ps22 run iid=4004 status=running runinfo=5909975'
			: 'ps22 run iid=4004 status=success runinfo=5909975 CI-Test+1 测试通过'),
	]);
	let pollCount = 0;

	const registry = new ToolRegistry();
	registry.register(terminal);
	registry.register(poll);
	const agent = new AgentLoop(
		makeConfig({ maxSteps: 60 }),
		provider,
		registry,
		new AgentModeManager(),
		new AgentCheckpointManager({} as never),
		'/tmp',
	);
	const seen: string[] = [];
	agent.onDidReceiveMessage(m => { if (m.content) seen.push(m.content); });

	await agent.run(task);

	const guardMessages = seen.filter(m => m.includes('DoD guard'));
	console.log(`    provider calls: ${provider.calls}, guard messages: ${guardMessages.length}`);
	ok(guardMessages.length >= 1, 'the conclusion was refused at least once');
	ok(guardMessages.some(m => m.includes('直到ci pass')), 'the refusal quotes the user\'s condition');
	ok(guardMessages.some(m => m.includes('step 3') || m.includes('step 2')), 'the refusal cites the poll that said running');
	ok(provider.calls >= 6, `the run continued instead of ending on the walk-away answer (calls=${provider.calls})`);
	ok(seen.some(m => m.includes('CI-Test+1')), 'the loop only settled after a real verdict');
	eq(signals(agent).filter(s => s === 'dod-guard').length, 1, 'the refusal is recorded as one issue signal');

	// The handoff is persisted as soon as the conclusion is refused (silently — the model is
	// not told about it until the guard gives up), so a killed session still leaves a trail.
	const handoffDir = path.join(TEST_AGENT_HOME, 'handoffs');
	const files = fs.existsSync(handoffDir) ? fs.readdirSync(handoffDir) : [];
	ok(files.length >= 1, 'a handoff file was written on the first refusal');
	if (files.length > 0) {
		const md = fs.readFileSync(path.join(handoffDir, files[0]), 'utf8');
		ok(md.includes('未完成的异步任务'), 'it uses the handoff format');
		ok(md.includes('4004') && md.includes('5909975'),
			'it carries the run identifiers lifted from the evidence');
		ok(md.includes('直到ci pass'), 'it records the condition that was not met');
	}

	agent.dispose();
}

/** Control: the same walk-away WITHOUT a "until pass" condition is still accepted. */
async function testWalkAwayAcceptedWhenNotConditional(): Promise<void> {
	console.log('\n[loop-regression] F. without a completion condition the guard stays inert');

	const provider = new WalkAwayProvider([
		() => toolCall('c1', 'run_terminal', { command: PUSH_CMD }),
		() => toolCall('c2', 'poll', { command: POLL_CMD }),
		() => createMessage(MessageRole.Assistant, '已推送，CI 在跑，就到这里。'),
	]);
	let n = 0;
	const terminal = new CannedTool('run_terminal', [cmd => (cmd.includes('git push') ? 'remote: ps22 pushed' : '')]);
	const poll = new CannedTool('poll', [() => (n++ === 0 ? 'ps22 run iid=4004 status=running' : 'ok')]);

	const registry = new ToolRegistry();
	registry.register(terminal);
	registry.register(poll);
	const agent = new AgentLoop(
		makeConfig({ maxSteps: 60 }),
		provider,
		registry,
		new AgentModeManager(),
		new AgentCheckpointManager({} as never),
		'/tmp',
	);
	const seen: string[] = [];
	agent.onDidReceiveMessage(m => { if (m.content) seen.push(m.content); });

	await agent.run('把 377036 的 patch 推一下，看看 ci 状态');

	console.log(`    provider calls: ${provider.calls}, guard messages: ${seen.filter(m => m.includes('DoD guard')).length}`);
	eq(seen.filter(m => m.includes('DoD guard')).length, 0, 'no refusal: this task never asked to wait for a pass');
	ok(provider.calls <= 4, `the ordinary task still concludes promptly (calls=${provider.calls})`);

	agent.dispose();
}

/**
 * The exact failure this guard was written for: the model closes with a plan and
 * no tool call, so the loop must NOT treat it as the final answer.
 *
 * Reproduced from task_1796866733827_7w2fh7 (kurama caps 4.3, 14 steps): the last
 * step said 「我打算继续做的（无需你确认就往下走）」 and the host printed
 * "--- Task completed ---" while all three planned steps stayed unexecuted.
 */
async function testPromiseOnlyAnswerIsRefused(): Promise<void> {
	console.log('\n[loop-regression] H. a plan-only conclusion is pushed back, not accepted');

	const REAL_PLAN = '## CI 现状\n\n- ps26 已推送，run 4020 正在跑；\n\n' +
		'### 我打算继续做的（无需你确认就往下走）\n\n' +
		'1. 本地复现 hardsigmoid 与 tl_range_num_stages；\n' +
		'2. 按规格给 tl_range 接上 cp.async.*；\n' +
		'3. 每修一项就本地验证 → 推 patch → ci all build，直到 GCU500 全绿。';

	const provider = new WalkAwayProvider([
		() => toolCall('c1', 'run_terminal', { command: 'grep -rn "efvm.gemm" llvm/lib/Target/EFVM' }),
		// the walk-away: a plan with no tool call
		() => createMessage(MessageRole.Assistant, REAL_PLAN),
		// after being pushed back: act
		() => toolCall('c2', 'run_terminal', { command: 'python -m pytest test_core.py -k hardsigmoid' }),
		() => createMessage(MessageRole.Assistant, '已完成：hardsigmoid 与 tl_range 两个用例本地通过，patch 已推送。'),
	]);
	const tool = new CannedTool('run_terminal', [() => 'ok']);

	const registry = new ToolRegistry();
	registry.register(tool);
	const agent = new AgentLoop(
		makeConfig({ maxSteps: 60 }),
		provider,
		registry,
		new AgentModeManager(),
		new AgentCheckpointManager({} as never),
		'/tmp',
	);
	const seen: string[] = [];
	agent.onDidReceiveMessage(m => { if (m.content) seen.push(m.content); });

	// NOTE: no COMPLEX_TASK_KEYWORDS here — that is what made skipSelfVerification
	// true in the real run, so the generic verification round never fired.
	await agent.run('其他测试先试着用c++的case试探一下新的topscc需要用什么接口，确认一下当前应该怎么用新的接口接上这些case');

	const nudge = seen.filter(m => m.includes('Promise guard'));
	console.log(`    provider calls: ${provider.calls}, promise nudges: ${nudge.length}`);
	eq(nudge.length, 1, 'the plan-only answer was refused exactly once');
	ok(nudge[0]?.includes('无需你确认就往下走'), 'the nudge quotes the model\'s own promise');
	ok(tool.executions.length >= 2, `the run went back to work instead of ending (tool calls=${tool.executions.length})`);
	ok(signals(agent).includes('promise-guard'), 'the refusal is recorded in the task log');

	agent.dispose();
}

/** Control: a genuine completion is still accepted immediately. */
async function testGenuineCompletionAccepted(): Promise<void> {
	console.log('\n[loop-regression] I. a genuine completion is still accepted');

	const provider = new WalkAwayProvider([
		() => toolCall('c1', 'run_terminal', { command: 'python -m pytest -q' }),
		() => createMessage(MessageRole.Assistant, '已完成：全部 24 个用例通过（24 passed），无需继续。'),
	]);
	const tool = new CannedTool('run_terminal', [() => '24 passed']);

	const registry = new ToolRegistry();
	registry.register(tool);
	const agent = new AgentLoop(
		makeConfig({ maxSteps: 60 }),
		provider,
		registry,
		new AgentModeManager(),
		new AgentCheckpointManager({} as never),
		'/tmp',
	);
	const seen: string[] = [];
	agent.onDidReceiveMessage(m => { if (m.content) seen.push(m.content); });

	await agent.run('把用例跑一遍');

	eq(seen.filter(m => m.includes('Promise guard')).length, 0, 'no push-back for a real completion');
	ok(provider.calls <= 3, `the run ended promptly (calls=${provider.calls})`);

	agent.dispose();
}

/**
 * Ask mode is a read-only Q&A: describing future work there is legitimate, so the
 * promise guard must stay out of it.
 *
 * (Plan mode needs no separate case: `run()` produces the plan and then executes it
 * through `_executePlanCore`, which switches the mode to Agent before the ReAct loop
 * runs — so a plan-mode answer is never judged by this guard.)
 */
async function testAskModeNotAffected(): Promise<void> {
	console.log('\n[loop-regression] J. ask mode may describe future work');

	const provider = new WalkAwayProvider([
		() => createMessage(MessageRole.Assistant, '这两个接口的关系是…（说明）。接下来我会先复现 hardsigmoid，再改 tl_range。'),
	]);

	const registry = new ToolRegistry();
	registry.register(new CannedTool('run_terminal', [() => 'ok']));
	const modes = new AgentModeManager();
	modes.switchMode('ask' as never);
	const agent = new AgentLoop(
		makeConfig({ maxSteps: 20 }),
		provider,
		registry,
		modes,
		new AgentCheckpointManager({} as never),
		'/tmp',
	);
	const seen: string[] = [];
	agent.onDidReceiveMessage(m => { if (m.content) seen.push(m.content); });

	await agent.run('这两个接口是什么关系？');

	eq(seen.filter(m => m.includes('Promise guard')).length, 0, 'ask mode is untouched by the promise guard');
	ok(provider.calls <= 3, `ask mode still answers on its own (calls=${provider.calls})`);

	agent.dispose();
}

/** A pending async observation must block the conclusion until a verdict exists. */
async function testPendingWaitBlocksConclusion(): Promise<void> {
	console.log('\n[loop-regression] K. "poll budget exhausted" is a wait, not an outcome');

	const EXHAUSTED = '⏳ Still running — NOT a failure, just the end of this call\'s wait budget.\n' +
		'No attempt saw the target finish or die: 2 attempt(s) in ~570s (this call was capped at 600s).\n' +
		'poll_budget_exhausted: call poll again to keep waiting — nothing here says the target terminated.';

	const provider = new WalkAwayProvider([
		() => toolCall('c1', 'poll', { command: 'python3 /tmp/ci_watch.py', max_attempts: 2, initial_delay: 290 }),
		// the walk-away that the old "❌ Stopped" wording invited
		() => createMessage(MessageRole.Assistant, '## 最终交付总结（验证完毕）\n\npatch 已推送，CI 在跑，本轮到此结束。'),
		() => toolCall('c2', 'poll', { command: 'python3 /tmp/ci_watch.py' }),
		() => createMessage(MessageRole.Assistant, '已完成：CI-Test+1，目标 job 全绿。'),
	]);
	let n = 0;
	const poll = new CannedTool('poll', [() => (n++ === 0 ? EXHAUSTED : 'ps26 run iid=4020 status=success CI-Test+1 测试通过')]);

	const registry = new ToolRegistry();
	registry.register(poll);
	const agent = new AgentLoop(
		makeConfig({ maxSteps: 40 }),
		provider,
		registry,
		new AgentModeManager(),
		new AgentCheckpointManager({} as never),
		'/tmp',
	);
	const seen: string[] = [];
	agent.onDidReceiveMessage(m => { if (m.content) seen.push(m.content); });

	await agent.run('盯一下 CI，跑完告诉我');

	const nudges = seen.filter(m => m.includes('Async wait guard'));
	console.log(`    provider calls: ${provider.calls}, async-wait nudges: ${nudges.length}`);
	eq(nudges.length, 1, 'the pending observation blocked the conclusion exactly once');
	ok(nudges[0]?.includes('仍在运行'), 'the nudge says the target is still running');
	ok(signals(agent).includes('async-wait-guard'), 'the refusal is recorded in the task log');
	ok(seen.some(m => m.includes('CI-Test+1')), 'the run continued until a real verdict arrived');

	agent.dispose();
}

/** The guard must not hang forever: after N refusals it hands off and lets the run end. */
async function testGuardGivesUpWithHandoff(): Promise<void> {
	console.log('\n[loop-regression] G. after N refusals the guard hands off instead of looping');

	const provider = new WalkAwayProvider([
		() => toolCall('c1', 'run_terminal', { command: PUSH_CMD }),
		() => toolCall('c2', 'poll', { command: POLL_CMD }),
		// then: always the same walk-away answer, never looking again
		() => createMessage(MessageRole.Assistant, '已推送并触发 CI，后续需跟进。'),
	]);
	const terminal = new CannedTool('run_terminal', [cmd => (cmd.includes('git push') ? 'remote: ps22 pushed' : '')]);
	const poll = new CannedTool('poll', [() => 'ps22 run iid=4004 status=running runinfo=5909975']);

	const registry = new ToolRegistry();
	registry.register(terminal);
	registry.register(poll);
	const agent = new AgentLoop(
		makeConfig({ maxSteps: 60 }),
		provider,
		registry,
		new AgentModeManager(),
		new AgentCheckpointManager({} as never),
		'/tmp',
	);
	const seen: string[] = [];
	agent.onDidReceiveMessage(m => { if (m.content) seen.push(m.content); });

	await agent.run('修复之后重新更新patch，并触发ci，直到ci pass');

	const kinds = signals(agent);
	console.log(`    provider calls: ${provider.calls}, signals: ${JSON.stringify(kinds)}`);
	ok(kinds.filter(k => k === 'dod-guard').length >= 1, 'the guard refused the conclusion');
	ok(kinds.includes('dod-handoff'), 'after the budget it recorded a handoff instead of silently accepting');
	ok(seen.some(m => m.includes('接手清单')), 'the human is told where the handoff went');
	ok(provider.calls <= 12, `the run terminated instead of pushing back forever (calls=${provider.calls})`);

	agent.dispose();
}

// ---------------------------------------------------------------------------
(async () => {
	await testPingPong();
	await testSameCallLoop();
	await testStagnationNudgeKeepsWorking();
	await testReasoningLoopIsBroken();
	await testRealWorkNotStopped();
	await testWalkAwayIsRefused();
	await testWalkAwayAcceptedWhenNotConditional();
	await testGuardGivesUpWithHandoff();
	await testPromiseOnlyAnswerIsRefused();
	await testGenuineCompletionAccepted();
	await testAskModeNotAffected();
	await testPendingWaitBlocksConclusion();

	try { fs.rmSync(TEST_AGENT_HOME, { recursive: true, force: true }); } catch { /* best effort */ }

	console.log(`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: ${passed} passed, ${failed} failed`);
	process.exit(failed === 0 ? 0 : 1);
})();
