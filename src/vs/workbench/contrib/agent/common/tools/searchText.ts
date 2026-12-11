/*---------------------------------------------------------------------------------------------
 *  search_text tool - Text pattern search using ISearchService (ripgrep backend)
 *  Injects: ISearchService
 *--------------------------------------------------------------------------------------------*/

import { URI } from 'vs/base/common/uri';
import { ISearchService, ITextQuery, QueryType } from 'vs/workbench/services/search/common/search';
import { appendPartialNote, isSearchRunError, truncationNote } from 'vs/workbench/services/search/common/ripgrepRun';
import { IToolResult } from 'vs/workbench/services/agent/common/agentModels';
import { AgentTool } from '../agentTools';

export class SearchTextTool extends AgentTool {
	readonly name = 'search_text';
	readonly description = 'Search for a text pattern (regex supported) across files in a directory. Returns matching lines with file paths and line numbers.';
	readonly parameters = {
		type: 'object',
		properties: {
			pattern: {
				type: 'string',
				description: 'The search pattern (regex supported)',
			},
			path: {
				type: 'string',
				description: 'Directory to search in. Defaults to workspace root.',
			},
			glob: {
				type: 'string',
				description: 'Glob pattern to filter files (e.g. "*.ts", "**/*.py")',
			},
			max_results: {
				type: 'number',
				description: 'Maximum number of results to return. Default: 50.',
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
		const glob = args.glob as string | undefined;
		const maxResults = (args.max_results as number) || 50;

		if (signal?.aborted) {
			return this.failure(toolCallId, 'Tool execution cancelled by user');
		}

		// Validate regex safety before passing to ripgrep
		try {
			new RegExp(pattern);
		} catch (regexErr) {
			return this.failure(toolCallId,
				`Invalid regex pattern: "${pattern}". ` +
				`Error: ${(regexErr as Error).message}. ` +
				`Tip: escape special chars like \\ . * + ? [ ] ( ) { } ^ $ | with backslash.`
			);
		}

		try {
			const folderUri = searchPath ? URI.file(searchPath) : this._workspaceRoot;

			const query: ITextQuery = {
				type: QueryType.Text,
				contentPattern: {
					pattern,
					isRegExp: true,
					// Case sensitivity and whole-word matching are ripgrep's defaults
					// (case-sensitive, substring). They used to be set here as
					// `false`/`false` although nothing carried them to the command, so
					// leaving them unset keeps the behaviour the tool always had.
				},
				folderQueries: [{ folder: folderUri }],
				maxResults,
			};

			if (glob) {
				query.includePattern = { [glob]: true };
			}

			const results = await this._searchService.textSearch(query);
			const lines: string[] = [];

			for (const result of results.results) {
				const filePath = result.resource.fsPath;
				for (const match of result.results || []) {
					const lineNum = (match as any).range?.startLineNumber || '?';
					const preview = (match as any).preview?.text?.trim() || '';
					lines.push(`${filePath}:${lineNum}: ${preview}`);
				}
			}

			// A partial search (ripgrep exit 2) still has real matches: the model
			// must see them AND be told which paths could not be searched. Saying
			// "No matches found" here would be a wrong conclusion, and showing the
			// matches without the note would hide the hole.
			const note = results.incomplete;
			// A page cut by max_results is not the whole answer either.
			const capNote = results.limitHit ? truncationNote(maxResults) : undefined;
			if (lines.length === 0) {
				const empty = `No matches found for pattern: ${pattern}`;
				return this.success(toolCallId, appendPartialNote(capNote ? `${empty}\n\n${capNote}` : empty, note));
			}

			const header = `Found ${lines.length} match(es) for "${pattern}"`;
			const body = capNote ? `${header}\n${lines.join('\n')}\n\n${capNote}` : `${header}\n${lines.join('\n')}`;
			return this.success(toolCallId, appendPartialNote(body, note));
		} catch (err) {
			if (signal?.aborted) {
				return this.failure(toolCallId, 'Tool execution cancelled by user');
			}
			// A classified failure (missing rg, rejected pattern, unusable run) is
			// already actionable; anything else keeps the old message shape.
			if (isSearchRunError(err)) {
				return this.failure(toolCallId, `Search failed: ${err.message}`);
			}
			return this.failure(toolCallId, `Search failed: ${(err as Error).message}`);
		}
	}
}
