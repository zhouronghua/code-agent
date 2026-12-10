/*---------------------------------------------------------------------------------------------
 *  Agent DoD Guard - a FACTUAL check that the user's stated completion condition was met
 *
 *  THE BUG THIS FIXES
 *  The generic verification round asks the model four questions, including "have you used
 *  poll to verify the async task you triggered?". The model answers those questions about
 *  ITSELF. So a run that pushed a patch, fired CI, and immediately wrote "CI is running,
 *  needs follow-up" is accepted as completed — the user's "直到 ci pass" is never checked.
 *
 *  Observed in kurama change 377036 (2026-12-09, task_1796814593078_00a5jh):
 *
 *      step 29  run_terminal   git commit --amend && git push … refs/for/main   (ps22)
 *      step 30  run_terminal   add_gerrit_review {message: "ci all build"}
 *      step 31  poll           one call, output "ps22 run iid=4004 status=running"
 *      step 32  final answer   "后续需跟到测试阶段核对（…超出本会话剩余时间）"
 *
 *  The excuse was not true: there is no session wall-clock limit (task_timeout only bounds a
 *  single tool call, ≤10 min; max_steps is effectively unlimited), and other tasks in the same
 *  repository ran 3 h. The CI verdict the user asked for arrived at 22:12 and the run closed at
 *  06:35 — 3 h and 11 h after the agent walked away. Three separate tasks ended this way.
 *
 *  WHY THIS IS NOT ANOTHER "PLEASE VERIFY" PROMPT
 *  Every input here is evidence, never self-report: which tool ran, with which arguments, and
 *  what its output said. If the evidence does not contain a terminal verdict for the work that
 *  the user made conditional, the run may not conclude. The guard also refuses the two excuses
 *  that actually showed up in the logs:
 *
 *    - "it needs 40-70 more minutes"      → a wait is not a reason to stop; poll or hand off;
 *    - "the session has no time left"     → no such limit exists.
 *
 *  The tracker is pure (no timers, no I/O) so every branch is unit-tested in
 *  tests/dod-guard.test.ts.
 *--------------------------------------------------------------------------------------------*/

/** How many times the guard may push the run back to work before it insists on a handoff. */
export const MAX_DOD_GUARD_ROUNDS = 3;

/** Longest quoted phrase kept from the user's instruction (for the guard message). */
const MAX_PHRASE_CHARS = 80;

/**
 * Phrases that make the task conditional on an async outcome.
 *
 * Narrow on purpose: the phrase must promise an END STATE ("until it passes", "monitor it to
 * completion"). "跑一下 ci 看看" is not a condition and must not arm the guard, or every
 * task that merely mentions CI would be blocked from concluding.
 */
const COMMITMENT_PATTERNS: readonly RegExp[] = [
	// 直到/直至/一直到 … pass / 通过 / 全绿 / 变绿
	/(?:直到|直至|一直(?:到|等))\s*[^。．；;\n]{0,28}?(?:pass|passes|passed|通过|全绿|变绿|绿了)/i,
	// 监控/跟/盯 … 直到结束 / 出结果
	/(?:监控|跟|盯)[^。．；;\n]{0,28}?(?:直到|至|到)\s*[^。．；;\n]{0,12}?(?:结束|完成|出结果|通过|pass)/i,
	// until … pass (English tasks)
	/\buntil\b[^.;\n]{0,30}?\b(?:ci|pipeline|build|tests?)\b[^.;\n]{0,20}?\b(?:pass(?:es|ed)?|is green|succeed(?:s|ed)?)\b/i,
];

/** A command/call that starts async work (push → Gerrit hook, CI trigger, pipeline run…). */
const TRIGGER_RE = new RegExp([
	/git\s+push/.source,
	/\bci\s+(?:go|test|all\s+build|all\s+test)\b/.source,
	/add_gerrit_review[^\n]{0,120}?ci\s+(?:go|test|all)/.source,
	/gh\s+(?:workflow\s+run|run\s+list)/.source,
	/(?:pipeline|jenkins)[^\n]{0,60}?(?:trigger|build)/.source,
].join('|'), 'i');

/** A call that reads async work's state. `poll` itself always counts. */
const STATUS_RE = new RegExp([
	/list_pipeline_runs/.source,
	/get_pipeline_run_state/.source,
	/get_pipeline_run_info/.source,
	/list_pipeline_test_cases/.source,
	/gerrit\s+query/.source,
	/gh\s+run\s+(?:view|list|watch)/.source,
	/\bci\s+status\b/.source,
	/(?:pipeline|job)[^\n]{0,40}?(?:status|state)/.source,
].join('|'), 'i');

/** Work that invalidates an older verdict (the tree moved, so the old result is stale). */
const MUTATION_TOOLS = new Set(['write_file', 'edit_file', 'apply_patch', 'insert_edit_into_file']);
const MUTATION_CMD_RE = /\bgit\s+(?:commit|rebase|cherry-pick|amend)\b/;

const SUCCESS_MARKERS: readonly RegExp[] = [
	/CI-Test\+1/,
	/CI-Build\+1/,
	/测试通过/,
	/all\s+tests?\s+pass(?:ed)?/i,
	/tests?\s+pass(?:ed)?/i,
	/"status"\s*:\s*"success"/i,
	/\bstatus\s*=\s*success\b/i,
];
const FAILURE_MARKERS: readonly RegExp[] = [
	/CI-Test-1/,
	/CI-Build-1/,
	/测试失败/,
	/"status"\s*:\s*"(?:failed|failure)"/i,
	/\bstatus\s*=\s*failed\b/i,
];
const PENDING_MARKERS: readonly RegExp[] = [
	/poll[ _]budget[ _]exhausted/i,
	/"status"\s*:\s*"(?:running|pending|queued)"/i,
	/\bstatus\s*=\s*(?:running|pending|queued)\b/i,
	/测试开始执行/,
	/(?:still\s+)?running\b/i,
	/执行中|编译中|排队/,
];

/** One user instruction that made the task conditional on an async outcome. */
export interface IDodCommitment {
	/** The matched phrase, quoted back so the model cannot claim it misunderstood the task. */
	readonly phrase: string;
	/** Where it came from: the original task, or a mid-run /btw instruction. */
	readonly source: 'task' | 'instruction';
}

/** What the last async state observation actually said. */
export type AsyncVerdict = 'success' | 'failure' | 'pending' | 'unknown';

/** One piece of async evidence the guard saw. */
export interface IAsyncEvent {
	readonly step: number;
	readonly kind: 'trigger' | 'status' | 'mutation';
	readonly tool: string;
	/** Short human-readable command/output excerpt (single line, bounded). */
	readonly summary: string;
	readonly verdict?: AsyncVerdict;
	/**
	 * True when this observation came from a call that MEANT to wait (a poll with
	 * `max_attempts > 1`, or one whose wait budget ran out). A single one-shot
	 * status check is a status report, not a wait: blocking that would punish
	 * "看一眼 CI 状态" tasks.
	 */
	readonly waitIntent?: boolean;
}

/** Why the guard did or did not accept the conclusion. */
export type DodReason = 'success' | 'no-trigger' | 'no-status' | 'pending' | 'failure' | 'unknown';

/** The verdict handed to the agent loop when it wants to conclude. */
export interface IDodVerdict {
	readonly satisfied: boolean;
	readonly reason: DodReason;
	readonly commitment: IDodCommitment;
	readonly lastTrigger?: IAsyncEvent;
	readonly lastStatus?: IAsyncEvent;
	/** Guard rounds already spent in this run. */
	readonly rounds: number;
	/** True once MAX_DOD_GUARD_ROUNDS is used up: stop pushing, insist on a handoff. */
	readonly exhausted: boolean;
}

/** Flatten any tool arguments into searchable text (commands live under different keys). */
function argsText(args: Record<string, unknown> | undefined): string {
	if (!args) return '';
	const parts: string[] = [];
	for (const value of Object.values(args)) {
		if (typeof value === 'string') parts.push(value);
		else if (value && typeof value === 'object') {
			try { parts.push(JSON.stringify(value)); } catch { /* ignore unserialisable */ }
		}
	}
	return parts.join(' ');
}

/** One line, bounded — evidence excerpts end up in a prompt and in the task log. */
function oneLine(text: string, max = 160): string {
	const flat = text.replace(/\s+/g, ' ').trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * Classify what an async state observation said.
 *
 * The LAST marker in the text wins: a poll's stdout accumulates every attempt, and a
 * `list_pipeline_runs` dump can contain historical failures, so the freshest token is the
 * meaningful one. Markers are deliberately explicit (`CI-Test+1`, `"status": "failed"`,
 * `poll budget exhausted`): a bare word "failed" in an unrelated log line must not be read
 * as the CI verdict, because that would push the model to "fix" something that is not broken.
 */
export function classifyAsyncVerdict(output: string): AsyncVerdict {
	const text = output || '';
	type Hit = { at: number; verdict: AsyncVerdict };
	const hits: Hit[] = [];
	const collect = (markers: readonly RegExp[], verdict: AsyncVerdict) => {
		for (const re of markers) {
			const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
			let m: RegExpExecArray | null;
			while ((m = global.exec(text)) !== null) {
				hits.push({ at: m.index, verdict });
				if (m.index === global.lastIndex) global.lastIndex++; // zero-length guard
			}
		}
	};
	collect(SUCCESS_MARKERS, 'success');
	collect(FAILURE_MARKERS, 'failure');
	collect(PENDING_MARKERS, 'pending');
	if (hits.length === 0) return 'unknown';
	// A build-only success ("CI Build Succeed") followed by "测试开始执行" is NOT a pass:
	// the later marker is the pending one, and last-wins already handles it.
	hits.sort((a, b) => a.at - b.at);
	return hits[hits.length - 1].verdict;
}

/** Detect the user's completion conditions in a piece of task/instruction text. */
export function detectDodCommitments(text: string, source: 'task' | 'instruction' = 'task'): IDodCommitment[] {
	const found: IDodCommitment[] = [];
	if (!text) return found;
	for (const re of COMMITMENT_PATTERNS) {
		const m = re.exec(text);
		if (!m) continue;
		const phrase = oneLine(m[0], MAX_PHRASE_CHARS);
		if (found.some(f => f.phrase === phrase)) continue;
		found.push({ phrase, source });
	}
	return found;
}

/**
 * Tracks whether the user's stated async completion condition was actually met.
 *
 * Evidence only: the guard never reads the model's prose. Everything it reports can be
 * traced to a tool call the run really made.
 */
export class DodGuard {
	private readonly commitments: IDodCommitment[] = [];
	private readonly events: IAsyncEvent[] = [];
	private readonly maxRounds: number;
	private rounds = 0;

	constructor(taskText: string, options: { maxRounds?: number } = {}) {
		this.maxRounds = Math.max(1, options.maxRounds ?? MAX_DOD_GUARD_ROUNDS);
		this.noteInstruction(taskText, 'task');
	}

	/** The commitment the guard is enforcing (first match wins for the message). */
	get commitment(): IDodCommitment | undefined {
		return this.commitments[0];
	}

	/** True when the task ever made the outcome conditional — otherwise the guard is inert. */
	get active(): boolean {
		return this.commitments.length > 0;
	}

	get guardRounds(): number {
		return this.rounds;
	}

	/** Evidence so far (oldest first), for the handoff file. */
	get evidence(): readonly IAsyncEvent[] {
		return this.events;
	}

	/** A new user instruction (mid-run /btw or a supersede) may add a condition. */
	noteInstruction(text: string, source: 'task' | 'instruction' = 'instruction'): void {
		for (const c of detectDodCommitments(text, source)) {
			if (!this.commitments.some(e => e.phrase === c.phrase)) this.commitments.push(c);
		}
	}

	/**
	 * Record one executed tool call together with what it returned.
	 *
	 * `success === false` never records a trigger (a rejected `git push` starts nothing) and
	 * never records a status (its output is an error, not a verdict).
	 */
	noteToolResult(step: number, name: string, args: Record<string, unknown> | undefined, output: string, success: boolean): void {
		const text = argsText(args);
		const out = output || '';

		// A poll always observes async state, even when it "fails" (pattern not matched yet).
		const isPoll = name === 'poll';
		const isStatus = isPoll || STATUS_RE.test(text);
		const isMutation = MUTATION_TOOLS.has(name) || MUTATION_CMD_RE.test(text);
		const isTrigger = !isPoll && success && TRIGGER_RE.test(text);

		if (isMutation) {
			this.events.push({ step, kind: 'mutation', tool: name, summary: oneLine(text) });
		}
		if (isTrigger) {
			this.events.push({ step, kind: 'trigger', tool: name, summary: oneLine(text) });
			// A fresh CI attempt earns a fresh guard budget: pushing a new patchset is real
			// work, and without this a long multi-round task would run out of push-back after
			// three cycles. Each attempt still has to produce a new push to get there.
			this.rounds = 0;
		}
		if (isStatus && (success || isPoll)) {
			const verdict = classifyAsyncVerdict(out);
			const attempts = Number((args || {}).max_attempts);
			this.events.push({
				step,
				kind: 'status',
				tool: name,
				summary: oneLine(out.trim() || text),
				verdict,
				waitIntent: isPoll && ((Number.isFinite(attempts) && attempts > 1) || /poll[ _]budget[ _]exhausted/i.test(out)),
			});
		}
	}

	/** Count one guard round (called only when the guard message was really injected). */
	countRound(): void {
		this.rounds++;
	}

	/**
	 * Evaluate the conclusion the model is trying to make.
	 *
	 * @returns `undefined` when the guard is inert (no conditional instruction), so callers
	 *          can leave the ordinary verification path untouched.
	 */
	evaluate(): IDodVerdict | undefined {
		const commitment = this.commitment;
		if (!commitment) return undefined;

		const lastTrigger = this._last('trigger');
		const lastMutation = this._last('mutation');
		const lastStatus = this._last('status');
		const exhausted = this.rounds >= this.maxRounds;
		const base = { commitment, lastTrigger, lastStatus, rounds: this.rounds, exhausted };

		// A verdict older than the freshest trigger/mutation describes a different tree.
		// No trigger at all is fine — the task may be "watch change X until it passes", where
		// the CI run was started before this run; then the status IS the evidence.
		const staleAfter = Math.max(lastTrigger?.step ?? -1, lastMutation?.step ?? -1);
		if (!lastStatus || lastStatus.step < staleAfter) {
			return { ...base, satisfied: false, reason: lastTrigger ? 'no-status' : 'no-trigger' };
		}
		switch (lastStatus.verdict) {
			case 'success':
				return { ...base, satisfied: true, reason: 'success' };
			case 'failure':
				return { ...base, satisfied: false, reason: 'failure' };
			case 'pending':
				return { ...base, satisfied: false, reason: 'pending' };
			default:
				// The run looked, but the output carried no recognisable verdict.
				return { ...base, satisfied: false, reason: 'unknown' };
		}
	}

	private _last(kind: IAsyncEvent['kind']): IAsyncEvent | undefined {
		for (let i = this.events.length - 1; i >= 0; i--) {
			if (this.events[i].kind === kind) return this.events[i];
		}
		return undefined;
	}
}

/**
 * The most recent async observation, IF it says the target is still running.
 *
 * Used by the agent loop to refuse a conclusion while we know neither outcome:
 * "poll budget exhausted" and "status=running" are both *pending*, and a run that
 * walks away from a pending target reports a completion nobody can verify. The
 * escape is evidence — a later observation that shows success/failure (the target
 * finished or died) clears this.
 */
export function latestPendingWait(events: readonly IAsyncEvent[]): IAsyncEvent | undefined {
	let lastStatus: IAsyncEvent | undefined;
	for (let i = events.length - 1; i >= 0; i--) {
		if (events[i].kind === 'status') { lastStatus = events[i]; break; }
	}
	if (!lastStatus || lastStatus.verdict !== 'pending') return undefined;
	// Only a call that meant to wait can be "still waiting": a one-shot check is a
	// status report and must not block a conclusion.
	if (!lastStatus.waitIntent) return undefined;
	// A trigger/push after that observation means the run moved on to a new attempt,
	// so the old "running" no longer describes what we are waiting for.
	let lastTriggerAt = -1;
	for (const e of events) if (e.kind === 'trigger' || e.kind === 'mutation') lastTriggerAt = Math.max(lastTriggerAt, e.step);
	if (lastStatus.step < lastTriggerAt) return undefined;
	return lastStatus;
}

/** The instruction injected instead of concluding while the target is still running. */
export function renderPendingWaitMessage(pending: IAsyncEvent, round: number, maxRounds: number): string {
	return [
		`[Async wait guard ${round}/${maxRounds}] 你最近一次状态查询（step ${pending.step} \`${pending.tool}\`）显示目标**仍在运行**：`,
		`  ${pending.summary}`,
		'这里没有任何证据表明它已经终结（通过/失败）或已经死掉，所以现在收尾等于报告一个无法核实的完成。',
		'下一步：',
		'1. 继续 poll：默认等待是**递增**的 1→2→4→8→16→32 分钟（`initial_delay` 60s 起，`max_delay` 1800s 封顶，' +
		'`max_attempts` 决定查几次）；**不要**把 `max_delay` 设成和 `initial_delay` 相等，那会把间隔变成固定值；',
		'2. 想缩短等待就查更细的粒度（job 级状态、单用例结果），而不是查整条 run 的汇总 status；',
		'3. 只有你拿到终态（通过 → 收尾；失败 → 修复重推），或者确认那端确实死了/被取消，才允许结束。',
	].join('\n');
}

const REASON_FACTS: Record<DodReason, string> = {
	'success': '由最近一次状态查询确认通过。',
	'no-trigger': '本轮没有触发任何异步任务（推送/CI/流水线），所以"直到通过"这个条件从未被启动。',
	'no-status': '触发之后没有任何一次状态查询，无法证明它通过。',
	'pending': '最近一次状态查询显示还在运行，尚未出终态。',
	'failure': '最近一次状态查询显示失败，需要先修复再重推。',
	'unknown': '触发之后做过查询，但输出里没有可判定的终态（既不是通过也不是失败）。',
};

/** The instruction the guard injects instead of letting the run conclude. */
export function renderDodGuardMessage(verdict: IDodVerdict, handoffPath?: string): string {
	const c = verdict.commitment;
	const round = verdict.rounds + 1;
	const lines: string[] = [];
	lines.push(`[DoD guard ${round}/${MAX_DOD_GUARD_ROUNDS}] 用户给出的完成条件是：「${c.phrase}」（来自${c.source === 'task' ? '任务描述' : '中途指令'}）。`);
	lines.push('本轮的客观证据（取自工具记录，不是你的自述）：');
	if (verdict.lastTrigger) {
		lines.push(`- 触发：step ${verdict.lastTrigger.step} ${verdict.lastTrigger.tool} \`${verdict.lastTrigger.summary}\``);
	} else {
		lines.push('- 触发：无');
	}
	if (verdict.lastStatus) {
		lines.push(`- 最近一次状态查询：step ${verdict.lastStatus.step} ${verdict.lastStatus.tool} → ${verdict.lastStatus.verdict} \`${verdict.lastStatus.summary}\``);
	} else {
		lines.push('- 最近一次状态查询：无');
	}
	lines.push(`- 判定：未达成 —— ${REASON_FACTS[verdict.reason]}`);
	lines.push('现在不要收尾：');
	if (verdict.reason === 'failure') {
		lines.push('1. 先修：按失败的 job/用例定位并改代码，本地复现验证过后 rebase、重推并重新触发 CI。');
		lines.push('2. 然后回到第 1 步继续查询，直到拿到终态。');
	} else {
		lines.push('1. 继续用 poll 查询状态，**优先查 job 级**（例如 get_pipeline_run_state_detail 里只看你改动的目标平台 job）：整条 run 的 status 会被其它平台的超时 job 拖住，实测单轮可长达 11 小时，而目标 job 往往 3 小时内就有结论。');
		lines.push('2. 拿到终态再决定：通过 → 收尾；失败 → 修代码、重推并重新触发，再回到第 1 步。');
	}
	lines.push('两条不要用的理由：「还需要等 40–70 分钟」不是收尾理由（继续 poll）；「本会话剩余时间不足」不存在——task_timeout 只限制单次工具调用（≤10 分钟），运行步数基本不设限，同仓任务跑过 3 小时。');
	if (handoffPath) {
		lines.push(`若确实需要跨会话继续，接手清单已写到 ${handoffPath}：把当前状态、要盯的 job 和复跑命令写全，再收尾。`);
	}
	return lines.join('\n');
}
