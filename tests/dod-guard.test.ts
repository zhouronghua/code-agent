/*---------------------------------------------------------------------------------------------
 *  Unit tests: DoD guard (user's completion condition, checked against evidence) + async handoff
 *
 *  THE BUG (from the task logs, kurama Gerrit 377036, 2026-12-09)
 *  Three tasks were told "更新patch并触发ci，监控ci状态直到pass". All three pushed a patchset,
 *  fired CI, then concluded while CI had not reached a verdict — one of them literally wrote
 *  "超出本会话剩余时间", an excuse that does not exist in this harness (task_timeout only
 *  bounds a single tool call, ≤10 min; max_steps is effectively unlimited; another task in the
 *  same repository ran 3 h). The verdict the user asked for arrived 3 h (target jobs) to 11 h
 *  (whole run, held by other platforms' 10 h timeouts) later, and nobody was attached to it.
 *
 *  Contracts asserted here:
 *    1. only an END-STATE promise arms the guard ("直到 pass"), not a passing mention of CI
 *    2. no trigger and no status        -> not satisfied ('no-trigger')
 *    3. trigger but no status query     -> not satisfied ('no-status')
 *    4. a verdict older than the tree   -> ignored (stale success cannot satisfy)
 *    5. "still running"                 -> not satisfied ('pending')
 *    6. terminal pass                    -> satisfied
 *    7. terminal failure                 -> not satisfied ('failure', fix first)
 *    8. a rejected push is not a trigger
 *    9. monitoring a job started elsewhere is judged by the query, not blamed for no trigger
 *   10. the guard gives up after N rounds and a NEW trigger re-arms the budget
 *   11. the injected message quotes the user, lists the evidence and refuses the two observed
 *       excuses (waiting another hour / "no session time left")
 *   12. the handoff file names what was triggered, what was last seen, the identifiers, the
 *       resume steps and the measured time budget — and is written once per run
 *   13. real replay of the 377036 sequence (push + `ci all build` + one poll = "running")
 *
 *  Run:
 *    npm run test:dod-guard
 *--------------------------------------------------------------------------------------------*/

import {
	DodGuard,
	IDodVerdict,
	MAX_DOD_GUARD_ROUNDS,
	classifyAsyncVerdict,
	detectDodCommitments,
	latestPendingWait,
	renderDodGuardMessage,
	renderPendingWaitMessage,
} from 'vs/workbench/contrib/agent/common/agentDodGuard';

/** Mirrors agent.ts MAX_ASYNC_WAIT_ROUNDS (kept local: it is a loop constant). */
const MAX_ASYNC_WAIT_ROUNDS = 3;
import {
	HandoffLog,
	extractAsyncHandles,
	handoffPath,
	handoffSlug,
	handoffStamp,
	renderHandoffMarkdown,
} from 'vs/workbench/contrib/agent/common/agentAsyncHandoff';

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

// The real task text of the run that motivated this (task_1796814593078_00a5jh + its /btw).
const REAL_TASK = '“`div.s32` 商错误” 这个问题，如果写c++代码的kernel也会有类似的问题么？如果没有看看c++代码topscc怎么编译，怎么生成epx和efvm ir的，模仿topscc的编译行为来规避这种问题';
const REAL_BTW = '修复之后重新更新patch，并触发ci，直到ci pass';
const PUSH_CMD = "cd /work/ronghua.zhou/code/kurama && git add -A && git commit --amend -F /tmp/msg22.txt --no-edit && git push --no-thin origin HEAD:refs/for/main 2>&1 | tail -3";
const TRIGGER_CI_CMD = 'python3 ~/.agents/skills/dolphin-mcp/mcp.py call add_gerrit_review \'{"change_id":"377036","comments":{"/PATCHSET_LEVEL":[{"message":"ci all build"}]}}\'';
const POLL_CMD = 'python3 ~/.agents/skills/dolphin-mcp/mcp.py call list_pipeline_runs \'{"pipeline_uuid":"p-e34055cfb5dd43e0ab71d22de7589301"}\' | grep 377036';
const POLL_RUNNING = 'ps22 run iid=4004 status=running runinfo=5909975';
const POLL_CI_FAILED = 'ps22 run iid=4004 status=failed runinfo=5909975 CI-Test-1 kurama CI 测试失败';
const POLL_CI_PASSED = 'ps22 run iid=4004 status=success runinfo=5909975 CI-Test+1 测试通过';

// ---------------------------------------------------------------------------
// 1. Commitments: an end-state promise, not a passing mention
// ---------------------------------------------------------------------------
console.log('\n[dod-guard] commitment detection');

eq(detectDodCommitments(REAL_BTW).length, 1, '「直到ci pass」is a completion condition');
ok(detectDodCommitments('更新patch并触发ci，监控ci状态直到pass'.replace('（', '')).length >= 1,
	'「监控ci状态直到pass」is a completion condition');
ok(detectDodCommitments('先修复，然后监控流水线状态，直到通过为止').length >= 1,
	'「直到通过」is a completion condition');
ok(detectDodCommitments('keep polling the pipeline until CI passes').length >= 1,
	'English "until CI passes" is a completion condition');
eq(detectDodCommitments('监控一下 ci 的状态，把结果贴给我').length, 0,
	'merely asking to look at CI does not arm the guard');
eq(detectDodCommitments('假设到 2026 年需求变化，这个设计还成立吗').length, 0,
	'「假设到…」is not a completion condition');
eq(detectDodCommitments('').length, 0, 'empty text has no condition');
{
	const [c] = detectDodCommitments(REAL_BTW);
	eq(c.source, 'task', 'detection is tagged with where it came from');
	ok(c.phrase.length <= 80, 'the quoted phrase is bounded');
}

// ---------------------------------------------------------------------------
// 2. Verdict classification (last marker wins)
// ---------------------------------------------------------------------------
console.log('\n[dod-guard] verdict classification');

eq(classifyAsyncVerdict(POLL_RUNNING), 'pending', '"status=running" is pending');
eq(classifyAsyncVerdict(POLL_CI_PASSED), 'success', '"CI-Test+1" is a pass');
eq(classifyAsyncVerdict(POLL_CI_FAILED), 'failure', '"CI-Test-1 / 测试失败" is a failure');
eq(classifyAsyncVerdict('kurama CI Build Succeed\nkurama CI 测试开始执行'), 'pending',
	'build success followed by "tests started" is NOT a pass');
eq(classifyAsyncVerdict('Stopped: poll budget exhausted after 6 attempt(s)'), 'pending',
	'a timed-out poll is pending, not a verdict');
eq(classifyAsyncVerdict('some unrelated log line'), 'unknown', 'unrelated output yields no verdict');
eq(classifyAsyncVerdict('the test failed to start, retrying'), 'unknown',
	'a bare lowercase "failed" in prose is not read as the CI verdict');

// ---------------------------------------------------------------------------
// 3. The guard is inert for ordinary tasks
// ---------------------------------------------------------------------------
console.log('\n[dod-guard] inert for ordinary tasks');

{
	const g = new DodGuard('把 README 里的命令更新一下');
	eq(g.active, false, 'a task with no completion condition is not guarded');
	g.noteToolResult(1, 'run_terminal', { command: PUSH_CMD }, 'ok', true);
	g.noteToolResult(2, 'poll', { command: POLL_CMD }, POLL_RUNNING, false);
	eq(g.evaluate(), undefined, 'evaluate() returns undefined so the normal path is untouched');
}

// ---------------------------------------------------------------------------
// 4. THE BUG: trigger + walk away
// ---------------------------------------------------------------------------
console.log('\n[dod-guard] refuses to conclude while CI has no verdict');

{
	const g = new DodGuard(REAL_TASK);
	eq(g.active, false, 'the original task alone carries no completion condition');
	g.noteInstruction(REAL_BTW);
	eq(g.active, true, 'the mid-run /btw「直到ci pass」arms it');

	const v0 = g.evaluate();
	ok(!!v0 && !v0.satisfied && v0.reason === 'no-trigger', 'nothing pushed yet -> no-trigger');

	g.noteToolResult(29, 'run_terminal', { command: PUSH_CMD }, 'pushed ps22', true);
	const v1 = g.evaluate();
	ok(!!v1 && !v1.satisfied && v1.reason === 'no-status', 'pushed but never looked -> no-status');
	ok(!!v1?.lastTrigger && v1.lastTrigger.step === 29, 'the evidence points at the real push step');

	g.noteToolResult(31, 'poll', { command: POLL_CMD }, POLL_RUNNING, false);
	const v2 = g.evaluate();
	ok(!!v2 && !v2.satisfied && v2.reason === 'pending', 'one poll saying "running" -> still not done');
}

// ---------------------------------------------------------------------------
// 5. Stale evidence cannot satisfy a moved tree
// ---------------------------------------------------------------------------
console.log('\n[dod-guard] stale verdicts are ignored');

{
	const g = new DodGuard('修复并推送，直到 ci pass');
	g.noteToolResult(3, 'poll', { command: POLL_CMD }, POLL_CI_PASSED, false);
	const before = g.evaluate();
	ok(!!before?.satisfied,
		'a pass observed with nothing pending is accepted (monitor-only tasks must not be blocked)');

	g.noteToolResult(5, 'run_terminal', { command: PUSH_CMD }, 'ok', true);
	const after = g.evaluate();
	ok(!!after && !after.satisfied && after.reason === 'no-status',
		'the earlier pass is stale once a new patchset is pushed');
}

{
	const g = new DodGuard('修复并推送，直到 ci pass');
	g.noteToolResult(1, 'run_terminal', { command: PUSH_CMD }, 'ok', true);
	g.noteToolResult(2, 'poll', { command: POLL_CMD }, POLL_CI_PASSED, false);
	ok(!!g.evaluate()?.satisfied, 'pass after the push satisfies it');
	g.noteToolResult(3, 'edit_file', { path: 'a.cpp' }, 'written', true);
	const v = g.evaluate();
	ok(!!v && !v.satisfied, 'editing code after a pass invalidates that pass');
}

// ---------------------------------------------------------------------------
// 5b. Async wait: pending observations block a conclusion (§ below)
// ---------------------------------------------------------------------------
console.log('\n[dod-guard] pending async wait is an observation, not an outcome');

{
	// The exact text the poll tool now emits when its wait budget runs out.
	const EXHAUSTED = '⏳ Still running — NOT a failure, just the end of this call\'s wait budget.\n' +
		'No attempt saw the target finish or die: 2 attempt(s) in ~570s (this call was capped at 600s; ' +
		'the requested poll budget was 7930s).\n' +
		'poll_budget_exhausted: call poll again to keep waiting — nothing here says the target terminated.';
	eq(classifyAsyncVerdict(EXHAUSTED), 'pending', 'the new "still running" wording classifies as pending');
	eq(classifyAsyncVerdict('❌ Stopped: poll budget exhausted after 2 attempt(s)'), 'pending',
		'the OLD wording still classifies as pending (logs and older prompts)');

	const g = new DodGuard(REAL_TASK);
	g.noteToolResult(5, 'poll', { command: POLL_CMD }, EXHAUSTED, false);
	const pending = latestPendingWait(g.evidence);
	ok(!!pending, 'a pending observation is reported');
	eq(pending?.step, 5, 'it points at the poll that saw it');

	g.noteToolResult(9, 'poll', { command: POLL_CMD }, POLL_CI_PASSED, false);
	eq(latestPendingWait(g.evidence), undefined, 'a terminal verdict clears it');

	const g2 = new DodGuard(REAL_TASK);
	g2.noteToolResult(3, 'poll', { command: POLL_CMD }, POLL_RUNNING, false);
	eq(latestPendingWait(g2.evidence), undefined,
		'a one-shot status check is a REPORT, not a wait — it must not block a conclusion');

	const g3 = new DodGuard(REAL_TASK);
	g3.noteToolResult(3, 'poll', { command: POLL_CMD, max_attempts: 6 }, POLL_RUNNING, false);
	eq(latestPendingWait(g3.evidence)?.step, 3, 'a poll that MEANT to wait counts as pending');
	g3.noteToolResult(7, 'run_terminal', { command: PUSH_CMD }, 'pushed ps23', true);
	eq(latestPendingWait(g3.evidence), undefined,
		'a new push makes the old observation stale — we are now waiting for something else');

	const msg = renderPendingWaitMessage(pending!, 1, MAX_ASYNC_WAIT_ROUNDS);
	ok(msg.includes('仍在运行'), 'the message says the target is still running');
	ok(msg.includes('poll_budget_exhausted') || msg.includes('继续 poll'), 'it tells the model to keep polling');
	ok(msg.includes('job') && msg.includes('1→2→4→8→16→32'),
		'it suggests a finer grain and spells out the doubling wait ladder');
	ok(msg.includes('max_delay') && msg.includes('固定值'),
		'it warns that max_delay == initial_delay would flatten the ladder');
	ok(msg.includes('没有任何证据'), 'it states the epistemic reason, not a rule number');
}

// ---------------------------------------------------------------------------
// 6. Terminal states
// ---------------------------------------------------------------------------
console.log('\n[dod-guard] terminal states');

{
	const g = new DodGuard(REAL_BTW);
	g.noteToolResult(1, 'run_terminal', { command: PUSH_CMD }, 'ok', true);
	g.noteToolResult(2, 'poll', { command: POLL_CMD }, POLL_CI_PASSED, false);
	const v = g.evaluate();
	ok(!!v?.satisfied && v.reason === 'success', 'a confirmed pass satisfies the condition');
}

{
	const g = new DodGuard(REAL_BTW);
	g.noteToolResult(1, 'run_terminal', { command: PUSH_CMD }, 'ok', true);
	g.noteToolResult(2, 'poll', { command: POLL_CMD }, POLL_CI_FAILED, false);
	const v = g.evaluate();
	ok(!!v && !v.satisfied && v.reason === 'failure', 'a failed CI does not satisfy it either');
	const msg = renderDodGuardMessage(v!);
	ok(msg.includes('先修'), 'the message tells the model to FIX, not to keep waiting');
}

{
	const g = new DodGuard(REAL_BTW);
	g.noteToolResult(1, 'run_terminal', { command: PUSH_CMD }, 'rejected: no new changes', false);
	eq(g.evaluate()?.reason, 'no-trigger', 'a rejected push did not start anything');
}

{
	// "Watch change 377036 until it passes" — the CI run was started before this run.
	const g = new DodGuard('帮我盯着 377036，直到 ci pass');
	g.noteToolResult(1, 'poll', { command: POLL_CMD }, POLL_CI_PASSED, false);
	const v = g.evaluate();
	ok(!!v?.satisfied, 'monitoring-only tasks are judged by the query, not blamed for no trigger');
}

// ---------------------------------------------------------------------------
// 7. Budget: bounded push-back, re-armed by real work
// ---------------------------------------------------------------------------
console.log('\n[dod-guard] guard budget');

{
	const g = new DodGuard(REAL_BTW);
	g.noteToolResult(1, 'run_terminal', { command: PUSH_CMD }, 'ok', true);
	g.noteToolResult(2, 'poll', { command: POLL_CMD }, POLL_RUNNING, false);
	for (let i = 0; i < MAX_DOD_GUARD_ROUNDS; i++) {
		const v = g.evaluate();
		ok(!!v && !v.satisfied && v.exhausted === false, `round ${i + 1}: guard still pushes back`);
		g.countRound();
	}
	const last = g.evaluate();
	ok(!!last?.exhausted, 'after MAX_DOD_GUARD_ROUNDS the guard stops insisting (handoff instead)');
	ok((last?.rounds ?? 0) === MAX_DOD_GUARD_ROUNDS, 'the spent rounds are reported');

	// A new patchset is real work: it earns a new budget.
	g.noteToolResult(20, 'run_terminal', { command: PUSH_CMD }, 'pushed ps23', true);
	ok(g.evaluate()?.exhausted === false, 'a NEW trigger re-arms the guard budget');
}

// ---------------------------------------------------------------------------
// 8. The message itself
// ---------------------------------------------------------------------------
console.log('\n[dod-guard] injected message');

{
	const g = new DodGuard(REAL_BTW);
	g.noteToolResult(29, 'run_terminal', { command: PUSH_CMD }, 'ok', true);
	const msg = renderDodGuardMessage(g.evaluate()!);
	ok(msg.includes('直到ci pass'), 'it quotes the user\'s own condition');
	ok(msg.includes('step 29'), 'it cites the step that triggered');
	ok(msg.includes('job'), 'it tells the model to watch the JOB, not the whole run');
	ok(msg.includes('剩余时间'), 'it explicitly refuses the "no session time left" excuse seen in the logs');
	ok(msg.includes('继续 poll'), 'it says waiting is not a reason to conclude');
	ok(msg.includes('不要收尾'), 'it states plainly that concluding is not allowed');
	ok(!msg.includes('null'), 'no undefined values leak into the prompt');
}

// ---------------------------------------------------------------------------
// 9. Handoff: identifiers, content, single file per run
// ---------------------------------------------------------------------------
console.log('\n[handoff] identifiers and rendering');

const events = (() => {
	const g = new DodGuard(REAL_BTW);
	g.noteToolResult(29, 'run_terminal', { command: PUSH_CMD }, 'pushed', true);
	g.noteToolResult(30, 'run_terminal', { command: TRIGGER_CI_CMD }, 'success: true', true);
	g.noteToolResult(31, 'poll', { command: POLL_CMD }, POLL_RUNNING, false);
	return g.evidence;
})();

{
	const h = extractAsyncHandles(events);
	ok(h.changes.includes('377036'), 'the change number is extracted from the trigger command');
	ok(h.runs.includes('4004'), 'the run_iid is extracted');
	ok(h.runinfos.includes('5909975'), 'the pipeline_runinfo_id is extracted');
	ok(h.patchsets.includes('22'), 'the patchset number is extracted');
}

{
	const verdict: IDodVerdict = {
		commitment: { phrase: '直到ci pass', source: 'instruction' },
		satisfied: false,
		reason: 'pending',
		lastTrigger: events.find(e => e.kind === 'trigger'),
		lastStatus: events.find(e => e.kind === 'status'),
		rounds: 3,
		exhausted: true,
	};
	const md = renderHandoffMarkdown({
		task: `${REAL_TASK} / ${REAL_BTW}`,
		workingDirectory: '/work/ronghua.zhou/code/kurama',
		verdict,
		events,
		now: new Date(Date.UTC(2026, 11, 10, 8, 25, 0)),
		model: 'deepseek-flash',
	});
	ok(md.startsWith('# 未完成的异步任务：接手清单'), 'the file leads with what it is');
	ok(md.includes('直到ci pass'), 'it records the unmet condition');
	ok(md.includes('未达成'), 'it states the DoD was NOT met');
	ok(md.includes('5909975') && md.includes('4004'), 'it carries the identifiers a human would need');
	ok(md.includes('| step | 类型 | 工具 | 判定 | 摘要 |'), 'it tabulates the evidence');
	ok(md.includes('`poll`'), 'the evidence table names the tools');
	ok(md.includes('ci go'), 'the resume steps name the trigger keyword');
	ok(md.includes('1.5–3 小时') && md.includes('build') && md.includes('11 小时'),
		'it records the measured time budget, so the next run does not guess again');
	ok(md.includes('2026-12-10 08:25:00 UTC'), 'the timestamp is UTC and deterministic');
}

{
	const written: Array<{ path: string; content: string }> = [];
	const log = new HandoffLog('/tmp/handoffs-test', { write: (p, c) => written.push({ path: p, content: c }) },
		() => new Date(Date.UTC(2026, 11, 10, 8, 25, 0)));
	const base = {
		task: 'kurama caps 4.3 ci',
		workingDirectory: '/work/ronghua.zhou/code/kurama',
		verdict: { commitment: { phrase: '直到ci pass', source: 'instruction' as const }, satisfied: false, reason: 'pending' as const, rounds: 3, exhausted: true },
		events,
	};
	const p1 = log.record(base);
	const p2 = log.record(base);
	eq(written.length, 2, 'each record writes through the injected sink');
	eq(p1, p2, 'the same run keeps ONE handoff file instead of piling up duplicates');
	ok(!!p1 && p1.startsWith('/tmp/handoffs-test/'), 'the file lands in the configured directory');
	ok(!!p1 && /\d{8}-\d{6}-kurama-caps-4-3-ci\.md$/.test(p1), 'the name is stamp + ascii slug');
	eq(log.lastPath, p1, 'lastPath reports where it went');
}

{
	const log = new HandoffLog('/nope', { write: () => { throw new Error('disk full'); } });
	const p = log.record({
		task: 't', workingDirectory: '/w',
		verdict: { commitment: { phrase: 'x', source: 'task' }, satisfied: false, reason: 'pending', rounds: 1, exhausted: true },
		events: [],
	});
	eq(p, undefined, 'a failed write returns undefined instead of throwing (never breaks a run)');
}

{
	eq(handoffSlug('kurama caps 4.3 ci'), 'kurama-caps-4-3-ci', 'slug keeps ascii, collapses the rest');
	eq(handoffSlug('修复 gui 崩溃'), 'gui', 'non-ascii is dropped, the rest survives');
	eq(handoffSlug('中文任务'), 'task', 'a purely non-ascii task falls back to "task"');
	ok(handoffSlug('a'.repeat(120)).length <= 40, 'the slug is length-bounded');
	eq(handoffStamp(new Date(Date.UTC(2026, 0, 2, 3, 4, 5))), '20260102-030405', 'stamp is UTC yyyymmdd-HHMMSS');
	eq(handoffPath('/d', 'ci', new Date(Date.UTC(2026, 0, 2, 3, 4, 5))), '/d/20260102-030405-ci.md', 'path layout');
}

// ---------------------------------------------------------------------------
// 10. Replay of the real 377036 sequence
// ---------------------------------------------------------------------------
console.log('\n[dod-guard] replay: kurama 377036 (ps22 → CI pending → failed → fixed → pass)');

{
	const g = new DodGuard(REAL_TASK);
	g.noteInstruction(REAL_BTW);
	g.noteToolResult(29, 'run_terminal', { command: PUSH_CMD }, 'ps22 pushed', true);
	g.noteToolResult(30, 'run_terminal', { command: TRIGGER_CI_CMD }, '{"success":true}', true);
	g.noteToolResult(31, 'poll', { command: POLL_CMD }, POLL_RUNNING, false);

	const atWalkAway = g.evaluate()!;
	ok(!atWalkAway.satisfied && atWalkAway.reason === 'pending',
		'the exact state the agent walked away from is refused by the guard');
	ok(renderDodGuardMessage(atWalkAway).includes('step 31'), 'the refusal cites the poll that said running');

	// What the CI actually reported later.
	g.noteToolResult(40, 'poll', { command: POLL_CMD }, POLL_CI_FAILED, false);
	const afterFail = g.evaluate()!;
	ok(!afterFail.satisfied && afterFail.reason === 'failure', 'the later failure is caught instead of being missed');

	// Fix + re-push + poll again.
	g.noteToolResult(55, 'edit_file', { path: 'math_to_efvm.mlir' }, 'ok', true);
	g.noteToolResult(56, 'run_terminal', { command: PUSH_CMD }, 'ps23 pushed', true);
	const afterFix = g.evaluate()!;
	ok(!afterFix.satisfied && afterFix.reason === 'no-status',
		'a fix + re-push needs its own verdict: the old failure no longer decides it');
	g.noteToolResult(60, 'poll', { command: POLL_CMD }, POLL_CI_PASSED, false);
	const done = g.evaluate()!;
	ok(done.satisfied, 'only a fresh terminal pass ends the task');
}

// ---------------------------------------------------------------------------
console.log(`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
