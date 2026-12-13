/*---------------------------------------------------------------------------------------------
 *  Minimal ISearchService shim
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../../base/common/uri';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation';

export const ISearchService = createDecorator<ISearchService>('searchService');

export const enum QueryType {
	File = 1,
	Text = 2,
}

export interface IFolderQuery {
	folder: URI;
}

export interface IPatternInfo {
	pattern: string;
	isRegExp?: boolean;
	isCaseSensitive?: boolean;
	isWordMatch?: boolean;
}

export interface ITextQuery {
	type: QueryType.Text;
	contentPattern: IPatternInfo;
	folderQueries: IFolderQuery[];
	maxResults?: number;
	includePattern?: Record<string, boolean>;
}

export interface IFileQuery {
	type: QueryType.File;
	folderQueries: IFolderQuery[];
	filePattern?: string;
	maxResults?: number;
	/**
	 * True when the caller named the folder explicitly (the tool's `path`
	 * argument) rather than defaulting to the workspace root. An explicit target
	 * is searched even when it is gitignored — see `buildFileSearchArgs`.
	 */
	explicitPath?: boolean;
}

export interface IFileMatch {
	resource: URI;
	results?: Array<{ range?: { startLineNumber: number }; preview?: { text: string } }>;
}

export interface ISearchComplete {
	results: IFileMatch[];
	limitHit?: boolean;
	/**
	 * Diagnostics of a PARTIAL search: the results are real but do not cover
	 * every path (ripgrep exit 2 — an unreadable directory, a path that does not
	 * exist). A consumer that shows results to a model must say so, because the
	 * model cannot otherwise tell "the text is absent" from "I could not look".
	 */
	incomplete?: string;
}

export interface ISearchService {
	readonly _serviceBrand: undefined;
	textSearch(query: ITextQuery): Promise<ISearchComplete>;
	fileSearch(query: IFileQuery): Promise<ISearchComplete>;
}
