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
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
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
	gateReviewDecision,
	hasReviewEvidence,
	decisionVerdict,
	outputFingerprint,
	shouldUseMultiAgent,
	detectRepositories,
} from 'vs/workbench/contrib/agent/common/agentMultiAgent';
import {
	MultiAgentTrace,
	traceDirFor,
	findTraceDir,
	listTraceDirs,
	readTraceEvents,
	readTraceMeta,
	renderTraceMarkdown,
	summarizeTrace,
	nextTraceAction,
} from 'vs/workbench/contrib/agent/common/agentMultiAgentTrace';
import {
	buildDecomposePrompt,
	parseDecomposedWorks,
	extractJsonArray,
} from '../vs-core/node-runtime/multiAgentPlanner';
import {
	buildWorkPrompt,
	buildReviewPrompt,
	buildFinalizePrompt,
	extractUrl,
	parseCiStatus,
	exportWorkspacePatch,
	resolveFinalizeOutcome,
	workArtifactsDir,
} from '../vs-core/node-runtime/multiAgentRunner';
import {
	stripAnsi,
	displayWidth,
	truncateToWidth,
	padToWidth,
	wrapToWidth,
	computeGrid,
	renderScreen,
	formatStatusBar,
	ITuiState,
} from 'vs/workbench/contrib/agent/common/agentMultiAgentTui';
import { MultiAgentTui } from '../vs-core/node-runtime/multiAgentTui';
import { PinnedFooter } from '../vs-core/node-runtime/pinnedFooter';
import {
	TERMINAL_RESTORE_SEQUENCE,
	markTerminalOwned,
	terminalOwned,
	restoreTerminalSync,
} from '../vs-core/node-runtime/terminalState';
import { defaultMultiAgentRoot } from 'vs/workbench/contrib/agent/common/agentConfig';
import { AgentSessionManager } from 'vs/workbench/contrib/agent/common/agentSessions';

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
	/** Diff each reviewer was shown, per round — proves revisions are re-reviewed. */
	reviewedDiffs: Array<{ workId: string; reviewer: string; round: number; diff?: string }> = [];
	/** Probe hints handed to a reviewer (INCONCLUSIVE → probe round). */
	reviewHints: Array<{ workId: string; reviewer: string; round: number; hint: string }> = [];
	patchExportCalls: string[] = [];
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

	async review(work: IWorkItem, output: IWorkOutput, hint?: string): Promise<IReviewDecision> {
		const round = (this._reviewRounds.get(work.id) || 0) + 1;
		this._reviewRounds.set(work.id, round);
		this.reviewCalls.push({ workId: work.id, reviewer: this.slot.name, round });
		this.reviewedDiffs.push({ workId: work.id, reviewer: this.slot.name, round, diff: output.diff });
		if (hint) this.reviewHints.push({ workId: work.id, reviewer: this.slot.name, round, hint });
		if (this._script.verdict) return this._script.verdict(work.id, this.slot.index, round);
		return { vote: 1, reason: 'ok' };
	}

	async exportPatch(work: IWorkItem): Promise<string | undefined> {
		this.patchExportCalls.push(work.id);
		return `/tmp/iso/patches/${work.id}.patch`;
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

console.log('\n[4b2] a -1 revision is re-reviewed with the UPDATED patch');
{
	const root = tmpRoot('revise-diff');
	const { orchestrator, runners } = makeOrchestrator(root, {
		work: (workId, feedback) => ({
			summary: feedback ? 'added the regression test' : 'first attempt',
			diff: feedback ? '+added regression test' : '+first attempt',
			success: true,
		}),
		verdict: (workId, reviewerSlot, round) =>
			round === 1 && reviewerSlot === 1
				? { vote: -1, reason: 'no regression test' }
				: { vote: 1, reason: 'ok' },
	});
	const result = await orchestrator.run([work('w1')]);
	eq(result.results[0].status, 'approved', 'revised work approved');

	// Round 1: both reviewers saw the first diff. Round 2: both saw the update.
	for (const reviewer of [1, 2]) {
		const seen = runners[reviewer].reviewedDiffs.filter(d => d.workId === 'w1');
		ok(seen.some(d => d.round === 1 && d.diff === '+first attempt'), `reviewer ${reviewer} saw the first patch`);
		ok(seen.some(d => d.round === 2 && d.diff === '+added regression test'), `reviewer ${reviewer} re-reviewed the UPDATED patch`);
	}
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[4b3] rejected work still exports its patch (a -1 never discards the change)');
{
	const root = tmpRoot('rejpatch');
	const { orchestrator, runners } = makeOrchestrator(root, {
		verdict: () => ({ vote: -1, reason: 'still broken' }),
		work: (workId) => ({ summary: `edited ${workId}`, diff: '+attempt', success: true }),
	}, { maxReviewRounds: 2 });
	const result = await orchestrator.run([work('bad')]);
	const r = result.results[0];

	eq(r.status, 'rejected', 'work rejected after max rounds');
	eq(runners[0].patchExportCalls.length, 1, 'the rejected work exported its patch once');
	eq(r.patchFile, '/tmp/iso/patches/bad.patch', 'the rejected result carries the patch path');
	eq(runners[0].finalizeCalls.length, 0, 'rejected work is still not finalized');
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
	ok(rp.includes('VERDICT: PASS | FAIL | INCONCLUSIVE'), 'review prompt asks for the structured verdict');
	ok(rp.includes('CHECKS:') && rp.includes('ISSUES:'), 'review prompt asks for checks + issues');
	ok(rp.includes('NOT evidence'), 'review prompt marks the worker summary as a claim, not evidence');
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
// 6. CI status parsing (monitor CI until pass)
// ---------------------------------------------------------------------------

console.log('\n[6] parseCiStatus');
{
	eq(parseCiStatus('MR created; CI passed'), 'passed', 'CI passed');
	eq(parseCiStatus('CI: success'), 'passed', 'CI success');
	eq(parseCiStatus('pipeline is green'), 'passed', 'pipeline green');
	eq(parseCiStatus('CI failed'), 'failed', 'CI failed');
	eq(parseCiStatus('check failed on gcu500'), 'failed', 'check failed');
	eq(parseCiStatus('CI failed first, then passed after retry'), 'passed', 'last status wins');
	eq(parseCiStatus('CI passed, then a later check failed'), 'failed', 'last status wins (failure)');
	eq(parseCiStatus('MR created, no CI yet'), undefined, 'no status word → undefined');
	eq(parseCiStatus('done'), undefined, 'no CI mention → undefined');

	// Local verification tallies are NOT a CI verdict (session
	// session_1798521883223_hnuj9u failed with `error=CI failed` because the
	// finalize answer reported its own pytest run).
	eq(parseCiStatus('check results: 40 passed, 3 failed'), undefined, 'local pytest tally with "failed" is not a CI failure');
	eq(parseCiStatus('verification check done, 0 failed'), undefined, '"0 failed" is not a CI failure');
	eq(parseCiStatus('CI passed, no failures'), 'passed', '"no failures" does not flip a passed CI');
	eq(parseCiStatus('job summary: 12 tests, 0 errors'), undefined, '"0 errors" is not a CI failure');
}

console.log('\n[6b] resolveFinalizeOutcome: target none never reads a CI verdict');
{
	const withTally = 'Local verification: pytest 40 passed, 3 failed (flaky), then all passed.';

	// The exact regression: a target-none work whose reply mentions a check +
	// a failure tally used to fail with `CI failed` instead of being approved.
	const none = resolveFinalizeOutcome('none', withTally, '/tmp/iso/patches/work-1.patch', undefined);
	eq(none.error, undefined, 'target none ignores CI-ish text when a patch exists');
	eq(none.ciStatus, undefined, 'target none has no CI status');

	// target none with NO patch must still fail loudly (nothing to apply).
	const noneNoPatch = resolveFinalizeOutcome('none', 'done', undefined, undefined);
	ok(!!noneNoPatch.error && noneNoPatch.error.includes('no changes'), 'target none without a patch still fails');

	// A real CI failure on a Gerrit patch still fails.
	const gerrit = resolveFinalizeOutcome('gerrit', 'patch: https://g/git/c/123\nCI failed', '/tmp/p.patch', undefined);
	eq(gerrit.ciStatus, 'failed', 'gerrit target still reads CI failed');
	eq(gerrit.error, 'CI failed', 'gerrit CI failure is still an error');

	// The Gerrit URL + passed CI is a success.
	const gerritOk = resolveFinalizeOutcome('gerrit', 'https://g/git/c/123 — CI passed', undefined, undefined);
	eq(gerritOk.error, undefined, 'gerrit patch URL + CI passed is approved');

	// The LLM/run error always wins.
	const runErr = resolveFinalizeOutcome('none', 'all good', '/tmp/p.patch', 'LLM timeout');
	eq(runErr.error, 'LLM timeout', 'run error is preserved');
}

// ---------------------------------------------------------------------------
// 7. Split-screen TUI (one pane per agent + bottom status bar)
// ---------------------------------------------------------------------------

console.log('\n[7] TUI layout');
{
	eq(JSON.stringify(computeGrid(3, 120)), JSON.stringify({ cols: 3, rows: 1 }), '3 agents on a wide terminal → 3 columns');
	eq(JSON.stringify(computeGrid(3, 80)), JSON.stringify({ cols: 1, rows: 3 }), '3 agents on a narrow terminal → 3 rows');
	eq(JSON.stringify(computeGrid(1, 80)), JSON.stringify({ cols: 1, rows: 1 }), '1 agent → single pane');

	eq(displayWidth('abc'), 3, 'ascii width');
	eq(displayWidth('中文'), 4, 'CJK width counts as 2 per char');
	eq(stripAnsi('\x1b[31mred\x1b[0m'), 'red', 'ANSI stripped');
	eq(truncateToWidth('abcdef', 4), 'abc…', 'truncate appends ellipsis');
	eq(padToWidth('ab', 5), 'ab   ', 'pad to width');
	eq(JSON.stringify(wrapToWidth('abcdef', 3)), JSON.stringify(['abc', 'def']), 'hard wrap');

	const state: ITuiState = {
		title: 'Multi-Agent Workflow',
		round: 1,
		worksTotal: 3,
		worksDone: 1,
		approved: 1,
		cwd: '/work/repo',
		isolationRoot: '/work/repo/.multi-agent',
		agents: [
			{ index: 0, name: 'agent-1', status: 'WORKING w1', lines: ['line a', 'line b'] },
			{ index: 1, name: 'agent-2', status: 'REVIEWING w1', lines: ['reviewing w1'] },
			{ index: 2, name: 'agent-3', status: 'IDLE', lines: [] },
		],
	};

	const bar = formatStatusBar(state, 200);
	ok(bar.includes('cwd: /work/repo'), 'status bar shows working path');
	ok(bar.includes('root: /work/repo/.multi-agent'), 'status bar shows isolation root');
	ok(bar.includes('agent-1: WORKING w1'), 'status bar shows agent-1 status');
	ok(bar.includes('agent-2: REVIEWING w1'), 'status bar shows agent-2 status');
	ok(bar.includes('agent-3: IDLE'), 'status bar shows agent-3 status');
	ok(bar.includes('approved 1/3'), 'status bar shows progress');

	const screen = renderScreen(state, 120, 30);
	const plain = stripAnsi(screen);
	ok(plain.includes('agent-1 [WORKING w1]'), 'pane title shows agent-1 status');
	ok(plain.includes('agent-2 [REVIEWING w1]'), 'pane title shows agent-2 status');
	ok(plain.includes('agent-3 [IDLE]'), 'pane title shows agent-3 status');
	ok(plain.includes('line a'), 'agent-1 log line rendered in its pane');
	ok(plain.includes('reviewing w1'), 'agent-2 log line rendered in its pane');
	ok(plain.includes('cwd: /work/repo'), 'status bar rendered at the bottom');
	ok(screen.startsWith('\x1b[H'), 'render starts at the home cursor');

	const rows = screen.split('\r\n');
	eq(rows.length, 30, 'renders exactly `rows` lines');
	ok(rows.every(r => displayWidth(r.replace(/\x1b\[K$/, '')) === 120), 'every line is exactly `cols` wide');

	// Narrow terminal stacks the panes vertically.
	const narrow = stripAnsi(renderScreen(state, 80, 30));
	ok(narrow.includes('agent-1 [WORKING w1]') && narrow.includes('agent-3 [IDLE]'), 'narrow layout still shows all panes');
}

/** Minimal TTY-ish output stream for the TUI tests. */
class FakeStream {
	isTTY = true;
	columns = 120;
	rows = 30;
	output = '';
	private _handlers = new Map<string, Array<() => void>>();
	write(s: string): boolean { this.output += s; return true; }
	on(ev: string, fn: () => void): void {
		const list = this._handlers.get(ev) || [];
		list.push(fn);
		this._handlers.set(ev, list);
	}
	off(ev: string, fn: () => void): void {
		const list = this._handlers.get(ev) || [];
		this._handlers.set(ev, list.filter(f => f !== fn));
	}
}

console.log('\n[7b] MultiAgentTui controller');
{
	// TTY: split-screen active, alternate screen entered/exited.
	const stream = new FakeStream();
	const tui = new MultiAgentTui({
		enabled: true,
		agentCount: 3,
		cwd: '/work/repo',
		isolationRoot: '/work/repo/.multi-agent',
		worksTotal: 2,
		out: stream as any,
	});
	ok(tui.enabled, 'TUI enabled on a TTY');
	tui.start();
	ok(stream.output.includes('\x1b[?1049h'), 'enters alternate screen');
	ok(stream.output.includes('\x1b[?25l'), 'hides cursor');
	tui.setStatus(0, 'WORKING w1');
	tui.log(0, 'hello from agent-1');
	tui.setRound(1);
	tui.setProgress(1, 1);
	eq(tui.state.agents[0].status, 'WORKING w1', 'status updated');
	ok(tui.state.agents[0].lines.includes('hello from agent-1'), 'log line stored in agent-1 pane');
	eq(tui.state.agents[1].lines.length, 0, 'agent-2 pane untouched');
	tui.stop();
	ok(stream.output.includes('\x1b[?25h'), 'restores cursor');
	ok(stream.output.includes('\x1b[?1049l'), 'leaves alternate screen');

	// Non-TTY: falls back to plain logging.
	const fallback: Array<{ slot: number; name: string; line: string }> = [];
	const plainTui = new MultiAgentTui({
		enabled: true,
		agentCount: 3,
		cwd: '/work/repo',
		isolationRoot: '/work/repo/.multi-agent',
		worksTotal: 1,
		out: { isTTY: false, write: () => true } as any,
		fallbackLog: (slot, name, line) => fallback.push({ slot, name, line }),
	});
	ok(!plainTui.enabled, 'TUI disabled when stdout is not a TTY');
	plainTui.log(1, 'plain line');
	eq(fallback.length, 1, 'fallback logger called');
	eq(fallback[0].name, 'agent-2', 'fallback carries the agent name');
	eq(fallback[0].line, 'plain line', 'fallback carries the line');
}

console.log('\n[7d] MultiAgentTui: Ctrl+C reaches the owner instead of killing the input row');
{
	class FakeInput extends EventEmitter {
		isTTY = true;
		setRawMode(): this { return this; }
		resume(): this { return this; }
		pause(): this { return this; }
		write(): boolean { return true; }
	}

	// With an owner handler: Ctrl+C calls it and readline stays open (the old
	// bug was readline silently closing the interface, leaving a dead input row
	// while the workflow kept running).
	const stream = new FakeStream();
	const input = new FakeInput();
	let interrupts = 0;
	const tui = new MultiAgentTui({
		enabled: true,
		agentCount: 3,
		cwd: '/work/repo',
		isolationRoot: '/work/repo/.multi-agent',
		worksTotal: 1,
		out: stream as any,
		input: input as any,
		onInterrupt: () => { interrupts++; },
	});
	tui.start();
	input.emit('keypress', '\x03', { ctrl: true, name: 'c' });
	eq(interrupts, 1, 'Ctrl+C calls onInterrupt');
	ok(!(tui as any)._rl?.closed, 'readline is not closed by Ctrl+C (the owner decides)');
	tui.stop();

	// Without an owner handler: restore the terminal, then re-raise SIGINT so
	// the process-level handler (or the default kill) still ends the run.
	const stream2 = new FakeStream();
	const input2 = new FakeInput();
	const tui2 = new MultiAgentTui({
		enabled: true,
		agentCount: 3,
		cwd: '/work/repo',
		isolationRoot: '/work/repo/.multi-agent',
		worksTotal: 1,
		out: stream2 as any,
		input: input2 as any,
	});
	tui2.start();
	let raised = 0;
	const onSig = () => { raised++; };
	process.on('SIGINT', onSig);
	input2.emit('keypress', '\x03', { ctrl: true, name: 'c' });
	await new Promise(r => setTimeout(r, 50));
	process.removeListener('SIGINT', onSig);
	eq(raised, 1, 'no handler → SIGINT re-raised on the process');
	ok(stream2.output.includes('\x1b[?1049l'), 'terminal restored before re-raising SIGINT');
}

console.log('\n[7e] orchestrator.cancel() aborts in-flight work (no review / finalize)');
{
	const root = tmpRoot('cancel');
	let releaseWork: (() => void) | undefined;
	let cancelCalls = 0;
	const runners: FakeRunner[] = [];
	const orchestrator = new MultiAgentOrchestrator({
		agentCount: 3,
		maxReviewRounds: 3,
		isolation: dirSpec(root),
		runnerFactory: (slot) => {
			const r = new FakeRunner(slot, {
				work: async (id) => {
					await new Promise<void>(res => { releaseWork = res; });
					return { summary: `done ${id}`, success: true };
				},
			});
			runners.push(r);
			return r;
		},
		onCancel: () => { cancelCalls++; },
	});
	const runPromise = orchestrator.run([work('w1')]);
	while (!releaseWork) await new Promise(r => setTimeout(r, 5));
	orchestrator.queueWork(work('w2'));
	orchestrator.cancel();
	eq(cancelCalls, 1, 'cancel() notifies the owner so slot loops can be aborted');
	releaseWork!();
	const result = await runPromise;
	eq(result.results.length, 1, 'queued work is dropped and the round ends');
	eq(result.results[0].status, 'failed', 'cancelled work is not approved');
	eq(result.results[0].error, 'Cancelled', 'cancelled work carries the Cancelled error');
	ok(runners.every(r => r.reviewCalls.length === 0), 'no review after cancel');
	ok(runners.every(r => r.finalizeCalls.length === 0), 'no finalize after cancel');
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[7c] orchestrator emits review-start / finalize-start');
{
	const root = tmpRoot('events');
	const events: any[] = [];
	const { orchestrator } = makeOrchestrator(root, {}, { onEvent: e => events.push(e) });
	await orchestrator.run([work('w1')]);
	const types = events.map(e => e.type);
	ok(types.includes('review-start'), 'review-start emitted');
	ok(types.includes('finalize-start'), 'finalize-start emitted');
	const rs = events.find(e => e.type === 'review-start');
	eq(rs.reviewers.sort().join(','), '1,2', 'review-start names the two reviewers');
	fs.rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 8. Per-agent working directory isolation (same repo, separate worktrees)
// ---------------------------------------------------------------------------

function makeGitRepo(tag: string): string {
	const dir = tmpRoot(tag);
	spawnSync('git', ['init', '-q'], { cwd: dir });
	spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
	spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
	fs.writeFileSync(nodePath.join(dir, 'a.txt'), 'hello\n');
	fs.writeFileSync(nodePath.join(dir, '.gitignore'), 'node_modules/\n');
	fs.mkdirSync(nodePath.join(dir, 'node_modules', 'pkg'), { recursive: true });
	fs.writeFileSync(nodePath.join(dir, 'node_modules', 'pkg', 'index.js'), 'x');
	spawnSync('git', ['add', 'a.txt', '.gitignore'], { cwd: dir });
	spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
	return dir;
}

console.log('\n[8a] worktree mode: each agent has its own working directory');
{
	const repo = makeGitRepo('wt');
	const root = tmpRoot('wt-root');
	const spec: IIsolationSpec = { mode: 'worktree', baseDir: repo, rootDir: root };
	const env0 = new AgentEnvironment(0, spec);
	const env1 = new AgentEnvironment(1, spec);
	await env0.prepare();
	await env1.prepare();

	ok(fs.existsSync(nodePath.join(env0.workspaceDir, 'a.txt')), 'slot 0 has the repo file');
	ok(fs.existsSync(nodePath.join(env1.workspaceDir, 'a.txt')), 'slot 1 has the repo file');
	ok(env0.workspaceDir !== env1.workspaceDir, 'slots have distinct working directories');

	// Slot 0 edits its own file: slot 1 and the base repo must not see it.
	fs.writeFileSync(nodePath.join(env0.workspaceDir, 'a.txt'), 'changed by slot 0\n');
	eq(fs.readFileSync(nodePath.join(env1.workspaceDir, 'a.txt'), 'utf-8'), 'hello\n', 'slot 1 is unaffected by slot 0 edit');
	eq(fs.readFileSync(nodePath.join(repo, 'a.txt'), 'utf-8'), 'hello\n', 'base repo is unaffected by slot 0 edit');

	// Each slot's git diff only shows its own change.
	const diff0 = await env0.exec('git diff HEAD');
	ok(diff0.stdout.includes('changed by slot 0'), 'slot 0 git diff shows its own change');
	const diff1 = await env1.exec('git diff HEAD');
	eq(diff1.stdout.trim(), '', 'slot 1 git diff is clean');

	// The base repo's working tree stays clean (no workspace pollution).
	const status = spawnSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf-8' });
	eq(status.stdout.trim(), '', 'base repo working tree stays clean');

	await env0.dispose();
	await env1.dispose();
	fs.rmSync(root, { recursive: true, force: true });
	fs.rmSync(repo, { recursive: true, force: true });
}

console.log('\n[8b] copy mode: keeps .git, skips node_modules, base repo untouched');
{
	const repo = makeGitRepo('cp');
	const root = tmpRoot('cp-root');
	const spec: IIsolationSpec = { mode: 'copy', baseDir: repo, rootDir: root };
	const env = new AgentEnvironment(0, spec);
	await env.prepare();

	ok(fs.existsSync(nodePath.join(env.workspaceDir, '.git')), 'copy mode keeps .git (finalize needs git)');
	ok(!fs.existsSync(nodePath.join(env.workspaceDir, 'node_modules')), 'copy mode skips node_modules');
	ok(fs.existsSync(nodePath.join(env.workspaceDir, 'a.txt')), 'copy mode copies repo files');

	fs.writeFileSync(nodePath.join(env.workspaceDir, 'a.txt'), 'changed in copy\n');
	eq(fs.readFileSync(nodePath.join(repo, 'a.txt'), 'utf-8'), 'hello\n', 'base repo unaffected by copy edit');
	const diff = await env.exec('git diff HEAD');
	ok(diff.stdout.includes('changed in copy'), 'copy mode git diff works');

	await env.dispose();
	fs.rmSync(root, { recursive: true, force: true });
	fs.rmSync(repo, { recursive: true, force: true });
}

console.log('\n[8c] container mode requires an image; default root is outside the repo');
{
	const repo = makeGitRepo('ct');
	const root = tmpRoot('ct-root');
	const env = new AgentEnvironment(0, { mode: 'container', baseDir: repo, rootDir: root });
	let threw = false;
	try {
		await env.prepare();
	} catch (err) {
		threw = /containerImage/.test((err as Error).message);
	}
	ok(threw, 'container mode without containerImage throws a clear error');

	const defaultRoot = defaultMultiAgentRoot(repo);
	ok(!defaultRoot.startsWith(repo), 'default isolation root is outside the repo');
	ok(defaultRoot.includes('.agents'), 'default isolation root lives under ~/.agents');
	eq(defaultMultiAgentRoot(repo), defaultMultiAgentRoot(repo), 'default root is stable');
	ok(defaultMultiAgentRoot(repo) !== defaultMultiAgentRoot(repo + '-other'), 'different repos get different roots');

	fs.rmSync(root, { recursive: true, force: true });
	fs.rmSync(repo, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 9. Session error reporting
// ---------------------------------------------------------------------------
console.log('\n[9a] buildReviewPrompt surfaces the worker error to reviewers');
{
	const prompt = buildReviewPrompt(
		work('w1'),
		{ summary: '', success: false, error: 'LLM 500: upstream timeout' },
		'agent-2',
		'agent-1',
	);
	ok(prompt.includes('## Worker error'), 'review prompt has a Worker error section');
	ok(prompt.includes('LLM 500: upstream timeout'), 'review prompt carries the worker error text');
}

console.log('\n[9b] rejected work surfaces the worker error on the result');
{
	const root = tmpRoot('werr');
	const { orchestrator } = makeOrchestrator(root, {
		work: () => ({ summary: '', success: false, error: 'LLM 500: upstream timeout' }),
		verdict: () => ({ vote: -1, reason: 'worker failed' }),
	}, { maxReviewRounds: 1 });
	const result = await orchestrator.run([work('w1')]);
	const r = result.results[0];
	eq(r.status, 'rejected', 'work rejected');
	eq(r.error, 'LLM 500: upstream timeout', 'worker error propagated to the result');
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[9c] AgentSessionManager.saveSession records the error on the session');
{
	const root = tmpRoot('sesserr');
	const sessionsDir = nodePath.join(root, 'sessions');
	const manager = new AgentSessionManager(root, sessionsDir);
	const saved = manager.saveSession(
		manager.generateId(),
		'multi-agent agent-1 work-1',
		'agent' as any,
		[{ role: 'user', content: 'do the work' } as any],
		undefined,
		undefined,
		undefined,
		'LLM 500: upstream timeout',
	);
	eq(saved.error, 'LLM 500: upstream timeout', 'error stored on the returned session');
	const loaded = manager.loadSession(saved.id);
	eq(loaded?.error, 'LLM 500: upstream timeout', 'error persisted to disk');
	fs.rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 10. Finalize patch export + terminal restore + multi-agent session state
// ---------------------------------------------------------------------------
console.log('\n[10a] buildFinalizePrompt (target none) tells the worker a patch is exported');
{
	const prompt = buildFinalizePrompt(work('w1'), { summary: 'done', success: true }, {
		slotIndex: 0, name: 'agent-1', workspaceDir: '/tmp/ws', env: {},
	} as any);
	ok(prompt.includes('patch file'), 'finalize prompt mentions the exported patch file');
	ok(!prompt.includes('No external action is required; report the final result'),
		'the old "do nothing" wording is gone');
}

console.log('\n[10b] exportWorkspacePatch writes the workspace diff to <root>/patches/<work>.patch');
{
	const repo = tmpRoot('patchrepo');
	const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf-8' });
	git('init', '-q');
	git('config', 'user.email', 't@e.com');
	git('config', 'user.name', 't');
	fs.writeFileSync(nodePath.join(repo, 'foo.txt'), 'broken\n');
	git('add', '-A');
	git('commit', '-q', '-m', 'init');

	const root = tmpRoot('patchiso');
	const env = new AgentEnvironment(0, dirSpec(root, { baseDir: repo, mode: 'worktree' }));
	await env.prepare();
	// The isolation layer's scratch dirs must never end up in the patch.
	fs.mkdirSync(nodePath.join(env.workspaceDir, '.agent-home', 'sessions'), { recursive: true });
	fs.writeFileSync(nodePath.join(env.workspaceDir, '.agent-home', 'sessions', 's.json'), '{}');
	fs.writeFileSync(nodePath.join(env.workspaceDir, 'foo.txt'), 'fixed\n');
	fs.writeFileSync(nodePath.join(env.workspaceDir, 'new.txt'), 'brand new\n');

	const { patchFile, diff } = await exportWorkspacePatch(env, 'work-1');
	eq(patchFile, nodePath.join(root, 'patches', 'work-1.patch'), 'patch file path is <root>/patches/<work>.patch');
	ok(!!diff && diff.includes('+fixed'), 'diff carries the edit');
	ok(!!diff && diff.includes('new.txt'), 'diff carries new files');
	ok(!!diff && !diff.includes('.agent-home'), 'diff excludes the isolation scratch dirs');
	ok(!!patchFile && fs.existsSync(patchFile), 'patch file exists on disk');
	ok(!!patchFile && fs.readFileSync(patchFile, 'utf-8').includes('+fixed'), 'patch file holds the diff');

	// A clean workspace exports nothing (so finalize can refuse to say APPROVED).
	await env.exec('git reset -q && rm -f new.txt && git checkout -- foo.txt');
	const clean = await exportWorkspacePatch(env, 'work-2');
	ok(!clean.patchFile, 'clean workspace → no patch file');
	await env.dispose();

	// ---- A worker that COMMITS (or branches) still yields its patch ----
	//
	// session_1798521883223_hnuj9u: the worker committed on a new branch inside
	// its worktree, `git diff HEAD` was empty, so the reviewers saw no diff and
	// finalize exported nothing (`no changes in the isolated workspace`).
	const committedRoot = tmpRoot('patchiso2');
	const env2 = new AgentEnvironment(0, dirSpec(committedRoot, { baseDir: repo, mode: 'worktree' }));
	await env2.prepare();
	ok(!!env2.baseCommit, 'the slot records the commit its workspace started from');
	fs.writeFileSync(nodePath.join(env2.workspaceDir, 'foo.txt'), 'fixed after commit\n');
	fs.writeFileSync(nodePath.join(env2.workspaceDir, 'added_test.py'), 'def test_x(): pass\n');
	await env2.exec('git checkout -q -b user/test/committed-work && git add -A && git -c user.email=t@e.com -c user.name=t commit -q -m "worker commit"');
	eq((await env2.exec('git diff HEAD')).stdout.trim(), '', 'committing leaves `git diff HEAD` empty (the old capture)');

	const committed = await exportWorkspacePatch(env2, 'work-3');
	ok(!!committed.diff && committed.diff.includes('fixed after commit'), 'committed edit is in the patch');
	ok(!!committed.diff && committed.diff.includes('added_test.py'), 'committed new file is in the patch');
	ok(!!committed.patchFile && fs.existsSync(committed.patchFile), 'committed work still writes a patch file');
	await env2.dispose();
	fs.rmSync(committedRoot, { recursive: true, force: true });
	fs.rmSync(root, { recursive: true, force: true });
	fs.rmSync(repo, { recursive: true, force: true });
}

console.log('\n[10c] MultiAgentTui restores the owner\'s raw mode (REPL footer stays usable)');
{
	class RawInput extends EventEmitter {
		isTTY = true;
		isRaw = true;
		rawCalls: boolean[] = [];
		setRawMode(mode: boolean): this { this.isRaw = mode; this.rawCalls.push(mode); return this; }
		resume(): this { return this; }
		pause(): this { return this; }
		write(): boolean { return true; }
	}
	const stream = new FakeStream();
	const input = new RawInput();
	const tui = new MultiAgentTui({
		enabled: true,
		agentCount: 3,
		cwd: '/work/repo',
		isolationRoot: '/work/repo/.multi-agent',
		worksTotal: 1,
		out: stream as any,
		input: input as any,
	});
	tui.start();
	tui.stop();
	// readline.close() restores canonical mode; the TUI must put raw mode back
	// because the owner (REPL footer) had it on before the TUI started.
	eq(input.isRaw, true, 'raw mode is restored to the pre-TUI state');
	ok(input.rawCalls.includes(true), 'setRawMode(true) called after close');

	// Standalone run (raw mode was off): the TUI must leave canonical mode.
	const stream2 = new FakeStream();
	const input2 = new RawInput();
	input2.isRaw = false;
	const tui2 = new MultiAgentTui({
		enabled: true,
		agentCount: 3,
		cwd: '/work/repo',
		isolationRoot: '/work/repo/.multi-agent',
		worksTotal: 1,
		out: stream2 as any,
		input: input2 as any,
	});
	tui2.start();
	tui2.stop();
	eq(input2.isRaw, false, 'standalone run leaves the terminal in canonical mode');
}

console.log('\n[7g] MultiAgentTui.stop() resumes the shared stdin (REPL stays usable)');
{
	// `readline.close()` pauses its input. When the TUI runs on top of the REPL
	// footer, that pause left the footer's readline with no keystrokes at all:
	// the prompt was on screen but Enter did nothing, and the event loop drained
	// so the CLI exited right after the run.
	const stream = new FakeStream();
	let resumes = 0;
	let pauses = 0;
	class FakeInput extends EventEmitter {
		isTTY = true;
		isRaw = false;
		setRawMode(mode: boolean): this { this.isRaw = mode; return this; }
		resume(): this { resumes++; return this; }
		pause(): this { pauses++; return this; }
		write(): boolean { return true; }
	}
	const input = new FakeInput();
	const tui = new MultiAgentTui({
		enabled: true,
		agentCount: 3,
		cwd: '/work/repo',
		isolationRoot: '/work/repo/.multi-agent',
		worksTotal: 1,
		out: stream as any,
		input: input as any,
	});
	tui.start();
	tui.stop();
	ok(resumes > 0, 'stdin is resumed after the TUI stops');
}

console.log('\n[7h] terminalState: exit restores the shell context');
{
	eq(TERMINAL_RESTORE_SEQUENCE.includes('\x1b[r'), true, 'restore resets the DECSTBM scroll region (Enter newlines again)');
	eq(TERMINAL_RESTORE_SEQUENCE.includes('\x1b[?1049l'), true, 'restore leaves the alternate screen');
	eq(TERMINAL_RESTORE_SEQUENCE.includes('\x1b[?25h'), true, 'restore shows the cursor');

	// markTerminalOwned gates the exit hook: without an owner nothing is written.
	markTerminalOwned(false);
	eq(terminalOwned(), false, 'no UI → terminal not owned');
	markTerminalOwned(true);
	eq(terminalOwned(), true, 'a UI owning the terminal marks it owned');
	markTerminalOwned(false);

	// Writing a fake fd: restoreTerminalSync emits the sequence and clears raw.
	const written: string[] = [];
	const fakeOut: any = {
		isTTY: true,
		fd: 42,
		write: (s: string) => { written.push(s); return true; },
	};
	let rawOff = 0;
	const fakeIn: any = { isTTY: true, isRaw: true, setRawMode: (m: boolean) => { if (!m) rawOff++; return fakeIn; } };
	restoreTerminalSync(fakeOut, fakeIn);
	eq(rawOff, 1, 'raw mode is switched off when it is still on');
	// fs.writeSync on a non-fd number would throw; the sequence is checked via the
	// stream write fallback used when fd is not writable.
	const fakeOut2: any = { isTTY: true, write: (s: string) => { written.push(s); return true; } };
	restoreTerminalSync(fakeOut2, { isTTY: false } as any);
}

console.log('\n[7i] PinnedFooter marks terminal ownership (exit hook knows it must restore)');
{
	const out = new FakeStream();
	const input = new (class extends EventEmitter {
		isTTY = true;
		isRaw = false;
		setRawMode(m: boolean): this { this.isRaw = m; return this; }
		resume(): this { return this; }
		pause(): this { return this; }
	})();
	const footer = new PinnedFooter({ out: out as any, input: input as any });
	footer.start();
	eq(terminalOwned(), true, 'an active footer owns the terminal');
	footer.stop();
	eq(terminalOwned(), false, 'stopping the footer releases it');
	footer.dispose();
}

console.log('\n[7j] PinnedFooter scrollback + cursor visibility');
{
	// The DECSTBM scroll region made the terminal DISCARD lines scrolled out of
	// the footer area, so the mouse wheel only ever showed the last page and the
	// cursor on the last row could end up outside the region. Output must scroll
	// normally, and the caret must be shown + positioned on the input row.
	const out = new FakeStream();
	out.rows = 24;
	out.columns = 80;
	const input = new (class extends EventEmitter {
		isTTY = true;
		isRaw = false;
		line = '';
		cursor = 0;
		setRawMode(m: boolean): this { this.isRaw = m; return this; }
		resume(): this { return this; }
		pause(): this { return this; }
	})();
	const footer = new PinnedFooter({ out: out as any, input: input as any });
	footer.start();
	const started = out.output;
	ok(started.includes('\x1b[?25h'), 'the footer shows the cursor (a killed full-screen UI may have hidden it)');
	ok(!/\x1b\[1;\d+r/.test(started), 'the footer does NOT set a DECSTBM scroll region (scrollback stays intact)');

	out.output = '';
	footer.write('line one\nline two\npart');
	ok(out.output.includes('line one\r\n'), 'output lines scroll normally (kept in scrollback)');
	ok(out.output.includes('line two\r\n'), 'second output line written');
	ok(out.output.includes('part\r\n'), 'the trailing partial line is pushed above the footer row');
	ok(!/\x1b\[1;\d+r/.test(out.output), 'writing output never sets a scroll region');
	ok(out.output.includes('\x1b[24;1H'), 'the output is written on the footer row and scrolls from there');

	// Next chunk continues the same partial line: it erases the block first.
	out.output = '';
	footer.write('ial\n');
	ok(out.output.includes('\x1b[J') || out.output.includes('\x1b[24;1H'), 'the previous partial block is erased before rewriting');
	ok(out.output.includes('partial\r\n'), 'the partial line is completed across chunks');

	// The footer redraw puts the caret on the input row.
	out.output = '';
	(footer as any)._inputText = 'abc';
	(footer as any)._cursor = 3;
	(footer as any)._renderFooter();
	ok(/\x1b\[24;1H\x1b\[2K/.test(out.output), 'the footer row is cleared and redrawn');
	ok(/\x1b\[24;\d+H$/.test(out.output), 'the cursor is parked on the caret position in the footer row');
	ok(out.output.includes('\x1b[?25h'), 'the render re-asserts cursor visibility');

	footer.stop();
	ok(!/\x1b\[2;\d+r|\x1b\[1;2\dr/.test(out.output), 'stop never leaves a scroll region behind');
}


console.log('\n[7k] PinnedFooter input history: Up/Down are classic (bash), not prefix search');
{
	const out = new FakeStream();
	out.rows = 24;
	out.columns = 80;
	const input = new (class extends EventEmitter {
		isTTY = true;
		isRaw = false;
		setRawMode(m: boolean): this { this.isRaw = m; return this; }
		resume(): this { return this; }
		pause(): this { return this; }
	})();
	const footer = new PinnedFooter({ out: out as any, input: input as any });
	footer.start();

	// A submitted line becomes a history entry; typing then Up recalls it.
	(footer as any)._rememberLine('/mode');
	(footer.rl as any).line = 'hello';
	(footer.rl as any).cursor = 5;
	(footer as any)._onKeypress({ name: 'up' });
	eq((footer.rl as any).line, '/mode', 'Up recalls the submitted line even with text typed (readline would prefix-search)');
	eq((footer as any)._inputText, '/mode', 'the footer input mirrors the recalled line');

	// Down goes back to what was being typed.
	(footer as any)._onKeypress({ name: 'down' });
	eq((footer.rl as any).line, 'hello', 'Down returns to the draft text');

	// Up twice walks further back, Down walks forward again.
	(footer as any)._rememberLine('second');
	(footer.rl as any).line = '';
	(footer as any)._onKeypress({ name: 'up' });
	eq((footer.rl as any).line, 'second', 'Up recalls the newest entry first');
	(footer as any)._onKeypress({ name: 'up' });
	eq((footer.rl as any).line, '/mode', 'Up again walks to the older entry');
	(footer as any)._onKeypress({ name: 'down' });
	eq((footer.rl as any).line, 'second', 'Down walks forward again');

	// A modifier or a different key is not history navigation.
	(footer.rl as any).line = 'typed';
	(footer as any)._onKeypress({ name: 'up', ctrl: true });
	eq((footer.rl as any).line, 'typed', 'Ctrl+Up is not history navigation');
	footer.dispose();
}

console.log('\n[7l] PinnedFooter history through the REAL keypress path (readline also listens)');
{
	// Regression: readline registers its own keypress handler at
	// createInterface, i.e. BEFORE the footer's. It replaced `rl.line` with the
	// recalled entry first, so the footer captured THAT as the "draft" and Down
	// at the bottom of the history restored the last prompt instead of an empty
	// line — you had to delete it before typing a new prompt. The test above
	// calls `_onKeypress` directly and never saw it; this one emits the real
	// `keypress` event so both handlers run, in registration order.
	const out = new FakeStream();
	out.rows = 24;
	out.columns = 80;
	const input = new (class extends EventEmitter {
		isTTY = true;
		isRaw = false;
		setRawMode(m: boolean): this { this.isRaw = m; return this; }
		resume(): this { return this; }
		pause(): this { return this; }
	})();
	const footer = new PinnedFooter({ out: out as any, input: input as any });
	footer.start();
	const press = (name: string) => input.emit('keypress', '', { name });
	const submit = (line: string) => {
		(footer.rl as any).line = line;
		(footer.rl as any)._addHistory();   // readline's own history (must stay empty)
		footer.rl.emit('line', line);       // the footer's history
		(footer.rl as any).line = '';
		(footer.rl as any).cursor = 0;
	};
	const line = () => (footer.rl as any).line;

	submit('/mode');
	press('up');
	eq(line(), '/mode', 'Up recalls the submitted line');
	press('down');
	eq(line(), '', 'Down at the bottom of the history shows an EMPTY line (not the last prompt)');
	press('down');
	eq(line(), '', 'Down again stays empty');

	// Two entries: walking all the way down ends on an empty line.
	submit('first');
	submit('second');
	press('up');
	eq(line(), 'second', 'Up recalls the newest entry');
	press('up');
	eq(line(), 'first', 'Up again walks to the older entry');
	press('down');
	eq(line(), 'second', 'Down walks forward');
	press('down');
	eq(line(), '', 'Down past the newest entry is an empty line');

	// A draft that was being typed is still restored.
	(footer.rl as any).line = 'hello';
	(footer.rl as any).cursor = 5;
	press('up');
	eq(line(), 'second', 'Up recalls even with text typed');
	press('down');
	eq(line(), 'hello', 'Down restores the typed draft');

	// readline's own history must stay disabled, or it fights the footer again.
	eq((footer.rl as any).history.length, 0, 'readline history is disabled (historySize 0)');
	footer.dispose();
}

console.log('\n[10d] AgentSessionManager persists the multi-agent run state');
{
	const root = tmpRoot('masess');
	const manager = new AgentSessionManager(root, nodePath.join(root, 'sessions'));
	const state = {
		isolation: { mode: 'worktree', rootDir: '/tmp/iso' },
		slots: [{ index: 0, name: 'agent-1', workspaceDir: '/tmp/iso/agent-1' }],
		works: [{
			id: 'work-1', title: 'fix foo', description: 'fix foo', target: 'none',
			status: 'approved' as const, patchFile: '/tmp/iso/patches/work-1.patch',
		}],
		round: 1,
	};
	const saved = manager.saveSession(
		manager.generateId(), 'multi-agent 1 work(s)', 'agent' as any,
		[{ role: 'user', content: '- work-1: fix foo' } as any],
		undefined, undefined, undefined, undefined, state,
	);
	const loaded = manager.loadSession(saved.id);
	eq(loaded?.multiAgent?.works?.[0]?.status, 'approved', 'work status persisted');
	eq(loaded?.multiAgent?.works?.[0]?.patchFile, '/tmp/iso/patches/work-1.patch', 'patch file persisted');
	eq(loaded?.multiAgent?.isolation.rootDir, '/tmp/iso', 'isolation root persisted');
	fs.rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 11. Structured verdicts (maker-checker contract) + evidence gate
// ---------------------------------------------------------------------------

console.log('\n[11] structured verdicts + evidence gate');
{
	const pass = parseReviewVerdict([
		'VERDICT: PASS',
		'Reason: the fix matches the reference',
		'CHECKS:',
		'- c1 | criterion: dot matches reference | result: PASS | expected: 1e-3 | actual: 2e-4 | evidence: tests/test_dot.py:42 exit=0',
	].join('\n'));
	eq(pass.verdict, 'pass', 'VERDICT: PASS parsed');
	eq(pass.vote, 1, 'PASS maps to +1');
	eq(pass.checks?.length, 1, 'one check parsed');
	eq(pass.checks?.[0].criterion, 'dot matches reference', 'check criterion parsed');
	eq(pass.checks?.[0].result, 'pass', 'check result parsed');
	eq(pass.checks?.[0].evidence, 'tests/test_dot.py:42 exit=0', 'check evidence keeps its file:line');

	const fail = parseReviewVerdict([
		'VERDICT: FAIL',
		'Reason: no regression test',
		'ISSUES:',
		'- i1 | where: tests/test_dot.py:1 | problem: no regression test | needs: add one',
	].join('\n'));
	eq(fail.verdict, 'fail', 'VERDICT: FAIL parsed');
	eq(fail.vote, -1, 'FAIL maps to -1');
	eq(fail.issues?.length, 1, 'one issue parsed');
	eq(fail.issues?.[0].where, 'tests/test_dot.py:1', 'issue location parsed');
	eq(fail.issues?.[0].needs, 'add one', 'issue needs parsed');

	const inc = parseReviewVerdict([
		'VERDICT: INCONCLUSIVE',
		'Reason: could not run the simulator',
		'BLOCKED_BY: gcusim not installed',
		'NEXT_PROBE: run pytest -k dot',
	].join('\n'));
	eq(inc.verdict, 'inconclusive', 'VERDICT: INCONCLUSIVE parsed');
	eq(inc.vote, -1, 'INCONCLUSIVE is not an approval');
	eq(inc.blockedBy, 'gcusim not installed', 'blocked_by parsed');
	eq(inc.nextProbe, 'run pytest -k dot', 'next_probe parsed');

	// A PASS next to a -1 is a contradiction: the conservative verdict wins.
	const conflict = parseReviewVerdict('VERDICT: PASS\nVOTE: -1\nReason: not sure');
	eq(conflict.verdict, 'fail', 'contradicting PASS + -1 fails closed');

	// "no evidence, no PASS"
	const bare = parseReviewVerdict('VOTE: +1\nReason: looks fine');
	eq(bare.verdict, 'pass', 'parser is faithful: bare +1 is a pass');
	eq(hasReviewEvidence(bare, 'VOTE: +1\nReason: looks fine'), false, 'bare +1 cites no evidence');
	const gated = gateReviewDecision(bare, 'VOTE: +1\nReason: looks fine');
	eq(gated.verdict, 'inconclusive', 'a PASS with no evidence is downgraded to INCONCLUSIVE');
	eq(gated.vote, -1, 'the downgraded verdict is not an approval');
	ok((gated.blockedBy || '').includes('evidence'), 'the downgrade says why');

	const cited = parseReviewVerdict('VOTE: +1\nReason: tests/test_dot.py:42 passes, pytest 40 passed');
	eq(gateReviewDecision(cited, 'VOTE: +1\nReason: tests/test_dot.py:42 passes, pytest 40 passed').verdict,
		'pass', 'a PASS that cites file:line + a test tally survives the gate');

	const failed = parseReviewVerdict('VERDICT: FAIL\nReason: broken');
	eq(gateReviewDecision(failed, 'VERDICT: FAIL\nReason: broken').verdict, 'fail', 'FAIL passes through the gate');

	eq(decisionVerdict({ vote: 1, reason: 'ok' }), 'pass', 'a legacy decision defaults to pass');
	eq(decisionVerdict({ vote: -1, reason: 'no' }), 'fail', 'a legacy -1 defaults to fail');
}

// ---------------------------------------------------------------------------
// 12. Orchestrator: INCONCLUSIVE, probe round, no-new-info stop, dependencies
// ---------------------------------------------------------------------------

console.log('\n[12a] INCONCLUSIVE is never an approval');
{
	const root = tmpRoot('inc');
	const { orchestrator, runners } = makeOrchestrator(root, {
		verdict: () => ({ vote: -1, verdict: 'inconclusive', reason: 'could not verify', blockedBy: 'no simulator' }),
	}, { maxReviewRounds: 1 });
	const result = await orchestrator.run([work('w1')]);
	const r = result.results[0];
	eq(r.status, 'rejected', 'an inconclusive review does not approve the work');
	eq(r.verdicts[0].verdict, 'inconclusive', 'the verdict kind is recorded');
	eq(runners[0].finalizeCalls.length, 0, 'inconclusive work is not finalized');
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[12b] INCONCLUSIVE + next_probe → probe round (same output, no worker revision)');
{
	const root = tmpRoot('probe');
	const { orchestrator, runners } = makeOrchestrator(root, {
		verdict: (workId, reviewerSlot, round) => {
			if (round === 1) {
				return {
					vote: -1, verdict: 'inconclusive', reason: 'could not verify',
					blockedBy: 'no log', nextProbe: 'run pytest -k dot',
				};
			}
			return { vote: 1, verdict: 'pass', reason: 'probe passed', checks: [{ criterion: 'dot', result: 'pass', evidence: 'pytest exit=0' }] };
		},
	});
	const result = await orchestrator.run([work('w1')]);
	const r = result.results[0];

	eq(r.status, 'approved', 'the probe round approved the work');
	eq(r.rounds, 2, 'took 2 rounds (inconclusive + probe)');
	eq(runners[0].workCalls.length, 1, 'the worker was NOT asked to revise');
	ok(runners[1].reviewHints.some(h => h.hint.includes('run pytest -k dot')), 'the reviewer got the probe hint');
	ok(runners[1].reviewHints.some(h => h.hint.includes('INCONCLUSIVE')), 'the probe hint explains why');
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[12c] a revision that changes nothing stops early (no new information)');
{
	const root = tmpRoot('stall');
	const { orchestrator, runners } = makeOrchestrator(root, {
		verdict: () => ({ vote: -1, verdict: 'fail', reason: 'still broken' }),
		work: (workId) => ({ summary: `edited ${workId}`, diff: '+same attempt', success: true }),
	}, { maxReviewRounds: 5 });
	const result = await orchestrator.run([work('bad')]);
	const r = result.results[0];

	eq(r.status, 'rejected', 'the work is rejected');
	eq(r.rounds, 1, 'stopped after 1 round instead of burning all 5');
	eq(runners[0].workCalls.length, 2, 'worker ran initial + 1 revision');
	ok((r.error || '').includes('no new information'), 'the stop reason is surfaced');
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[12d] dependency graph: a dependent work waits for its dependency');
{
	const root = tmpRoot('deps');
	const events: any[] = [];
	const { orchestrator } = makeOrchestrator(root, {}, { onEvent: e => events.push(e) });
	const result = await orchestrator.run([
		work('s1'),
		work('s2', { dependsOn: ['s1'] }),
	]);
	ok(result.results.every(r => r.status === 'approved'), 'both works approved');
	const roundStarts = events.filter(e => e.type === 'round-start');
	eq(roundStarts.length, 2, '2 rounds: s1 then s2');
	eq(roundStarts[0].workIds.join(','), 's1', 'round 1 runs only the dependency');
	eq(roundStarts[1].workIds.join(','), 's2', 'round 2 runs the dependent');
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[12e] a failed dependency blocks the dependent instead of running it');
{
	const root = tmpRoot('depfail');
	const { orchestrator, runners } = makeOrchestrator(root, {
		verdict: (workId) => workId === 's1'
			? { vote: -1, verdict: 'fail', reason: 'broken' }
			: { vote: 1, verdict: 'pass', reason: 'ok' },
	}, { maxReviewRounds: 1 });
	const result = await orchestrator.run([
		work('s1'),
		work('s2', { dependsOn: ['s1'] }),
	]);
	const s2 = result.results.find(r => r.work.id === 's2')!;
	eq(s2.status, 'failed', 'the dependent work is not run');
	ok((s2.error || '').includes('dependency s1'), 'the block reason names the dependency');
	eq(runners.filter(r => r.workCalls.some(c => c.workId === 's2')).length, 0, 'no slot worked on s2');
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[12f] a dependency cycle is reported, not deadlocked');
{
	const root = tmpRoot('cycle');
	const { orchestrator } = makeOrchestrator(root, {});
	const result = await orchestrator.run([
		work('a', { dependsOn: ['b'] }),
		work('b', { dependsOn: ['a'] }),
	]);
	eq(result.results.length, 2, 'both works get a result');
	ok(result.results.every(r => r.status === 'failed'), 'both fail');
	ok(result.results.every(r => (r.error || '').includes('cycle')), 'the reason is a dependency cycle');
	fs.rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 13. Audit trail (trace)
// ---------------------------------------------------------------------------

console.log('\n[13] MultiAgentTrace');
{
	const root = tmpRoot('trace');
	const dir = traceDirFor(root, 'task-1');
	const trace = new MultiAgentTrace(dir, {
		taskId: 'task-1', goal: 'fix the dot kernel', startedAt: '2026-01-01T00:00:00+08:00',
		agents: 3, isolation: { mode: 'dir', rootDir: root },
		works: [{ id: 'w1', title: 'Work w1' }],
	});
	trace.event('task_start', { goal: 'fix the dot kernel' });
	trace.event('dispatch', { workId: 'w1', agent: 'agent-1', brief: 'do w1' });
	trace.event('return', { workId: 'w1', agent: 'agent-1', status: 'ok', summary: 'done' });
	trace.event('review', { workId: 'w1', reviewer: 'agent-2', verdict: 'fail', reason: 'no test' });
	trace.event('review', { workId: 'w1', reviewer: 'agent-3', verdict: 'pass', reason: 'ok' });
	trace.event('decision', { workId: 'w1', question: 'retry?', chosen: 'yes', rationale: 'new info' });
	trace.event('task_end', { result: 'failed', summary: '0/1 approved', openItems: ['w1: rejected'] });

	ok(fs.existsSync(nodePath.join(dir, 'trace.jsonl')), 'trace.jsonl written');
	ok(fs.existsSync(nodePath.join(dir, 'MARKDOWN.md')), 'MARKDOWN.md written');
	ok(fs.existsSync(nodePath.join(dir, 'meta.json')), 'meta.json written');

	const events = readTraceEvents(dir);
	eq(events.length, 7, 'all 7 events read back');
	eq(events[0].type, 'task_start', 'first event is task_start');
	eq(events[6].type, 'task_end', 'last event is task_end');

	const meta = readTraceMeta(dir);
	eq(meta?.result, 'failed', 'meta records the result');
	ok(!!meta?.endedAt, 'meta records the end time');

	const sum = summarizeTrace(events);
	eq(sum.dispatches, 1, 'summary counts dispatches');
	eq(sum.reviews, 2, 'summary counts reviews');
	eq(sum.pass, 1, 'summary counts pass verdicts');
	eq(sum.fail, 1, 'summary counts fail verdicts');
	eq(sum.decisions, 1, 'summary counts decisions');
	eq(sum.result, 'failed', 'summary reports the result');

	const md = renderTraceMarkdown(events, meta!);
	ok(md.includes('fix the dot kernel'), 'markdown carries the goal');
	ok(md.includes('FAIL') && md.includes('PASS'), 'markdown shows both verdicts');
	ok(md.includes('no test'), 'markdown shows the review reason');

	eq(nextTraceAction(events), 're-run the unfinished work(s): w1: rejected', 'next action names the open work');
	eq(nextTraceAction([]), 'no events recorded yet', 'empty trace has a next action');

	eq(findTraceDir(root, 'task-1'), dir, 'findTraceDir resolves an exact id');
	eq(findTraceDir(root, 'task-'), dir, 'findTraceDir resolves a unique prefix');
	eq(findTraceDir(root, 'nope'), undefined, 'findTraceDir returns undefined for an unknown id');
	eq(listTraceDirs(root).length, 1, 'listTraceDirs lists the trace');
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('\n[13b] the orchestrator writes the trace of a real run');
{
	const root = tmpRoot('trace-run');
	const dir = traceDirFor(root, 'run-1');
	const trace = new MultiAgentTrace(dir, {
		taskId: 'run-1', goal: 'w1', startedAt: '2026-01-01T00:00:00+08:00',
		agents: 3, isolation: { mode: 'dir', rootDir: root }, works: [{ id: 'w1', title: 'Work w1' }],
	});
	const runners: FakeRunner[] = [];
	const orchestrator = new MultiAgentOrchestrator({
		agentCount: 3,
		maxReviewRounds: 2,
		isolation: dirSpec(root),
		trace,
		runnerFactory: (slot) => {
			const r = new FakeRunner(slot, {});
			runners.push(r);
			return r;
		},
	});
	await orchestrator.run([work('w1')]);

	const events = readTraceEvents(dir);
	const types = events.map(e => e.type);
	ok(types.includes('task_start'), 'task_start recorded');
	ok(types.includes('step_start'), 'step_start recorded');
	ok(types.includes('dispatch'), 'dispatch recorded');
	ok(types.includes('return'), 'return recorded');
	ok(types.includes('review'), 'review recorded');
	ok(types.includes('task_end'), 'task_end recorded');
	eq(summarizeTrace(events).result, 'success', 'the run is recorded as success');
	fs.rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 14. 一拖 N: task decomposition
// ---------------------------------------------------------------------------

console.log('\n[14] decomposition (一拖 N)');
{
	const prompt = buildDecomposePrompt('add 2D instruction support to triton', { maxWorks: 3, cwd: '/repo' });
	ok(prompt.includes('add 2D instruction support to triton'), 'decompose prompt carries the task');
	ok(prompt.includes('"dependsOn"'), 'decompose prompt asks for dependencies');
	ok(prompt.includes('"scope"'), 'decompose prompt asks for a scope');
	ok(prompt.includes('At most 3 sub-tasks'), 'decompose prompt caps the split');

	const reply = [
		'Here is the split:',
		'```json',
		'[',
		'  {"id":"s1","title":"locate the failure","description":"find which component fails","scope":["kurama"],"dependsOn":[]},',
		'  {"id":"s2","title":"fix the lowering","description":"fix the gemm lowering","scope":["llvm"],"dependsOn":["s1"]},',
		'  {"id":"s3","title":"verify","description":"run the 2D case","scope":["gcusim"],"dependsOn":["s2","ghost"]}',
		']',
		'```',
	].join('\n');
	const works = parseDecomposedWorks(reply, { maxWorks: 3 });
	eq(works.length, 3, '3 sub-tasks parsed from a fenced block');
	eq(works[0].id, 's1', 'id parsed');
	eq(works[0].scope?.join(','), 'kurama', 'scope parsed');
	eq(works[1].dependsOn?.join(','), 's1', 'dependency parsed');
	eq(works[2].dependsOn?.join(','), 's2', 'a dangling dependency is dropped');

	eq(parseDecomposedWorks(reply, { maxWorks: 2 }).length, 2, 'maxWorks caps the split');
	eq(parseDecomposedWorks('I cannot split this', { maxWorks: 3 }).length, 0, 'an unparseable reply yields no works');
	eq(parseDecomposedWorks('[{"id":"x"}]', { maxWorks: 3 }).length, 0, 'an entry without a description is dropped');
	eq(extractJsonArray('no array here'), undefined, 'extractJsonArray returns undefined without an array');
	eq(extractJsonArray('prefix [1,2] suffix')?.length, 2, 'extractJsonArray finds a bare array');
}

// ---------------------------------------------------------------------------
// 15. Routing: when is multi-agent worth it?
// ---------------------------------------------------------------------------

console.log('\n[15] shouldUseMultiAgent');
{
	eq(shouldUseMultiAgent('').useMultiAgent, false, 'empty prompt → single agent');
	eq(shouldUseMultiAgent('/help').useMultiAgent, false, 'slash command → single agent');
	eq(shouldUseMultiAgent('什么是 multi-agent？').useMultiAgent, false, 'a short concept question → single agent');
	eq(shouldUseMultiAgent('请问这个 flag 是什么意思').useMultiAgent, false, 'a single-point question → single agent');
	eq(shouldUseMultiAgent('用多 agent 帮我做这个').useMultiAgent, true, 'an explicit multi-agent request → multi-agent');
	eq(shouldUseMultiAgent('先编译 gcusim 然后验证 caps').useMultiAgent, true, 'a chain → multi-agent');
	eq(shouldUseMultiAgent('端到端跑通这个 case 并提 MR').useMultiAgent, true, 'an end-to-end task → multi-agent');
	eq(shouldUseMultiAgent('排查 kurama 的 gemm 指令并验证 gcusim 仿真结果').useMultiAgent, true,
		'a cross-domain task (llvm + sim + verify) → multi-agent');
	eq(shouldUseMultiAgent('fix the dot kernel').useMultiAgent, false, 'a short single-point fix → single agent');
}

// ---------------------------------------------------------------------------
// 15b. Multi-repo: auto multi-agent, one agent per repository
// ---------------------------------------------------------------------------

console.log('\n[15b] multi-repo detection + routing');
{
	eq(detectRepositories('fix the dot kernel').length, 0, 'a single-repo prompt names no repo');
	eq(detectRepositories('排查 kurama 的 gemm 指令').join(','), 'kurama', 'a known repo name is detected');
	eq(detectRepositories('改 kurama 和 gcusim').sort().join(','), 'gcusim,kurama', 'two known repos are detected');
	eq(detectRepositories('改 ~/work/kurama 和 /srv/gcusim').sort().join(','), 'gcusim,kurama',
		'absolute / home paths are detected by their last segment');
	eq(detectRepositories('kurama 和 kurama').join(','), 'kurama', 'the same repo twice counts once');

	// Several repositories in one task → always multi-agent (one agent per repo).
	const multi = shouldUseMultiAgent('改 kurama 的 gemm 指令，再改 gcusim 的 flash 实现');
	eq(multi.useMultiAgent, true, 'a multi-repo task routes to multi-agent');
	ok(multi.reason.includes('multi-repo'), `the reason names the multi-repo rule (${multi.reason})`);
	ok(multi.reason.includes('kurama') && multi.reason.includes('gcusim'), 'the reason lists the repos');

	// A single repo stays on the single-agent path.
	eq(shouldUseMultiAgent('改 kurama 的 gemm 指令').useMultiAgent, false, 'a single-repo task stays single-agent');

	// The decomposition prompt asks for one sub-task per repository.
	const dp = buildDecomposePrompt('改 kurama 和 gcusim', { maxWorks: 3 });
	ok(dp.includes('MULTI-REPO'), 'decompose prompt has the multi-repo rule');
	ok(dp.includes('ONE sub-task per'), 'decompose prompt asks for one sub-task per repository');
	ok(dp.includes('"repo"'), 'decompose prompt asks for the repo field');

	// A decomposed sub-task keeps its repo and gets an explicit boundary.
	const works = parseDecomposedWorks(JSON.stringify([
		{ id: 's1', title: 'kurama', description: 'fix the gemm instruction', repo: 'kurama', scope: ['kurama'] },
		{ id: 's2', title: 'gcusim', description: 'fix the flash impl', repo: 'gcusim', scope: ['gcusim'] },
	]), { maxWorks: 3 });
	eq(works.length, 2, 'two per-repo sub-tasks parsed');
	eq(works[0].repo, 'kurama', 'the repo field survives parsing');
	eq(works[1].repo, 'gcusim', 'each sub-task keeps its own repo');
}

// ---------------------------------------------------------------------------
// 16. Scope + artifacts in the prompts
// ---------------------------------------------------------------------------

console.log('\n[16] scope + artifacts');
{
	const root = tmpRoot('scope');
	const env = new AgentEnvironment(0, dirSpec(root));
	await env.prepare();

	const wp = buildWorkPrompt(work('w1', { scope: ['kurama', 'gcusim'] }), env);
	ok(wp.includes('Scope (stay inside it)'), 'work prompt states the scope');
	ok(wp.includes('kurama, gcusim'), 'work prompt names the scope');

	// A per-repo sub-task gets an explicit repository boundary.
	const rp2 = buildWorkPrompt(work('w2', { repo: 'kurama' }), env);
	ok(rp2.includes('Repository boundary'), 'work prompt states the repository boundary');
	ok(rp2.includes('owns the repository: kurama'), 'work prompt names the owned repository');
	ok(rp2.includes('Do NOT modify any other repository'), 'work prompt forbids touching other repos');
	ok(wp.includes('Success criteria'), 'work prompt asks for a success criterion');
	const artifacts = workArtifactsDir(env, 'w1');
	ok(wp.includes(artifacts), 'work prompt names the shared artifact dir');
	ok(artifacts.startsWith(nodePath.dirname(env.workspaceDir)), 'the artifact dir is outside the slot workspace');

	const rp = buildReviewPrompt(work('w1'), { summary: 's', success: true }, 'agent-2', 'agent-1', artifacts, 'run pytest -k dot');
	ok(rp.includes(artifacts), 'review prompt points at the artifact dir');
	ok(rp.includes('Probe round'), 'review prompt carries the probe hint');
	ok(rp.includes('run pytest -k dot'), 'review prompt carries the probe text');

	eq(outputFingerprint({ summary: 'a', diff: '+x', success: true }), '+x', 'fingerprint prefers the diff');
	eq(outputFingerprint({ summary: 'a', success: true }), 'a', 'fingerprint falls back to the summary');
	eq(outputFingerprint(undefined), '', 'fingerprint of nothing is empty');

	await env.dispose();
	fs.rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
