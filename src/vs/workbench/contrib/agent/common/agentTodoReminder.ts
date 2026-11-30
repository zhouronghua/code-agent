/*---------------------------------------------------------------------------------------------
 *  Stale todo-list reminder - nudge the model when its own checklist stops moving
 *
 *  Ported from deepseek-harness `packages/todo/tool-todo/src/reminder.ts`
 *  (commit `feat(todo): remind agents to reconcile stale task lists`).
 *
 *  THE GAP
 *  `todo_write` is a write-only channel for the model: it states a plan once, then
 *  the plan silently rots. Nothing in the loop ever mentions it again, so an agent
 *  that starts a 5-item plan and finishes item 2 will happily continue to item 4
 *  with the checklist still claiming "1/5 done, item 1 in progress". The user
 *  watching the terminal sees a progress line that stopped being true, and the
 *  model has no way to notice — the list is not in the conversation (it is
 *  deliberately kept out, see `tools/todoWrite.ts`).
 *
 *  THE MECHANISM
 *  Track the last unfinished list. Every completed model step without a
 *  `todo_write` increments a counter; once the counter reaches `intervalSteps`, one
 *  advisory `<system-reminder>` quoting the current list is appended to the NEXT
 *  request (request-only: it is not persisted in the context window, so repeated
 *  reminders cannot pile up in the history and cannot be re-read as conversation).
 *
 *  WHY THE REMINDER IS ADVISORY, NOT A VETO
 *  A stale list is often legitimate: the agent may decide the checklist no longer
 *  fits the task. So the message offers the escape hatch explicitly (`todos: []`),
 *  and nothing in the loop is blocked or rewritten. This mirrors dsh, where the
 *  reminder rides `agent/pre-step` as additional context.
 *
 *  The schedule is pure (no timers, no I/O) so every branch is unit-tested in
 *  tests/todo-reminder.test.ts.
 *--------------------------------------------------------------------------------------------*/

import { ITodoItem } from './tools/todoWrite';

/**
 * Completed model steps allowed between `todo_write` calls before a reminder.
 *
 * dsh's default is 64, which assumes a very long session. code-agent runs are
 * shorter (the benchmark tasks finish in a handful of steps), so the default is
 * set where a plan actually goes stale within one task, not within one hour.
 */
export const DEFAULT_TODO_REMINDER_INTERVAL_STEPS = 10;

/** Cap on one rendered reminder, so a 200-item list cannot flood the request. */
export const DEFAULT_TODO_REMINDER_MAX_CHARS = 4096;

/** Resolved reminder settings; `intervalSteps <= 0` disables the feature. */
export interface ITodoReminderConfig {
	readonly intervalSteps: number;
	readonly maxChars: number;
}

export const DEFAULT_TODO_REMINDER_CONFIG: ITodoReminderConfig = {
	intervalSteps: DEFAULT_TODO_REMINDER_INTERVAL_STEPS,
	maxChars: DEFAULT_TODO_REMINDER_MAX_CHARS,
};

const REMINDER_GUIDANCE =
	'An open task list has remained unchanged while the work continued. Reconcile it with actual '
	+ 'progress before proceeding when the list is still useful. Call `todo_write` with `todos` set '
	+ 'to the entire replacement array: move finished work to `completed` as soon as it finishes, '
	+ 'mark work currently underway `in_progress`, and leave later work `pending`. Rebuild the array '
	+ 'when its items no longer match the task. If tracking adds no value, clear the list with '
	+ '`todos: []`. Keep this maintenance note out of the response to the user.';

const REMINDER_PREFIX = ['<system-reminder>', REMINDER_GUIDANCE, '', 'Current todo list:'].join('\n');
const REMINDER_SUFFIX = '</system-reminder>';

const TRUNCATION_NOTICE =
	'[todo items outside this excerpt omitted; rebuild or clear the list instead of guessing their contents]';

/** Minimum length a reminder can be and still carry its guidance plus the truncation marker. */
export const MIN_TODO_REMINDER_CHARS = [REMINDER_PREFIX, TRUNCATION_NOTICE, REMINDER_SUFFIX].join('\n').length;

/** One model-visible line per item: `1. [pending] "read the failing test"`. */
function reminderLines(todos: readonly ITodoItem[]): string[] {
	return todos.map((todo, index) => `${index + 1}. [${todo.status}] ${JSON.stringify(todo.content)}`);
}

/**
 * Render the reminder text for one request.
 *
 * The full list is used whenever it fits. Once it does not, the excerpt is built
 * around the FIRST unfinished item — that is the item the model is supposed to be
 * working on, so losing it would make the reminder useless. Earlier items are
 * added outward while they fit, then later ones; anything dropped is announced by
 * the truncation notice rather than silently vanishing.
 */
export function renderTodoReminder(todos: readonly ITodoItem[], maxChars: number = DEFAULT_TODO_REMINDER_MAX_CHARS): string {
	if (todos.length === 0) return '';
	const lines = reminderLines(todos);
	const complete = [REMINDER_PREFIX, ...lines, REMINDER_SUFFIX].join('\n');
	if (complete.length <= maxChars) return complete;

	const firstUnfinished = todos.findIndex(todo => todo.status !== 'completed');
	const anchorIndex = firstUnfinished === -1 ? todos.length - 1 : firstUnfinished;
	const anchor = lines[anchorIndex];
	const before = lines.slice(0, anchorIndex);
	const after = lines.slice(anchorIndex + 1);

	const kept: string[] = [];
	let chars = MIN_TODO_REMINDER_CHARS;
	const take = (line: string, prepend = false): boolean => {
		const cost = `\n${line}`.length;
		if (chars + cost > maxChars) return false;
		if (prepend) kept.unshift(line);
		else kept.push(line);
		chars += cost;
		return true;
	};

	if (take(anchor)) {
		const adjacent = before.at(-1);
		if (adjacent !== undefined) {
			if (take(adjacent, true)) before.pop();
			else before.length = 0;
		}
		for (const line of after) {
			if (!take(line)) break;
		}
		for (const line of [...before].reverse()) {
			if (!take(line, true)) break;
		}
	}
	return [REMINDER_PREFIX, ...kept, TRUNCATION_NOTICE, REMINDER_SUFFIX].join('\n');
}

/**
 * Decides WHEN a reminder is due. Pure state machine, one instance per agent.
 *
 * The schedule anchors on `todo_write`, exactly like dsh's `todoReminder`
 * projection: a write resets the counter, a reminder resets it again (so the model
 * gets one nudge per interval, not one per step once it goes stale).
 */
export class TodoReminderSchedule {
	private _unfinished: ITodoItem[] | null = null;
	private _stepsSinceAnchor = 0;

	constructor(private readonly _config: ITodoReminderConfig = DEFAULT_TODO_REMINDER_CONFIG) { }

	get enabled(): boolean {
		return this._config.intervalSteps > 0;
	}

	get intervalSteps(): number {
		return this._config.intervalSteps;
	}

	get maxChars(): number {
		return this._config.maxChars;
	}

	/** The unfinished items last recorded by `todo_write` (empty when none). */
	get unfinished(): readonly ITodoItem[] {
		return this._unfinished ?? [];
	}

	/** Completed model steps since the last `todo_write` or reminder. */
	get stepsSinceAnchor(): number {
		return this._stepsSinceAnchor;
	}

	/**
	 * Record a `todo_write` replacement.
	 *
	 * Only an OPEN list is tracked: a fully completed list means the plan is done,
	 * and reminding the agent to update a finished checklist would be noise. The
	 * counter resets either way, because the model just spent a step on it.
	 */
	onTodoWrite(todos: readonly ITodoItem[]): void {
		this._unfinished = todos.some(todo => todo.status !== 'completed') ? [...todos] : null;
		this._stepsSinceAnchor = 0;
	}

	/** One completed model step. Counted only while the feature is on and a list is open. */
	onAssistantStep(): void {
		if (!this.enabled) return;
		if (this._unfinished !== null) this._stepsSinceAnchor++;
	}

	/** True when the next request should carry a reminder. */
	get due(): boolean {
		return this.enabled
			&& this._unfinished !== null
			&& this._unfinished.some(todo => todo.status !== 'completed')
			&& this._stepsSinceAnchor >= this._config.intervalSteps;
	}

	/**
	 * The request-only message text for this step, or undefined when not due.
	 *
	 * Calling this does NOT advance the schedule: the agent loop may issue several
	 * requests for one step (context-overflow retries) and every one of them should
	 * still carry the reminder. `markDelivered()` commits it once the step is done.
	 */
	pendingReminder(): string | undefined {
		if (!this.due) return undefined;
		return renderTodoReminder(this._unfinished!, this._config.maxChars);
	}

	/** Commit one delivered reminder (called after the step's response arrived). */
	markDelivered(): void {
		this._stepsSinceAnchor = 0;
	}

	/** Forget everything (new task / resumed task). */
	reset(): void {
		this._unfinished = null;
		this._stepsSinceAnchor = 0;
	}
}
