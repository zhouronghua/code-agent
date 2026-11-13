/*---------------------------------------------------------------------------------------------
 *  Anthropic LLM Provider - Messages API with tool_use blocks + streaming
 *--------------------------------------------------------------------------------------------*/

import { ILLMProvider, LLMProviderFactory, estimateTokenCount } from './llmProvider';
import {
	IAgentConfig,
	IAgentMessage,
	ILlmUsage,
	IToolSchema,
	MessageRole,
	createMessage,
} from '../common/agentModels';

interface AnthropicContentBlock {
	type: 'text' | 'tool_use' | 'thinking';
	text?: string;
	thinking?: string;
	id?: string;
	name?: string;
	input?: Record<string, unknown>;
}

/** A raw Anthropic request/message content block (cache_control lives here). */
type AnthropicRequestBlock = Record<string, unknown>;

/**
 * Prompt caching — borrowed from meta-harness's `anthropic_caching.py`.
 *
 * The harness re-sends the same prefix on every ReAct turn: the system prompt
 * and the growing conversation. Anthropic bills that repeated prefix at full
 * price unless it is marked with a `cache_control` breakpoint, which turns the
 * re-send into a cache READ (~10% of input price) and also cuts time-to-first
 * token. Two placement rules matter:
 *
 *  - the SYSTEM prompt is the most stable prefix of all → always cache it;
 *  - the conversation grows at the tail, so the newest messages are marked too,
 *    which extends the cached prefix turn by turn.
 *
 * Anthropic allows at most 4 breakpoints per request, so system + the last
 * CACHE_TAIL_MESSAGES stays well under the limit.
 */
const CACHE_TAIL_MESSAGES = 2;
/** Anthropic's hard limit on `cache_control` breakpoints per request. */
const MAX_CACHE_BREAKPOINTS = 4;

function cacheControl(): { type: 'ephemeral' } {
	return { type: 'ephemeral' };
}

/** The system prompt as one cacheable content block. */
export function systemBlocksForCaching(content: string): AnthropicRequestBlock[] {
	return [{ type: 'text', text: content, cache_control: cacheControl() }];
}

/**
 * Mark the END of a message as the end of a cacheable prefix (mutates it).
 * Returns true when a breakpoint was actually placed.
 */
export function markCacheBreakpoint(message: Record<string, unknown>): boolean {
	const content = message.content;
	if (typeof content === 'string') {
		if (!content) return false;
		message.content = [{ type: 'text', text: content, cache_control: cacheControl() }];
		return true;
	}
	if (Array.isArray(content) && content.length > 0) {
		const last = content[content.length - 1] as Record<string, unknown> | undefined;
		if (last && typeof last === 'object' && !last.cache_control) {
			last.cache_control = cacheControl();
			return true;
		}
	}
	return false;
}

export class AnthropicProvider implements ILLMProvider {
	readonly name = 'anthropic';
	private readonly _apiKey: string;
	private readonly _apiBase: string;
	private readonly _model: string;
	/** Completion budget; Anthropic requires `max_tokens` on every request. */
	private readonly _maxTokens: number;
	/** `thinking` config from models.json (deep thinking is on by default). */
	private readonly _thinking?: { type: string; budget_tokens?: number };
	/**
	 * Set once the endpoint rejected a cache_control breakpoint (e.g. a gateway
	 * proxy that does not implement the prompt-caching extension). Caching is an
	 * optimization, never a requirement, so after the first rejection every
	 * later request is sent with no breakpoints.
	 */
	private _cachingDisabled = false;
	private _cachingDisabledReason: string | undefined;
	/**
	 * Set once the endpoint rejected the `thinking` parameter. Extended thinking
	 * is an accelerator the endpoint need not implement, so a rejection degrades
	 * to a plain request instead of failing the task.
	 */
	private _thinkingDisabled = false;
	private _thinkingDisabledReason: string | undefined;
	/**
	 * Set when the endpoint rejected `temperature` while thinking was enabled.
	 * The Anthropic spec only allows `temperature: 1` with extended thinking, so
	 * the retry pins it to 1 instead of dropping thinking.
	 */
	private _forceTemperatureOne = false;

	constructor(config: IAgentConfig) {
		this._apiKey = config.apiKey;
		this._apiBase = config.apiBase || 'https://api.anthropic.com';
		this._model = config.model || 'claude-sonnet-4-20250514';
		this._maxTokens = config.maxOutputTokens && config.maxOutputTokens > 0
			? config.maxOutputTokens
			: 4096;
		this._thinking = config.thinking;
	}

	/**
	 * The Messages endpoint.
	 *
	 * `apiBase` may arrive in any of the shapes a models.json can produce —
	 * `https://api.anthropic.com`, `https://host/v1`, or the full
	 * `https://host/v1/messages` — so the path is only appended when it is not
	 * already there. Blindly appending `/v1/messages` is what turned a correct
	 * `.../v1/messages` config into `.../v1/messages/v1/messages`.
	 */
	get messagesUrl(): string {
		const base = this._apiBase.replace(/\/+$/, '');
		if (/\/v1\/messages$/.test(base) || /\/messages$/.test(base)) return base;
		if (/\/v1$/.test(base)) return `${base}/messages`;
		return `${base}/v1/messages`;
	}

	/** True when prompt caching was rejected by this endpoint and switched off. */
	get promptCachingDisabled(): boolean {
		return this._cachingDisabled;
	}

	/** Why caching was switched off (kept for logs/diagnostics). */
	get promptCachingDisabledReason(): string | undefined {
		return this._cachingDisabledReason;
	}

	/** True when extended thinking was rejected by this endpoint and switched off. */
	get thinkingDisabled(): boolean {
		return this._thinkingDisabled;
	}

	/** Why thinking was switched off (kept for logs/diagnostics). */
	get thinkingDisabledReason(): string | undefined {
		return this._thinkingDisabledReason;
	}

	/**
	 * The `thinking` block to send, or undefined when thinking is off.
	 *
	 * The Messages API requires `budget_tokens` (>= 1024) for extended thinking;
	 * a bare `{"type":"enabled"}` is silently ignored by gateways, which is why
	 * deep thinking appeared to be configured but never happened. When
	 * models.json does not pin a budget, half of the completion budget (capped
	 * at 8k) is used, leaving room for the actual answer.
	 */
	private _thinkingBody(): Record<string, unknown> | undefined {
		if (!this._thinking || this._thinkingDisabled) return undefined;
		if (this._thinking.type !== 'enabled') return { ...this._thinking };
		const explicit = this._thinking.budget_tokens;
		const budget = explicit && explicit >= 1024
			? explicit
			: Math.max(1024, Math.min(Math.floor(this._maxTokens / 2), 8192));
		return { type: 'enabled', budget_tokens: budget };
	}

	/** Build the request payload. `cache` toggles the prompt-caching breakpoints. */
	private _buildBody(
		options: {
			messages: IAgentMessage[];
			systemMessage?: IAgentMessage;
			tools?: IToolSchema[];
			temperature: number;
			stream?: boolean;
		},
		cache: boolean,
	): Record<string, unknown> {
		const { messages, systemMessage, tools, temperature, stream } = options;
		const thinking = this._thinkingBody();
		// `max_tokens` must exceed the thinking budget, otherwise the API rejects
		// the request before the model can answer.
		const budget = thinking && typeof thinking.budget_tokens === 'number'
			? thinking.budget_tokens
			: 0;
		const body: Record<string, unknown> = {
			model: this._model,
			max_tokens: Math.max(this._maxTokens, budget + 1024),
			temperature: this._forceTemperatureOne ? 1 : temperature,
			messages: this._convertMessages(messages, cache),
		};

		if (thinking) body.thinking = thinking;

		if (systemMessage) {
			body.system = cache
				? systemBlocksForCaching(systemMessage.content)
				: systemMessage.content;
		}

		if (tools && tools.length > 0) {
			body.tools = tools.map(t => ({
				name: t.function.name,
				description: t.function.description,
				input_schema: t.function.parameters,
			}));
		}

		if (stream) body.stream = true;
		return body;
	}

	/**
	 * Send one /v1/messages request, degrading transparently when the endpoint
	 * rejects an optional extension:
	 *   1. `cache_control` breakpoints → retry without caching;
	 *   2. `thinking` → retry without extended thinking;
	 *   3. `temperature` alongside thinking → retry with `temperature: 1`.
	 * Each repair is independent, so a gateway that rejects two of them still
	 * ends up with a working request.
	 */
	private async _request(
		build: (cache: boolean) => Record<string, unknown>,
		useCache: boolean,
	): Promise<Response> {
		const send = (cache: boolean) => fetch(this.messagesUrl, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'x-api-key': this._apiKey,
				'anthropic-version': '2023-06-01',
			},
			body: JSON.stringify(build(cache)),
		});

		let cache = useCache;
		let response = await send(cache);
		if (response.ok) return response;
		let errorText = await response.text();

		if (cache && response.status === 400 && /cache_control|cache-control/i.test(errorText)) {
			this._cachingDisabled = true;
			this._cachingDisabledReason = errorText.slice(0, 300);
			console.warn(
				`[Anthropic] endpoint rejected prompt caching (400) — retrying without ` +
				`cache breakpoints: ${errorText.slice(0, 200)}`
			);
			cache = false;
			response = await send(cache);
			if (response.ok) return response;
			errorText = await response.text();
		}

		if (response.status === 400 && this._thinkingBody() && /thinking/i.test(errorText)) {
			// `temperature` + thinking is a spec violation, not a missing feature:
			// pin temperature to 1 and keep deep thinking on.
			if (/temperature/i.test(errorText) && !this._forceTemperatureOne) {
				this._forceTemperatureOne = true;
				console.warn(
					`[Anthropic] endpoint rejected temperature with thinking (400) — ` +
					`retrying with temperature=1: ${errorText.slice(0, 200)}`
				);
			} else {
				this._thinkingDisabled = true;
				this._thinkingDisabledReason = errorText.slice(0, 300);
				console.warn(
					`[Anthropic] endpoint rejected the 'thinking' parameter (400) — ` +
					`retrying without extended thinking: ${errorText.slice(0, 200)}`
				);
			}
			response = await send(cache);
			if (response.ok) return response;
			errorText = await response.text();
		}

		throw new Error(`Anthropic API error ${response.status}: ${errorText}`);
	}

	async complete(
		messages: IAgentMessage[],
		tools?: IToolSchema[],
		temperature = 0,
		_topK?: number,  // Anthropic API has no top_k; ignored
	): Promise<IAgentMessage> {
		const systemMessage = messages.find(m => m.role === MessageRole.System);
		const nonSystemMessages = messages.filter(m => m.role !== MessageRole.System);

		const response = await this._request(
			cache => this._buildBody(
				{ messages: nonSystemMessages, systemMessage, tools, temperature },
				cache,
			),
			!this._cachingDisabled,
		);

		const data = await response.json();

		// Normalize Anthropic token usage:
		//   input_tokens / output_tokens, plus cache_read_input_tokens (cache hit)
		//   and cache_creation_input_tokens (cache write).
		const usage = data.usage && typeof data.usage === 'object'
			? {
				promptTokens: data.usage.input_tokens ?? 0,
				completionTokens: data.usage.output_tokens ?? 0,
				totalTokens: (data.usage.input_tokens ?? 0) + (data.usage.output_tokens ?? 0),
				cachedTokens: data.usage.cache_read_input_tokens ?? 0,
				cacheCreationTokens: data.usage.cache_creation_input_tokens ?? 0,
			}
			: undefined;

		return this._parseResponse(data.content, usage);
	}

	async *stream(
		messages: IAgentMessage[],
		tools?: IToolSchema[],
		temperature = 0,
		_topK?: number,  // Anthropic API has no top_k; ignored
	): AsyncIterableIterator<string> {
		const systemMessage = messages.find(m => m.role === MessageRole.System);
		const nonSystemMessages = messages.filter(m => m.role !== MessageRole.System);

		const response = await this._request(
			cache => this._buildBody(
				{ messages: nonSystemMessages, systemMessage, tools, temperature, stream: true },
				cache,
			),
			!this._cachingDisabled,
		);

		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		let buffer = '';

		while (true) {
			const { done, value } = await reader.read();
			if (done) { break; }

			buffer += decoder.decode(value, { stream: true });
			const lines = buffer.split('\n');
			buffer = lines.pop() || '';

			for (const line of lines) {
				const trimmed = line.trim();
				if (!trimmed.startsWith('data: ')) { continue; }
				const payload = trimmed.slice(6);

				try {
					const event = JSON.parse(payload);
					if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
						yield event.delta.text;
					}
				} catch {
					// skip
				}
			}
		}
	}

	countTokens(text: string): number {
		return estimateTokenCount(text);
	}

	private _parseResponse(content: AnthropicContentBlock[], usage?: ILlmUsage): IAgentMessage {
		let textContent = '';
		let reasoningContent = '';
		const toolCalls: IAgentMessage['toolCalls'] = [];

		for (const block of content) {
			if (block.type === 'text' && block.text) {
				textContent += block.text;
			} else if (block.type === 'thinking' && block.thinking) {
				// Extended thinking: keep it for the log/UI, never as the answer.
				reasoningContent += block.thinking;
			} else if (block.type === 'tool_use' && block.id && block.name) {
				toolCalls!.push({
					id: block.id,
					name: block.name,
					arguments: block.input || {},
				});
			}
		}

		return createMessage(MessageRole.Assistant, textContent, {
			toolCalls: toolCalls!.length > 0 ? toolCalls : undefined,
			reasoningContent: reasoningContent || undefined,
			usage,
		});
	}

	private _convertMessages(
		messages: IAgentMessage[],
		cache = false,
	): Array<Record<string, unknown>> {
		const converted = messages.map(msg => {
			if (msg.role === MessageRole.Tool) {
				return {
					role: 'user',
					content: [{
						type: 'tool_result',
						tool_use_id: msg.toolCallId,
						content: msg.content,
					}],
				};
			}

			if (msg.role === MessageRole.Assistant && msg.toolCalls && msg.toolCalls.length > 0) {
				const content: AnthropicContentBlock[] = [];
				if (msg.content) {
					content.push({ type: 'text', text: msg.content });
				}
				for (const tc of msg.toolCalls) {
					content.push({
						type: 'tool_use',
						id: tc.id,
						name: tc.name,
						input: tc.arguments,
					});
				}
				return { role: 'assistant', content };
			}

			return {
				role: msg.role === MessageRole.User ? 'user' : 'assistant',
				content: msg.content,
			};
		});

		if (cache && converted.length > 0) {
			// A cache breakpoint marks the END of a reusable prefix. Marking the
			// newest message(s) makes "everything up to here" a cache read on the
			// next turn — exactly how a ReAct loop re-sends its history.
			const tail = Math.min(CACHE_TAIL_MESSAGES, MAX_CACHE_BREAKPOINTS - 1);
			let placed = 0;
			for (let i = converted.length - 1; i >= 0 && placed < tail; i--) {
				if (markCacheBreakpoint(converted[i])) placed++;
			}
		}

		return converted;
	}
}

LLMProviderFactory.register('anthropic', AnthropicProvider);
