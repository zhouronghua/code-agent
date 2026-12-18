/*---------------------------------------------------------------------------------------------
 *  poll tool - Poll a command with exponential backoff until a condition is met.
 *
 *  Essential for waiting on async external tasks:
 *    - CI pipeline completion
 *    - Container/VM readiness
 *    - Background job status
 *    - File system events (file appears, content matches)
 *
 *  Uses exponential backoff: delay doubles each attempt (1s → 2s → 4s → ... → max_delay)
 *  This prevents hammering the service while providing responsive detection.
 *--------------------------------------------------------------------------------------------*/

import { ITerminalService } from 'vs/workbench/contrib/terminal/browser/terminal';
import { IAgentConfig, IToolResult } from 'vs/workbench/services/agent/common/agentModels';
import { AgentTool } from '../agentTools';

/** Terminal create/dispose overhead per attempt, which the loop itself does not measure. */
const POLL_ATTEMPT_OVERHEAD_MS = 1000;

/**
 * Head-room kept between the poll's own deadline and the harness timeout that
 * races it. The harness clock starts slightly before `execute()` does, so the
 * poll has to give up a little early in order to be the one that reports the
 * outcome — otherwise the race rejects and every attempt already made is lost.
 */
const POLL_DEADLINE_MARGIN_MIN_MS = 250;
const POLL_DEADLINE_MARGIN_RATIO = 0.05;
const POLL_DEADLINE_MARGIN_MAX_MS = 30000;

/**
 * How much of the call budget the poll leaves to the harness. Never more than
 * half the budget, so a small budget still gets to run at least one attempt.
 */
export function pollDeadlineMarginMs(budgetMs: number): number {
	return Math.min(
		Math.max(POLL_DEADLINE_MARGIN_MIN_MS, budgetMs * POLL_DEADLINE_MARGIN_RATIO),
		POLL_DEADLINE_MARGIN_MAX_MS,
		budgetMs / 2,
	);
}

/** Default first wait (s) — the ladder starts at 1 minute. */
const DEFAULT_INITIAL_DELAY_S = 60;
/** Default cap on the ladder (s): exactly 32 minutes, so the ladder is 1/2/4/8/16/32. */
const DEFAULT_MAX_DELAY_S = 1920;

/**
 * The wait between attempts, in seconds: `initial, 2×initial, 4×initial, …` capped
 * at `max_delay`.
 *
 * WHY THIS IS A SEPARATE EXPORT. The tool always claimed exponential backoff, but
 * every poll call in the task logs passed `max_delay == initial_delay` (180/180,
 * 300/300, 60/60, … — 100% of ~1500 recorded calls), so the real behaviour was a
 * FIXED interval and the promised 1→2→4→8→16→32 ladder never happened once. A
 * `max_delay` at or below `initial_delay` therefore no longer means "flat": it
 * means "no cap given", and the ladder grows to the default ceiling instead.
 */
export function pollDelaySequence(
	args: Record<string, unknown>,
	count: number,
): number[] {
	const initial = positiveOr((args.initial_delay as number), DEFAULT_INITIAL_DELAY_S);
	const requestedMax = positiveOr((args.max_delay as number), DEFAULT_MAX_DELAY_S);
	// A cap that cannot express growth is not a cap: fall back to the default ladder
	// ceiling (32 min), so doubling survives instead of silently going flat.
	const cap = requestedMax <= initial
		? Math.max(DEFAULT_MAX_DELAY_S, initial)
		: requestedMax;
	const out: number[] = [];
	for (let i = 0; i < count; i++) {
		out.push(Math.min(initial * Math.pow(2, i), cap));
	}
	return out;
}

/** True when the caller passed a max_delay that would have flattened the ladder. */
export function isFlatteningMaxDelay(args: Record<string, unknown>): boolean {
	const initial = positiveOr((args.initial_delay as number), DEFAULT_INITIAL_DELAY_S);
	const requestedMax = positiveOr((args.max_delay as number), DEFAULT_MAX_DELAY_S);
	return requestedMax <= initial;
}

function positiveOr(value: unknown, fallback: number): number {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Worst-case wall clock (ms) one poll call with these arguments can occupy its caller.
 *
 * Mirrors `execute()` exactly: every attempt may burn its full `command_timeout`,
 * and every attempt but the last may sleep its backoff delay. Keeping this in sync
 * with the loop is what stops the harness timeout from cutting the last attempt off
 * mid-flight.
 */
export function pollBudgetMs(args: Record<string, unknown>): number {
	const maxAttempts = Math.max(1, (args.max_attempts as number) || 30);
	const commandTimeout = (args.command_timeout as number) || 30000;
	const delays = pollDelaySequence(args, Math.max(0, maxAttempts - 1));

	let total = maxAttempts * POLL_ATTEMPT_OVERHEAD_MS;
	for (let i = 0; i < maxAttempts; i++) {
		total += commandTimeout;
		if (i < delays.length) total += delays[i] * 1000;
	}
	return total;
}

export class PollTool extends AgentTool {
	readonly name = 'poll';
	readonly description =
		`Poll a shell command until a success condition is met. ` +
		`Use for waiting on async external tasks: CI pipelines, containers, background jobs, file readiness. ` +
		`The check command should exit 0 for success, or match success_pattern for text-based success. ` +
		`The wait DOUBLES between attempts — 1, 2, 4, 8, 16, 32 minutes with the defaults — so a long wait ` +
		`costs few checks instead of hammering the service. Pass only \`initial_delay\` (seconds, default 60); ` +
		`\`max_delay\` is an optional ceiling on the doubling (default 1800s = 32 min), NOT the interval. ` +
		`Example: poll(command="curl -s http://svc/status", success_pattern="READY", initial_delay=60, max_attempts=12)`;
	readonly parameters = {
		type: 'object',
		properties: {
			command: {
				type: 'string',
				description:
					'Shell command to run for each poll attempt. ' +
					'Exit code 0 = success (unless success_pattern is set). ' +
					'Output is captured and checked against success_pattern if provided.',
			},
			success_pattern: {
				type: 'string',
				description:
					'Optional regex pattern. If set, the command is considered successful ' +
					'when its stdout matches this pattern (regardless of exit code). ' +
					'If not set, exit code 0 = success.',
			},
			max_attempts: {
				type: 'number',
				description: 'Maximum number of poll attempts before giving up. Default: 30.',
			},
			initial_delay: {
				type: 'number',
				description: 'Seconds before the FIRST retry (default: 60). The wait then doubles: ' +
					'60 → 120 → 240 → 480 → 960 → 1800…',
			},
			max_delay: {
				type: 'number',
				description: 'Optional CEILING on the doubling interval in seconds (default: 1920 = 32 min). ' +
					'Do NOT set it equal to initial_delay — that would flatten the ladder into a ' +
					'fixed interval; leave it out unless you need a smaller/larger ceiling.',
			},
			cwd: {
				type: 'string',
				description: 'Working directory for the command. Defaults to workspace root.',
			},
			command_timeout: {
				type: 'number',
				description: 'Per-attempt command timeout in milliseconds. Default: 30000 (30s).',
			},
		},
		required: ['command'],
	};

	constructor(
		private readonly _terminalService: ITerminalService,
		private readonly _defaultCwd: string,
	) {
		super();
	}

	/**
	 * A poll is a deliberate wait: the generic step timeout (60s in the shipped
	 * config) is shorter than any real CI wait, so being killed by it is a
	 * guaranteed failure rather than a safety net. Declare the loop's own
	 * worst case instead — never shorter than the step timeout, never longer than
	 * the poll ceiling (`pollMaxTotalMs`, 30 min by default).
	 *
	 * The ceiling used to be `max(stepTimeout, taskTimeout)` = 10 min, which is what
	 * turned any real CI wait into "poll budget exhausted after 2 attempt(s)": a
	 * poll asking `max_attempts=3, initial_delay=290` needs 580s of sleep alone, so
	 * a 10-min call could never honour it. Polling is the one tool whose entire job
	 * is waiting, so it gets a ceiling of its own.
	 */
	override timeoutFor(args: Record<string, unknown>, config: IAgentConfig): number {
		// Hand-built configs (tests, embedders, older callers) may not carry
		// pollMaxTotalMs; fall back to the old ceiling instead of computing NaN.
		const pollCeiling = Number.isFinite(config.pollMaxTotalMs) && config.pollMaxTotalMs > 0
			? config.pollMaxTotalMs
			: config.taskTimeout;
		const outerBound = Math.max(config.stepTimeout, config.taskTimeout, pollCeiling);
		return Math.min(Math.max(pollBudgetMs(args), config.stepTimeout), outerBound);
	}

	async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<IToolResult> {
		const toolCallId = args._toolCallId as string || '';
		const command = args.command as string;
		const successPattern = args.success_pattern as string | undefined;
		const maxAttempts = (args.max_attempts as number) || 30;
		// One source of truth for the wait ladder (1, 2, 4, 8, 16, 32 min by default).
		const delays = pollDelaySequence(args, Math.max(0, maxAttempts - 1));
		const cwd = (args.cwd as string) || this._defaultCwd;
		const commandTimeout = (args.command_timeout as number) || 30000;

		// The harness races this call against the same budget `timeoutFor()`
		// declared. When the requested poll budget is larger than the agent's task
		// budget the harness clamps it, and losing that race throws away every
		// attempt already made (the "Tool execution timed out after 600000ms"
		// signature). Keep our own deadline just inside it so the poll reports
		// what it saw instead of being killed silently.
		const budgetMs = (args._timeoutMs as number) || 0;
		const startedAt = Date.now();
		const deadline = budgetMs > 0
			? startedAt + Math.max(0, budgetMs - pollDeadlineMarginMs(budgetMs))
			: Number.POSITIVE_INFINITY;

		if (maxAttempts < 1) {
			return this.failure(toolCallId, 'max_attempts must be >= 1');
		}

		// Check if already aborted
		if (signal?.aborted) {
			return this.failure(toolCallId, 'Tool execution cancelled by user');
		}

		const allOutputs: string[] = [];

		// Teach the ladder when the caller almost flattened it. 100% of the recorded
		// poll calls passed max_delay <= initial_delay (180/180, 300/300, 60/60…), so
		// the advertised 1/2/4/8/16/32 minute growth never once happened in practice.
		if (isFlatteningMaxDelay(args) && delays.length > 1) {
			allOutputs.push(
				`ℹ️ max_delay (${String(args.max_delay)}s) ≤ initial_delay (${String(args.initial_delay)}s) would make the ` +
				`interval FIXED; using the doubling ladder instead: ${delays.slice(0, 5).join('s, ')}s… ` +
				`(omit max_delay to get 60/120/240/480/960/1800s).`
			);
		}

		for (let attempt = 0; attempt < maxAttempts; attempt++) {
			// Check for abort signal before each attempt
			if (signal?.aborted) {
				allOutputs.push('⏹️ Poll cancelled by user');
				return this.failure(toolCallId, allOutputs.join('\n\n'));
			}

			// Out of budget: report the attempts we have rather than let the
			// harness timeout reject the whole call with no output at all.
			//
			// This is NOT a failure of the query: every attempt that ran answered
			// "not yet". Saying "❌ Stopped" made the model read it as an error and
			// write its final summary while the pipeline was still building (seen on
			// kurama 377036: "poll budget exhausted after 2 attempt(s)" immediately
			// followed by 最终交付总结). So it is reported as a pending observation
			// with an explicit next step, and the marker lets the agent loop refuse a
			// conclusion while the target has neither finished nor died.
			//
			// The result flag has to agree with that text: returning `failure()` here
			// recorded 132 of these as failed tool executions in the 14-day task logs
			// (the largest poll failure group) and painted them ERROR in the UI and in
			// the trace, while the output itself said "NOT a failure". The DoD guard
			// reads poll results through `isPoll`, not through `success`, so the
			// pending-wait refusal is unaffected.
			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0) {
				const waited = Math.round((Date.now() - startedAt) / 1000);
				allOutputs.push(
					`⏳ Still running — NOT a failure, just the end of this call's wait budget.\n` +
					`No attempt saw the target finish or die: ${attempt} attempt(s) in ~${waited}s ` +
					`(this call was capped at ${Math.round(budgetMs / 1000)}s; the requested poll budget ` +
					`was ${Math.round(pollBudgetMs(args) / 1000)}s).\n` +
					`poll_budget_exhausted: call poll again to keep waiting — nothing here says the ` +
					`target terminated. Wait ladder used: ${delays.slice(0, 6).join('s, ')}s… ` +
					`(1/2/4/8/16/32 min). Raise \`max_attempts\` for more checks, or raise \`initial_delay\` ` +
					`to shift the whole ladder later.`
				);
				return this.success(toolCallId, allOutputs.join('\n\n'));
			}

			// Run the check command, never past the deadline
			const output = await this._runCheck(command, cwd, Math.min(commandTimeout, remainingMs));
			const exitCode = output.exitCode;

			allOutputs.push(
				`[Attempt ${attempt + 1}/${maxAttempts}] (exit=${exitCode})\n${output.stdout}`
			);

			// Check success condition
			if (successPattern) {
				try {
					const regex = new RegExp(successPattern);
					if (regex.test(output.stdout)) {
						allOutputs.push(`✅ Success: output matched pattern "${successPattern}"`);
						return this.success(toolCallId, allOutputs.join('\n\n'));
					}
				} catch (err) {
					return this.failure(toolCallId,
						`Invalid regex pattern "${successPattern}": ${(err as Error).message}`
					);
				}
			} else if (exitCode === 0) {
				allOutputs.push(`✅ Success: command exited with code 0`);
				return this.success(toolCallId, allOutputs.join('\n\n'));
			}

			// Not yet succeeded — calculate backoff delay
			if (attempt < maxAttempts - 1) {
				// Check abort before sleeping
				if (signal?.aborted) {
					allOutputs.push('⏹️ Poll cancelled by user');
					return this.failure(toolCallId, allOutputs.join('\n\n'));
				}

				// Doubling wait: initial, 2×initial, 4×initial, … capped by max_delay.
				const delay = delays[attempt] ?? delays[delays.length - 1] ?? 60;
				const delayMs = delay * 1000;
				const nextLabel = delay >= 60
					? `${Math.round(delay / 60 * 10) / 10}min`
					: `${delay}s`;

				allOutputs.push(
					`⏳ Waiting ${nextLabel} (${delay}s) before next poll (attempt ${attempt + 2}/${maxAttempts}; ` +
					`ladder ${delays.slice(0, 6).join('/')}s)…`
				);

				// Never sleep past the deadline: wake up and let the top-of-loop
				// check report the budget as exhausted.
				await this._sleep(Math.min(delayMs, Math.max(0, deadline - Date.now())), signal);
			}
		}

		// All attempts exhausted
		allOutputs.push(
			`❌ Failed: condition not met after ${maxAttempts} attempts ` +
			`(total wait ~${delays.reduce((a, b) => a + b, 0)}s)`
		);
		return this.failure(toolCallId, allOutputs.join('\n\n'));
	}

	private async _runCheck(
		command: string,
		cwd: string,
		timeout: number,
	): Promise<{ stdout: string; exitCode: number | null }> {
		return new Promise<{ stdout: string; exitCode: number | null }>((resolve) => {
			const chunks: string[] = [];
			let settled = false;
			let exitCode: number | null = null;

			const instance = this._terminalService.createTerminal({
				config: {
					name: 'Agent Poll Check',
					cwd,
					isFeatureTerminal: true,
				},
			});

			const cleanup = () => {
				clearTimeout(timer);
				dataDisposable.dispose();
				exitDisposable.dispose();
				instance.dispose();
			};

			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					cleanup();
					resolve({
						stdout: chunks.join('').trim(),
						exitCode: exitCode ?? -1,
					});
				}
			}, timeout);

			const dataDisposable = instance.onData(data => {
				chunks.push(data);
			});

			const exitDisposable = instance.onExit(code => {
				if (!settled) {
					settled = true;
					exitCode = code?.code ?? null;
					cleanup();
					clearTimeout(timer);
					resolve({
						stdout: chunks.join('').trim(),
						exitCode: exitCode ?? null,
					});
				}
			});

			instance.sendText(command, true);
		});
	}

	private _sleep(ms: number, signal?: AbortSignal): Promise<void> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(resolve, ms);
			if (signal) {
				const onAbort = () => {
					clearTimeout(timer);
					reject(new DOMException('Aborted', 'AbortError'));
				};
				if (signal.aborted) {
					clearTimeout(timer);
					reject(new DOMException('Aborted', 'AbortError'));
					return;
				}
				signal.addEventListener('abort', onAbort, { once: true });
			}
		});
	}

}
