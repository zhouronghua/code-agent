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
	readonly vote: 1 | -1;
	readonly reason: string;
	readonly round: number;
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

export interface IReviewDecision {
	readonly vote: 1 | -1;
	readonly reason: string;
}

/**
 * The per-slot agent implementation. The orchestrator only depends on this
 * interface, so the review/vote state machine can be tested with fakes and the
 * real implementation can wrap `AgentLoop`.
 */
export interface IAgentSlotRunner {
	/** Do the work (or revise it when `feedback` is present). */
	runWork(work: IWorkItem, feedback?: string, previousOutput?: IWorkOutput): Promise<IWorkOutput>;
	/** Review another agent's work. Must be read-only. */
	review(work: IWorkItem, output: IWorkOutput): Promise<IReviewDecision>;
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

/**
 * Parse a reviewer's reply into a +1 / -1 verdict plus a reason.
 *
 * Fail-closed: a reply that does not clearly say `+1` is treated as `-1`, so a
 * reviewer that rambles without approving can never let a work through.
 */
export function parseReviewVerdict(text: string): IReviewDecision {
	const raw = (text || '').trim();
	const plusMatch = PLUS_ONE.exec(raw);
	const minusMatch = MINUS_ONE.exec(raw);

	let vote: 1 | -1;
	if (minusMatch && !plusMatch) {
		vote = -1;
	} else if (plusMatch && !minusMatch) {
		vote = 1;
	} else if (plusMatch && minusMatch) {
		// Both tokens present: the first one wins (e.g. "VOTE: -1 ... not +1").
		vote = (plusMatch.index ?? 0) < (minusMatch.index ?? 0) ? 1 : -1;
	} else {
		vote = -1;
	}

	let reason = '';
	const labelled = raw.match(/(?:reason|理由)\s*[:：]\s*([\s\S]+)/i);
	if (labelled) {
		reason = labelled[1].trim();
	} else {
		reason = raw.replace(/(^|[^\w])[+-]1([^\w]|$)/g, ' ').replace(/\s+/g, ' ').trim();
	}
	if (!reason) {
		reason = vote === 1 ? 'approved' : 'rejected without a stated reason';
	}
	return { vote, reason };
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

export interface IMultiAgentOptions {
	/** Number of agent slots (default 3). */
	agentCount?: number;
	/** Max review rounds per work before it is marked rejected (default 3). */
	maxReviewRounds?: number;
	isolation: IIsolationSpec;
	runnerFactory: AgentSlotRunnerFactory;
	onEvent?: (event: IMultiAgentEvent) => void;
	/**
	 * Called by `cancel()` so the owner can abort in-flight slot work (the
	 * runners' AgentLoops). Without it, cancel only takes effect after the
	 * current round finishes.
	 */
	onCancel?: () => void;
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
		this._maxReviewRounds = Math.max(1, _options.maxReviewRounds ?? 3);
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

		try {
			while (this._queue.length > 0 && !this._cancelled) {
				round++;
				const batch = this._queue.splice(0, this._agentCount);
				const assignments = batch.map((work, i) => ({ work, slot: slots[i] }));
				this._emit({ type: 'round-start', round, workIds: batch.map(w => w.id) });

				// Phase 1: each assigned slot does its own work in its isolated env.
				const outputs = await Promise.all(assignments.map(async ({ work, slot }) => {
					this._emit({ type: 'work-start', round, workId: work.id, slot: slot.index, agent: slot.name });
					try {
						const output = await locks[slot.index].run(() => slot.runner.runWork(work));
						this._emit({
							type: 'work-done', round, workId: work.id, slot: slot.index,
							agent: slot.name, success: output.success, error: output.error,
						});
						return { work, slot, output, error: undefined as string | undefined };
					} catch (err) {
						const message = (err as Error).message || String(err);
						const output: IWorkOutput = { summary: '', success: false, error: message };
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

				results.push(...roundResults);
				this._emit({ type: 'round-end', round, results: roundResults });
			}
		} finally {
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
					const decision = await locks[reviewer.index].run(() => reviewer.runner.review(work, output));
					return {
						reviewerSlot: reviewer.index,
						reviewerName: reviewer.name,
						workId: work.id,
						vote: decision.vote,
						reason: decision.reason,
						round: rounds,
					} as IReviewVerdict;
				} catch (err) {
					return {
						reviewerSlot: reviewer.index,
						reviewerName: reviewer.name,
						workId: work.id,
						vote: -1 as const,
						reason: `review failed: ${(err as Error).message || String(err)}`,
						round: rounds,
					} as IReviewVerdict;
				}
			}));
			verdicts.push(...roundVerdicts);
			this._emit({ type: 'review', round: rounds, workId: work.id, verdicts: roundVerdicts });

			if (roundVerdicts.every(v => v.vote === 1)) {
				approved = true;
				break;
			}

			// At least one -1: feed every rejection reason back to the worker.
			// No point revising after the final review round — the revision would
			// never be reviewed again.
			if (rounds >= this._maxReviewRounds) break;
			const feedback = roundVerdicts
				.filter(v => v.vote === -1)
				.map(v => `[${v.reviewerName}] ${v.reason}`)
				.join('\n');
			this._emit({
				type: 'revise', round: rounds, workId: work.id,
				slot: worker.index, agent: worker.name, feedback,
			});
			try {
				output = await locks[worker.index].run(() => worker.runner.runWork(work, feedback, output));
			} catch (err) {
				return {
					work, workerSlot: worker.index, workerName: worker.name,
					status: 'failed', rounds, verdicts, output,
					error: (err as Error).message || String(err),
				};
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
			return {
				work, workerSlot: worker.index, workerName: worker.name,
				status: 'rejected', rounds, verdicts, output, patchFile,
				// Surface the worker's own error (e.g. an LLM/API failure) on the
				// result: without this the rejection looks like a pure review
				// verdict and the real cause is only buried in `output.error`.
				error: output.error,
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
