/*---------------------------------------------------------------------------------------------
 *  Multi-Agent Workflow Framework
 *
 *  Three isolated agent slots work on independent work items in sequential
 *  rounds. Each worker's result is reviewed by the OTHER TWO agents; both must
 *  vote +1 for the work to be approved and finalized (Gerrit patch, or Gitee
 *  branch + MR + CI until pass). A -1 carries a reason that is fed back to the
 *  worker so it can improve and be re-reviewed.
 *
 *  When fewer than three work items remain, the unassigned slots are still
 *  created (with their own isolated environment) and act as reviewers for the
 *  other agents' work.
 *
 *  Isolation: every slot gets its own workspace (git worktree / copy / dir /
 *  container) and its own environment (HOME, AGENT_HOME, PYTHONPATH,
 *  VIRTUAL_ENV, LD_PRELOAD, LD_LIBRARY_PATH, TRITON_CACHE_DIR, TMPDIR, ...), so
 *  one agent's edits, caches or preloaded libraries never leak into another.
 *
 *  This module is pure orchestration + environment plumbing: the actual LLM
 *  calls live behind `IAgentSlotRunner`, which keeps the review/vote state
 *  machine unit-testable without a model or a container.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

// ---------------------------------------------------------------------------
// Isolation
// ---------------------------------------------------------------------------

export type IsolationMode = 'worktree' | 'copy' | 'dir' | 'container';

export interface IIsolationSpec {
	/** How each agent's workspace is created. */
	mode: IsolationMode;
	/** Repository / directory the isolated workspaces are derived from. */
	baseDir: string;
	/** Root directory that holds one workspace per agent slot. */
	rootDir: string;
	/** Container image used when `mode === 'container'`. */
	containerImage?: string;
	/** Extra `docker run` arguments (mounts, --network, ...). */
	containerArgs?: string[];
	/** Python interpreter / virtualenv root injected into every agent env. */
	pythonPath?: string;
	/** Shared libraries to preload (LD_PRELOAD) in every agent env. */
	preloadLibs?: string[];
	/** Extra library search paths (LD_LIBRARY_PATH) in every agent env. */
	libraryPaths?: string[];
	/** Extra environment variables applied last (override everything). */
	env?: Record<string, string>;
	/** Remove the workspace on dispose (worktree/container are always removed). */
	cleanup?: boolean;
	/** Directory names skipped when copying the base directory. */
	exclude?: string[];
}

/**
 * Build the isolated environment for one agent slot.
 *
 * Pure function (no filesystem access) so the isolation contract can be
 * asserted directly in tests: each slot gets a distinct HOME / AGENT_HOME /
 * TMPDIR / TRITON_CACHE_DIR, and the configured python path + preload libs are
 * layered on top of the inherited environment.
 */
export function buildIsolatedEnv(
	spec: IIsolationSpec,
	slotIndex: number,
	workspaceDir: string,
	baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value !== undefined) env[key] = value;
	}

	// Per-slot home + caches: nothing an agent writes to its home, temp dir or
	// triton cache can be observed by another slot.
	const home = nodePath.join(workspaceDir, '.agent-home');
	env.HOME = home;
	env.AGENT_HOME = home;
	env.AGENT_SLOT = String(slotIndex);
	env.AGENT_WORKSPACE = workspaceDir;
	env.TMPDIR = nodePath.join(workspaceDir, '.tmp');
	env.TRITON_CACHE_DIR = nodePath.join(workspaceDir, '.cache', 'triton');

	if (spec.pythonPath) {
		env.VIRTUAL_ENV = spec.pythonPath;
		env.PYTHONPATH = [
			spec.pythonPath,
			nodePath.join(spec.pythonPath, 'lib', 'python3', 'site-packages'),
			env.PYTHONPATH,
		].filter(Boolean).join(nodePath.delimiter);
		env.PATH = [nodePath.join(spec.pythonPath, 'bin'), env.PATH]
			.filter(Boolean)
			.join(nodePath.delimiter);
	}

	if (spec.preloadLibs && spec.preloadLibs.length > 0) {
		env.LD_PRELOAD = [...spec.preloadLibs, env.LD_PRELOAD].filter(Boolean).join(':');
	}
	if (spec.libraryPaths && spec.libraryPaths.length > 0) {
		env.LD_LIBRARY_PATH = [...spec.libraryPaths, env.LD_LIBRARY_PATH].filter(Boolean).join(':');
	}

	// Explicit overrides win, so a caller can pin e.g. INTERNAL_GCU_SIM=DRACO.
	if (spec.env) {
		for (const [key, value] of Object.entries(spec.env)) env[key] = value;
	}
	return env;
}

export interface IExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

/**
 * One agent's isolated execution environment.
 *
 * `prepare()` materialises the workspace (worktree / copy / dir / container),
 * `exec()` runs a command inside it with the isolated env, and `dispose()`
 * tears down anything that was created.
 */
export class AgentEnvironment {
	readonly slotIndex: number;
	readonly name: string;
	readonly workspaceDir: string;
	readonly env: Record<string, string>;
	private _containerName?: string;
	private _prepared = false;
	private _worktreeCreated = false;
	/** Commit the workspace started from (`git rev-parse HEAD` at prepare time). */
	private _baseCommit?: string;

	constructor(slotIndex: number, private readonly _spec: IIsolationSpec) {
		this.slotIndex = slotIndex;
		this.name = `agent-${slotIndex + 1}`;
		this.workspaceDir = nodePath.join(_spec.rootDir, this.name);
		this.env = buildIsolatedEnv(_spec, slotIndex, this.workspaceDir);
	}

	get mode(): IsolationMode {
		return this._spec.mode;
	}

	get containerName(): string | undefined {
		return this._containerName;
	}

	/**
	 * Commit the slot workspace was created from, or undefined for a non-git
	 * workspace. The reviewer diff and the exported patch are taken against this
	 * commit: a worker that commits (or branches) inside its worktree would
	 * otherwise show "no diff" and lose its patch (`git diff HEAD` is empty once
	 * the change is committed).
	 */
	get baseCommit(): string | undefined {
		return this._baseCommit;
	}

	async prepare(): Promise<void> {
		if (this._prepared) return;
		fs.mkdirSync(this._spec.rootDir, { recursive: true });

		switch (this._spec.mode) {
			case 'worktree':
				this._populateWorkspace();
				break;
			case 'copy':
				this._prepareCopy();
				break;
			case 'dir':
				fs.mkdirSync(this.workspaceDir, { recursive: true });
				break;
			case 'container':
				this._prepareContainer();
				break;
		}

		// Per-slot scratch dirs referenced by the isolated env.
		fs.mkdirSync(nodePath.join(this.workspaceDir, '.agent-home'), { recursive: true });
		fs.mkdirSync(nodePath.join(this.workspaceDir, '.tmp'), { recursive: true });
		fs.mkdirSync(nodePath.join(this.workspaceDir, '.cache', 'triton'), { recursive: true });
		this._baseCommit = this._resolveBaseCommit();
		this._prepared = true;
	}

	/** The workspace's starting commit (undefined when it is not a git repo). */
	private _resolveBaseCommit(): string | undefined {
		const res = spawnSync('git', ['-C', this.workspaceDir, 'rev-parse', 'HEAD'], { encoding: 'utf-8' });
		if (res.status !== 0) return undefined;
		const sha = (res.stdout || '').trim();
		return /^[0-9a-f]{7,}$/i.test(sha) ? sha : undefined;
	}

	/**
	 * Populate the slot's workspace from the base repo.
	 *
	 * A git worktree gives each agent its own checkout + index while sharing the
	 * object store, so `git diff` / `git commit` in one slot never moves another
	 * slot's HEAD and the base repo's working tree is never touched. Falls back
	 * to a plain copy when the base is not a git repo (or has no HEAD yet).
	 */
	private _populateWorkspace(): void {
		const isGit = spawnSync('git', ['-C', this._spec.baseDir, 'rev-parse', '--git-dir'], { encoding: 'utf-8' });
		if (isGit.status === 0) {
			const res = spawnSync(
				'git',
				['-C', this._spec.baseDir, 'worktree', 'add', '--detach', this.workspaceDir, 'HEAD'],
				{ encoding: 'utf-8' },
			);
			if (res.status === 0) {
				this._worktreeCreated = true;
				return;
			}
			// Fall through to a plain copy when the worktree cannot be created
			// (e.g. HEAD does not exist yet in an empty repo).
		}
		this._prepareCopy();
	}

	private _prepareCopy(): void {
		// `.git` is kept by default: the finalize step needs `git diff` / commit /
		// push, and dropping it would silently break Gerrit/Gitee delivery. Only
		// `node_modules` (huge, reproducible) is skipped unless the caller says
		// otherwise.
		const exclude = new Set(this._spec.exclude || ['node_modules']);
		const rootAbs = nodePath.resolve(this._spec.rootDir);
		fs.mkdirSync(this.workspaceDir, { recursive: true });
		fs.cpSync(this._spec.baseDir, this.workspaceDir, {
			recursive: true,
			filter: (src) => {
				const abs = nodePath.resolve(src);
				// Never copy the isolation root into itself.
				if (abs === rootAbs || abs.startsWith(rootAbs + nodePath.sep)) return false;
				const base = nodePath.basename(abs);
				if (exclude.has(base)) return false;
				return true;
			},
		});
	}

	private _prepareContainer(): void {
		if (!this._spec.containerImage) {
			throw new Error('isolation mode "container" requires containerImage');
		}
		// The container mounts the slot workspace, so it must already contain the
		// repo (worktree or copy) — an empty mount would give the agent nothing to
		// work on.
		this._populateWorkspace();
		const name = `code-agent-slot-${this.slotIndex + 1}-${process.pid}-${Date.now()}`;
		const args = [
			'run', '-d', '--name', name,
			'-v', `${this.workspaceDir}:/workspace`,
			'-w', '/workspace',
			...(this._spec.containerArgs || []),
			this._spec.containerImage,
			'sleep', 'infinity',
		];
		const res = spawnSync('docker', args, { encoding: 'utf-8' });
		if (res.status !== 0) {
			throw new Error(
				`failed to start isolation container (${this._spec.containerImage}): `
				+ `${(res.stderr || res.stdout || '').trim() || 'docker exited ' + res.status}`,
			);
		}
		this._containerName = name;
	}

	/** Run a shell command inside this agent's isolated environment. */
	exec(command: string, opts?: { timeoutMs?: number; cwd?: string }): Promise<IExecResult> {
		const cwd = opts?.cwd || this.workspaceDir;
		const timeoutMs = opts?.timeoutMs;

		let bin: string;
		let args: string[];
		let env: NodeJS.ProcessEnv;
		if (this._containerName) {
			bin = 'docker';
			args = ['exec', '-w', '/workspace'];
			for (const [key, value] of Object.entries(this.env)) {
				// Only forward the isolation-relevant variables; the container has
				// its own base environment.
				if (key.startsWith('AGENT_') || key === 'PYTHONPATH' || key === 'VIRTUAL_ENV'
					|| key === 'LD_PRELOAD' || key === 'LD_LIBRARY_PATH' || key === 'TRITON_CACHE_DIR') {
					args.push('-e', `${key}=${value}`);
				}
			}
			args.push(this._containerName, 'sh', '-c', command);
			env = process.env;
		} else {
			bin = 'sh';
			args = ['-c', command];
			env = this.env;
		}

		return new Promise<IExecResult>((resolve) => {
			const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
			let stdout = '';
			let stderr = '';
			let settled = false;
			const timer = timeoutMs && timeoutMs > 0
				? setTimeout(() => {
					if (settled) return;
					settled = true;
					try { child.kill('SIGKILL'); } catch { /* already gone */ }
					resolve({ code: 124, stdout, stderr: stderr + `\n[timeout after ${timeoutMs}ms]` });
				}, timeoutMs)
				: undefined;
			child.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
			child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
			child.on('error', (err) => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				resolve({ code: 1, stdout, stderr: stderr + err.message });
			});
			child.on('exit', (code) => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				resolve({ code: code ?? 1, stdout, stderr });
			});
		});
	}

	async dispose(): Promise<void> {
		if (this._containerName) {
			spawnSync('docker', ['rm', '-f', this._containerName], { encoding: 'utf-8' });
			this._containerName = undefined;
		}
		if (this._worktreeCreated) {
			spawnSync('git', ['-C', this._spec.baseDir, 'worktree', 'remove', '--force', this.workspaceDir], { encoding: 'utf-8' });
			this._worktreeCreated = false;
		} else if (this._spec.cleanup) {
			try { fs.rmSync(this.workspaceDir, { recursive: true, force: true }); } catch { /* best effort */ }
		}
		this._prepared = false;
	}
}

// ---------------------------------------------------------------------------
// Work items, outputs, verdicts
// ---------------------------------------------------------------------------

export interface IWorkItem {
	readonly id: string;
	readonly title: string;
	readonly description: string;
	/** Where the approved work is finalized. */
	readonly target?: 'gerrit' | 'gitee' | 'none';
	/** Repository / project path for the finalize step. */
	readonly repo?: string;
	/** Target branch (Gerrit refs/for/<branch>, Gitee MR target). */
	readonly branch?: string;
	/**
	 * Capability / skill scope of this sub-task (e.g. `['kurama', 'gcusim']`).
	 *
	 * The 一拖 N rule is "each sub-agent loads only its own skills + the common
	 * ones": a narrow scope keeps the sub-agent's context short and its
	 * decisions focused. It is passed to the worker prompt and to the trace.
	 */
	readonly scope?: readonly string[];
	/**
	 * Ids of works that must finish before this one may start.
	 *
	 * Independent works (no `dependsOn`) run in parallel in the same batch;
	 * a dependent work waits for the next batch. A dependency that failed
	 * blocks the dependent instead of running it on a missing input.
	 */
	readonly dependsOn?: readonly string[];
	readonly metadata?: Record<string, unknown>;
}

export interface IWorkOutput {
	readonly summary: string;
	readonly diff?: string;
	readonly artifacts?: readonly string[];
	readonly success: boolean;
	readonly error?: string;
}

export interface IReviewVerdict {
	readonly reviewerSlot: number;
	readonly reviewerName: string;
	readonly workId: string;
	/** Binary vote: pass → +1, fail/inconclusive → -1. */
	readonly vote: 1 | -1;
	/** Structured verdict; `inconclusive` is NEVER an approval. */
	readonly verdict: ReviewVerdictKind;
	readonly reason: string;
	readonly round: number;
	/** Per-criterion checks the reviewer reported (maker-checker contract). */
	readonly checks?: readonly IReviewCheck[];
	/** Concrete issues the worker must fix (FAIL). */
	readonly issues?: readonly IReviewIssue[];
	/** What blocked a verdict (INCONCLUSIVE). */
	readonly blockedBy?: string;
	/** The probe the reviewer asked for (INCONCLUSIVE → probe round). */
	readonly nextProbe?: string;
}

export interface IFinalizeResult {
	readonly success: boolean;
	readonly summary: string;
	readonly patchUrl?: string;
	readonly mrUrl?: string;
	readonly ciStatus?: string;
	/**
	 * Patch file exported from the slot's isolated workspace.
	 *
	 * An approved work must leave a REAL patch behind. For `target: none` (the
	 * default for CLI prompts) the finalize step used to do nothing at all, so
	 * the TUI said APPROVED while the change only existed inside the throwaway
	 * worktree. The runner now always writes the workspace diff to
	 * `<isolationRoot>/patches/<workId>.patch` and reports it here.
	 */
	readonly patchFile?: string;
	readonly error?: string;
}

/**
 * A reviewer's verdict.
 *
 * `pass` / `fail` are the classic +1 / -1. `inconclusive` is the third state
 * the maker-checker contract needs: the reviewer could not verify the work
 * (missing evidence, blocked environment, ambiguous criterion). It is NOT an
 * approval — an inconclusive review never lets a work through, and it is
 * reported separately so the orchestrator can tell "the work is wrong" from
 * "nobody could check it".
 */
export type ReviewVerdictKind = 'pass' | 'fail' | 'inconclusive';

/** One criterion the reviewer checked, with the evidence behind it. */
export interface IReviewCheck {
	readonly id?: string;
	readonly criterion: string;
	readonly result: 'pass' | 'fail' | 'unknown';
	readonly expected?: string;
	readonly actual?: string;
	readonly evidence?: string;
}

/** One concrete problem the worker has to fix. */
export interface IReviewIssue {
	readonly id?: string;
	readonly where?: string;
	readonly problem: string;
	readonly needs?: string;
}

export interface IReviewDecision {
	/** Binary vote kept for compatibility: pass → +1, fail/inconclusive → -1. */
	readonly vote: 1 | -1;
	/** Structured verdict; defaults to pass/fail derived from `vote`. */
	readonly verdict?: ReviewVerdictKind;
	readonly reason: string;
	readonly checks?: readonly IReviewCheck[];
	readonly issues?: readonly IReviewIssue[];
	readonly blockedBy?: string;
	readonly nextProbe?: string;
}

/** The verdict of a decision, defaulting to the binary vote when absent. */
export function decisionVerdict(decision: IReviewDecision): ReviewVerdictKind {
	return decision.verdict ?? (decision.vote === 1 ? 'pass' : 'fail');
}

/**
 * The per-slot agent implementation. The orchestrator only depends on this
 * interface, so the review/vote state machine can be tested with fakes and the
 * real implementation can wrap `AgentLoop`.
 */
export interface IAgentSlotRunner {
	/** Do the work (or revise it when `feedback` is present). */
	runWork(work: IWorkItem, feedback?: string, previousOutput?: IWorkOutput): Promise<IWorkOutput>;
	/**
	 * Review another agent's work. Must be read-only.
	 *
	 * `hint` is set on a probe round: the previous review was INCONCLUSIVE and
	 * the reviewer asked for a specific probe, so this round re-reviews the SAME
	 * output with that probe instead of asking the worker to change code.
	 */
	review(work: IWorkItem, output: IWorkOutput, hint?: string): Promise<IReviewDecision>;
	/** Finalize an approved work (Gerrit patch / Gitee MR + CI). */
	finalize(work: IWorkItem, output: IWorkOutput): Promise<IFinalizeResult>;
	/**
	 * Export the current workspace patch without finalizing.
	 *
	 * Called when a work ends REJECTED (reviewers kept voting -1): the -1 path
	 * must not throw the worker's change away, otherwise the next iteration has
	 * nothing to apply/compare and the patch only lives in the throwaway
	 * worktree.
	 */
	exportPatch?(work: IWorkItem): Promise<string | undefined>;
	dispose(): void;
}

export interface IAgentSlot {
	readonly index: number;
	readonly name: string;
	readonly environment: AgentEnvironment;
	runner: IAgentSlotRunner;
}

export type AgentSlotRunnerFactory = (slot: {
	index: number;
	name: string;
	environment: AgentEnvironment;
}) => IAgentSlotRunner;

// ---------------------------------------------------------------------------
// Verdict parsing
// ---------------------------------------------------------------------------

const PLUS_ONE = /(^|[^\w])\+1([^\w]|$)/;
const MINUS_ONE = /(^|[^\w])-1([^\w]|$)/;

/** `VERDICT: PASS|FAIL|INCONCLUSIVE` (also `判定：` / `结论：`). */
function parseVerdictWord(raw: string): ReviewVerdictKind | undefined {
	const m = /(?:^|\n)\s*(?:verdict|判定|结论)\s*[:：]\s*([A-Za-z\u4e00-\u9fff]+)/i.exec(raw);
	if (!m) return undefined;
	const w = m[1].toLowerCase();
	if (w.startsWith('pass') || w === '通过') return 'pass';
	if (w.startsWith('fail') || w === '不通过' || w === '失败') return 'fail';
	if (w.startsWith('inconclusive') || w === '无法判定' || w === '不确定') return 'inconclusive';
	return undefined;
}

/** The more conservative of two verdicts (fail > inconclusive > pass). */
function conservativeVerdict(a: ReviewVerdictKind, b: ReviewVerdictKind): ReviewVerdictKind {
	const rank: Record<ReviewVerdictKind, number> = { pass: 0, inconclusive: 1, fail: 2 };
	return rank[a] >= rank[b] ? a : b;
}

/** Lines of a `CHECKS:` / `ISSUES:` block, up to the next blank line or header. */
function sectionLines(raw: string, header: RegExp): string[] {
	const out: string[] = [];
	let inSection = false;
	for (const line of raw.split(/\r?\n/)) {
		if (header.test(line)) { inSection = true; continue; }
		if (!inSection) continue;
		if (/^\s*$/.test(line)) { if (out.length > 0) break; continue; }
		if (/^\s*(?:checks?|issues?|blocked[_-]?by|next[_-]?probe|verdict|vote|reason|判定|结论|理由)\s*[:：]/i.test(line)) break;
		out.push(line);
	}
	return out;
}

/**
 * Split one bullet into `key: value` fields.
 *
 * `- c1 | criterion: dot matches | result: PASS | evidence: tests/test_dot.py:42 exit=0`
 * → `{ id: 'c1', criterion: 'dot matches', result: 'PASS', evidence: 'tests/test_dot.py:42 exit=0' }`
 *
 * Only the FIRST colon of each `|`-separated part is the separator, so a value
 * that itself contains a colon (`tests/test_dot.py:42`) survives intact.
 */
function parseBulletFields(line: string): Record<string, string> {
	const body = line.replace(/^\s*[-*•]\s*/, '').trim();
	const fields: Record<string, string> = {};
	for (const part of body.split('|')) {
		const idx = part.indexOf(':');
		if (idx < 0) {
			const bare = part.trim();
			if (bare && !fields._) fields._ = bare;
			continue;
		}
		const key = part.slice(0, idx).trim().toLowerCase().replace(/[\s_-]+/g, '');
		const value = part.slice(idx + 1).trim();
		if (key) fields[key] = value;
	}
	return fields;
}

function parseCheckResult(value: string | undefined): 'pass' | 'fail' | 'unknown' {
	const v = (value || '').trim().toLowerCase();
	if (!v) return 'unknown';
	if (v.startsWith('pass') || v === 'ok' || v === '通过') return 'pass';
	if (v.startsWith('fail') || v === '不通过' || v === '失败') return 'fail';
	return 'unknown';
}

function parseChecks(raw: string): IReviewCheck[] {
	const checks: IReviewCheck[] = [];
	for (const line of sectionLines(raw, /^\s*checks?\s*[:：]/i)) {
		const f = parseBulletFields(line);
		const criterion = f.criterion || f._ || '';
		if (!criterion) continue;
		checks.push({
			id: f.id,
			criterion,
			result: parseCheckResult(f.result),
			expected: f.expected,
			actual: f.actual,
			evidence: f.evidence,
		});
	}
	return checks;
}

function parseIssues(raw: string): IReviewIssue[] {
	const issues: IReviewIssue[] = [];
	for (const line of sectionLines(raw, /^\s*issues?\s*[:：]/i)) {
		const f = parseBulletFields(line);
		const problem = f.problem || f._ || '';
		if (!problem) continue;
		issues.push({ id: f.id, where: f.where, problem, needs: f.needs });
	}
	return issues;
}

/** A single-line scalar field such as `BLOCKED_BY: ...` / `NEXT_PROBE: ...`. */
function parseScalar(raw: string, names: string[]): string | undefined {
	const rx = new RegExp(`^\\s*(?:${names.join('|')})\\s*[:：]\\s*(.+)$`, 'im');
	const m = rx.exec(raw);
	const v = m?.[1]?.trim();
	return v && !/^(none|null|n\/a|-)$/i.test(v) ? v : undefined;
}

/**
 * Parse a reviewer's reply into a structured verdict.
 *
 * Accepts both the classic `VOTE: +1` / `VOTE: -1` form and the maker-checker
 * form (`VERDICT: PASS|FAIL|INCONCLUSIVE` + `CHECKS:` / `ISSUES:` /
 * `BLOCKED_BY:` / `NEXT_PROBE:`).
 *
 * Fail-closed: a reply that does not clearly approve is never a pass, and when
 * the explicit verdict and the vote tokens disagree the more conservative one
 * wins (a `VERDICT: PASS` next to a `-1` is a fail).
 */
export function parseReviewVerdict(text: string): IReviewDecision {
	const raw = (text || '').trim();
	const explicit = parseVerdictWord(raw);
	const plusMatch = PLUS_ONE.exec(raw);
	const minusMatch = MINUS_ONE.exec(raw);

	let voteKind: ReviewVerdictKind | undefined;
	if (minusMatch && !plusMatch) {
		voteKind = 'fail';
	} else if (plusMatch && !minusMatch) {
		voteKind = 'pass';
	} else if (plusMatch && minusMatch) {
		// Both tokens present: the first one wins (e.g. "VOTE: -1 ... not +1").
		voteKind = (plusMatch.index ?? 0) < (minusMatch.index ?? 0) ? 'pass' : 'fail';
	}

	const verdict: ReviewVerdictKind = explicit && voteKind
		? conservativeVerdict(explicit, voteKind)
		: (explicit ?? voteKind ?? 'fail');
	const vote: 1 | -1 = verdict === 'pass' ? 1 : -1;

	let reason = '';
	const labelled = raw.match(/(?:reason|理由)\s*[:：]\s*([\s\S]+)/i);
	if (labelled) {
		reason = labelled[1].trim();
	} else {
		reason = raw.replace(/(^|[^\w])[+-]1([^\w]|$)/g, ' ').replace(/\s+/g, ' ').trim();
	}
	if (!reason) {
		reason = verdict === 'pass'
			? 'approved'
			: verdict === 'inconclusive'
				? 'inconclusive without a stated reason'
				: 'rejected without a stated reason';
	}

	const checks = parseChecks(raw);
	const issues = parseIssues(raw);
	const blockedBy = parseScalar(raw, ['blocked[_-]?by', '阻塞']);
	const nextProbe = parseScalar(raw, ['next[_-]?probe', '下一步']);

	return {
		vote,
		verdict,
		reason,
		...(checks.length > 0 ? { checks } : {}),
		...(issues.length > 0 ? { issues } : {}),
		...(blockedBy ? { blockedBy } : {}),
		...(nextProbe ? { nextProbe } : {}),
	};
}

/**
 * Markers that show a reviewer pointed at something re-checkable.
 *
 * The maker-checker rule is "no evidence, no PASS": a reviewer that only says
 * "looks fine" has not verified anything, and letting it approve is worse than
 * having no gate at all. A check with expected/actual/evidence, a `file:line`,
 * a command with an exit code or a test tally all count.
 */
const EVIDENCE_MARKERS: readonly RegExp[] = [
	/\bevidence\b/i,
	/\bexpected\b/i,
	/\bactual\b/i,
	/\bexit\s*(?:code|=)\s*\d+/i,
	/\bcmd\b/i,
	/\b(?:pytest|npm|node|git|make|cmake|ninja|bash|sh|python3?)\b/i,
	/[\w./-]+\.\w+:\d+/,                       // file:line
	/\b\d+\s+(?:passed|failed|skipped)\b/i,    // test tally
	/\bdiff\b/i,
	/\bline\s+\d+/i,
];

/** True when the reviewer backed its verdict with something re-checkable. */
export function hasReviewEvidence(decision: IReviewDecision, rawText?: string): boolean {
	if (decision.checks?.some(c => c.evidence || c.actual || c.expected)) return true;
	const text = rawText ?? decision.reason ?? '';
	return EVIDENCE_MARKERS.some(rx => rx.test(text));
}

/**
 * Apply the "no evidence, no PASS" gate.
 *
 * A PASS that cites nothing verifiable is downgraded to `inconclusive` (never
 * to `fail`): the work is not rejected, it is sent back for a review that
 * actually checks something. FAIL and INCONCLUSIVE pass through untouched.
 */
export function gateReviewDecision(decision: IReviewDecision, rawText?: string): IReviewDecision {
	const verdict = decisionVerdict(decision);
	if (verdict !== 'pass') return { ...decision, verdict };
	if (hasReviewEvidence(decision, rawText)) return { ...decision, verdict };
	return {
		...decision,
		verdict: 'inconclusive',
		vote: -1,
		reason: `PASS without evidence — ${decision.reason || 'no check, no file:line, no command'}`,
		blockedBy: 'reviewer gave PASS without any verifiable evidence',
	};
}

/**
 * Fingerprint of a work output, used to detect a revision that changed nothing.
 *
 * The diff is the real signal; when a work has no diff (a `target: none` run
 * that only reports) the summary stands in for it. Two identical fingerprints
 * mean the next review round would see exactly what the last one rejected.
 */
export function outputFingerprint(output: IWorkOutput | undefined): string {
	if (!output) return '';
	return (output.diff ?? output.summary ?? '').trim();
}

// ---------------------------------------------------------------------------
// Routing: when is multi-agent worth it?
// ---------------------------------------------------------------------------

export interface IRouteDecision {
	readonly useMultiAgent: boolean;
	readonly reason: string;
}

/** Capability domains — a task touching two or more is cross-domain. */
const ROUTE_DOMAINS: ReadonlyArray<readonly [string, RegExp]> = [
	['build', /编译|构建|build|cmake|ninja|打包|出包/i],
	['verify', /验证|测试|回归|test|pytest|bat_test|通过率|用例|pass rate/i],
	['repo', /\bMR\b|合并请求|patch|提交|commit|push|推送|gerrit|gitlab|refs\/for|提\s*pr|\bPR\b/i],
	['debug', /排查|根因|定位|调试|debug|分诊|triage|investigate|root cause/i],
	['doc', /文档|规格|\bISA\b|spec|设计文档/i],
	['sim', /仿真|模拟器|gcusim|logicsim|dracsim|caps|primo/i],
	['llvm', /llvm|efgcu|triton|kurama|lowering|\bIR\b/i],
];

const ROUTE_VERB = /帮我|帮忙|跑|做|改|修|验证|编译|构建|排查|查|写|提|走|完成|搞定|处理|分析|定位|测试|生成|创建|更新|准备|弄|整理|回归|复现|fix|add|implement|refactor|build|test|debug|verify|run|update|create|write|migrate|port|investigate/i;

/** "先…再…" / "编译…验证" — a chain of steps in one request. */
const ROUTE_CHAIN = /(先|第一步|首先).{0,80}(再|然后|接着|之后|第二步|最后)|(编译|构建|build).{0,40}(验证|测试|回归|test|verify)|(验证|测试|回归|test).{0,40}(修复|重新编译|再编译|fix)/i;

/** End-to-end / closed-loop wording. */
const ROUTE_LOOP = /端到端|全流程|完整(链路|流程)|闭环|走一遍|跑通|跑完整|全链路|pipeline|end.to.end|最后.{0,10}(MR|合并请求)/i;

/** Explicit request for the multi-agent workflow. */
const ROUTE_EXPLICIT = /多\s*agent|multi-?agent|subagent|子\s*agent|编排|orchestrat|拆解|并行(处理|跑|做)/i;

/** A pure question that does not ask for any work. */
const ROUTE_PURE_QUESTION = /^(请问|问一下|什么是|为什么|怎么理解|如何理解|解释一下|介绍一下|说明一下|能否|是否|可以吗|what is|why |how does|explain)/i;

/**
 * Repository names that show up in this workspace's tasks.
 *
 * Used to detect a task that spans SEVERAL repositories: those must go through
 * the multi-agent workflow with one agent per repository, otherwise one agent
 * carries every repo's context and the repositories pollute each other.
 */
const KNOWN_REPOS: readonly string[] = [
	'kurama', 'llvm', 'gcusim', 'logicsim', 'caps', 'triton', 'tilelang',
	'flaggems', 'topsop', 'libdevice', 'draco', 'code-agent', 'efgcu',
];

/**
 * Repositories a prompt refers to (distinct, lower-cased).
 *
 * Two sources: the known repo names above, and absolute / home paths whose
 * last segment is the repo directory (`~/work/kurama`, `/srv/gcusim`).
 */
export function detectRepositories(prompt: string): string[] {
	const p = prompt || '';
	const found = new Set<string>();
	for (const repo of KNOWN_REPOS) {
		const rx = new RegExp(`(^|[^\\w-])${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\w-]|$)`, 'i');
		if (rx.test(p)) found.add(repo);
	}
	const pathRx = /(?:~|\/)[\w.-]+(?:\/[\w.-]+)+/g;
	for (const m of p.match(pathRx) || []) {
		const seg = m.split('/').filter(Boolean).pop();
		if (seg && seg.length > 1) found.add(seg.toLowerCase());
	}
	return [...found];
}

/**
 * Decide whether a prompt should go through the multi-agent workflow.
 *
 * The practice write-up is explicit about this: a simple, single-point problem
 * is better served by ONE agent (shorter context, less overhead), while a long,
 * cross-domain / cross-repo task is what the 一拖 N workflow is for. Spawning
 * three agents for "what does this flag do" only burns tokens.
 *
 * Fail-safe: anything that looks like real work defaults to multi-agent; only
 * clearly single-point prompts are routed to the single-agent loop.
 */
export function shouldUseMultiAgent(prompt: string): IRouteDecision {
	const p = (prompt || '').trim();
	if (!p) return { useMultiAgent: false, reason: 'empty prompt' };
	if (p.startsWith('/')) return { useMultiAgent: false, reason: 'slash command' };

	const domains = ROUTE_DOMAINS.filter(([, rx]) => rx.test(p)).map(([name]) => name);
	const hasVerb = ROUTE_VERB.test(p);

	// A short concept question is single-agent even when it mentions
	// "multi-agent" — asking what it is does not need three agents.
	if (ROUTE_PURE_QUESTION.test(p) && p.length < 80 && domains.length < 2) {
		return { useMultiAgent: false, reason: 'single-point question' };
	}
	if (ROUTE_EXPLICIT.test(p)) return { useMultiAgent: true, reason: 'explicit multi-agent request' };
	if (ROUTE_CHAIN.test(p)) return { useMultiAgent: true, reason: 'multi-step chain' };
	if (ROUTE_LOOP.test(p)) return { useMultiAgent: true, reason: 'end-to-end / closed-loop task' };

	// Several repositories in one task: always multi-agent, one agent per repo.
	// A single agent would carry every repo's context and they would pollute
	// each other.
	const repos = detectRepositories(p);
	if (repos.length >= 2) {
		return { useMultiAgent: true, reason: `multi-repo task (${repos.join(', ')})` };
	}

	if (domains.length >= 2 && hasVerb) {
		return { useMultiAgent: true, reason: `cross-domain task (${domains.join('+')})` };
	}
	if (p.length >= 80 && hasVerb) {
		return { useMultiAgent: true, reason: 'long task' };
	}
	return { useMultiAgent: false, reason: 'single-point task' };
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

export interface IMultiAgentOptions {
	/** Number of agent slots (default 3). */
	agentCount?: number;
	/**
	 * Max review rounds per work before it is marked rejected (default 5).
	 *
	 * Five is the maker-checker cap: after five FAIL → fix → re-check rounds
	 * without new information the loop stops and the work is reported, instead
	 * of burning rounds on the same verdict.
	 */
	maxReviewRounds?: number;
	isolation: IIsolationSpec;
	runnerFactory: AgentSlotRunnerFactory;
	onEvent?: (event: IMultiAgentEvent) => void;
	/**
	 * Optional audit-trail sink (append-only JSONL + markdown, see
	 * `agentMultiAgentTrace.ts`). Every dispatch / return / review / retry /
	 * decision is recorded so a run can be reviewed and resumed afterwards.
	 */
	trace?: IMultiAgentTraceSink;
	/**
	 * Called by `cancel()` so the owner can abort in-flight slot work (the
	 * runners' AgentLoops). Without it, cancel only takes effect after the
	 * current round finishes.
	 */
	onCancel?: () => void;
}

/** Minimal trace sink contract (kept here so the orchestrator stays pure). */
export interface IMultiAgentTraceSink {
	event(type: string, payload?: Record<string, unknown>): void;
}

export type IMultiAgentEvent =
	| { type: 'slots-ready'; slots: Array<{ index: number; name: string; workspaceDir: string }> }
	| { type: 'round-start'; round: number; workIds: string[] }
	| { type: 'work-start'; round: number; workId: string; slot: number; agent: string }
	| { type: 'work-done'; round: number; workId: string; slot: number; agent: string; success: boolean; error?: string }
	| { type: 'review-start'; round: number; workId: string; reviewers: number[] }
	| { type: 'review'; round: number; workId: string; verdicts: IReviewVerdict[] }
	| { type: 'revise'; round: number; workId: string; slot: number; agent: string; feedback: string }
	| { type: 'finalize-start'; workId: string; slot: number; agent: string }
	| { type: 'finalize'; workId: string; slot: number; agent: string; result: IFinalizeResult }
	| { type: 'round-end'; round: number; results: IWorkResult[] };

export interface IWorkResult {
	readonly work: IWorkItem;
	readonly workerSlot: number;
	readonly workerName: string;
	readonly status: 'approved' | 'rejected' | 'failed';
	readonly rounds: number;
	readonly verdicts: readonly IReviewVerdict[];
	readonly output?: IWorkOutput;
	readonly finalize?: IFinalizeResult;
	/** Patch exported from the workspace even when the work was not approved. */
	readonly patchFile?: string;
	readonly error?: string;
}

export interface IMultiAgentResult {
	readonly results: IWorkResult[];
	readonly slots: Array<{ index: number; name: string; workspaceDir: string }>;
}

/** Serialises calls into one slot's runner (a slot is never used concurrently). */
class SlotLock {
	private _chain: Promise<unknown> = Promise.resolve();
	run<T>(fn: () => Promise<T>): Promise<T> {
		const next = this._chain.then(fn, fn);
		this._chain = next.then(() => undefined, () => undefined);
		return next;
	}
}

export class MultiAgentOrchestrator {
	private readonly _agentCount: number;
	private readonly _maxReviewRounds: number;
	/** Works waiting to be picked up; `queueWork` appends while a run is live. */
	private _queue: IWorkItem[] = [];
	/** Set by `cancel()`: stop after the current round. */
	private _cancelled = false;

	constructor(private readonly _options: IMultiAgentOptions) {
		this._agentCount = Math.max(1, _options.agentCount ?? 3);
		this._maxReviewRounds = Math.max(1, _options.maxReviewRounds ?? 5);
	}

	/** Record one audit-trail event; a broken sink never breaks the run. */
	private _trace(type: string, payload: Record<string, unknown>): void {
		try { this._options.trace?.event(type, payload); } catch { /* trace is best effort */ }
	}

	/**
	 * Add a work item to the queue.
	 *
	 * Called before `run()` to seed the queue, or while a run is in progress
	 * (the pinned input row in the multi-agent TUI) — the next round picks it up.
	 */
	queueWork(work: IWorkItem): void {
		this._queue.push(work);
	}

	/** Stop after the current round and drop anything still queued. */
	cancel(): void {
		this._cancelled = true;
		this._queue = [];
		try { this._options.onCancel?.(); } catch { /* listener errors never break the run */ }
	}

	async run(works: readonly IWorkItem[]): Promise<IMultiAgentResult> {
		const slots: IAgentSlot[] = [];
		const locks: SlotLock[] = [];

		// Always create ALL slots, even when fewer than `agentCount` works remain:
		// the unassigned agents still review the others' work.
		for (let i = 0; i < this._agentCount; i++) {
			const environment = new AgentEnvironment(i, this._options.isolation);
			await environment.prepare();
			const slot: IAgentSlot = {
				index: i,
				name: environment.name,
				environment,
				runner: undefined as unknown as IAgentSlotRunner,
			};
			slot.runner = this._options.runnerFactory({
				index: i,
				name: environment.name,
				environment,
			});
			slots.push(slot);
			locks.push(new SlotLock());
		}

		this._emit({
			type: 'slots-ready',
			slots: slots.map(s => ({ index: s.index, name: s.name, workspaceDir: s.environment.workspaceDir })),
		});

		const results: IWorkResult[] = [];
		// `this._queue` stays live: `queueWork()` may append while a round runs.
		this._queue = [...this._queue, ...works];
		let round = 0;
		/** Works that finished (any status) and works that were approved. */
		const doneIds = new Set<string>();
		const approvedIds = new Set<string>();

		this._trace('task_start', {
			goal: works.map(w => w.title).join('; '),
			works: works.map(w => ({
				id: w.id, title: w.title, target: w.target || 'none',
				scope: w.scope, dependsOn: w.dependsOn,
			})),
			agents: this._agentCount,
			maxReviewRounds: this._maxReviewRounds,
			isolation: { mode: this._options.isolation.mode, rootDir: this._options.isolation.rootDir },
		});

		try {
			while (this._queue.length > 0 && !this._cancelled) {
				// Dependency graph: a work runs only when every dependency was
				// APPROVED. A dependency that finished without approval blocks the
				// dependent — running it would build on a missing input.
				const blockedNow: Array<{ work: IWorkItem; reason: string }> = [];
				const pending: IWorkItem[] = [];
				for (const w of this._queue) {
					const badDep = (w.dependsOn || []).find(d => doneIds.has(d) && !approvedIds.has(d));
					if (badDep) blockedNow.push({ work: w, reason: `dependency ${badDep} was not approved` });
					else pending.push(w);
				}
				if (blockedNow.length > 0) {
					this._queue = pending;
					const blockedResults: IWorkResult[] = blockedNow.map(({ work, reason }) => {
						this._trace('decision', {
							workId: work.id, question: 'run or skip?',
							chosen: 'skip — dependency not approved', rationale: reason,
						});
						return {
							work, workerSlot: -1, workerName: 'orchestrator',
							status: 'failed' as const, rounds: 0, verdicts: [], error: reason,
						};
					});
					results.push(...blockedResults);
					this._emit({ type: 'round-end', round, results: blockedResults });
					continue;
				}

				const runnable = this._queue.filter(w => (w.dependsOn || []).every(d => approvedIds.has(d)));
				if (runnable.length === 0) {
					// Nothing can run while the queue is not empty: a dependency
					// cycle, or a dependency that never existed.
					const stuck: IWorkResult[] = this._queue.map(work => {
						const reason = 'dependency cycle or unsatisfiable dependency';
						this._trace('decision', {
							workId: work.id, question: 'run or skip?',
							chosen: 'skip — no runnable work', rationale: reason,
						});
						return {
							work, workerSlot: -1, workerName: 'orchestrator',
							status: 'failed' as const, rounds: 0, verdicts: [], error: reason,
						};
					});
					this._queue = [];
					results.push(...stuck);
					this._emit({ type: 'round-end', round, results: stuck });
					break;
				}

				round++;
				const batch = runnable.slice(0, this._agentCount);
				this._queue = this._queue.filter(w => !batch.includes(w));
				const assignments = batch.map((work, i) => ({ work, slot: slots[i] }));
				this._emit({ type: 'round-start', round, workIds: batch.map(w => w.id) });

				// Phase 1: each assigned slot does its own work in its isolated env.
				const outputs = await Promise.all(assignments.map(async ({ work, slot }) => {
					this._emit({ type: 'work-start', round, workId: work.id, slot: slot.index, agent: slot.name });
					this._trace('step_start', {
						workId: work.id, round, title: work.title, intent: work.description,
					});
					this._trace('dispatch', {
						workId: work.id, round, agent: slot.name, slot: slot.index,
						brief: work.description, target: work.target || 'none',
						repo: work.repo, branch: work.branch,
						scope: work.scope, dependsOn: work.dependsOn,
					});
					try {
						const output = await locks[slot.index].run(() => slot.runner.runWork(work));
						this._trace('return', {
							workId: work.id, round, agent: slot.name,
							status: output.success ? 'ok' : 'failed',
							summary: output.summary, artifacts: output.artifacts, error: output.error,
						});
						this._emit({
							type: 'work-done', round, workId: work.id, slot: slot.index,
							agent: slot.name, success: output.success, error: output.error,
						});
						return { work, slot, output, error: undefined as string | undefined };
					} catch (err) {
						const message = (err as Error).message || String(err);
						const output: IWorkOutput = { summary: '', success: false, error: message };
						this._trace('return', {
							workId: work.id, round, agent: slot.name, status: 'failed', error: message,
						});
						this._emit({
							type: 'work-done', round, workId: work.id, slot: slot.index,
							agent: slot.name, success: false, error: message,
						});
						return { work, slot, output, error: message };
					}
				}));

				// Phase 2 + 3: review (other two agents), revise on -1, finalize on 2x +1.
				const roundResults = await Promise.all(outputs.map(async ({ work, slot, output, error }) => {
					if (error) {
						return {
							work, workerSlot: slot.index, workerName: slot.name,
							status: 'failed' as const, rounds: 0, verdicts: [], output, error,
						};
					}
					return this._reviewAndFinalize(work, slot, output, slots, locks);
				}));

				for (const r of roundResults) {
					doneIds.add(r.work.id);
					if (r.status === 'approved') approvedIds.add(r.work.id);
				}
				results.push(...roundResults);
				this._emit({ type: 'round-end', round, results: roundResults });
			}
		} finally {
			const openItems = results
				.filter(r => r.status !== 'approved')
				.map(r => `${r.work.id}: ${r.status}${r.error ? ` — ${r.error}` : ''}`);
			this._trace('task_end', {
				result: results.length > 0 && openItems.length === 0 ? 'success' : (this._cancelled ? 'aborted' : 'failed'),
				summary: `${results.filter(r => r.status === 'approved').length}/${results.length} work(s) approved`,
				openItems,
			});
			for (const slot of slots) {
				try { slot.runner.dispose(); } catch { /* best effort */ }
				try { await slot.environment.dispose(); } catch { /* best effort */ }
			}
		}

		return {
			results,
			slots: slots.map(s => ({ index: s.index, name: s.name, workspaceDir: s.environment.workspaceDir })),
		};
	}

	private async _reviewAndFinalize(
		work: IWorkItem,
		worker: IAgentSlot,
		initialOutput: IWorkOutput,
		slots: readonly IAgentSlot[],
		locks: readonly SlotLock[],
	): Promise<IWorkResult> {
		let output = initialOutput;
		let rounds = 0;
		const verdicts: IReviewVerdict[] = [];
		let approved = false;
		/** Set when a revision produced an identical result: stop burning rounds. */
		let stalled: string | undefined;
		/** Hint handed to the reviewers after an INCONCLUSIVE round. */
		let probeHint: string | undefined;
		/** At most one probe round per work: gather evidence, then decide. */
		let probeRounds = 0;

		// The other two agents always review, regardless of whether they were
		// assigned a work item in this round.
		const reviewers = slots.filter(s => s.index !== worker.index);

		while (rounds < this._maxReviewRounds && !this._cancelled) {
			rounds++;
			this._emit({
				type: 'review-start', round: rounds, workId: work.id,
				reviewers: reviewers.map(r => r.index),
			});
			const roundVerdicts = await Promise.all(reviewers.map(async reviewer => {
				try {
					const decision = await locks[reviewer.index].run(() => reviewer.runner.review(work, output, probeHint));
					const verdict = decisionVerdict(decision);
					return {
						reviewerSlot: reviewer.index,
						reviewerName: reviewer.name,
						workId: work.id,
						vote: verdict === 'pass' ? 1 as const : -1 as const,
						verdict,
						reason: decision.reason,
						round: rounds,
						checks: decision.checks,
						issues: decision.issues,
						blockedBy: decision.blockedBy,
						nextProbe: decision.nextProbe,
					} as IReviewVerdict;
				} catch (err) {
					return {
						reviewerSlot: reviewer.index,
						reviewerName: reviewer.name,
						workId: work.id,
						vote: -1 as const,
						verdict: 'fail' as const,
						reason: `review failed: ${(err as Error).message || String(err)}`,
						round: rounds,
					} as IReviewVerdict;
				}
			}));
			verdicts.push(...roundVerdicts);
			this._emit({ type: 'review', round: rounds, workId: work.id, verdicts: roundVerdicts });
			for (const v of roundVerdicts) {
				this._trace('review', {
					workId: work.id, round: rounds, reviewer: v.reviewerName,
					verdict: v.verdict, reason: v.reason,
					checks: v.checks, issues: v.issues, blockedBy: v.blockedBy,
				});
			}

			// Only an explicit PASS from every reviewer approves the work.
			// INCONCLUSIVE is not an approval: nobody verified it.
			if (roundVerdicts.every(v => v.verdict === 'pass')) {
				approved = true;
				break;
			}

			// No point revising after the final review round — the revision would
			// never be reviewed again.
			if (rounds >= this._maxReviewRounds) {
				this._trace('decision', {
					workId: work.id, round: rounds,
					question: 'keep revising or stop?',
					chosen: 'stop — review round cap reached',
					rationale: `no PASS after ${rounds} round(s) (cap ${this._maxReviewRounds})`,
					evidence: roundVerdicts.map(v => `${v.reviewerName}:${v.verdict}`).join(', '),
				});
				break;
			}

			// Graph branch: INCONCLUSIVE is "nobody could verify", not "the work
			// is wrong". Sending it back to the worker as a code change is the
			// wrong move — the reviewer has to gather the missing evidence first.
			// One probe round re-reviews the SAME output with the reviewer's own
			// next_probe; only if that still cannot decide do we fall through to
			// the normal revise path.
			const nonPass = roundVerdicts.filter(v => v.verdict !== 'pass');
			const anyFail = nonPass.some(v => v.verdict === 'fail');
			const probes = nonPass
				.filter(v => v.verdict === 'inconclusive' && v.nextProbe)
				.map(v => v.nextProbe as string);
			if (!anyFail && probes.length > 0 && probeRounds < 1) {
				probeRounds++;
				probeHint = `A previous review of this work was INCONCLUSIVE. Run this probe before voting: ${probes.join(' | ')}`;
				this._trace('decision', {
					workId: work.id, round: rounds,
					question: 'revise the worker or gather evidence first?',
					chosen: 'probe — re-review the same output with the reviewer probe',
					rationale: 'INCONCLUSIVE means nobody could verify the work, not that the work is wrong',
					evidence: probes.join(' | '),
				});
				continue;
			}

			// At least one non-pass: feed every reason back to the worker.
			const feedback = roundVerdicts
				.filter(v => v.verdict !== 'pass')
				.map(v => `[${v.reviewerName}] ${v.verdict.toUpperCase()}: ${v.reason}`
					+ (v.issues && v.issues.length > 0
						? '\n' + v.issues.map(i => `  - ${i.where ? `${i.where}: ` : ''}${i.problem}${i.needs ? ` (needs: ${i.needs})` : ''}`).join('\n')
						: '')
					+ (v.blockedBy ? `\n  blocked by: ${v.blockedBy}` : ''))
				.join('\n');
			this._emit({
				type: 'revise', round: rounds, workId: work.id,
				slot: worker.index, agent: worker.name, feedback,
			});
			this._trace('retry', {
				workId: work.id, round: rounds, attempt: rounds + 1,
				changed: ['worker revision from reviewer feedback'],
				predict: 'the revision addresses every issue above and passes the next review',
				feedback,
			});
			const before = outputFingerprint(output);
			try {
				output = await locks[worker.index].run(() => worker.runner.runWork(work, feedback, output));
			} catch (err) {
				return {
					work, workerSlot: worker.index, workerName: worker.name,
					status: 'failed', rounds, verdicts, output,
					error: (err as Error).message || String(err),
				};
			}
			// No new information: the worker produced the exact same result, so
			// the next review round would repeat the same verdict. Stop here
			// instead of burning the remaining rounds (maker-checker rule:
			// "没有新信息的重复重试直接停").
			if (outputFingerprint(output) === before) {
				stalled = 'no new information: the revision produced an identical result';
				this._trace('decision', {
					workId: work.id, round: rounds,
					question: 'retry again or stop?',
					chosen: 'stop — the revision produced an identical result',
					rationale: 'another review round would repeat the same verdict',
					evidence: `fingerprint unchanged after round ${rounds}`,
				});
				break;
			}
		}

		if (this._cancelled) {
			return {
				work, workerSlot: worker.index, workerName: worker.name,
				status: 'failed', rounds, verdicts, output, error: 'Cancelled',
			};
		}

		if (!approved) {
			// Keep the worker's change: a rejected work still produced a patch,
			// and the next iteration (or the user) needs it on disk. Without this
			// the diff only lived in the throwaway worktree.
			const patchFile = await this._exportRejectedPatch(worker, work, locks);
			if (patchFile) this._trace('artifact', { workId: work.id, path: patchFile, kind: 'patch' });
			return {
				work, workerSlot: worker.index, workerName: worker.name,
				status: 'rejected', rounds, verdicts, output, patchFile,
				// Surface the worker's own error (e.g. an LLM/API failure) on the
				// result: without this the rejection looks like a pure review
				// verdict and the real cause is only buried in `output.error`.
				error: output.error ?? stalled,
			};
		}

		// Two +1s: the worker may now finalize (Gerrit patch / Gitee MR + CI).
		this._emit({ type: 'finalize-start', workId: work.id, slot: worker.index, agent: worker.name });
		let finalize: IFinalizeResult;
		try {
			finalize = await locks[worker.index].run(() => worker.runner.finalize(work, output));
		} catch (err) {
			finalize = { success: false, summary: '', error: (err as Error).message || String(err) };
		}
		this._emit({
			type: 'finalize', workId: work.id, slot: worker.index,
			agent: worker.name, result: finalize,
		});
		if (finalize.patchFile) {
			this._trace('artifact', { workId: work.id, path: finalize.patchFile, kind: 'patch' });
		}
		if (finalize.patchUrl) {
			this._trace('artifact', { workId: work.id, path: finalize.patchUrl, kind: 'gerrit' });
		}
		if (finalize.mrUrl) {
			this._trace('artifact', { workId: work.id, path: finalize.mrUrl, kind: 'mr' });
		}

		return {
			work, workerSlot: worker.index, workerName: worker.name,
			status: finalize.success ? 'approved' : 'failed',
			rounds, verdicts, output, finalize,
			error: finalize.success ? undefined : finalize.error,
		};
	}

	/**
	 * Best-effort patch export for a work that was NOT approved.
	 *
	 * Reviewers voted -1 (the worker's patch needs more work) or the run was
	 * cancelled: the workspace is about to be disposed, so the change has to be
	 * written out first or it is gone forever.
	 */
	private async _exportRejectedPatch(
		worker: IAgentSlot,
		work: IWorkItem,
		locks: readonly SlotLock[],
	): Promise<string | undefined> {
		try {
			return await locks[worker.index].run(async () => {
				const patchFile = await worker.runner.exportPatch?.(work);
				return patchFile || undefined;
			});
		} catch {
			return undefined;
		}
	}

	private _emit(event: IMultiAgentEvent): void {
		try { this._options.onEvent?.(event); } catch { /* listener errors never break the run */ }
	}
}
