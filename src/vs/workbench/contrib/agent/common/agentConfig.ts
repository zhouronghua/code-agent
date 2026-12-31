/*---------------------------------------------------------------------------------------------
 *  Agent Configuration - YAML + JSON config with models.json support
 *  
 *  Resolution order:
 *    1. CLI flags (--profile, --model, etc.)
 *    2. Environment variables (OPENAI_API_KEY, LLM_MODEL, etc.)
 *    3. Project config.yaml / config.json (in CWD)
 *    4. Global ~/.agents/config.yaml / config.json (legacy ~/.agent and
 *       ~/.codeagent are still read, and migrated on first start)
 *    5. models.json (CodeBuddy-compatible, ~/.agents/models.json or ~/.codebuddy/models.json)
 *    6. models.bundled.json shipped next to the CLI bundle by the portable build —
 *       a zero-config default so a freshly copied binary runs without any setup
 *    7. Built-in defaults
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { IAgentConfig, DEFAULT_AGENT_CONFIG } from 'vs/workbench/services/agent/common/agentModels';
import { agentHomeDirs, agentHomeFileCandidates } from './agentHome';
import { defaultWorkspaceRoot } from './agentWorkspace';
import { BUNDLED_MODELS_FILE, bundledAssetPath } from './bundledAssets';

/**
 * Remove a trailing YAML comment from a scalar value.
 *
 * A `#` starts a comment only at the start of the value or after whitespace, and
 * never inside quotes — so `base_url: http://host/#frag` and `secret_key: "sk-#1"`
 * survive, while `enabled: true  # on by default` does not keep the comment.
 *
 * The hand-written section parsers (`tracing:`, `self_update:`) rely on this: the
 * config file is documented in place, and feeding
 * `"https://cloud.langfuse.com   # 自建部署改成对应地址"` to a consumer fails.
 */
export function stripYamlComment(value: string): string {
	let quote = '';
	for (let i = 0; i < value.length; i++) {
		const ch = value[i];
		if (quote) {
			if (ch === quote) quote = '';
			continue;
		}
		if (ch === '"' || ch === "'") { quote = ch; continue; }
		if (ch === '#' && (i === 0 || /\s/.test(value[i - 1]))) {
			return value.slice(0, i);
		}
	}
	return value;
}

/** Parse a `key: value` scalar the way these config files are written by hand. */
export function parseScalarValue(raw: string): string {
	return stripYamlComment(raw).trim().replace(/^["']|["']$/g, '');
}

interface ConfigProfile {
	provider: string;
	model: string;
	api_key: string;
	api_base?: string;
	temperature?: number;
	top_k?: number;
	max_input_tokens?: number;
	max_output_tokens?: number;
	supports_reasoning?: boolean;
	thinking?: { type: string; budget_tokens?: number };
}

/**
 * Model routing configuration — maps scenarios to specific models so the agent
 * can automatically pick and switch models within a session based on the prompt.
 *
 * config.yaml:
 *   model_routing:
 *     enabled: true
 *     default: glm-5.3-flash
 *     scenarios:
 *       reasoning: glm-5.3
 *       vision: glm-5.3-flash
 *       fast: glm-5.3-flash
 */
export interface ModelRoutingConfig {
	enabled: boolean;
	defaultModel?: string;
	/**
	 * 保底模型 (guaranteed fallback). When the scenario/default model selected
	 * for a prompt times out (API access timeout), the agent automatically
	 * switches to this model and retries. Resolved from
	 * `model_routing.fallback` (a models.json id / profile name).
	 */
	fallbackModel?: string;
	/**
	 * How often the background probe re-checks the primary/scenario model while
	 * the agent runs on the 保底 model (ms). Resolved from
	 * `model_routing.fallback_probe_interval_s` (seconds). Undefined = built-in
	 * schedule (30s, backing off to 120s).
	 */
	probeIntervalMs?: number;
	scenarios?: Record<string, string>;
}

interface McpServerConfig {
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	url?: string;
	type?: string;
	headers?: Record<string, string>;
	/** Optional allowlist of MCP tool names to expose from this server. */
	tools?: string[];
}

interface ConfigFile {
	active_profile?: string;
	profiles?: Record<string, ConfigProfile>;
	agent?: {
		max_steps?: number;
		max_context_tokens?: number;
		temperature?: number;
		top_k?: number;
		step_timeout?: number;
		task_timeout?: number;
		poll_max_total_minutes?: number;
		todo_reminder_interval?: number;
		todo_reminder_max_chars?: number;
	};
	skills?: string[];
	rules?: string[];
	mcp_servers?: Record<string, McpServerConfig>;
	model_routing?: {
		enabled?: boolean;
		default?: string;
		fallback?: string;
		fallback_probe_interval_s?: number;
		scenarios?: Record<string, string>;
	};
	workspace?: {
		enabled?: boolean;
		mode?: string;
		root_dir?: string;
		carry_dirty?: boolean;
		keep?: boolean;
	};
	multi_agent?: {
		enabled?: boolean;
		agents?: number;
		max_review_rounds?: number;
		auto_route?: boolean;
		decompose?: boolean;
		max_works?: number;
		isolation?: {
			mode?: string;
			root_dir?: string;
			container_image?: string;
			python_path?: string;
			preload_libs?: string[];
			library_paths?: string[];
			env?: Record<string, string>;
		};
	};
}

/**
 * Resolved per-run workspace configuration (config.yaml `workspace:`).
 *
 * Every run that may modify code gets its own clone of the current repo, so
 * several agents (or several runs) on the same repo never share a working
 * tree, index or build output. See agentWorkspace.ts.
 */
export interface WorkspaceConfig {
	/** Create a workspace per run (default true; `--no-workspace` turns it off). */
	enabled: boolean;
	/** `clone` (default) | `worktree` | `off`. */
	mode: 'clone' | 'worktree' | 'off';
	/** Root dir holding the per-run workspaces (default ~/.agents/workspaces/<repo>-<hash>). */
	rootDir: string;
	/** Carry the base repo's uncommitted changes into the workspace (default true). */
	carryDirty: boolean;
	/** Keep the workspace after the run (default true). */
	keep: boolean;
}

/** Resolved multi-agent workflow configuration (config.yaml `multi_agent:`). */
export interface MultiAgentConfig {
	enabled: boolean;
	/** Number of isolated agent slots (default 3). */
	agents: number;
	/**
	 * Max review rounds per work before it is marked rejected (default 5).
	 *
	 * Five is the maker-checker cap: after five FAIL → fix → re-check rounds
	 * without new information the loop stops and reports instead of spinning.
	 */
	maxReviewRounds: number;
	/**
	 * Route simple / single-point prompts to the single-agent loop (default off).
	 *
	 * The practice write-up is explicit: a simple problem is better served by
	 * ONE agent, and only long / cross-domain / cross-repo tasks need the
	 * 一拖 N workflow. Off by default so the current "multi-agent for every
	 * prompt" behaviour is unchanged; turn it on to get the routing rule.
	 */
	autoRoute: boolean;
	/**
	 * Let the orchestrator split one task into sub-tasks before dispatching
	 * (一拖 N, default off). One extra LLM call; falls back to a single work
	 * item when the split cannot be parsed.
	 */
	decompose: boolean;
	/** Max sub-tasks the decomposition may produce (default 3). */
	maxWorks: number;
	isolation: {
		mode: 'worktree' | 'copy' | 'dir' | 'container';
		rootDir: string;
		containerImage?: string;
		pythonPath?: string;
		preloadLibs: string[];
		libraryPaths: string[];
		env: Record<string, string>;
	};
}

// CodeBuddy-compatible models.json entry
export interface ModelEntry {
	id: string;
	name?: string;
	/**
	 * API protocol of the endpoint, NOT the model family: `anthropic` means the
	 * Messages API (`/v1/messages`), `ollama` means `/api/chat`, and anything
	 * else (`openai`, `enflameapi`, `custom`, …) means an OpenAI-compatible
	 * `/chat/completions`. Ignoring this field is what silently routed the
	 * Claude entries through the OpenAI provider and produced a 404.
	 */
	vendor?: string;
	apiKey: string;
	/** Full endpoint URL, e.g. `https://host/v1/chat/completions`. */
	url: string;
	/** Optional explicit base URL; takes precedence over `url`. */
	baseUrl?: string;
	/** Optional real model name to send; defaults to `id`. */
	model?: string;
	maxInputTokens: number;
	maxOutputTokens: number;
	supportsToolCall?: boolean;
	supportsImages?: boolean;
	supportsReasoning?: boolean;
	thinking?: { type: string; budget_tokens?: number };
	maxTokens?: number;
}

interface ModelsFile {
	models: ModelEntry[];
	availableModels?: string[];
}

function parseYaml(text: string): ConfigFile {
	const result: ConfigFile = {};
	const lines = text.split('\n');
	let currentSection = '';
	let currentProfile = '';
	let inList = false;
	let listKey = '';
	let inRoutingScenarios = false;
	let inMcpTools = false;
	let inMultiAgentIsolation = false;
	let multiAgentListKey = '';

	for (const line of lines) {
		const trimmed = line.trimEnd();
		if (!trimmed || trimmed.trimStart().startsWith('#')) continue;

		const indent = line.length - line.trimStart().length;

		if (indent === 0 && trimmed.endsWith(':')) {
			currentSection = trimmed.slice(0, -1);
			currentProfile = '';
			inList = false;
			if (currentSection === 'profiles') result.profiles = result.profiles || {};
			if (currentSection === 'agent') result.agent = result.agent || {};
			if (currentSection === 'model_routing') result.model_routing = result.model_routing || {};
			if (currentSection === 'multi_agent') result.multi_agent = result.multi_agent || {};
			if (currentSection === 'workspace') result.workspace = result.workspace || {};
			continue;
		}

		if (indent === 0 && trimmed.includes(':')) {
			const [key, ...rest] = trimmed.split(':');
			const val = rest.join(':').trim();
			if (key.trim() === 'active_profile') result.active_profile = val;
			continue;
		}

		if (currentSection === 'profiles' && indent === 2 && trimmed.endsWith(':')) {
			currentProfile = trimmed.slice(0, -1).trim();
			result.profiles![currentProfile] = { provider: '', model: '', api_key: '' };
			continue;
		}

		if (currentSection === 'profiles' && indent === 4 && currentProfile) {
			const [key, ...rest] = trimmed.split(':');
			const val = rest.join(':').trim();
			const k = key.trim();
			const profile = result.profiles![currentProfile];
			if (k === 'provider') profile.provider = val;
			else if (k === 'model') profile.model = val;
			else if (k === 'api_key') profile.api_key = val.replace(/^["']|["']$/g, '');
			else if (k === 'api_base') profile.api_base = val;
			else if (k === 'temperature') profile.temperature = parseFloat(val);
			else if (k === 'top_k') profile.top_k = parseInt(val, 10);
			else if (k === 'max_input_tokens') profile.max_input_tokens = parseInt(val, 10);
			else if (k === 'max_output_tokens') profile.max_output_tokens = parseInt(val, 10);
			continue;
		}

		if (currentSection === 'agent' && indent === 2) {
			const [key, ...rest] = trimmed.split(':');
			const val = rest.join(':').trim();
			const k = key.trim();
			if (!result.agent) result.agent = {};
			if (k === 'max_steps') result.agent.max_steps = parseInt(val, 10);
			else if (k === 'max_context_tokens') result.agent.max_context_tokens = parseInt(val, 10);
			else if (k === 'temperature') result.agent.temperature = parseFloat(val);
			else if (k === 'top_k') result.agent.top_k = parseInt(val, 10);
			else if (k === 'step_timeout') result.agent.step_timeout = parseInt(val, 10);
			else if (k === 'task_timeout') result.agent.task_timeout = parseInt(val, 10);
			else if (k === 'poll_max_total_minutes') result.agent.poll_max_total_minutes = parseInt(val, 10);
			continue;
		}

		if (currentSection === 'model_routing') {
			if (!result.model_routing) result.model_routing = {};
			if (indent === 2 && trimmed.endsWith(':')) {
				const subKey = trimmed.slice(0, -1).trim();
				inRoutingScenarios = subKey === 'scenarios';
				if (inRoutingScenarios) result.model_routing.scenarios = result.model_routing.scenarios || {};
				continue;
			}
			if (indent === 2) {
				const [key, ...rest] = trimmed.split(':');
				const val = rest.join(':').trim();
				const k = key.trim();
				if (k === 'enabled') result.model_routing.enabled = val === 'true' || val === '1' || val === 'yes';
				else if (k === 'default') result.model_routing.default = val;
				else if (k === 'fallback') result.model_routing.fallback = val;
				else if (k === 'fallback_probe_interval_s') result.model_routing.fallback_probe_interval_s = parseFloat(val);
				continue;
			}
			if (indent === 4 && inRoutingScenarios) {
				const [key, ...rest] = trimmed.split(':');
				const val = rest.join(':').trim();
				if (result.model_routing.scenarios) {
					result.model_routing.scenarios[key.trim()] = val;
				}
				continue;
			}
		}

		if (currentSection === 'workspace' && indent === 2) {
			if (!result.workspace) result.workspace = {};
			const [key, ...rest] = trimmed.split(':');
			const val = rest.join(':').trim();
			const k = key.trim();
			if (k === 'enabled') result.workspace.enabled = val === 'true' || val === '1' || val === 'yes';
			else if (k === 'mode') result.workspace.mode = val;
			else if (k === 'root_dir') result.workspace.root_dir = val;
			else if (k === 'carry_dirty') result.workspace.carry_dirty = val === 'true' || val === '1' || val === 'yes';
			else if (k === 'keep') result.workspace.keep = val === 'true' || val === '1' || val === 'yes';
			continue;
		}

		if (currentSection === 'multi_agent') {
			if (!result.multi_agent) result.multi_agent = {};
			if (indent === 2 && trimmed.endsWith(':')) {
				const subKey = trimmed.slice(0, -1).trim();
				inMultiAgentIsolation = subKey === 'isolation';
				if (inMultiAgentIsolation) result.multi_agent.isolation = result.multi_agent.isolation || {};
				continue;
			}
			if (indent === 2) {
				const [key, ...rest] = trimmed.split(':');
				const val = rest.join(':').trim();
				const k = key.trim();
				if (k === 'enabled') result.multi_agent.enabled = val === 'true' || val === '1' || val === 'yes';
				else if (k === 'agents') result.multi_agent.agents = parseInt(val, 10);
				else if (k === 'max_review_rounds') result.multi_agent.max_review_rounds = parseInt(val, 10);
				else if (k === 'auto_route') result.multi_agent.auto_route = val === 'true' || val === '1' || val === 'yes';
				else if (k === 'decompose') result.multi_agent.decompose = val === 'true' || val === '1' || val === 'yes';
				else if (k === 'max_works') result.multi_agent.max_works = parseInt(val, 10);
				continue;
			}
			if (indent === 4 && inMultiAgentIsolation) {
				const iso = result.multi_agent.isolation!;
				if (trimmed.endsWith(':')) {
					const subKey = trimmed.slice(0, -1).trim();
					multiAgentListKey = subKey;
					if (subKey === 'preload_libs') iso.preload_libs = iso.preload_libs || [];
					else if (subKey === 'library_paths') iso.library_paths = iso.library_paths || [];
					else if (subKey === 'env') iso.env = iso.env || {};
					continue;
				}
				const [key, ...rest] = trimmed.split(':');
				const val = rest.join(':').trim();
				const k = key.trim();
				if (k === 'mode') iso.mode = val;
				else if (k === 'root_dir') iso.root_dir = val;
				else if (k === 'container_image') iso.container_image = val;
				else if (k === 'python_path') iso.python_path = val;
				continue;
			}
			if (indent === 6 && inMultiAgentIsolation) {
				const iso = result.multi_agent.isolation!;
				if (trimmed.trimStart().startsWith('- ')) {
					const val = trimmed.trimStart().slice(2).trim();
					if (multiAgentListKey === 'preload_libs') {
						if (!iso.preload_libs) iso.preload_libs = [];
						iso.preload_libs.push(val);
					} else if (multiAgentListKey === 'library_paths') {
						if (!iso.library_paths) iso.library_paths = [];
						iso.library_paths.push(val);
					}
					continue;
				}
				if (multiAgentListKey === 'env') {
					const [key, ...rest] = trimmed.split(':');
					const val = rest.join(':').trim();
					if (!iso.env) iso.env = {};
					iso.env[key.trim()] = val;
				}
				continue;
			}
		}

		if (currentSection === 'mcp_servers' && indent === 2 && trimmed.endsWith(':')) {
			currentProfile = trimmed.slice(0, -1).trim();
			if (!result.mcp_servers) result.mcp_servers = {};
			result.mcp_servers[currentProfile] = {};
			continue;
		}

		if (currentSection === 'mcp_servers' && indent === 4 && currentProfile) {
			const [key, ...rest] = trimmed.split(':');
			const val = rest.join(':').trim();
			const k = key.trim();
			const srv = result.mcp_servers![currentProfile];
			inMcpTools = (k === 'tools');
			if (k === 'command') srv.command = val;
			else if (k === 'url') srv.url = val;
			else if (k === 'type') srv.type = val;
			else if (k === 'headers') {
				if (!srv.headers) srv.headers = {};
				// headers section starts
			}
			else if (k === 'tools') {
				if (!srv.tools) srv.tools = [];
				// tools allowlist starts
			}
			else if (k === 'args') {
				// single-line shorthand: args: --port 8080
				if (val) srv.args = val.split(/\s+/);
			}
			continue;
		}

		if (currentSection === 'mcp_servers' && indent === 6 && currentProfile) {
			const srv = result.mcp_servers?.[currentProfile];
			if (srv && inMcpTools && trimmed.trimStart().startsWith('- ')) {
				// tools allowlist item
				if (!srv.tools) srv.tools = [];
				srv.tools.push(trimmed.trimStart().slice(2).trim());
			} else if (srv && trimmed.trimStart().startsWith('- ')) {
				// args list item
				const val = trimmed.trimStart().slice(2).trim();
				if (!srv.args) srv.args = [];
				srv.args.push(val);
			} else if (srv && srv.headers !== undefined) {
				// headers key-value pair
				const [key, ...rest] = trimmed.split(':');
				const val = rest.join(':').trim();
				srv.headers[key.trim()] = val;
			}
			continue;
		}

		if (currentSection === 'mcp_servers' && indent === 6 && trimmed.trimStart().startsWith('- ')) {
			const val = trimmed.trimStart().slice(2).trim();
			const srv = result.mcp_servers?.[currentProfile];
			if (srv) {
				if (!srv.args) srv.args = [];
				srv.args.push(val);
			}
			continue;
		}

		if ((currentSection === 'skills' || currentSection === 'rules') && trimmed.trimStart().startsWith('- ')) {
			const val = trimmed.trimStart().slice(2).trim();
			if (!result[currentSection as 'skills' | 'rules']) {
				(result as any)[currentSection] = [];
			}
			(result as any)[currentSection].push(val);
			continue;
		}
	}

	return result;
}

function findConfigFile(): string | undefined {
	const candidates = [
		path.join(process.cwd(), 'config.yaml'),
		path.join(process.cwd(), 'config.json'),
		...agentHomeFileCandidates('config.yaml'),
		...agentHomeFileCandidates('config.json'),
	];
	return candidates.find(p => fs.existsSync(p));
}

function findModelsJson(): string | undefined {
	const candidates = [
		path.join(process.cwd(), 'models.json'),
		...agentHomeFileCandidates('models.json'),
		path.join(os.homedir(), '.codebuddy', 'models.json'),  // shared compat
		// LAST: the portable binary's own model definition. Everything above is a
		// real user choice and must keep winning; this entry only exists so a
		// binary copied onto a bare machine works without creating any file.
		bundledAssetPath(BUNDLED_MODELS_FILE),
	];
	return candidates.find((p): p is string => !!p && fs.existsSync(p));
}

/**
 * Map a models.json `vendor` to a code-agent provider.
 *
 * `vendor` describes the API protocol, not the model family, so `anthropic`
 * must select the Messages-API provider. Everything unknown falls back to the
 * OpenAI-compatible provider, which is what all the enflameapi entries use.
 */
export function providerForVendor(vendor: string | undefined): string {
	const v = (vendor || '').trim().toLowerCase();
	if (v === 'anthropic' || v === 'claude') return 'anthropic';
	if (v === 'ollama') return 'ollama';
	return 'openai';
}

/**
 * Derive the provider base URL from a models.json entry.
 *
 * `url` in a CodeBuddy-style file is the FULL endpoint, but every provider
 * appends its own path (`/chat/completions`, `/v1/messages`, `/api/chat`), so
 * the endpoint suffix has to be stripped first. Missing this is exactly what
 * broke the Claude entries: `https://host/v1/messages` was kept verbatim and
 * the OpenAI provider appended `/chat/completions` to it, giving
 * `https://host/v1/messages/chat/completions` → `404 page not found`.
 */
export function apiBaseFor(entry: Pick<ModelEntry, 'url' | 'baseUrl'>): string {
	const raw = (entry.baseUrl || entry.url || '').trim();
	return raw
		.replace(/\/chat\/completions\/?$/, '')
		.replace(/\/v1\/messages\/?$/, '')
		.replace(/\/messages\/?$/, '')
		.replace(/\/api\/chat\/?$/, '')
		.replace(/\/+$/, '');
}

/** Convert a models.json ModelEntry to a ConfigProfile */
export function modelEntryToProfile(entry: ModelEntry): ConfigProfile {
	return {
		provider: providerForVendor(entry.vendor),
		// `model` is the name the API expects; `id` is only the local profile key
		// (it may carry a vendor prefix such as `anthropic/claude-opus-4-8`).
		model: entry.model || entry.id,
		api_key: entry.apiKey,
		api_base: apiBaseFor(entry) || undefined,
		max_input_tokens: entry.maxInputTokens,
		max_output_tokens: entry.maxOutputTokens || entry.maxTokens,
		supports_reasoning: entry.supportsReasoning,
		thinking: entry.thinking,
	};
}

/**
 * Load models from a CodeBuddy-compatible models.json file.
 *
 * Returns the file it actually used so the caller can tell a user config apart
 * from the file the portable build ships (`models.bundled.json`) — the CLI
 * prints a one-line notice only for the latter.
 */
function loadModelsJson(): { profiles: Record<string, ConfigProfile>; filePath: string } | undefined {
	const modelsPath = findModelsJson();
	if (!modelsPath) return undefined;

	try {
		const raw = fs.readFileSync(modelsPath, 'utf-8');
		const data: ModelsFile = JSON.parse(raw);
		const profiles: Record<string, ConfigProfile> = {};
		for (const entry of data.models) {
			profiles[entry.id] = modelEntryToProfile(entry);
		}
		return { profiles, filePath: modelsPath };
	} catch {
		return undefined;
	}
}

function resolveHomePath(p: string): string {
	if (p.startsWith('~/') || p.startsWith('~\\')) {
		return path.join(os.homedir(), p.slice(2));
	}
	return path.resolve(p);
}

export interface McpServerEntry {
	name: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	url?: string;
	type?: string;
	headers?: Record<string, string>;
	/** Optional allowlist of MCP tool names to expose from this server. */
	tools?: string[];
}

export interface ResolvedConfig {
	agentConfig: IAgentConfig;
	skillsDirs: string[];
	rulesDirs: string[];
	profileName: string;
	configFilePath?: string;
	/** models.json actually used (user file, or the portable build's bundled default). */
	modelsFilePath?: string;
	/**
	 * True when no user config supplies models and the run falls back to the
	 * `models.bundled.json` shipped with the portable binary. The CLI prints a
	 * one-line notice in that case so "it just works" is not magic.
	 */
	bundledDefaultsInUse: boolean;
	mcpServers: McpServerEntry[];
	/** All available model configs keyed by model id / profile name — used for model routing. */
	profiles: Record<string, IAgentConfig>;
	/** Scenario → model routing configuration. */
	modelRouting: ModelRoutingConfig;
	/** Multi-agent workflow configuration (config.yaml `multi_agent:`). */
	multiAgent: MultiAgentConfig;
	/** Per-run workspace configuration (config.yaml `workspace:`). */
	workspace: WorkspaceConfig;
	/**
	 * Whether the profile was explicitly pinned on the command line (--profile).
	 * Only then is model routing disabled, so the agent never switches to another
	 * model at runtime. Without a --profile flag, auto model selection stays
	 * enabled even when config.yaml sets active_profile or AGENT_PROFILE is set.
	 */
	profileExplicit: boolean;
}

/** Build a full IAgentConfig from a single profile (no env LLM_MODEL/provider override). */
function profileToAgentConfig(profile: ConfigProfile, agent: ConfigFile['agent']): IAgentConfig {
	const budgets = normalizeTokenBudgets(
		profile.max_input_tokens || agent?.max_context_tokens || DEFAULT_AGENT_CONFIG.maxContextTokens,
		profile.max_output_tokens || DEFAULT_AGENT_CONFIG.maxOutputTokens,
	);
	return {
		...DEFAULT_AGENT_CONFIG,
		provider: (profile.provider || DEFAULT_AGENT_CONFIG.provider) as IAgentConfig['provider'],
		model: profile.model || DEFAULT_AGENT_CONFIG.model,
		apiKey: profile.api_key || process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || '',
		apiBase: profile.api_base || undefined,
		supportsReasoning: profile.supports_reasoning,
		thinking: profile.thinking,
		maxSteps: agent?.max_steps || DEFAULT_AGENT_CONFIG.maxSteps,
		maxContextTokens: budgets.maxContextTokens,
		maxOutputTokens: budgets.maxOutputTokens,
		temperature: profile.temperature ?? agent?.temperature ?? DEFAULT_AGENT_CONFIG.temperature,
		topK: profile.top_k ?? agent?.top_k ?? DEFAULT_AGENT_CONFIG.topK,
		stepTimeout: agent?.step_timeout || DEFAULT_AGENT_CONFIG.stepTimeout,
		taskTimeout: agent?.task_timeout || DEFAULT_AGENT_CONFIG.taskTimeout,
		pollMaxTotalMs: minutesToMs(agent?.poll_max_total_minutes, DEFAULT_AGENT_CONFIG.pollMaxTotalMs),
		// Left undefined when config.yaml stays silent: AgentLoop then applies
		// DEFAULT_TODO_REMINDER_CONFIG. The default lives in the reminder module so
		// there is exactly one place to change it.
		todoReminderInterval: agent?.todo_reminder_interval,
		todoReminderMaxChars: agent?.todo_reminder_max_chars,
	};
}

/**
 * `poll_max_total_minutes: N` -> ms. Missing/<=0 keeps the built-in default, so an
 * older config.yaml keeps working and 0 cannot mean "no limit" by accident.
 */
function minutesToMs(minutes: number | undefined, fallback: number): number {
	if (!minutes || minutes <= 0) return fallback;
	return minutes * 60_000;
}

/** Minimum token budget that must remain available for input after reserving the completion budget. */
const MIN_INPUT_BUDGET = 4096;

/**
 * Where skills/rules live when config.yaml does not say.
 *
 * Derived from the agent home (`agentHomeDirs()`) instead of hard-coded `~/...`
 * literals so the resolution follows the home exactly: `~/.agents` (current,
 * mainstream plural layout) first, then the legacy `~/.agent` / `~/.codeagent`,
 * and an `AGENT_HOME` override without leaking the real user home. `~/.cursor`
 * stays supported (Cursor-compatible installs) on top of the home.
 *
 * Duplicates are collapsed by REAL path: after the migration `~/.agent/skills`
 * is a symlink to `~/.agents/skills`, and loading the same directory twice used
 * to list every skill twice in the prompt.
 */
function defaultDirs(kind: 'skills' | 'rules'): string[] {
	return [
		...agentHomeDirs().map(dir => path.join(dir, kind)),
		path.join(os.homedir(), '.cursor', kind),
	];
}

/**
 * Collapse directory lists that point at the same place.
 *
 * The same skills directory shows up more than once in practice: a config.yaml
 * that lists both `~/.agents/skills` and the cwd-relative `.agents/skills`
 * (identical when the CLI runs from `$HOME`), or the post-migration layout where
 * `~/.agent/skills` is a symlink to `~/.agents/skills`. Every duplicate listed
 * each skill a second time in the prompt (observed: 48 skills logged for 24
 * real ones), so the list is de-duplicated by REAL path, keeping the first
 * (most authoritative) entry.
 */
function dedupeByRealPath(dirs: string[]): string[] {
	const seen = new Set<string>();
	const unique: string[] = [];
	for (const dir of dirs) {
		let key = dir;
		try { key = fs.realpathSync(dir); } catch { /* missing dir: key stays the path */ }
		if (seen.has(key)) continue;
		seen.add(key);
		unique.push(dir);
	}
	return unique;
}

/**
 * Normalize context/output token budgets so the completion reservation can never
 * consume the entire context window. Without this, maxOutputTokens >= maxInputTokens
 * leaves zero room for messages and triggers "maximum context length" API errors.
 *
 * maxContextTokens is treated as the model's TOTAL context window (input + output
 * share the same pool, e.g. deepseek-v4 = 1048576 tokens); maxOutputTokens is the
 * completion reservation and is capped to leave at least MIN_INPUT_BUDGET tokens
 * for input.
 */
function normalizeTokenBudgets(maxContextTokens: number, maxOutputTokens: number): { maxContextTokens: number; maxOutputTokens: number } {
	const context = Math.max(1, maxContextTokens || 0);
	const output = Math.max(1, maxOutputTokens || 0);
	const maxAllowedOutput = Math.max(1, context - MIN_INPUT_BUDGET);
	return {
		maxContextTokens: context,
		maxOutputTokens: Math.min(output, maxAllowedOutput),
	};
}

/**
 * Default root for the per-agent isolated workspaces.
 *
 * Deliberately OUTSIDE the repository: putting `.multi-agent/` inside the repo
 * would pollute the main working tree (untracked files, search/build scans) and
 * is exactly the "agents affect each other in the current repo" problem the
 * isolation is meant to prevent. The path is keyed by the repo's absolute path
 * so two repos with the same basename never share workspaces.
 */
export function defaultMultiAgentRoot(cwd: string): string {
	const abs = path.resolve(cwd);
	const base = path.basename(abs) || 'repo';
	const hash = crypto.createHash('sha1').update(abs).digest('hex').slice(0, 8);
	return path.join(os.homedir(), '.agents', 'multi-agent', `${base}-${hash}`);
}

export function loadConfig(cliProfile?: string): ResolvedConfig {
	let fileConfig: ConfigFile = {};
	const configPath = findConfigFile();

	if (configPath) {
		try {
			const raw = fs.readFileSync(configPath, 'utf-8');
			fileConfig = configPath.endsWith('.json')
				? JSON.parse(raw) as ConfigFile
				: parseYaml(raw);
		} catch {
			// ignore parse errors, fall through to env/defaults
		}
	}

	// Load models from models.json (CodeBuddy-compatible format)
	const models = loadModelsJson();
	if (models) {
		// Merge: models.json provides model definitions, config.yaml profiles take precedence
		fileConfig.profiles = { ...models.profiles, ...fileConfig.profiles };
	}

	// Resolve profile name with smart default: if only models.json is available
	// and no active_profile is set, auto-select the first model
	let profileName = cliProfile
		|| process.env.AGENT_PROFILE
		|| fileConfig.active_profile
		|| undefined;

	// True only when the user pinned a profile on the command line (--profile).
	// In that case model routing must be disabled so the agent never switches to
	// another model mid-run. AGENT_PROFILE / active_profile still select the
	// initial model, but do not disable automatic routing.
	const profileExplicit = !!cliProfile;

	if (!profileName && fileConfig.profiles && Object.keys(fileConfig.profiles).length > 0) {
		profileName = Object.keys(fileConfig.profiles)[0];
	} else if (!profileName) {
		profileName = 'default';
	}

	let profile = fileConfig.profiles?.[profileName];
	if (fileConfig.profiles && !profile && profileName !== 'default') {
		const available = Object.keys(fileConfig.profiles).join(', ');
		console.warn(`Warning: profile "${profileName}" not found in config. Available: ${available}`);
		// Auto-fallback to first available model
		profileName = Object.keys(fileConfig.profiles)[0];
		profile = fileConfig.profiles?.[profileName];
		console.warn(`         Falling back to: "${profileName}"`);
	}

	const budgets = normalizeTokenBudgets(
		profile?.max_input_tokens || fileConfig.agent?.max_context_tokens || DEFAULT_AGENT_CONFIG.maxContextTokens,
		profile?.max_output_tokens || DEFAULT_AGENT_CONFIG.maxOutputTokens,
	);

	const agentConfig: IAgentConfig = {
		...DEFAULT_AGENT_CONFIG,
		provider: (process.env.LLM_PROVIDER || profile?.provider || DEFAULT_AGENT_CONFIG.provider) as any,
		model: process.env.LLM_MODEL || profile?.model || DEFAULT_AGENT_CONFIG.model,
		apiKey: process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || profile?.api_key || '',
		apiBase: process.env.LLM_API_BASE || profile?.api_base || undefined,
		supportsReasoning: profile?.supports_reasoning,
		thinking: profile?.thinking,
		maxSteps: fileConfig.agent?.max_steps || DEFAULT_AGENT_CONFIG.maxSteps,
		maxContextTokens: budgets.maxContextTokens,
		maxOutputTokens: budgets.maxOutputTokens,
		temperature: profile?.temperature ?? fileConfig.agent?.temperature ?? DEFAULT_AGENT_CONFIG.temperature,
		topK: profile?.top_k ?? fileConfig.agent?.top_k ?? DEFAULT_AGENT_CONFIG.topK,
		stepTimeout: fileConfig.agent?.step_timeout || DEFAULT_AGENT_CONFIG.stepTimeout,
		taskTimeout: fileConfig.agent?.task_timeout || DEFAULT_AGENT_CONFIG.taskTimeout,
		pollMaxTotalMs: minutesToMs(fileConfig.agent?.poll_max_total_minutes, DEFAULT_AGENT_CONFIG.pollMaxTotalMs),
	};

	const skillsDirs = dedupeByRealPath((fileConfig.skills || defaultDirs('skills')).map(resolveHomePath));
	const rulesDirs = dedupeByRealPath((fileConfig.rules || defaultDirs('rules')).map(resolveHomePath));

	const mcpServers: McpServerEntry[] = Object.entries(fileConfig.mcp_servers || {}).map(
		([name, srv]) => ({ name, ...srv })
	);

	// Build all available model configs (models.json + config.yaml profiles) for routing.
	const profiles: Record<string, IAgentConfig> = {};
	for (const [name, p] of Object.entries(fileConfig.profiles || {})) {
		profiles[name] = profileToAgentConfig(p, fileConfig.agent);
	}

	// Model routing: enabled only when a model_routing section is present, not
	// explicitly disabled, AND no profile was explicitly configured. When the
	// user pins a profile (--profile / AGENT_PROFILE / active_profile) the model
	// is fixed and must never be swapped at runtime.
	const hasRouting = fileConfig.model_routing !== undefined;
	const probeSeconds = fileConfig.model_routing?.fallback_probe_interval_s;
	const modelRouting: ModelRoutingConfig = {
		enabled: hasRouting && fileConfig.model_routing?.enabled !== false && !profileExplicit,
		defaultModel: fileConfig.model_routing?.default,
		fallbackModel: fileConfig.model_routing?.fallback,
		probeIntervalMs: typeof probeSeconds === 'number' && probeSeconds > 0 ? probeSeconds * 1000 : undefined,
		scenarios: fileConfig.model_routing?.scenarios || {},
	};

	// Per-run workspace: every run that may modify code gets its own clone of the
	// current repo (outside the repo), so several agents on the same repo never
	// share a working tree / index / build output. ON by default; `--no-workspace`
	// or `workspace.enabled: false` runs in place.
	const ws = fileConfig.workspace;
	const wsMode = ws?.mode;
	const workspace: WorkspaceConfig = {
		enabled: ws?.enabled !== false,
		mode: wsMode === 'worktree' || wsMode === 'off' || wsMode === 'clone' ? wsMode : 'clone',
		rootDir: ws?.root_dir || defaultWorkspaceRoot(process.cwd()),
		carryDirty: ws?.carry_dirty !== false,
		keep: ws?.keep !== false,
	};

	// Multi-agent workflow: 3 isolated slots, review by the other two, finalize
	// on 2x +1. ON by default: a single task still gets three agents — one works
	// and the other two review its changes independently. `--no-multi-agent` or
	// `multi_agent.enabled: false` turns it off.
	const ma = fileConfig.multi_agent;
	const maIso = ma?.isolation;
	const maMode = maIso?.mode;
	const multiAgent: MultiAgentConfig = {
		enabled: ma?.enabled !== false,
		agents: typeof ma?.agents === 'number' && ma.agents > 0 ? ma.agents : 3,
		maxReviewRounds: typeof ma?.max_review_rounds === 'number' && ma.max_review_rounds > 0
			? ma.max_review_rounds : 5,
		autoRoute: ma?.auto_route === true,
		decompose: ma?.decompose === true,
		maxWorks: typeof ma?.max_works === 'number' && ma.max_works > 0 ? ma.max_works : 3,
		isolation: {
			mode: maMode === 'copy' || maMode === 'dir' || maMode === 'container' || maMode === 'worktree'
				? maMode : 'worktree',
			rootDir: maIso?.root_dir || defaultMultiAgentRoot(process.cwd()),
			containerImage: maIso?.container_image,
			pythonPath: maIso?.python_path,
			preloadLibs: maIso?.preload_libs || [],
			libraryPaths: maIso?.library_paths || [],
			env: maIso?.env || {},
		},
	};

	return {
		agentConfig,
		skillsDirs,
		rulesDirs,
		profileName,
		configFilePath: configPath,
		modelsFilePath: models?.filePath,
		bundledDefaultsInUse: !!models && models.filePath === bundledAssetPath(BUNDLED_MODELS_FILE),
		mcpServers,
		profiles,
		modelRouting,
		multiAgent,
		workspace,
		profileExplicit,
	};
}

export function loadConfigForProfile(profileName: string): ResolvedConfig {
	return loadConfig(profileName);
}

export function listProfiles(): Array<{ name: string; provider: string; model: string }> {
	// First check models.json
	const models = loadModelsJson();
	if (models) {
		return Object.entries(models.profiles).map(([name, p]) => ({
			name,
			provider: p.provider,
			model: p.model,
		}));
	}

	// Fall back to config.yaml
	const configPath = findConfigFile();
	if (!configPath) return [];

	try {
		const raw = fs.readFileSync(configPath, 'utf-8');
		const config = parseYaml(raw);
		return Object.entries(config.profiles || {}).map(([name, p]) => ({
			name,
			provider: p.provider,
			model: p.model,
		}));
	} catch {
		return [];
	}
}
