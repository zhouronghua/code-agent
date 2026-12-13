/*---------------------------------------------------------------------------------------------
 *  CLI prompt resolution — piped stdin as prompt context
 *
 *  Ported from codex `48056df0e4` `Append piped stdin to explicit prompts in
 *  exec resume and exec fork` (`codex-rs/exec/src/lib.rs`:
 *  `prompt_with_stdin_context` / `resolve_prompt_with_stdin_context`).
 *
 *  THE DEFECT THIS FIXES
 *  code-agent read the prompt from argv only. Piping text in was silently
 *  ignored:
 *
 *      git diff | code-agent "review this diff"     # the diff never arrived
 *      echo "summarise this" | code-agent --batch   # "[BATCH] no task provided" (exit 2)
 *      code-agent -                                 # the model was asked to do the task "-"
 *
 *  The first two are the common CI/cron shapes: a job pipes a diff, a log or a
 *  report into the agent and asks a question about it. Dropping the pipe turns
 *  a review into a guess, and the batch case fails outright even though the
 *  prompt was right there on stdin.
 *
 *  THE RULES (codex's, unchanged)
 *    - explicit prompt + non-blank piped stdin -> `prompt\n\n<stdin>\n…\n</stdin>`
 *    - explicit prompt + blank/absent stdin    -> the prompt, untouched
 *    - `-` as the prompt                       -> stdin is the WHOLE prompt
 *    - no prompt + piped stdin                 -> stdin is the prompt, but only
 *                                                 when the caller opts in
 *                                                 (batch); the REPL reads stdin
 *                                                 itself and must not have it
 *                                                 consumed here
 *
 *  This module is pure: it never touches `process.stdin`, so every rule above
 *  is unit-testable without a TTY or a child process.
 *--------------------------------------------------------------------------------------------*/

/** Opening tag of the appended block. */
export const STDIN_BLOCK_OPEN = '<stdin>';
/** Closing tag of the appended block. */
export const STDIN_BLOCK_CLOSE = '</stdin>';

/**
 * Render `prompt` followed by one `<stdin>` block.
 *
 * The block is labelled so the model can tell the user's instruction from the
 * piped payload (a diff, a log, a report) instead of reading them as one
 * sentence. A trailing newline in the payload is not doubled.
 */
export function promptWithStdinContext(prompt: string, stdinText: string): string {
	const body = stdinText.endsWith('\n') ? stdinText : `${stdinText}\n`;
	return `${prompt}\n\n${STDIN_BLOCK_OPEN}\n${body}${STDIN_BLOCK_CLOSE}`;
}

/** Inputs of {@link resolvePromptWithStdin}. */
export interface IPromptResolutionInput {
	/** The prompt given on the command line (already joined), or undefined. */
	prompt?: string;
	/**
	 * Everything read from stdin, or undefined when stdin is a TTY (nothing was
	 * read). An empty string means "a pipe that produced nothing".
	 */
	stdinText?: string;
	/**
	 * When true, piped stdin becomes the prompt if no prompt was given. Batch
	 * mode sets this; the interactive REPL does not, because it reads stdin
	 * itself and consuming it here would swallow the user's next lines.
	 */
	allowStdinAsPrompt?: boolean;
}

/** Result of {@link resolvePromptWithStdin}. */
export interface IPromptResolution {
	/** The prompt to run; '' when there is nothing to run. */
	prompt: string;
	/** True when stdin contributed text (appended, or used as the whole prompt). */
	usedStdin: boolean;
	/** Set when the caller must fail instead of running an empty task. */
	error?: string;
}

/** True when the text has no non-whitespace content. */
function isBlank(text: string | undefined): boolean {
	return text === undefined || text.trim().length === 0;
}

/**
 * Decide the prompt to run from the command line and piped stdin.
 *
 * See the module header for the rules. `error` is only set for the one case
 * that cannot be resolved locally: `-` was given but stdin had nothing to read.
 */
export function resolvePromptWithStdin(input: IPromptResolutionInput): IPromptResolution {
	const explicit = input.prompt !== undefined && input.prompt.trim().length > 0
		? input.prompt
		: undefined;
	const stdinText = input.stdinText;

	// `-` is the conventional "read the prompt from stdin" marker.
	if (explicit !== undefined && explicit.trim() === '-') {
		if (isBlank(stdinText)) {
			return {
				prompt: '',
				usedStdin: false,
				error: 'No prompt provided: "-" means "read the prompt from stdin", but stdin was empty.',
			};
		}
		return { prompt: stdinText as string, usedStdin: true };
	}

	if (explicit !== undefined) {
		if (isBlank(stdinText)) {
			return { prompt: explicit, usedStdin: false };
		}
		return { prompt: promptWithStdinContext(explicit, stdinText as string), usedStdin: true };
	}

	// No prompt on the command line.
	if (input.allowStdinAsPrompt && !isBlank(stdinText)) {
		return { prompt: stdinText as string, usedStdin: true };
	}

	return { prompt: '', usedStdin: false };
}
