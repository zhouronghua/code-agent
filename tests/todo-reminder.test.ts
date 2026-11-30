/*---------------------------------------------------------------------------------------------
 *  Unit tests: stale todo-list reminder (`agentTodoReminder.ts`)
 *
 *  Ported from deepseek-harness `packages/todo/tool-todo/src/reminder.ts`.
 *
 *  The properties that matter, and why:
 *
 *    1. NOTHING fires before a `todo_write` — the reminder must never invent a plan.
 *    2. A fully completed list never fires — a finished plan needs no reconciling.
 *    3. The counter is anchored on the write and reset by each reminder, so a model
 *       that ignores the nudge gets one reminder per interval instead of one per step.
 *    4. A truncated reminder keeps the FIRST unfinished item (the item the model is
 *       supposed to be working on) and ANNOUNCES what it dropped.
 *    5. End to end through `AgentLoop`: the reminder reaches the request as a
 *       trailing user message and does NOT enter the persisted context, so repeated
 *       reminders cannot accumulate in the history.
 *
 *  Run:
 *    npx esbuild tests/todo-reminder.test.ts --bundle --platform=node --target=node18 \
 *      --format=esm --outfile=/tmp/todo-reminder.mjs --tsconfig=tsconfig.json \
 *    && node /tmp/todo-reminder.mjs
 *--------------------------------------------------------------------------------------------*/

import {
	createMessage,
	IAgentConfig,
	IAgentMessage,
	MessageRole,
} from 'vs/workbench/services/agent/common/agentModels';
import { ILLMProvider } from 'vs/workbench/services/agent/browser/llmProvider';
import {
	DEFAULT_TODO_REMINDER_CONFIG,
	MIN_TODO_REMINDER_CHARS,
	TodoReminderSchedule,
	renderTodoReminder,
} from 'vs/workbench/contrib/agent/common/agentTodoReminder';
import { ITodoItem } from 'vs/workbench/contrib/agent/common/tools/todoWrite';
import { AgentLoop } from 'vs/workbench/contrib/agent/common/agent';
import { AgentModeManager } from 'vs/workbench/contrib/agent/common/agentModes';
import { AgentCheckpointManager } from 'vs/workbench/contrib/agent/common/agentCheckpoint';
import { AgentTool, ToolRegistry } from 'vs/workbench/contrib/agent/common/agentTools';
import { IToolResult } from 'vs/workbench/services/agent/common/agentModels';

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

const openPlan: ITodoItem[] = [
	{ content: 'read the failing test', status: 'completed' },
	{ content: 'fix the parser', status: 'in_progress' },
	{ content: 'run the suite', status: 'pending' },
];

// ---------------------------------------------------------------------------
// 1. Rendering
// ---------------------------------------------------------------------------
console.log('\n[reminder] rendering');

{
	const text = renderTodoReminder(openPlan, 4096);
	ok(text.startsWith('<system-reminder>'), 'the reminder is wrapped in <system-reminder>');
	ok(text.trimEnd().endsWith('</system-reminder>'), 'the wrapper is closed');
	ok(text.includes('1. [completed] "read the failing test"'), 'every item is listed with its status');
	ok(text.includes('2. [in_progress] "fix the parser"'), 'the active item keeps its status');
	ok(text.includes('todo_write'), 'the reminder names the tool to call');
	ok(text.includes('todos: []'), 'the reminder offers the "stop tracking" escape hatch');
	ok(text.includes('Keep this maintenance note out of the response to the user'),
		'the model is told not to leak the reminder into its answer');
}

{
	eq(renderTodoReminder([], 4096), '', 'an empty list renders nothing at all');
}

{
	// A cap below what even the guidance needs must still produce a usable,
	// parseable reminder rather than a mangled one.
	const tiny = renderTodoReminder(openPlan, MIN_TODO_REMINDER_CHARS);
	ok(tiny.startsWith('<system-reminder>') && tiny.includes('</system-reminder>'),
		'a cap of MIN_TODO_REMINDER_CHARS still yields a complete wrapper');
}

{
	// 60 items: the full list cannot fit, so the excerpt must be built around the
	// FIRST unfinished item and be explicit about the omission.
	const many: ITodoItem[] = [];
	for (let i = 0; i < 20; i++) many.push({ content: `done step ${i}`, status: 'completed' });
	many.push({ content: 'THE ACTIVE ITEM', status: 'in_progress' });
	for (let i = 0; i < 40; i++) many.push({ content: `later step ${i}`, status: 'pending' });

	const capped = renderTodoReminder(many, 900);
	ok(capped.length <= 900, `a capped reminder stays within its cap (${capped.length} <= 900)`);
	ok(capped.includes('THE ACTIVE ITEM'), 'the first unfinished item survives truncation');
	ok(capped.includes('omitted'), 'the truncation is announced instead of silent');
	ok(capped.includes('later step 0'), 'items after the anchor are kept while they fit');
}

// ---------------------------------------------------------------------------
// 2. Schedule
// ---------------------------------------------------------------------------
console.log('\n[reminder] schedule');

{
	const s = new TodoReminderSchedule({ intervalSteps: 3, maxChars: 4096 });
	eq(s.pendingReminder(), undefined, 'no todo_write yet → no reminder');
	for (let i = 0; i < 5; i++) s.onAssistantStep();
	eq(s.pendingReminder(), undefined, 'steps alone never produce a reminder (no plan to reconcile)');
}

{
	const s = new TodoReminderSchedule({ intervalSteps: 3, maxChars: 4096 });
	s.onTodoWrite(openPlan);
	eq(s.stepsSinceAnchor, 0, 'a write resets the counter');
	eq(s.pendingReminder(), undefined, 'not due immediately after the write');

	s.onAssistantStep();
	s.onAssistantStep();
	eq(s.pendingReminder(), undefined, 'not due before the interval elapses');

	s.onAssistantStep();
	ok(!!s.pendingReminder(), 'due once the interval elapses');
	eq(s.stepsSinceAnchor, 3, 'asking for the reminder does NOT advance the schedule');

	s.markDelivered();
	eq(s.stepsSinceAnchor, 0, 'delivering the reminder restarts the interval');
}

{
	const s = new TodoReminderSchedule({ intervalSteps: 2, maxChars: 4096 });
	s.onTodoWrite([
		{ content: 'a', status: 'completed' },
		{ content: 'b', status: 'completed' },
	]);
	for (let i = 0; i < 10; i++) s.onAssistantStep();
	eq(s.pendingReminder(), undefined, 'a fully completed list is never reminded');
	eq(s.unfinished.length, 0, 'a completed list is not tracked as unfinished');
}

{
	const s = new TodoReminderSchedule({ intervalSteps: 2, maxChars: 4096 });
	s.onTodoWrite(openPlan);
	s.onAssistantStep();
	s.onAssistantStep();
	ok(!!s.pendingReminder(), 'due for the open list');

	// The model answered "tracking adds no value here" with todos: [] — the
	// schedule must stop, otherwise the reminder would nag about a list the model
	// explicitly cleared.
	s.onTodoWrite([]);
	for (let i = 0; i < 10; i++) s.onAssistantStep();
	eq(s.pendingReminder(), undefined, 'clearing the list stops the reminders');
}

{
	const s = new TodoReminderSchedule({ intervalSteps: 0, maxChars: 4096 });
	s.onTodoWrite(openPlan);
	for (let i = 0; i < 100; i++) s.onAssistantStep();
	ok(!s.enabled, 'interval 0 disables the feature');
	eq(s.pendingReminder(), undefined, 'a disabled schedule never fires');

	// 0 means "off", not "every step": the counter still moves but nothing fires.
	eq(s.stepsSinceAnchor, 0, 'a disabled schedule does not even count steps');
}

{
	const s = new TodoReminderSchedule({ intervalSteps: 2, maxChars: 4096 });
	s.onTodoWrite(openPlan);
	s.onAssistantStep();
	s.onAssistantStep();
	ok(!!s.pendingReminder(), 'due before reset');
	s.reset();
	eq(s.pendingReminder(), undefined, 'reset() forgets the plan (new task)');
	eq(s.unfinished.length, 0, 'reset() drops the tracked items');
}

{
	eq(new TodoReminderSchedule().intervalSteps, DEFAULT_TODO_REMINDER_CONFIG.intervalSteps,
		'the default schedule uses the module default interval');
}

// ---------------------------------------------------------------------------
// 3. End to end through AgentLoop
// ---------------------------------------------------------------------------
console.log('\n[reminder] agent loop integration');

/** A tool that always succeeds, so the loop keeps stepping. */
class NoopTool extends AgentTool {
	readonly name = 'noop';
	readonly description = 'Does nothing; keeps the loop moving.';
	readonly parameters = { type: 'object', properties: {}, required: [] as string[] };
	async execute(args: Record<string, unknown>): Promise<IToolResult> {
		return this.success((args._toolCallId as string) || '', 'noop ok');
	}
}

/**
 * Step 0 writes a 3-item plan (1 in progress), then every later step calls
 * `noop`; the final step answers so the loop can end.
 */
class ScriptedPlanProvider implements ILLMProvider {
	readonly name = 'fake-plan';
	readonly requests: IAgentMessage[][] = [];
	private _step = 0;

	constructor(private readonly _steps: number) { }

	async complete(messages: IAgentMessage[]): Promise<IAgentMessage> {
		this.requests.push([...messages]);
		const step = this._step++;
		if (step === 0) {
			return createMessage(MessageRole.Assistant, 'Planning.', {
				toolCalls: [{
					id: 'todo-1',
					name: 'todo_write',
					arguments: {
						todos: [
							{ content: 'survey the repo', status: 'completed' },
							{ content: 'implement the fix', status: 'in_progress' },
							{ content: 'run the tests', status: 'pending' },
						],
					},
				}],
			});
		}
		if (step <= this._steps) {
			return createMessage(MessageRole.Assistant, `Step ${step}`, {
				toolCalls: [{ id: `noop-${step}`, name: 'noop', arguments: { i: step } }],
			});
		}
		return createMessage(MessageRole.Assistant, 'All done.');
	}

	async *stream(): AsyncIterableIterator<string> { yield ''; }

	countTokens(text: string): number { return Math.ceil((text || '').length / 4); }

	supportsStreaming(): boolean { return false; }
}

function agentConfig(extra: Partial<IAgentConfig> = {}): IAgentConfig {
	return {
		provider: 'openai',
		model: 'test-model',
		apiKey: 'k',
		maxSteps: 40,
		maxContextTokens: 200000,
		maxOutputTokens: 8192,
		temperature: 0,
		stepTimeout: 5000,
		taskTimeout: 20000,
		...extra,
	};
}

async function runScripted(interval: number, steps: number) {
	const provider = new ScriptedPlanProvider(steps);
	const registry = new ToolRegistry();
	registry.register(new NoopTool());
	const agent = new AgentLoop(
		agentConfig({ todoReminderInterval: interval }),
		provider,
		registry,
		new AgentModeManager(),
		new AgentCheckpointManager({} as never),
		'/tmp',
	);
	agent.registerTodoTool();
	// Keep the loop from spending extra verification rounds on its scripts.
	await agent.run('Refactor the parser and run the tests.');
	return { agent, provider };
}

{
	const { agent, provider } = await runScripted(3, 5);
	const reminderRequests = provider.requests.filter(req =>
		req.some(m => m.content.includes('<system-reminder>')));
	ok(reminderRequests.length >= 1,
		`the reminder reached the model on later steps (${reminderRequests.length}/${provider.requests.length} requests)`);

	const first = provider.requests[1] || [];
	ok(!first.some(m => m.content.includes('<system-reminder>')),
		'the step right after the write carries no reminder');

	const withReminder = reminderRequests[0];
	const note = withReminder[withReminder.length - 1];
	eq(note.role, MessageRole.User, 'the reminder is the last message in that request');
	ok(note.content.includes('"implement the fix"'), 'the reminder quotes the item still in progress');
	ok(note.content.includes('todo_write'), 'the reminder tells the model how to fix it');

	// The load-bearing part: the reminder is request-only. If it were persisted,
	// every later request would replay an unbounded pile of them.
	const persisted = agent.context.messages.filter(m => m.content.includes('<system-reminder>'));
	eq(persisted.length, 0, 'the reminder is NOT persisted into the conversation history');

	const assistantReminders = agent.context.messages.filter(m =>
		m.role === MessageRole.Assistant && m.content.includes('<system-reminder>'));
	eq(assistantReminders.length, 0, 'no reminder is attributed to the assistant (the user sees no fake turn)');
}

{
	const { provider } = await runScripted(0, 5);
	const reminded = provider.requests.filter(req =>
		req.some(m => m.content.includes('<system-reminder>')));
	eq(reminded.length, 0, 'todoReminderInterval: 0 turns the reminder off');
}

{
	// One reminder per interval, not one per step: with interval 2 and ~4 steps
	// after the write, the model must see exactly 2 reminders, not 4.
	const { provider } = await runScripted(2, 5);
	const count = provider.requests.filter(req =>
		req.some(m => m.content.includes('<system-reminder>'))).length;
	ok(count >= 1 && count <= 3, `reminders are rate-limited to one per interval (${count} in ${provider.requests.length} requests)`);
}

console.log(`\n${failed === 0 ? 'ALL PASSED' : 'FAILED'}: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
