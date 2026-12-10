/*---------------------------------------------------------------------------------------------
 *  Agent Async Handoff - persist what a long async wait needs so the next session can finish it
 *
 *  WHY THIS EXISTS
 *  A kurama CI round is not a 10-minute wait:
 *
 *      kurama checkin run 4004 (change 377036, ps22)
 *        build           19:24 → 20:16   (52 min)
 *        GCU500_CPU      failed 20:31    ← the verdict the user asked for
 *        GCU500_GCUSIM   failed 22:12    ← ditto (8 cases)
 *        GCU400_35/37/TLE ~10 h timeouts → the WHOLE run only closed at 06:35 next day
 *
 *  So a single `poll` call (hard ceiling: the agent's task budget, 10 min) can never see the
 *  end of it, and "wait in one conversation turn" is structurally impossible. The run therefore
 *  needs a handoff: a file that says what was triggered, what the last observed state was, which
 *  identifiers matter, and the exact commands to resume. Without it the verdict lands 11 hours
 *  later with nobody attached to it — which is exactly what happened (nobody touched the change
 *  between 06:35 and 08:23, and the follow-up patchset was pushed without re-triggering CI).
 *
 *  The renderer is pure; only `fsHandoffSink` touches disk, so tests inject their own sink.
 *--------------------------------------------------------------------------------------------*/

import { mkdirSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { IAsyncEvent, IDodVerdict } from './agentDodGuard';

/** Receives the rendered handoff. Injected so tests never write to the real state dir. */
export interface IHandoffSink {
	write(path: string, content: string): void;
}

/** The only disk-touching piece: create the directory, then write the file. */
export const fsHandoffSink: IHandoffSink = {
	write(path: string, content: string): void {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content, 'utf8');
	},
};

/** Identifiers pulled out of the evidence so the next session does not have to re-search them. */
export interface IAsyncHandles {
	readonly changes: readonly string[];
	readonly patchsets: readonly string[];
	readonly runs: readonly string[];
	readonly runinfos: readonly string[];
}

export interface IHandoffInput {
	readonly task: string;
	readonly workingDirectory: string;
	readonly verdict: IDodVerdict;
	readonly events: readonly IAsyncEvent[];
	readonly now: Date;
	readonly model?: string;
}

const HANDLE_PATTERNS: ReadonlyArray<readonly [keyof IAsyncHandles, RegExp]> = [
	['changes', /(?:change(?:_id)?|changes)[^\d]{0,4}(\d{5,8})/gi],
	['patchsets', /\bps(\d{1,3})\b/gi],
	['runs', /\brun[ _-]?iid[=: ]+(\d{3,6})|\brun\s+(\d{3,6})\b/gi],
	['runinfos', /runinfo[=: ]*(\d{6,9})/gi],
];

/** Collect change/patchset/run identifiers mentioned anywhere in the evidence. */
export function extractAsyncHandles(events: readonly IAsyncEvent[]): IAsyncHandles {
	const text = events.map(e => `${e.summary} ${e.tool}`).join('\n');
	const out: Record<keyof IAsyncHandles, Set<string>> = {
		changes: new Set<string>(),
		patchsets: new Set<string>(),
		runs: new Set<string>(),
		runinfos: new Set<string>(),
	};
	for (const [key, re] of HANDLE_PATTERNS) {
		const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
		let m: RegExpExecArray | null;
		while ((m = global.exec(text)) !== null) {
			// Patterns with alternation capture in different groups; take the first non-empty one.
			const value = m.slice(1).find(v => !!v);
			if (value) out[key].add(value);
			if (m.index === global.lastIndex) global.lastIndex++;
		}
	}
	return {
		changes: [...out.changes].sort(),
		patchsets: [...out.patchsets].sort((a, b) => Number(a) - Number(b)),
		runs: [...out.runs].sort((a, b) => Number(a) - Number(b)),
		runinfos: [...out.runinfos].sort(),
	};
}

/** `20261210-082500` in UTC — deterministic so tests can assert the file name. */
export function handoffStamp(now: Date): string {
	const p = (n: number) => String(n).padStart(2, '0');
	return `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}` +
		`-${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
}

/** Filesystem-safe ASCII slug; falls back to `task` when the text has no usable ASCII. */
export function handoffSlug(task: string, max = 40): string {
	const ascii = (task || '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
	return (ascii || 'task').slice(0, max).replace(/-+$/g, '');
}

/** `<dir>/<stamp>-<slug>.md` */
export function handoffPath(dir: string, task: string, now: Date = new Date()): string {
	return `${dir}/${handoffStamp(now)}-${handoffSlug(task)}.md`;
}

const REASON_TEXT: Record<IDodVerdict['reason'], string> = {
	'success': '已确认通过（不该走到 handoff，请检查调用方）。',
	'no-trigger': '没有触发任何异步任务，所以"直到通过"从未启动。',
	'no-status': '触发之后没有任何一次状态查询 —— 无法证明通过。',
	'pending': '最近一次查询仍显示运行中，尚未出终态。',
	'failure': '最近一次查询显示失败，需要先修复再重推。',
	'unknown': '做过查询，但输出里没有可判定的终态（既非通过也非失败）。',
};

function iso(now: Date): string {
	return `${now.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

/** Render the markdown handoff. Pure: same input, same output. */
export function renderHandoffMarkdown(input: IHandoffInput): string {
	const { task, workingDirectory, verdict, events, now, model } = input;
	const handles = extractAsyncHandles(events);
	const lines: string[] = [];

	lines.push('# 未完成的异步任务：接手清单');
	lines.push('');
	lines.push('> 由 agent 的 DoD guard 自动生成。任务没有达成"用户要求的终态"就结束了，');
	lines.push('> 这里记录**证据**（工具调用与其输出），不是模型的叙述，接手时以上面的事实为准。');
	lines.push('');
	lines.push('| 项 | 值 |');
	lines.push('|---|---|');
	lines.push(`| 生成时间 | ${iso(now)} |`);
	lines.push(`| 工作目录 | \`${workingDirectory}\` |`);
	if (model) lines.push(`| 模型 | ${model} |`);
	lines.push(`| 完成条件 | 「${verdict.commitment.phrase}」（${verdict.commitment.source === 'task' ? '任务描述' : '中途指令'}） |`);
	lines.push(`| DoD 判定 | **未达成** —— ${REASON_TEXT[verdict.reason]} |`);
	lines.push(`| guard 轮次 | ${verdict.rounds} |`);
	lines.push('');
	lines.push('## 任务原文');
	lines.push('');
	lines.push('```text');
	lines.push(task.trim() || '(unknown)');
	lines.push('```');
	lines.push('');

	if (handles.changes.length || handles.patchsets.length || handles.runs.length || handles.runinfos.length) {
		lines.push('## 关键标识（从证据里抽出来的）');
		lines.push('');
		if (handles.changes.length) lines.push(`- change: ${handles.changes.join(', ')}`);
		if (handles.patchsets.length) lines.push(`- patchset: ${handles.patchsets.map(p => `ps${p}`).join(', ')}`);
		if (handles.runs.length) lines.push(`- run_iid: ${handles.runs.join(', ')}`);
		if (handles.runinfos.length) lines.push(`- pipeline_runinfo_id: ${handles.runinfos.join(', ')}`);
		lines.push('');
	}

	lines.push('## 证据');
	lines.push('');
	if (events.length === 0) {
		lines.push('（没有任何异步证据：本轮既没触发，也没查询。）');
	} else {
		lines.push('| step | 类型 | 工具 | 判定 | 摘要 |');
		lines.push('|---|---|---|---|---|');
		for (const e of events) {
			const kind = e.kind === 'trigger' ? '触发' : e.kind === 'status' ? '查询' : '改动';
			const summary = e.summary.replace(/\|/g, '\\|');
			lines.push(`| ${e.step} | ${kind} | \`${e.tool}\` | ${e.verdict ?? '-'} | ${summary} |`);
		}
	}
	lines.push('');

	lines.push('## 接手步骤');
	lines.push('');
	if (verdict.reason === 'failure') {
		lines.push('1. 打开最近一次查询里的失败链接，按 job / 用例定位失败原因。');
		lines.push('2. 本地复现并修复；改完后 rebase 到最新目标分支。');
		lines.push('3. 重推 patchset，并在 change 上评论 `ci go` 重新触发 CI。');
		lines.push('4. 回到第 5 步继续盯，直到拿到终态。');
	} else {
		lines.push('1. 先确认触发状态：patchset 已推但 CI 没有跑起来时，在 change 上评论 `ci go`（只重跑测试用 `ci test`；需要全量且不因其它平台失败被取消时用 `ci all build`）。');
		lines.push('2. 查 **job 级** 状态，而不是整条 run 的 status：整条 run 会被其它平台的超时 job 拖住（实测单轮 11 小时），目标平台 job 通常 1.5–3 小时就有结论。');
		lines.push('3. 判定规则：目标 job 全绿 → 收尾；有失败 → 回到「修复 → 重推 → 重触发」。');
	}
	lines.push('');
	lines.push('## 时间预算（实测，避免再次"等一会儿就收尾"）');
	lines.push('');
	lines.push('| 阶段 | 实测耗时 |');
	lines.push('|---|---|');
	lines.push('| build | ~50 分钟 |');
	lines.push('| 目标平台 job 出终态 | 1.5–3 小时 |');
	lines.push('| 整条 run 收尾（含他平台 10h 超时 job） | 最长 11 小时+ |');
	lines.push('');
	lines.push('单次 `poll` 受单次工具调用预算限制（默认 10 分钟），因此需要多次 poll，或交给后台任务/下一轮会话按本清单接手。');
	lines.push('');
	return lines.join('\n');
}

/** Short user-visible note pointing at the handoff (fired for display only, not into context). */
export function renderHandoffNotice(path: string, verdict: IDodVerdict): string {
	return `⚠️ DoD 未达成（${verdict.reason}），已完成 ${verdict.rounds} 轮 guard。` +
		`接手清单：${path}\n` +
		'下一位接手者按清单里的「证据」和「关键标识」继续：先查 job 级状态，拿到终态再决定收尾或修复。';
}

/**
 * Writes one handoff per run (same path on every update, so the file always reflects the
 * freshest evidence instead of piling up near-duplicates).
 */
export class HandoffLog {
	private path: string | undefined;

	constructor(
		private readonly _dir: string,
		private readonly _sink: IHandoffSink = fsHandoffSink,
		private readonly _clock: () => Date = () => new Date(),
	) { }

	/** Last written path, if any. */
	get lastPath(): string | undefined {
		return this.path;
	}

	/**
	 * Render + write. Returns the path so the caller can drop it into the conversation.
	 * A write failure must never break the run: the caller gets `undefined` instead.
	 */
	record(input: Omit<IHandoffInput, 'now'>): string | undefined {
		const now = this._clock();
		const content = renderHandoffMarkdown({ ...input, now });
		const path = this.path ?? handoffPath(this._dir, input.task, now);
		try {
			this._sink.write(path, content);
			this.path = path;
			return path;
		} catch {
			return undefined;
		}
	}
}
