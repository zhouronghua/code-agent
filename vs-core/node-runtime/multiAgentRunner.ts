/*---------------------------------------------------------------------------------------------
 *  Multi-Agent Slot Runner (real AgentLoop implementation)
 *
 *  Wraps `AgentLoop` so each of the three isolated agent slots can:
 *    - do a work item (and revise it when reviewers vote -1),
 *    - review another agent's work (read-only, Ask mode),
 *    - finalize an approved work (Gerrit patch / Gitee branch+MR + CI).
 *
 *  Every call builds a fresh AgentLoop bound to the slot's isolated workspace
 *  and environment, so no conversation state or tool side effect leaks between
 *  slots or between work items.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { URI } from 'vs/base/common/uri';
import { AgentLoop } from 'vs/workbench/contrib/agent/common/agent';
import { AgentModeManager } from 'vs/workbench/contrib/agent/common/agentModes';
import { AgentCheckpointManager } from 'vs/workbench/contrib/agent/common/agentCheckpoint';
import { AgentSessionManager } from 'vs/workbench/contrib/agent/common/agentSessions';
import { ToolRegistry } from 'vs/workbench/contrib/agent/common/agentTools';
import { ReadFileTool } from 'vs/workbench/contrib/agent/common/tools/readFile';
import { WriteFileTool } from 'vs/workbench/contrib/agent/common/tools/writeFile';
import { EditFileTool } from 'vs/workbench/contrib/agent/common/tools/editFile';
import { ListDirectoryTool } from 'vs/workbench/contrib/agent/common/tools/listDir';
import { SearchTextTool } from 'vs/workbench/contrib/agent/common/tools/searchText';
import { SearchFilesTool } from 'vs/workbench/contrib/agent/common/tools/searchFiles';
import { RunTerminalTool } from 'vs/workbench/contrib/agent/common/tools/runTerminal';
import { PollTool } from 'vs/workbench/contrib/agent/common/tools/poll';
import {
	AgentEnvironment,
	IAgentSlotRunner,
	IFinalizeResult,
	IReviewDecision,
	IWorkItem,
	IWorkOutput,
	gateReviewDecision,
	parseReviewVerdict,
} from 'vs/workbench/contrib/agent/common/agentMultiAgent';
import { AgentMode, IAgentConfig, MessageRole } from 'vs/workbench/services/agent/common/agentModels';
import { ILLMProvider } from 'vs/workbench/services/agent/browser/llmProvider';
import { NodeFileService } from './nodeFileService';
import { NodeSearchService } from './nodeSearchService';
import { NodeTerminalService } from './nodeTerminalService';

export interface IAgentLoopRunnerOptions {
	readonly config: IAgentConfig;
	readonly provider: ILLMProvider;
	/** Optional per-slot provider (e.g. a different model for each agent). */
	readonly providerFactory?: (slotIndex: number) => ILLMProvider;
	/** Extra system prompt appended to every slot's system prompt. */
	readonly extraSystemPrompt?: string;
	/** Progress log sink (one line per phase). */
	readonly onLog?: (slotIndex: number, slotName: string, message: string) => void;
}

// ---------------------------------------------------------------------------
// Prompt builders (exported so tests can assert the contract)
// ---------------------------------------------------------------------------

/**
 * Shared per-work artifact directory.
 *
 * Lives next to the slot workspaces (`<isolationRoot>/artifacts/<workId>/`),
 * NOT inside one: the reviewer runs in its own isolated workspace and could
 * never read a file the worker wrote into its own. This is the one controlled
 * exception to "stay inside your workspace" — the worker writes its logs here
 * and the reviewers read them, so a review is based on evidence instead of the
 * worker's own summary ("主 Agent 只收结论 + 产物路径").
 */
export function workArtifactsDir(env: AgentEnvironment, workId: string): string {
	return nodePath.join(nodePath.dirname(env.workspaceDir), 'artifacts', workId);
}

export function buildWorkPrompt(work: IWorkItem, env: AgentEnvironment, feedback?: string, previousOutput?: IWorkOutput): string {
	const lines: string[] = [];
	const artifacts = workArtifactsDir(env, work.id);
	lines.push(`You are ${env.name}, one of three isolated agents.`);
	lines.push(`Your isolated workspace: ${env.workspaceDir}`);
	lines.push(`Isolation env: HOME=${env.env.HOME} AGENT_HOME=${env.env.AGENT_HOME}`
		+ (env.env.PYTHONPATH ? ` PYTHONPATH=${env.env.PYTHONPATH}` : '')
		+ (env.env.LD_PRELOAD ? ` LD_PRELOAD=${env.env.LD_PRELOAD}` : ''));
	lines.push('');
	lines.push(`## Work item: ${work.title} (${work.id})`);
	lines.push(work.description);
	if (work.repo) lines.push(`Repository: ${work.repo}`);
	if (work.branch) lines.push(`Target branch: ${work.branch}`);
	if (work.repo) {
		lines.push('');
		lines.push('## Repository boundary');
		lines.push(`This sub-task owns the repository: ${work.repo}.`);
		lines.push('Do NOT modify any other repository — another agent owns it, and each agent');
		lines.push('has its own isolated workspace so the repositories never share context.');
	}
	if (work.scope && work.scope.length > 0) {
		lines.push('');
		lines.push('## Scope (stay inside it)');
		lines.push(`This sub-task is scoped to: ${work.scope.join(', ')}.`);
		lines.push('Do not expand into other components — another agent owns them.');
	}
	lines.push('');
	lines.push('## Rules');
	lines.push(`- Work ONLY inside your isolated workspace (${env.workspaceDir}). Never touch another agent's workspace.`);
	lines.push('- Use the isolated environment for every command (the terminal already has it).');
	lines.push('- Verify your change (build/tests) before reporting.');
	lines.push('- Do NOT push to Gerrit/Gitee yet: two other agents must review and vote +1 first.');
	lines.push('- Finish with a concise summary of what you changed and how you verified it.');
	lines.push('');
	lines.push('## Success criteria');
	lines.push('- State in one line what "done" means for this work item, then make the change satisfy it.');
	lines.push('- Every claim in your summary must be backed by something a reviewer can re-check:');
	lines.push('  a file:line, a command and its exit code, or a log file.');
	lines.push('');
	lines.push('## Artifacts on disk');
	lines.push(`- Write your verification log to ${artifacts}/ (e.g. build.log, test.log).`);
	lines.push('- Report the artifact paths in your summary. The reviewers read those files,');
	lines.push('  not just your words — a summary nobody can verify is not evidence.');

	if (feedback) {
		lines.push('');
		lines.push('## Revision requested');
		lines.push('The other two agents reviewed your work and did not approve it:');
		lines.push(feedback);
		if (previousOutput?.summary) {
			lines.push('');
			lines.push('## Your previous summary');
			lines.push(previousOutput.summary);
		}
		if (previousOutput?.diff) {
			lines.push('');
			lines.push('## Your previous diff');
			lines.push(previousOutput.diff);
		}
		lines.push('');
		lines.push('Address every point above, re-verify, and report the updated result.');
		lines.push('A revision that changes nothing is stopped instead of re-reviewed.');
	}
	return lines.join('\n');
}

export function buildReviewPrompt(
	work: IWorkItem,
	output: IWorkOutput,
	reviewerName: string,
	workerName: string,
	artifactsDir?: string,
	hint?: string,
): string {
	const lines: string[] = [];
	lines.push(`You are ${reviewerName}, an independent reviewer. You are reviewing the work done by ${workerName}.`);
	lines.push('This is a READ-ONLY review: do not modify any files.');
	lines.push('');
	lines.push(`## Work item: ${work.title} (${work.id})`);
	lines.push(work.description);
	if (work.scope && work.scope.length > 0) {
		lines.push(`Scope: ${work.scope.join(', ')}`);
	}
	lines.push('');
	lines.push('## What the worker claims (a claim, NOT evidence)');
	lines.push(output.summary || '(no summary)');
	if (output.error) {
		lines.push('');
		lines.push('## Worker error');
		lines.push(output.error);
	}
	if (output.diff) {
		lines.push('');
		lines.push('## Worker diff');
		lines.push(output.diff);
	}
	if (output.artifacts && output.artifacts.length > 0) {
		lines.push('');
		lines.push('## Artifacts');
		lines.push(output.artifacts.join('\n'));
	}
	if (artifactsDir) {
		lines.push('');
		lines.push('## Artifacts on disk');
		lines.push(`The worker was asked to write its verification logs to ${artifactsDir}/`);
		lines.push('Read them yourself — do not take the summary at its word.');
	}
	if (hint) {
		lines.push('');
		lines.push('## Probe round');
		lines.push(hint);
		lines.push('This round re-reviews the SAME output: the worker was not asked to change anything.');
	}
	lines.push('');
	lines.push('## Your task');
	lines.push('Verify the work yourself: check the diff, read the artifacts, and re-run a');
	lines.push('read-only command if you need to. A PASS with no evidence is rejected by the');
	lines.push('harness, so cite what you actually checked.');
	lines.push('');
	lines.push('Reply with exactly this shape:');
	lines.push('VERDICT: PASS | FAIL | INCONCLUSIVE');
	lines.push('Reason: <one line>');
	lines.push('CHECKS:');
	lines.push('- c1 | criterion: <what must hold> | result: PASS|FAIL | expected: <...> | actual: <...> | evidence: <file:line or cmd exit=0>');
	lines.push('ISSUES:');
	lines.push('- i1 | where: <file:line> | problem: <what is wrong> | needs: <what the worker must change>');
	lines.push('BLOCKED_BY: <only for INCONCLUSIVE: what you could not verify>');
	lines.push('NEXT_PROBE: <only for INCONCLUSIVE: the read-only check that would settle it>');
	lines.push('');
	lines.push('Rules:');
	lines.push('- PASS only when every required criterion has verifiable evidence.');
	lines.push('- FAIL when a criterion is not met or the evidence contradicts the claim; ISSUES must be concrete.');
	lines.push('- INCONCLUSIVE when you cannot verify (missing evidence, blocked environment) — it is NOT a pass.');
	return lines.join('\n');
}

export function buildFinalizePrompt(work: IWorkItem, output: IWorkOutput, env: AgentEnvironment): string {
	const target = work.target || 'none';
	const lines: string[] = [];
	lines.push(`You are ${env.name}. The other two agents approved your work with +1, +1.`);
	lines.push(`Your isolated workspace: ${env.workspaceDir}`);
	lines.push('');
	lines.push(`## Work item: ${work.title} (${work.id})`);
	lines.push(work.description);
	lines.push('');
	lines.push('## Approved summary');
	lines.push(output.summary || '(no summary)');
	if (output.diff) {
		lines.push('');
		lines.push('## Approved diff');
		lines.push(output.diff);
	}
	lines.push('');
	lines.push('## Finalize');
	if (target === 'gerrit') {
		lines.push(`- Repository: ${work.repo || '(current workspace)'}`);
		lines.push(`- Create a commit and push a patch to Gerrit: git push origin HEAD:refs/for/${work.branch || 'main'}`);
		lines.push('- Report the Gerrit change URL in your final answer.');
	} else if (target === 'gitee') {
		lines.push(`- Repository: ${work.repo || '(current workspace)'}`);
		lines.push(`- Create a branch, push it, create a Merge Request targeting ${work.branch || 'master'}.`);
		lines.push('- Comment `ci go` on the MR to trigger CI, then monitor CI until it passes.');
		lines.push('- Report the MR URL and the final CI status in your final answer.');
	} else {
		lines.push('- No external action is required (no Gerrit/Gitee push).');
		lines.push('- The harness exports your workspace diff as a patch file, so make sure the');
		lines.push('  complete fix is in the workspace (no leftover debug edits).');
		lines.push('- Report the changed files and how you verified them.');
	}
	return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Extract the first URL matching a pattern from free-form text. */
export function extractUrl(text: string, pattern: RegExp): string | undefined {
	const m = pattern.exec(text || '');
	return m ? m[0] : undefined;
}

/**
 * Parse the final CI status from a finalize answer.
 *
 * The worker is asked to monitor CI until it passes, so the LAST status word in
 * the reply is the authoritative one (e.g. "CI failed first, then passed after
 * retry" → passed). Returns `undefined` when the reply never mentions a CI
 * status, so a `target: none` work is not misread as a CI failure.
 *
 * Local test tallies are NOT a CI verdict: a finalize answer that reports the
 * worker's own verification ("pytest: 40 passed, 3 failed", "check: 0 failed")
 * used to parse as `failed` and turned a good run into `error=CI failed`
 * (session session_1798521883223_hnuj9u). Counts and negated forms are removed
 * before the status words are scanned.
 */
export function parseCiStatus(text: string): 'passed' | 'failed' | undefined {
	const t = text || '';
	if (!/\b(ci|pipeline|check|checks|job|mr|merge request)\b/i.test(t)) return undefined;
	const cleaned = t
		// "40 passed" / "3 failed" / "0 failures" — local test tallies.
		.replace(/\b\d+\s+(?:passed|passing|failed|failing|failure|failures|skipped|errors?)\b/gi, ' ')
		// "no failures" / "without failure" / "0 errors" — negations.
		.replace(/\b(?:no|zero|without|not|any)\s+(?:any\s+)?(?:ci\s+)?(?:failures?|failed|failing|errors?)\b/gi, ' ')
		.replace(/\bno\s+errors?\b/gi, ' ');
	const re = /\b(pass|passed|passing|success|succeeded|green|fail|failed|failing|failure|red)\b/gi;
	let last: 'passed' | 'failed' | undefined;
	let m: RegExpExecArray | null;
	while ((m = re.exec(cleaned)) !== null) {
		const word = m[1].toLowerCase();
		last = /^(pass|passed|passing|success|succeeded|green)$/.test(word) ? 'passed' : 'failed';
	}
	return last;
}

/** Scratch dirs the isolation layer creates inside every slot workspace. */
export const WORKSPACE_SCRATCH_DIRS = ['.agent-home', '.tmp', '.cache'];

/** `git` pathspecs that keep the isolation scratch dirs out of a diff. */
export function workspaceDiffExcludes(): string {
	return WORKSPACE_SCRATCH_DIRS.map(d => `':(exclude)${d}'`).join(' ');
}

/**
 * Diff of the slot workspace against the commit the workspace started from.
 *
 * Comparing to `HEAD` is wrong twice over: (a) a worker that COMMITS its work
 * leaves `git diff HEAD` empty, so the reviewers were shown "no diff" and the
 * finalize step exported no patch (branch
 * user/ronghua.zhou/draco-gemm-copy-daily-tests in
 * session_1798521883223_hnuj9u); (b) untracked files (a brand new test module)
 * never show up at all. Staging everything first and diffing against the base
 * commit covers committed + staged + untracked changes in one unified diff.
 */
export async function workspaceDiff(env: AgentEnvironment): Promise<string> {
	const exclude = workspaceDiffExcludes();
	// Stage everything (new files included) so the diff is complete.
	await env.exec(`git add -A -- . ${exclude} 2>/dev/null`, { timeoutMs: 20_000 });
	const base = env.baseCommit;
	const probes = base
		? [
			`git diff --cached ${base} -- . ${exclude} 2>/dev/null`,
			`git diff ${base} -- . ${exclude} 2>/dev/null`,
		]
		: [
			`git diff --cached HEAD -- . ${exclude} 2>/dev/null`,
			`git diff --cached -- . ${exclude} 2>/dev/null`,
			`git diff HEAD -- . ${exclude} 2>/dev/null`,
			`git diff -- . ${exclude} 2>/dev/null`,
		];
	for (const cmd of probes) {
		const res = await env.exec(cmd, { timeoutMs: 30_000 });
		const diff = (res.stdout || '').trim();
		if (diff) return diff;
	}
	return '';
}

/** Capture the workspace diff of a slot (best effort, bounded for reviewers). */
export async function captureWorkspaceDiff(env: AgentEnvironment): Promise<string | undefined> {
	const diff = await workspaceDiff(env);
	if (!diff) return undefined;
	// Keep the diff bounded so it cannot blow up the reviewer's context.
	const MAX = 20_000;
	return diff.length > MAX ? diff.slice(0, MAX) + `\n... (truncated, ${diff.length - MAX} more chars)` : diff;
}

/**
 * Export the slot workspace's changes as a patch file.
 *
 * An approved work must leave a REAL patch behind. For `target: none` (the
 * default for CLI prompts) the finalize prompt asks for no external action, so
 * without this the change only existed inside the throwaway worktree: the TUI
 * said APPROVED and the user had nothing to apply. The patch is written next to
 * the slot workspaces (`<isolationRoot>/patches/<workId>.patch`) so it survives
 * the worktree cleanup.
 *
 * The diff is taken against the commit the workspace started from, so a worker
 * that committed (or created a branch) in its worktree still yields the full
 * patch — `git diff HEAD` was empty in that case and lost the whole change.
 *
 * The isolation scratch dirs (per-slot session store, tmp, caches) are excluded
 * from the patch — they are harness state, not the agent's change.
 */
export async function exportWorkspacePatch(
	env: AgentEnvironment,
	workId: string,
): Promise<{ patchFile?: string; diff?: string }> {
	const diff = await workspaceDiff(env);
	if (!diff) return {};
	const dir = nodePath.join(nodePath.dirname(env.workspaceDir), 'patches');
	fs.mkdirSync(dir, { recursive: true });
	const patchFile = nodePath.join(dir, `${workId}.patch`);
	fs.writeFileSync(patchFile, diff.endsWith('\n') ? diff : `${diff}\n`, 'utf-8');
	return { patchFile, diff };
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export class AgentLoopSlotRunner implements IAgentSlotRunner {
	/** The loop of the prompt currently in flight (cancelled by `cancel()`). */
	private _activeLoop?: AgentLoop;
	/** Set by `cancel()`: no new prompt is started after this point. */
	private _cancelled = false;

	constructor(
		private readonly _slot: { index: number; name: string; environment: AgentEnvironment },
		private readonly _options: IAgentLoopRunnerOptions,
	) { }

	/**
	 * Abort the slot: cancel the in-flight AgentLoop and refuse any further
	 * prompt. Without this, `MultiAgentOrchestrator.cancel()` only stops after
	 * the current round — which is minutes of LLM calls away, so the user sees
	 * "exit" do nothing.
	 */
	cancel(): void {
		this._cancelled = true;
		try { this._activeLoop?.cancel(); } catch { /* best effort */ }
	}

	private _log(message: string): void {
		this._options.onLog?.(this._slot.index, this._slot.name, message);
	}

	private _provider(): ILLMProvider {
		return this._options.providerFactory
			? this._options.providerFactory(this._slot.index)
			: this._options.provider;
	}

	/**
	 * Run one prompt through a fresh AgentLoop bound to this slot's isolated
	 * workspace + environment. Returns the final assistant text.
	 *
	 * The conversation is persisted to the slot's OWN session store
	 * (`<AGENT_HOME>/sessions`, inside the isolated workspace) so a failed slot
	 * can be inspected/resumed afterwards. `label` names the session
	 * (`work-1`, `review work-1`, `finalize work-1`); the error that ended the
	 * run is recorded on the session itself.
	 */
	private async _runPrompt(prompt: string, mode: AgentMode, label: string): Promise<{ text: string; error?: string }> {
		if (this._cancelled) return { text: '', error: 'Cancelled' };
		const env = this._slot.environment;
		const fileService = new NodeFileService();
		const searchService = new NodeSearchService();
		const terminalService = new NodeTerminalService(env.workspaceDir, undefined, env.env);
		const workspaceRoot = URI.file(env.workspaceDir);

		const registry = new ToolRegistry();
		registry.register(new ReadFileTool(fileService));
		registry.register(new WriteFileTool(fileService));
		registry.register(new EditFileTool(fileService));
		registry.register(new ListDirectoryTool(fileService));
		registry.register(new SearchTextTool(searchService, workspaceRoot));
		registry.register(new SearchFilesTool(searchService, workspaceRoot));
		registry.registerAlias('search_content', 'search_text');
		registry.register(new RunTerminalTool(terminalService, env.workspaceDir));
		registry.register(new PollTool(terminalService, env.workspaceDir));

		const modeManager = new AgentModeManager();
		modeManager.switchMode(mode);
		const checkpointManager = new AgentCheckpointManager(fileService);
		const loop = new AgentLoop(
			this._options.config,
			this._provider(),
			registry,
			modeManager,
			checkpointManager,
			env.workspaceDir,
		);
		loop.registerTodoTool();
		if (this._options.extraSystemPrompt) {
			loop.setExtraSystemPrompt(this._options.extraSystemPrompt);
		}

		let error: string | undefined;
		try {
			this._activeLoop = loop;
			await loop.run(prompt);
			error = loop.lastTaskError;
			const last = [...loop.context.messages]
				.reverse()
				.find(m => m.role === MessageRole.Assistant && m.content && m.content.trim());
			return { text: last?.content || '', error };
		} catch (e) {
			error = (e as Error).message || String(e);
			throw e;
		} finally {
			this._saveSession(loop, mode, label, error);
			this._activeLoop = undefined;
			loop.dispose();
			modeManager.dispose();
		}
	}

	/**
	 * Persist this prompt's conversation to the slot's own session store.
	 *
	 * Multi-agent mode used to keep nothing: every prompt built a fresh AgentLoop
	 * and disposed it, so a failed slot left no session to inspect and the error
	 * lived only in the transient `IWorkOutput.error`. The session is written
	 * under the slot's isolated AGENT_HOME, so slots never overwrite each other's
	 * history, and `error` is stored on the session itself.
	 *
	 * The store lives at `<isolationRoot>/sessions/<slot>/`, NOT inside the slot
	 * workspace: the workspace is a throwaway git worktree that `dispose()`
	 * deletes, and with it went the only record of what the worker actually did
	 * (a failed run could not be diagnosed afterwards).
	 */
	private _saveSession(loop: AgentLoop, mode: AgentMode, label: string, error?: string): void {
		try {
			const env = this._slot.environment;
			const state = loop.exportSessionState();
			if (state.messages.length === 0) return;
			const sessionsDir = nodePath.join(nodePath.dirname(env.workspaceDir), 'sessions', this._slot.name);
			const manager = new AgentSessionManager(env.workspaceDir, sessionsDir);
			manager.saveSession(
				manager.generateId(),
				`multi-agent ${this._slot.name} ${label}`,
				mode,
				state.messages,
				state.systemPrompt,
				state.extraSystemPrompt,
				loop.planner.currentPlan,
				error,
			);
		} catch (e) {
			this._log(`failed to save session: ${(e as Error).message}`);
		}
	}

	async runWork(work: IWorkItem, feedback?: string, previousOutput?: IWorkOutput): Promise<IWorkOutput> {
		const env = this._slot.environment;
		this._log(feedback ? `revising ${work.id}` : `starting ${work.id}`);
		const prompt = buildWorkPrompt(work, env, feedback, previousOutput);
		const { text, error } = await this._runPrompt(prompt, AgentMode.Agent, feedback ? `revise ${work.id}` : work.id);
		const diff = await captureWorkspaceDiff(env);
		this._log(`finished ${work.id}${error ? ` (error: ${error})` : ''}`);
		return {
			summary: text,
			diff,
			success: !error,
			error,
		};
	}

	async review(work: IWorkItem, output: IWorkOutput, hint?: string): Promise<IReviewDecision> {
		this._log(`reviewing ${work.id}${hint ? ' (probe round)' : ''}`);
		const artifactsDir = workArtifactsDir(this._slot.environment, work.id);
		const prompt = buildReviewPrompt(work, output, this._slot.name, 'the worker', artifactsDir, hint);
		const { text } = await this._runPrompt(prompt, AgentMode.Ask, `review ${work.id}`);
		// "No evidence, no PASS": a PASS that cites nothing verifiable is
		// downgraded to INCONCLUSIVE, so a rubber-stamp review can never let a
		// work through.
		const decision = gateReviewDecision(parseReviewVerdict(text), text);
		const verdict = decision.verdict ?? (decision.vote > 0 ? 'pass' : 'fail');
		this._log(`reviewed ${work.id}: ${verdict.toUpperCase()}`);
		return decision;
	}

	async finalize(work: IWorkItem, output: IWorkOutput): Promise<IFinalizeResult> {
		const env = this._slot.environment;
		const target = work.target || 'none';
		this._log(`finalizing ${work.id} (${target})`);
		const prompt = buildFinalizePrompt(work, output, env);
		const { text, error } = await this._runPrompt(prompt, AgentMode.Agent, `finalize ${work.id}`);
		const patchUrl = extractUrl(text, /https?:\/\/[^\s)]+\/c\/[^\s)]+/);
		const mrUrl = extractUrl(text, /https?:\/\/[^\s)]+\/merge_requests\/\d+/);
		// Always export the workspace diff: an approved work must leave a real
		// patch the user can apply, not just a summary.
		const { patchFile } = await exportWorkspacePatch(env, work.id);
		const { error: finalizeError, ciStatus } = resolveFinalizeOutcome(target, text, patchFile, error);
		const success = !finalizeError;
		this._log(`finalized ${work.id}: ${success ? 'ok' : 'failed'}${patchFile ? ` patch=${patchFile}` : ''}`);
		return {
			success,
			summary: text,
			patchUrl,
			mrUrl,
			ciStatus,
			patchFile,
			error: finalizeError,
		};
	}

	/**
	 * Export the workspace patch without finalizing (rejected/cancelled work).
	 * Returns the patch path, or undefined when the workspace has no change.
	 */
	async exportPatch(work: IWorkItem): Promise<string | undefined> {
		const { patchFile } = await exportWorkspacePatch(this._slot.environment, work.id);
		this._log(`exported patch for ${work.id}${patchFile ? `: ${patchFile}` : ' (no changes)'}`);
		return patchFile;
	}

	dispose(): void {
		// Each call owns its AgentLoop and disposes it; nothing slot-wide to free.
	}
}

/**
 * Decide whether a finalize answer succeeded.
 *
 * Pure so the rules can be asserted without an LLM. The rules that matter:
 *
 *  - a `target: none` work has NO CI, so its reply is never read as a CI
 *    verdict (the local pytest tally in the reply turned a good run into
 *    `error=CI failed`, session session_1798521883223_hnuj9u);
 *  - an approved work with no patch/diff delivered anything fails loudly
 *    instead of reporting APPROVED with nothing to apply.
 */
export function resolveFinalizeOutcome(
	target: string,
	text: string,
	patchFile: string | undefined,
	runError: string | undefined,
): { error?: string; ciStatus?: 'passed' | 'failed' } {
	const ciStatus = target === 'none' ? undefined : parseCiStatus(text);
	let error = runError;
	if (!error && ciStatus === 'failed') error = 'CI failed';
	if (!error && target === 'none' && !patchFile) {
		// "APPROVED" with nothing to apply is the bug this guards against.
		error = 'no changes in the isolated workspace — nothing to patch';
	}
	const patchUrl = extractUrl(text, /https?:\/\/[^\s)]+\/c\/[^\s)]+/);
	const mrUrl = extractUrl(text, /https?:\/\/[^\s)]+\/merge_requests\/\d+/);
	if (!error && target !== 'none' && !patchUrl && !mrUrl && !patchFile) {
		error = `no ${target} change/MR URL and no workspace diff — nothing was delivered`;
	}
	return { error, ciStatus };
}
