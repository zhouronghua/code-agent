/*---------------------------------------------------------------------------------------------
 *  Agent Core - The main ReAct loop that orchestrates LLM + Tools
 *
 *  Features:
 *  - Tool result truncation to prevent context overflow
 *  - API request timeout (separate from tool execution timeout)
 *  - Reasoning model compatibility (DeepSeek reasoner, OpenAI o-series)
 *  - Checkpoint before write/edit operations
 *  - Streaming mode with reasoning model awareness
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from 'vs/base/common/event';
import { CancellationToken, CancellationTokenSource } from 'vs/base/common/cancellation';
import {
	IAgentMessage,
	IAgentConfig,
	IAgentPlan,
	AgentMode,
	MessageRole,
	createMessage,
	createToolResultMessage,
	IToolResult,
	IToolCall,
	IToolDiff,
	IStepRecord,
	IToolExecutionRecord,
	IAgentTaskLog,
	IModelSwitchEvent,
	IIssueSignal,
	ILlmUsage,
	generateId,
} from 'vs/workbench/services/agent/common/agentModels';
import { ILLMProvider, ContextOverflowError } from 'vs/workbench/services/agent/browser/llmProvider';
import { ToolRegistry } from './agentTools';
import { AgentContext } from './agentContext';
import { AgentModeManager } from './agentModes';
import { AgentPlanner } from './agentPlanner';
import { AgentCheckpointManager } from './agentCheckpoint';
import { retainResult } from './agentResultRetention';
import { ITodoItem, TodoList, TodoWriteTool } from './tools/todoWrite';
import {
	DEFAULT_TODO_REMINDER_CONFIG,
	ITodoReminderConfig,
	TodoReminderSchedule,
} from './agentTodoReminder';
import { getSystemPrompt } from './agentPrompts';
import { IMemoryIntegration } from './agentMemory';
import { IAgentTracing, IObservationHandle, ITaskMeta, NOOP_TRACING, currentUserName } from './agentTracing';
import {
	classifyBtwIntent,
	buildBtwConflictPrompt,
	parseBtwConflictVerdict,
	renderBtwInjection,
	BtwConflictEvaluator,
	IBtwOutcome,
	IPendingBtwHint,
} from './agentBtw';
import {
	BTW_EXTRA_FIRST,
	BTW_EXTRA_SEPARATOR,
	IBtwRecord,
	IBtwUndoResult,
	isBtwInjectionContent,
	removeBtwSegments,
	renderBtwWithdrawal,
	selectUndoRecords,
	toPendingHint,
} from './agentBtwUndo';
import {
	MAX_REASONING_LOOP_ROUNDS,
	MAX_STAGNATION_NUDGES,
	MAX_TOTAL_VERIFICATION_ROUNDS,
	ProgressTracker,
	isRepeatedReasoning,
	renderReasoningLoopNudge,
	stagnationMessage,
	stagnationNudgeMessage,
} from './agentProgressGuard';
import { join, isAbsolute, resolve as resolvePath } from 'path';
import { agentHomeDir } from './agentHome';
import {
	DodGuard,
	MAX_DOD_GUARD_ROUNDS,
	latestPendingWait,
	renderDodGuardMessage,
	renderPendingWaitMessage,
} from './agentDodGuard';
import { HandoffLog, renderHandoffNotice } from './agentAsyncHandoff';
import {
	MAX_PROMISE_ROUNDS,
	detectPendingCommitment,
	renderContinueMessage,
} from './agentPromiseGuard';

// Tool-result retention budgets live in `agentResultRetention.ts`
// (RETENTION_DEFAULTS: 8000 chars total, 4000 head, 2000 tail). A head-only cut
// used to live here, but it kept the least useful part of the outputs that
// matter most — see `_truncateToolResult`.

/** How many times the run may be pushed back for concluding while a target is running. */
const MAX_ASYNC_WAIT_ROUNDS = 3;

// Maximum consecutive steps that produce only tool calls with no text content.
// If the agent calls tools repeatedly without any reasoning text for this many
// steps, it's likely stuck in a loop and we intervene.
const MAX_CONSECUTIVE_TOOL_ONLY_STEPS = 100;

// Maximum self-verification rounds before accepting the agent's conclusion.
// When the agent produces a response with no tool calls, we inject a verification
// prompt to ensure it has fully verified its work. After this many rounds, we
// accept the conclusion to prevent infinite verify-loops.
const MAX_VERIFICATION_ROUNDS = 2;

/**
 * Verification budget for a run that has executed NO tool at all.
 *
 * The verification prompt asks about work — tests/build, warnings, subtasks,
 * async tasks still running — so a run that never called a tool has nothing it
 * can check. ONE round is kept: that is the documented safety net for a model
 * that declared "done" without doing anything. The second round is provably
 * redundant: it is only reachable when the first one produced no progress (no
 * new tool call), so it asks the identical question of an unchanged run.
 *
 * The 14-day task logs back both halves: the 20 runs with zero tool executions
 * (the benchmark's "reply with exactly: PONG", a math riddle, and the
 * mock-model harness tasks) each spent 3 steps and 2 verification rounds to
 * emit the same one-line answer three times, and NONE of those 40 nudges was
 * followed by a tool call. Runs that did execute a tool keep both rounds —
 * there the second nudge is what produces the new action (332 of 357 round-2
 * signals in that population were followed by a tool call).
 */
const MAX_NO_TOOL_VERIFICATION_ROUNDS = 1;

// ---- 保底 (fallback) model supervision ----
// After switching to the fallback model because the primary/scenario model timed
// out, a background probe keeps checking whether the primary model is reachable
// again so the agent can return to it without waiting for the next failure.
const FALLBACK_PROBE_INITIAL_DELAY_MS = 30_000;
const FALLBACK_PROBE_MAX_DELAY_MS = 120_000;
/** Per-probe timeout — a model that needs longer than this is still unhealthy. */
const FALLBACK_PROBE_TIMEOUT_MS = 10_000;
/** Require consecutive healthy probes before returning to the primary model. */
const FALLBACK_RECOVERY_SUCCESS_THRESHOLD = 2;
/** Switch-back detail, shared by the probe path and the deferred in-loop path. */
const FALLBACK_RECOVERY_DETAIL =
	`primary model answered ${FALLBACK_RECOVERY_SUCCESS_THRESHOLD} consecutive health probes`;

/**
 * Maximum characters of model reasoning_content shown in the console.
 *
 * Reasoning models can emit tens of thousands of characters of chain-of-thought,
 * and a degenerate repetition loop can emit 100k+ (observed: 98k chars repeating
 * "Hmm — let me find lit. / Let me do it."). Dumping that in full buries the
 * actual answer, so we print a head/tail excerpt and say what was elided.
 */
const MAX_REASONING_CHARS_LOGGED = 4000;
/** How much of the elided reasoning to show at each end of the excerpt. */
const REASONING_EXCERPT_CHARS = 2000;

// Maximum corrective rounds when a thinking model burns its whole output budget
// repeating the same reasoning and answers nothing.
const MAX_REASONING_CORRECTION_ROUNDS = 2;

/**
 * Number of duplicate lines beyond which a reasoning block counts as a loop.
 * A stuck model repeats one line hundreds of times ("Let me do it." × 1617).
 */
const REASONING_LOOP_MIN_REPEATS = 20;
/** A loop also has to dominate the block, not just appear often. */
const REASONING_LOOP_MIN_SHARE = 0.2;
/** Below this size, repeated lines are normal planning phrasing, not a loop. */
const REASONING_LOOP_MIN_CHARS = 4000;

/** How many times the most frequent non-empty line repeats in a reasoning block. */
export function countRepeatedReasoningLines(reasoning: string): number {
	const counts = new Map<string, number>();
	for (const line of reasoning.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
	}
	let max = 0;
	for (const c of counts.values()) if (c > max) max = c;
	return max;
}

/**
 * Detect a degenerate reasoning loop: the same line repeated so often that the
 * model is clearly not progressing (it will just burn the output budget).
 */
export function isDegenerateReasoning(reasoning: string): boolean {
	if (reasoning.length < REASONING_LOOP_MIN_CHARS) return false;
	const lines = reasoning.split('\n').map(l => l.trim()).filter(l => l.length > 0);
	if (lines.length < REASONING_LOOP_MIN_REPEATS * 2) return false;
	const repeats = countRepeatedReasoningLines(reasoning);
	return repeats >= REASONING_LOOP_MIN_REPEATS && repeats / lines.length >= REASONING_LOOP_MIN_SHARE;
}

// Keywords that indicate a complex task — triggers deep thinking mode with
// extra system prompt instructions.
// NOTE: use 'debugging' (not 'debug') so config keys like `debug: false` are not
// mistaken for a debugging task.
const COMPLEX_TASK_KEYWORDS = [
	'refactor', '重构', 'migrate', '迁移', 'implement', '实现',
	'redesign', '重新设计', 'complex', '复杂', 'multiple files',
	'architecture', '架构', 'performance', '性能', 'debugging', '调试',
	'optimize', '优化', 'redesign', 'overhaul', 'rewrite', '重写',
];

/**
 * Detect an API "access timeout" error, used to trigger the 保底 (fallback)
 * model. Covers:
 *   - the provider's own AbortError / "request timed out" message,
 *   - Node/undici socket timeouts (ETIMEDOUT, UND_ERR_*_TIMEOUT, ESOCKETTIMEDOUT),
 *   - axios-style ECONNABORTED timeouts.
 * Generic network errors (ECONNRESET / ECONNREFUSED) are intentionally NOT
 * treated as timeouts so a transient reset does not needlessly burn the
 * fallback model.
 */
export function isApiTimeoutError(err: unknown): boolean {
	if (!err) return false;
	const e = err as { name?: string; message?: string; code?: string; cause?: unknown };
	if (e.name === 'AbortError') return true;

	const parts: string[] = [];
	if (e.message) parts.push(e.message);
	if (e.code) parts.push(String(e.code));
	const cause = e.cause as { message?: string; code?: string } | undefined;
	if (cause) {
		if (cause.message) parts.push(cause.message);
		if (cause.code) parts.push(String(cause.code));
	}
	const hay = parts.join(' ').toLowerCase();
	// "the request timed out" AND "the endpoint is unreachable" are the same
	// condition from the agent's point of view: the primary cannot serve this
	// request, so the 保底 model must take over. `fetch failed` /
	// ECONNREFUSED / ENOTFOUND / EAI_AGAIN are what Node throws for a dead host,
	// a refused port or broken DNS — leaving them unclassified means a task dies
	// with "fetch failed" instead of falling back (observed while pointing the
	// primary at an unreachable apiBase).
	return /timed?\s*out|timeout|etimedout|esockettimedout|econnaborted|und_err_connect_timeout|und_err_headers_timeout|und_err_body_timeout|fetch failed|econnrefused|econnreset|enotfound|eai_again|network|socket hang up/.test(hay);
}

/**
 * Detect an API RATE-LIMIT / quota error, used to trigger the same 保底
 * (fallback) model as an access timeout. Covers the gateway's HTTP 429 and the
 * quota wording it returns, observed verbatim in the run history:
 *
 *   OpenAI API error 429: {"error":{"message":"Token usage exceeds the current
 *   model TPM (tokens per minute) limit 6000000. Please reduce the request
 *   frequency or contact the administrator."}}
 *
 * Why this counts as "the model is unreachable": the quota belongs to the
 * primary model, so every retry against it fails until the window rolls over.
 * The 保底 model has its own quota, so switching keeps the task alive instead of
 * ending it with "OpenAI API error 429" — 13 tasks in a 14-day window died that
 * way before this was treated as a fallback trigger.
 *
 * Deliberately NOT matched: 400/500 and request-shape errors (e.g. the
 * reasoning_content 400) — those are not quota problems and switching models
 * would not fix them.
 */
export function isApiRateLimitError(err: unknown): boolean {
	if (!err) return false;
	const e = err as {
		name?: string; message?: string; code?: string; status?: number; statusCode?: number;
		cause?: { message?: string; code?: string; status?: number; statusCode?: number };
	};

	const parts: string[] = [];
	if (e.message) parts.push(e.message);
	if (e.code) parts.push(String(e.code));
	if (e.cause) {
		if (e.cause.message) parts.push(e.cause.message);
		if (e.cause.code) parts.push(String(e.cause.code));
	}
	const hay = parts.join(' ').toLowerCase();

	// Quota wording first: it is specific, so it cannot misfire on unrelated text.
	if (/token usage exceeds|tokens per minute|requests per minute|\btpm\b|\brpm\b|rate[\s_-]?limit|too many requests/.test(hay)) {
		return true;
	}
	// Then the status code (HTTP 429), from either the wrapper or its cause.
	const status = e.status ?? e.statusCode ?? e.cause?.status ?? e.cause?.statusCode;
	if (status === 429) return true;
	return /\b429\b/.test(hay);
}

/** Why the agent fell back to the 保底 model. */
export type FallbackKind = 'timeout' | 'rate-limit';

/**
 * Should this error move the agent to the 保底 model? One predicate for both
 * triggers so the loop cannot accidentally handle only one of them.
 */
export function isApiFallbackTrigger(err: unknown): boolean {
	return isApiTimeoutError(err) || isApiRateLimitError(err);
}

/** Classify a fallback trigger (timeout wins when both look true). */
export function classifyApiFallback(err: unknown): FallbackKind | undefined {
	if (isApiTimeoutError(err)) return 'timeout';
	if (isApiRateLimitError(err)) return 'rate-limit';
	return undefined;
}

/**
 * Render a runtime model switch as one line, e.g.
 *   [MODEL] ⚠ deepseek-flash unreachable → switched to 保底模型 gpt-5.6-luna, retrying the same request
 *   [MODEL] ✓ deepseek-flash reachable again → switched back from 保底模型 gpt-5.6-luna
 */
export function formatModelSwitch(e: IModelSwitchEvent): string {
	const detail = e.detail ? ` (${e.detail})` : '';
	switch (e.reason) {
		case 'fallback-timeout':
			return `[MODEL] ⚠ ${e.from} unreachable → switched to 保底模型 ${e.to}, retrying the same request${detail}`;
		case 'fallback-rate-limit':
			return `[MODEL] ⚠ ${e.from} rate-limited → switched to 保底模型 ${e.to}, retrying the same request${detail}`;
		case 'primary-recovered':
			return `[MODEL] ✓ ${e.to} reachable again → switched back from 保底模型 ${e.from}${detail}`;
		case 'profile':
			return `[MODEL] ↪ profile switch ${e.from} → ${e.to}${detail}`;
		default:
			return `[MODEL] ↪ routed ${e.from} → ${e.to}${detail}`;
	}
}

/**
 * Bound the reasoning_content printed to the console. Chain-of-thought can be
 * enormous (a repetition loop reached 98k chars), and printing it verbatim
 * drowns out the actual answer — which is exactly how a stuck reasoning model
 * looks like "a pile of filler" to the user.
 */
export function formatReasoningForLog(reasoning: string): string {
	if (reasoning.length <= MAX_REASONING_CHARS_LOGGED) return reasoning;
	const half = Math.floor(REASONING_EXCERPT_CHARS / 2);
	const head = reasoning.slice(0, REASONING_EXCERPT_CHARS - half);
	const tail = reasoning.slice(-half);
	const elided = reasoning.length - head.length - tail.length;
	return `${head}\n... [${elided} chars of reasoning elided] ...\n${tail}`;
}

export class AgentLoop {
	private _isRunning = false;
	private _cancellation: CancellationTokenSource | undefined;
	private _contextHistoryForContinue: IAgentMessage[] = [];

	private readonly _onDidReceiveMessage = new Emitter<IAgentMessage>();
	readonly onDidReceiveMessage: Event<IAgentMessage> = this._onDidReceiveMessage.event;

	private readonly _onDidStreamToken = new Emitter<string>();
	readonly onDidStreamToken: Event<string> = this._onDidStreamToken.event;

	private readonly _onDidComplete = new Emitter<void>();
	readonly onDidComplete: Event<void> = this._onDidComplete.event;

	private readonly _onDidError = new Emitter<Error>();
	readonly onDidError: Event<Error> = this._onDidError.event;

	/**
	 * Fired after a file-mutating tool produced a displayable diff.
	 *
	 * Separate from `onDidReceiveMessage` on purpose: the message stream carries
	 * what the MODEL sees, and a colored diff must never enter the context. The
	 * CLI host subscribes here to print the diff card for the human.
	 */
	private readonly _onDidReceiveToolDiff = new Emitter<IToolDiff>();
	readonly onDidReceiveToolDiff: Event<IToolDiff> = this._onDidReceiveToolDiff.event;

	/**
	 * Fired after `todo_write` replaced the checklist, so the host can render it.
	 *
	 * Separate from `onDidReceiveMessage` for the same reason as the diff event: the
	 * checklist is display/planning state, and putting it in the message history
	 * would make the model re-read its own plan as conversation on every request.
	 */
	private readonly _onDidUpdateTodos = new Emitter<readonly ITodoItem[]>();
	readonly onDidUpdateTodos: Event<readonly ITodoItem[]> = this._onDidUpdateTodos.event;

	/**
	 * The model's task checklist, owned by the agent so a `todo_write` call from any
	 * step lands in the same list and clearing it on a new task is automatic.
	 */
	private readonly _todoList = new TodoList();

	/**
	 * Decides when the open checklist has gone stale and must be re-stated to the
	 * model. Kept beside (not inside) the list: the list is the truth, this is only
	 * the "when to mention it again" schedule.
	 */
	private _todoReminder = new TodoReminderSchedule(DEFAULT_TODO_REMINDER_CONFIG);

	/**
	 * Configure the stale-checklist reminder.
	 *
	 * `intervalSteps <= 0` disables it, which is the only safe default for callers
	 * that install their own `todo_write` semantics (tests, embedders).
	 */
	setTodoReminder(config: Partial<ITodoReminderConfig> & { intervalSteps: number }): void {
		this._todoReminder = new TodoReminderSchedule({
			intervalSteps: config.intervalSteps,
			maxChars: config.maxChars ?? DEFAULT_TODO_REMINDER_CONFIG.maxChars,
		});
	}

	/** Register `todo_write` and give the loop the list it should report. */
	registerTodoTool(registry: ToolRegistry = this._toolRegistry): void {
		registry.register(new TodoWriteTool(this._todoList));
	}

	private readonly _context: AgentContext;
	private readonly _planner: AgentPlanner;

	private _useStreaming = false;
	private _extraSystemPrompt = '';

	/** Shared-memory (tdai_agent_mem) recall block, rebuilt on every run(). */
	private _memoryContext = '';
	private readonly _memory: IMemoryIntegration | undefined;

	/**
	 * Langfuse observability. Defaults to a shared no-op, so every existing
	 * construction site (and every test) keeps working without tracing.
	 */
	private readonly _tracing: IAgentTracing;

	/** Pending /btw hints injected during agent execution — consumed each loop iteration. */
	private _pendingBtwHints: IPendingBtwHint[] = [];
	/**
	 * Every `/btw` hint still present in the current context, so `/btw-undo` can
	 * retract a mistaken one. Hints that were delivered carry their message id;
	 * hints still queued carry nothing yet (they are dropped from the queue).
	 */
	private _btwLedger: IBtwRecord[] = [];

	/**
	 * Set when an in-flight /btw instruction supersedes the running task. The
	 * loop reads it twice: to abandon the remaining tool calls of the step that
	 * was already planned, and — once the hint is drained — to reset itself.
	 */
	private _supersedeRequested = false;

	/**
	 * Optional LLM-backed evaluator deciding whether an ambiguous /btw
	 * instruction supersedes the running task.
	 *
	 * `undefined` → use the built-in LLM evaluator; `null` → keyword-only.
	 */
	private _btwEvaluatorOverride: BtwConflictEvaluator | null | undefined = undefined;

	/** Upper bound on one conflict-evaluation call, so `/btw` never hangs the REPL. */
	private _btwEvaluationTimeoutMs = 20_000;

	/** AbortController for the currently executing tool, if any. Allows /btw cancel. */
	private _currentToolController: AbortController | undefined;

	// ---- Model fallback (保底模型) ----
	// When the active scenario/default model times out, the agent swaps to this
	// model and retries the same request. Configured via config.yaml
	// `model_routing.fallback`.
	private _fallbackConfig: IAgentConfig | undefined;
	private _fallbackProvider: ILLMProvider | undefined;
	private _usingFallback = false;
	/** Why the current fallback happened — decides what counts as "recovered". */
	private _fallbackKind: FallbackKind | undefined;

	// ---- Model switch reporting + fallback supervision ----
	// The model that was active before the fallback swap; the probe returns to it.
	private _primaryConfig: IAgentConfig | undefined;
	private _primaryProvider: ILLMProvider | undefined;
	private _probeTimer: ReturnType<typeof setTimeout> | undefined;
	private _probeDelayMs = FALLBACK_PROBE_INITIAL_DELAY_MS;
	private _probeInitialDelayMs = FALLBACK_PROBE_INITIAL_DELAY_MS;
	private _probeMaxDelayMs = FALLBACK_PROBE_MAX_DELAY_MS;
	/** Set true while an LLM request is in flight on the current provider. */
	private _llmRequestInFlight = false;
	/** A background probe found the primary model healthy while a request was in flight. */
	private _primaryRecovered = false;
	/**
	 * Consecutive healthy probes seen while on the 保底 model. A single success is
	 * not enough to switch back (the primary can flap: answer once, then fail
	 * again), so the agent waits for FALLBACK_RECOVERY_SUCCESS_THRESHOLD in a row.
	 */
	private _primaryHealthyProbes = 0;
	/** Set by a model switch whose history no longer fits the new model's window. */
	private _pendingForceCompact = false;

	private readonly _onDidSwitchModel = new Emitter<IModelSwitchEvent>();
	/** Fired on every runtime model switch (routing / fallback / recovery). */
	readonly onDidSwitchModel: Event<IModelSwitchEvent> = this._onDidSwitchModel.event;

	/**
	 * Renders a model-switch message. Overridable so the CLI can colorize it;
	 * defaults to a plain single line so a switch is never invisible in any host.
	 */
	private _modelSwitchLogger: (event: IModelSwitchEvent) => void = e => console.log(formatModelSwitch(e));

	// ---- Per-task execution tracing ----
	private _stepRecords: IStepRecord[] = [];
	private _modelSwitches: IModelSwitchEvent[] = [];

	/**
	 * Problems observed during this task, recorded so the self-evolution evidence
	 * scan can tie a defect to the runs that actually hit it. Kept separate from
	 * `modelSwitches` because these are failure modes, not routing decisions.
	 */
	private _issueSignals: IIssueSignal[] = [];

	/** Record one issue signal, de-duplicated per (kind, step, detail). */
	private _noteSignal(kind: IIssueSignal['kind'], detail?: string, stepIndex?: number): void {
		const last = this._issueSignals[this._issueSignals.length - 1];
		if (last && last.kind === kind && last.stepIndex === stepIndex && last.detail === detail) {
			return; // the same signal repeated inside one step is still one event
		}
		this._issueSignals.push({ kind, detail: detail ? detail.slice(0, 200) : undefined, stepIndex });
	}
	private _taskStartTime = 0;
	private _taskDescription = '';
	private _taskError: string | undefined;

	constructor(
		private _config: IAgentConfig,
		private _llmProvider: ILLMProvider,
		private readonly _toolRegistry: ToolRegistry,
		private readonly _modeManager: AgentModeManager,
		private readonly _checkpointManager: AgentCheckpointManager,
		private readonly _workingDirectory: string = process.cwd(),
		memory?: IMemoryIntegration,
		tracing?: IAgentTracing,
	) {
		this._context = new AgentContext(_config.maxContextTokens, _config.maxOutputTokens, _llmProvider);
		this._planner = new AgentPlanner(_llmProvider);
		this._memory = memory?.enabled ? memory : undefined;
		this._tracing = tracing ?? NOOP_TRACING;
		// Configured interval wins; `0` (or a negative value) disables the reminder.
		this._todoReminder = new TodoReminderSchedule({
			intervalSteps: _config.todoReminderInterval ?? DEFAULT_TODO_REMINDER_CONFIG.intervalSteps,
			maxChars: _config.todoReminderMaxChars ?? DEFAULT_TODO_REMINDER_CONFIG.maxChars,
		});
	}

	/**
	 * Switch the agent onto another model (scenario routing, /profile, or an
	 * explicit host action) and report it as a user-visible model switch.
	 */
	swapProvider(config: IAgentConfig, provider: ILLMProvider, reason: IModelSwitchEvent['reason'] = 'routing'): void {
		const fromModel = this._config.model;
		this._applyModelSwitch(config, provider);
		// Any explicit provider swap (e.g. per-task scenario routing) resets the
		// fallback state so the new model gets a fresh chance before falling back,
		// and cancels any pending recovery probe for the old primary model.
		this._usingFallback = false;
		this._primaryRecovered = false;
		this._primaryHealthyProbes = 0;
		this._fallbackKind = undefined;
		this._stopRecoveryProbe();
		if (config.model !== fromModel) {
			this._reportModelSwitch({
				from: fromModel,
				to: config.model,
				reason,
				toFallback: false,
			});
		}
	}

	/**
	 * Install the switch renderer used by hosts that want a colorized line.
	 * The agent always fires `onDidSwitchModel`; this only controls the direct
	 * console output, which keeps a switch visible even without a listener.
	 */
	setModelSwitchLogger(logger: (event: IModelSwitchEvent) => void): void {
		this._modelSwitchLogger = logger;
	}

	/**
	 * Move the agent onto another model, keeping the conversation usable.
	 *
	 * Everything the agent needs to answer correctly lives in the context, so a
	 * switch must carry the model's budgets over AND drop chain-of-thought that
	 * belongs to the previous model — otherwise the sliding window keeps more
	 * history than the new model accepts (silent force-compaction) and the new
	 * model is fed another model's thinking (incoherent continuation, repetition
	 * loops). This is the fix for "模型一切换，上下文就不对了".
	 */
	private _applyModelSwitch(config: IAgentConfig, provider: ILLMProvider): void {
		const modelChanged = config.model !== this._config.model;
		this._config = config;
		this._llmProvider = provider;
		this._context.swapTokenCounter(provider);
		if (modelChanged) {
			this._context.setModelBudget(config.maxContextTokens, config.maxOutputTokens);
			// Chain-of-thought is model-private, so carrying it across a switch is
			// wrong two ways: the new model is fed another model's reasoning (which
			// it may just continue verbatim), and the provider's thinking-mode rule
			// ("all assistant messages carry reasoning_content, or none") would stamp
			// an empty reasoning_content onto every assistant message.
			// Only drop when the new model does NOT think: switching between two
			// thinking models keeps the history as-is, which is exactly what the
			// provider already normalizes today (no new failure mode).
			const newModelThinks = provider.supportsReasoning?.() ?? false;
			const dropped = newModelThinks ? 0 : this._context.dropReasoningContent();
			// A smaller window may no longer hold the history the previous model
			// allowed. Flag it for compaction at the top of the next loop iteration
			// (never compact here: this can be called from a background probe while
			// the loop is mid-step, and compacting concurrently would lose messages).
			if (this._context.isOverBudget) {
				this._pendingForceCompact = true;
				console.warn(
					`[MODEL] history (~${this._context.estimatedTokens} tokens) exceeds ${config.model}'s ` +
					`input budget (${this._context.inputBudget} tokens) — compacting conversation`
				);
			}
			if (dropped > 0) {
				console.warn(`[MODEL] dropped reasoning_content from ${dropped} message(s) belonging to the previous model`);
			}
		}
		this._planner.swapProvider(provider);
	}

	/** Fire the switch event and render it (host logger or plain console). */
	private _reportModelSwitch(event: IModelSwitchEvent): void {
		this._modelSwitches.push({ ...event, at: Date.now() });
		this._onDidSwitchModel.fire(event);
		try {
			this._modelSwitchLogger(event);
		} catch { /* reporting must never break the agent */ }
	}

	/**
	 * Register the 保底 (guaranteed fallback) model. When the active model's API
	 * call times out, the agent automatically switches to this model and retries
	 * the same request instead of failing the task.
	 */
	setFallback(config: IAgentConfig, provider: ILLMProvider): void {
		this._fallbackConfig = config;
		this._fallbackProvider = provider;
	}

	/** Whether a 保底 (fallback) model is registered. */
	get hasFallback(): boolean {
		return !!this._fallbackConfig && !!this._fallbackProvider;
	}

	/**
	 * Switch to the 保底 model after the primary/scenario model became
	 * unreachable, retry the same request, and start supervising the primary
	 * model so the agent returns to it as soon as it answers again.
	 */
	private _enterFallback(err: unknown, fromConfig: IAgentConfig, fromProvider: ILLMProvider, kind: FallbackKind): void {
		const to = this._fallbackConfig!;
		this._primaryConfig = fromConfig;
		this._primaryProvider = fromProvider;
		this._applyModelSwitch(to, this._fallbackProvider!);
		this._usingFallback = true;
		// A fresh fallback episode starts with a clean recovery tally.
		this._primaryHealthyProbes = 0;
		this._primaryRecovered = false;
		// Remember WHY we fell back: a throttled primary needs a different
		// recovery criterion than a timed-out one (see _runProbe).
		this._fallbackKind = kind;
		this._noteSignal('model-fallback', `${fromConfig.model} → ${to.model} (${kind}): ${(err as Error).message}`);
		this._reportModelSwitch({
			from: fromConfig.model,
			to: to.model,
			reason: kind === 'rate-limit' ? 'fallback-rate-limit' : 'fallback-timeout',
			toFallback: true,
			detail: `${kind === 'rate-limit' ? 'rate limit' : 'timeout'}: ${(err as Error).message}`,
		});
		this._startRecoveryProbe();
	}

	/**
	 * Background supervision of the primary model while running on the 保底
	 * model: probe it with a cheap health check (backing off 30s → 120s) and
	 * switch back the moment it responds. The timer is unref'd so a pending probe
	 * never keeps the CLI process alive.
	 */
	private _startRecoveryProbe(): void {
		if (this._probeTimer) return;
		if (!this._primaryProvider || !this._primaryProvider.healthCheck) return;
		this._probeDelayMs = this._probeInitialDelayMs;
		this._scheduleProbe();
	}

	/**
	 * Override the recovery-probe schedule (default 30s, backing off to 120s).
	 * Exposed so a host can probe more or less aggressively, and so the
	 * switch-back path is testable without waiting a minute.
	 */
	setProbeSchedule(initialDelayMs: number, maxDelayMs = initialDelayMs): void {
		this._probeInitialDelayMs = Math.max(50, initialDelayMs);
		this._probeMaxDelayMs = Math.max(this._probeInitialDelayMs, maxDelayMs);
	}

	private _scheduleProbe(): void {
		if (!this._primaryProvider || !this._usingFallback) return;
		this._probeTimer = setTimeout(() => {
			this._probeTimer = undefined;
			void this._runProbe();
		}, this._probeDelayMs);
		// Never hold the event loop open just to probe.
		(this._probeTimer as unknown as { unref?: () => void }).unref?.();
	}

	private async _runProbe(): Promise<void> {
		const provider = this._primaryProvider;
		const config = this._primaryConfig;
		if (!this._usingFallback || !provider || !config) return;

		let reachable = false;
		try {
			// A primary that throttled us is NOT recovered just because it still
			// answers 429 to the probe: switching back would immediately earn
			// another 429 and ping-pong between the two models. For a rate-limit
			// fallback only a real answer (200/400) counts as recovered.
			reachable = (await provider.healthCheck!(FALLBACK_PROBE_TIMEOUT_MS, {
				throttleSensitive: this._fallbackKind === 'rate-limit',
			})) === true;
		} catch {
			reachable = false;
		}

		if (!this._usingFallback || this._primaryProvider !== provider) return;

		if (reachable) {
			// One healthy answer is not proof of recovery: gateways have been seen
			// to answer a probe and then fail the very next request, which would
			// make the agent ping-pong between the two models. Require a run of
			// consecutive successes, re-probing quickly to confirm.
			this._primaryHealthyProbes++;
			if (this._primaryHealthyProbes >= FALLBACK_RECOVERY_SUCCESS_THRESHOLD) {
				// Prefer an immediate switch-back; if a request is in flight, defer to
				// the next loop iteration so the recorded response keeps its provenance.
				this._clearProbeTimer();
				if (this._llmRequestInFlight) {
					this._primaryRecovered = true;
					console.warn('[MODEL] primary model reachable again — switching back at the next step');
				} else {
					this._switchBackToPrimary(FALLBACK_RECOVERY_DETAIL);
				}
				return;
			}
			console.log(
				`[MODEL] ${config.model} answered a probe `
				+ `(${this._primaryHealthyProbes}/${FALLBACK_RECOVERY_SUCCESS_THRESHOLD}) `
				+ '— confirming recovery before switching back',
			);
			this._probeDelayMs = this._probeInitialDelayMs;
			this._scheduleProbe();
			return;
		}

		// Unhealthy again → the tally resets; recovery must be consecutive.
		this._primaryHealthyProbes = 0;
		this._probeDelayMs = Math.min(this._probeDelayMs * 2, this._probeMaxDelayMs);
		this._scheduleProbe();
	}

	/** Return to the primary/scenario model after it recovered. */
	private _switchBackToPrimary(detail: string): void {
		const config = this._primaryConfig;
		const provider = this._primaryProvider;
		if (!config || !provider) return;

		const fromModel = this._config.model;
		this._applyModelSwitch(config, provider);
		this._usingFallback = false;
		this._fallbackKind = undefined;
		this._primaryHealthyProbes = 0;
		this._primaryRecovered = false;
		this._stopRecoveryProbe();
		this._reportModelSwitch({
			from: fromModel,
			to: config.model,
			reason: 'primary-recovered',
			toFallback: false,
			detail,
		});
	}

	private _stopRecoveryProbe(): void {
		this._clearProbeTimer();
		this._primaryConfig = undefined;
		this._primaryProvider = undefined;
	}

	private _clearProbeTimer(): void {
		if (this._probeTimer) {
			clearTimeout(this._probeTimer);
			this._probeTimer = undefined;
		}
	}

	/** The model id currently used by the agent (changes after a fallback swap). */
	get activeModel(): string {
		return this._config.model;
	}

	/** Whether the agent is currently running on the fallback (保底) model. */
	get usingFallback(): boolean {
		return this._usingFallback;
	}

	setStreaming(enabled: boolean): void {
		this._useStreaming = enabled;
	}

	setExtraSystemPrompt(prompt: string): void {
		this._extraSystemPrompt = prompt;
	}

	/**
	 * Append an additional instruction/hint to the extra system prompt.
	 * Used by in-flight /btw hints so they persist into subsequent run() calls.
	 * Multiple hints accumulate; each hint is separated clearly.
	 *
	 * The segment shapes live in agentBtwUndo.ts so `/btw-undo` can strip exactly
	 * what was added here.
	 */
	appendExtraSystemPrompt(hint: string): void {
		if (this._extraSystemPrompt) {
			this._extraSystemPrompt += BTW_EXTRA_SEPARATOR + hint.trim();
		} else {
			this._extraSystemPrompt = BTW_EXTRA_FIRST + hint.trim();
		}
	}

	/**
	 * Override the evaluator used to decide whether an ambiguous in-flight /btw
	 * instruction supersedes the running task.
	 *
	 * Pass a function to replace the built-in LLM evaluator (used by tests for
	 * determinism), or `null` to disable evaluation entirely (keyword-only).
	 */
	setBtwConflictEvaluator(evaluator: BtwConflictEvaluator | null, timeoutMs?: number): void {
		this._btwEvaluatorOverride = evaluator;
		if (timeoutMs && timeoutMs > 0) {
			this._btwEvaluationTimeoutMs = timeoutMs;
		}
	}

	/** The evaluator to use for ambiguous instructions, if any. */
	private _resolveBtwEvaluator(): BtwConflictEvaluator | undefined {
		if (this._btwEvaluatorOverride === null) return undefined;
		if (this._btwEvaluatorOverride) return this._btwEvaluatorOverride;
		return (hint, runningTask) => this._llmBtwConflictEvaluator(hint, runningTask);
	}

	/**
	 * Built-in evaluator: one short LLM call that judges whether the instruction
	 * replaces the running task. Uses the agent's *active* provider (so a
	 * /profile switch or 保底 fallback is respected) and never passes tools.
	 */
	private async _llmBtwConflictEvaluator(hint: string, runningTask: string): Promise<{ supersede: boolean; reason: string }> {
		const reply = await this._llmProvider.complete(buildBtwConflictPrompt(hint, runningTask), undefined, 0);
		return parseBtwConflictVerdict(reply?.content || '');
	}

	/**
	 * Inject a /btw instruction while the agent is actively running.
	 *
	 * The instruction is first classified:
	 *   - additive hint   → queued and delivered as a User message at the start of
	 *                       the next ReAct loop iteration (the plan keeps running).
	 *   - supersede       → the in-flight tool call is aborted immediately, the
	 *                       remaining tool calls of the current step are skipped,
	 *                       the plan is dropped, and the instruction becomes the
	 *                       new task.
	 *
	 * Ambiguous instructions are handed to the configured evaluator (an LLM call
	 * by default in the CLI host); if it cannot answer in time, the instruction
	 * is treated as an additive hint — never as a destructive supersede.
	 *
	 * Special commands:
	 *   "/btw cancel" or "/btw abort" — cancels the currently running tool immediately.
	 *
	 * `options.classifyText` lets the caller classify on the user's own words while
	 * injecting a larger payload: an attached file inlined into the hint must not
	 * be able to flip the intent regexes (a log containing "改为" is data, not a
	 * redirect), but the model still needs the full hint text.
	 */
	async injectBtwHint(hint: string, options: { classifyText?: string } = {}): Promise<IBtwOutcome> {
		const trimmed = (hint || '').trim();
		if (!trimmed) return { kind: 'ignored' };

		const classifySource = options.classifyText !== undefined
			? options.classifyText.trim()
			: trimmed;
		const intent = classifyBtwIntent(classifySource);

		// Explicit stop command.
		if (intent === 'cancel') {
			if (this._currentToolController) {
				this._currentToolController.abort();
				console.log('[BTW] Cancelling current tool execution...');
				return { kind: 'cancelled', toolCancelled: true };
			}
			// No tool running — ask the model to stop and let the loop react.
			return this._supersede(trimmed, 'user requested cancellation (/btw cancel)');
		}

		// Unambiguous redirect.
		if (intent === 'supersede') {
			return this._supersede(trimmed, 'instruction replaces the running task');
		}

		// Cheap additive signal — keep the current plan.
		if (intent === 'hint') {
			return this._queueHint(trimmed, false);
		}

		// Ambiguous: ask the evaluator when one is available and a task is running.
		// With an attachment-only hint there are no words to judge, and sending an
		// empty instruction to the evaluator would just burn a call.
		const evaluator = classifySource.length > 0 ? this._resolveBtwEvaluator() : undefined;
		if (evaluator && this._isRunning) {
			let verdict;
			try {
				verdict = await this._withBtwTimeout(
					evaluator(classifySource, this._runningTaskContext()),
					this._btwEvaluationTimeoutMs,
				);
			} catch (err) {
				// Fail open: an evaluator outage must never block the user or kill work.
				console.warn(`[BTW] conflict evaluation failed (non-fatal): ${(err as Error).message}`);
				verdict = undefined;
			}
			if (verdict?.supersede) {
				return this._supersede(trimmed, verdict.reason || 'evaluator: the running task is obsolete');
			}
		}

		return this._queueHint(trimmed, false);
	}

	/**
	 * Retract `/btw` hints that are still influencing the current context.
	 *
	 * A hint typed by mistake is otherwise permanent: it is replayed in every
	 * subsequent request and, for a supersede, it also replaced the pinned task
	 * anchor. This undoes all of that:
	 *
	 *  1. a hint still waiting in the queue is dropped (it never reached the model),
	 *  2. a delivered hint's User message is removed from the conversation,
	 *  3. its segment is stripped from `extraSystemPrompt`,
	 *  4. for a supersede, the replaced task description/anchor is restored.
	 *
	 * When a run is in flight, a short retraction note is appended so the model
	 * stops following an instruction it has already seen. The note does not quote
	 * the withdrawn text — quoting it would re-inject the very thing being removed.
	 *
	 * @param options.all - true to retract every live hint, false for just the newest.
	 */
	undoBtwHints(options: { all?: boolean } = {}): IBtwUndoResult {
		const all = !!options.all;
		const result: IBtwUndoResult = {
			removed: 0,
			droppedPending: 0,
			vanished: 0,
			previews: [],
			withdrawalInjected: false,
		};

		let targets = selectUndoRecords(this._btwLedger, all);

		// Fallback: a session restored from disk (or a history repaired after a
		// crash) has the injected messages but no ledger. Fall back to the marker
		// so the feature still works after `--resume`.
		if (targets.length === 0) {
			const injected = this._context.messages.filter(
				m => m.role === MessageRole.User && isBtwInjectionContent(m.content),
			);
			if (injected.length === 0) return result;
			const victims = all ? injected : [injected[injected.length - 1]];
			for (const msg of victims) {
				this._context.removeMessageById(msg.id);
				result.removed++;
				result.previews.push(msg.content.split('\n')[0]);
			}
			this._announceBtwWithdrawal(result);
			return result;
		}

		// Newest first: `/btw-undo` is an "undo the last thing" operation, and
		// replaying the supersede snapshots in that order lands on the oldest task.
		targets = targets.slice().reverse();
		const removedTexts: string[] = [];

		for (const record of targets) {
			record.undone = true;
			result.previews.push(record.text);
			removedTexts.push(record.text);

			// 1. Never delivered — just drop it from the queue.
			const pendingIndex = this._pendingBtwHints.findIndex(h => h.recordId === record.id);
			if (pendingIndex >= 0) {
				this._pendingBtwHints.splice(pendingIndex, 1);
				result.droppedPending++;
				continue;
			}

			// 2. Remove the injected message.
			if (record.messageId && this._context.removeMessageById(record.messageId)) {
				result.removed++;
			} else if (this._context.removeMessages(
				m => m.role === MessageRole.User && isBtwInjectionContent(m.content) && m.content.includes(record.text),
			) > 0) {
				// The id was lost (compaction / restore): remove by content instead.
				result.removed++;
			} else {
				// Already compacted into a summary — it cannot be surgically removed.
				result.vanished++;
			}

			// 3. Put back what a supersede replaced.
			if (record.supersede && record.previousTask) {
				this._taskDescription = record.previousTask.description;
				if (record.previousTask.anchor) {
					this._context.setTaskAnchor(record.previousTask.anchor);
				} else {
					this._context.clearTaskAnchor();
				}
				this._supersedeRequested = false;
				result.restoredTask = record.previousTask.description;
			}
		}

		// 4. Keep the live prompt clean for the next run.
		this._extraSystemPrompt = removeBtwSegments(this._extraSystemPrompt, removedTexts);

		this._announceBtwWithdrawal(result);
		return result;
	}

	/** Tell a RUNNING agent that hints were retracted (no-op when idle). */
	private _announceBtwWithdrawal(result: IBtwUndoResult): void {
		const count = result.removed;
		if (count === 0 || !this._isRunning) return;
		const note = createMessage(MessageRole.User, renderBtwWithdrawal(count));
		this._context.addMessage(note);
		this._onDidReceiveMessage.fire(note);
		result.withdrawalInjected = true;
	}

	/** Queue an additive hint (persisted into extraSystemPrompt, as before). */
	private _queueHint(text: string, supersede: boolean): IBtwOutcome {
		const record = this._recordBtwHint(text, supersede);
		this._pendingBtwHints.push(toPendingHint(record));
		// Also append to extraSystemPrompt so the hint persists across runs
		this.appendExtraSystemPrompt(text);
		return { kind: supersede ? 'superseded' : 'hint' };
	}

	/**
	 * Remember an injected hint so `/btw-undo` can take it back.
	 *
	 * The ledger is the only place that knows "this User message came from /btw",
	 * which is what makes a retraction precise instead of a text guess.
	 */
	private _recordBtwHint(text: string, supersede: boolean, reason?: string): IBtwRecord {
		const record: IBtwRecord = {
			id: `btw-${this._btwLedger.length + 1}-${Date.now()}`,
			text,
			supersede,
			reason,
		};
		this._btwLedger.push(record);
		return record;
	}

	/**
	 * Abort whatever is in flight and mark the running task as superseded.
	 *
	 * The abort usually arrives while a long tool call (build, poll, CI wait) is
	 * running: without it the user's redirect would only be read after that call
	 * finally returns — which is exactly the wasted work this exists to prevent.
	 */
	private _supersede(text: string, reason: string): IBtwOutcome {
		const toolCancelled = this.cancelCurrentTool();
		this._supersedeRequested = true;
		const record = this._recordBtwHint(text, true, reason);
		// Capture what the supersede is about to replace. A retraction has to put
		// the task description/anchor back, or the pinned anchor keeps pointing at
		// the withdrawn instruction and compaction keeps summarising towards it.
		record.previousTask = {
			description: this._taskDescription,
			anchor: this._context.taskAnchorContent,
		};
		this._pendingBtwHints.push(toPendingHint(record));
		this.appendExtraSystemPrompt(text);
		console.log(`[BTW] Task superseded (${reason})${toolCancelled ? ' — in-flight tool aborted' : ''}`);
		return { kind: 'superseded', toolCancelled, reason };
	}

	/**
	 * A compact description of what the agent is doing right now, used as input
	 * to the conflict evaluator. Deliberately short: it only needs enough context
	 * to tell "same goal, extra detail" from "different goal, abort".
	 */
	private _runningTaskContext(): string {
		const parts: string[] = [];
		parts.push(`Task: ${this._taskDescription || '(unknown)'}`);
		const plan = this._planner.currentPlan;
		if (plan && plan.steps.length > 0) {
			const shown = plan.steps.slice(0, 12).map((s, i) => `${i + 1}. ${s.description}`).join('\n');
			parts.push(`Plan (step ${plan.currentStep}/${plan.steps.length}):\n${shown}`);
		}
		const lastAssistant = [...this._context.messages]
			.reverse()
			.find(m => m.role === MessageRole.Assistant && m.content && m.content.trim());
		if (lastAssistant) {
			parts.push(`Latest progress: ${lastAssistant.content.slice(0, 400)}`);
		}
		const lastTool = [...this._stepRecords].reverse().find(s => s.toolExecutions.length > 0);
		if (lastTool) {
			const names = lastTool.toolExecutions.map(t => t.toolName).join(', ');
			parts.push(`Last tool calls: ${names}`);
		}
		return parts.join('\n\n').slice(0, 3000);
	}

	/** Race a promise against a timeout (used to bound the evaluator call). */
	private async _withBtwTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				promise,
				new Promise<T>((_, reject) => {
					timer = setTimeout(() => reject(new Error(`btw conflict evaluation timed out after ${ms}ms`)), ms);
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	/**
	 * Drop any /btw state left over from a previous run.
	 *
	 * Called when a new task starts: a hint queued while the agent was idle (or a
	 * `/btw cancel` with nothing to cancel) must never be replayed against the
	 * next task and silently supersede it.
	 */
	private _resetPendingBtwState(): void {
		// A queued-but-never-delivered hint is gone for good, so drop its ledger
		// entry too — otherwise `/btw-undo` would report retracting something that
		// is not in the context. Delivered hints stay retractable: their messages
		// are still in the history.
		const dropped = new Set(this._pendingBtwHints.map(h => h.recordId).filter(Boolean) as string[]);
		if (dropped.size > 0) {
			this._btwLedger = this._btwLedger.filter(r => !dropped.has(r.id));
		}
		this._pendingBtwHints = [];
		this._supersedeRequested = false;
	}

	/**
	 * Cancel the currently executing tool (if any).
	 * Returns true if a tool was cancelled, false if no tool was running.
	 */
	cancelCurrentTool(): boolean {
		if (this._currentToolController) {
			this._currentToolController.abort();
			this._currentToolController = undefined;
			return true;
		}
		return false;
	}

	get isRunning(): boolean {
		return this._isRunning;
	}

	get context(): AgentContext {
		return this._context;
	}

	get planner(): AgentPlanner {
		return this._planner;
	}

	get workingDirectory(): string {
		return this._workingDirectory;
	}

	get systemPromptContent(): string {
		return this._context.systemPromptContent;
	}

	get extraSystemPrompt(): string {
		return this._extraSystemPrompt;
	}

	/**
	 * Export the current agent state for session persistence.
	 */
	exportSessionState(): {
		messages: IAgentMessage[];
		systemPrompt: string;
		extraSystemPrompt: string;
	} {
		// Persist a REPAIRED history. `gracefulExit()` saves right after
		// `cancel()`, i.e. while the cancelled run has not yet appended its tool
		// results, so the snapshot can legitimately contain an assistant
		// `tool_calls` with no answers. Saving that verbatim makes the session
		// permanently unresumable ("insufficient tool messages following
		// tool_calls message"), which is exactly how this bug reproduced.
		this._context.repairToolCallPairs();
		return {
			messages: [...this._context.messages],
			systemPrompt: this._context.systemPromptContent,
			extraSystemPrompt: this._extraSystemPrompt,
		};
	}

	/**
	 * Close the tool-call pairing invariant after a run ends.
	 *
	 * A run can stop anywhere: cancelled at an iteration boundary, aborted
	 * inside a tool, or thrown out of the loop — in every case the assistant's
	 * `tool_calls` are already in the context while their results are not. The
	 * synthesized "[not executed] …" answers keep both the next request and the
	 * next resume valid.
	 */
	private _answerDanglingToolCalls(): void {
		const inserted = this._context.repairToolCallPairs();
		for (const msg of inserted) {
			this._onDidReceiveMessage.fire(msg);
		}
	}

	/**
	 * Restore agent state from a previously saved session.
	 * This fully resets the current context and replays the saved messages.
	 */
	restoreFromSession(messages: IAgentMessage[], systemPrompt: string, extraSystemPrompt?: string): void {
		this._context.clear();
		this._extraSystemPrompt = extraSystemPrompt || '';
		const fullSystemPrompt = systemPrompt || getSystemPrompt(this._modeManager.currentMode, this._workingDirectory);
		this._context.setSystemPrompt(fullSystemPrompt + this._extraSystemPrompt);

		for (const msg of messages) {
			this._context.addMessage(msg);
		}

		// A session saved by an older build (or by a run killed mid-tool) can
		// carry an unanswered assistant `tool_calls`, which makes every request a
		// 400. Heal it on load so resuming such a session just works.
		this._context.repairToolCallPairs();

		// Re-pin the restored session's original task (its first user turn) so a
		// compaction after resuming cannot summarize the goal away.
		const firstUser = messages.find(m => m.role === MessageRole.User && m.content && m.content.trim());
		if (firstUser) {
			this._context.setTaskAnchor(firstUser.content);
		}

		// Also populate the continue history
		this._contextHistoryForContinue = [...this._context.messages];
	}

	/**
	 * Export a complete task execution log for troubleshooting.
	 * Includes per-step LLM interactions, tool calls, timing, and errors.
	 */
	exportTaskLog(status: 'completed' | 'failed' | 'cancelled', error?: string): IAgentTaskLog {
		const finishedAt = Date.now();
		const totalToolCalls = this._stepRecords.reduce(
			(sum, step) => sum + step.toolExecutions.length, 0
		);

		// Aggregate actual token usage across all steps (only steps whose LLM
		// call reported usage are counted).
		const usedSteps = this._stepRecords.filter(s => s.llmUsage);
		const tokenUsage = usedSteps.length > 0
			? {
				promptTokens: usedSteps.reduce((sum, s) => sum + (s.llmUsage!.promptTokens || 0), 0),
				completionTokens: usedSteps.reduce((sum, s) => sum + (s.llmUsage!.completionTokens || 0), 0),
				totalTokens: usedSteps.reduce((sum, s) => sum + (s.llmUsage!.totalTokens || 0), 0),
				cachedTokens: usedSteps.reduce((sum, s) => sum + (s.llmUsage!.cachedTokens || 0), 0),
				cacheCreationTokens: usedSteps.reduce((sum, s) => sum + (s.llmUsage!.cacheCreationTokens || 0), 0),
			}
			: undefined;

		return {
			id: `task_${this._taskStartTime}_${Math.random().toString(36).substring(2, 8)}`,
			task: this._taskDescription,
			mode: this._modeManager.currentMode,
			workingDirectory: this._workingDirectory,
			config: {
				provider: this._config.provider,
				model: this._config.model,
			},
			systemPrompt: this._context.systemPromptContent,
			extraSystemPrompt: this._extraSystemPrompt || undefined,
			modelSwitches: this._modelSwitches.length > 0 ? [...this._modelSwitches] : undefined,
			issueSignals: this._issueSignals.length > 0 ? [...this._issueSignals] : undefined,
			steps: [...this._stepRecords],
			totalSteps: this._stepRecords.length,
			totalToolCalls,
			tokenUsage,
			status,
			error,
			startedAt: this._taskStartTime,
			finishedAt,
			durationMs: finishedAt - this._taskStartTime,
		};
	}

	/** The error from the last task execution, if any. */
	get lastTaskError(): string | undefined {
		return this._taskError;
	}

	async run(userMessage: string): Promise<void> {
		if (this._isRunning) {
			throw new Error('Agent is already running');
		}

		this._isRunning = true;
		this._cancellation = new CancellationTokenSource();

		// Initialize per-task execution tracing
		this._stepRecords = [];
		this._modelSwitches = [];
		this._issueSignals = [];
		this._taskStartTime = Date.now();
		this._taskDescription = userMessage;
		this._taskError = undefined;
		// A previous run may have aborted mid-request; never leave the probe blocked.
		this._llmRequestInFlight = false;
		// /btw state belongs to the run that was in flight: a hint that never got
		// delivered (or a cancel issued while idle) must not leak into this task.
		this._resetPendingBtwState();
		// The checklist describes THIS task's plan; a new task starts from nothing
		// (a stale plan would otherwise look like the new task's progress).
		if (!this._todoList.isEmpty) {
			this._todoList.clear();
			this._onDidUpdateTodos.fire(this._todoList.items);
		}
		// ...and so does the reminder schedule: a counter accumulated by the
		// previous task must not fire a reminder for a list this task never wrote.
		this._todoReminder.reset();

		try {
			// ---- Langfuse: one trace per user task ----
			// The task is the trace root: its input is the user message only (never
			// the whole scope — that would leak API keys and the full config into a
			// third-party system), and its output is the final answer. Everything
			// the run does (steps, LLM calls, tool calls, subagents) nests under it.
			await this._tracing.runTask(this._taskTraceMeta(userMessage), async taskObs => {
				await this._runTaskBody(userMessage);
				taskObs.update({
					output: this._finalAnswerForTrace(),
					level: this._taskError ? 'ERROR' : 'DEFAULT',
					statusMessage: this._taskError,
				});
			});
		} finally {
			// Never leave an assistant `tool_calls` unanswered: this is the last
			// point of control before the session is saved and resumed.
			this._answerDanglingToolCalls();
			// A probe that found the primary healthy while a request was in flight
			// sets `_primaryRecovered` and defers the switch-back to the next loop
			// iteration. If the run ends first (cancelled, or the request threw) that
			// iteration never comes, so the deferred switch would be lost and the
			// agent would stay on the 保底 model — the reported "卡住". Apply it here.
			if (this._usingFallback && this._primaryRecovered) {
				this._primaryRecovered = false;
				this._switchBackToPrimary(FALLBACK_RECOVERY_DETAIL);
			}
			this._isRunning = false;
			this._cancellation?.dispose();
			this._cancellation = undefined;
		}
	}

	/** Trace-level metadata for a task: cheap dimensions, no payloads. */
	private _taskTraceMeta(userMessage: string): ITaskMeta {
		const mode = this._modeManager.currentMode;
		return {
			name: 'agent-task',
			input: userMessage,
			tags: [mode, this._config.provider, this._config.model],
			metadata: {
				mode,
				model: this._config.model,
				provider: this._config.provider,
				working_directory: this._workingDirectory,
				streaming: this._useStreaming,
				pid: process.pid,
			},
			userId: currentUserName(),
		};
	}

	/** The final assistant reply, used as the trace output. */
	private _finalAnswerForTrace(): string | undefined {
		const last = [...this._context.messages]
			.reverse()
			.find(m => m.role === MessageRole.Assistant && m.content && m.content.trim());
		return last?.content;
	}

	/**
	 * Per-task work, wrapped by the trace root in `run()`.
	 *
	 * Keeps the original contract: errors are recorded in `_taskError` and fired
	 * on `onDidError` instead of propagating to the caller.
	 */
	private async _runTaskBody(userMessage: string): Promise<void> {
		try {
			// Recall shared memory (tdai_agent_mem) for this task, if enabled.
			// Fail-open: memory unavailability must never block the agent.
			this._memoryContext = '';
			if (this._memory && this._memory.recall) {
				try {
					const recalled = await this._memory.recall(userMessage);
					if (recalled) {
						this._memoryContext = `\n\n<shared-memory>\n${recalled}\n</shared-memory>`;
					}
				} catch (err) {
					console.warn(`[memory] recall failed (non-fatal): ${(err as Error).message}`);
				}
			}

			const mode = this._modeManager.currentMode;
			this._context.setSystemPrompt(
				getSystemPrompt(mode, this._workingDirectory) + this._extraSystemPrompt + this._memoryContext
			);

			const userMsg = createMessage(MessageRole.User, userMessage);
			this._context.addMessage(userMsg);
			this._onDidReceiveMessage.fire(userMsg);

			// Pin the task statement so a later compaction cannot summarize the
			// user's actual goal away (the sliding window drops the oldest
			// messages first, and the task message is always the oldest).
			this._context.setTaskAnchor(userMessage);

			// Complexity detection: complex tasks get deep-thinking instructions
			// AND self-verification rounds; simple tasks skip both to avoid
			// burning extra LLM round-trips on trivial work (mirrors the
			// latency-sensitive reasoning-effort approach in deepseek-harness).
			const isComplex = mode === 'agent' && this._isComplexTask(userMessage);
			if (isComplex) {
				const deepThinkMsg = createMessage(MessageRole.User,
					`[System note: Complex task detected — Deep Thinking Mode activated]\n` +
					`This appears to be a non-trivial task. Before making any changes:\n` +
					`1. Explore the relevant code thoroughly (3+ read_file/search_text calls)\n` +
					`2. Build a detailed mental model of the affected components\n` +
					`3. Consider edge cases, side effects, and interactions between files\n` +
					`4. Plan your changes step-by-step, verifying each independently\n` +
					`5. Do NOT conclude until you have run all relevant tests successfully`
				);
				this._context.addMessage(deepThinkMsg);
				// Don't fire — internal instruction, not user-visible
			}

			if (this._modeManager.shouldPlanFirst) {
				await this._runPlanMode(userMessage);
				// Auto-execute the generated plan without requiring manual mode switch
				await this._executePlanCore(this._cancellation.token);
			} else {
				await this._runAgentLoop(this._cancellation.token, !isComplex);
			}

			// Capture the finished exchange into shared memory (L0), if enabled.
			// The memory hub distills L0 → L1 → L2 → L3 automatically.
			if (this._memory && this._memory.capture && !this._taskError) {
				const lastAssistant = [...this._context.messages]
					.reverse()
					.find(m => m.role === MessageRole.Assistant && m.content && m.content.trim());
				await this._memory.capture(userMessage, lastAssistant?.content || '');
			}

			this._onDidComplete.fire();
		} catch (err) {
			if (!(err instanceof Error && err.message === 'Cancelled')) {
				this._taskError = (err as Error).message;
				this._onDidError.fire(err instanceof Error ? err : new Error(String(err)));
			} else {
				this._taskError = 'Cancelled';
			}
		}
	}

	cancel(): void {
		this._cancellation?.cancel();
	}

	/**
	 * Continue a previously paused agent session (e.g., after hitting step limit).
	 * Restores the saved conversation context and resumes the agent loop.
	 */
	async continueSession(): Promise<void> {
		if (this._isRunning) {
			throw new Error('Agent is already running');
		}

		if (this._contextHistoryForContinue.length === 0) {
			throw new Error('No previous session to continue');
		}

		this._isRunning = true;
		this._cancellation = new CancellationTokenSource();

		// Initialize per-task execution tracing
		this._stepRecords = [];
		this._modelSwitches = [];
		this._issueSignals = [];
		this._taskStartTime = Date.now();
		this._taskDescription = '(continue previous session)';
		this._taskError = undefined;
		this._resetPendingBtwState();

		try {
			// Restore conversation context from the previous session.
			// `clear()` also drops the pinned task, and the continuation must not
			// lose the goal the rest of the conversation was about — keep it.
			const pinnedTask = this._context.taskAnchorContent;
			this._context.clear();
			if (pinnedTask) {
				this._context.setTaskAnchor(pinnedTask);
			}
			this._context.setSystemPrompt(
				getSystemPrompt(this._modeManager.currentMode, this._workingDirectory) + this._extraSystemPrompt
			);

			// Replay saved messages into the context
			for (const msg of this._contextHistoryForContinue) {
				this._context.addMessage(msg);
			}

			// Add a continuation hint for the LLM
			const continueMsg = createMessage(MessageRole.User,
				'Please continue from where you left off. The previous response was cut off due to limits. Continue your work.'
			);
			this._context.addMessage(continueMsg);
			this._onDidReceiveMessage.fire(continueMsg);

			// Resume the agent loop
			await this._runAgentLoop(this._cancellation.token);
			this._onDidComplete.fire();
		} catch (err) {
			if (!(err instanceof Error && err.message === 'Cancelled')) {
				this._onDidError.fire(err instanceof Error ? err : new Error(String(err)));
			}
		} finally {
			this._answerDanglingToolCalls();
			this._isRunning = false;
			this._cancellation?.dispose();
			this._cancellation = undefined;
		}
	}

	async executePlan(plan?: IAgentPlan): Promise<void> {
		if (this._isRunning) {
			throw new Error('Agent is already running');
		}
		this._isRunning = true;
		this._cancellation = new CancellationTokenSource();

		// Initialize per-task execution tracing
		this._stepRecords = [];
		this._modelSwitches = [];
		this._issueSignals = [];
		this._taskStartTime = Date.now();
		this._taskDescription = plan?.task || '(execute plan)';
		this._taskError = undefined;
		this._resetPendingBtwState();

		try {
			await this._executePlanCore(this._cancellation.token, plan);
			this._onDidComplete.fire();
		} catch (err) {
			if (!(err instanceof Error && err.message === 'Cancelled')) {
				this._onDidError.fire(err instanceof Error ? err : new Error(String(err)));
			}
		} finally {
			this._answerDanglingToolCalls();
			this._isRunning = false;
			this._cancellation?.dispose();
			this._cancellation = undefined;
		}
	}

	/**
	 * Core plan execution logic. Assumes _isRunning and _cancellation are already set up.
	 * Used both by the public executePlan() method and by run() in Plan mode (auto-execution).
	 */
	private async _executePlanCore(token: CancellationToken, plan?: IAgentPlan): Promise<void> {
		const existingPlan = plan || this._planner.currentPlan;
		if (!existingPlan) {
			throw new Error('No plan to execute. Run Plan mode first.');
		}

		this._modeManager.switchMode(AgentMode.Agent);
		this._context.setSystemPrompt(getSystemPrompt(AgentMode.Agent, this._workingDirectory) + this._extraSystemPrompt);

		// The plan already carries the task; pin it when this is the entry point
		// (executePlan without a preceding run()). When the plan was produced by
		// run(), the user's own wording is already pinned and is kept.
		if (this._context.taskAnchorContent === undefined && existingPlan.task) {
			this._context.setTaskAnchor(existingPlan.task);
		}

		const planSteps = existingPlan.steps
			.map((s, i) => `${i + 1}. ${s.description}`)
			.join('\n');

		const userMsg = createMessage(MessageRole.User,
			`Execute this plan step by step:\n${planSteps}`
		);
		this._context.addMessage(userMsg);
		this._onDidReceiveMessage.fire(userMsg);

		await this._runAgentLoop(token);
	}

	private async _runPlanMode(task: string): Promise<void> {
		const plan = await this._planner.createPlan(task);

		const planSummary = plan.steps
			.map((s, i) => `${i + 1}. ${s.description}`)
			.join('\n');

		const planMsg = createMessage(
			MessageRole.Assistant,
			`## Implementation Plan\n\n${planSummary}\n\nExecuting plan automatically...`,
		);

		this._context.addMessage(planMsg);
		this._onDidReceiveMessage.fire(planMsg);
	}

	private async _runAgentLoop(token: CancellationToken, skipSelfVerification = false): Promise<void> {
		let stepCount = 0;
		let consecutiveToolOnlySteps = 0;
		let verificationRounds = 0;
		/**
		 * Verification rounds for the WHOLE run, never reset by a tool call.
		 *
		 * `verificationRounds` above is the per-conclusion budget and is reset
		 * whenever the agent takes an action. That reset is what let a model
		 * ping-pong "answer → verify → re-run the same check → answer" for 2109
		 * rounds (8.28 h) in one task: every re-run looked like fresh progress.
		 * This counter is the ceiling that cannot be reset.
		 */
		let totalVerificationRounds = 0;
		/**
		 * Detects "same action, same result" repetition. A step that only repeats
		 * an identical call is not progress, so it must not refresh the
		 * verification budget either.
		 */
		const progress = new ProgressTracker();
		/**
		 * Corrective nudges spent on a run that keeps repeating one identical call.
		 * Bounded: a model that ignores every nudge must not spin to maxSteps, but
		 * the run is NOT abandoned on the first verdict — see MAX_STAGNATION_NUDGES.
		 */
		let stagnationNudges = 0;
		/**
		 * Previous step's reasoning, for the cross-step reasoning-loop guard.
		 * A thinking model that re-emits the same paragraph is continuing its own
		 * echoed thinking, not reading the tool results — see isRepeatedReasoning.
		 */
		let lastReasoning: string | undefined;
		/** Corrective rounds spent on a cross-step reasoning loop. */
		let reasoningLoopRounds = 0;
		// Corrective rounds used after a degenerate reasoning loop produced no answer.
		let reasoningCorrectionRounds = 0;
		// Whether any tool has actually been executed this run. Used to keep the
		// self-verification safety net for simple tasks that would otherwise
		// declare "done" without doing any work at all.
		let hasExecutedTool = false;
		/**
		 * The user's completion condition ("直到 ci pass"), enforced against EVIDENCE
		 * instead of the model's self-report — see agentDodGuard.ts. Inert unless the
		 * task actually made the outcome conditional on an async result.
		 */
		const dodGuard = new DodGuard(this._taskDescription || '');
		/**
		 * Where an unfinished async wait gets written down. The file is created as soon
		 * as the guard blocks a conclusion (so a crashed/killed session still leaves a
		 * trail), and it is only MENTIONED once the guard gives up.
		 */
		const dodHandoff = new HandoffLog(join(agentHomeDir(), 'handoffs'));
		let dodHandedOff = false;
		/**
		 * Push-backs spent on promise-only answers ("我打算继续做的…").
		 * Bounded per run: a model that keeps promising instead of acting must not
		 * turn into an infinite loop.
		 */
		let promiseRounds = 0;
		/**
		 * Push-backs spent on "the async target is still running" conclusions.
		 *
		 * `poll` used to answer "❌ Stopped: poll budget exhausted after 2 attempt(s)",
		 * which reads as an error, so the model wrote its final summary while CI was
		 * still building (kurama 377036, twice). A pending observation is not an
		 * error and not an outcome: unless something says the target finished or died,
		 * concluding is a claim nobody can verify.
		 */
		let asyncWaitRounds = 0;

		// Labelled so the stagnation guard can abandon the REST of this step's tool
		// calls and start a fresh iteration (see the stagnation branch below).
		agentLoop: while (stepCount < this._config.maxSteps) {
			if (token.isCancellationRequested) {
				throw new Error('Cancelled');
			}
			// ---- Langfuse: one step observation per ReAct iteration ----
			// Created manually (not via a callback) so the loop's continue/break
			// control flow is untouched, and closed in the `finally` below. The
			// body deliberately keeps its original indentation: re-indenting ~300
			// lines would bury the actual change in whitespace.
			const step = this._tracing.beginStep({
				name: `agent-step-${stepCount}`,
				metadata: { step_index: stepCount },
			});

			try {
			// ---- Inject any /btw hints received during agent execution ----
			let drainedSupersede = false;
			while (this._pendingBtwHints.length > 0) {
				const hint = this._pendingBtwHints.shift()!;
				// A hint means the agent's own reasoning was not good enough to
				// continue unattended — the strongest signal in this evidence base.
				// A supersede is stronger still: the user had to REPLACE the task.
				this._noteSignal(
					hint.supersede ? 'task-superseded' : 'user-intervention',
					hint.text,
					stepCount,
				);
				const btwMsg = createMessage(MessageRole.User, renderBtwInjection(hint));
				// Remember which message this hint became, so `/btw-undo` can remove
				// exactly that message instead of pattern-matching user text.
				if (hint.recordId) {
					const record = this._btwLedger.find(r => r.id === hint.recordId);
					if (record) record.messageId = btwMsg.id;
				}
				if (hint.supersede) {
					// Abandon the old plan and re-anchor on the new instruction, so
					// compaction can no longer summarize the goal back to the old one.
					drainedSupersede = true;
					this._planner.reset();
					this._taskDescription = hint.text;
					this._context.setTaskAnchor(hint.text);
					verificationRounds = 0;
					consecutiveToolOnlySteps = 0;
				}
				// A mid-run instruction can add a completion condition ("修复之后…直到 ci pass").
				// It applies from now on; nothing about it is inferred from the model's prose.
				dodGuard.noteInstruction(hint.text);
				this._context.addMessage(btwMsg);
				this._onDidReceiveMessage.fire(btwMsg);
			}
			// The supersede has been delivered — stop skipping tool calls.
			if (drainedSupersede) {
				this._supersedeRequested = false;
			}

			// ---- Return to the primary model as soon as it recovers ----
			// A background probe (started when the agent fell back) may have found
			// the primary/scenario model healthy while a request was in flight.
			if (this._usingFallback && this._primaryRecovered) {
				this._primaryRecovered = false;
				this._switchBackToPrimary(FALLBACK_RECOVERY_DETAIL);
			}

			// Guard: if agent calls tools repeatedly without producing any text content
			// for too many consecutive steps, it's likely stuck in a loop.
			if (consecutiveToolOnlySteps >= MAX_CONSECUTIVE_TOOL_ONLY_STEPS) {
				const warnMsg = createMessage(
					MessageRole.Assistant,
					`I've been calling tools without producing any analysis for ${consecutiveToolOnlySteps} consecutive steps. I may be stuck in a loop. Let me stop and summarize what I know so far. Please refine your request or check if I'm repeating myself.`,
				);
				this._context.addMessage(warnMsg);
				this._onDidReceiveMessage.fire(warnMsg);
				this._noteSignal('step-limit', `${consecutiveToolOnlySteps} consecutive tool-only steps`, stepCount);
				break;
			}

			// A model switch whose history no longer fits the new model's window
			// (e.g. 保底模型 with a smaller context) must compact before the call.
			await this._context.compactIfNeeded(this._pendingForceCompact);
			this._pendingForceCompact = false;

			let messages = this._context.getContextWindow();

			let response: IAgentMessage;

			// ---- Step tracing: record LLM request metadata ----
			const stepStartTime = Date.now();

			// ---- LLM call with context-overflow recovery ----
			// If the request cannot fit in the model's window (either the provider
			// detects it proactively, or the API rejects it with "maximum context
			// length"), force-compact the conversation history and retry with a
			// smaller window. Each compaction roughly halves the history, so a
			// handful of retries is enough even for very large resumed sessions.
			let llmRequestMeta = { messageCount: 0, estimatedTokens: 0 };
			let overflowRetries = 0;
			const MAX_OVERFLOW_RETRIES = 3;
			// A stale open checklist is re-stated once per reminder interval. The text
			// is computed OUTSIDE the overflow-retry loop so every retry of the same
			// step carries it (a retry is the same step; dropping the reminder from it
			// would make the nudge depend on how many 400s happened to occur).
			const todoReminderText = this._todoReminder.pendingReminder();
			this._llmRequestInFlight = true;
			// The flag must be cleared on EVERY exit, not just success. It gates the
			// recovery probe's switch-back ("a request is in flight, defer to the next
			// loop iteration"), so leaving it set after a throw means the probe keeps
			// deferring to an iteration that will never come — the agent stays on the
			// 保底 model forever, which is the reported "切到保底模型之后就卡住了".
			try {
			for (;;) {
				messages = this._context.getContextWindow();
				// Request-only: the reminder is appended to what the model sees for
				// this call and never enters the context window, so repeating it can
				// not fill the history with reminders (the same reason the checklist
				// itself stays out of the message list).
				if (todoReminderText) {
					messages = [
						...messages,
						createMessage(MessageRole.User, todoReminderText),
					];
				}

				// Check if the current context uses reasoning_content (thinking mode).
				// Reasoning models require special handling:
				//   - Streaming is incompatible because it doesn't capture reasoning_content
				//   - Message filtering is needed to maintain API compatibility
				// Recomputed inside the loop so a fallback provider swap is reflected.
				const hasThinking = messages.some(m => m.role === MessageRole.Assistant && m.reasoningContent);
				const providerSupportsStreaming = this._llmProvider.supportsStreaming?.() ?? true;
				const isReasoningModel = this._llmProvider.supportsReasoning?.() ?? false;

				const tools = this._modeManager.isReadOnly
					? this._toolRegistry.getReadOnlySchemas()
					: this._toolRegistry.listSchemas();

				llmRequestMeta = {
					messageCount: messages.length,
					estimatedTokens: messages.reduce((sum, m) =>
						sum + this._llmProvider.countTokens(m.content)
						+ (m.reasoningContent ? this._llmProvider.countTokens(m.reasoningContent) : 0), 0),
				};

				try {
					// Streaming is only safe when:
					//   1. Streaming is explicitly enabled by user
					//   2. No tools are available (streaming with tools doesn't work well)
					//   3. No reasoning_content in context (would be lost in streaming)
					//   4. Provider claims to support streaming
					const canStream = this._useStreaming
						&& (!tools || tools.length === 0)
						&& !hasThinking
						&& providerSupportsStreaming
						&& !isReasoningModel;

					// ---- Langfuse: one generation per API attempt ----
					// Inside the retry loop on purpose: a timeout→保底模型 retry or a
					// context-overflow retry is a DISTINCT model call and must be
					// visible as its own generation, otherwise a trace would hide why
					// a request was slow or how many attempts it took.
					response = await this._tracing.runGeneration({
						name: canStream ? 'llm-call-stream' : 'llm-call',
						model: this._config.model,
						modelParameters: {
							temperature: this._config.temperature,
							...(this._config.topK && this._config.topK > 0 ? { top_k: this._config.topK } : {}),
							stream: canStream ? 1 : 0,
						},
						input: messages.map(m => AgentLoop._generationMessage(m)),
						startTime: new Date(stepStartTime),
						metadata: {
							attempt: overflowRetries + 1,
							message_count: messages.length,
							estimated_input_tokens: llmRequestMeta.estimatedTokens,
							tool_count: tools.length,
							using_fallback_model: this._usingFallback,
						},
					}, async gen => {
						let out: IAgentMessage;
						if (canStream) {
							const chunks: string[] = [];
							const stream = this._llmProvider.stream(
								messages,
								undefined,
								this._config.temperature,
								this._config.topK,
							);
							for await (const token of stream) {
								chunks.push(token);
								this._onDidStreamToken.fire(token);
							}
							out = createMessage(MessageRole.Assistant, chunks.join(''));
						} else {
							// Use non-streaming complete() which preserves reasoning_content
							out = await this._llmProvider.complete(
								messages,
								tools.length > 0 ? tools : undefined,
								this._config.temperature,
								this._config.topK,
							);
						}
						gen.update({
							output: AgentLoop._generationResult(out),
							usageDetails: AgentLoop._usageDetails(out.usage),
							metadata: { finish_reason: out.toolCalls?.length ? 'tool_calls' : 'stop' },
						});
						return out;
					}, step.ref);
					break;
				} catch (err) {
					// ---- Model fallback (保底模型) on API access timeout / rate limit ----
					// When the active scenario/default model times out OR is throttled
					// (429 / TPM-RPM quota), transparently switch to the configured
					// fallback model and retry the SAME request instead of failing the
					// whole task. Only one fallback attempt is made per request (no
					// ping-pong between models); a background probe then watches the
					// primary model and returns to it as soon as it answers again
					// (for a throttled primary, 429 does not count as recovery).
					const fallbackKind = classifyApiFallback(err);
					if (fallbackKind && this._fallbackProvider && this._fallbackConfig && !this._usingFallback) {
						this._enterFallback(err, this._config, this._llmProvider, fallbackKind);
						// The 保底 model may have a much smaller window than the model
						// that just timed out — compact now instead of burning another
						// (possibly slow) request against an overflowing context.
						if (this._pendingForceCompact) {
							this._pendingForceCompact = false;
							await this._context.compactIfNeeded(true);
						}
						continue;
					}
					if (err instanceof ContextOverflowError && overflowRetries < MAX_OVERFLOW_RETRIES) {
						overflowRetries++;
						this._noteSignal('context-overflow', `retry ${overflowRetries}/${MAX_OVERFLOW_RETRIES}: ${(err as Error).message}`, stepCount);
						console.warn(`[Context Overflow] Conversation history too large — compacting and retrying (${overflowRetries}/${MAX_OVERFLOW_RETRIES}): ${(err as Error).message}`);
						await this._context.compactIfNeeded(true);
						continue;
					}
					throw err;
				}
			}
			} finally {
				// Cleared on success, on a thrown API error, and on cancellation.
				this._llmRequestInFlight = false;
			}

			this._context.addMessage(response);
			this._onDidReceiveMessage.fire(response);

			// The reminder was delivered with this step's request: restart the
			// interval so the model gets one nudge per interval, not one per step.
			if (todoReminderText) this._todoReminder.markDelivered();

			// ---- Step tracing: initialize step record ----
			const stepRecord: IStepRecord = {
				stepIndex: stepCount,
				llmRequest: llmRequestMeta,
				llmResponse: {
					content: response.content,
					toolCalls: response.toolCalls ? response.toolCalls.map(tc => ({ ...tc })) : undefined,
					reasoningContent: response.reasoningContent,
				},
				llmUsage: response.usage,
				toolExecutions: [],
				durationMs: Date.now() - stepStartTime,
				timestamp: stepStartTime,
			};

			// ---- Langfuse: give the step span a meaningful outcome ----
			// Without this the step is an empty box in the trace, and "which step
			// decided to call which tool" is exactly what makes an agent trace
			// readable.
			step.update({
				output: response.toolCalls && response.toolCalls.length > 0
					? { tool_calls: response.toolCalls.map(tc => tc.name) }
					: { final_answer: true },
			});

			// ---- Cross-step reasoning loop ----
			// A thinking model that re-emits the SAME reasoning it produced on the
			// previous step is not thinking: it is continuing its own echoed
			// paragraph (the thinking-mode API requires reasoning_content to be
			// passed back on every assistant message). Observed in
			// session_1797813385597_ds3x31: from step 322 on the reasoning was
			// byte-identical and the same `git log` ran 24 times; the stagnation
			// nudge was read ("I need to stop repeating") and ignored, because the
			// anchor was the model's own reasoning, not the tool result.
			//
			// Dropping that reasoning from the context removes the anchor, and the
			// repeated call is NOT executed again — its result is already above.
			// Fires on the second identical block, long before the 6-repeat
			// stagnation threshold, so the loop is broken at its cause.
			const reasoningNow = response.reasoningContent || '';
			const hasToolCalls = !!response.toolCalls && response.toolCalls.length > 0;
			if ((hasToolCalls || !response.content.trim())
				&& isRepeatedReasoning(lastReasoning, reasoningNow)
				&& reasoningLoopRounds < MAX_REASONING_LOOP_ROUNDS) {
				reasoningLoopRounds++;
				this._noteSignal('reasoning-loop',
					`cross-step repeat: ${reasoningNow.length} chars, ${countRepeatedReasoningLines(reasoningNow)} lines`, stepCount);
				// Remove the anchor: every assistant message whose reasoning repeats
				// this one (the current step included) loses its reasoning_content.
				// The API accepts an empty field, so the history stays valid.
				this._context.dropReasoningContent(m =>
					m.role === MessageRole.Assistant && isRepeatedReasoning(reasoningNow, m.reasoningContent));
				// Answer every tool_call_id of this step without running the call: an
				// unanswered id is a 400 on the next request, and the repeated call
				// cannot produce anything new.
				for (const tc of response.toolCalls ?? []) {
					const skippedMsg = createMessage(MessageRole.Tool,
						'[skipped] your reasoning repeated the previous step verbatim, so this call was not run again — ' +
						'its result is already in the conversation. Take a DIFFERENT action.',
						{ toolCallId: tc.id });
					this._context.addMessage(skippedMsg);
					this._onDidReceiveMessage.fire(skippedMsg);
				}
				const firstCall = response.toolCalls?.[0];
				const repeatedCommand = firstCall
					? `${firstCall.name}(${JSON.stringify(firstCall.arguments).slice(0, 300)})`
					: undefined;
				const loopMsg = createMessage(MessageRole.User,
					renderReasoningLoopNudge(reasoningLoopRounds, MAX_REASONING_LOOP_ROUNDS, repeatedCommand));
				this._context.addMessage(loopMsg);
				this._onDidReceiveMessage.fire(loopMsg);
				this._stepRecords.push(stepRecord);
				stepCount++;
				continue;
			}
			lastReasoning = reasoningNow;

			if (!response.toolCalls || response.toolCalls.length === 0) {
				// No tool calls — agent thinks it's done.
				//
				// Degenerate reasoning loop: a thinking model can repeat the same
				// plan line until it exhausts its whole output budget, producing no
				// answer and no action (observed: hy3 emitting "Hmm — let me find
				// lit. / Let me do it." 1617 times in 98k chars, then answering
				// nothing). Left alone, that gets accepted as the final answer and
				// the user sees a wall of filler plus an empty reply.
				const reasoning = response.reasoningContent || '';
				if (isDegenerateReasoning(reasoning) && reasoningCorrectionRounds < MAX_REASONING_CORRECTION_ROUNDS) {
					reasoningCorrectionRounds++;
					this._noteSignal('reasoning-loop', `${reasoning.length} chars, ${countRepeatedReasoningLines(reasoning)} repeats`, stepCount);
					console.warn(
						`[Reasoning Loop] ${this._config.model} repeated the same reasoning ` +
						`(${reasoning.length} chars, ${countRepeatedReasoningLines(reasoning)} repeats) and produced no ` +
						`answer — discarding that thinking and asking it to act (${reasoningCorrectionRounds}/${MAX_REASONING_CORRECTION_ROUNDS}).`
					);
					// Drop the runaway thinking so it neither bloats the context nor
					// invites the next request to continue the loop.
					this._context.dropReasoningContent(m => m.id === response.id);
					const loopMsg = createMessage(MessageRole.User,
						`[System note] Your previous turn produced NO answer and repeated the same reasoning over and over. ` +
						`Stop repeating yourself. Either take the next concrete action (call a tool) or, if the work is ` +
						`actually finished, reply with your final summary now.`
					);
					this._context.addMessage(loopMsg);
					this._onDidReceiveMessage.fire(loopMsg);
					this._stepRecords.push(stepRecord);
					stepCount++;
					continue;
				}

				// Inject a verification round to make sure it has actually verified.
				// Simple tasks skip this once they have already performed work: the
				// extra LLM round-trips add latency but rarely change the outcome
				// for trivial file operations (mirrors deepseek-harness's
				// latency-sensitive reasoning-effort approach).
				// An empty answer is never accepted — it always gets a retry.
				const hasAnswer = !!response.content.trim();
				// ---- DoD guard: the user's completion condition, checked against evidence ----
				// The generic round below asks the model to grade itself, which is exactly how
				// "已推送并触发 CI，后续需跟进" got accepted as done three times on one Gerrit
				// change while CI had not reached a verdict (see agentDodGuard.ts). This check
				// reads the tool record instead: no terminal verdict → no conclusion.
				//
				// NOT gated on `skipSelfVerification`: that flag skips the generic round for
				// "simple-looking" tasks, and real tasks like "修复之后更新patch并触发ci，直到ci
				// pass" carry none of the COMPLEX_TASK_KEYWORDS — gating here would disable the
				// guard on exactly the runs that walked away from CI.
				if (hasAnswer && !dodHandedOff) {
					const dod = dodGuard.evaluate();
					if (dod && !dod.satisfied) {
						if (!dod.exhausted) {
							dodGuard.countRound();
							this._noteSignal('dod-guard', `${dod.reason} (round ${dod.rounds + 1}/${MAX_DOD_GUARD_ROUNDS})`, stepCount);
							// Persist silently (no path in the message yet): if this session dies
							// mid-wait, the trail already exists. The same path is overwritten on
							// later rounds, so the file never goes stale.
							dodHandoff.record({
								task: this._taskDescription,
								workingDirectory: this._workingDirectory,
								verdict: dod,
								events: dodGuard.evidence,
								model: this._config.model,
							});
							const guardMsg = createMessage(MessageRole.User, renderDodGuardMessage(dod));
							this._context.addMessage(guardMsg);
							this._onDidReceiveMessage.fire(guardMsg);
							this._stepRecords.push(stepRecord);
							stepCount++;
							continue;
						}
						// Guard budget spent. Stop insisting — but hand the work over explicitly
						// instead of letting the run report a completion it cannot prove.
						const handoffPath = dodHandoff.record({
							task: this._taskDescription,
							workingDirectory: this._workingDirectory,
							verdict: dod,
							events: dodGuard.evidence,
							model: this._config.model,
						});
						dodHandedOff = true;
						this._noteSignal('dod-handoff', handoffPath ?? `write failed: ${dod.reason}`, stepCount);
						if (handoffPath) {
							// Display only: adding it to context would invite another answer turn.
							this._onDidReceiveMessage.fire(createMessage(MessageRole.Assistant, renderHandoffNotice(handoffPath, dod)));
						}
					}
				}
				// ---- Async wait guard: never conclude while the target is still running ----
				// Evidence-only: the last status observation said "running". Nothing about that
				// observation says the target finished or died, so the completion cannot be
				// verified. Bounded, and cleared the moment a terminal verdict arrives (or a new
				// push makes the old observation stale) — see latestPendingWait().
				if (hasAnswer && asyncWaitRounds < MAX_ASYNC_WAIT_ROUNDS) {
					const pending = latestPendingWait(dodGuard.evidence);
					if (pending) {
						asyncWaitRounds++;
						this._noteSignal('async-wait-guard', `${asyncWaitRounds}/${MAX_ASYNC_WAIT_ROUNDS} step ${pending.step} ${pending.tool}`, stepCount);
						const waitMsg = createMessage(MessageRole.User, renderPendingWaitMessage(pending, asyncWaitRounds, MAX_ASYNC_WAIT_ROUNDS));
						this._context.addMessage(waitMsg);
						this._onDidReceiveMessage.fire(waitMsg);
						this._stepRecords.push(stepRecord);
						stepCount++;
						continue;
					}
				}
				// ---- Promise guard: an answer that only PLANS the next step ----
				// "我打算继续做的（无需你确认就往下走）" + no tool call = the turn ended with
				// the plan unexecuted and the host printed "Task completed". The generic round
				// below cannot catch it: it is skipped for tasks without COMPLEX_TASK_KEYWORDS,
				// which is exactly the shape of the run that exposed this
				// (task_1796866733827_7w2fh7). See agentPromiseGuard.ts.
				//
				// Agent mode only: Ask is read-only Q&A (describing future work there is
				// legitimate), and Plan mode never reaches this loop — run() generates the
				// plan and _executePlanCore flips the mode to Agent first.
				if (hasAnswer && this._modeManager.currentMode === AgentMode.Agent) {
					const pending = detectPendingCommitment(response.content);
					if (pending && promiseRounds < MAX_PROMISE_ROUNDS) {
						promiseRounds++;
						this._noteSignal('promise-guard', `${promiseRounds}/${MAX_PROMISE_ROUNDS} ${pending.phrase}`, stepCount);
						const continueMsg = createMessage(MessageRole.User, renderContinueMessage(pending, promiseRounds));
						this._context.addMessage(continueMsg);
						this._onDidReceiveMessage.fire(continueMsg);
						this._stepRecords.push(stepRecord);
						stepCount++;
						continue;
					}
				}
				const shouldVerify = !hasAnswer || !(skipSelfVerification && hasExecutedTool);
				// The per-conclusion budget is only refreshed by a step that did
				// something NEW. Re-running an identical check (same call, same
				// result) must not buy another verification round, or the run
				// ping-pongs forever — see agentProgressGuard.ts.
				//
				// A run that executed no tool at all gets ONE round (see
				// MAX_NO_TOOL_VERIFICATION_ROUNDS): there is no work to verify, and
				// the second round can only repeat the first one's question. An
				// empty answer keeps the full budget — that is a missing answer,
				// not a no-work run.
				const verificationBudget = (hasAnswer && !hasExecutedTool)
					? MAX_NO_TOOL_VERIFICATION_ROUNDS
					: MAX_VERIFICATION_ROUNDS;
				const budgetExhausted = verificationRounds >= verificationBudget;
				const hardCapReached = totalVerificationRounds >= MAX_TOTAL_VERIFICATION_ROUNDS;
				if (shouldVerify && !budgetExhausted && !hardCapReached) {
					verificationRounds++;
					totalVerificationRounds++;
					this._noteSignal('verification-round', `round ${verificationRounds}/${verificationBudget} (run total ${totalVerificationRounds}/${MAX_TOTAL_VERIFICATION_ROUNDS})`, stepCount);
					const verifyMsg = createMessage(MessageRole.User,
						`[System verification round ${verificationRounds}/${verificationBudget}]\n` +
						`Before concluding, please verify: (1) Have you run tests or build to confirm correctness? ` +
						`(2) Are there any errors or warnings? (3) Is every subtask fully completed? ` +
						`(4) If you triggered any async task (CI, pipeline, deploy, container), have you used the poll tool to verify it completed? ` +
						`If anything is incomplete, still running, or unverified, continue working (use poll if waiting). ` +
						`Otherwise, provide your final summary.`
					);
					this._context.addMessage(verifyMsg);
					this._onDidReceiveMessage.fire(verifyMsg);
					this._stepRecords.push(stepRecord);
					stepCount++;
					continue;
				}
				// Verification budget exhausted — accept the conclusion.
				if (hardCapReached) {
					this._noteSignal('verification-cap', `run total ${totalVerificationRounds} rounds reached`, stepCount);
				}
				this._contextHistoryForContinue = [...this._context.messages];
				consecutiveToolOnlySteps = 0;
				verificationRounds = 0;
				this._stepRecords.push(stepRecord);
				break;
			}

			// Agent is taking action. Refresh the per-conclusion verification budget
			// ONLY when this step did something new: an identical repeat of the
			// previous call is not progress and must not re-arm the budget.
			if (progress.madeProgress) {
				verificationRounds = 0;
			}

			// Track whether this step produced any analysis.
			// Reasoning models (thinking mode) put their analysis in reasoningContent
			// while content stays empty during tool-calling steps. Treat either as
			// evidence of progress so we don't false-positive on loop detection.
			const hasAnalysis =
				(response.content && response.content.trim().length > 0) ||
				(response.reasoningContent && response.reasoningContent.trim().length > 0);
			if (!hasAnalysis) {
				consecutiveToolOnlySteps++;
			} else {
				consecutiveToolOnlySteps = 0;
			}

			for (const toolCall of response.toolCalls) {
				if (token.isCancellationRequested) {
					throw new Error('Cancelled');
				}

				// A /btw that superseded the task may have arrived while these tool
				// calls were already planned. They belong to the abandoned plan:
				// skip them — but still answer every tool_call_id, because an
				// assistant `tool_calls` message with an unanswered id is rejected
				// by the API on the next request.
				if (this._supersedeRequested) {
					const skippedMsg = createMessage(MessageRole.Tool,
						'[skipped] the user superseded this task via /btw before this tool call ran',
						{ toolCallId: toolCall.id });
					this._context.addMessage(skippedMsg);
					this._onDidReceiveMessage.fire(skippedMsg);
					continue;
				}

				hasExecutedTool = true;
				const toolExecStart = Date.now();
				// ---- Langfuse: one tool observation per tool call ----
				// Typed `tool` (the most specific type) and parented to this step,
				// so the Agent Graph shows the call the model asked for. A failed
				// call is recorded at ERROR level instead of breaking the trace.
				const result = await this._tracing.runTool({
					name: toolCall.name,
					input: toolCall.arguments,
					metadata: { tool_call_id: toolCall.id, step_index: stepCount },
				}, async toolObs => {
					const toolResult = await this._executeTool(toolCall.id, toolCall.name, toolCall.arguments);
					toolObs.update({
						output: toolResult.success
							? toolResult.output
							: (toolResult.error || toolResult.output),
						level: toolResult.success ? 'DEFAULT' : 'ERROR',
						statusMessage: toolResult.success ? undefined : toolResult.error,
					});
					return toolResult;
				}, step.ref);
				const toolExecDuration = Date.now() - toolExecStart;

				// ---- Step tracing: record tool execution ----
				const execRecord: IToolExecutionRecord = {
					toolCallId: toolCall.id,
					toolName: toolCall.name,
					arguments: { ...toolCall.arguments },
					result: result.output || result.error || '',
					success: result.success,
					error: result.error,
					durationMs: toolExecDuration,
					timestamp: toolExecStart,
				};
				stepRecord.toolExecutions.push(execRecord);

				// ---- DoD guard evidence ----
				// Feed what actually ran and what it returned. Trigger/status detection and
				// verdict classification live in agentDodGuard.ts (pure, unit-tested).
				dodGuard.noteToolResult(
					stepCount,
					toolCall.name,
					toolCall.arguments,
					result.output || result.error || '',
					result.success,
				);

				// Surface the file mutation to the human BEFORE the model-facing
				// message goes out, so the diff card lands under the tool call it
				// belongs to (and even when the rest of the run is later cancelled).
				if (result.diff) {
					this._onDidReceiveToolDiff.fire(result.diff);
				}

				// The checklist is host state, not conversation: fire it so the terminal can
				// render progress without polluting the context.
				if (toolCall.name === 'todo_write') {
					if (!this._todoList.isEmpty) {
						this._onDidUpdateTodos.fire(this._todoList.items);
					}
					// Every successful write re-anchors the reminder schedule, including
					// `todos: []` — which is how the model says "tracking adds no value
					// here", and must therefore stop the reminders. A REJECTED write
					// (invalid list) leaves both the list and the schedule untouched.
					if (result.success) {
						this._todoReminder.onTodoWrite(this._todoList.items);
					}
				}

				// Truncate large tool results to prevent context overflow
				const truncatedResult = this._truncateToolResult(result);

				const resultMsg = createToolResultMessage(truncatedResult);
				this._context.addMessage(resultMsg);
				this._onDidReceiveMessage.fire(resultMsg);

				// ---- Stagnation guard ----
				// "Same action, same result" means nothing was learned. Repeating it
				// is pure waste: the logs show one command re-run 451x, 308x and 98x
				// in single tasks. `consecutiveToolOnlySteps` never caught these
				// because the model DID emit text between the repeats.
				//
				// A repeat is a MODEL failure, not a reason to abandon the task. This
				// branch used to `return` on the first verdict, which is how
				// session_1797813385597_ds3x31 ended with nothing delivered: the model
				// re-ran `git diff --stat && git diff | head -200` six times and the run
				// stopped before the patch was pushed to Gerrit / CI triggered. Now the
				// model is NUDGED to change approach and the run keeps going; it may
				// only stop once the nudge budget is spent, and then it asks the user
				// to pick a path instead of silently walking away.
				const verdict = progress.record(toolCall.name, toolCall.arguments, execRecord.result);
				if (verdict.stagnant) {
					this._noteSignal('stagnation', `${toolCall.name} x${verdict.streak} with identical result`, stepCount);
					// Every tool_call_id in this response must still be answered, or the
					// API rejects the next request (same reason as the /btw skip above).
					const rest = response.toolCalls.slice(response.toolCalls.indexOf(toolCall) + 1);
					for (const skipped of rest) {
						const skippedMsg = createMessage(MessageRole.Tool,
							'[skipped] the previous call repeated an identical action; change approach before retrying',
							{ toolCallId: skipped.id });
						this._context.addMessage(skippedMsg);
						this._onDidReceiveMessage.fire(skippedMsg);
					}
					if (stagnationNudges < MAX_STAGNATION_NUDGES) {
						stagnationNudges++;
						const nudgeMsg = createMessage(MessageRole.User,
							stagnationNudgeMessage(verdict.streak, toolCall.name, stagnationNudges, MAX_STAGNATION_NUDGES));
						this._context.addMessage(nudgeMsg);
						this._onDidReceiveMessage.fire(nudgeMsg);
						// Fresh window: the model gets STAGNATION_MIN_REPEATS new calls
						// before the guard fires again, so one nudge is not consumed by
						// the very next repeat.
						progress.reset();
						this._stepRecords.push(stepRecord);
						stepCount++;
						continue agentLoop;
					}
					const stuckMsg = createMessage(MessageRole.Assistant, stagnationMessage(verdict.streak, toolCall.name));
					this._context.addMessage(stuckMsg);
					this._onDidReceiveMessage.fire(stuckMsg);
					this._contextHistoryForContinue = [...this._context.messages];
					this._stepRecords.push(stepRecord);
					stepCount++;
					return;
				}
			}

			this._stepRecords.push(stepRecord);
			// One completed model step. Counted only for steps that ran to the end of
			// the iteration: the guard `return` above ends the run, so its step never
			// needs a reminder.
			this._todoReminder.onAssistantStep();
			stepCount++;
			} finally {
				// Close this iteration's step span (idempotent; a no-op when
				// tracing is disabled). `continue`/`break` still run it.
				step.end();
			}
		}

		if (stepCount >= this._config.maxSteps) {
			// Save context so "continue" can resume without breaking reasoning_content requirements
			this._contextHistoryForContinue = [...this._context.messages];

			const limitMsg = createMessage(
				MessageRole.Assistant,
				`Reached the step limit (${this._config.maxSteps}). Type "continue" to proceed.`,
			);
			// Only fire event for display; do NOT add to context history
			// to avoid breaking reasoning_content requirements on re-entry
			this._onDidReceiveMessage.fire(limitMsg);
		}
	}

	/**
	 * Retain oversized tool results (head + tail) so they cannot overflow the
	 * context window.
	 *
	 * Large outputs (build logs, file reads, search results) can overflow the LLM
	 * context window, especially for reasoning models. A head-only cut — what this
	 * used to do — keeps the LEAST useful part of the outputs that matter most: a
	 * pytest assertion and its summary, a compiler diagnostic, and `npm test`'s
	 * pass/fail line all live in the last lines. `retainResult` keeps the ordered
	 * head AND tail with an exact omission notice in between.
	 *
	 * `diff` is dropped here on purpose: it is a display payload, and rendering it
	 * is the host's decision (already taken before this point). Keeping it would
	 * carry a pre-rendered card through the context-window path for no benefit.
	 */
	private _truncateToolResult(result: IToolResult): IToolResult {
		const plain = {
			toolCallId: result.toolCallId,
			success: result.success,
			output: result.output,
			error: result.error,
		};
		if (!result.output) return plain;
		const retained = retainResult(result.output);
		if (!retained.truncated) return plain;
		return { ...plain, output: retained.text };
	}

	/**
	 * Shape one conversation message for a generation's `input`.
	 *
	 * Only the fields that make the trace readable are kept, and reasoning is
	 * included (a thinking model's decisions are unexplainable without it) while
	 * the tracing module bounds/redacts every string.
	 */
	private static _generationMessage(m: IAgentMessage): Record<string, unknown> {
		const out: Record<string, unknown> = { role: m.role, content: m.content };
		if (m.toolCalls && m.toolCalls.length > 0) {
			out.tool_calls = m.toolCalls.map(tc => ({ id: tc.id, name: tc.name, arguments: tc.arguments }));
		}
		if (m.toolCallId) out.tool_call_id = m.toolCallId;
		if (m.reasoningContent) out.reasoning_content = m.reasoningContent;
		return out;
	}

	/** Shape the assistant reply for a generation's `output`. */
	private static _generationResult(m: IAgentMessage): Record<string, unknown> {
		const out: Record<string, unknown> = { role: m.role, content: m.content };
		if (m.toolCalls && m.toolCalls.length > 0) {
			out.tool_calls = m.toolCalls.map(tc => ({ id: tc.id, name: tc.name, arguments: tc.arguments }));
		}
		if (m.reasoningContent) out.reasoning_content = m.reasoningContent;
		return out;
	}

	/**
	 * Provider-normalized token usage → Langfuse `usageDetails`.
	 *
	 * Setting input/output (not just total) is what lets Langfuse compute cost
	 * per model and expose cache hit rates; omitted when the provider reported
	 * no usage at all, so a trace never shows a fake `0` token count.
	 */
	private static _usageDetails(usage?: ILlmUsage): Record<string, number> | undefined {
		if (!usage) return undefined;
		const details: Record<string, number> = {
			input: usage.promptTokens,
			output: usage.completionTokens,
			total: usage.totalTokens,
		};
		if (usage.cachedTokens) details.cached = usage.cachedTokens;
		if (usage.cacheCreationTokens) details.cache_creation = usage.cacheCreationTokens;
		return details;
	}

	/**
	 * Resolve relative `path` / `cwd` tool arguments against the working directory.
	 *
	 * The system prompt promises "All relative paths are relative to this
	 * directory", but `URI.file()` / `spawn()` resolve against `process.cwd()`.
	 * When the working directory is a per-run workspace clone those two differ,
	 * and a relative path silently escaped the workspace into the launch repo.
	 * Absolute paths, `~`-prefixed paths (the shell expands those) and empty
	 * values are left untouched.
	 */
	private _resolveRelativeArgs(args: Record<string, unknown>): Record<string, unknown> {
		const root = this._workingDirectory;
		if (!root) return args;
		let out: Record<string, unknown> | undefined;
		for (const key of ['path', 'cwd']) {
			const value = args[key];
			if (typeof value !== 'string' || !value || value.startsWith('~') || isAbsolute(value)) continue;
			if (!out) out = { ...args };
			out[key] = resolvePath(root, value);
		}
		return out || args;
	}

	private async _executeTool(
		toolCallId: string,
		toolName: string,
		args: Record<string, unknown>,
	): Promise<IToolResult> {
		const tool = this._toolRegistry.get(toolName);

		if (!tool) {
			// The model called something that does not exist — either its schema
			// list is missing the tool, or the name drifted between steps.
			this._noteSignal('unknown-tool', toolName);
			return {
				toolCallId,
				success: false,
				output: '',
				error: `Unknown tool: ${toolName}`,
			};
		}

		// Relative paths are documented as "relative to the working directory", but
		// the file tools resolve them with `path.resolve()` — i.e. against
		// `process.cwd()`. In the CLI the working directory is the per-run
		// WORKSPACE clone, so a relative `path`/`cwd` from the model used to land
		// in the launch repo instead of the workspace (observed: `write_file
		// src/a.txt` edited the repo the user launched in). Resolve them here,
		// once, for every tool that takes a path.
		args = this._resolveRelativeArgs(args);

		const writingTools = ['write_file', 'edit_file'];
		if (writingTools.includes(toolName) && args.path) {
			const checkpointId = this._checkpointManager.createCheckpoint(
				`Before ${toolName} on ${args.path}`,
			);
			await this._checkpointManager.snapshotFile(checkpointId, args.path as string);
		}

		// Create an AbortController for this tool execution so /btw cancel can interrupt it.
		const controller = new AbortController();
		this._currentToolController = controller;

		try {
			// If the cancellation token is already set, check it before starting
			if (controller.signal.aborted) {
				return {
					toolCallId,
					success: false,
					output: '',
					error: 'Tool execution cancelled by user intervention (/btw)',
				};
			}

			// If the tool specifies its own timeout, respect it; otherwise use stepTimeout.
			// An explicit `timeout` argument wins over the tool's declared budget.
			const effectiveTimeout =
				(args.timeout as number) || tool.timeoutFor(args, this._config) || this._config.stepTimeout;
			const result = await Promise.race([
				tool.execute({ ...args, _toolCallId: toolCallId, _timeoutMs: effectiveTimeout }, controller.signal),
				this._timeout(effectiveTimeout, toolCallId),
			]);
			return result;
		} catch (err) {
			// Check if this was an abort (cancellation)
			if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
				return {
					toolCallId,
					success: false,
					output: '',
					error: 'Tool execution cancelled by user intervention (/btw)',
				};
			}
			return {
				toolCallId,
				success: false,
				output: '',
				error: `Tool execution error: ${(err as Error).message}`,
			};
		} finally {
			// Clear the controller reference
			if (this._currentToolController === controller) {
				this._currentToolController = undefined;
			}
		}
	}

	private _timeout(ms: number, toolCallId: string): Promise<IToolResult> {
		return new Promise((_, reject) => {
			setTimeout(() => reject(new Error(`Tool execution timed out after ${ms}ms`)), ms);
		});
	}

	/**
	 * Detect complex tasks by keyword matching. When a complex task is detected,
	 * the agent injects extra deep thinking instructions before starting the loop.
	 */
	private _isComplexTask(message: string): boolean {
		const lower = message.toLowerCase();
		return COMPLEX_TASK_KEYWORDS.some(kw => lower.includes(kw.toLowerCase()));
	}

	dispose(): void {
		this.cancel();
		this._stopRecoveryProbe();
		this._onDidReceiveMessage.dispose();
		this._onDidStreamToken.dispose();
		this._onDidComplete.dispose();
		this._onDidError.dispose();
		this._onDidSwitchModel.dispose();
		this._planner.dispose();
		this._modeManager.dispose();
	}
}