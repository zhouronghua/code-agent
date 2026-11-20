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
import { MAX_TOTAL_VERIFICATION_ROUNDS, STAGNATION_MIN_REPEATS } from 'vs/workbench/contrib/agent/common/agentProgressGuard';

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
// B. identical repeated action must terminate
// ---------------------------------------------------------------------------
async function testSameCallLoop(): Promise<void> {
	console.log('\n[loop-regression] B. identical repeated action terminates');

	const cmd = 'cd /work/ronghua.zhou/code/agent_bm && printf "tree_dirty=%s HEAD=%s"';
	const provider = new SameCallProvider(cmd);
	const tool = new FixedOutputTool('tree_dirty=0 HEAD=abc123');
	const agent = makeAgent(provider, tool, 400);

	await agent.run('check the tree state');
	console.log(`    provider calls: ${provider.calls}, tool executions: ${tool.executions}`);

	ok(tool.executions <= STAGNATION_MIN_REPEATS + 1,
		`the identical command stopped at the stagnation threshold (got ${tool.executions})`);
	ok(provider.calls < 20, `the run did not burn 400 steps (calls=${provider.calls})`);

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
(async () => {
	await testPingPong();
	await testSameCallLoop();
	await testRealWorkNotStopped();

	console.log(`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: ${passed} passed, ${failed} failed`);
	process.exit(failed === 0 ? 0 : 1);
})();
