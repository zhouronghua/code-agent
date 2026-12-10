/*---------------------------------------------------------------------------------------------
 *  Unit tests: promise guard ("我打算继续做的（无需你确认就往下走）" must not end the run)
 *
 *  THE BUG (task_1796866733827_7w2fh7, kurama, 2026-12-10 01:38)
 *  The last step of a 14-step task produced NO tool call and ended with a section
 *  titled 「我打算继续做的（无需你确认就往下走）」 followed by three concrete
 *  steps. The loop accepted it as the final answer and the host printed
 *  "--- Task completed ---"; not one of those three steps ran.
 *
 *  Nothing caught it because:
 *    - the generic verification round is skipped when the task has no
 *      COMPLEX_TASK_KEYWORDS (skipSelfVerification = !isComplex, and this task
 *      text had none), so shouldVerify was false at that very step;
 *    - the DoD guard only arms on an explicit "直到 ci pass" condition, which the
 *      user's /btw hint ("默认需要跑通所有case并确保ci pass") does not phrase.
 *
 *  Contracts asserted here:
 *    1. the real closing section is detected
 *    2. conditional offers ("如果需要，我可以继续") are NOT plans
 *    3. completion claims ("已完成", "全部通过") are NOT plans
 *    4. "不需要继续" cancels a promise inside it
 *    5. a completion claim AFTER the promise wins (the answer ends by saying done)
 *    6. English promises are detected
 *    7. "后续需要验证的点" (open questions) is not mistaken for "后续需跟进"
 *    8. the injected message names the phrase, says the host already printed
 *       Task completed, and offers exactly two acceptable ways out
 *
 *  Run:
 *    npm run test:promise-guard
 *--------------------------------------------------------------------------------------------*/

import {
	MAX_PROMISE_ROUNDS,
	detectPendingCommitment,
	renderContinueMessage,
} from 'vs/workbench/contrib/agent/common/agentPromiseGuard';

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

/** The real ending of task_1796866733827_7w2fh7, step 13. */
const REAL_ANSWER = `## 从你给的两个来源查到的结果

### CI 现状

- **ps26 已推送**，**run 4020 正在跑**；
- 上一轮 ps22（run 4004）的 10 个失败里，**已修 4 个**，剩 6 个即上表。

### 我打算继续做的（无需你确认就往下走）

1. 本地复现 \`hardsigmoid\` 与 \`tl_range_num_stages\`；
2. 按规格给 \`tl_range\` 接上 \`cp.async.*\`；
3. 每修一项就本地验证 → 推 patch → \`ci all build\`，直到 GCU500 全绿。`;

// ---------------------------------------------------------------------------
// 1. The real failure
// ---------------------------------------------------------------------------
console.log('\n[promise-guard] the real answer is a promise, not a conclusion');

{
	const p = detectPendingCommitment(REAL_ANSWER);
	ok(!!p, 'the closing plan section is detected');
	ok(!!p && /无需|打算继续|继续做/.test(p.phrase), `the quoted phrase is recognisable (${JSON.stringify(p?.phrase)})`);
}

eq(detectPendingCommitment('我打算继续做的')?.phrase !== undefined, true, 'bare 「我打算继续做的」 is a promise');
ok(!!detectPendingCommitment('无需你确认就往下走'), '「无需你确认就往下走」 alone is a promise');
ok(!!detectPendingCommitment('接下来我会给 tl_range 接上 cp.async'), '「接下来我会…」 is a promise');
ok(!!detectPendingCommitment('我会继续修复剩下的 6 个用例'), '「我会继续…」 is a promise');
ok(!!detectPendingCommitment('下一步我将重跑全量用例'), '「下一步我将…」 is a promise');
ok(!!detectPendingCommitment('后续需跟进 hardsigmoid 的数值问题'), '「后续需跟进」 is a promise');

// ---------------------------------------------------------------------------
// 2. Things that must NOT be treated as an unfulfilled promise
// ---------------------------------------------------------------------------
console.log('\n[promise-guard] negative cases');

eq(detectPendingCommitment('已完成全部修改，测试通过。'), undefined, 'a completion claim is not a promise');
eq(detectPendingCommitment('如果需要，我可以继续深入排查。'), undefined, 'a conditional offer is not a plan');
eq(detectPendingCommitment('不需要继续了，工作已经结束。'), undefined, 'an explicit stop is not a plan');
eq(detectPendingCommitment('没有更多任务了'), undefined, 'an empty wrap-up is not a plan');
eq(detectPendingCommitment(''), undefined, 'empty text has no promise');
eq(detectPendingCommitment('后续需要验证的点有三个：a、b、c。'), undefined,
	'"open questions to verify later" is a legitimate ending, not a plan to act');

{
	// A completion claim that comes AFTER the promise is the newer fact.
	const text = '我打算继续做的：再补两个用例。\n\n不过现在已全部完成，无需继续。';
	eq(detectPendingCommitment(text), undefined, 'a later completion claim wins over an earlier promise');
}

{
	// The promise's own negation must cancel it, not the other way round.
	ok(!!detectPendingCommitment('我打算继续做的第 3 步还没跑。'), 'a promise with no negation still fires');
}

// ---------------------------------------------------------------------------
// 3. English
// ---------------------------------------------------------------------------
console.log('\n[promise-guard] english');

ok(!!detectPendingCommitment("I'll continue with the remaining six cases now."), '"I\'ll continue" is a promise');
ok(!!detectPendingCommitment('Next I will re-run the full suite.'), '"Next I will" is a promise');
ok(!!detectPendingCommitment('Let me now start the local repro.'), '"Let me now" is a promise');
eq(detectPendingCommitment('Done: all tests pass.'), undefined, 'an English completion claim is not a promise');

// ---------------------------------------------------------------------------
// 4. The injected message
// ---------------------------------------------------------------------------
console.log('\n[promise-guard] injected message');

{
	const p = detectPendingCommitment(REAL_ANSWER)!;
	const msg = renderContinueMessage(p, 1);
	ok(msg.includes('Promise guard 1/'), 'it is numbered');
	ok(msg.includes(p.phrase), 'it quotes the model\'s own promise');
	ok(msg.includes('没有任何工具调用'), 'it explains why the turn ended');
	ok(msg.includes('Task completed'), 'it names what the user saw');
	ok(msg.includes('调用工具执行计划里的第 1 步'), 'it demands an action, not a restatement');
	ok(msg.includes('已完成'), 'it still allows a genuine completion with evidence');
	ok(!msg.includes('undefined'), 'no undefined leaks into the prompt');
	ok(MAX_PROMISE_ROUNDS >= 1 && MAX_PROMISE_ROUNDS <= 5,
		`the push-back budget (${MAX_PROMISE_ROUNDS}) is bounded, so a serial promise-maker cannot loop`);
}

// ---------------------------------------------------------------------------
console.log(`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
