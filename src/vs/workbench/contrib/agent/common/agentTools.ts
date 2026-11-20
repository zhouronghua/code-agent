/*---------------------------------------------------------------------------------------------
 *  Agent Tool System - Abstract base class + registry
 *--------------------------------------------------------------------------------------------*/

import { IAgentConfig, IToolResult, IToolSchema } from 'vs/workbench/services/agent/common/agentModels';

export abstract class AgentTool {
	abstract readonly name: string;
	abstract readonly description: string;
	abstract readonly parameters: Record<string, unknown>;

	/**
	 * Other names this same tool answers to.
	 *
	 * Models are not consistent about what they call a tool: the shell tool is
	 * registered as `run_terminal`, but the task logs show the model asking for
	 * `terminal` or `terminal_command` instead (17 of the 18 `unknown-tool`
	 * signals in the 14-day window, e.g. task_1794965765738_uxmtaw step 314).
	 * Those calls carry this tool's own schema (`{"command": ...}`), so the
	 * intent is not guessed — it is the same tool under a familiar name. A
	 * declared name resolves in `ToolRegistry.get()` without being emitted as a
	 * second schema, so the prompt (and its token cost) is unchanged.
	 *
	 * Empty by default: a tool that does not declare foreign names resolves
	 * exactly as before.
	 */
	readonly aliases: readonly string[] = [];

	abstract execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<IToolResult>;

	/**
	 * Optional tool-declared execution budget (ms) for a single call.
	 *
	 * `AgentLoop` races every tool call against the generic `step_timeout`. A tool
	 * whose whole purpose is waiting (poll) declares its own budget here, so that
	 * generic timeout stays the outer bound instead of becoming a hard cap that
	 * kills the tool mid-wait. Returning `undefined` keeps the default behaviour;
	 * an explicit `timeout` argument always wins over this.
	 */
	timeoutFor(_args: Record<string, unknown>, _config: IAgentConfig): number | undefined {
		return undefined;
	}

	toSchema(): IToolSchema {
		return {
			type: 'function',
			function: {
				name: this.name,
				description: this.description,
				parameters: this.parameters,
			},
		};
	}

	protected success(toolCallId: string, output: string): IToolResult {
		return { toolCallId, success: true, output };
	}

	protected failure(toolCallId: string, error: string): IToolResult {
		return { toolCallId, success: false, output: '', error };
	}
}

export class ToolRegistry {
	private readonly _tools = new Map<string, AgentTool>();
	private readonly _aliases = new Map<string, string>();

	register(tool: AgentTool): void {
		this._tools.set(tool.name, tool);
	}

	/**
	 * Register an alias name that maps to an existing tool.
	 * Useful for compatibility with tool names from other agent frameworks
	 * (e.g. search_content → search_text).
	 */
	registerAlias(alias: string, targetName: string): void {
		if (!this._tools.has(targetName)) {
			throw new Error(`Cannot alias "${alias}" to non-existent tool "${targetName}"`);
		}
		this._aliases.set(alias, targetName);
	}

	/**
	 * Replace every registered tool through `fn` (aliases keep working, because
	 * an alias resolves to the entry stored here).
	 *
	 * Used by the tool-mock layer (`agentToolMock.ts`) to interpose record /
	 * replay in front of a chosen subset of tools without touching the agent
	 * loop or the individual tool implementations.
	 */
	decorate(fn: (tool: AgentTool) => AgentTool): void {
		for (const [name, tool] of this._tools) {
			const next = fn(tool);
			if (next !== tool) this._tools.set(name, next);
		}
	}

	get(name: string): AgentTool | undefined {
		// Check direct name first, then alias
		const tool = this._tools.get(name);
		if (tool) { return tool; }
		const targetName = this._aliases.get(name);
		if (targetName) {
			const aliased = this._tools.get(targetName);
			if (aliased) { return aliased; }
		}
		// Then the names each tool declares for itself (see AgentTool.aliases).
		// Only `get()` honours them: `has()` stays truthful about what is
		// actually registered, so an MCP server that really exposes a tool named
		// `terminal` still registers and wins by direct lookup above.
		for (const candidate of this._tools.values()) {
			if (candidate.aliases.includes(name)) { return candidate; }
		}
		return undefined;
	}

	has(name: string): boolean {
		return this._tools.has(name) || this._aliases.has(name);
	}

	listNames(): string[] {
		return [...this._tools.keys()];
	}

	listSchemas(): IToolSchema[] {
		// Emit schemas for registered tools AND aliases so LLMs learn both names
		const schemas: IToolSchema[] = [];
		for (const tool of this._tools.values()) {
			schemas.push(tool.toSchema());
		}
		for (const [alias, targetName] of this._aliases) {
			const target = this._tools.get(targetName);
			if (target) {
				const original = target.toSchema();
				schemas.push({
					type: 'function',
					function: {
						name: alias,
						description: original.function.description,
						parameters: original.function.parameters,
					},
				});
			}
		}
		return schemas;
	}

	getReadOnlySchemas(): IToolSchema[] {
		const readOnlyTools = ['read_file', 'list_directory', 'search_text', 'search_files', 'search_content'];
		const schemas: IToolSchema[] = [];
		for (const tool of this._tools.values()) {
			if (readOnlyTools.includes(tool.name)) {
				schemas.push(tool.toSchema());
			}
		}
		for (const [alias, targetName] of this._aliases) {
			if (readOnlyTools.includes(alias)) {
				const target = this._tools.get(targetName);
				if (target) {
					const original = target.toSchema();
					schemas.push({
						type: 'function',
						function: {
							name: alias,
							description: original.function.description,
							parameters: original.function.parameters,
						},
					});
				}
			}
		}
		return schemas;
	}
}
