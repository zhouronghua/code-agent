/*---------------------------------------------------------------------------------------------
 *  Agent REPL Multi-line Input - collect physical lines into one logical input
 *
 *  THE PROBLEM
 *  The REPL reads stdin through `readline`, which emits one `line` event per
 *  newline. A prompt is therefore one PHYSICAL line by construction:
 *
 *    - Pasting a 20-line stack trace ran 20 separate tasks (the first line became
 *      the task, the other 19 were queued as follow-up prompts);
 *    - `/btw` only ever took its first line as the hint — the rest leaked into the
 *      conversation as unrelated prompts.
 *
 *  THE MODEL
 *  A physical line now goes through this collector, which decides whether it is a
 *  complete logical input or only part of one. Three explicit rules, no guessing
 *  about what the text "means":
 *
 *    1. PASTE BURST (TTY only) - a terminal delivers a paste as ONE stdin write, so
 *       readline emits all its lines inside a single event-loop turn. The caller
 *       holds a completed line for `MULTI_LINE_PASTE_WINDOW_MS` and lets `drain()`
 *       release the whole block as one input. A human cannot press Enter twice
 *       inside that window, so typed lines are never glued together.
 *       A PIPE (`printf 'a\nb\n' | code-agent`) has no paste bursts at all, so the
 *       collector emits each line immediately and the documented
 *       "each piped line is its own command" behaviour is preserved.
 *
 *    2. EXPLICIT CONTINUATION - a line ending in a backslash continues on the next
 *       physical line (shell convention). This is the deliberate way to compose a
 *       multi-line prompt/`/btw` hint even when pasting is not involved.
 *
 *    3. COMPOSE MODE - `/btw` typed with no hint opens a block that ends on a line
 *       containing only `.`. Everything typed/pasted in between becomes ONE hint,
 *       which is the only way to get a multi-line hint that is not itself pasted.
 *
 *  The collector is a deterministic state machine (no timers, no I/O) so every
 *  branch is unit-tested in tests/multi-line-input.test.ts; the caller owns the
 *  debounce timer and the terminal.
 *--------------------------------------------------------------------------------------------*/

/** Trailing character that means "the input continues on the next line". */
export const MULTI_LINE_CONTINUATION_CHAR = '\\';

/**
 * How long a completed line is held before it is released, when stdin is a TTY.
 *
 * A pasted block arrives in one turn, so the window only has to cover the gap
 * between the lines of that same turn. 30 ms is far below the interval between two
 * human Enter presses yet comfortably above the scheduling jitter of one burst.
 */
export const MULTI_LINE_PASTE_WINDOW_MS = 30;

/** Line that ends compose mode (`/btw` with no inline hint). */
export const MULTI_LINE_COMPOSE_TERMINATOR = '.';

/** Which multi-line block is being composed. */
export type ComposeKind = 'btw';

export interface IMultiLineCollectorOptions {
	/**
	 * True when stdin is an interactive terminal. Pasted blocks are only detectable
	 * there; a pipe must keep its one-line-per-input semantics.
	 */
	isTTY: boolean;
}

/**
 * True when `line` promises a continuation line (shell-style trailing backslash).
 *
 * Trailing whitespace is tolerated so `…\   ` behaves like `…\`.
 */
export function hasLineContinuation(line: string): boolean {
	return /\\\s*$/.test(line);
}

/** Drop the continuation backslash (and the whitespace around it). */
export function stripLineContinuation(line: string): string {
	return line.replace(/\\\s*$/, '');
}

/** True when `line` closes compose mode (a line containing only `.`). */
export function isComposeTerminator(line: string): boolean {
	return line.trim() === MULTI_LINE_COMPOSE_TERMINATOR;
}

/**
 * Join the physical lines of one logical input.
 *
 * Lines are joined verbatim with `\n`; nothing is trimmed, because a multi-line
 * prompt may legitimately start or end with blank lines (e.g. a pasted diff).
 */
export function joinPhysicalLines(lines: readonly string[]): string {
	return lines.join('\n');
}

/**
 * Accumulates physical lines and decides when a logical input is complete.
 *
 * Usage from the REPL:
 *   const ready = collector.push(rawLine);   // string → dispatch now
 *                                            // undefined → wait (arm the timer)
 *   const released = collector.drain();      // timer fired: release a burst
 */
export class MultiLineCollector {
	private readonly isTTY: boolean;
	private buffer: string[] = [];
	private awaitingContinuation = false;
	private composing: ComposeKind | undefined;

	constructor(options: IMultiLineCollectorOptions) {
		this.isTTY = options.isTTY;
	}

	/** True while a `/btw` block is open; the REPL shows a different prompt. */
	get isComposing(): boolean {
		return this.composing !== undefined;
	}

	/** Which block is open (`btw`), or undefined when typing normally. */
	get composeKind(): ComposeKind | undefined {
		return this.composing;
	}

	/** Physical lines held for the current logical input (for the prompt/label). */
	get pendingLineCount(): number {
		return this.buffer.length;
	}

	/** True when the previous line ended in a backslash. */
	get isAwaitingContinuation(): boolean {
		return this.awaitingContinuation;
	}

	/**
	 * Open a compose block (`/btw` typed with no hint).
	 *
	 * Any half-typed line is discarded: entering the block is an explicit reset, so
	 * a stray buffered burst cannot leak into the user's hint.
	 */
	beginCompose(kind: ComposeKind): void {
		this.composing = kind;
		this.buffer = [];
		this.awaitingContinuation = false;
	}

	/**
	 * Abandon compose mode (Ctrl+C / `/btw cancel` typed alone).
	 * @returns how many physical lines were thrown away.
	 */
	abortCompose(): number {
		const discarded = this.buffer.length;
		this.composing = undefined;
		this.buffer = [];
		this.awaitingContinuation = false;
		return discarded;
	}

	/**
	 * Feed one physical line.
	 *
	 * @returns the completed logical input, or `undefined` when more lines are needed.
	 */
	push(line: string): string | undefined {
		// ---- Compose mode: every line is payload until the terminator ----
		if (this.composing) {
			if (isComposeTerminator(line)) {
				const text = joinPhysicalLines(this.buffer);
				this.buffer = [];
				this.awaitingContinuation = false;
				this.composing = undefined;
				return text;
			}
			this.buffer.push(line);
			return undefined;
		}

		// ---- Normal mode ----
		const continues = hasLineContinuation(line);
		this.buffer.push(continues ? stripLineContinuation(line) : line);
		this.awaitingContinuation = continues;

		// An explicit backslash always waits for the next physical line.
		if (continues) return undefined;

		// A pipe has no paste bursts to detect: one line is one input.
		if (!this.isTTY) return this.take();

		// TTY: hold briefly so a pasted block is released as a single input.
		return undefined;
	}

	/**
	 * Release a held burst (called by the caller's debounce timer).
	 *
	 * @returns the completed logical input, or `undefined` when nothing may be
	 *   released yet — a compose block is open, or a continuation was promised.
	 */
	drain(): string | undefined {
		if (this.composing) return undefined;
		if (this.awaitingContinuation) return undefined;
		if (this.buffer.length === 0) return undefined;
		return this.take();
	}

	private take(): string {
		const text = joinPhysicalLines(this.buffer);
		this.buffer = [];
		this.awaitingContinuation = false;
		return text;
	}
}

/**
 * The value handed to `/btw` when a compose block closes.
 *
 * A block that contained nothing but blank lines is not a hint — returning the
 * empty string lets the REPL print its usage line instead of injecting "".
 */
export function composeResultToHint(text: string): string {
	return text.trim();
}
