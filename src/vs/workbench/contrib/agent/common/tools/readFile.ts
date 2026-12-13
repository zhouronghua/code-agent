/*---------------------------------------------------------------------------------------------
 *  read_file tool - Read file contents with optional offset/limit
 *  Injects: IFileService
 *--------------------------------------------------------------------------------------------*/

import { URI } from 'vs/base/common/uri';
import { IFileService } from 'vs/platform/files/common/files';
import { IToolResult } from 'vs/workbench/services/agent/common/agentModels';
import { AgentTool } from '../agentTools';
import { selectFileLines } from './fileToolContracts';

export class ReadFileTool extends AgentTool {
	readonly name = 'read_file';
	readonly description = 'Read the contents of a file. Returns numbered lines. Use offset and limit for large files.';
	readonly parameters = {
		type: 'object',
		properties: {
			path: {
				type: 'string',
				description: 'Absolute path to the file to read',
			},
			offset: {
				type: 'number',
				description: 'Line number to start reading from (1-based). Omit to read from the beginning.',
			},
			limit: {
				type: 'number',
				description: 'Maximum number of lines to read. Omit to read the entire file.',
			},
		},
		required: ['path'],
	};

	constructor(private readonly _fileService: IFileService) {
		super();
	}

	async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<IToolResult> {
		const toolCallId = args._toolCallId as string || '';
		const path = args.path as string;
		const offset = (args.offset as number) || 1;
		const limit = args.limit as number | undefined;

		if (signal?.aborted) {
			return this.failure(toolCallId, 'Tool execution cancelled by user');
		}

		try {
			const uri = URI.file(path);
			const content = await this._fileService.readFile(uri);
			const text = content.value.toString();
			// Line math lives in `fileToolContracts.ts`: a file ending in a newline
			// has N lines, not N+1, and an offset past EOF is explained instead of
			// returning a silent empty page.
			const selection = selectFileLines(text, offset, limit);

			const numbered = selection.lines
				.map((line, i) => `${String(selection.startLine + i).padStart(6)}|${line}`)
				.join('\n');

			const header = selection.lines.length > 0
				? `File: ${path} (${selection.totalLines} lines total, showing ${selection.startLine}-${selection.endLine})`
				: `File: ${path} (${selection.totalLines} lines total)`;
			const body = selection.lines.length > 0 ? `${header}\n${numbered}` : `${header}\n${selection.note || ''}`;
			return this.success(toolCallId, body);
		} catch (err) {
			return this.failure(toolCallId, `Failed to read file ${path}: ${(err as Error).message}`);
		}
	}
}
