/*---------------------------------------------------------------------------------------------
 *  Unit tests: retracting a mistaken `/btw` hint (`/btw-undo`)
 *
 *  The bug: a `/btw` hint is written into three places (the conversation as a
 *  User message, `extraSystemPrompt`, the pending queue) and none could be taken
 *  back. A hint typed by mistake therefore kept steering the model for the rest
 *  of the session, and a supersede even repointed the pinned task anchor.
 *
 *  Contracts asserted here:
 *    1. a delivered hint's User message is removed from the conversation
 *    2. a not-yet-delivered hint is dropped from the pending queue
 *    3. the hint segment is stripped from extraSystemPrompt
 *    4. undoing a supersede restores the task description and anchor
 *    5. `/btw-undo all` retracts every live hint
 *    6. a session WITHOUT a ledger still works (marker fallback)
 *    7. `/btw-undo` is routed as an immediate command (allowed mid-run)
 *    8. `--help`, `/help` and Tab completion actually SHOW `/btw-undo`, and a
 *       bare `/skill` clears the activated skill instead of reaching the LLM
 *
 *  Run:
 *    npm run test:btw-undo
 *--------------------------------------------------------------------------------------------*/

import {
	createMessage,
	MessageRole,
	IAgentConfig,
	IAgentMessage,
	IToolResult,
} from 'vs/workbench/services/agent/common/agentModels';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ILLMProvider } from 'vs/workbench/services/agent/browser/llmProvider';
import { AgentLoop } from 'vs/workbench/contrib/agent/common/agent';
import { AgentModeManager } from 'vs/workbench/contrib/agent/common/agentModes';
import { AgentCheckpointManager } from 'vs/workbench/contrib/agent/common/agentCheckpoint';
import { AgentTool, ToolRegistry } from 'vs/workbench/contrib/agent/common/agentTools';
import { AgentContext } from 'vs/workbench/contrib/agent/common/agentContext';
import { decideRunningLine, splitCommand } from 'vs/workbench/contrib/agent/common/agentReplInput';
import {
	BTW_INJECTION_MARKER,
	BTW_WITHDRAWN_PREFIX,
	isBtwInjectionContent,
	removeBtwSegments,
	renderBtwWithdrawal,
	selectUndoRecords,
	IBtwRecord,
} from 'vs/workbench/contrib/agent/common/agentBtwUndo';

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
		maxSteps: 10,
		maxContextTokens: 200_000,
		maxOutputTokens: 8_000,
		temperature: 0,
		stepTimeout: 5_000,
		taskTimeout: 60_000,
		...over,
	};
}

/** First call asks for a tool call, every later call answers "done". */
class ToolThenDoneProvider implements ILLMProvider {
	readonly name = 'fake-tool-then-done';
	calls = 0;

	async complete(messages: IAgentMessage[]): Promise<IAgentMessage> {
		this.calls++;
		if (this.calls === 1) {
			return createMessage(MessageRole.Assistant, 'working on it', {
				toolCalls: [{ id: 'c1', name: 'instant_tool', arguments: {} }],
			});
		}
		// Echo the last user turn so the test can see what the model received.
		const lastUser = [...messages].reverse().find(m => m.role === MessageRole.User);
		return createMessage(MessageRole.Assistant, `done (saw: ${(lastUser?.content || '').slice(0, 40)})`);
	}

	async *stream(): AsyncIterableIterator<string> {
		yield '';
	}

	countTokens(text: string): number {
		return Math.ceil((text || '').length / 4);
	}

	supportsStreaming(): boolean {
		return false;
	}
}

/** A tool that takes a moment, so the run is still alive when we inject. */
class SlowishTool extends AgentTool {
	readonly name = 'instant_tool';
	readonly description = 'takes a moment';
	readonly parameters = { type: 'object', properties: {}, required: [] as string[] };
	started = 0;
	private _resolveStart!: () => void;
	readonly startedPromise: Promise<void>;

	constructor() {
		super();
		this.startedPromise = new Promise<void>(resolve => { this._resolveStart = resolve; });
	}

	async execute(): Promise<IToolResult> {
		this.started++;
		this._resolveStart();
		await new Promise(resolve => setTimeout(resolve, 120));
		return { toolCallId: '', success: true, output: 'tool ok' };
	}
}

function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const start = Date.now();
	return new Promise<void>((resolve, reject) => {
		const tick = () => {
			if (predicate()) return resolve();
			if (Date.now() - start > timeoutMs) return reject(new Error('waitUntil timed out'));
			setTimeout(tick, 5);
		};
		tick();
	});
}

interface Harness {
	agent: AgentLoop;
	provider: ToolThenDoneProvider;
	tool: SlowishTool;
}

function makeHarness(): Harness {
	const provider = new ToolThenDoneProvider();
	const registry = new ToolRegistry();
	const tool = new SlowishTool();
	registry.register(tool);
	const agent = new AgentLoop(
		makeConfig(),
		provider,
		registry,
		new AgentModeManager(),
		new AgentCheckpointManager({} as never),
		'/tmp',
	);
	// Deterministic: keyword-only classification (no LLM evaluator).
	agent.setBtwConflictEvaluator(null);
	return { agent, provider, tool };
}

function messagesContaining(agent: AgentLoop, needle: string): IAgentMessage[] {
	return agent.context.messages.filter(m => m.content.includes(needle));
}

function btwMessages(agent: AgentLoop): IAgentMessage[] {
	return agent.context.messages.filter(
		m => m.role === MessageRole.User && isBtwInjectionContent(m.content),
	);
}

// ---------------------------------------------------------------------------
// 1. Pure helpers
// ---------------------------------------------------------------------------
console.log('\n[btw-undo] marker detection');

ok(isBtwInjectionContent(`${BTW_INJECTION_MARKER}]: please prefer tabs`), 'an injected hint is recognised');
ok(!isBtwInjectionContent('just a normal user message'), 'a normal message is not an injection');
ok(!isBtwInjectionContent(`${BTW_WITHDRAWN_PREFIX} The user retracted a hint`),
	'the retraction note is NOT mistaken for an injected hint');
ok(!isBtwInjectionContent(''), 'empty content is not an injection');

console.log('\n[btw-undo] ledger selection');

const ledger: IBtwRecord[] = [
	{ id: 'a', text: 'first', supersede: false },
	{ id: 'b', text: 'second', supersede: false },
	{ id: 'c', text: 'third', supersede: false },
];
eq(selectUndoRecords(ledger, false).map(r => r.id).join(','), 'c', 'default undo picks only the newest hint');
eq(selectUndoRecords(ledger, true).map(r => r.id).join(','), 'a,b,c', 'undo all picks every live hint');
eq(selectUndoRecords([], false).length, 0, 'an empty ledger selects nothing');
eq(selectUndoRecords([{ id: 'x', text: 't', supersede: false, undone: true }], false).length, 0,
	'an already-undone record is not selected again');

console.log('\n[btw-undo] extraSystemPrompt segment removal');

const sep = '\n\n---\n## User Intervention (via /btw)\n';
const first = '\n## User Intervention (via /btw)\n';
eq(removeBtwSegments(`${first}wrong hint`, ['wrong hint']), '',
	'the only (first-form) hint leaves an empty prompt');
eq(removeBtwSegments(`skills context${sep}wrong hint`, ['wrong hint']), 'skills context',
	'the hint is stripped and the skills context is preserved');
eq(removeBtwSegments(`skills${sep}hint one${sep}hint two`, ['hint one', 'hint two']), 'skills',
	'multiple hints are all stripped');
eq(removeBtwSegments(`skills${sep}hint one`, ['other hint']), `skills${sep}hint one`,
	'an unrelated hint is left alone');
eq(removeBtwSegments('skills only', []), 'skills only', 'no hints means no change');

console.log('\n[btw-undo] withdrawal note');

const note = renderBtwWithdrawal(2);
ok(note.startsWith(BTW_WITHDRAWN_PREFIX), 'the note carries the withdrawal marker');
ok(!note.includes(BTW_INJECTION_MARKER + ']'), 'the note does not look like a new injection');
ok(note.includes('2 previous /btw hints'), 'the note reports how many hints were retracted');
ok(!isBtwInjectionContent(note), 'the note is not itself retractable as a hint');

// ---------------------------------------------------------------------------
// 2. AgentContext removal primitives
// ---------------------------------------------------------------------------
console.log('\n[btw-undo] context removal primitives');

{
	const ctx = new AgentContext(makeConfig(), undefined as never);
	const a = createMessage(MessageRole.User, 'one');
	const b = createMessage(MessageRole.User, 'two');
	ctx.addMessage(a);
	ctx.addMessage(b);
	eq(ctx.removeMessageById(a.id), true, 'removeMessageById removes a known message');
	eq(ctx.length, 1, 'exactly one message remains');
	eq(ctx.removeMessageById(a.id), false, 'removing it again is a no-op (reported honestly)');
	eq(ctx.removeMessages(m => m.content === 'two'), 1, 'removeMessages removes by predicate');
	eq(ctx.length, 0, 'the context is empty again');
}

// ---------------------------------------------------------------------------
// 3. An ADDITIVE hint is removed from the conversation
// ---------------------------------------------------------------------------
async function testAdditiveHintRemoval(): Promise<void> {
	console.log('\n[btw-undo] a delivered additive hint is removed from the context');

	const { agent, provider, tool } = makeHarness();
	const runPromise = agent.run('do the long task');
	await tool.startedPromise;

	const outcome = await agent.injectBtwHint('注意 please prefer tabs over spaces');
	eq(outcome.kind, 'hint', 'the hint was queued as an additive hint');
	await runPromise;

	eq(btwMessages(agent).length, 1, 'the hint is in the conversation before the undo');
	ok(agent.extraSystemPrompt.includes('please prefer tabs'), 'the hint is in extraSystemPrompt before the undo');

	const result = agent.undoBtwHints();
	eq(result.removed, 1, 'undo removed one injected hint');
	eq(result.droppedPending, 0, 'nothing was pending');
	eq(btwMessages(agent).length, 0, 'no /btw injection message remains in the conversation');
	eq(messagesContaining(agent, 'please prefer tabs').length, 0,
		'the hint text is gone from every remaining message');
	ok(!agent.extraSystemPrompt.includes('please prefer tabs'),
		'the hint is gone from extraSystemPrompt');
	ok(result.previews.length === 1 && result.previews[0].includes('please prefer tabs'),
		'the result reports what was retracted');

	const again = agent.undoBtwHints();
	eq(again.removed + again.droppedPending + again.vanished, 0,
		'a second undo finds nothing (no double-removal)');

	agent.dispose();
}

// ---------------------------------------------------------------------------
// 4. A SUPERSEDE restores the task description and anchor
// ---------------------------------------------------------------------------
async function testSupersedeRestoresTask(): Promise<void> {
	console.log('\n[btw-undo] undoing a supersede restores the original task anchor');

	const { agent, tool } = makeHarness();
	const originalTask = 'build the widget';
	const runPromise = agent.run(originalTask);
	await tool.startedPromise;

	// "改为…" is an unambiguous supersede (deterministic, no evaluator needed).
	const outcome = await agent.injectBtwHint('改为 build the gadget instead');
	eq(outcome.kind, 'superseded', 'the instruction superseded the running task');
	await runPromise;

	eq(agent.context.taskAnchorContent, '改为 build the gadget instead',
		'the anchor now points at the supersede (this is what undo must fix)');

	const result = agent.undoBtwHints();
	eq(result.removed, 1, 'the supersede hint message was removed');
	eq(result.restoredTask, originalTask, 'the original task description was restored');
	eq(agent.context.taskAnchorContent, originalTask, 'the pinned task anchor was restored');
	eq(btwMessages(agent).length, 0, 'no injection message remains');

	agent.dispose();
}

// ---------------------------------------------------------------------------
// 5. A PENDING hint (never delivered) is dropped
// ---------------------------------------------------------------------------
async function testPendingHintDropped(): Promise<void> {
	console.log('\n[btw-undo] a hint that never reached the model is dropped from the queue');

	const { agent } = makeHarness();
	// Idle: the hint is queued but the loop never runs, so it is never delivered.
	const outcome = await agent.injectBtwHint('注意 an unhelpful hint');
	eq(outcome.kind, 'hint', 'the hint was queued');
	eq(btwMessages(agent).length, 0, 'nothing was injected into the conversation yet');

	const result = agent.undoBtwHints();
	eq(result.droppedPending, 1, 'the pending hint was dropped');
	eq(result.removed, 0, 'nothing had to be removed from the conversation');
	ok(!agent.extraSystemPrompt.includes('an unhelpful hint'),
		'the hint was also stripped from extraSystemPrompt');

	agent.dispose();
}

// ---------------------------------------------------------------------------
// 6. `all` retracts every live hint
// ---------------------------------------------------------------------------
async function testUndoAll(): Promise<void> {
	console.log('\n[btw-undo] `/btw-undo all` retracts every live hint');

	const { agent, tool } = makeHarness();
	const runPromise = agent.run('long task');
	await tool.startedPromise;
	await agent.injectBtwHint('注意 hint number one');
	await agent.injectBtwHint('注意 hint number two');
	await runPromise;

	eq(btwMessages(agent).length, 2, 'both hints are in the conversation');
	const result = agent.undoBtwHints({ all: true });
	eq(result.removed, 2, 'both hints were removed');
	eq(btwMessages(agent).length, 0, 'no injected hint remains');
	eq(messagesContaining(agent, 'hint number one').length, 0, 'hint one text is gone');
	eq(messagesContaining(agent, 'hint number two').length, 0, 'hint two text is gone');

	agent.dispose();
}

// ---------------------------------------------------------------------------
// 7. Fallback: a restored session has messages but no ledger
// ---------------------------------------------------------------------------
async function testMarkerFallback(): Promise<void> {
	console.log('\n[btw-undo] a session without a ledger still retracts by marker');

	const { agent } = makeHarness();
	// Simulate a resumed session: the injected message is in the history but the
	// ledger of this process knows nothing about it.
	agent.context.addMessage(createMessage(MessageRole.User, 'the real task'));
	agent.context.addMessage(createMessage(
		MessageRole.User,
		`${BTW_INJECTION_MARKER}]: a hint restored from disk\n(This is a hint from the user to adjust your reasoning. Follow it in subsequent steps.)`,
	));

	const result = agent.undoBtwHints();
	eq(result.removed, 1, 'the restored hint was found and removed by its marker');
	eq(btwMessages(agent).length, 0, 'the injection message is gone');
	eq(messagesContaining(agent, 'the real task').length, 1, 'the real task is untouched');

	agent.dispose();
}

// ---------------------------------------------------------------------------
// 8. REPL routing: /btw-undo must work while a task runs
// ---------------------------------------------------------------------------
console.log('\n[btw-undo] REPL routing');

{
	const whileRunning = decideRunningLine('/btw-undo', { agentRunning: true });
	eq(whileRunning.route, 'immediate', '/btw-undo runs immediately even while the agent is working');
	eq(whileRunning.command, '/btw-undo', 'the matched command is /btw-undo');

	const all = decideRunningLine('/btw-undo all', { agentRunning: true });
	eq(all.route, 'immediate', '/btw-undo all is immediate too');
	eq(splitCommand('/btw-undo all').rest, 'all', 'the "all" argument is preserved');

	eq(decideRunningLine('/unbtw', { agentRunning: true }).route, 'immediate', '/unbtw alias is immediate');
	eq(decideRunningLine('/unbtw', { agentRunning: false }).route, 'immediate', '/unbtw also works when idle');

	// It must not be confused with /btw itself.
	eq(decideRunningLine('/btw a hint', { agentRunning: true }).route, 'btw',
		'/btw is still routed as an injection, not an undo');
}

// ---------------------------------------------------------------------------
// 9. Discoverability: `--help` and Tab completion must SHOW the undo command
//
//    `/btw-undo` existed and worked, but `code-agent --help` only documented
//    `/btw` and `/btw cancel`, and Tab completion did not know the name. A user
//    who injected a wrong hint therefore concluded the hint was permanent. The
//    contract asserted here is about *finding* it, which is why it reads the
//    runtime source: the help text is a template literal inside `printHelp()`.
// ---------------------------------------------------------------------------
console.log('\n[btw-undo] discoverability (--help text + Tab completion)');

{
	const sourcePath = path.join(process.cwd(), 'vs-core', 'node-runtime', 'main.ts');
	const source = fs.readFileSync(sourcePath, 'utf-8');

	// The `--help` template, isolated so a match elsewhere in main.ts cannot
	// satisfy these assertions by accident.
	const helpStart = source.indexOf('function printHelp()');
	const helpEnd = source.indexOf('Modes:', helpStart);
	ok(helpStart >= 0 && helpEnd > helpStart, 'printHelp() was found in the runtime source');
	const helpText = source.slice(helpStart, helpEnd);

	ok(/\/btw-undo \[all\]/.test(helpText),
		'--help documents /btw-undo [all]');
	ok(/\/btw-undo/.test(helpText) && /alias \/unbtw/.test(helpText),
		'--help names the /unbtw alias');
	ok(/restores the original task anchor/.test(helpText),
		'--help says a supersede is undone (the part users cannot guess)');
	ok(/Immediate[\s\S]{0,400}?\/btw-undo/.test(helpText),
		'--help lists /btw-undo among the commands that work while a task runs');
	ok(/no name to clear/i.test(helpText),
		'--help says a bare /skill clears the activated skill');

	// Tab completion is the other place a user looks for a command name.
	const completerStart = source.indexOf('function createCompleter(');
	const completerEnd = source.indexOf('interface CLIOptions', completerStart);
	const completerSource = source.slice(completerStart, completerEnd);
	ok(/'\/btw-undo'/.test(completerSource), "Tab completion knows '/btw-undo'");
	ok(/'\/unbtw'/.test(completerSource), "Tab completion knows '/unbtw'");

	// The in-session `/help` list must carry it too.
	ok(/\/btw-undo \[all\][^']*Remove wrong \/btw hints/.test(source),
		'/help lists /btw-undo with a description');

	// Bare `/skill` (no trailing space) must clear, not fall through to the LLM.
	ok(/trimmed === '\/skill' \|\| trimmed\.startsWith\('\/skill '\)/.test(source),
		'a bare /skill is handled as "clear the active skill"');
}

// ---------------------------------------------------------------------------
(async () => {
	await testAdditiveHintRemoval();
	await testSupersedeRestoresTask();
	await testPendingHintDropped();
	await testUndoAll();
	await testMarkerFallback();

	console.log(`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: ${passed} passed, ${failed} failed`);
	process.exit(failed === 0 ? 0 : 1);
})();
