/*---------------------------------------------------------------------------------------------
 *  Unit tests: progress guard (stagnation + verification ceiling)
 *
 *  Two loops burned ~45 h in the task logs:
 *
 *   1. verification ping-pong — `verificationRounds` was reset by every tool call,
 *      so "answer → verify → re-run the same check → answer" never ended
 *      (2109 rounds / 4723 steps / 8.28 h in one task);
 *   2. identical repeated actions — the same command ran 451x / 308x / 98x with
 *      byte-identical output, and `consecutiveToolOnlySteps` never fired because
 *      the model emitted text between repeats.
 *
 *  Contracts asserted here:
 *    1. same action + same result  -> counted as a repeat, then stagnant
 *    2. same action + DIFFERENT result -> progress (a poll that finally passes)
 *    3. different action -> progress
 *    4. `poll` is exempt (its repetition is the tool's own cadence)
 *    5. argument key order does not create a false "different action"
 *    6. a repeat does NOT refresh the verification budget
 *
 *  Run:
 *    npm run test:progress-guard
 *--------------------------------------------------------------------------------------------*/

import {
	MAX_REASONING_LOOP_ROUNDS,
	MAX_STAGNATION_NUDGES,
	MAX_TOTAL_VERIFICATION_ROUNDS,
	ProgressTracker,
	STAGNATION_MIN_REPEATS,
	isRepeatedReasoning,
	renderReasoningLoopNudge,
	resultDigest,
	stagnationMessage,
	stagnationNudgeMessage,
	toolCallSignature,
} from 'vs/workbench/contrib/agent/common/agentProgressGuard';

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

// ---------------------------------------------------------------------------
// 1. Signatures and digests
// ---------------------------------------------------------------------------
console.log('\n[progress-guard] signatures and digests');

eq(toolCallSignature('run_terminal', { command: 'ls' }),
	toolCallSignature('run_terminal', { command: 'ls' }),
	'the same call produces the same signature');
ok(toolCallSignature('run_terminal', { command: 'ls' }) !== toolCallSignature('run_terminal', { command: 'ls -a' }),
	'a different argument produces a different signature');
eq(toolCallSignature('run_terminal', { a: 1, b: 2 }), toolCallSignature('run_terminal', { b: 2, a: 1 }),
	'argument key order does not change the signature');
eq(toolCallSignature('t', { x: { p: 1, q: 2 } }), toolCallSignature('t', { x: { q: 2, p: 1 } }),
	'nested key order does not change the signature');
ok(toolCallSignature('a', {}) !== toolCallSignature('b', {}), 'the tool name is part of the signature');

eq(resultDigest('same'), resultDigest('same'), 'identical results share a digest');
ok(resultDigest('same') !== resultDigest('different'), 'different results have different digests');
ok(resultDigest('') !== resultDigest('x'), 'empty and non-empty results differ');
ok(resultDigest('a'.repeat(100000)).length < 40, 'a huge result still yields a short digest');

// ---------------------------------------------------------------------------
// 2. THE BUG: same action + same result is stagnation
// ---------------------------------------------------------------------------
console.log('\n[progress-guard] identical repeats are detected');

{
	const t = new ProgressTracker();
	const args = { command: 'bash run.sh && python3 verify.py' };
	const out = 'pipeline_rc=0 verify: OK dirty=0';

	const first = t.record('run_terminal', args, out);
	eq(first.repeated, false, 'the first execution is not a repeat');
	eq(first.streak, 1, 'the streak starts at 1');
	eq(first.stagnant, false, 'one execution is not stagnation');
	eq(t.madeProgress, true, 'the first execution counts as progress');

	let last = first;
	for (let i = 2; i <= STAGNATION_MIN_REPEATS; i++) {
		last = t.record('run_terminal', args, out);
	}
	eq(last.streak, STAGNATION_MIN_REPEATS, `the streak reaches ${STAGNATION_MIN_REPEATS}`);
	eq(last.stagnant, true, 'the run is declared stagnant at the threshold');
	eq(t.madeProgress, false, 'a stagnant step is NOT progress (so it cannot refresh the budget)');
}

{
	// The exact shape from the logs: 451 identical executions.
	const t = new ProgressTracker();
	const args = { command: 'cd ~/.agents/skills/gcu500-simt && bash run.sh' };
	let stagnantAt = 0;
	for (let i = 1; i <= 451; i++) {
		const v = t.record('run_terminal', args, 'pipeline_rc=0 verify: OK');
		if (v.stagnant && !stagnantAt) stagnantAt = i;
	}
	eq(stagnantAt, STAGNATION_MIN_REPEATS, 'the 451x loop is caught at the threshold, not at 451');
}

// ---------------------------------------------------------------------------
// 3. Same action but a CHANGING result is real progress
// ---------------------------------------------------------------------------
console.log('\n[progress-guard] a changing result is progress, not a loop');

{
	const t = new ProgressTracker();
	const args = { command: 'runinfo 5646477' };
	const v1 = t.record('run_terminal', args, 'status: running');
	const v2 = t.record('run_terminal', args, 'status: running');
	const v3 = t.record('run_terminal', args, 'status: passed');
	eq(v1.streak, 1, 'first observation');
	eq(v2.streak, 2, 'an unchanged observation repeats');
	eq(v3.streak, 1, 'a CHANGED result resets the streak');
	eq(v3.stagnant, false, 'a changed result is never stagnation');
	eq(t.madeProgress, true, 'a changed result is progress');
}

{
	// A build that keeps failing with a DIFFERENT error each time is progress:
	// the agent is learning something new on every attempt.
	const t = new ProgressTracker();
	for (let i = 0; i < 20; i++) {
		const v = t.record('run_terminal', { command: 'make' }, `error: undefined reference to sym_${i}`);
		eq(v.stagnant, false, `attempt ${i + 1} with a new error is not stagnation`);
	}
}

// ---------------------------------------------------------------------------
// 4. Different actions are progress
// ---------------------------------------------------------------------------
console.log('\n[progress-guard] different actions are progress');

{
	const t = new ProgressTracker();
	t.record('read_file', { path: 'a.ts' }, 'contents A');
	const v = t.record('read_file', { path: 'b.ts' }, 'contents A');
	eq(v.streak, 1, 'a different path is a different action');
	eq(v.stagnant, false, 'reading another file is not stagnation');
}

// ---------------------------------------------------------------------------
// 5. `poll` is exempt
// ---------------------------------------------------------------------------
console.log('\n[progress-guard] poll is exempt from stagnation');

{
	const t = new ProgressTracker();
	const args = { command: 'runinfo 123', initial_delay: 30 };
	let v = t.record('poll', args, 'status: running');
	for (let i = 0; i < 50; i++) {
		v = t.record('poll', args, 'status: running');
	}
	eq(v.stagnant, false, 'a poll waiting on an unchanged status is never stagnation');
	eq(v.streak, 0, 'poll does not accumulate a streak');
}

{
	// A poll must also not mask a real loop in the tool that follows it.
	const t = new ProgressTracker();
	t.record('poll', { command: 'x' }, 'running');
	t.record('run_terminal', { command: 'y' }, 'same');
	const v = t.record('run_terminal', { command: 'y' }, 'same');
	eq(v.streak, 2, 'the streak still builds across an intervening poll');
}

// ---------------------------------------------------------------------------
// 6. reset() forgets the streak (used after a /btw supersede)
// ---------------------------------------------------------------------------
console.log('\n[progress-guard] reset');

{
	const t = new ProgressTracker();
	const args = { command: 'z' };
	for (let i = 0; i < STAGNATION_MIN_REPEATS; i++) t.record('run_terminal', args, 'same');
	eq(t.madeProgress, false, 'stagnant before the reset');
	t.reset();
	eq(t.currentStreak, 0, 'reset clears the streak');
	const v = t.record('run_terminal', args, 'same');
	eq(v.streak, 1, 'the same action after a reset starts a fresh streak');
	eq(v.stagnant, false, 'and is not immediately stagnant');
}

// ---------------------------------------------------------------------------
// 7. Verification budget: a repeat must not re-arm it
// ---------------------------------------------------------------------------
console.log('\n[progress-guard] verification budget refresh rule');

{
	// Simulate the ping-pong: answer -> verify -> re-run the SAME check -> answer.
	// Before the fix every re-run reset the budget, so this never ended.
	const t = new ProgressTracker();
	const args = { command: 'bash run.sh && python3 verify.py' };
	const out = 'pipeline_rc=0 verify: OK';

	let budgetRefreshes = 0;
	for (let cycle = 0; cycle < 20; cycle++) {
		const v = t.record('run_terminal', args, out);
		if (t.madeProgress) budgetRefreshes++;
		if (v.stagnant) break;
	}
	eq(budgetRefreshes, 1, 'only the FIRST execution refreshes the verification budget');
	ok(budgetRefreshes < 20, 'the ping-pong can no longer re-arm the budget on every cycle');
}

{
	// Real work keeps refreshing the budget.
	const t = new ProgressTracker();
	let refreshes = 0;
	for (let i = 0; i < 10; i++) {
		t.record('run_terminal', { command: `step-${i}` }, `output-${i}`);
		if (t.madeProgress) refreshes++;
	}
	eq(refreshes, 10, 'ten genuinely different steps refresh the budget ten times');
}

// ---------------------------------------------------------------------------
// 8. Constants and message
// ---------------------------------------------------------------------------
console.log('\n[progress-guard] constants and message');

ok(STAGNATION_MIN_REPEATS >= 3 && STAGNATION_MIN_REPEATS <= 20,
	`the stagnation threshold (${STAGNATION_MIN_REPEATS}) is sane`);
ok(MAX_TOTAL_VERIFICATION_ROUNDS >= 10 && MAX_TOTAL_VERIFICATION_ROUNDS <= 200,
	`the run-wide verification ceiling (${MAX_TOTAL_VERIFICATION_ROUNDS}) is sane`);
ok(MAX_TOTAL_VERIFICATION_ROUNDS > 2,
	'the run-wide ceiling is looser than the per-conclusion budget (2), so normal work is unaffected');

const msg = stagnationMessage(6, 'run_terminal');
ok(msg.includes('run_terminal'), 'the message names the repeated tool');
ok(msg.includes('6'), 'the message reports the repeat count');
ok(msg.includes('Stopping'), 'the message says the run is stopping');
ok(msg.includes('decision'), 'the final stop asks the user for a decision instead of walking away');

// The nudge is what keeps the run alive: a repeat is a MODEL failure, and the
// agent must tell the model to change approach rather than abandon the task
// (session_1797813385597_ds3x31 stopped on the first verdict with nothing done).
ok(MAX_STAGNATION_NUDGES >= 1 && MAX_STAGNATION_NUDGES <= 10,
	`the nudge budget (${MAX_STAGNATION_NUDGES}) is sane`);
const nudge = stagnationNudgeMessage(6, 'run_terminal', 1, MAX_STAGNATION_NUDGES);
ok(nudge.includes('run_terminal'), 'the nudge names the repeated tool');
ok(nudge.includes('6'), 'the nudge reports the repeat count');
ok(nudge.includes('DIFFERENT'), 'the nudge tells the model to change approach');
ok(nudge.includes('NOT finished'), 'the nudge says the task is not finished yet');
ok(nudge.includes('blocked'), 'the nudge allows stopping only when genuinely blocked on a decision');
ok(!nudge.includes('Stopping here'), 'the nudge does not tell the run to stop');

// ---------------------------------------------------------------------------
// 9. Cross-step reasoning loop (the retry of session_1797813385597_ds3x31)
// ---------------------------------------------------------------------------
console.log('\n[progress-guard] cross-step reasoning loop');

const STUCK = [
	'The build dir `cmake_build_gcu500_37` is stale — it was configured against an older source tree.',
	'Wait — actually the errors are in ConvertLayoutOpToLLVM.cpp which is a source file in the current tree.',
	'Let me check whether the build dir is actually usable.',
	'Let me check the git log for the triton submodule pointer.',
].join('\n');

ok(isRepeatedReasoning(STUCK, STUCK), 'a byte-identical reasoning block is a repeat');
ok(isRepeatedReasoning(STUCK, `I keep repeating the same command.\n${STUCK}`),
	'a repeat with a new opening line is still a repeat (the session shape)');
ok(!isRepeatedReasoning(STUCK, 'A completely different plan:\n- read the file\n- run the build\n- push the patch'),
	'different reasoning is not a repeat');
ok(!isRepeatedReasoning(undefined, STUCK), 'the first step has nothing to repeat');
ok(!isRepeatedReasoning(STUCK, undefined), 'a step without reasoning is not a repeat');
ok(!isRepeatedReasoning('Let me check.', 'Let me check.'),
	'a one-line reasoning block is normal planning, not a loop');
ok(!isRepeatedReasoning(STUCK, STUCK.split('\n').slice(0, 2).join('\n')),
	'a short block is not a loop even when it matches');

const loopNudge = renderReasoningLoopNudge(1, MAX_REASONING_LOOP_ROUNDS, 'run_terminal({"command":"git log"})');
ok(loopNudge.includes('VERBATIM'), 'the nudge says the reasoning repeated verbatim');
ok(loopNudge.includes('git log'), 'the nudge names the call that must not be re-issued');
ok(loopNudge.includes('NOT finished'), 'the nudge says the task is not finished yet');
ok(!loopNudge.includes('Stopping here'), 'the nudge does not tell the run to stop');
ok(MAX_REASONING_LOOP_ROUNDS >= 1 && MAX_REASONING_LOOP_ROUNDS <= 10,
	`the reasoning-loop budget (${MAX_REASONING_LOOP_ROUNDS}) is sane`);

// ---------------------------------------------------------------------------
console.log(`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
