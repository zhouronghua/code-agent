/*---------------------------------------------------------------------------------------------
 *  Agent /btw Hint Retraction - remove mistaken interventions from the context
 *
 *  THE PROBLEM
 *  `/btw` writes the user's hint into three places, and none of them could be
 *  taken back:
 *
 *    1. the conversation (`_context`), as a User message rendered by
 *       `renderBtwInjection()` — replayed in EVERY subsequent request;
 *    2. `extraSystemPrompt`, so the hint survives across `run()` calls;
 *    3. `_pendingBtwHints`, for hints not yet consumed by the loop.
 *
 *  A hint typed by mistake therefore kept steering the model forever. Deleting
 *  it by hand is impossible from the REPL, and simply editing the text would
 *  leave the model still following the wrong instruction.
 *
 *  THE MODEL
 *  Every injected hint gets a ledger record. `/btw-undo` then
 *
 *    - drops a not-yet-delivered hint from the pending queue,
 *    - removes the injected User message from the conversation by message id
 *      (falling back to the marker text when a session was restored from disk,
 *      where ids are the ones that were persisted),
 *    - strips the matching segment from `extraSystemPrompt`,
 *    - and, for a supersede, puts back the task description/anchor it replaced —
 *      otherwise the pinned task anchor would keep pointing at the wrong task
 *      and compaction would keep summarising towards it.
 *
 *  When a run is in flight the retraction is also announced to the model, since
 *  removing the message alone does not un-teach an instruction it already acted
 *  on. That note is deliberately short and does not quote the wrong text.
 *--------------------------------------------------------------------------------------------*/

import { IPendingBtwHint } from './agentBtw';

/** First words of every injected `/btw` message (see `renderBtwInjection`). */
export const BTW_INJECTION_MARKER = '[User intervention via /btw';

/** First words of the retraction note. Must NOT match BTW_INJECTION_MARKER. */
export const BTW_WITHDRAWN_PREFIX = '[User intervention via /btw — WITHDRAWN]';

/** Heading under which `/btw` hints are appended to `extraSystemPrompt`. */
export const BTW_EXTRA_HEADER = '## User Intervention (via /btw)';

/** Separator used when `extraSystemPrompt` already had content. */
export const BTW_EXTRA_SEPARATOR = `\n\n---\n${BTW_EXTRA_HEADER}\n`;

/** Prefix used when a hint was the first content of `extraSystemPrompt`. */
export const BTW_EXTRA_FIRST = `\n${BTW_EXTRA_HEADER}\n`;

/** One injected hint, kept so it can be retracted later. */
export interface IBtwRecord {
	readonly id: string;
	readonly text: string;
	readonly supersede: boolean;
	readonly reason?: string;
	/** Message id once the hint was rendered into the conversation. */
	messageId?: string;
	/**
	 * What a supersede replaced, so a retraction can put it back.
	 * Without this the task anchor stays on the withdrawn instruction.
	 */
	previousTask?: { description: string; anchor?: string };
	/** True once `/btw-undo` removed it. */
	undone?: boolean;
}

/**
 * True when `content` is a `/btw` hint injected into the conversation.
 *
 * Used as a fallback when a hint's own message id is no longer present — e.g. a
 * session restored from disk, or a history repaired after a crash.
 */
export function isBtwInjectionContent(content: string): boolean {
	const text = (content || '').trimStart();
	if (text.startsWith(BTW_WITHDRAWN_PREFIX)) return false;
	return text.startsWith(BTW_INJECTION_MARKER);
}

/**
 * Which ledger records `/btw-undo` should retract.
 *
 * @param all - true for `/btw-undo all`, false to retract only the newest hint.
 */
export function selectUndoRecords(ledger: readonly IBtwRecord[], all: boolean): IBtwRecord[] {
	const live = ledger.filter(r => !r.undone);
	if (live.length === 0) return [];
	return all ? live.slice() : [live[live.length - 1]];
}

/**
 * Strip the given hints from `extraSystemPrompt`.
 *
 * Best effort by design: `setExtraSystemPrompt()` is called with a freshly
 * rebuilt skills prompt on profile/skill changes, which already discards any
 * hint appended before it. Removing what is still present is enough to keep the
 * current prompt clean.
 */
export function removeBtwSegments(extraPrompt: string, hints: readonly string[]): string {
	let out = extraPrompt || '';
	for (const raw of hints) {
		const text = (raw || '').trim();
		if (!text) continue;
		for (const prefix of [BTW_EXTRA_SEPARATOR, BTW_EXTRA_FIRST]) {
			const segment = prefix + text;
			if (out.includes(segment)) {
				out = out.replace(segment, '');
				break;
			}
		}
	}
	// Drop a heading left behind with nothing under it.
	out = out.replace(/\n\n---\n## User Intervention \(via \/btw\)\n\s*$/, '');
	out = out.replace(/^\n## User Intervention \(via \/btw\)\n\s*$/, '');
	return out;
}

/**
 * The one-line note telling a RUNNING agent that a hint was retracted.
 *
 * The withdrawn text is not quoted: repeating it would re-inject exactly the
 * instruction we are trying to remove.
 */
export function renderBtwWithdrawal(count: number): string {
	const what = count === 1 ? 'a previous /btw hint' : `${count} previous /btw hints`;
	return `${BTW_WITHDRAWN_PREFIX} The user retracted ${what}. ` +
		`Disregard that guidance completely: do not act on it, do not repeat it, and do not treat it as a goal. ` +
		`Continue with the task as it stood before that hint.`;
}

/** Build the pending-queue entry for a hint, carrying its ledger id. */
export function toPendingHint(record: IBtwRecord): IPendingBtwHint {
	return {
		text: record.text,
		supersede: record.supersede,
		reason: record.reason,
		recordId: record.id,
	};
}

/** Outcome of one `/btw-undo`, shaped for the REPL to print honestly. */
export interface IBtwUndoResult {
	/** Hints whose injected message was removed from the conversation. */
	removed: number;
	/** Hints still in the pending queue that never reached the model. */
	droppedPending: number;
	/** Hints whose message was no longer present (compacted away / already gone). */
	vanished: number;
	/** Previews of the retracted hint texts, newest first. */
	previews: string[];
	/** Task description restored after undoing a supersede. */
	restoredTask?: string;
	/** True when a retraction note was sent to a running agent. */
	withdrawalInjected: boolean;
}
