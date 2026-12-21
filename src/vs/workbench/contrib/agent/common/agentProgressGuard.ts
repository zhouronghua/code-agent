/*---------------------------------------------------------------------------------------------
 *  Agent Progress Guard - detect a run that is repeating itself instead of working
 *
 *  THE BUG THIS FIXES
 *  Two independent loops burned real hours in the task logs:
 *
 *  1. VERIFICATION PING-PONG. `verificationRounds` was reset to 0 on EVERY step
 *     that called a tool, on the theory that "taking an action means progress".
 *     A model that answers, gets the verification prompt, re-runs the same check,
 *     and answers again therefore never exhausted its budget:
 *
 *         step 4701  run_terminal (same verify script)
 *         step 4702  "## 验证结论（第 2/2 轮）…"
 *         step 4703  "## 最终总结 …"
 *         step 4704  run_terminal (the SAME script again)   ← counter reset
 *         …
 *
 *     Observed: 2109 verification rounds / 4723 steps / 8.28 h in one task, and
 *     17 tasks totalling ~45 h. The `consecutiveToolOnlySteps` guard never fired
 *     because the model DID emit text on the answer steps.
 *
 *  2. IDENTICAL REPEATED ACTIONS. The same command was executed 451x, 308x and
 *     98x in single runs, each time producing byte-identical output.
 *
 *  THE MODEL
 *  Stagnation is "the same action produced the same result again". Both halves
 *  matter:
 *
 *    - same action, DIFFERENT result  → real progress (a poll that finally says
 *      "passed", a `date` that advanced) and must NOT be treated as a loop;
 *    - same action, SAME result       → nothing was learned, so repeating it is
 *      pure waste.
 *
 *  `poll` is exempt: waiting for a CI run legitimately repeats one call with an
 *  unchanged "still running" result, and the tool itself owns that cadence.
 *
 *  The tracker is pure (no timers, no I/O) so every branch is unit-tested in
 *  tests/progress-guard.test.ts.
 *--------------------------------------------------------------------------------------------*/

/** How many identical (action, result) repeats before the run is called stuck. */
export const STAGNATION_MIN_REPEATS = 6;

/**
 * How many corrective nudges a stuck run gets before it may stop.
 *
 * The guard used to STOP the run on the first stagnation verdict. That is how
 * session_1797813385597_ds3x31 ended with nothing delivered: the model re-ran
 * `git diff --stat && git diff | head -200` six times, the guard printed
 * "Stopping here…", and the requested work (push the patch to Gerrit, trigger
 * CI) was never done.
 *
 * A repeated call is a MODEL failure. The agent's job is to tell the model to
 * change approach and keep going — not to abandon the task. Only when the
 * nudges are spent (the run genuinely cannot make progress) may it stop, and
 * then it must ask the user to choose a path instead of silently walking away.
 */
export const MAX_STAGNATION_NUDGES = 3;

/**
 * Hard ceiling on verification rounds per run, independent of the consecutive
 * counter. A run that keeps "finishing" and being re-verified cannot exceed it,
 * which is the safety net that would have stopped the 2109-round task.
 */
export const MAX_TOTAL_VERIFICATION_ROUNDS = 40;

/** Tools whose repetition is the tool's own design, not a stuck agent. */
const REPETITION_EXEMPT_TOOLS = new Set(['poll']);

// ---------------------------------------------------------------------------
// Cross-step reasoning loop
// ---------------------------------------------------------------------------

/**
 * How many corrective rounds a model that re-emits its own thinking gets.
 *
 * Separate from MAX_STAGNATION_NUDGES: this fires on the SECOND identical
 * reasoning block (long before the 6-repeat stagnation threshold), so it is the
 * early, root-cause signal rather than the symptom.
 */
export const MAX_REASONING_LOOP_ROUNDS = 3;

/** Below this size a repeated reasoning block is normal planning, not a loop. */
const REASONING_REPEAT_MIN_CHARS = 200;
/** A loop has to be a real paragraph, not a one-liner. */
const REASONING_REPEAT_MIN_LINES = 3;
/** Share of the current block's lines that must already be in the previous one. */
const REASONING_REPEAT_MIN_SHARE = 0.8;

/** Non-empty, trimmed lines of a reasoning block. */
function reasoningLines(text: string): Set<string> {
	const out = new Set<string>();
	for (const line of text.split('\n')) {
		const trimmed = line.trim();
		if (trimmed) out.add(trimmed);
	}
	return out;
}

/**
 * Cross-step reasoning loop: the model re-emits the SAME thinking it produced
 * on the previous step.
 *
 * Observed in session_1797813385597_ds3x31 (deepseek, thinking mode): from
 * step 322 on, every step's reasoning_content was byte-identical (1262 chars,
 * 6 lines) and every step re-issued the same `git log` command — 24 times in
 * total. The stagnation nudge was read ("I need to stop repeating") and then
 * ignored, because the anchor was the model's OWN reasoning: the thinking-mode
 * API requires reasoning_content to be echoed back on every assistant message,
 * so each step continued the stuck paragraph instead of reading the tool
 * result.
 *
 * `isDegenerateReasoning` cannot see this: it looks for one line repeated 20+
 * times INSIDE a block, and only runs when the model produced no tool call.
 */
export function isRepeatedReasoning(prev: string | undefined, current: string | undefined): boolean {
	if (!prev || !current) return false;
	if (current.length < REASONING_REPEAT_MIN_CHARS) return false;
	const cur = reasoningLines(current);
	if (cur.size < REASONING_REPEAT_MIN_LINES) return false;
	const before = reasoningLines(prev);
	if (before.size === 0) return false;
	let shared = 0;
	for (const line of cur) if (before.has(line)) shared++;
	return shared / cur.size >= REASONING_REPEAT_MIN_SHARE;
}

/**
 * The nudge injected when the model's reasoning repeats across steps.
 *
 * It names the command that must not be re-issued: the generic "do something
 * different" of the stagnation nudge was read and ignored 3 times in a row.
 */
export function renderReasoningLoopNudge(round: number, maxRounds: number, repeatedCommand?: string): string {
	const cmd = repeatedCommand
		? ` The call you keep re-issuing is:\n  ${repeatedCommand}\n`
		: '';
	return `[System note ${round}/${maxRounds}] Your reasoning repeated the previous step VERBATIM — you are continuing your own ` +
		`earlier thinking instead of reading the tool results. That thinking has been removed from the conversation.${cmd}` +
		`Its output is already above; running it again cannot change it. ` +
		`Re-derive the state from the tool results you already have and take a DIFFERENT action now ` +
		`(a different command, read the file, or move on to the next unfinished part of the task). ` +
		`The task is NOT finished until the work the user asked for is actually done.`;
}

/**
 * Stable signature of one tool call: name + canonicalised arguments.
 *
 * Key order is normalised so `{a,b}` and `{b,a}` are the same call.
 */
export function toolCallSignature(name: string, args: Record<string, unknown> | undefined): string {
	return `${name}(${canonicalJson(args ?? {})})`;
}

/** Deterministic JSON with sorted keys (nested objects included). */
function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj).sort();
	return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/**
 * Cheap digest of a tool result.
 *
 * Results can be megabytes (build logs), so the tracker stores a hash rather
 * than the text. FNV-1a is enough: we only compare digests for equality.
 */
export function resultDigest(result: string): string {
	const text = result || '';
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `${text.length}:${hash.toString(16)}`;
}

/** One recorded action, as the tracker sees it. */
export interface IActionRecord {
	readonly signature: string;
	readonly digest: string;
}

/** What the tracker concluded about the action just recorded. */
export interface IProgressVerdict {
	/** True when this exact (action, result) pair was the previous one too. */
	readonly repeated: boolean;
	/** How many times in a row this exact pair has now been seen. */
	readonly streak: number;
	/** True once the streak reaches STAGNATION_MIN_REPEATS. */
	readonly stagnant: boolean;
}

/**
 * Tracks whether a run is still learning anything.
 *
 * Only consecutive identical (action, result) pairs count: a single repeat
 * followed by different work is normal (re-running a test after a fix).
 */
export class ProgressTracker {
	private lastKey: string | undefined;
	private streak = 0;
	private readonly exempt: ReadonlySet<string>;

	constructor(exemptTools: ReadonlySet<string> = REPETITION_EXEMPT_TOOLS) {
		this.exempt = exemptTools;
	}

	/** Current consecutive-identical streak (0 when the last action was new). */
	get currentStreak(): number {
		return this.streak;
	}

	/**
	 * Record one executed tool call.
	 *
	 * @returns the verdict; `stagnant` is true once the run should be stopped.
	 */
	record(name: string, args: Record<string, unknown> | undefined, result: string): IProgressVerdict {
		// A poll is expected to repeat with an unchanged result while it waits.
		if (this.exempt.has(name)) {
			this.lastKey = undefined;
			this.streak = 0;
			return { repeated: false, streak: 0, stagnant: false };
		}

		const key = `${toolCallSignature(name, args)}::${resultDigest(result)}`;
		if (key === this.lastKey) {
			this.streak++;
		} else {
			this.lastKey = key;
			this.streak = 1;
		}
		return {
			repeated: this.streak > 1,
			streak: this.streak,
			stagnant: this.streak >= STAGNATION_MIN_REPEATS,
		};
	}

	/**
	 * True when the step that just ran made real progress.
	 *
	 * Used to decide whether the verification budget may be refreshed: only a
	 * step that did something NEW earns a new verification allowance. This is the
	 * fix for the ping-pong — re-running the same check no longer resets it.
	 */
	get madeProgress(): boolean {
		return this.streak <= 1;
	}

	/** Forget the streak (e.g. after a /btw supersede changed the goal). */
	reset(): void {
		this.lastKey = undefined;
		this.streak = 0;
	}
}

/**
 * The corrective nudge injected when a run repeats itself.
 *
 * It is a User-role message (like every other guard nudge) so the model treats
 * it as an instruction, and it names the concrete alternatives instead of just
 * complaining: the model that looped on `git diff` had already made the edits
 * and only needed to be pushed to the next unfinished step.
 */
export function stagnationNudgeMessage(streak: number, toolName: string, round: number, maxRounds: number): string {
	return `[System note ${round}/${maxRounds}] You have repeated the same action (${toolName}) ${streak} times and it returned an identical result each time, ` +
		`so nothing new is being learned. Repeating it again cannot change the outcome. ` +
		`Do something DIFFERENT now: change the command or its arguments, read the file you are guessing about, ` +
		`run a different check, or move on to the next unfinished part of the task. ` +
		`The task is NOT finished until the work the user asked for is actually done — do not stop here. ` +
		`Only if you are genuinely blocked (two or more viable paths and you cannot tell which one the user wants), ` +
		`stop and state the blocker plus the options you need decided.`;
}

/** The message shown when the guard stops a stuck run (nudge budget spent). */
export function stagnationMessage(streak: number, toolName: string): string {
	return `I have repeated the same action (${toolName}) ${streak} times and it returned an identical result each time, ` +
		`so nothing new is being learned. Stopping here instead of burning more steps. ` +
		`The work already done is in the conversation above. ` +
		`I need a decision from you to continue: which path should I take next?`;
}
