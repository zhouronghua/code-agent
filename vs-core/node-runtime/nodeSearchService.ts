/*---------------------------------------------------------------------------------------------
 *  Node.js implementation of ISearchService (uses ripgrep or find)
 *
 *  The text search runs ripgrep through an ARGV VECTOR, never a shell string:
 *  the pattern and the paths come from the model, and `"`-escaping a shell
 *  command leaves command substitution (backticks, `$(…)`) live. See
 *  `services/search/common/ripgrepRun.ts` for the argv, parsing and exit
 *  classification (ported from deepseek-harness `5f3dc8397e`), including why a
 *  non-zero exit no longer collapses into "no results".
 *--------------------------------------------------------------------------------------------*/

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { URI } from '../base/common/uri';
import { ISearchService, ITextQuery, IFileQuery, ISearchComplete, IFileMatch } from '../workbench/services/search/common/search';
import {
	IRipgrepRun,
	RIPGREP_MAX_BUFFER_BYTES,
	RIPGREP_TIMEOUT_MS,
	SearchRunError,
	buildFileSearchArgs,
	buildTextSearchArgs,
	classifyTextSearchRun,
	parseFileSearchOutput,
	parseTextSearchOutput,
} from '../workbench/services/search/common/ripgrepRun';

export class NodeSearchService implements ISearchService {
	readonly _serviceBrand: undefined;

	/**
	 * @param _rgPath path of the ripgrep binary. Injectable so a deployment can
	 * pin its own copy (and so a test can prove the missing-binary path).
	 */
	constructor(private readonly _rgPath = 'rg') { }

	async textSearch(query: ITextQuery): Promise<ISearchComplete> {
		const folders = query.folderQueries.map(f => f.folder.fsPath);
		if (folders.length === 0) folders.push('.');
		const globs = Object.keys(query.includePattern || {}).filter(glob => query.includePattern![glob]);
		const maxResults = query.maxResults || 50;

		const args = buildTextSearchArgs({
			pattern: query.contentPattern.pattern,
			folders,
			globs,
			caseSensitive: query.contentPattern.isCaseSensitive,
			wordMatch: query.contentPattern.isWordMatch,
		});

		const run = this._runRipgrep(args);
		const parsed = parseTextSearchOutput(run.stdout, maxResults);
		// The verdict is read AFTER parsing: exit 2 only becomes a partial search
		// when there is something to keep.
		const verdict = classifyTextSearchRun(run, parsed.count);
		if (verdict.error) throw verdict.error;

		return {
			results: parsed.files.map(file => ({
				resource: URI.file(file.path),
				results: file.matches.map(match => ({
					range: { startLineNumber: match.line },
					preview: { text: match.text.trim() },
				})),
			})),
			limitHit: parsed.limitHit,
			incomplete: verdict.incomplete,
		};
	}

	async fileSearch(query: IFileQuery): Promise<ISearchComplete> {
		const folder = query.folderQueries[0]?.folder.fsPath || '.';
		const pattern = query.filePattern || '*';
		const maxResults = query.maxResults || 100;

		// `rg --files --glob=<pattern>` instead of `find -name <pattern>`.
		// `find -name` matches a BASENAME against a shell glob: it has no `**`
		// and never matches a `/` inside the pattern, so the patterns this tool
		// advertises (`**/*.ts`, `src/**/test_*.py`) returned NOTHING and the
		// tool answered "No files found". The argv vector also removes the shell
		// layer (the glob comes from the model) and gives the listing the same
		// exit-code semantics as the text search: exit 2 with paths is a PARTIAL
		// listing, not an empty one.
		//
		// ripgrep runs with `cwd` at the search root and no path argument, so it
		// prints root-relative paths and a relative glob (`src/**/*.py`) matches.
		// See `buildFileSearchArgs`.
		if (!fs.existsSync(folder)) {
			throw new SearchRunError('SEARCH_FAILED', `search root does not exist: ${folder}`);
		}

		const args = buildFileSearchArgs({
			pattern,
			explicitPath: query.explicitPath === true,
		});

		const run = this._runRipgrep(args, folder);
		const parsed = parseFileSearchOutput(run.stdout, maxResults);
		const verdict = classifyTextSearchRun(run, parsed.count);
		if (verdict.error) throw verdict.error;

		return {
			// ripgrep printed paths relative to `folder`; the tool reports absolute
			// ones so a follow-up read_file can use them verbatim.
			results: parsed.paths.map(p => ({ resource: URI.file(nodePath.resolve(folder, p)) })),
			limitHit: parsed.limitHit,
			incomplete: verdict.incomplete,
		};
	}

	/** One ripgrep run, with stdout/stderr retained even on a non-zero exit. */
	private _runRipgrep(args: string[], cwd?: string): IRipgrepRun {
		const proc = spawnSync(this._rgPath, args, {
			encoding: 'utf-8',
			timeout: RIPGREP_TIMEOUT_MS,
			maxBuffer: RIPGREP_MAX_BUFFER_BYTES,
			...(cwd ? { cwd } : {}),
		});

		const stdout = proc.stdout?.toString() || '';
		const stderr = proc.stderr?.toString() || '';
		const err = proc.error as (NodeJS.ErrnoException & { message: string }) | undefined;

		return {
			stdout,
			stderr,
			// `status` is null when the process was killed (timeout) or never ran.
			status: typeof proc.status === 'number' ? proc.status : null,
			errorCode: err?.code,
			errorMessage: err?.message,
			signal: proc.signal ?? undefined,
		};
	}
}
