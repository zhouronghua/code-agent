/*---------------------------------------------------------------------------------------------
 *  Agent Promise Guard - a final answer that only PLANS the next step is not a final answer
 *
 *  THE BUG (task_1796866733827_7w2fh7, kurama, 2026-12-10 01:38)
 *  The last step produced no tool call and ended with:
 *
 *      ### 我打算继续做的（无需你确认就往下走）
 *      1. 本地复现 hardsigmoid 与 tl_range_num_stages ...
 *      2. 按规格给 tl_range 接上 cp.async.* ...
 *      3. 每修一项就本地验证 → 推 patch → ci all build，直到 GCU500 全绿。
 *
 *  The model told the user it would keep going WITHOUT asking for confirmation —
 *  and then the turn ended and the host printed "--- Task completed ---".
 *  Nothing in that plan was executed.
 *
 *  Why nothing caught it:
 *    - the generic verification round is skipped for tasks that look simple
 *      (`skipSelfVerification = !isComplex`), and this task carried none of the
 *      COMPLEX_TASK_KEYWORDS, so `shouldVerify` was false;
 *    - the DoD guard (agentDodGuard.ts) only arms on an explicit end-state
 *      condition ("直到 ci pass"), which the /btw hint here ("默认需要跑通所有
 *      case并确保ci pass") does not phrase that way.
 *  So "no tool call + any text" was accepted as completion, and text that
 *  announces future work became the final answer.
 *
 *  THE RULE
 *  The only way this loop can act is a tool call, so a promise of work plus no
 *  tool call means the run is unfinished. It is pushed back up to
 *  MAX_PROMISE_ROUNDS times (a model that keeps promising without acting must
 *  not loop forever). Only a claim of completion that comes AFTER the promise,
 *  or an explicit "不需要继续", is accepted as done.
 *
 *  Detection is text-only and pure, so every branch is unit-tested in
 *  tests/promise-guard.test.ts.
 *--------------------------------------------------------------------------------------------*/

/** How many times the loop may push back on a promise-only answer. */
export const MAX_PROMISE_ROUNDS = 3;

/** Longest quoted phrase kept for the injected message. */
const MAX_PHRASE_CHARS = 60;

/**
 * Phrases that announce work for the FUTURE. Each was taken from a real
 * transcript line, not invented from a template.
 */
const PROMISE_PATTERNS: readonly RegExp[] = [
	// 「无需你确认就往下走」 — the most unambiguous signal there is
	/无需(?:你|用户|人工)?(?:再)?确认[^。．\n]{0,12}?(?:就|便|即可)(?:往下|继续|接着)(?:走|做|干|推进)?/,
	// 「我打算继续做的」/「我计划继续」/「我准备接着」
	/我(?:打算|计划|准备)(?:继续|接着|往下|下一?步)/,
	// 「接下来我会…」/「下一步我将…」/「后面我要…」 — future framing plus first-person
	// intent. The verb is deliberately not enumerated: the real transcript line was
	// 「接下来我会给 tl_range 接上 cp.async」 and any whitelist of verbs would miss it.
	// The framing words are what make this safe — a completion report does not open a
	// sentence with 接下来/下一步/后面.
	/(?:接下来|下一步|后面)(?:我)?(?:会|将|要|打算|准备)[^。．\n]{0,24}/,
	// 「我会继续…」/「我将继续做…」
	/我(?:会|将)(?:重新|再)?(?:继续|接着)(?:做|执行|推进|处理|修复|验证|跑|推|改)/,
	// 「后续需跟进」/「后面要继续处理」 (deliberately not 验证/跑: those read as
	// "open questions to verify later", which is a legitimate ending)
	/(?:后续|后面)(?:仍)?(?:需|要|会|将)(?:跟进|继续|推进|处理)/,
	// English: "I'll continue / I will proceed / let me now …"
	/\bI(?:'ll| will)\s+(?:now\s+)?(?:continue|proceed|start|move on|go ahead|work on|re-?run|fix|implement|investigate|run|check|verify)\b/i,
	/\bnext,?\s+(?:I|we)(?:'ll| will)\b/i,
	/\blet me (?:now )?(?:continue|proceed|start|move on|go ahead)\b/i,
];

/**
 * Text that means the opposite. Used two ways: a match that OVERLAPS the promise
 * span cancels it ("不需要继续"), and a completion claim that appears AFTER the
 * promise wins ("…我打算继续，不过现在已经全部完成").
 */
const COMPLETION_PATTERNS: readonly RegExp[] = [
	/不(?:需要|用)(?:再)?(?:继续|接着|往下)/,
	/无需(?:再)?(?:继续|接着)/,
	/已经?(?:全部|都)?完成/,
	/全部(?:通过|完成|绿)/,
	/任务(?:已)?完成/,
];

/** One unfulfilled promise found in a final answer. */
export interface IPendingCommitment {
	/** The matched phrase, quoted back to the model. */
	readonly phrase: string;
}

/** One line, bounded. */
function oneLine(text: string, max = MAX_PHRASE_CHARS): string {
	const flat = text.replace(/\s+/g, ' ').trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Every match of `re` in `text`, with positions. */
function matches(re: RegExp, text: string): Array<{ index: number; length: number }> {
	const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
	const out: Array<{ index: number; length: number }> = [];
	let m: RegExpExecArray | null;
	while ((m = global.exec(text)) !== null) {
		out.push({ index: m.index, length: m[0].length });
		if (m.index === global.lastIndex) global.lastIndex++;
	}
	return out;
}

/**
 * Find a promise of further work in a final answer.
 *
 * @returns `undefined` when the answer makes no such promise, cancels it, or
 *          claims completion after it.
 */
export function detectPendingCommitment(text: string): IPendingCommitment | undefined {
	if (!text) return undefined;

	// Last promise wins: an answer often restates the plan, and the closing
	// section is the one that governs what happens next.
	let best: { index: number; phrase: string } | undefined;
	for (const re of PROMISE_PATTERNS) {
		const m = re.exec(text);
		if (!m) continue;
		if (!best || m.index > best.index) best = { index: m.index, phrase: oneLine(m[0]) };
	}
	if (!best) return undefined;

	// A negation inside the promise itself means the opposite ("不需要继续").
	for (const re of COMPLETION_PATTERNS) {
		for (const hit of matches(re, text)) {
			if (hit.index <= best.index && best.index < hit.index + hit.length) return undefined;
		}
	}
	// A completion claim after the promise is the newer statement of fact.
	for (const re of COMPLETION_PATTERNS) {
		for (const hit of matches(re, text)) {
			if (hit.index > best.index) return undefined;
		}
	}
	return { phrase: best.phrase };
}

/** The instruction injected instead of accepting the promise as a conclusion. */
export function renderContinueMessage(pending: IPendingCommitment, round: number): string {
	return [
		`[Promise guard ${round}/${MAX_PROMISE_ROUNDS}] 你上一条回复里写了「${pending.phrase}」，但那一轮没有任何工具调用，`,
		'循环只能当作任务结束（host 已经打印 "Task completed"），你描述的计划一条都没有执行。',
		'这个循环只能通过调用工具来行动，写下计划本身不算完成。现在二选一：',
		'1) 直接调用工具执行计划里的第 1 步（不要复述计划，不要请求确认，不要解释你将要做什么）；',
		'2) 如果你判断工作确实已经结束，给出可核验的证据（已通过的命令/测试/CI 结论）并明确写"已完成"，',
		'   不要只留下"打算继续做"的句子。',
	].join('\n');
}
