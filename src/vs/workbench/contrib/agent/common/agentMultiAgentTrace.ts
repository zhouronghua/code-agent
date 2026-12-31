/*---------------------------------------------------------------------------------------------
 *  Multi-Agent audit trail (append-only JSONL + human-readable MARKDOWN)
 *
 *  A multi-agent run is three agents, several review rounds and a finalize
 *  step; when it goes wrong the only question that matters is "what was
 *  dispatched, what came back, who voted what and why". The session store keeps
 *  the end state, not the reasoning — this module keeps the reasoning.
 *
 *  Layout (one directory per run, outside the repository):
 *
 *    <isolationRoot>/trace/<taskId>/
 *      trace.jsonl    append-only, one event per line, crash-safe
 *      MARKDOWN.md    re-rendered after every append, for humans
 *      meta.json      task metadata (goal, works, isolation, result)
 *
 *  Event vocabulary follows the orchestrator contract: task_start, step_start,
 *  dispatch, return, review, retry, decision, artifact, task_end.
 *
 *  Everything except the file writes is a pure function of (events, meta) so
 *  the rendering, the summary and the "next action" can be unit-tested.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as nodePath from 'node:path';

export type TraceEventType =
	| 'task_start'
	| 'step_start'
	| 'dispatch'
	| 'return'
	| 'review'
	| 'retry'
	| 'decision'
	| 'artifact'
	| 'task_end';

export interface ITraceEvent {
	readonly ts: string;
	readonly type: TraceEventType;
	readonly [key: string]: unknown;
}

export interface ITraceMeta {
	readonly taskId: string;
	readonly goal: string;
	readonly startedAt: string;
	readonly agents: number;
	readonly isolation: { readonly mode: string; readonly rootDir: string };
	readonly works: ReadonlyArray<{ readonly id: string; readonly title: string }>;
	endedAt?: string;
	result?: 'success' | 'failed' | 'aborted';
}

/** Local ISO-8601 timestamp with the numeric offset (e.g. `+08:00`). */
export function traceTimestamp(d: Date = new Date()): string {
	const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, '0');
	const off = -d.getTimezoneOffset();
	const sign = off >= 0 ? '+' : '-';
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
		+ `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
		+ `${sign}${pad(off / 60)}:${pad(off % 60)}`;
}

/** Read a trace.jsonl back; malformed lines are skipped, never fatal. */
export function readTraceEvents(dir: string): ITraceEvent[] {
	const file = nodePath.join(dir, 'trace.jsonl');
	let raw: string;
	try { raw = fs.readFileSync(file, 'utf-8'); } catch { return []; }
	const out: ITraceEvent[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try { out.push(JSON.parse(trimmed) as ITraceEvent); } catch { /* skip a torn line */ }
	}
	return out;
}

export function readTraceMeta(dir: string): ITraceMeta | undefined {
	try {
		return JSON.parse(fs.readFileSync(nodePath.join(dir, 'meta.json'), 'utf-8')) as ITraceMeta;
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------------------
// Pure rendering / analysis
// ---------------------------------------------------------------------------

function oneLine(value: unknown, max = 400): string {
	const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
	const flat = (text || '').replace(/\s+/g, ' ').trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Render the trace as the human-readable MARKDOWN.md. */
export function renderTraceMarkdown(events: readonly ITraceEvent[], meta: ITraceMeta): string {
	const lines: string[] = [];
	lines.push(`# Multi-agent trace: ${meta.goal || meta.taskId}`);
	lines.push('');
	lines.push(`- task: \`${meta.taskId}\``);
	lines.push(`- started: ${meta.startedAt}`);
	if (meta.endedAt) lines.push(`- ended: ${meta.endedAt}`);
	if (meta.result) lines.push(`- result: **${meta.result}**`);
	lines.push(`- agents: ${meta.agents} | isolation: ${meta.isolation.mode} (${meta.isolation.rootDir})`);
	if (meta.works.length > 0) {
		lines.push(`- works: ${meta.works.map(w => `\`${w.id}\` ${w.title}`).join(' · ')}`);
	}
	lines.push('');

	let stepNo = 0;
	for (const e of events) {
		const ts = typeof e.ts === 'string' ? e.ts.slice(11, 19) : '';
		switch (e.type) {
			case 'task_start':
				lines.push('## Task start');
				lines.push('');
				lines.push(`> ${oneLine(e.goal, 300)}`);
				lines.push('');
				break;
			case 'step_start':
				stepNo++;
				lines.push(`## Step ${stepNo}: ${oneLine(e.title, 120)} \`${ts}\``);
				lines.push('');
				if (e.intent) lines.push(`Intent: ${oneLine(e.intent, 600)}`);
				lines.push('');
				break;
			case 'dispatch':
				lines.push(`### Dispatch → \`${oneLine(e.agent, 60)}\` (work \`${oneLine(e.workId, 60)}\`, round ${oneLine(e.round, 8)})`);
				lines.push('');
				if (e.brief) {
					lines.push('```');
					lines.push(String(e.brief));
					lines.push('```');
					lines.push('');
				}
				break;
			case 'return':
				lines.push(`### Return ← \`${oneLine(e.agent, 60)}\` — **${oneLine(e.status, 20)}**`);
				lines.push('');
				if (e.summary) lines.push(`Summary: ${oneLine(e.summary, 800)}`);
				if (e.error) lines.push(`Error: ${oneLine(e.error, 400)}`);
				if (Array.isArray(e.artifacts) && e.artifacts.length > 0) {
					lines.push(`Artifacts: ${(e.artifacts as unknown[]).map(a => `\`${oneLine(a, 200)}\``).join(', ')}`);
				}
				lines.push('');
				break;
			case 'review': {
				const verdict = String(e.verdict || 'fail').toUpperCase();
				lines.push(`### Review by \`${oneLine(e.reviewer, 60)}\` — **${verdict}** (round ${oneLine(e.round, 8)})`);
				lines.push('');
				if (e.reason) lines.push(`Reason: ${oneLine(e.reason, 600)}`);
				if (e.blockedBy) lines.push(`Blocked by: ${oneLine(e.blockedBy, 300)}`);
				const checks = Array.isArray(e.checks) ? e.checks as Array<Record<string, unknown>> : [];
				for (const c of checks) {
					lines.push(`- [${String(c.result || 'unknown').toUpperCase()}] ${oneLine(c.criterion, 200)}`
						+ (c.evidence ? ` — evidence: ${oneLine(c.evidence, 200)}` : ''));
				}
				const issues = Array.isArray(e.issues) ? e.issues as Array<Record<string, unknown>> : [];
				for (const i of issues) {
					lines.push(`- issue: ${i.where ? `${oneLine(i.where, 120)}: ` : ''}${oneLine(i.problem, 200)}`
						+ (i.needs ? ` (needs: ${oneLine(i.needs, 160)})` : ''));
				}
				lines.push('');
				break;
			}
			case 'retry':
				lines.push(`### Retry (work \`${oneLine(e.workId, 60)}\`, attempt ${oneLine(e.attempt, 8)})`);
				lines.push('');
				if (e.predict) lines.push(`Predict: ${oneLine(e.predict, 300)}`);
				if (Array.isArray(e.changed)) lines.push(`Changed: ${(e.changed as unknown[]).map(c => oneLine(c, 120)).join('; ')}`);
				lines.push('');
				break;
			case 'decision':
				lines.push(`### Decision — ${oneLine(e.question, 200)}`);
				lines.push('');
				lines.push(`- chosen: **${oneLine(e.chosen, 200)}**`);
				if (e.rationale) lines.push(`- rationale: ${oneLine(e.rationale, 400)}`);
				if (e.evidence) lines.push(`- evidence: ${oneLine(e.evidence, 400)}`);
				lines.push('');
				break;
			case 'artifact':
				lines.push(`- artifact (${oneLine(e.kind, 20)}): \`${oneLine(e.path, 300)}\``);
				break;
			case 'task_end':
				lines.push('## Task end');
				lines.push('');
				lines.push(`- result: **${oneLine(e.result, 20)}**`);
				if (e.summary) lines.push(`- summary: ${oneLine(e.summary, 400)}`);
				const open = Array.isArray(e.openItems) ? e.openItems as unknown[] : [];
				for (const item of open) lines.push(`- open: ${oneLine(item, 300)}`);
				lines.push('');
				break;
		}
	}
	return lines.join('\n') + '\n';
}

export interface ITraceSummary {
	readonly steps: number;
	readonly dispatches: number;
	readonly returns: number;
	readonly reviews: number;
	readonly pass: number;
	readonly fail: number;
	readonly inconclusive: number;
	readonly retries: number;
	readonly decisions: number;
	readonly artifacts: number;
	readonly result: string;
}

/** Counts for a quick "how did this run go" view. */
export function summarizeTrace(events: readonly ITraceEvent[]): ITraceSummary {
	const count = (type: TraceEventType) => events.filter(e => e.type === type).length;
	const reviews = events.filter(e => e.type === 'review');
	const verdict = (v: string) => reviews.filter(e => String(e.verdict || '') === v).length;
	const end = [...events].reverse().find(e => e.type === 'task_end');
	return {
		steps: count('step_start'),
		dispatches: count('dispatch'),
		returns: count('return'),
		reviews: reviews.length,
		pass: verdict('pass'),
		fail: verdict('fail'),
		inconclusive: verdict('inconclusive'),
		retries: count('retry'),
		decisions: count('decision'),
		artifacts: count('artifact'),
		result: end ? String(end.result || 'unknown') : 'unfinished',
	};
}

/**
 * The single next thing to do, derived from the trace.
 *
 * Used when a run is resumed or reviewed: instead of re-reading the whole
 * record, the operator gets one actionable line.
 */
export function nextTraceAction(events: readonly ITraceEvent[]): string {
	const end = [...events].reverse().find(e => e.type === 'task_end');
	if (end) {
		const open = Array.isArray(end.openItems) ? end.openItems as unknown[] : [];
		if (open.length === 0) return 'nothing left — every work is approved';
		return `re-run the unfinished work(s): ${open.map(o => oneLine(o, 120)).join('; ')}`;
	}
	const last = events[events.length - 1];
	if (!last) return 'no events recorded yet';
	if (last.type === 'review' && String(last.verdict || '') !== 'pass') {
		return `work ${oneLine(last.workId, 60)} was not approved (${oneLine(last.verdict, 20)}) — revise and re-review`;
	}
	if (last.type === 'dispatch') {
		return `waiting for ${oneLine(last.agent, 60)} to return work ${oneLine(last.workId, 60)}`;
	}
	if (last.type === 'retry') {
		return `re-review work ${oneLine(last.workId, 60)} after the revision`;
	}
	return `continue from the last event (${last.type})`;
}

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

/**
 * Append-only trace writer.
 *
 * `event()` appends one JSONL line and re-renders MARKDOWN.md; a failure to
 * write is swallowed so an audit-trail problem can never abort a run.
 */
export class MultiAgentTrace {
	readonly dir: string;
	private _meta: ITraceMeta;
	private _events: ITraceEvent[] = [];

	constructor(dir: string, meta: ITraceMeta) {
		this.dir = dir;
		this._meta = { ...meta };
		try {
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(nodePath.join(dir, 'meta.json'), JSON.stringify(this._meta, null, 2), 'utf-8');
		} catch { /* best effort */ }
	}

	get meta(): ITraceMeta {
		return this._meta;
	}

	get events(): readonly ITraceEvent[] {
		return this._events;
	}

	event(type: string, payload: Record<string, unknown> = {}): void {
		const event = { ts: traceTimestamp(), type: type as TraceEventType, ...payload } as ITraceEvent;
		this._events.push(event);
		try {
			fs.appendFileSync(nodePath.join(this.dir, 'trace.jsonl'), JSON.stringify(event) + '\n', 'utf-8');
		} catch { /* best effort */ }
		if (type === 'task_end') {
			const result = payload.result === 'success' || payload.result === 'aborted' ? payload.result : 'failed';
			this._meta = {
				...this._meta,
				endedAt: event.ts,
				result,
			};
			try {
				fs.writeFileSync(nodePath.join(this.dir, 'meta.json'), JSON.stringify(this._meta, null, 2), 'utf-8');
			} catch { /* best effort */ }
		}
		this._render();
	}

	private _render(): void {
		try {
			fs.writeFileSync(
				nodePath.join(this.dir, 'MARKDOWN.md'),
				renderTraceMarkdown(this._events, this._meta),
				'utf-8',
			);
		} catch { /* best effort */ }
	}
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/** Directory of one run's trace under `<isolationRoot>/trace/`. */
export function traceDirFor(isolationRoot: string, taskId: string): string {
	return nodePath.join(isolationRoot, 'trace', taskId);
}

/** All trace directories under `<isolationRoot>/trace/`, newest first. */
export function listTraceDirs(isolationRoot: string): string[] {
	const root = nodePath.join(isolationRoot, 'trace');
	let names: string[];
	try { names = fs.readdirSync(root); } catch { return []; }
	return names
		.map(name => nodePath.join(root, name))
		.filter(dir => {
			try { return fs.statSync(dir).isDirectory(); } catch { return false; }
		})
		.sort((a, b) => {
			const ta = fs.statSync(a).mtimeMs;
			const tb = fs.statSync(b).mtimeMs;
			return tb - ta;
		});
}

/** Resolve a task id (or a unique prefix) to its trace directory. */
export function findTraceDir(isolationRoot: string, taskId: string): string | undefined {
	const exact = traceDirFor(isolationRoot, taskId);
	if (fs.existsSync(exact)) return exact;
	const matches = listTraceDirs(isolationRoot).filter(d => nodePath.basename(d).startsWith(taskId));
	return matches.length === 1 ? matches[0] : undefined;
}
