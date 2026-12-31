/*---------------------------------------------------------------------------------------------
 *  Multi-Agent task decomposition (一拖 N: the orchestrator splits a task)
 *
 *  The 3-slot workflow on its own is "N peers": it takes work items as given.
 *  The 一拖 N model needs one more step in front — a scheduler that turns ONE
 *  task into a handful of narrow sub-tasks, each with its own scope and its own
 *  place in the dependency graph, so every sub-agent works on a small, focused
 *  problem instead of one agent carrying the whole context.
 *
 *  Why this matters (from the practice write-up):
 *    - a single agent's context grows until it loses focus and the goal drifts;
 *    - splitting the task keeps each agent's context short and its decisions
 *      focused, at the cost of a few extra dispatches;
 *    - the scheduler only aggregates "conclusion + artifact paths" — it never
 *      needs the domain detail.
 *
 *  The decomposition is ONE LLM call whose only job is to return a JSON array
 *  of sub-tasks. Parsing is deliberately tolerant (fenced block, prose around
 *  the array, missing fields) and falls back to "no decomposition" so a bad
 *  answer degrades to the single-work behaviour instead of failing the run.
 *--------------------------------------------------------------------------------------------*/

import { IWorkItem } from 'vs/workbench/contrib/agent/common/agentMultiAgent';
import { IAgentMessage, IAgentConfig, MessageRole } from 'vs/workbench/services/agent/common/agentModels';
import { ILLMProvider } from 'vs/workbench/services/agent/browser/llmProvider';

export interface IDecomposeOptions {
	/** Hard cap on the number of sub-tasks (the scheduler runs them in batches). */
	maxWorks: number;
	/** Working directory, so the briefs can name real paths. */
	cwd?: string;
}

/** The prompt the scheduler sends to split one task into sub-tasks. */
export function buildDecomposePrompt(task: string, opts: IDecomposeOptions): string {
	const max = Math.max(1, opts.maxWorks);
	const lines: string[] = [];
	lines.push('You are the orchestrator of a multi-agent workflow. You do NOT do the work yourself.');
	lines.push('Split the task below into a small number of sub-tasks, each one narrow enough that a');
	lines.push('single agent can finish it with a short context and a clear success criterion.');
	lines.push('');
	lines.push('## Task');
	lines.push(task);
	if (opts.cwd) {
		lines.push('');
		lines.push(`Working directory: ${opts.cwd}`);
	}
	lines.push('');
	lines.push('## Rules for the split');
	lines.push('- One sub-task = one dispatch = one independently verifiable output.');
	lines.push('- Each sub-task must be small and single-purpose: name the component/area it touches.');
	lines.push('- A sub-task that needs another one\'s output must list it in "dependsOn".');
	lines.push('- Independent sub-tasks must NOT list a dependency, so they can run in parallel.');
	lines.push('- "scope" lists the capability/skill the sub-agent needs (e.g. "kurama", "gcusim", "docs").');
	lines.push('- "description" is the brief the sub-agent receives: where the inputs are, what to');
	lines.push('  produce, what to write to disk, and what it must NOT do.');
	lines.push('- MULTI-REPO: if the task spans several repositories, create ONE sub-task per');
	lines.push('  repository, set its "repo" to that repository, and say in the brief that it owns');
	lines.push('  only that repository. Each sub-agent gets its own isolated workspace, so the');
	lines.push('  repositories must never share one agent\'s context.');
	lines.push(`- At most ${max} sub-tasks. Prefer fewer: 1-3 is usually right.`);
	lines.push('- If the task is already single-point, return exactly one sub-task.');
	lines.push('');
	lines.push('## Output');
	lines.push('Reply with ONLY a JSON array, no prose:');
	lines.push('[');
	lines.push('  {');
	lines.push('    "id": "s1",');
	lines.push('    "title": "<short title>",');
	lines.push('    "description": "<the brief for the sub-agent>",');
	lines.push('    "scope": ["<capability>"],');
	lines.push('    "repo": "<repository this sub-task owns, if any>",');
	lines.push('    "dependsOn": [],');
	lines.push('    "target": "none"');
	lines.push('  }');
	lines.push(']');
	return lines.join('\n');
}

/** Index of the `]` matching the `[` at `start`, or -1. String-aware. */
function findMatchingBracket(text: string, start: number): number {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (escaped) { escaped = false; continue; }
			if (ch === '\\') { escaped = true; continue; }
			if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') { inString = true; continue; }
		if (ch === '[') depth++;
		else if (ch === ']') {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/** Pull the first JSON array out of a model reply (fenced or bare). */
export function extractJsonArray(text: string): unknown[] | undefined {
	const raw = text || '';
	const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
	const candidates = [fence?.[1], raw].filter((c): c is string => !!c);
	for (const candidate of candidates) {
		const start = candidate.indexOf('[');
		if (start < 0) continue;
		const end = findMatchingBracket(candidate, start);
		if (end < 0) continue;
		try {
			const parsed = JSON.parse(candidate.slice(start, end + 1));
			if (Array.isArray(parsed)) return parsed;
		} catch { /* try the next candidate */ }
	}
	return undefined;
}

function asStringList(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value.map(v => String(v).trim()).filter(Boolean);
	}
	if (typeof value === 'string' && value.trim()) {
		return value.split(/[,;]/).map(s => s.trim()).filter(Boolean);
	}
	return [];
}

/**
 * Turn a decomposition reply into work items.
 *
 * Returns `[]` when the reply cannot be parsed — the caller then runs the
 * original task as a single work item, which is exactly the old behaviour.
 */
export function parseDecomposedWorks(text: string, opts: IDecomposeOptions): IWorkItem[] {
	const arr = extractJsonArray(text);
	if (!arr) return [];
	const max = Math.max(1, opts.maxWorks);
	const works: IWorkItem[] = [];
	const seen = new Set<string>();
	for (const entry of arr.slice(0, max)) {
		if (!entry || typeof entry !== 'object') continue;
		const e = entry as Record<string, unknown>;
		const description = String(e.description ?? e.brief ?? e.task ?? e.title ?? '').trim();
		if (!description) continue;
		let id = String(e.id ?? `s${works.length + 1}`).trim() || `s${works.length + 1}`;
		while (seen.has(id)) id = `${id}-${works.length + 1}`;
		seen.add(id);
		const title = String(e.title ?? e.name ?? description.split('\n')[0]).trim().slice(0, 120);
		const scope = asStringList(e.scope ?? e.skills);
		const dependsOn = asStringList(e.dependsOn ?? e.depends_on ?? e.depends)
			.filter(d => d !== id);
		const target = e.target === 'gerrit' || e.target === 'gitee' ? e.target : 'none';
		works.push({
			id,
			title: title || id,
			description,
			target,
			repo: e.repo ? String(e.repo) : undefined,
			branch: e.branch ? String(e.branch) : undefined,
			scope: scope.length > 0 ? scope : undefined,
			dependsOn: dependsOn.length > 0 ? dependsOn : undefined,
		});
	}
	// Drop dependencies on ids that do not exist: a dangling dep would deadlock
	// the scheduler (nothing runnable, queue not empty).
	const ids = new Set(works.map(w => w.id));
	return works.map(w => {
		if (!w.dependsOn) return w;
		const kept = w.dependsOn.filter(d => ids.has(d));
		return kept.length > 0 ? { ...w, dependsOn: kept } : { ...w, dependsOn: undefined };
	});
}

/**
 * Ask the model to split `task` into sub-tasks.
 *
 * Never throws: any failure (provider error, unparseable reply, empty result)
 * returns `[]` so the caller falls back to running the task as one work item.
 */
export async function decomposeTask(
	task: string,
	provider: ILLMProvider,
	config: IAgentConfig,
	opts: IDecomposeOptions,
): Promise<IWorkItem[]> {
	const prompt = buildDecomposePrompt(task, opts);
	const messages: IAgentMessage[] = [
		{ id: 'decompose-system', role: MessageRole.System, content: 'You split tasks for a multi-agent workflow. Reply with JSON only.', timestamp: Date.now() },
		{ id: 'decompose-user', role: MessageRole.User, content: prompt, timestamp: Date.now() },
	];
	try {
		const reply = await provider.complete(messages, undefined, config.temperature, config.topK);
		return parseDecomposedWorks(reply?.content || '', opts);
	} catch {
		return [];
	}
}
