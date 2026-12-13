/*---------------------------------------------------------------------------------------------
 *  ripgrep run plumbing — argv, stdout parsing, exit classification
 *
 *  Ported from deepseek-harness `packages/fs/tool-fs-search/src/search-core.ts`
 *  (commit `5f3dc8397e` `fix(tool-fs-search): keep results when ripgrep exits 2
 *  for some paths`).
 *
 *  THE DEFECT THIS FIXES
 *  The search service ran one shell string
 *
 *      execSync(`rg --no-heading -n "${pattern}" "${folder}" --max-count ${n}`)
 *
 *  inside `try { … } catch { return { results: [] } }`. Every non-zero exit was
 *  therefore indistinguishable from "the pattern does not occur":
 *
 *    - exit 2 — ripgrep reports an error for PART of the search (an unreadable
 *      directory, a path that does not exist) and still prints every match it
 *      could reach. Those matches were discarded and `search_text` answered
 *      "No matches found for pattern: …". For a coding agent that is a wrong
 *      conclusion, not a missing line: it stops looking.
 *    - a missing `rg` binary, a rejected glob, a timeout and a maxBuffer
 *      overflow all read the same way.
 *
 *  Exit 2 with results is now a PARTIAL search: the matches stand, and the
 *  stderr diagnostics ride along as `incomplete` so the tool can tell the model
 *  what it did not see. Exit 2 without results stays fatal — an empty page must
 *  never read as a complete search of a target that could not be searched.
 *
 *  Two more defects in the same command (found while porting, both pinned by
 *  `tests/search-partial.test.ts`):
 *
 *    1. The pattern was interpolated into a SHELL string with only `"` escaped,
 *       so a pattern containing backticks or `$(…)` was executed by `/bin/sh`
 *       before ripgrep saw it. The argv vector below has no shell layer.
 *    2. `--max-count N` is ripgrep's PER-FILE cap, so `max_results: 50` came
 *       back as 50 matches per matching file. The total is capped after parsing.
 *
 *  This module is pure: it never spawns anything, so the exit semantics and the
 *  parsing are unit-testable without ripgrep, a device or a network.
 *
 *  FILE LISTING (`search_files`) — ported from deepseek-harness
 *  `packages/fs/tool-fs-search/src/glob.ts` (the `glob` tool's `rg --files`
 *  argv). `fileSearch` used `find -name`, which cannot express `**` and never
 *  matches a `/` inside the pattern, so the patterns the tool advertises
 *  (`**\/*.ts`, `src/**\/test_*.py`) matched nothing at all. See
 *  {@link buildFileSearchArgs}.
 *--------------------------------------------------------------------------------------------*/

/** Cooperative wall-clock budget for one search (ms). */
export const RIPGREP_TIMEOUT_MS = 15000;

/**
 * Cap on the stdout retained from one search. A broad pattern over a large tree
 * can print tens of megabytes; the previous `execSync` default (1 MiB) threw the
 * whole result away at that point.
 */
export const RIPGREP_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/** What the model can do about a search backend that is not installed. */
export const RIPGREP_MISSING_HINT =
	'Install ripgrep (e.g. `apt-get install ripgrep`, `brew install ripgrep`) '
	+ 'and retry, or use read_file / search_files to look for the text manually.';

/** Stable, machine-routable codes for a fatal search failure. */
export type SearchRunErrorCode =
	/** ripgrep rejected the regex or the glob. */
	| 'SEARCH_INVALID_PATTERN'
	/** The search could not run, or produced nothing worth keeping. */
	| 'SEARCH_FAILED'
	/** No `rg` binary on PATH (or at the configured path). */
	| 'SEARCH_NO_RIPGREP';

/** A fatal search failure, as a throwable. */
export class SearchRunError extends Error {
	readonly code: SearchRunErrorCode;

	constructor(code: SearchRunErrorCode, message: string, options?: { cause?: unknown }) {
		super(message);
		this.name = 'SearchRunError';
		this.code = code;
		if (options?.cause !== undefined) {
			(this as { cause?: unknown }).cause = options.cause;
		}
	}
}

/** True for {@link SearchRunError}, including across bundled copies. */
export function isSearchRunError(err: unknown): err is SearchRunError {
	return !!err
		&& typeof err === 'object'
		&& typeof (err as { code?: unknown }).code === 'string'
		&& (err as { name?: unknown }).name === 'SearchRunError';
}

/** One finished (or failed-to-start) ripgrep process. */
export interface IRipgrepRun {
	/** Complete stdout. Kept even when the process exited non-zero (that is the point). */
	stdout: string;
	/** Complete stderr — the diagnostics of a partial search. */
	stderr: string;
	/** Exit status, or null when the process never exited normally. */
	status: number | null;
	/** Set when the process could not start (`ENOENT`, `ENOBUFS`, …) or was killed. */
	errorCode?: string;
	errorMessage?: string;
	/** Termination signal, when the process was signalled (timeout, kill). */
	signal?: string;
}

/** Options for {@link buildTextSearchArgs}. */
export interface ITextSearchArgsInput {
	pattern: string;
	folders: string[];
	globs?: string[];
	/** `false` → `-i`, `true` → `-s`, unset → ripgrep's default (case-sensitive). */
	caseSensitive?: boolean;
	/** `true` → `-w` (whole-word match). */
	wordMatch?: boolean;
}

/**
 * Build the ripgrep argv vector.
 *
 * WHY A VECTOR. The pattern and the paths are user/model-controlled strings. In
 * a shell string, backticks and `$(…)` are command substitutions; escaping only
 * `"` leaves them live. With `spawnSync(file, argv)` no shell exists, so the
 * pattern reaches ripgrep verbatim.
 *
 * `--no-config` is prepended for the same reason dsh prepends it: ripgrep reads
 * `RIPGREP_CONFIG_PATH` (or `rg.conf` next to the binary) before argv, and that
 * file can inject `--pre`, which runs an arbitrary preprocessor per file. A
 * search backend has to be deterministic.
 */
export function buildTextSearchArgs(input: ITextSearchArgsInput): string[] {
	const args = ['--no-config', '--no-heading', '--line-number'];
	if (input.caseSensitive === false) args.push('-i');
	if (input.caseSensitive === true) args.push('-s');
	if (input.wordMatch) args.push('-w');
	for (const glob of input.globs || []) {
		args.push('--glob', glob);
	}
	args.push(input.pattern);
	for (const folder of input.folders) args.push(folder);
	return args;
}

/** Options for {@link buildFileSearchArgs}. */
export interface IFileSearchArgsInput {
	/** Glob the model asked for, e.g. `**\/*.ts`. Passed verbatim as `--glob=`. */
	pattern: string;
	/**
	 * True when the caller named the directory explicitly (the tool's `path`
	 * argument) instead of defaulting to the workspace root.
	 *
	 * An explicit target is searched even when it is gitignored: asking for
	 * `node_modules/react` and getting "no files" would be the same false
	 * negative this module exists to remove. The default root keeps ripgrep's
	 * ignore rules so `node_modules` cannot flood every listing.
	 */
	explicitPath?: boolean;
}

/**
 * Build the `rg --files` argv vector for one file listing.
 *
 * WHY NOT `find -name`. `find -name` matches a BASENAME against a shell glob:
 * it has no `**`, and it never matches a `/` inside the pattern. The patterns
 * this tool advertises (`**\/*.ts`, `src/**\/test_*.py`) therefore matched
 * NOTHING, and `search_files` answered "No files found" — a wrong conclusion
 * for a coding agent, which then rewrites a file that already exists.
 *
 * NO PATH ARGUMENT, ON PURPOSE. The caller spawns this with `cwd` set to the
 * search root. ripgrep matches `--glob` against the path it PRINTS, so an
 * absolute root makes every relative pattern (`src/**\/*.py`) unmatchable —
 * only `**\/…` would work. With `cwd` at the root, ripgrep prints
 * root-relative paths and both forms match. The caller resolves the printed
 * paths back to absolute ones.
 *
 * `--hidden` is on because the interesting directories in a repo are hidden
 * (`.github/`, `.agents/`); ripgrep still skips `.git` itself.
 * `--no-require-git` makes `.gitignore` count even outside a git checkout, so
 * the ignore rules do not silently change with the presence of `.git`.
 * `--no-config` is prepended for the same reason the text search does it: a
 * host `RIPGREP_CONFIG_PATH` can inject `--pre`, and a search backend has to be
 * deterministic.
 */
export function buildFileSearchArgs(input: IFileSearchArgsInput): string[] {
	const args = ['--no-config', '--files', '--hidden', '--no-require-git'];
	if (input.explicitPath) args.push('--no-ignore');
	args.push(`--glob=${input.pattern}`);
	return args;
}

/** The parsed stdout of one file listing. */
export interface IFileSearchParse {
	/** Paths, in ripgrep's traversal order, capped at `maxResults`. */
	paths: string[];
	/** Number of paths kept (== `paths.length`). */
	count: number;
	/** True when the cap dropped paths that ripgrep did print. */
	limitHit: boolean;
}

/**
 * Parse `rg --files` stdout: one path per line, blank lines dropped.
 *
 * The cap is applied to the TOTAL, not per directory, and `limitHit` reports
 * it so the tool can say the page is a page instead of the whole answer.
 */
export function parseFileSearchOutput(stdout: string, maxResults = 100): IFileSearchParse {
	const all = stdout
		.split('\n')
		.map(line => line.replace(/\r$/, ''))
		.filter(line => line.length > 0);
	const paths = all.slice(0, Math.max(0, maxResults));
	return { paths, count: paths.length, limitHit: all.length > paths.length };
}

/** One parsed `file:line:text` match. */
export interface ITextSearchMatch {
	line: number;
	text: string;
}

/** All matches of one file. */
export interface ITextSearchFile {
	path: string;
	matches: ITextSearchMatch[];
}

/** The parsed stdout of one search. */
export interface ITextSearchParse {
	files: ITextSearchFile[];
	/** Total match count (across files) after the cap. */
	count: number;
	/** True when the cap dropped matches that ripgrep did print. */
	limitHit: boolean;
}

/** `path:line:text` — the shape `--no-heading --line-number` produces. */
const MATCH_LINE = /^(.+?):(\d+):(.*)$/;

/**
 * Parse `--no-heading --line-number` stdout into per-file matches.
 *
 * `maxResults` caps the TOTAL, which is what the tool's `max_results`
 * parameter promises. (ripgrep's own `--max-count` is per file, which is why it
 * is not used.) Lines that do not match the shape — a warning, a separator —
 * are skipped rather than turned into a bogus match.
 */
export function parseTextSearchOutput(stdout: string, maxResults?: number): ITextSearchParse {
	const byPath = new Map<string, ITextSearchFile>();
	const files: ITextSearchFile[] = [];
	const cap = typeof maxResults === 'number' && maxResults > 0 ? maxResults : Number.POSITIVE_INFINITY;
	let count = 0;
	let limitHit = false;

	for (const line of stdout.split('\n')) {
		if (!line) continue;
		if (count >= cap) { limitHit = true; break; }
		const m = MATCH_LINE.exec(line);
		if (!m) continue;
		const [, filePath, lineNumber, text] = m;
		let file = byPath.get(filePath);
		if (!file) {
			file = { path: filePath, matches: [] };
			byPath.set(filePath, file);
			files.push(file);
		}
		file.matches.push({ line: parseInt(lineNumber, 10), text });
		count++;
	}

	return { files, count, limitHit };
}

/** What a finished run must be treated as. */
export interface ISearchRunVerdict {
	/** Fatal: the caller throws it and reports no results. */
	error?: SearchRunError;
	/** Diagnostics of a partial search: the results stand but do not cover every path. */
	incomplete?: string;
}

/** Does ripgrep's stderr say the pattern/glob itself was rejected? */
function patternRejected(stderr: string): boolean {
	return /regex parse error|error parsing glob|unrecognized file type|invalid glob/i.test(stderr);
}

/** Trim the stderr tail into a one-paragraph diagnostic. */
function excerpt(stderr: string, limit = 2000): string {
	const text = stderr.trim();
	return text.length <= limit ? text : `${text.slice(0, limit)} … [truncated]`;
}

/**
 * Classify one finished run against the number of matches parsed from its
 * stdout.
 *
 * Exit 0 = results (possibly none), exit 1 = no matches, exit 2 = an error for
 * part of the search. A rejected pattern is fatal in every case, an
 * unclassified exit code and a process that never exited are fatal, and a
 * missing binary has its own code so the caller can say "install ripgrep"
 * instead of "no matches".
 */
export function classifyTextSearchRun(run: IRipgrepRun, found: number): ISearchRunVerdict {
	const stderr = excerpt(run.stderr);

	if (run.errorCode === 'ENOENT') {
		return {
			error: new SearchRunError('SEARCH_NO_RIPGREP', `ripgrep (rg) was not found. ${RIPGREP_MISSING_HINT}`),
		};
	}

	if (run.status === null) {
		const why = run.errorCode === 'ENOBUFS'
			? `its output exceeded the ${Math.round(RIPGREP_MAX_BUFFER_BYTES / (1024 * 1024))} MiB cap — narrow the search with a path or a glob`
			: run.errorCode === 'ETIMEDOUT' || run.signal
				? `it did not finish within ${RIPGREP_TIMEOUT_MS} ms and was killed`
				: `it did not exit normally${run.errorCode ? ` (${run.errorCode})` : ''}`;
		return {
			error: new SearchRunError(
				'SEARCH_FAILED',
				`ripgrep produced no usable result: ${why}${run.errorMessage ? `: ${run.errorMessage}` : ''}.`,
			),
		};
	}

	if (run.status === 0 || run.status === 1) {
		return {}; // complete search (exit 1 = complete, empty)
	}

	if (patternRejected(stderr)) {
		return {
			error: new SearchRunError('SEARCH_INVALID_PATTERN', `ripgrep rejected the search pattern: ${stderr || `exit ${run.status}`}`),
		};
	}

	if (run.status !== 2) {
		return {
			error: new SearchRunError('SEARCH_FAILED', `ripgrep failed (exit ${run.status})${stderr ? `: ${stderr}` : '.'}`),
		};
	}

	if (found === 0) {
		// An empty page plus an error must never read as "this text does not exist".
		return {
			error: new SearchRunError(
				'SEARCH_FAILED',
				`ripgrep could not search every path and found no matches${stderr ? `: ${stderr}` : '.'}`,
			),
		};
	}

	return { incomplete: stderr || 'ripgrep reported an error for part of this search.' };
}

/**
 * The model-facing note that marks a partial search result.
 *
 * It states what was NOT searched instead of silently returning a short list:
 * the model has no other way to know that a file it cannot see was skipped.
 */
export function partialSearchNote(incomplete: string): string {
	const detail = incomplete.trim();
	return `(Incomplete result: ripgrep reported an error for part of this search, so some results are missing.)`
		+ (detail ? `\n${detail}` : '');
}

/**
 * The note that marks a page cut by `max_results`.
 *
 * Without it a capped page reads as the complete answer ("Found 50 match(es)"),
 * which is the same false conclusion as a discarded partial result: the list is
 * exactly the first N hits, not all of them.
 */
export function truncationNote(maxResults: number): string {
	return `(Only the first ${maxResults} matches are shown. Increase max_results, or narrow the search with a path/glob.)`;
}

/**
 * Append the partial-search diagnostics to a formatted result.
 *
 * The note ends the result on purpose: `agentResultRetention` keeps a head and a
 * tail of an oversized tool result and drops the middle, so a note placed at the
 * top would be the first thing lost when the match list alone is too long.
 */
export function appendPartialNote(text: string, incomplete: string | undefined): string {
	if (!incomplete || !incomplete.trim()) return text;
	return `${text}\n\n${partialSearchNote(incomplete)}`;
}
