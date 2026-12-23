/*---------------------------------------------------------------------------------------------
 *  File-tool contracts — line selection and argument validation
 *
 *  These are code-agent's own defects (listed under "留给下一轮" in
 *  `docs/upstream-sync-2026-12-11.md`), found while porting the search fixes.
 *  They live in one pure module so every rule is unit-testable without a
 *  filesystem, a model or a device.
 *
 *  THE DEFECTS
 *
 *  1. `edit_file` with `old_string: ""` and `replace_all: true` DESTROYED the
 *     file. `text.split('')` is an array of characters, so `occurrences` was
 *     `text.length` and `text.split('').join(newString)` inserted `new_string`
 *     between every character:
 *
 *         "const a = 1;\n"  ->  "cXoXnXsXtX XaX X=X X1X;X\n"
 *
 *     A model that "cleans up" with an empty search string lost the file in one
 *     call. An empty `old_string` is never a meaningful edit, so it is rejected.
 *
 *  2. `edit_file` with a missing `new_string` wrote the literal text
 *     "undefined" into the file: `text.substring(0, idx) + undefined + …`
 *     stringifies `undefined`. The schema marks the field required, but nothing
 *     validated it, and models do omit fields.
 *
 *  3. `read_file` reported one line too many for any file ending in a newline
 *     (`text.split('\n')` yields a trailing empty element), and an `offset`
 *     past EOF returned an empty page with a nonsense header
 *     ("showing 5000-4") instead of saying the offset is out of range.
 *
 *  4. `write_file` with a missing `content` failed with a raw Node type error
 *     ("The first argument must be of type string…") instead of naming the
 *     field.
 *--------------------------------------------------------------------------------------------*/

/** One page of a file, as `read_file` reports it. */
export interface IFileLineSelection {
	/** The selected lines, without line numbers. */
	lines: string[];
	/** Number of lines in the whole file (a trailing newline does not add one). */
	totalLines: number;
	/** 1-based number of the first returned line (the requested offset when empty). */
	startLine: number;
	/** 1-based number of the last returned line (0 when nothing was returned). */
	endLine: number;
	/** Set when the page needs an explanation (empty file, offset past EOF). */
	note?: string;
}

/**
 * Split file text into lines the way an editor counts them.
 *
 * A file ending in `\n` has one line per newline, not one more: the trailing
 * empty element `String#split` produces is not a line. An empty file has zero
 * lines. `"a\n\n"` is two lines (the second one empty).
 */
function splitLines(text: string): string[] {
	if (text.length === 0) return [];
	const lines = text.split('\n');
	if (lines[lines.length - 1] === '') lines.pop();
	return lines;
}

/**
 * Select the `offset`/`limit` window of a file.
 *
 * `offset` is 1-based and clamped to 1; `limit` of 0/undefined means "to the
 * end". An offset past EOF returns no lines plus a `note` that says so — an
 * empty page with no explanation reads as "the file is empty" to a model.
 */
export function selectFileLines(text: string, offset?: number, limit?: number): IFileLineSelection {
	const all = splitLines(text);
	const totalLines = all.length;

	const requested = typeof offset === 'number' && Number.isFinite(offset) ? Math.floor(offset) : 1;
	const startIdx = Math.max(0, requested - 1);

	if (totalLines === 0) {
		return {
			lines: [],
			totalLines: 0,
			startLine: 1,
			endLine: 0,
			note: 'The file is empty (0 lines).',
		};
	}

	if (startIdx >= totalLines) {
		return {
			lines: [],
			totalLines,
			startLine: startIdx + 1,
			endLine: 0,
			note: `offset ${startIdx + 1} is past the end of the file (${totalLines} line(s)). `
				+ `Use offset 1..${totalLines}, or omit offset to read from the beginning.`,
		};
	}

	const endIdx = typeof limit === 'number' && limit > 0
		? Math.min(totalLines, startIdx + Math.floor(limit))
		: totalLines;
	const lines = all.slice(startIdx, endIdx);

	return {
		lines,
		totalLines,
		startLine: startIdx + 1,
		endLine: startIdx + lines.length,
	};
}

/** Where the file text most resembles an `old_string` that did not match. */
export interface IEditMissHint {
	/** 1-based line number where the closest region starts. */
	line: number;
	/** The actual text of that region, exactly as it appears in the file. */
	text: string;
}

/**
 * Locate the region of `text` that most resembles `oldString`.
 *
 * WHY THIS EXISTS. `edit_file` requires an exact match, and the 14-day task logs
 * hold 10 `old_string not found` failures — each one followed by a `read_file`
 * round-trip before the edit was retried (task_1797963454285_goj7ct: failed
 * edit at step 60, read_file at 61, edit at 62). The model had guessed the text
 * (a partial import block, a re-indented snippet) and the bare "make sure it
 * matches exactly" error gave it nothing to correct against, so the only way
 * back was to re-read the whole file.
 *
 * The score is the number of distinct non-empty `old_string` lines that appear
 * (whitespace-trimmed) inside a window of the file, so a needle that is a
 * SUBSET of a larger block — the common shape — still finds that block. Returns
 * `undefined` when the file shares too little with the needle: a hint pointing
 * at an unrelated region is worse than no hint.
 */
export function closestEditMatch(text: string, oldString: string, maxLines = 12): IEditMissHint | undefined {
	const fileLines = splitLines(text);
	const needleLines = splitLines(oldString).map(l => l.trim()).filter(l => l.length > 0);
	if (fileLines.length === 0 || needleLines.length === 0) return undefined;

	const needleSet = new Set(needleLines);
	const windowSize = Math.min(fileLines.length, needleLines.length + 4);
	let bestStart = -1;
	let bestScore = 0;
	for (let start = 0; start < fileLines.length; start++) {
		const end = Math.min(fileLines.length, start + windowSize);
		const seen = new Set<string>();
		for (let i = start; i < end; i++) {
			const line = fileLines[i].trim();
			if (needleSet.has(line)) seen.add(line);
		}
		if (seen.size > bestScore) {
			bestScore = seen.size;
			bestStart = start;
		}
	}
	// Half the needle's distinct lines must be present, so a single shared line
	// (a lone "}" or "return;") cannot drag the hint to a random region.
	if (bestStart < 0 || bestScore < Math.max(1, Math.ceil(needleSet.size * 0.5))) return undefined;

	const end = Math.min(fileLines.length, bestStart + Math.min(windowSize, maxLines));
	return { line: bestStart + 1, text: fileLines.slice(bestStart, end).join('\n') };
}

/** A validated `edit_file` call. */
export interface IEditArgs {
	path: string;
	oldString: string;
	newString: string;
	replaceAll: boolean;
}

/** Validation result: the accepted arguments, or one actionable message. */
export type EditArgsValidation =
	| { ok: true; path: string; oldString: string; newString: string; replaceAll: boolean }
	| { ok: false; error: string };

/** Validation result for `write_file`. */
export type WriteArgsValidation =
	| { ok: true; path: string; content: string }
	| { ok: false; error: string };

function nonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0;
}

/**
 * Validate `edit_file` arguments before anything touches the file.
 *
 * The two rules that matter are the ones that used to corrupt files: an empty
 * `old_string` (destroys the file under `replace_all`) and a missing
 * `new_string` (writes the literal text "undefined"). A whitespace-only
 * `old_string` and an empty `new_string` are legitimate edits and stay allowed.
 */
export function validateEditArgs(args: Record<string, unknown>): EditArgsValidation {
	if (!nonEmptyString(args.path)) {
		return { ok: false, error: 'edit_file needs a non-empty "path".' };
	}
	if (typeof args.old_string !== 'string') {
		return { ok: false, error: 'edit_file needs "old_string" (the exact text to replace).' };
	}
	if (args.old_string.length === 0) {
		return {
			ok: false,
			error: 'edit_file needs a non-empty "old_string": an empty search string matches every position '
				+ '(with replace_all it would insert new_string between every character and destroy the file). '
				+ 'Use write_file to replace the whole file.',
		};
	}
	if (typeof args.new_string !== 'string') {
		return {
			ok: false,
			error: 'edit_file needs "new_string" (use "" to delete the matched text). '
				+ 'A missing value would be written into the file as the literal text "undefined".',
		};
	}
	return {
		ok: true,
		path: args.path,
		oldString: args.old_string,
		newString: args.new_string,
		// Only the boolean true enables replace_all: a truthy string ("yes") must
		// not silently turn a single replacement into a global one.
		replaceAll: args.replace_all === true,
	};
}

/** A validated `write_file` call. */
export interface IWriteArgs {
	path: string;
	content: string;
}

/**
 * Validate `write_file` arguments.
 *
 * An empty `content` is allowed (that is how a file is truncated); a missing or
 * non-string one is not — it used to surface as a raw Node type error.
 */
export function validateWriteArgs(args: Record<string, unknown>): WriteArgsValidation {
	if (!nonEmptyString(args.path)) {
		return { ok: false, error: 'write_file needs a non-empty "path".' };
	}
	if (typeof args.content !== 'string') {
		return {
			ok: false,
			error: 'write_file needs "content" (use "" to create or truncate an empty file).',
		};
	}
	return { ok: true, path: args.path, content: args.content };
}
