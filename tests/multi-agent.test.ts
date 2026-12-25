/*---------------------------------------------------------------------------------------------
 *  Unit tests: multi-agent workflow framework
 *
 *  Covers:
 *    1. Per-slot environment isolation (HOME / AGENT_HOME / PYTHONPATH /
 *       VIRTUAL_ENV / LD_PRELOAD / LD_LIBRARY_PATH / TRITON_CACHE_DIR / TMPDIR).
 *    2. Workspace isolation (dir mode: separate workspace + scratch dirs).
 *    3. Review verdict parsing (+1 / -1 + reason, fail-closed).
 *    4. Orchestrator: 3 slots, 2-reviewer voting, revision on -1, finalize on
 *       2x +1, fewer-than-3 works (unassigned slots still review), sequential
 *       rounds until all works are done.
 *    5. Prompt contracts for work / review / finalize.
 *
 *  Run:
 *    npx esbuild tests/multi-agent.test.ts --bundle --platform=node --target=node18 \
 *      --format=esm --outfile=/tmp/multi-agent.test.mjs --tsconfig=tsconfig.json \
 *    && node /tmp/multi-agent.test.mjs
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import {
	AgentEnvironment,
	IIsolationSpec,
	IWorkItem,
	IWorkOutput,
	IFinalizeResult,
	IReviewDecision,
	IAgentSlotRunner,
	MultiAgentOrchestrator,
	buildIsolatedEnv,
	parseReviewVerdict,
} from 'vs/workbench/contrib/agent/common/agentMultiAgent';
import {
	buildWorkPrompt,
	buildReviewPrompt,
	buildFinalizePrompt,
	extractUrl,
} from '../vs-core/node-runtime/multiAgentRunner';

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

function tmpRoot(tag: string): string {
	return fs.mkdtempSync(nodePath.join(os.tmpdir(), `ma-${tag}-`));
}

function dirSpec(rootDir: string, over: Partial<IIsolationSpec> = {}): IIsolationSpec {
	return {
		mode: 'dir',
		baseDir: rootDir,
		rootDir,
		...over,
	};
}

function work(id: string, over: Partial<IWorkItem> = {}): IWorkItem {
	return { id, title: `Work ${id}`, description: `Do ${id}`, target: 'none', ...over };
}

// ---------------------------------------------------------------------------
// 1. Environment isolation
// ---------------------------------------------------------------------------

console.log('\n[1] buildIsolatedEnv');
{
	const spec: IIsolationSpec = {
		mode: 'dir',
		baseDir: '/repo',
		rootDir: '/repo/.multi-agent',
		pythonPath: '/opt/venv',
		preloadLibs: ['/opt/tops/lib/libgcusim5.so'],
		libraryPaths: ['/opt/tops/lib'],
		env: { INTERNAL_GCU_SIM: 'DRACO' },
	};
	const env0 = buildIsolatedEnv(spec, 0, '/repo/.multi-agent/agent-1', { PATH: '/usr/bin', HOME: '/home/user' });
	const env1 = buildIsolatedEnv(spec, 1, '/repo/.multi-agent/agent-2', { PATH: '/usr/bin', HOME: '/home/user' });

	eq(env0.HOME, '/repo/.multi-agent/agent-1/.agent-home', 'slot 0 HOME is isolated');
	eq(env1.HOME, '/repo/.multi-agent/agent-2/.agent-home', 'slot 1 HOME is isolated');
	ok(env0.HOME !== env1.HOME, 'two slots never share HOME');
	eq(env0.AGENT_HOME, env0.HOME, 'AGENT_HOME follows HOME');
	eq(env0.AGENT_SLOT, '0', 'AGENT_SLOT is set');
	eq(env1.AGENT_SLOT, '1', 'AGENT_SLOT differs per slot');
	eq(env0.TMPDIR, '/repo/.multi-agent/agent-1/.tmp', 'TMPDIR is isolated');
	eq(env0.TRITON_CACHE_DIR, '/repo/.multi-agent/agent-1/.cache/triton', 'TRITON_CACHE_DIR is isolated');
	eq(env0.VIRTUAL_ENV, '/opt/venv', 'VIRTUAL_ENV is set from pythonPath');
	ok((env0.PYTHONPATH || '').startsWith('/opt/venv'), 'PYTHONPATH starts with pythonPath');
	ok((env0.PATH || '').startsWith('/opt/venv/bin'), 'PATH prepends pythonPath/bin');
	eq(env0.LD_PRELOAD, '/opt/tops/lib/libgcusim5.so', 'LD_PRELOAD carries preload libs');
	eq(env0.LD_LIBRARY_PATH, '/opt/tops/lib', 'LD_LIBRARY_PATH carries library paths');
	eq(env0.INTERNAL_GCU_SIM, 'DRACO', 'explicit env override applied');
	eq(env0.PATH?.includes('/usr/bin'), true, 'inherited PATH preserved');
}

// ---------------------------------------------------------------------------
// 2. Workspace isolation (dir mode)
// ---------------------------------------------------------------------------

console.log('\n[2] AgentEnvironment (dir mode)');
{
	const root = tmpRoot('env');
	const env0 = new AgentEnvironment(0, dirSpec(root));
	const env1 = new AgentEnvironment(1, dirSpec(root));
	await env0.prepare();
	await env1.prepare();

	ok(fs.existsSync(env0.workspaceDir), 'slot 0 workspace created');
	ok(fs.existsSync(env1.workspaceDir), 'slot 1 workspace created');
	ok(env0.workspaceDir !== env1.workspaceDir, 'workspaces are distinct');
	ok(fs.existsSync(nodePath.join(env0.workspaceDir, '.agent-home')), 'slot 0 .agent-home created');
	ok(fs.existsSync(nodePath.join(env0.workspaceDir, '.tmp')), 'slot 0 .tmp created');
	ok(fs.existsSync(nodePath.join(env0.workspaceDir, '.cache', 'triton')), 'slot 0 triton cache created');

	const r0 = await env0.exec('echo "$HOME|$AGENT_SLOT|$PYTHONPATH|$LD_PRELOAD"');
	eq(r0.code, 0, 'exec succeeds');
	ok(r0.stdout.includes(env0.workspaceDir), 'exec sees the isolated HOME');
	ok(r0.stdout.includes('|0|'), 'exec sees AGENT_SLOT=0');

	// A file written by slot 0 is invisible to slot 1.
	await env0.exec('echo secret > marker.txt');
	ok(fs.existsSync(nodePath.join(env0.workspaceDir, 'marker.txt')), 'slot 0 wrote its marker');
	ok(!fs.existsSync(nodePath.join(env1.workspaceDir, 'marker.txt')), 'slot 1 does not see slot 0 marker');

	await env0.dispose();
	await env1.dispose();
	fs.rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 3. Verdict parsing
// ---------------------------------------------------------------------------

console.log('\n[3] parseReviewVerdict');
{
	const p1 = parseReviewVerdict('VOTE: +1\nReason: looks correct and tests pass');
	eq(p1.vote, 1, '+1 parsed');
	eq(p1.reason, 'looks correct and tests pass', 'reason extracted after Reason:');

	const m1 = parseReviewVerdict('VOTE: -1\nReason: missing unit test for the edge case');
	eq(m1.vote, -1, '-1 parsed');
	eq(m1.reason, 'missing unit test for the edge case', '-1 reason extracted');

	const bare = parseReviewVerdict('+1');
	eq(bare.vote, 1, 'bare +1 parsed');
	eq(bare.reason, 'approved', 'bare +1 gets default reason');

	const noVote = parseReviewVerdict('I am not sure about this change');
	eq(noVote.vote, -1, 'no explicit vote fails closed to -1');

	const both = parseReviewVerdict('VOTE: -1 — this is not +1 yet');
	eq(both.vote, -1, 'first token wins when both appear');

	const range = parseReviewVerdict('VOTE: +1\nReason: lines 3-1 are fine');
	eq(range.vote, 1, 'a numeric range like 3-1 does not count as -1');

	const cn = parseReviewVerdict('-1\n理由：缺少回归测试');
	eq(cn.vote, -1, 'Chinese reason label supported');
	eq(cn.reason, '缺少回归测试', 'Chinese reason extracted');
}

// ---------------------------------------------------------------------------
// 4. Orchestrator
// ---------------------------------------------------------------------------

interface IFakeScript {
	/** Verdict for (workId, reviewerSlot, round). Defaults to +1. */
	verdict?: (workId: string, reviewerSlot: number, round: number) => IReviewDecision;
	/** Finalize result for a work. Defaults to success. */
	finalize?: (workId: string) => IFinalizeResult;
	/** Work output for (workId, feedback). */
	work?: (workId: string, feedback?: string) => IWorkOutput;
}

class FakeRunner implements IAgentSlotRunner {
	workCalls: Array<{ workId: string; feedback?: string }> = [];
	reviewCalls: Array<{ workId: string; reviewer: string; round: number }> = [];
	finalizeCalls: string[] = [];
	disposed = false;
	private _reviewRounds = new Map<string, number>();

	constructor(
		readonly slot: { index: number; name: string },
		private readonly _script: IFakeScript,
	) { }

	async runWork(work: IWorkItem, feedback?: string): Promise<IWorkOutput> {
		this.workCalls.push({ workId: work.id, feedback });
		if (this._script.work) return this._script.work(work.id, feedback);
		return { summary: `done ${work.id}${feedback ? ' (revised)' : ''}`, success: true };
	}

	async review(work: IWorkItem, _output: IWorkOutput): Promise<IReviewDecision> {
		const round = (this._reviewRounds.get(work.id) || 0) + 1;
		this._reviewRounds.set(work.id, round);
		this.reviewCalls.push({ workId: work.id, reviewer: this.slot.name, round });
		if (this._script.verdict) return this._script.verdict(work.id, this.slot.index, round);
		return { vote: 1, reason: 'ok' };
	}

	async finalize(work: IWorkItem, _output: IWorkOutput): Promise<IFinalizeResult> {
		this.finalizeCalls.push(work.id);
		if (this._script.finalize) return this._script.finalize(work.id);
		return { success: true, summary: `finalized ${work.id}` };
	}

	dispose(): void {
		this.disposed = true;
	}
}

function makeOrchestrator(
	rootDir: string,
	script: IFakeScript,
	over: { agentCount?: number; maxReviewRounds?: number; onEvent?: (e: any) => void } = {},
) {
	const runners: FakeRunner[] = [];
	const orchestrator = new MultiAgentOrchestrator({
		agentCount: over.agentCount ?? 3,
		maxReviewRounds: over.maxReviewRounds ?? 3,
		isolation: dirSpec(rootDir),
		runnerFactory: (slot) => {
			const r = new FakeRunner(slot, script);
			runners.push(r);
			return r;
		},
		onEvent: over.onEvent,
	});
	return { orchestrator, runners };
}

console.log('\n[4a] 3 works → 3 workers, each reviewed by the other two, 2x +1 → finalize');
{
	const root = tmpRoot('3w');
	const { orchestrator, runners } = makeOrchestrator(root, {});
	const works = [work('w1'), work('w2'), work('w3')];
	const result = await orchestrator.run(works);

	eq(result.results.length, 3, 'all 3 works have a result');
	eq(result.slots.length, 3, '3 slots created');
	ok(result.results.every(r => r.status === 'approved'), 'all works approved');
	ok(result.results.every(r => r.rounds === 1), 'each work approved in round 1');
	ok(result.results.every(r => r.verdicts.length === 2), 'each work got exactly 2 verdicts');
	ok(result.results.every(r => r.verdicts.every(v => v.vote === 1)), 'both reviewers voted +1');
	ok(result.results.every(r => r.verdicts.every(v => v.reviewerSlot !== r.workerSlot)), 'reviewers are the other two slots');
	ok(result.results.every(r => r.finalize?.success === true), 'each approved work was finalized');
	eq(runners.length, 3, '3 runners created');
	ok(runners.every(r => r.disposed), 'all runners disposed');
	// Each slot did exactly one work and reviewed the other two.
	for (const r of runners) {
		eq(r.workCalls.length, 1, `${r.slot.name} did exactly 1 work`);
		eq(r.reviewCalls.length, 2, `${r.slot.name} reviewed the other 2 works`);
		eq(r.finalizeCalls.length, 1, `${r.slot.name} finalized its own work`);
	}
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[4b] -1 with reason → worker revises → re-review → 2x +1 → finalize');
{
	const root = tmpRoot('revise');
	let rejectedOnce = false;
	const { orchestrator, runners } = makeOrchestrator(root, {
		verdict: (workId, reviewerSlot, round) => {
			// Slot 1 rejects w1 on round 1 only.
			if (workId === 'w1' && reviewerSlot === 1 && round === 1) {
				rejectedOnce = true;
				return { vote: -1, reason: 'missing regression test' };
			}
			return { vote: 1, reason: 'ok' };
		},
	});
	const result = await orchestrator.run([work('w1')]);
	const r = result.results[0];

	ok(rejectedOnce, 'slot 1 rejected w1 on round 1');
	eq(r.status, 'approved', 'w1 approved after revision');
	eq(r.rounds, 2, 'took 2 review rounds');
	eq(r.verdicts.length, 4, '2 verdicts per round × 2 rounds');
	eq(r.verdicts.filter(v => v.vote === -1).length, 1, 'exactly one -1 recorded');
	eq(r.verdicts.find(v => v.vote === -1)?.reason, 'missing regression test', '-1 reason preserved');

	const worker = runners.find(x => x.slot.index === 0)!;
	eq(worker.workCalls.length, 2, 'worker ran twice (initial + revision)');
	ok(worker.workCalls[1].feedback?.includes('missing regression test'), 'revision feedback carries the -1 reason');
	eq(worker.finalizeCalls.length, 1, 'finalized once after approval');
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[4c] fewer than 3 works: unassigned slots still created and review');
{
	const root = tmpRoot('1w');
	const { orchestrator, runners } = makeOrchestrator(root, {});
	const result = await orchestrator.run([work('only')]);
	const r = result.results[0];

	eq(result.slots.length, 3, 'all 3 slots created even with 1 work');
	eq(r.workerSlot, 0, 'slot 0 is the worker');
	eq(r.verdicts.length, 2, 'work still gets 2 reviewers');
	eq(r.verdicts.map(v => v.reviewerSlot).sort().join(','), '1,2', 'slots 1 and 2 review');
	eq(runners[0].workCalls.length, 1, 'slot 0 worked');
	eq(runners[1].workCalls.length, 0, 'slot 1 had no work');
	eq(runners[2].workCalls.length, 0, 'slot 2 had no work');
	eq(runners[1].reviewCalls.length, 1, 'slot 1 reviewed');
	eq(runners[2].reviewCalls.length, 1, 'slot 2 reviewed');
	eq(r.status, 'approved', 'work approved');
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[4d] 2 works: slot 2 reviews both, slots 0/1 cross-review');
{
	const root = tmpRoot('2w');
	const { orchestrator, runners } = makeOrchestrator(root, {});
	const result = await orchestrator.run([work('a'), work('b')]);

	eq(result.results.length, 2, '2 results');
	eq(runners[0].workCalls.length, 1, 'slot 0 worked');
	eq(runners[1].workCalls.length, 1, 'slot 1 worked');
	eq(runners[2].workCalls.length, 0, 'slot 2 had no work');
	eq(runners[2].reviewCalls.length, 2, 'slot 2 reviewed both works');
	eq(runners[0].reviewCalls.length, 1, 'slot 0 reviewed the other work');
	eq(runners[1].reviewCalls.length, 1, 'slot 1 reviewed the other work');
	ok(result.results.every(r => r.status === 'approved'), 'both approved');
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[4e] 4 works → sequential rounds (3 then 1) until all done');
{
	const root = tmpRoot('4w');
	const events: any[] = [];
	const { orchestrator } = makeOrchestrator(root, {}, { onEvent: e => events.push(e) });
	const result = await orchestrator.run([work('w1'), work('w2'), work('w3'), work('w4')]);

	eq(result.results.length, 4, 'all 4 works done');
	ok(result.results.every(r => r.status === 'approved'), 'all approved');
	const roundStarts = events.filter(e => e.type === 'round-start');
	eq(roundStarts.length, 2, '2 sequential rounds');
	eq(roundStarts[0].workIds.length, 3, 'round 1 has 3 works');
	eq(roundStarts[1].workIds.length, 1, 'round 2 has 1 work');
	eq(roundStarts[1].workIds[0], 'w4', 'round 2 carries the remaining work');
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[4f] rejected after max review rounds → no finalize');
{
	const root = tmpRoot('rej');
	const { orchestrator, runners } = makeOrchestrator(root, {
		verdict: () => ({ vote: -1, reason: 'still broken' }),
	}, { maxReviewRounds: 2 });
	const result = await orchestrator.run([work('bad')]);
	const r = result.results[0];

	eq(r.status, 'rejected', 'work rejected after max rounds');
	eq(r.rounds, 2, 'stopped at maxReviewRounds');
	eq(r.finalize, undefined, 'rejected work is not finalized');
	eq(runners[0].finalizeCalls.length, 0, 'finalize never called');
	eq(runners[0].workCalls.length, 2, 'worker ran initial + 1 revision');
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[4g] finalize failure → status failed');
{
	const root = tmpRoot('finfail');
	const { orchestrator } = makeOrchestrator(root, {
		finalize: () => ({ success: false, summary: '', error: 'CI failed' }),
	});
	const result = await orchestrator.run([work('w1', { target: 'gerrit' })]);
	eq(result.results[0].status, 'failed', 'finalize failure marks the work failed');
	eq(result.results[0].error, 'CI failed', 'finalize error preserved');
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[4h] review exception fails closed to -1');
{
	const root = tmpRoot('revthrow');
	const { orchestrator } = makeOrchestrator(root, {
		verdict: (workId, reviewerSlot) => {
			if (reviewerSlot === 2) throw new Error('reviewer crashed');
			return { vote: 1, reason: 'ok' };
		},
	}, { maxReviewRounds: 1 });
	const result = await orchestrator.run([work('w1')]);
	const r = result.results[0];
	eq(r.status, 'rejected', 'crashed reviewer rejects the work');
	ok(r.verdicts.some(v => v.vote === -1 && v.reason.includes('reviewer crashed')), 'crash reason recorded');
	fs.rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 5. Prompt contracts
// ---------------------------------------------------------------------------

console.log('\n[5] prompt builders');
{
	const root = tmpRoot('prompt');
	const env = new AgentEnvironment(0, dirSpec(root, { pythonPath: '/opt/venv', preloadLibs: ['/opt/lib.so'] }));
	await env.prepare();

	const wp = buildWorkPrompt(work('w1', { target: 'gerrit', repo: 'kurama', branch: 'main' }), env);
	ok(wp.includes('isolated workspace'), 'work prompt states isolation');
	ok(wp.includes(env.workspaceDir), 'work prompt names the workspace');
	ok(wp.includes('Do NOT push to Gerrit/Gitee yet'), 'work prompt defers finalize until review');
	ok(wp.includes('PYTHONPATH=/opt/venv'), 'work prompt shows python path');
	ok(wp.includes('LD_PRELOAD=/opt/lib.so'), 'work prompt shows preload lib');

	const rp = buildReviewPrompt(work('w1'), { summary: 'changed x', diff: '+a\n-b', success: true }, 'agent-2', 'agent-1');
	ok(rp.includes('READ-ONLY'), 'review prompt is read-only');
	ok(rp.includes('VOTE: +1') && rp.includes('VOTE: -1'), 'review prompt asks for +1/-1');
	ok(rp.includes('+a\n-b'), 'review prompt includes the diff');

	const gp = buildFinalizePrompt(work('w1', { target: 'gerrit', branch: 'main' }), { summary: 'ok', success: true }, env);
	ok(gp.includes('refs/for/main'), 'gerrit finalize prompt pushes to refs/for/<branch>');

	const mp = buildFinalizePrompt(work('w2', { target: 'gitee', branch: 'master' }), { summary: 'ok', success: true }, env);
	ok(mp.includes('Merge Request'), 'gitee finalize prompt creates an MR');
	ok(mp.includes('ci go'), 'gitee finalize prompt triggers CI with ci go');
	ok(mp.includes('monitor CI until it passes'), 'gitee finalize prompt monitors CI');

	eq(extractUrl('see https://gerrit.enflame.cn/c/kurama/+/12345 done', /https?:\/\/[^\s)]+\/c\/[^\s)]+/),
		'https://gerrit.enflame.cn/c/kurama/+/12345', 'gerrit patch URL extracted');
	eq(extractUrl('MR https://gitee.enflame.cn/sw/caps/merge_requests/77', /https?:\/\/[^\s)]+\/merge_requests\/\d+/),
		'https://gitee.enflame.cn/sw/caps/merge_requests/77', 'gitee MR URL extracted');

	await env.dispose();
	fs.rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
