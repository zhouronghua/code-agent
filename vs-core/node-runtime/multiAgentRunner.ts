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

import { URI } from 'vs/base/common/uri';
import { AgentLoop } from 'vs/workbench/contrib/agent/common/agent';
import { AgentModeManager } from 'vs/workbench/contrib/agent/common/agentModes';
import { AgentCheckpointManager } from 'vs/workbench/contrib/agent/common/agentCheckpoint';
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

export function buildWorkPrompt(work: IWorkItem, env: AgentEnvironment, feedback?: string, previousOutput?: IWorkOutput): string {
	const lines: string[] = [];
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
	lines.push('');
	lines.push('## Rules');
	lines.push(`- Work ONLY inside your isolated workspace (${env.workspaceDir}). Never touch another agent's workspace.`);
	lines.push('- Use the isolated environment for every command (the terminal already has it).');
	lines.push('- Verify your change (build/tests) before reporting.');
	lines.push('- Do NOT push to Gerrit/Gitee yet: two other agents must review and vote +1 first.');
	lines.push('- Finish with a concise summary of what you changed and how you verified it.');

	if (feedback) {
		lines.push('');
		lines.push('## Revision requested');
		lines.push('The other two agents reviewed your work and rejected it with these reasons:');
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
	}
	return lines.join('\n');
}

export function buildReviewPrompt(work: IWorkItem, output: IWorkOutput, reviewerName: string, workerName: string): string {
	const lines: string[] = [];
	lines.push(`You are ${reviewerName}, a reviewer. You are reviewing the work done by ${workerName}.`);
	lines.push('This is a READ-ONLY review: do not modify any files.');
	lines.push('');
	lines.push(`## Work item: ${work.title} (${work.id})`);
	lines.push(work.description);
	lines.push('');
	lines.push('## Worker summary');
	lines.push(output.summary || '(no summary)');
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
	lines.push('');
	lines.push('## Your task');
	lines.push('Decide whether the work is correct, complete, and safe to finalize.');
	lines.push('Reply with exactly one verdict line, then a reason:');
	lines.push('VOTE: +1');
	lines.push('Reason: <why it is acceptable>');
	lines.push('or');
	lines.push('VOTE: -1');
	lines.push('Reason: <what must be fixed>');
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
		lines.push('- No external action is required; report the final result.');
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
 */
export function parseCiStatus(text: string): 'passed' | 'failed' | undefined {
	const t = text || '';
	if (!/\b(ci|pipeline|check|checks|job|mr|merge request)\b/i.test(t)) return undefined;
	const re = /\b(pass|passed|passing|success|succeeded|green|fail|failed|failing|failure|red)\b/gi;
	let last: 'passed' | 'failed' | undefined;
	let m: RegExpExecArray | null;
	while ((m = re.exec(t)) !== null) {
		const word = m[1].toLowerCase();
		last = /^(pass|passed|passing|success|succeeded|green)$/.test(word) ? 'passed' : 'failed';
	}
	return last;
}

/** Capture the uncommitted diff of a slot's workspace (best effort). */
export async function captureWorkspaceDiff(env: AgentEnvironment): Promise<string | undefined> {
	const res = await env.exec('git diff HEAD 2>/dev/null || git diff 2>/dev/null', { timeoutMs: 15_000 });
	const diff = (res.stdout || '').trim();
	if (!diff) return undefined;
	// Keep the diff bounded so it cannot blow up the reviewer's context.
	const MAX = 20_000;
	return diff.length > MAX ? diff.slice(0, MAX) + `\n... (truncated, ${diff.length - MAX} more chars)` : diff;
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
	 */
	private async _runPrompt(prompt: string, mode: AgentMode): Promise<{ text: string; error?: string }> {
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

		try {
			this._activeLoop = loop;
			await loop.run(prompt);
			const last = [...loop.context.messages]
				.reverse()
				.find(m => m.role === MessageRole.Assistant && m.content && m.content.trim());
			return { text: last?.content || '', error: loop.lastTaskError };
		} finally {
			this._activeLoop = undefined;
			loop.dispose();
			modeManager.dispose();
		}
	}

	async runWork(work: IWorkItem, feedback?: string, previousOutput?: IWorkOutput): Promise<IWorkOutput> {
		const env = this._slot.environment;
		this._log(feedback ? `revising ${work.id}` : `starting ${work.id}`);
		const prompt = buildWorkPrompt(work, env, feedback, previousOutput);
		const { text, error } = await this._runPrompt(prompt, AgentMode.Agent);
		const diff = await captureWorkspaceDiff(env);
		this._log(`finished ${work.id}${error ? ` (error: ${error})` : ''}`);
		return {
			summary: text,
			diff,
			success: !error,
			error,
		};
	}

	async review(work: IWorkItem, output: IWorkOutput): Promise<IReviewDecision> {
		this._log(`reviewing ${work.id}`);
		const prompt = buildReviewPrompt(work, output, this._slot.name, 'the worker');
		const { text } = await this._runPrompt(prompt, AgentMode.Ask);
		const decision = parseReviewVerdict(text);
		this._log(`reviewed ${work.id}: ${decision.vote > 0 ? '+1' : '-1'}`);
		return decision;
	}

	async finalize(work: IWorkItem, output: IWorkOutput): Promise<IFinalizeResult> {
		const env = this._slot.environment;
		this._log(`finalizing ${work.id} (${work.target || 'none'})`);
		const prompt = buildFinalizePrompt(work, output, env);
		const { text, error } = await this._runPrompt(prompt, AgentMode.Agent);
		const patchUrl = extractUrl(text, /https?:\/\/[^\s)]+\/c\/[^\s)]+/);
		const mrUrl = extractUrl(text, /https?:\/\/[^\s)]+\/merge_requests\/\d+/);
		const ciStatus = parseCiStatus(text);
		const success = !error && ciStatus !== 'failed';
		this._log(`finalized ${work.id}: ${success ? 'ok' : 'failed'}`);
		return {
			success,
			summary: text,
			patchUrl,
			mrUrl,
			ciStatus,
			error: error || (ciStatus === 'failed' ? 'CI failed' : undefined),
		};
	}

	dispose(): void {
		// Each call owns its AgentLoop and disposes it; nothing slot-wide to free.
	}
}
