/*---------------------------------------------------------------------------------------------
 *  search_files tool - Find files by glob pattern
 *  Injects: ISearchService
 *--------------------------------------------------------------------------------------------*/

import { URI } from 'vs/base/common/uri';
import { ISearchService, IFileQuery, QueryType } from 'vs/workbench/services/search/common/search';
import { appendPartialNote, isSearchRunError, truncationNote } from 'vs/workbench/services/search/common/ripgrepRun';
import { IToolResult } from 'vs/workbench/services/agent/common/agentModels';
import { AgentTool } from '../agentTools';

export class SearchFilesTool extends AgentTool {
	readonly name = 'search_files';
	readonly description = 'Find files matching a glob pattern. Returns a list of matching file paths.';
	readonly parameters = {
		type: 'object',
		properties: {
			pattern: {
				type: 'string',
				description: 'Glob pattern to match files (e.g. "**/*.ts", "src/**/test_*.py")',
			},
			path: {
				type: 'string',
				description: 'Directory to search in. Defaults to workspace root.',
			},
			max_results: {
				type: 'number',
				description: 'Maximum number of results. Default: 100.',
			},
		},
		required: ['pattern'],
	};

	constructor(
		private readonly _searchService: ISearchService,
		private readonly _workspaceRoot: URI,
	) {
		super();
	}

	async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<IToolResult> {
		const toolCallId = args._toolCallId as string || '';
		const pattern = args.pattern as string;
		const searchPath = args.path as string | undefined;
		const maxResults = (args.max_results as number) || 100;

		if (signal?.aborted) {
			return this.failure(toolCallId, 'Tool execution cancelled by user');
		}

		if (typeof pattern !== 'string' || pattern.trim().length === 0) {
			return this.failure(toolCallId, 'search_files needs a non-empty "pattern" (e.g. "**/*.ts").');
		}

		try {
			const folderUri = searchPath ? URI.file(searchPath) : this._workspaceRoot;

			const query: IFileQuery = {
				type: QueryType.File,
				folderQueries: [{ folder: folderUri }],
				filePattern: pattern,
				maxResults,
				// An explicit `path` is searched even when it is gitignored; the
				// default workspace root keeps ripgrep's ignore rules.
				explicitPath: !!searchPath,
			};

			const results = await this._searchService.fileSearch(query);
			const paths = results.results.map(r => r.resource.fsPath);

			// A partial listing (ripgrep exit 2) still has real paths: the model
			// must see them AND be told which directories could not be listed.
			const note = results.incomplete;
			// A page cut by max_results is not the whole answer either.
			const capNote = results.limitHit ? truncationNote(maxResults) : undefined;

			if (paths.length === 0) {
				const empty = `No files found matching pattern: ${pattern}`;
				return this.success(toolCallId, appendPartialNote(capNote ? `${empty}\n\n${capNote}` : empty, note));
			}

			const header = `Found ${paths.length} file(s) matching "${pattern}"`;
			const body = capNote ? `${header}\n${paths.join('\n')}\n\n${capNote}` : `${header}\n${paths.join('\n')}`;
			return this.success(toolCallId, appendPartialNote(body, note));
		} catch (err) {
			if (signal?.aborted) {
				return this.failure(toolCallId, 'Tool execution cancelled by user');
			}
			// A classified failure (missing rg, rejected glob, unusable run) is
			// already actionable; anything else keeps the old message shape.
			if (isSearchRunError(err)) {
				return this.failure(toolCallId, `File search failed: ${err.message}`);
			}
			return this.failure(toolCallId, `File search failed: ${(err as Error).message}`);
		}
	}
}
