/*---------------------------------------------------------------------------------------------
 *  CodeAgent CLI - TypeScript entry point
 *
 *  Usage:
 *    agent-cli "your task"                                  # Agent mode
 *    agent-cli --mode plan "your task"                      # Plan mode
 *    agent-cli --mode ask "your question"                   # Ask mode
 *    agent-cli --parallel "task1" "task2"                   # Parallel agents
 *    agent-cli --stream "your task"                         # Streaming output
 *    agent-cli --profile deepseek "your task"               # Use specific config profile
 *    agent-cli --profiles                                   # List available profiles
 *    agent-cli --skills                                     # List loaded skills
 *    agent-cli --use-skill cpp-forge "compile my project"   # Activate a specific skill
 *    agent-cli --temperature 0 --top-k 1 --memory off "task"  # Pin sampling params (benchmarks)
 *    agent-cli --version                                    # Show version
 *
 *  Config resolution (highest priority first):
 *    1. CLI flags
 *    2. Environment variables (OPENAI_API_KEY, LLM_MODEL, etc.)
 *    3. ./config.yaml
 *    4. ~/.agents/config.yaml (legacy ~/.agent / ~/.codeagent still read)
 *--------------------------------------------------------------------------------------------*/

import * as nodePath from 'node:path';
import * as nodeOs from 'node:os';
import * as nodeCrypto from 'node:crypto';
import * as fs from 'node:fs';
import { URI } from '../base/common/uri';
import { resolvePromptWithStdin } from './cliPrompt';
import { AgentMode, IAgentMessage, IMultiAgentSessionState, IMultiAgentWorkState, MessageRole } from '../../src/vs/workbench/services/agent/common/agentModels';
import { LLMProviderFactory } from '../../src/vs/workbench/services/agent/browser/llmProvider';
import '../../src/vs/workbench/services/agent/browser/llmOpenai';
// Register both providers the config schema accepts (`provider: openai |
// anthropic | ollama`). The Anthropic path also carries prompt caching
// (cache_control breakpoints); without this import a profile with
// `provider: anthropic` failed with "Unknown LLM provider: anthropic".
import '../../src/vs/workbench/services/agent/browser/llmAnthropic';
import '../../src/vs/workbench/services/agent/browser/llmOllama';
import { ToolRegistry } from '../../src/vs/workbench/contrib/agent/common/agentTools';
import { AgentModeManager } from '../../src/vs/workbench/contrib/agent/common/agentModes';
import { AgentCheckpointManager } from '../../src/vs/workbench/contrib/agent/common/agentCheckpoint';
import { AgentLoop, formatModelSwitch, formatReasoningForLog } from '../../src/vs/workbench/contrib/agent/common/agent';
import { ParallelAgentManager } from '../../src/vs/workbench/contrib/agent/common/agentParallel';
import { IMemoryIntegration } from '../../src/vs/workbench/contrib/agent/common/agentMemory';
import { ReadFileTool } from '../../src/vs/workbench/contrib/agent/common/tools/readFile';
import { WriteFileTool } from '../../src/vs/workbench/contrib/agent/common/tools/writeFile';
import { EditFileTool } from '../../src/vs/workbench/contrib/agent/common/tools/editFile';
import { ListDirectoryTool } from '../../src/vs/workbench/contrib/agent/common/tools/listDir';
import { SearchTextTool } from '../../src/vs/workbench/contrib/agent/common/tools/searchText';
import { SearchFilesTool } from '../../src/vs/workbench/contrib/agent/common/tools/searchFiles';
import { RunTerminalTool } from '../../src/vs/workbench/contrib/agent/common/tools/runTerminal';
import { PollTool } from '../../src/vs/workbench/contrib/agent/common/tools/poll';
import { loadMcpServersFromJsonFile, registerMcpTools, McpServerSpec } from '../../src/vs/workbench/contrib/agent/common/agentMcp';
import { loadConfig, loadConfigForProfile, listProfiles, ResolvedConfig } from '../../src/vs/workbench/contrib/agent/common/agentConfig';
import { createAgentWorkspace, IAgentWorkspace, IWorkspaceSpec, WorkspaceMode } from '../../src/vs/workbench/contrib/agent/common/agentWorkspace';
import { ModelRouter } from '../../src/vs/workbench/contrib/agent/common/agentModelRouter';
import { SkillsLoader } from '../../src/vs/workbench/contrib/agent/common/agentSkills';
import { defaultSkillsDir } from '../../src/vs/workbench/contrib/agent/common/agentSkillFactory';
import { agentInstructionFiles, agentHomeDir, migrateLegacyAgentHome } from '../../src/vs/workbench/contrib/agent/common/agentHome';
import { SkillCatalogTool, CreateSkillTool, UpdateSkillTool } from '../../src/vs/workbench/contrib/agent/common/tools/skillTools';
import { loadMemoryConfig, MemoryClient, MemorySearchTool, ConversationSearchTool, MemoryReadTool, MemoryWriteTool } from '../../src/vs/workbench/contrib/agent/common/agentMemory';
import { IAgentTracing, NOOP_TRACING, initTracingFromConfig } from '../../src/vs/workbench/contrib/agent/common/agentTracing';
import { SelfUpdateConfig, loadSelfUpdateConfig, buildSelfEvolvePromptSection, collectRunEvidence, formatEvidenceReport } from '../../src/vs/workbench/contrib/agent/common/agentSelfImprove';
import { SelfScanTool, AgentReleaseTool } from '../../src/vs/workbench/contrib/agent/common/tools/selfImproveTools';
import { getSystemPrompt } from '../../src/vs/workbench/contrib/agent/common/agentPrompts';
import { AgentSessionManager } from '../../src/vs/workbench/contrib/agent/common/agentSessions';
import { TaskLogManager } from '../../src/vs/workbench/contrib/agent/common/agentTaskLog';
import { configureStorage, storageNotice, storageSettings } from '../../src/vs/workbench/contrib/agent/common/agentStorage';
import { ToolMockStore, installToolMock, resolveToolMockOptions } from '../../src/vs/workbench/contrib/agent/common/agentToolMock';
import { ansiColorEnabled, displayPathFor, renderFileDiffAnsi, renderFileDiffPlain } from '../../src/vs/workbench/contrib/agent/common/agentDiff';
import { decideRunningLine, refusalMessage } from '../../src/vs/workbench/contrib/agent/common/agentReplInput';
import {
	MultiLineCollector,
	composeResultToHint,
	MULTI_LINE_COMPOSE_TERMINATOR,
	MULTI_LINE_PASTE_WINDOW_MS,
} from '../../src/vs/workbench/contrib/agent/common/agentMultiLineInput';
import {
	expandAttachments,
	createFsFileProbe,
	describeAttachment,
	formatBytes,
	isCommandLine,
	missingAttachmentNotice,
	sshSessionInfo,
	IAttachmentExpansion,
} from '../../src/vs/workbench/contrib/agent/common/agentAttachments';
import {
	parseClipboardPayload,
	suggestUploadFileName,
	suggestPasteFileName,
	LARGE_PASTE_ATTACH_MIN_CHARS,
	IClipboardPayload,
} from '../../src/vs/workbench/contrib/agent/common/agentClipboardAttachment';
import { formatTodoList } from '../../src/vs/workbench/contrib/agent/common/tools/todoWrite';
import { NodeFileService } from './nodeFileService';
import { NodeSearchService } from './nodeSearchService';
import { NodeTerminalService } from './nodeTerminalService';
import {
	MultiAgentOrchestrator,
	IIsolationSpec,
	IWorkItem,
	IMultiAgentEvent,
	IMultiAgentResult,
	shouldUseMultiAgent,
	detectRepositories,
} from '../../src/vs/workbench/contrib/agent/common/agentMultiAgent';
import {
	MultiAgentTrace,
	traceDirFor,
	findTraceDir,
	listTraceDirs,
	readTraceEvents,
	readTraceMeta,
	renderTraceMarkdown,
	summarizeTrace,
	nextTraceAction,
} from '../../src/vs/workbench/contrib/agent/common/agentMultiAgentTrace';
import { decomposeTask } from './multiAgentPlanner';
import { AgentLoopSlotRunner } from './multiAgentRunner';
import { MultiAgentTui } from './multiAgentTui';
import { PinnedFooter } from './pinnedFooter';
import { installTerminalRestore, installSignalTerminalRestore } from './terminalState';
import { formatFooterStatus } from '../../src/vs/workbench/contrib/agent/common/agentFooter';

const C = {
	reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
	red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m',
	blue: '\x1b[34m', cyan: '\x1b[36m', gray: '\x1b[90m',
	magenta: '\x1b[35m',
};

/** Render a possibly multi-line snippet on one line for log output. */
function oneLineText(text: string, max = 100): string {
	const flat = (text || '').replace(/\s*\r?\n\s*/g, ' \u23ce ').trim();
	return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

/**
 * Bare words (and their slash forms) that terminate the REPL.
 *
 * Landing in one place because both the idle path and the "typed while a task
 * runs" path must recognise them: quitting is purely local (save + exit), so it
 * must never wait for a 20-minute build to finish.
 */
const EXIT_WORDS = new Set(['exit', 'quit', 'q', '/exit', '/quit']);

/** One-line descriptions for `/help`. Every entry has a real handler. */
const REPL_COMMAND_HELP = [
	'/mode <agent|plan|ask>   Switch mode (applies to subsequent tasks)',
	'/profile <name>          Switch config profile   (idle only)',
	'/profiles                List configured profiles',
	'/stream                  Toggle token streaming',
	'/skill [name]            Activate a skill for this session; no name clears it   (idle only)',
	'/skills                  List loaded skills',
	'/save [name]             Save the current session',
	'/sessions                List sessions for THIS directory',
	'/sessions all            List sessions from every directory',
	'/resume [id]             Resume a session (no id: latest here)  (idle only)',
	'/new                     Start a new session   (idle only)',
	'/delete-session <id>     Delete a saved session',
	'/auto-save               Toggle session auto-save',
	'/tasks                   List saved task logs',
	'/task <id>               Show one task log',
	'/delete-task <id>        Delete a task log',
	'/continue                Resume a run that hit the step limit',
	'/btw <hint>              Steer the running task (or start one when idle)',
	'/btw                     Multi-line hint: type lines, end with a line containing only "."',
	'/btw-undo [all]          Remove wrong /btw hints from the context (alias: /unbtw)',
	'/btw cancel | /cancel    Abort the currently running tool',
	'/parallel "a" "b"        Run tasks concurrently   (idle only)',
	'/help                    Show this list',
	'exit | quit | Ctrl+C     Save the session and leave',
	'',
	'Multi-line input:        paste a block (sent as ONE task), or end a line with \\',
	'                         to continue on the next line',
	'Attachments:             drag a file into the terminal (or paste its path) —',
	'                         its content is inlined into the prompt / /btw hint',
];

function log(color: string, prefix: string, msg: string) {
	console.log(`${color}${C.bold}[${prefix}]${C.reset} ${msg}`);
}

/**
 * Terminal attachments — a dragged / pasted file path becomes prompt content.
 *
 * Every terminal emulator inserts the dropped file's PATH into the tty (bare,
 * backslash-escaped, quoted, or as a `file://` URI), never the file itself. The
 * pure parser in `agentAttachments.ts` normalises those spellings, reads what
 * exists on this host, and inlines it as an `<attachment>` block; this module
 * only prints what happened and threads the result through the REPL.
 */
const attachmentProbe = createFsFileProbe();

/** Log attached files, and guidance for dropped paths this host cannot read. */
function reportAttachments(expansion: IAttachmentExpansion): void {
	for (const a of expansion.attached) {
		log(C.cyan, 'ATTACH', `${a.path} — ${describeAttachment(a)}`);
	}
	if (expansion.missing.length === 0) return;

	const ssh = sshSessionInfo(process.env);
	// A path typed inside a sentence that simply is not here is ordinary prose
	// (e.g. "check /etc/foo") — stay quiet. A DROPPED path (quoted / escaped /
	// file://), a path-only input, or any miss inside an SSH session is worth
	// explaining, because over SSH the path is on the user's own machine.
	const worthExplaining = expansion.onlyPaths
		|| expansion.missing.some(m => m.unambiguous)
		|| ssh !== undefined;
	if (!worthExplaining) return;

	for (const line of missingAttachmentNotice({
		missing: expansion.missing,
		ssh,
		hostname: nodeOs.hostname(),
		user: process.env.USER || process.env.LOGNAME || 'user',
	})) {
		log(C.yellow, 'ATTACH', line);
	}
}

/**
 * Expand dropped/pasted file paths in one prompt or `/btw` hint.
 *
 * `prompt` is what goes to the model; `text` is the user's own words (with
 * `[attachment: …]` placeholders) and is what `/btw` intent classification must
 * use, so inlined file content cannot flip the supersede/hint decision.
 * `suppressed` is true when the input carried NOTHING but unreadable dropped
 * paths — the caller then skips the turn instead of asking the model about a
 * path that is known not to exist here.
 */
function expandInputAttachments(input: string): { prompt: string; text: string; suppressed: boolean } {
	// ---- Clipboard upload bridge (the SSH case) ----
	// A file on the user's own machine cannot be read from here, but its bytes CAN
	// travel through the paste: the local one-liner printed by the SSH notice puts
	// base64 (or a data: URI) on the clipboard, the paste brings it to this host,
	// and we write it to a real file that is then attached like any other.
	// Checked BEFORE path scanning: a base64 blob full of `/` must never be
	// mistaken for a dropped path.
	const clip = parseClipboardPayload(input);
	if (clip?.kind === 'too-large') {
		log(C.yellow, 'ATTACH', `clipboard payload too large: ${formatBytes(clip.decodedBytes)} decoded `
			+ `(limit ${formatBytes(clip.limit)}) — nothing was sent; use scp for a file this big.`);
		return { prompt: '', text: '', suppressed: true };
	}
	if (clip?.kind === 'payload') {
		const saved = saveClipboardUpload(clip.payload);
		if (!saved) return { prompt: '', text: '', suppressed: true };
		const expansion = expandAttachments(saved, attachmentProbe);
		const first = expansion.attached[0];
		log(C.cyan, 'ATTACH', `clipboard payload (${formatBytes(clip.payload.bytes.length)}, ${clip.payload.form}) `
			+ `→ ${saved}${first ? ` — ${describeAttachment(first)}` : ''}`);
		return { prompt: expansion.prompt, text: expansion.text, suppressed: false };
	}

	// ---- Large pasted TEXT becomes a real file on this host ----
	// The zero-local-command path: copy the file's text in an editor on the user's
	// machine and paste it here. Over the attachment budget a raw prompt would only
	// bloat the context, so the block is stored like a clipboard upload and attached
	// (head+tail inlined, the rest reachable with read_file / grep). Pastes below
	// the threshold keep their old meaning — one pasted block is one prompt.
	if (input.length >= LARGE_PASTE_ATTACH_MIN_CHARS) {
		const saved = savePastedBlock(input);
		if (saved) {
			const expansion = expandAttachments(saved, attachmentProbe);
			const first = expansion.attached[0];
			log(C.cyan, 'ATTACH', `large paste (${input.length} chars) → ${saved}`
				+ `${first ? ` — ${describeAttachment(first)}` : ''}`);
			return { prompt: expansion.prompt, text: expansion.text, suppressed: false };
		}
	}

	const expansion = expandAttachments(input, attachmentProbe);
	reportAttachments(expansion);
	const suppressed = expansion.attached.length === 0
		&& expansion.missing.length > 0
		&& expansion.onlyPaths;
	if (suppressed) {
		log(C.dim, 'ATTACH', 'nothing was sent — the dropped path is not readable on this host.');
		return { prompt: '', text: '', suppressed: true };
	}
	return { prompt: expansion.prompt, text: expansion.text, suppressed: false };
}

/** Directory that receives files pasted over the clipboard bridge. */
const CLIPBOARD_UPLOAD_DIR = nodePath.join(nodeOs.tmpdir(), 'code-agent-uploads');

/**
 * Store one large pasted text block as a real file on THIS host.
 *
 * Same directory as the clipboard uploads: both are "bytes that came in over the
 * terminal and were turned into a file the agent can read with its own tools".
 */
function savePastedBlock(text: string): string | undefined {
	try {
		fs.mkdirSync(CLIPBOARD_UPLOAD_DIR, { recursive: true });
		const hash8 = nodeCrypto.createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 8);
		const name = suggestPasteFileName(hash8, Date.now(), text);
		const full = nodePath.join(CLIPBOARD_UPLOAD_DIR, name);
		fs.writeFileSync(full, text, 'utf8');
		return full;
	} catch (err: any) {
		log(C.red, 'ATTACH', `could not save the pasted block to ${CLIPBOARD_UPLOAD_DIR}: ${err?.message ?? err}`);
		return undefined;
	}
}

/**
 * Write one clipboard payload to a real file on THIS host.
 *
 * Returns the path, or `undefined` after logging why it could not be written
 * (a read-only tmpdir must not crash the REPL or silently lose the payload).
 */
function saveClipboardUpload(payload: IClipboardPayload): string | undefined {
	try {
		fs.mkdirSync(CLIPBOARD_UPLOAD_DIR, { recursive: true });
		const hash8 = nodeCrypto.createHash('sha1').update(payload.bytes).digest('hex').slice(0, 8);
		const name = suggestUploadFileName(payload, hash8, Date.now());
		const full = nodePath.join(CLIPBOARD_UPLOAD_DIR, name);
		fs.writeFileSync(full, payload.bytes);
		return full;
	} catch (err: any) {
		log(C.red, 'ATTACH', `could not save the clipboard payload to ${CLIPBOARD_UPLOAD_DIR}: ${err?.message ?? err}`);
		return undefined;
	}
}

function expandHomePath(p: string): string {
	if (p.startsWith('~/')) return nodePath.join(nodeOs.homedir(), p.slice(2));
	return nodePath.resolve(p);
}

/**
 * Batch mode: tee stdout/stderr into `file` (append) in addition to the
 * console, so cron runs leave a durable log even if the caller forgets to
 * redirect. Returns a teardown function.
 */
/**
 * Leave the process with `code` WITHOUT truncating pending output.
 *
 * `process.exit(code)` terminates immediately: writes still queued for a pipe or a
 * file stream are dropped (this is the "last line of the log is missing" class of
 * bug, and it hits hardest in --batch, where a cron job greps that line). Setting
 * `process.exitCode` and returning lets node finish the writes and exit on its own.
 *
 * A backstop timer still force-exits, because "drain naturally" must not become
 * "hang forever": a stray timer, an unclosed MCP stdio child or a keep-alive socket
 * would otherwise keep the event loop alive. The timer is unref'd, so it never
 * delays a run that is already able to exit.
 */
function holdExit(code: number, backstopMs = EXIT_DRAIN_BACKSTOP_MS): void {
	process.exitCode = code;
	const backstop = setTimeout(() => process.exit(code), backstopMs);
	backstop.unref?.();
}

/** How long a "drained" exit may take before it is forced. */
const EXIT_DRAIN_BACKSTOP_MS = 2000;

/**
 * Grace period after `--batch-timeout` before the process is forced to exit 124.
 *
 * The timeout cancels the AGENT; it cannot interrupt a tool call that ignores
 * cancellation (a child process that never exits). Sixty seconds is enough for a
 * cooperative tool to unwind, and short enough that a cron job is not delayed by
 * a stuck one.
 */
const BATCH_TIMEOUT_GRACE_MS = 60_000;

/**
 * Tee console output into `--batch-log`, and return a teardown that FLUSHES it.
 *
 * The teardown is async on purpose. `fs.createWriteStream` buffers, and the old
 * `stream.end()` was fire-and-forget followed by `process.exit()`: any output
 * written in the last burst — the run summary, the `[BATCH] SUCCESS|FAILED` line a
 * parent job greps for, and all tool output after the final flush point — was lost.
 * Reproduced with 200 trailing lines: 2 of 202 reached the file.
 *
 * Awaiting close() is what guarantees the log holds what stdout held.
 */
function installBatchLog(file?: string): () => Promise<void> {
	if (!file) return async () => { /* no-op */ };
	const outPath = expandHomePath(file);
	const stream = fs.createWriteStream(outPath, { flags: 'a' });
	// A broken log file must never take the run down: the log is an artifact, the
	// run is the product.
	stream.on('error', () => { /* ignore write errors */ });
	const origOut = process.stdout.write.bind(process.stdout);
	const origErr = process.stderr.write.bind(process.stderr);
	(process.stdout as any).write = (chunk: any, enc?: any, cb?: any) => {
		stream.write(typeof chunk === 'string' ? chunk : Buffer.from(chunk));
		return origOut(chunk, enc, cb);
	};
	(process.stderr as any).write = (chunk: any, enc?: any, cb?: any) => {
		stream.write(typeof chunk === 'string' ? chunk : Buffer.from(chunk));
		return origErr(chunk, enc, cb);
	};
	return async () => {
		(process.stdout as any).write = origOut;
		(process.stderr as any).write = origErr;
		await new Promise<void>(resolve => {
			try { stream.end(() => resolve()); } catch { resolve(); }
		});
	};
}

/**
 * Simple advisory lock for cron-style jobs: create the lock file with O_EXCL
 * and record the pid. A stale lock (process gone) is reclaimed automatically.
 * Returns a release function, or undefined when the lock is held elsewhere.
 */
function acquireLock(file: string): (() => void) | undefined {
	const lockPath = expandHomePath(file);
	try { fs.mkdirSync(nodePath.dirname(lockPath), { recursive: true }); } catch { /* ignore */ }

	const tryCreate = (): number | undefined => {
		try {
			const fd = fs.openSync(lockPath, 'wx');
			fs.writeSync(fd, String(process.pid));
			fs.closeSync(fd);
			return process.pid;
		} catch (e: any) {
			if (e && e.code === 'EEXIST') return undefined;
			return process.pid; // unknown error: proceed rather than block the job
		}
	};

	if (tryCreate()) {
		return () => { try { fs.unlinkSync(lockPath); } catch { /* ignore */ } };
	}

	// Lock exists — is the owner still alive?
	let stale = false;
	try {
		const pid = parseInt(fs.readFileSync(lockPath, 'utf-8').trim(), 10);
		if (!pid || pid <= 0) {
			stale = true;
		} else {
			try { process.kill(pid, 0); } catch { stale = true; }
		}
	} catch { stale = true; }

	if (stale) {
		try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
		if (tryCreate()) {
			return () => { try { fs.unlinkSync(lockPath); } catch { /* ignore */ } };
		}
	}
	return undefined;
}

function writeJsonFile(file: string, data: unknown): void {
	try {
		const p = expandHomePath(file);
		fs.mkdirSync(nodePath.dirname(p), { recursive: true });
		fs.writeFileSync(p, JSON.stringify(data, null, 2));
	} catch (e) {
		console.error(`${C.yellow}[BATCH]${C.reset} failed to write result file ${file}: ${(e as Error).message}`);
	}
}

function mergeMcpSpecs(primary: McpServerSpec[], secondary: McpServerSpec[]): McpServerSpec[] {
	const out = [...primary];
	const seen = new Set(primary.map(s => s.name));
	for (const s of secondary) {
		if (!seen.has(s.name)) { out.push(s); seen.add(s.name); }
	}
	return out;
}

/**
 * Resolve which MCP servers to load:
 *   --mcp off            → none
 *   --mcp on             → config.yaml `mcp_servers` + ~/.agents/mcp.json
 *   --mcp a,b            → only the named servers from the merged set
 *   (no --mcp flag)      → config.yaml `mcp_servers` only (docs-compatible)
 */
function resolveMcpSpecs(resolved: ResolvedConfig, opts: CLIOptions): McpServerSpec[] {
	const mode = (opts.mcp || '').trim().toLowerCase();
	const fromConfig: McpServerSpec[] = (resolved.mcpServers || []).map(s => ({
		name: s.name, type: s.type, url: s.url, headers: s.headers,
		command: s.command, args: s.args, env: s.env, tools: s.tools,
	}));
	if (mode === 'off' || mode === 'false' || mode === 'none') return [];
	if (!mode) return fromConfig;
	const merged = mergeMcpSpecs(fromConfig, loadMcpServersFromJsonFile());
	if (mode === 'on' || mode === 'true' || mode === 'all') return merged;
	const want = new Set(mode.split(',').map(x => x.trim()).filter(Boolean));
	return merged.filter(s => want.has(s.name));
}

function mcpAllowTools(opts: CLIOptions): string[] | undefined {
	const raw = (opts.mcpTools || '').trim();
	if (!raw) return undefined;
	return raw.split(',').map(x => x.trim()).filter(Boolean);
}

/**
 * Creates a readline completer for tab-completion of REPL commands.
 *
 * Supported completions:
 *   /resume [partial]   → session IDs from current working directory
 *   /session [partial]  → session IDs
 *   /delete-session [partial] → session IDs
 *   /mode               → agent | plan | ask
 *   /profile [partial]  → available config profile names
 *   /skill [partial]    → available skill names
 *   /use-skill [partial] → available skill names
 *   /save [name]        → (no completion — free text name)
 */
function createCompleter(
	sessionManager: AgentSessionManager,
	_skillsLoader: SkillsLoader,
	taskLogManager?: TaskLogManager,
) {
	// All known slash commands (for prefix matching)
	const knownCommands = [
		'/resume', '/mode', '/profile', '/skill', '/use-skill',
		'/save', '/sessions', '/new', '/auto-save', '/btw',
		'/btw-undo', '/unbtw',
		'/stream', '/profiles', '/skills', '/parallel',
		'/continue', '/delete-session', '/help', '/cancel',
		'/tasks', '/task', '/delete-task',
	];

	return (line: string): [string[], string] => {
		// Only complete lines starting with '/'
		if (!line.startsWith('/')) {
			return [[], line];
		}

		const trimmed = line.trim();

		// ---- /resume <partial session id> ----
		const resumeMatch = trimmed.match(/^\/resume(\s+(\S*))?$/);
		if (resumeMatch) {
			const partial = (resumeMatch[2] || '').toLowerCase();
			const sessions = sessionManager.listSessions();
			const matches = sessions.filter(s =>
				s.id.toLowerCase().startsWith(partial) ||
				s.name.toLowerCase().includes(partial)
			);
			if (matches.length > 0) {
				const completions = matches.map(s => `/resume ${s.id}`);
				return [completions, line];
			}
			// No specific match: offer this directory's latest, which is what a bare
			// `/resume` would pick. Offering the global latest would suggest a session
			// from an unrelated project.
			const latest = sessionManager.getLatestSessionForCwd(process.cwd());
			if (latest && !partial) {
				return [[`/resume ${latest.id}`], line];
			}
			return [[], line];
		}

		// ---- /session <partial session id> ----
		const sessionMatch = trimmed.match(/^\/session(\s+(\S*))?$/);
		if (sessionMatch) {
			const partial = (sessionMatch[2] || '').toLowerCase();
			const sessions = sessionManager.listSessions();
			const matches = sessions.filter(s =>
				s.id.toLowerCase().startsWith(partial) ||
				s.name.toLowerCase().includes(partial)
			);
			if (matches.length > 0) {
				return [matches.map(s => `/session ${s.id}`), line];
			}
			return [[], line];
		}

		// ---- /delete-session <partial session id> ----
		const deleteMatch = trimmed.match(/^\/delete-session(\s+(\S*))?$/);
		if (deleteMatch) {
			const partial = (deleteMatch[2] || '').toLowerCase();
			const sessions = sessionManager.listSessions();
			const matches = sessions.filter(s =>
				s.id.toLowerCase().startsWith(partial) ||
				s.name.toLowerCase().includes(partial)
			);
			if (matches.length > 0) {
				return [matches.map(s => `/delete-session ${s.id}`), line];
			}
			return [[], line];
		}

		// ---- /task <partial task log id> ----
		const taskMatch = trimmed.match(/^\/task(\s+(\S*))?$/);
		if (taskMatch && taskLogManager) {
			const partial = (taskMatch[2] || '').toLowerCase();
			const logs = taskLogManager.listTaskLogs();
			const matches = logs.filter(t => t.id.toLowerCase().startsWith(partial));
			if (matches.length > 0) {
				return [matches.map(t => `/task ${t.id}`), line];
			}
			return [[], line];
		}

		// ---- /delete-task <partial task log id> ----
		const deleteTaskMatch = trimmed.match(/^\/delete-task(\s+(\S*))?$/);
		if (deleteTaskMatch && taskLogManager) {
			const partial = (deleteTaskMatch[2] || '').toLowerCase();
			const logs = taskLogManager.listTaskLogs();
			const matches = logs.filter(t => t.id.toLowerCase().startsWith(partial));
			if (matches.length > 0) {
				return [matches.map(t => `/delete-task ${t.id}`), line];
			}
			return [[], line];
		}

		// ---- /mode <partial> → agent, plan, ask ----
		const modeMatch = trimmed.match(/^\/mode(\s+(\S*))?$/);
		if (modeMatch) {
			const partial = (modeMatch[2] || '').toLowerCase();
			const modes = ['agent', 'plan', 'ask'];
			const matches = modes.filter(m => m.startsWith(partial));
			if (matches.length > 0) {
				return [matches.map(m => `/mode ${m}`), line];
			}
			return [modes.map(m => `/mode ${m}`), line];
		}

		// ---- /profile <partial profile name> ----
		const profileMatch = trimmed.match(/^\/profile(\s+(\S*))?$/);
		if (profileMatch) {
			const partial = (profileMatch[2] || '').toLowerCase();
			try {
				const profiles = listProfiles();
				const matches = profiles.filter(p =>
					p.name.toLowerCase().startsWith(partial)
				);
				if (matches.length > 0) {
					return [matches.map(p => `/profile ${p.name}`), line];
				}
				if (profiles.length > 0 && !partial) {
					return [profiles.map(p => `/profile ${p.name}`), line];
				}
			} catch {
				// config not available
			}
			return [[], line];
		}

		// ---- /skill <partial skill name> ----
		const skillMatch = trimmed.match(/^\/skill(\s+(\S*))?$/);
		if (skillMatch) {
			const partial = (skillMatch[2] || '').toLowerCase();
			const skills = _skillsLoader.skills;
			const matches = skills.filter(s =>
				s.name.toLowerCase().startsWith(partial)
			);
			if (matches.length > 0) {
				return [matches.map(s => `/skill ${s.name}`), line];
			}
			if (skills.length > 0 && !partial) {
				return [skills.map(s => `/skill ${s.name}`), line];
			}
			return [[], line];
		}

		// ---- /use-skill <partial skill name> ----
		const useSkillMatch = trimmed.match(/^\/use-skill(\s+(\S*))?$/);
		if (useSkillMatch) {
			const partial = (useSkillMatch[2] || '').toLowerCase();
			const skills = _skillsLoader.skills;
			const matches = skills.filter(s =>
				s.name.toLowerCase().startsWith(partial)
			);
			if (matches.length > 0) {
				return [matches.map(s => `/use-skill ${s.name}`), line];
			}
			if (skills.length > 0 && !partial) {
				return [skills.map(s => `/use-skill ${s.name}`), line];
			}
			return [[], line];
		}

		// ---- Partial command name completion ----
		// If user typed a partial command like /res, suggest matching commands
		const partialCmd = trimmed.split(/\s+/, 1)[0];
		const cmdMatches = knownCommands.filter(cmd =>
			cmd.startsWith(partialCmd) && cmd !== partialCmd
		);
		if (cmdMatches.length > 0) {
			return [cmdMatches, line];
		}

		return [[], line];
	};
}

interface CLIOptions {
	mode: AgentMode;
	streaming: boolean;
	parallel: boolean;
	tasks: string[];
	profile?: string;
	/** Override sampling temperature for this run (--temperature <float>). */
	temperature?: number;
	/** Override top-k sampling for this run (--top-k <int>, 0 = provider default). */
	topK?: number;
	/** Force shared agent memory on/off for this run (--memory on|off). */
	memory?: 'on' | 'off';
	showProfiles: boolean;
	showSkills: boolean;
	useSkill?: string;
	resumeLatest: boolean;
	listSessions: boolean;
	sessionId?: string;
	deleteSessionId?: string;
	listTaskLogs: boolean;
	taskLogId?: string;
	deleteTaskLogId?: string;
	// ---- batch / headless mode ----
	/** --batch: run the task(s) without the interactive REPL and exit. */
	batch?: boolean;
	/** --batch-log <file>: append the full run output to a file as well. */
	batchLog?: string;
	/** --batch-result <file>: write a JSON result summary (status/duration/log id). */
	batchResult?: string;
	/** --batch-timeout <seconds>: overall wall-clock limit (0 = unlimited). */
	batchTimeout?: number;
	/** --lock <file>: skip the run if another process holds this lock. */
	lockFile?: string;
	/** --cwd <dir>: change working directory before running. */
	cwd?: string;
	// ---- state directory control (keep automated runs out of ~/.agents) ----
	/** --state-dir <dir>: write sessions AND task logs under this directory. */
	stateDir?: string;
	/** --sessions-dir <dir>: override the sessions directory only. */
	sessionsDir?: string;
	/** --tasks-dir <dir>: override the task-log directory only. */
	tasksDir?: string;
	/** --no-session-save: never write session files (task logs unaffected). */
	noSessionSave?: boolean;
	// ---- deterministic tool layer (record/replay tool results) ----
	/** --tool-mock <off|record|replay>: mock read-only tool results. */
	toolMock?: string;
	/** --tool-mock-file <file>: JSON fixture to record into / replay from. */
	toolMockFile?: string;
	/** --tool-mock-tools <read|all|csv>: which tools the mock covers. */
	toolMockTools?: string;
	/** --tool-mock-strict: a replay miss fails instead of executing live. */
	toolMockStrict?: boolean;
	/** --step-timeout <ms>: override the per-tool-call timeout. */
	stepTimeout?: number;
	/** --mcp <off|on|name1,name2>: enable MCP servers for this run. */
	mcp?: string;
	/** --mcp-tools <a,b,c>: global MCP tool allowlist (intersected per server). */
	mcpTools?: string;
	/** --tracing <on|off>: force Langfuse tracing on/off for this run. */
	tracing?: 'on' | 'off';
	/** --self-scan [days]: print the self-evolution run evidence and exit. */
	selfScan?: number;
	// ---- multi-agent workflow (3 isolated slots + 2-reviewer voting) ----
	/** --multi-agent: run the work items through the 3-slot review workflow. */
	multiAgent?: boolean;
	/** --works-file <json>: JSON array of work items (id/title/description/target/repo/branch). */
	worksFile?: string;
	/** --isolation <worktree|copy|dir|container>: per-agent workspace isolation mode. */
	isolation?: string;
	/** --isolation-root <dir>: root directory holding one workspace per agent slot. */
	isolationRoot?: string;
	/** --container-image <image>: image used when --isolation container. */
	containerImage?: string;
	/** --max-review-rounds <n>: review/revision rounds before a work is rejected. */
	maxReviewRounds?: number;
	/** --python-path <dir>: virtualenv root injected into every agent env. */
	pythonPath?: string;
	/** --preload-libs <a,b>: shared libraries to LD_PRELOAD in every agent env. */
	preloadLibs?: string;
	/** --library-paths <a,b>: extra LD_LIBRARY_PATH entries for every agent env. */
	libraryPaths?: string;
	/** --isolation-env <K=V,K=V>: extra env vars applied to every agent env. */
	isolationEnv?: string;
	/** --no-tui: disable the split-screen multi-agent UI (plain line logs). */
	noTui?: boolean;
	/** --decompose: let the orchestrator split one task into sub-tasks (一拖 N). */
	decompose?: boolean;
	/** --auto-route: route simple prompts to the single-agent loop. */
	autoRoute?: boolean;
	/** --trace-show [sessionId]: print a run's audit trail (no id = list them). */
	traceShow?: string;
	// ---- per-run workspace (clone of the current repo) ----
	/** --workspace <clone|worktree|off>: how the per-run workspace is created. */
	workspace?: string;
	/** --workspace-root <dir>: root dir holding the per-run workspaces. */
	workspaceRoot?: string;
}

function parseArgs(): CLIOptions {
	const args = process.argv.slice(2);
	const opts: CLIOptions = {
		mode: AgentMode.Agent,
		streaming: false,
		parallel: false,
		tasks: [],
		showProfiles: false,
		showSkills: false,
		resumeLatest: false,
		listSessions: false,
		listTaskLogs: false,
	};

	let i = 0;
	while (i < args.length) {
		switch (args[i]) {
			case '--mode':
				i++;
				if (args[i] === 'plan') opts.mode = AgentMode.Plan;
				else if (args[i] === 'ask') opts.mode = AgentMode.Ask;
				else opts.mode = AgentMode.Agent;
				break;
			case '--stream':
				opts.streaming = true;
				break;
			case '--parallel':
				opts.parallel = true;
				break;
			case '--profile':
				i++;
				opts.profile = args[i];
				break;
			case '--temperature':
				i++;
				opts.temperature = parseFloat(args[i]);
				break;
			case '--top-k':
				i++;
				opts.topK = parseInt(args[i], 10);
				break;
			case '--memory':
				i++;
				opts.memory = args[i] === 'on' ? 'on' : 'off';
				break;
			case '--tracing':
				i++;
				opts.tracing = args[i] === 'on' ? 'on' : 'off';
				break;
			case '--self-scan': {
				// Optional days argument; `--self-scan 30` or a bare `--self-scan`.
				const next = args[i + 1];
				if (next !== undefined && /^\d+$/.test(next)) { opts.selfScan = parseInt(next, 10); i++; }
				else opts.selfScan = 0;   // 0 = use the configured window
				break;
			}
			case '--multi-agent':
				opts.multiAgent = true;
				break;
			case '--no-multi-agent':
				opts.multiAgent = false;
				break;
			case '--works-file':
				i++;
				opts.worksFile = args[i];
				break;
			case '--isolation':
				i++;
				opts.isolation = args[i];
				break;
			case '--isolation-root':
				i++;
				opts.isolationRoot = args[i];
				break;
			case '--container-image':
				i++;
				opts.containerImage = args[i];
				break;
			case '--max-review-rounds':
				i++;
				opts.maxReviewRounds = parseInt(args[i], 10) || undefined;
				break;
			case '--python-path':
				i++;
				opts.pythonPath = args[i];
				break;
			case '--preload-libs':
				i++;
				opts.preloadLibs = args[i];
				break;
			case '--library-paths':
				i++;
				opts.libraryPaths = args[i];
				break;
			case '--isolation-env':
				i++;
				opts.isolationEnv = args[i];
				break;
			case '--no-tui':
				opts.noTui = true;
				break;
			case '--decompose':
				opts.decompose = true;
				break;
			case '--auto-route':
				opts.autoRoute = true;
				break;
			case '--workspace':
				i++;
				opts.workspace = args[i];
				break;
			case '--no-workspace':
				opts.workspace = 'off';
				break;
			case '--workspace-root':
				i++;
				opts.workspaceRoot = args[i];
				break;
			case '--trace-show': {
				// Optional id: `--trace-show <id>` prints that run, a bare
				// `--trace-show` lists the traces under the isolation root.
				const next = args[i + 1];
				if (next !== undefined && !next.startsWith('-')) { opts.traceShow = next; i++; }
				else opts.traceShow = '';
				break;
			}
			case '--profiles':
				opts.showProfiles = true;
				break;
			case '--skills':
				opts.showSkills = true;
				break;
			case '--use-skill':
				i++;
				opts.useSkill = args[i];
				break;
			case '--session':
				i++;
				opts.sessionId = args[i];
				break;
			case '--resume':
				opts.resumeLatest = true;
				break;
			case '--sessions':
				opts.listSessions = true;
				break;
			case '--delete-session':
				i++;
				opts.deleteSessionId = args[i];
				break;
			case '--tasks':
				opts.listTaskLogs = true;
				break;
			case '--task':
				i++;
				opts.taskLogId = args[i];
				break;
			case '--delete-task':
				i++;
				opts.deleteTaskLogId = args[i];
				break;
			case '--batch':
				opts.batch = true;
				break;
			case '--batch-log':
				i++;
				opts.batchLog = args[i];
				break;
			case '--batch-result':
				i++;
				opts.batchResult = args[i];
				break;
			case '--batch-timeout':
				i++;
				opts.batchTimeout = parseInt(args[i], 10) || 0;
				break;
			case '--lock':
				i++;
				opts.lockFile = args[i];
				break;
			case '--cwd':
				i++;
				opts.cwd = args[i];
				break;
			case '--state-dir':
				i++;
				opts.stateDir = args[i];
				break;
			case '--sessions-dir':
				i++;
				opts.sessionsDir = args[i];
				break;
			case '--tasks-dir':
				i++;
				opts.tasksDir = args[i];
				break;
			case '--no-session-save':
				opts.noSessionSave = true;
				break;
			case '--tool-mock':
				i++;
				opts.toolMock = args[i] || 'record';
				break;
			case '--tool-mock-file':
				i++;
				opts.toolMockFile = args[i];
				break;
			case '--tool-mock-tools':
				i++;
				opts.toolMockTools = args[i];
				break;
			case '--tool-mock-strict':
				opts.toolMockStrict = true;
				break;
			case '--step-timeout':
				i++;
				opts.stepTimeout = parseInt(args[i], 10) || 0;
				break;
			case '--mcp':
				i++;
				opts.mcp = args[i] || 'on';
				break;
			case '--mcp-tools':
				i++;
				opts.mcpTools = args[i];
				break;
			case '--help':
				printHelp();
				process.exit(0);
			case '--version':
			case '-v':
				printVersion();
				process.exit(0);
			default:
				opts.tasks.push(args[i]);
		}
		i++;
	}

	return opts;
}

declare const __AGENT_VERSION__: string;
const AGENT_VERSION = __AGENT_VERSION__;

function printVersion() {
	console.log(`code-agent v${AGENT_VERSION}`);
	// Print WHERE this copy lives. A stale install earlier on PATH is the usual
	// reason `code-agent --version` keeps reporting an old number after
	// `npm install <tgz>`: this line shows which file actually ran.
	console.log(`path: ${__filename}`);
	console.log(`node: ${process.version} (${process.platform}-${process.arch})`);
}

function printHelp() {
	console.log(`
${C.bold}CodeAgent - VS Code Agent Mode CLI${C.reset}

Usage:
  agent-cli [options] "task description"

Options:
  --mode <agent|plan|ask>     Set agent mode (default: agent)
  --stream                    Enable streaming output
  --parallel "t1" "t2"        Run multiple tasks in parallel
  --multi-agent "w1" "w2"     Run work items through 3 isolated agents; the
                              other two review each work and must both vote +1
                              before it is finalized (Gerrit patch / Gitee MR
                              + CI). A -1 reason is fed back for revision.
                              DEFAULT ON: a single task still gets 3 agents
                              (1 works, 2 review). Use --no-multi-agent to run
                              the classic single-agent loop instead.
  --no-multi-agent            Disable the default multi-agent workflow
  --workspace <mode>          Per-run workspace: clone|worktree|off. DEFAULT
                              clone: the current repo is cloned into
                              ~/.agents/workspaces/<repo>-<hash>/<stamp> and the
                              agent edits/builds/tests THERE, so the repo you
                              launched in is never written to and two agents on
                              the same repo cannot collide.
  --no-workspace              Run in place (no workspace clone)
  --workspace-root <dir>      Root dir for the per-run workspaces
  --works-file <json>         JSON array of work items for --multi-agent
  --isolation <mode>          Per-agent isolation: worktree|copy|dir|container
  --isolation-root <dir>      Root dir for per-agent workspaces (default .multi-agent)
  --container-image <image>   Image used when --isolation container
  --max-review-rounds <n>     Review/revision rounds before a work is rejected
  --python-path <dir>         Virtualenv root injected into every agent env
  --preload-libs <a,b>        Shared libraries to LD_PRELOAD in every agent env
  --library-paths <a,b>       Extra LD_LIBRARY_PATH entries for every agent env
  --isolation-env <K=V,K=V>   Extra env vars applied to every agent env
  --no-tui                    Disable the split-screen multi-agent UI
  --decompose                 Let the orchestrator split one task into sub-tasks
                              (一拖 N) before dispatching them
  --auto-route                Route simple / single-point prompts to the
                              single-agent loop instead of spawning 3 agents
  --trace-show [sessionId]    Print a multi-agent run's audit trail (no id =
                              list the traces on disk)
  --profile <name>            Use a specific config profile
  --profiles                  List available config profiles
  --skills                    List loaded skills
  --use-skill <name>          Activate a specific skill for this session
  --session <id>              Resume a specific session by ID
  --resume                    Resume the most recent session in the
                              CURRENT DIRECTORY (pass --session <id> to pick
                              one from another directory)
  --sessions                  List saved sessions
  --delete-session <id>       Delete a session
  --tasks                     List saved task logs
  --task <id>                 View a specific task log
  --delete-task <id>          Delete a task log
  --temperature <float>       Override sampling temperature (default from config)
  --top-k <int>               Override top-k sampling; 0 = provider default
  --memory <on|off>           Force shared agent memory on/off for this run
  --tracing <on|off>          Force Langfuse tracing on/off (LANGFUSE_* keys)
  --self-scan [days]          Print self-evolution evidence from your own run
                              history (tool failures, run signals) and exit
  --batch                     Headless: run the task(s), then exit (no REPL)
  --batch-log <file>          Also append all run output to <file>
  --batch-result <file>       Write a JSON result summary to <file>
  --batch-timeout <seconds>   Overall wall-clock limit for the run (0 = unlimited)
  --lock <file>               Skip the run if another process holds the lock
  --cwd <dir>                 Change working directory before running
  --step-timeout <ms>         Override the per-tool-call timeout
  --state-dir <dir>           Write sessions AND task logs under <dir>
                              (keeps benchmark runs out of ~/.agents)
  --sessions-dir <dir>        Override the sessions directory only
  --tasks-dir <dir>           Override the task-log directory only
  --no-session-save           Never write session files (task logs unaffected)
  --tool-mock <off|record|replay>  Record/replay tool results for repeatable
                              regression runs (default: off)
  --tool-mock-file <json>     Fixture to record into / replay from
                              (default: <state-dir>/tool-mocks/default.json)
  --tool-mock-tools <read|all|csv>  Tools the mock covers (default: read-only)
  --tool-mock-strict          A replay miss fails instead of executing live
  --mcp <off|on|a,b>          Load MCP servers (on = config.yaml + mcp.json)
  --mcp-tools <a,b,c>         Only expose these MCP tools (global allowlist)
  --help                      Show this help
  --version, -v               Show version

Batch / Cron:
  code-agent --batch --use-skill <skill> --cwd <dir> "do the whole workflow"
    Runs one-shot, no TTY required, and exits 0 on success / 1 on failure
    (124 on --batch-timeout). Combine with --batch-log/--batch-result to keep a
    durable record, and --lock to prevent overlapping scheduled runs.

MCP tools:
  Skills such as dolphin-mcp / caps-llvm-nda-daily call external MCP tools.
  Pass --mcp on to load servers from config.yaml mcp_servers and
  ~/.agents/mcp.json. Without --mcp only config.yaml mcp_servers load.
  Restrict the exposed tool set with --mcp-tools (recommended: some gateways
  advertise 180+ tools). A per-server "tools: [...]" entry is honoured too.

Session Management:
  Sessions persist your agent conversation context across restarts.
  - Auto-save: after each run, the session is saved automatically.
  - REPL commands: /save, /sessions, /resume, /new, /auto-save
  - Tab-completion: press Tab to auto-complete /resume, /mode, /profile, /skill, etc.
  - Storage: ~/.agents/sessions/ (redirect with --state-dir / --sessions-dir,
    or switch off with --no-session-save; env AGENT_STATE_DIR / AGENT_SESSIONS_DIR
    / AGENT_SAVE_SESSIONS, or config.yaml storage: block)

Task Logs (for troubleshooting):
  - Auto-save: after each task, a detailed execution log is saved automatically.
  - Includes: LLM requests/responses, tool calls with arguments and results, timings.
  - REPL commands: /tasks, /task <id>, /delete-task <id>
  - Storage: ~/.agents/tasks/ (redirect with --state-dir / --tasks-dir, env
    AGENT_STATE_DIR / AGENT_TASKS_DIR, or config.yaml storage: block)

Deterministic tool layer (regression benchmarks):
  --tool-mock record --tool-mock-file /tmp/bm/001.json "task"   # record once
  --tool-mock replay --tool-mock-file /tmp/bm/001.json "task"   # same results
  Only read-only tools are mocked by default (read_file, list_directory,
  search_text, search_files, search_content); write/edit/terminal keep running
  for real so the workspace verifications still hold. Workspace and home paths
  are tokenized in the fixture, so it replays in a fresh temp workspace.

Intervention:
  /btw <hint>    While the agent is running, inject a hint into its reasoning
                 for subsequent turns. While idle, treat it as a direct prompt
                 and respond immediately. Useful for course-correcting or adding
                 context mid-session.
                 An instruction that CONFLICTS with (or replaces) the running
                 task — e.g. "取消刚才的任务，改为基于最新版本重新执行" — is detected
                 automatically: the in-flight tool call is aborted, the running
                 plan is dropped, and the agent pivots to the new instruction.
  /btw cancel    Cancel the currently running tool (e.g., a long build or
                 poll). The agent will continue with the next step.
  /btw-undo [all]  Take back /btw hints that are still steering the context
                 (alias /unbtw). Retracts the newest hint, or every live hint
                 with "all". It removes the injected User message, strips the
                 "## User Intervention (via /btw)" block out of the system
                 prompt, drops hints that were queued but never sent, and
                 restores the original task anchor when a hint superseded it.
                 Works while idle AND while a task runs. Hints already folded
                 into a compaction summary cannot be removed individually —
                 the reply says so instead of pretending.
  /skill         Type /skill with NO name to clear the skill activated this
                 session (same for /use-skill).

While a task is running (no need to wait for it to finish):
  Immediate   /mode /stream /tasks /task /sessions /skills /save /help /cancel,
              /btw-undo /unbtw /profiles /delete-task /delete-session,
              and exit / quit.
              These only touch REPL state or signal the agent, so they run
              concurrently with the agent.
  Queued      A plain prompt is put in the queue and run right after the current
              task (two prompts cannot share one context window).
  Refused     /profile /resume /new /parallel /skill — rejected with a reason,
              because running them mid-task would leave the loop on a disposed
              provider or rewrite the history it is still writing. /btw cancel
              first, then run them.

Modes:
  agent   Full autonomy: read, write, edit files, run commands
  plan    Generate implementation plan without executing
  ask     Read-only: explore codebase and answer questions

Config (searched in order):
  1. CLI flags / env vars (OPENAI_API_KEY, LLM_MODEL, etc.)
  2. ./config.yaml
  3. ~/.agents/config.yaml
`);
}

/**
 * Langfuse observability, initialized once in `main()`.
 *
 * A module-level handle (rather than a parameter threaded through every mode)
 * because all four entry points — interactive, batch, parallel, single task —
 * share the same tracing configuration for the process.
 */
let tracing: IAgentTracing = NOOP_TRACING;
/** Flushes and shuts the Langfuse processor down (set once tracing is up). */
let tracingFlush: (() => Promise<void>) | undefined;

/**
 * Self-evolution config, resolved once per process (config.yaml is read by both
 * the tool registry and the system prompt, and must not be re-read per task).
 */
let _selfUpdateConfig: SelfUpdateConfig | undefined;
function selfUpdateConfig(): SelfUpdateConfig {
	return (_selfUpdateConfig ??= loadSelfUpdateConfig());
}

/** Flush pending spans before the process exits (batched export). */
async function flushTracing(): Promise<void> {
	const flush = tracingFlush;
	tracingFlush = undefined;
	if (flush) await flush();
}

/**
 * Resolve the tracing configuration, load the SDK and report the outcome.
 *
 * Always best-effort: a missing SDK, bad keys or an unreachable Langfuse leaves
 * the agent fully functional with tracing disabled.
 */
async function setupTracing(release: string, cliOverride?: 'on' | 'off'): Promise<void> {
	tracing = initTracingFromConfig(cliOverride, release);

	if (!tracing.enabled) {
		if (cliOverride !== 'off') {
			console.log(`${C.dim}[TRACING] off — ${tracing.reason}${C.reset}`);
		}
		return;
	}

	const ok = await tracing.init();
	if (!ok) {
		console.log(`${C.yellow}[TRACING]${C.reset} Langfuse SDK failed to load — tracing disabled for this run`);
		tracing = NOOP_TRACING;
		return;
	}

	console.log(`${C.green}[TRACING]${C.reset} Langfuse tracing enabled: ${tracing.describe?.() ?? ''}`);

	// Spans are batched; flush before the process exits or a short run loses
	// its trace entirely (a Langfuse best-practice requirement).
	tracingFlush = () => tracing.shutdown();
	// `beforeExit` covers every clean return; the explicit `process.exit()` paths
	// (batch mode, REPL quit) call flushTracing() themselves, and signals are
	// handled here so a Ctrl-C doesn't drop the trace.
	process.once('beforeExit', () => { void flushTracing(); });
	process.once('SIGINT', () => { void flushTracing().finally(() => process.exit(130)); });
	process.once('SIGTERM', () => { void flushTracing().finally(() => process.exit(143)); });
}

async function createServices(resolved: ResolvedConfig, memoryOverride?: 'on' | 'off', opts?: CLIOptions, workDir?: string) {
	const config = resolved.agentConfig;
	if (!config.apiKey) {
		console.error(`${C.red}No API key found. Set OPENAI_API_KEY, or configure apiKey in ~/.agents/models.json or config.yaml.${C.reset}`);
		process.exit(1);
	}

	// `workDir` is the per-run workspace (a clone of the repo the user launched
	// in). Every file/terminal tool is rooted there, so the agent's edits,
	// builds and tests never touch the launch repo. Defaults to the launch dir
	// for callers that run in place (--no-workspace, non-git dirs).
	const cwd = workDir || process.cwd();

	const llmProvider = LLMProviderFactory.create(config);
	const fileService = new NodeFileService();
	const searchService = new NodeSearchService();
	const terminalService = new NodeTerminalService(cwd);

	const toolRegistry = new ToolRegistry();
	const workspaceRoot = URI.file(cwd);
	toolRegistry.register(new ReadFileTool(fileService));
	toolRegistry.register(new WriteFileTool(fileService));
	toolRegistry.register(new EditFileTool(fileService));
	toolRegistry.register(new ListDirectoryTool(fileService));
	toolRegistry.register(new SearchTextTool(searchService, workspaceRoot));
	toolRegistry.register(new SearchFilesTool(searchService, workspaceRoot));
	toolRegistry.registerAlias('search_content', 'search_text');
	// The checklist is registered by the AgentLoop (it owns the list and the
	// onDidUpdateTodos event the host renders from), not here.
	toolRegistry.register(new RunTerminalTool(terminalService, cwd));
	toolRegistry.register(new PollTool(terminalService, cwd));

	// ---- Skill management ("Skills of Skills"): catalog / create / update ----
	// Ports dsh-run2skill's skill packaging logic so the agent can manage its own
	// skill library using canonical SKILL.md files (see agentSkillFactory.ts).
	const skillDirs = resolved.skillsDirs && resolved.skillsDirs.length > 0
		? resolved.skillsDirs
		: [defaultSkillsDir()];
	toolRegistry.register(new SkillCatalogTool(skillDirs));
	toolRegistry.register(new CreateSkillTool(skillDirs));
	toolRegistry.register(new UpdateSkillTool(skillDirs));

	// ---- Self-evolution (RSI): inspect own run history, release own fixes ----
	// The read-only scan is on by default; the release gate stays opt-in because
	// it writes to the repository and can push.
	const selfUpdate = selfUpdateConfig();
	if (selfUpdate.enabled) {
		toolRegistry.register(new SelfScanTool(selfUpdate));
		const releaseNote = selfUpdate.allowRelease
			? `release ON${selfUpdate.allowPush ? ' + push' : ' (no push)'}`
			: 'release OFF (self_update.allow_release)';
		console.log(`${C.green}[SELF]${C.reset} self-evolution: evidence scan ON, ${releaseNote}`);
		if (selfUpdate.allowRelease) {
			toolRegistry.register(new AgentReleaseTool(selfUpdate));
		}
	}

	// ---- Shared memory (tdai_agent_mem) ----
	// Tools + auto recall/capture are enabled when config.yaml `memory:` or
	// ~/.agents/mcp.json `mcpServers.tdai_agent_mem` is present.
	// --memory off forces the feature off (deterministic benchmarks); --memory on
	// forces it on when the config exists.
	const memoryConfig = memoryOverride === 'off' ? undefined : loadMemoryConfig();
	let memoryClient: MemoryClient | undefined;
	if (memoryConfig) {
		// The workspace directory is what L1 memories are tagged with / scoped by.
		// In the CLI the workspace IS the working directory the agent was launched in.
		// Deliberately the LAUNCH dir, not the per-run workspace clone: memories
		// belong to the project, and a throwaway clone path would hide every
		// memory written by earlier runs in the same repo.
		memoryClient = new MemoryClient(memoryConfig, { workspaceDir: process.cwd() });
		toolRegistry.register(new MemorySearchTool(memoryClient));
		toolRegistry.register(new ConversationSearchTool(memoryClient));
		toolRegistry.register(new MemoryReadTool(memoryClient));
		toolRegistry.register(new MemoryWriteTool(memoryClient));
		const who = memoryConfig.username || memoryConfig.userId;
		console.log(`${C.green}[MEMORY]${C.reset} Shared memory enabled (tdai_agent_mem): user=${who || '?'} endpoint=${memoryConfig.endpoint} service=${memoryConfig.serviceId}`);
		console.log(`${C.dim}  Tools: tdai_memory_search / tdai_conversation_search / tdai_read_file / tdai_memory_write${C.reset}`);
		console.log(`${C.dim}  L1 workspace scope: ${memoryClient.workspaceScope} @ ${memoryClient.workspaceDir || '(unknown)'}${C.reset}`);
		if (memoryConfig.recall) console.log(`${C.dim}  Auto-recall: on | Auto-capture L0: ${memoryConfig.capture ? 'on' : 'off'}${C.reset}`);
	}

	const checkpointManager = new AgentCheckpointManager(fileService);

	// ---- MCP servers (opt-in via --mcp) ----
	// Exposes external MCP tools (dolphin pipeline/gerrit/gitlab, opendisplay …)
	// so skills that reference them work in the CLI exactly as in the IDE host.
	let mcpTransports: unknown[] = [];
	if (opts) {
		const specs = resolveMcpSpecs(resolved, opts);
		if (specs.length > 0) {
			try {
				const { count, transports } = await registerMcpTools(
					toolRegistry, specs,
					msg => console.log(`${C.cyan}${msg}${C.reset}`),
					{ allowTools: mcpAllowTools(opts), skipServers: ['tdai_agent_mem'] },
				);
				mcpTransports = transports;
				console.log(`${C.green}[MCP]${C.reset} ${count} tool(s) registered from ${specs.length} server(s)`);
			} catch (e) {
				console.log(`${C.yellow}[MCP]${C.reset} failed to load MCP servers: ${(e as Error).message}`);
			}
		}
	}

	// ---- Deterministic tool layer (record / replay) ----
	// Opt-in: --tool-mock record|replay (or AGENT_TOOL_MOCK). Read-only tools are
	// mocked by default; the fixture lives at <state-dir>/tool-mocks/default.json
	// unless --tool-mock-file points elsewhere. Recording/replaying keeps a
	// regression run's tool results identical, so changed benchmark numbers come
	// from the agent, not from filesystem ordering or temp paths.
	const mockOptions = resolveToolMockOptions(
		{
			mode: opts?.toolMock,
			file: opts?.toolMockFile,
			tools: opts?.toolMockTools,
			strict: opts?.toolMockStrict,
		},
		process.env,
		storageSettings().stateDir,
	);
	if (mockOptions.mode !== 'off') {
		try {
			const store = new ToolMockStore(mockOptions);
			const wrapped = installToolMock(toolRegistry, store, msg => console.log(`${C.magenta}[MOCK]${C.reset} ${msg}`));
			if (wrapped === 0) {
				console.log(`${C.yellow}[MOCK]${C.reset} no tool matched "${mockOptions.tools?.join(',') ?? 'all'}" — mock inactive`);
			} else if (mockOptions.mode === 'replay') {
				const hint = store.entryCount === 0
					? ' (fixture is EMPTY — every call will execute live and be recorded; run once with --tool-mock record first)'
					: ` (${store.entryCount} recorded result(s))`;
				console.log(`${C.dim}[MOCK] replay${mockOptions.strict ? ' strict' : ''}${hint}${C.reset}`);
			}
		} catch (e) {
			console.log(`${C.yellow}[MOCK]${C.reset} failed to initialise the tool mock: ${(e as Error).message}`);
		}
	}

	return { config, llmProvider, toolRegistry, checkpointManager, memoryClient, mcpTransports };
}

function attachAgentListeners(agentLoop: AgentLoop, opts: CLIOptions, onStatus?: (status: string) => void, workDir?: string) {
	if (opts.streaming) {
		agentLoop.onDidStreamToken(token => {
			process.stdout.write(token);
		});
	}

	agentLoop.onDidReceiveMessage(msg => {
		if (msg.role === MessageRole.Assistant) {
			if (msg.reasoningContent) {
				log(C.dim, 'THINKING', formatReasoningForLog(msg.reasoningContent));
			}
			if (msg.toolCalls && msg.toolCalls.length > 0) {
				for (const tc of msg.toolCalls) {
					const argsStr = JSON.stringify(tc.arguments).substring(0, 120);
					log(C.cyan, 'TOOL', `${tc.name}(${argsStr}...)`);
				}
				// The pinned footer shows which tool is running, so a long build
				// does not look like a hung prompt.
				onStatus?.(formatFooterStatus({
					mode: 'Agent',
					running: true,
					tool: msg.toolCalls.map(tc => tc.name).join(', '),
				}));
			}
			if (msg.content && !opts.streaming) {
				log(C.green, 'AGENT', msg.content);
			}
		} else if (msg.role === MessageRole.Tool) {
			const truncated = msg.content.length > 500
				? msg.content.substring(0, 500) + `\n... (${msg.content.length} chars)`
				: msg.content;
			log(C.yellow, 'RESULT', truncated);
		} else if (msg.role === MessageRole.User) {
			log(C.blue, 'USER', msg.content);
		}
	});

	// Model switches must never be silent: an answer produced by the 保底 model
	// (or by a scenario-routed model) looks wrong for reasons the user cannot see.
	agentLoop.setModelSwitchLogger(e => {
		const color = e.reason === 'primary-recovered' ? C.green : e.toFallback ? C.yellow : C.magenta;
		console.log(`${color}${C.bold}${formatModelSwitch(e)}${C.reset}`);
	});

	agentLoop.onDidError(err => log(C.red, 'ERROR', err.message));

	// One color decision for every display-only card (diffs + checklist).
	const colorDiff = ansiColorEnabled();

	// ---- Task checklist (todo_write) ----
	// Rendered for the human between turns so a long run shows progress instead of
	// an endless stream of tool calls. Like the diff card, it never enters the
	// model's context — the model gets a plain confirmation from the tool itself.
	agentLoop.onDidUpdateTodos(todos => {
		if (todos.length === 0) {
			process.stdout.write(`\n${C.dim}Plan cleared.${C.reset}\n`);
			return;
		}
		const rendered = formatTodoList(todos, { color: colorDiff });
		if (rendered) process.stdout.write(`\n${rendered}\n`);
	});

	// ---- File-mutation diffs ----
	// Every other coding agent shows what it changed; `edit_file`/`write_file`
	// used to answer only "Replaced 1 occurrence(s)" / "wrote N lines". The card
	// is display-only (it never enters the model's context), so it is rendered
	// here with the host's own color + path decisions.
	agentLoop.onDidReceiveToolDiff(toolDiff => {
		const displayPath = displayPathFor(toolDiff.path, workDir || process.cwd(), nodePath.sep);
		const card = colorDiff
			? renderFileDiffAnsi(toolDiff, { color: true, displayPath })
			: renderFileDiffPlain(toolDiff, displayPath);
		if (!card) return;
		process.stdout.write(`\n${card}\n`);
	});

	agentLoop.onDidComplete(() => console.log(`\n${C.dim}--- Task completed ---${C.reset}\n`));
}
async function runParallelMode(tasks: string[], resolved: ResolvedConfig, memoryOverride?: 'on' | 'off', opts?: CLIOptions) {
	const { config, llmProvider, toolRegistry, checkpointManager, memoryClient } = await createServices(resolved, memoryOverride, opts);

	// Each parallel task goes through the same attachment expansion as a REPL
	// prompt, so `--parallel "/tmp/a.log" "analyse /tmp/b.csv"` inlines both files.
	const prepared = tasks
		.map(t => expandInputAttachments(t))
		.filter(r => !r.suppressed && r.prompt.trim().length > 0)
		.map(r => r.prompt);
	if (prepared.length === 0) {
		console.error(`${C.red}[PARALLEL]${C.reset} no task left: every input was an unreadable dropped path`);
		return;
	}
	tasks = prepared;

	console.log(`\n${C.bold}${C.magenta}=== Parallel Agent Mode ===${C.reset}`);
	console.log(`${C.dim}Running ${tasks.length} tasks concurrently (max 4)${C.reset}\n`);

	const modelRouter = new ModelRouter(resolved.modelRouting, resolved.profiles, config);

	const taskLogManager = new TaskLogManager();
	const manager = new ParallelAgentManager(config, llmProvider, toolRegistry, process.cwd(), checkpointManager, 4, modelRouter, memoryClient, tracing);

	manager.onDidTaskStart(task => {
		log(C.cyan, `TASK ${task.id.slice(-6)}`, `Started: ${task.description.substring(0, 80)}`);
	});

	manager.onDidTaskComplete(result => {
		const status = result.success ? `${C.green}OK` : `${C.red}FAIL`;
		log(status, `TASK ${result.taskId.slice(-6)}`, `${result.success ? 'Completed' : 'Failed'} in ${result.durationMs}ms`);
		if (result.error) {
			log(C.red, 'ERROR', result.error);
		}
	});

	const results = await manager.runParallel(tasks);

	console.log(`\n${C.bold}=== Results ===${C.reset}`);
	for (const result of results) {
		const task = manager.getTask(result.taskId);
		const status = result.success ? `${C.green}OK${C.reset}` : `${C.red}FAIL${C.reset}`;
		console.log(`  ${status} [${result.durationMs}ms] ${task?.description.substring(0, 60) || result.taskId}`);
		const agentMessages = result.messages.filter(m => m.role === MessageRole.Assistant && m.content);
		if (agentMessages.length > 0) {
			const lastMsg = agentMessages[agentMessages.length - 1];
			console.log(`    ${C.dim}${lastMsg.content.substring(0, 100)}${C.reset}`);
		}
		// Save task log for each parallel task
		if (result.taskLog) {
			taskLogManager.saveTaskLog(result.taskLog);
			console.log(`    ${C.dim}[Task log: ${result.taskLog.id}]${C.reset}`);
		}
	}

	manager.dispose();
}

// ---------------------------------------------------------------------------
// Multi-agent workflow mode (--multi-agent)
// ---------------------------------------------------------------------------

/**
 * Should this prompt go through the multi-agent workflow?
 *
 * `--multi-agent` / `--no-multi-agent` always win. Otherwise the config decides:
 * with `multi_agent.auto_route: true` a simple, single-point prompt runs on the
 * single-agent loop (shorter context, no 3x overhead) and only long /
 * cross-domain / cross-repo tasks get the 一拖 N workflow. With auto-routing
 * off (the default) every prompt is multi-agent, as before.
 */
function routeToMultiAgent(opts: CLIOptions, resolved: ResolvedConfig, prompt: string): boolean {
	if (opts.multiAgent === true) return true;
	if (opts.multiAgent === false) return false;
	if (!resolved.multiAgent.enabled) return false;
	const autoRoute = opts.autoRoute === true || resolved.multiAgent.autoRoute;
	if (!autoRoute) return true;
	const decision = shouldUseMultiAgent(prompt);
	if (!decision.useMultiAgent) {
		console.log(`${C.dim}[ROUTE] single-agent: ${decision.reason}${C.reset}`);
	}
	return decision.useMultiAgent;
}

/** Load work items from --works-file (JSON array) or the positional tasks. */
function loadWorkItems(opts: CLIOptions): IWorkItem[] {
	if (opts.worksFile) {
		try {
			const raw = fs.readFileSync(opts.worksFile, 'utf-8');
			const parsed = JSON.parse(raw);
			const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.works) ? parsed.works : []);
			return list.map((w: any, i: number) => ({
				id: String(w.id || `work-${i + 1}`),
				title: String(w.title || w.id || `Work ${i + 1}`),
				description: String(w.description || w.task || w.title || ''),
				target: w.target === 'gerrit' || w.target === 'gitee' ? w.target : 'none',
				repo: w.repo ? String(w.repo) : undefined,
				branch: w.branch ? String(w.branch) : undefined,
				metadata: w.metadata,
			}));
		} catch (err) {
			console.error(`${C.red}[MULTI]${C.reset} failed to read --works-file ${opts.worksFile}: ${(err as Error).message}`);
			return [];
		}
	}
	return opts.tasks
		.map(t => expandInputAttachments(t))
		.filter(r => !r.suppressed && r.prompt.trim().length > 0)
		.map((r, i) => ({
			id: `work-${i + 1}`,
			title: r.prompt.split('\n')[0].slice(0, 80),
			description: r.prompt,
			target: 'none' as const,
		}));
}

/** Merge CLI isolation flags over config.yaml `multi_agent.isolation`. */
function buildIsolationSpec(opts: CLIOptions, ma: ResolvedConfig['multiAgent'], cwd: string): IIsolationSpec {
	const mode = (opts.isolation || ma.isolation.mode) as IIsolationSpec['mode'];
	const rootDir = nodePath.resolve(cwd, opts.isolationRoot || ma.isolation.rootDir);
	const env: Record<string, string> = { ...ma.isolation.env };
	if (opts.isolationEnv) {
		for (const pair of opts.isolationEnv.split(',')) {
			const idx = pair.indexOf('=');
			if (idx > 0) env[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
		}
	}
	const splitList = (v?: string) => (v ? v.split(',').map(s => s.trim()).filter(Boolean) : []);
	return {
		mode,
		baseDir: cwd,
		rootDir,
		containerImage: opts.containerImage || ma.isolation.containerImage,
		pythonPath: opts.pythonPath || ma.isolation.pythonPath,
		preloadLibs: [...ma.isolation.preloadLibs, ...splitList(opts.preloadLibs)],
		libraryPaths: [...ma.isolation.libraryPaths, ...splitList(opts.libraryPaths)],
		env,
	};
}

/** Merge CLI workspace flags over config.yaml `workspace:`. */
function buildWorkspaceSpec(opts: CLIOptions, resolved: ResolvedConfig, cwd: string): IWorkspaceSpec {
	const ws = resolved.workspace;
	const raw = (opts.workspace || ws.mode) as WorkspaceMode;
	const mode: WorkspaceMode = raw === 'clone' || raw === 'worktree' || raw === 'off' ? raw : 'clone';
	return {
		mode: ws.enabled ? mode : 'off',
		baseDir: cwd,
		rootDir: nodePath.resolve(cwd, opts.workspaceRoot || ws.rootDir),
		carryDirty: ws.carryDirty,
		keep: ws.keep,
	};
}

/**
 * Create the per-run workspace (a clone of the current repo) and report it.
 *
 * Returns `undefined` when the feature is off or the launch dir is not a git
 * repo — the caller then runs in place, which is the old behaviour.
 */
function openRunWorkspace(opts: CLIOptions, resolved: ResolvedConfig, label: string): IAgentWorkspace | undefined {
	const spec = buildWorkspaceSpec(opts, resolved, process.cwd());
	if (spec.mode === 'off') {
		console.log(`${C.dim}[WORKSPACE] off — running in place (${process.cwd()})${C.reset}`);
		return undefined;
	}
	const ws = createAgentWorkspace(spec);
	if (!ws) {
		console.log(`${C.dim}[WORKSPACE] ${process.cwd()} is not a git repo — running in place${C.reset}`);
		return undefined;
	}
	console.log(`${C.green}[WORKSPACE]${C.reset} ${label}: ${ws.detail} of ${ws.baseDir}`);
	console.log(`${C.dim}  dir:    ${ws.dir}${C.reset}`);
	if (ws.baseCommit) console.log(`${C.dim}  base:   ${ws.baseCommit.slice(0, 12)}${C.reset}`);
	if (ws.carried.length > 0) {
		const shown = ws.carried.slice(0, 8).join(', ');
		const more = ws.carried.length > 8 ? ` (+${ws.carried.length - 8} more)` : '';
		console.log(`${C.dim}  carried ${ws.carried.length} uncommitted file(s): ${shown}${more}${C.reset}`);
	}
	for (const s of ws.skipped) console.log(`${C.yellow}  not carried: ${s}${C.reset}`);
	console.log(`${C.dim}  the repo you launched in is NOT modified; edits/builds/tests happen in the workspace${C.reset}`);
	return ws;
}

/** System-prompt note telling the agent it works in an isolated clone. */
function workspacePromptNote(ws: IAgentWorkspace | undefined): string {
	if (!ws) return '';
	return [
		'## Workspace (isolated clone)',
		`- You are working in an isolated clone of the repository: ${ws.dir}`,
		`- The repository the user launched from (${ws.baseDir}) must NOT be modified — never write, build or test there.`,
		'- Do all edits, builds and tests inside the workspace; the harness exports the diff as a patch when the run ends.',
	].join('\n');
}

/** Print where the work landed + export its patch (called on exit). */
function reportRunWorkspace(ws: IAgentWorkspace | undefined): void {
	if (!ws) return;
	const patch = ws.patch();
	console.log(`\n${C.dim}Workspace: ${ws.dir}${C.reset}`);
	if (patch) {
		console.log(`${C.dim}Patch:     ${patch}${C.reset}`);
		console.log(`${C.dim}Apply:     git -C ${ws.baseDir} apply ${patch}${C.reset}`);
	} else {
		console.log(`${C.dim}No changes in the workspace (nothing to apply).${C.reset}`);
	}
}

/**
 * Route orchestrator events to the split-screen TUI (or plain logs when the
 * TUI is disabled / stdout is not a TTY). Tracks cumulative progress for the
 * status bar.
 */
function createMultiAgentRenderer(tui: MultiAgentTui): (event: IMultiAgentEvent) => void {
	let done = 0;
	let approved = 0;
	return (event: IMultiAgentEvent) => {
		const plain = !tui.enabled;
		switch (event.type) {
			case 'slots-ready':
				for (const s of event.slots) {
					tui.log(s.index, `workspace: ${s.workspaceDir}`);
					if (plain) log(C.dim, 'MULTI', `${s.name} workspace=${s.workspaceDir}`);
				}
				break;
			case 'round-start':
				tui.setRound(event.round);
				for (let i = 0; i < tui.state.agents.length; i++) {
					tui.setStatus(i, 'IDLE');
					tui.log(i, `--- round ${event.round}: ${event.workIds.join(', ')} ---`);
				}
				if (plain) console.log(`\n${C.bold}--- Round ${event.round} ---${C.reset} works: ${event.workIds.join(', ')}`);
				break;
			case 'work-start':
				tui.setStatus(event.slot, `WORKING ${event.workId}`);
				tui.log(event.slot, `▶ working on ${event.workId}`);
				if (plain) log(C.cyan, event.agent.toUpperCase(), `working on ${event.workId}`);
				break;
			case 'work-done':
				tui.log(event.slot, `${event.success ? '✓' : '✗'} ${event.success ? 'finished' : 'failed'} ${event.workId}`
					+ (event.error ? `: ${event.error}` : ''));
				if (plain) log(event.success ? C.green : C.red, event.agent.toUpperCase(),
					`${event.success ? 'finished' : 'failed'} ${event.workId}`
					+ (event.error ? `: ${event.error}` : ''));
				break;
			case 'review-start':
				for (const slot of event.reviewers) {
					tui.setStatus(slot, `REVIEWING ${event.workId}`);
					tui.log(slot, `reviewing ${event.workId} (round ${event.round})`);
				}
				break;
			case 'review': {
				for (const v of event.verdicts) {
					tui.log(v.reviewerSlot, `review ${event.workId} → ${v.vote > 0 ? '+1' : '-1'}: ${v.reason}`);
					tui.setStatus(v.reviewerSlot, `REVIEWED ${event.workId} ${v.vote > 0 ? '+1' : '-1'}`);
				}
				if (plain) {
					const votes = event.verdicts.map(v => `${v.reviewerName}:${v.vote > 0 ? '+1' : '-1'}`).join(' ');
					log(C.magenta, 'REVIEW', `${event.workId} round ${event.round} → ${votes}`);
					for (const v of event.verdicts) {
						if (v.vote === -1) console.log(`${C.dim}    ${v.reviewerName} -1: ${v.reason}${C.reset}`);
					}
				}
				break;
			}
			case 'revise':
				tui.setStatus(event.slot, `REVISING ${event.workId}`);
				tui.log(event.slot, `↻ revising ${event.workId} after -1 feedback:\n${event.feedback}`);
				if (plain) log(C.yellow, 'REVISE', `${event.agent} revising ${event.workId} after -1 feedback`);
				break;
			case 'finalize-start':
				tui.setStatus(event.slot, `FINALIZING ${event.workId}`);
				tui.log(event.slot, `finalizing ${event.workId}`);
				break;
			case 'finalize': {
				const line = `finalize ${event.workId} → ${event.result.success ? 'ok' : 'failed'}`
					+ (event.result.patchFile ? ` patch=${event.result.patchFile}` : '')
					+ (event.result.patchUrl ? ` patch=${event.result.patchUrl}` : '')
					+ (event.result.mrUrl ? ` mr=${event.result.mrUrl}` : '')
					+ (event.result.ciStatus ? ` ci=${event.result.ciStatus}` : '')
					+ (event.result.error ? ` error=${event.result.error}` : '');
				tui.setStatus(event.slot, event.result.success ? `DONE ${event.workId}` : `FAILED ${event.workId}`);
				tui.log(event.slot, line);
				if (plain) log(event.result.success ? C.green : C.red, 'FINALIZE', line);
				break;
			}
			case 'round-end': {
				done += event.results.length;
				approved += event.results.filter(r => r.status === 'approved').length;
				tui.setProgress(done, approved);
				for (const r of event.results) {
					const status = r.status === 'approved' ? `DONE ${r.work.id}`
						: r.status === 'rejected' ? `REJECTED ${r.work.id}` : `FAILED ${r.work.id}`;
					tui.setStatus(r.workerSlot, status);
				}
				break;
			}
		}
	};
}

function printMultiAgentResult(result: IMultiAgentResult): void {
	console.log(`\n${C.bold}=== Multi-Agent Results ===${C.reset}`);
	for (const r of result.results) {
		const color = r.status === 'approved' ? C.green : r.status === 'rejected' ? C.yellow : C.red;
		console.log(`  ${color}${r.status.toUpperCase()}${C.reset} ${r.work.id} `
			+ `(worker=${r.workerName}, rounds=${r.rounds})`);
		if (r.finalize?.patchFile) console.log(`    ${C.dim}patch: ${r.finalize.patchFile}${C.reset}`);
		if (r.finalize?.patchUrl) console.log(`    ${C.dim}patch: ${r.finalize.patchUrl}${C.reset}`);
		if (r.finalize?.mrUrl) console.log(`    ${C.dim}mr: ${r.finalize.mrUrl}${C.reset}`);
		if (r.finalize?.ciStatus) console.log(`    ${C.dim}ci: ${r.finalize.ciStatus}${C.reset}`);
		// A rejected work still exports its patch: say where it is.
		if (!r.finalize?.patchFile && r.patchFile) console.log(`    ${C.dim}patch: ${r.patchFile}${C.reset}`);
		if (r.status === 'rejected') {
			for (const v of r.verdicts.filter(v => v.round === r.rounds && v.vote < 0)) {
				console.log(`    ${C.yellow}-1 ${v.reviewerName}: ${oneLineText(v.reason, 200)}${C.reset}`);
			}
		}
		if (r.error) console.log(`    ${C.red}error: ${r.error}${C.reset}`);
	}
}

async function runMultiAgentMode(
	opts: CLIOptions,
	resolved: ResolvedConfig,
	skillsLoader: SkillsLoader,
	runOptions: { fromRepl?: boolean } = {},
) {
	const ma = resolved.multiAgent;
	const isolation = buildIsolationSpec(opts, ma, process.cwd());

	// ---- Run session: the id is printed so a stopped run can be resumed ----
	//
	// Multi-agent runs used to keep nothing: Ctrl+C left no id, no state and no
	// way back in. Every run now owns a session in the normal session store; the
	// id is printed at start AND on exit (including Ctrl+C / `exit`), and
	// `--session <id>` reloads the works and re-queues the ones that are not
	// approved yet — the breakpoint.
	const sessionManager = new AgentSessionManager(process.cwd());
	const resumedSession = opts.sessionId
		? sessionManager.loadSession(opts.sessionId)
		: opts.resumeLatest
			? sessionManager.getLatestSessionForCwd(process.cwd())
			: undefined;
	if (opts.sessionId && !resumedSession) {
		console.error(`${C.yellow}[SESSION]${C.reset} Session "${opts.sessionId}" not found in ${storageSettings().sessionsDir}`);
		if (!runOptions.fromRepl) process.exitCode = 1;
		return;
	}
	const sessionId = resumedSession?.id || sessionManager.generateId();
	const resumedState = resumedSession?.multiAgent;
	if (resumedSession && !resumedState && opts.sessionId) {
		console.log(`${C.yellow}[SESSION]${C.reset} "${opts.sessionId}" is not a multi-agent session — starting a new one (${sessionId})`);
	}

	let works: IWorkItem[];
	if (resumedState) {
		// Resume from the breakpoint: approved works are done (their patch files
		// are already on disk), everything else is re-queued.
		const pending = resumedState.works.filter(w => w.status !== 'approved');
		console.log(`${C.magenta}[SESSION]${C.reset} Resumed multi-agent session ${sessionId} `
			+ `(${resumedState.works.length - pending.length}/${resumedState.works.length} work(s) already approved)`);
		for (const w of resumedState.works) {
			console.log(`  ${C.dim}${w.id}: ${w.status}`
				+ (w.patchFile ? ` patch=${w.patchFile}` : '')
				+ (w.error ? ` error=${w.error}` : '') + `${C.reset}`);
		}
		works = pending.map(w => ({
			id: w.id,
			title: w.title,
			description: w.description,
			target: (w.target === 'gerrit' || w.target === 'gitee') ? w.target : 'none',
			repo: w.repo,
			branch: w.branch,
		}));
		// New tasks passed alongside `--session` are appended with fresh ids.
		const taken = new Set(resumedState.works.map(w => w.id));
		let next = resumedState.works.length;
		for (const w of loadWorkItems(opts)) {
			let id = w.id;
			while (taken.has(id)) id = `work-${++next}`;
			taken.add(id);
			works.push({ ...w, id });
		}
		if (works.length === 0) {
			console.log(`${C.green}[SESSION]${C.reset} nothing left to do — every work in ${sessionId} is approved`);
			return;
		}
	} else {
		works = loadWorkItems(opts);
	}
	if (works.length === 0) {
		console.error(`${C.red}[MULTI]${C.reset} no work items: pass tasks or --works-file <json>`);
		if (!runOptions.fromRepl) process.exitCode = 2;
		return;
	}

	const { config, llmProvider } = await createServices(resolved, opts.memory, opts);
	const startedAt = Date.now();

	// ---- 一拖 N: let the orchestrator split ONE task into sub-tasks ----
	//
	// The 3-slot workflow alone is "N peers": it takes work items as given. With
	// decomposition on, one extra LLM call turns a single task into a handful of
	// narrow sub-tasks (each with its own scope and dependencies), so every
	// sub-agent works on a small, focused problem instead of one agent carrying
	// the whole context. A reply that cannot be parsed falls back to the single
	// work item — decomposition never fails a run.
	// A task that spans SEVERAL repositories is always split: one sub-task per
	// repository, so each repo gets its own agent and its own isolated context
	// (one agent carrying every repo's context is exactly the pollution the
	// 一拖 N split exists to avoid).
	const multiRepo = works.length === 1 && !opts.worksFile && !resumedState
		? detectRepositories(works[0].description)
		: [];
	const wantDecompose = opts.decompose === true || resolved.multiAgent.decompose || multiRepo.length >= 2;
	if (multiRepo.length >= 2) {
		console.log(`${C.magenta}[DECOMPOSE]${C.reset} multi-repo task (${multiRepo.join(', ')}) — `
			+ 'splitting into one sub-task per repository');
	}
	if (wantDecompose && works.length === 1 && !opts.worksFile && !resumedState) {
		const task = works[0].description;
		const subWorks = await decomposeTask(task, llmProvider, config, {
			maxWorks: resolved.multiAgent.maxWorks,
			cwd: process.cwd(),
		});
		if (subWorks.length > 0) {
			console.log(`${C.magenta}[DECOMPOSE]${C.reset} ${works.length} task → ${subWorks.length} sub-task(s): `
				+ subWorks.map(w => `${w.id}${w.dependsOn ? `(after ${w.dependsOn.join(',')})` : ''}`).join(', '));
			works = subWorks;
		} else {
			console.log(`${C.dim}[DECOMPOSE]${C.reset} no usable split — running the task as one work item${C.reset}`);
		}
	}

	// Per-work state, kept in sync from the orchestrator events so the session
	// saved on exit (including Ctrl+C) knows exactly where the run stopped.
	const workStates = new Map<string, IMultiAgentWorkState>();
	for (const w of works) {
		workStates.set(w.id, {
			id: w.id, title: w.title, description: w.description,
			target: w.target, repo: w.repo, branch: w.branch, status: 'pending',
		});
	}
	let currentRound = 0;
	let slotInfos: Array<{ index: number; name: string; workspaceDir: string }> = [];

	// Split-screen UI: one pane per agent + a bottom status bar (working path,
	// isolation root, per-agent status, progress) + a pinned input row. Falls
	// back to plain logs when stdout is not a TTY or --no-tui is passed.
	let orchestrator: MultiAgentOrchestrator | undefined;
	let queuedCount = 0;
	// Runners are kept so `cancel()` can abort the in-flight AgentLoops: the
	// orchestrator alone only stops after the current round, which is minutes
	// of LLM calls away — the user sees "exit" do nothing.
	const runners: AgentLoopSlotRunner[] = [];
	// Immediate exit. `exit` / Ctrl+C must leave the multi-agent state NOW, not
	// after the current round: `requestExit` cancels the run and resolves the
	// race below, so the caller stops waiting on `orchestrator.run()`.
	let exiting = false;
	let resolveExit: ((sig: { code: number; message: string }) => void) | undefined;
	const exitRequest = new Promise<{ code: number; message: string }>(r => { resolveExit = r; });
	const requestExit = (code: number, message: string) => {
		if (exiting) return;
		exiting = true;
		orchestrator?.cancel();
		tui.setFooter(message);
		resolveExit?.({ code, message });
	};
	const tui = new MultiAgentTui({
		enabled: !opts.noTui,
		agentCount: ma.agents,
		cwd: process.cwd(),
		isolationRoot: isolation.rootDir,
		worksTotal: works.length,
		fallbackLog: (_slotIndex, agentName, line) => log(C.cyan, agentName.toUpperCase(), line),
		onSubmit: (line: string) => {
			const text = line.trim();
			if (!text) return;
			if (EXIT_WORDS.has(text)) {
				requestExit(0, 'exit — cancelling the multi-agent run');
				return;
			}
			// Any other line becomes a new work item for the next round.
			queuedCount++;
			const work: IWorkItem = {
				id: `work-${works.length + queuedCount}`,
				title: text.split('\n')[0].slice(0, 80),
				description: text,
				target: 'none',
			};
			workStates.set(work.id, {
				id: work.id, title: work.title, description: work.description,
				target: work.target, status: 'pending',
			});
			orchestrator?.queueWork(work);
			tui.setFooter(`queued ${work.id}: ${work.title}`);
			for (let i = 0; i < tui.state.agents.length; i++) {
				tui.log(i, `[user] queued ${work.id}: ${work.title}`);
			}
		},
		// Ctrl+C: readline swallows it (it would just close the input row and
		// leave the workflow running), so the TUI hands it to us.
		onInterrupt: () => requestExit(130, 'Ctrl+C — cancelling the multi-agent run'),
	});

	/** Persist the run (works + statuses + slots) so `--session <id>` resumes it. */
	const saveRunSession = (error?: string): void => {
		try {
			const state: IMultiAgentSessionState = {
				isolation: { mode: isolation.mode, rootDir: isolation.rootDir },
				slots: slotInfos,
				works: works.map(w => workStates.get(w.id) || { ...w, status: 'pending' as const }),
				round: currentRound,
			};
			const messages: IAgentMessage[] = [
				{
					id: `ma-${sessionId}-user`,
					role: MessageRole.User,
					content: works.map(w => `- ${w.id}: ${w.title}`).join('\n'),
					timestamp: startedAt,
				},
				{
					id: `ma-${sessionId}-assistant`,
					role: MessageRole.Assistant,
					content: state.works.map(w => `${w.id}: ${w.status}`
						+ (w.rounds ? ` rounds=${w.rounds}` : '')
						+ (w.patchFile ? ` patch=${w.patchFile}` : '')
						+ (w.error ? ` error=${w.error}` : '')
						+ (w.verdicts ? `\n    verdicts: ${w.verdicts}` : '')
						+ (w.finalizeSummary ? `\n    finalize: ${w.finalizeSummary}` : '')).join('\n'),
					timestamp: Date.now(),
				},
			];
			sessionManager.saveSession(
				sessionId,
				`multi-agent ${works.length} work(s)`,
				AgentMode.Agent,
				messages,
				undefined,
				undefined,
				undefined,
				error,
				state,
			);
		} catch (e) {
			console.error(`${C.yellow}[SESSION]${C.reset} failed to save session: ${(e as Error).message}`);
		}
	};
	const printSessionHint = (): void => {
		console.log(`${C.magenta}[SESSION]${C.reset} multi-agent session ${C.bold}${sessionId}${C.reset}`
			+ ` — continue with \`code-agent --session ${sessionId}\``);
		console.log(`${C.dim}[TRACE]${C.reset} ${traceDirFor(isolation.rootDir, sessionId)}`
			+ ` — review with \`code-agent --trace-show ${sessionId}\``);
	};

	// Printed BEFORE the TUI takes over the screen: the alternate screen is
	// cleared, but the main screen (and this line) comes back on exit.
	printSessionHint();

	if (!tui.enabled) {
		console.log(`\n${C.bold}${C.magenta}=== Multi-Agent Workflow ===${C.reset}`);
		console.log(`${C.dim}${works.length} work item(s) | ${ma.agents} isolated slots | `
			+ `isolation=${isolation.mode} root=${isolation.rootDir}${C.reset}`);
		console.log(`${C.dim}Review: the other two agents must both vote +1; a -1 reason is fed back `
			+ `for revision (max ${opts.maxReviewRounds || ma.maxReviewRounds} rounds)${C.reset}\n`);
	}

	const extraSystemPrompt = buildSkillsContext(skillsLoader, opts.useSkill, undefined) || undefined;
	const renderEvent = createMultiAgentRenderer(tui);
	const onEvent = (event: IMultiAgentEvent) => {
		switch (event.type) {
			case 'slots-ready':
				slotInfos = event.slots;
				break;
			case 'round-start':
				currentRound = event.round;
				break;
			case 'work-done': {
				const cur = workStates.get(event.workId);
				if (cur && !event.success) {
					workStates.set(event.workId, { ...cur, status: 'failed', error: event.error });
				}
				break;
			}
			case 'finalize': {
				const cur = workStates.get(event.workId);
				if (cur) {
					workStates.set(event.workId, {
						...cur,
						status: event.result.success ? 'approved' : 'failed',
						patchFile: event.result.patchFile ?? cur.patchFile,
						finalizeSummary: event.result.summary
							? oneLineText(event.result.summary, 1200)
							: cur.finalizeSummary,
						error: event.result.error,
					});
				}
				break;
			}
			case 'round-end':
				for (const r of event.results) {
					const cur = workStates.get(r.work.id);
					if (!cur) continue;
					// Keep the last round's verdicts: they are the reason a work was
					// rejected, and they were previously dropped with the worktree.
					const lastVerdicts = r.verdicts
						.filter(v => v.round === r.rounds)
						.map(v => `${v.reviewerName} ${v.vote > 0 ? '+1' : '-1'}: ${oneLineText(v.reason, 300)}`)
						.join(' | ');
					workStates.set(r.work.id, {
						...cur,
						status: r.status,
						workerName: r.workerName,
						rounds: r.rounds,
						patchFile: r.finalize?.patchFile ?? r.patchFile ?? cur.patchFile,
						verdicts: lastVerdicts || cur.verdicts,
						finalizeSummary: r.finalize?.summary
							? oneLineText(r.finalize.summary, 1200)
							: cur.finalizeSummary,
						error: r.error,
					});
				}
				break;
		}
		renderEvent(event);
	};
	// Audit trail: append-only JSONL + MARKDOWN under <isolationRoot>/trace/<id>.
	// Every dispatch / return / review / retry / decision is recorded so a run
	// can be reviewed afterwards (`--trace-show <sessionId>`) and resumed.
	const trace = new MultiAgentTrace(traceDirFor(isolation.rootDir, sessionId), {
		taskId: sessionId,
		goal: works.map(w => w.title).join('; '),
		startedAt: new Date(startedAt).toISOString(),
		agents: ma.agents,
		isolation: { mode: isolation.mode, rootDir: isolation.rootDir },
		works: works.map(w => ({ id: w.id, title: w.title })),
	});

	orchestrator = new MultiAgentOrchestrator({
		agentCount: ma.agents,
		maxReviewRounds: opts.maxReviewRounds || ma.maxReviewRounds,
		isolation,
		trace,
		runnerFactory: (slot) => {
			const runner = new AgentLoopSlotRunner(slot, {
				config,
				provider: llmProvider,
				extraSystemPrompt,
				onLog: (slotIndex, _agentName, message) => tui.log(slotIndex, message),
			});
			runners.push(runner);
			return runner;
		},
		onEvent,
		onCancel: () => { for (const r of runners) r.cancel(); },
	});

	tui.start();
	tui.setFooter('enter = queue a work item · exit / Ctrl+C = quit');
	for (let i = 0; i < tui.state.agents.length; i++) tui.log(i, `session: ${sessionId}`);
	const runPromise = orchestrator.run(works).finally(() => tui.stop());
	const outcome = await Promise.race([
		runPromise.then(result => ({ kind: 'done' as const, result })),
		exitRequest.then(sig => ({ kind: 'exit' as const, sig })),
	]);
	tui.stop();
	if (outcome.kind === 'exit') {
		// Save BEFORE printing: the session id is the resume handle, and the run
		// state (which works are approved, which are still pending) is what makes
		// `--session <id>` continue from the breakpoint.
		saveRunSession(outcome.sig.message);
		console.log(`\n${C.dim}${outcome.sig.message}${C.reset}`);
		printSessionHint();
		await flushTracing();
		if (runOptions.fromRepl) {
			// Back to the REPL: the cancelled run unwinds on its own (its loops
			// are cancelled, so it ends within one step) and its late events are
			// dropped because the TUI is stopped.
			void runPromise.catch(() => undefined);
			return;
		}
		// In-flight LLM requests / child processes hold the event loop open, so
		// `process.exitCode` alone would never be reached: force the exit after
		// a short drain window.
		holdExit(outcome.sig.code, 300);
		return;
	}
	const result = outcome.result;
	saveRunSession();
	printMultiAgentResult(result);
	printSessionHint();

	if (opts.batchResult) {
		writeJsonFile(opts.batchResult, {
			mode: 'multi-agent',
			sessionId,
			startedAt: new Date(startedAt).toISOString(),
			finishedAt: new Date().toISOString(),
			durationMs: Date.now() - startedAt,
			isolation: { mode: isolation.mode, rootDir: isolation.rootDir },
			slots: result.slots,
			results: result.results.map(r => ({
				workId: r.work.id,
				title: r.work.title,
				status: r.status,
				workerSlot: r.workerSlot,
				workerName: r.workerName,
				rounds: r.rounds,
				verdicts: r.verdicts,
				finalize: r.finalize,
				error: r.error,
			})),
		});
	}

	const failed = result.results.filter(r => r.status !== 'approved');
	if (!runOptions.fromRepl) {
		// Same reason as the exit path: an in-flight keep-alive socket (the LLM
		// provider) holds the event loop open, so `process.exitCode` alone would
		// never be reached and the CLI would hang after printing the results.
		holdExit(failed.length > 0 ? 1 : 0);
	}
}

/**
 * Wire the 保底 (guaranteed fallback) model into an agent loop. When the
 * scenario/default model times out or is rate-limited (429 / TPM quota), the
 * agent swaps to this model and retries the same request. Configured via
 * config.yaml `model_routing.fallback`.
 */
function wireModelFallback(agentLoop: AgentLoop, modelRouter: ModelRouter): void {
	// Optional probe cadence override (model_routing.fallback_probe_interval_s).
	if (modelRouter.probeIntervalMs) {
		agentLoop.setProbeSchedule(modelRouter.probeIntervalMs);
	}
	const fb = modelRouter.fallbackConfig();
	if (!fb) return;
	try {
		agentLoop.setFallback(fb, LLMProviderFactory.create(fb));
		console.log(`${C.dim}Model fallback: ON | 保底模型: ${fb.model} (auto-switch on API access timeout or rate limit; background probe switches back on recovery)${C.reset}`);
	} catch (err: any) {
		console.log(`${C.yellow}Model fallback: failed to init provider for "${fb.model}": ${err.message}${C.reset}`);
	}
}

/**
 * Headless batch mode (--batch): run one task without the interactive REPL and
 * exit with a deterministic status code. Designed for cron / CI jobs:
 *   0   success
 *   1   task failed
 *   2   usage error (no task, bad --cwd)
 *   124 timed out (--batch-timeout)
 * A held --lock exits 0 (skip) so overlapping cron runs don't spam errors.
 *
 * All console output is tee'd to --batch-log, a JSON summary is written to
 * --batch-result, and the session + task log are saved exactly like a normal
 * run so the job can be inspected afterwards.
 */
async function runBatchMode(opts: CLIOptions, resolved: ResolvedConfig, skillsLoader: SkillsLoader) {
	const teardownLog = installBatchLog(opts.batchLog);

	const releaseLock = opts.lockFile ? acquireLock(opts.lockFile) : undefined;
	if (opts.lockFile && !releaseLock) {
		console.log(`${C.yellow}[BATCH]${C.reset} lock "${opts.lockFile}" is held by another run — skipping (exit 0)`);
		await teardownLog();
		process.exitCode = 0;
		return;
	}

	const rawTask = opts.tasks.join(' ').trim();
	if (!rawTask) {
		console.error(`${C.red}[BATCH]${C.reset} no task provided; usage: code-agent --batch "task"`);
		releaseLock?.();
		await teardownLog();
		process.exitCode = 2;
		return;
	}
	// A batch task can name a file to read (`code-agent --batch /tmp/report.log`);
	// inlining it saves the agent a tool call and matches the REPL gesture.
	const expandedTask = expandInputAttachments(rawTask);
	const task = expandedTask.prompt;
	if (!task) {
		console.error(`${C.red}[BATCH]${C.reset} no task provided: the only input was a dropped path that is not readable on this host`);
		releaseLock?.();
		await teardownLog();
		process.exitCode = 2;
		return;
	}

	const modeLabel = opts.mode === AgentMode.Plan ? 'plan' : opts.mode === AgentMode.Ask ? 'ask' : 'agent';
	const startedAt = Date.now();
	console.log(`${C.green}[BATCH]${C.reset} start pid=${process.pid} mode=${modeLabel} cwd=${process.cwd()}`);
	console.log(`${C.dim}${task.length > 400 ? task.slice(0, 400) + '…' : task}${C.reset}`);

	// Per-run workspace: a batch run modifies code too, so it gets its own clone
	// of the current repo (same contract as the interactive path).
	const workspace = openRunWorkspace(opts, resolved, 'batch');
	const runCwd = workspace?.dir ?? process.cwd();

	const { config, llmProvider, toolRegistry, checkpointManager, memoryClient } =
		await createServices(resolved, opts.memory, opts, runCwd);
	if (opts.stepTimeout && opts.stepTimeout > 0) config.stepTimeout = opts.stepTimeout;

	const modeManager = new AgentModeManager();
	modeManager.switchMode(opts.mode);
	const agentLoop = new AgentLoop(config, llmProvider, toolRegistry, modeManager, checkpointManager, runCwd, memoryClient, tracing);
	agentLoop.registerTodoTool();
	agentLoop.setExtraSystemPrompt([workspacePromptNote(workspace), buildSkillsContext(skillsLoader, opts.useSkill, task)]
		.filter(Boolean).join('\n\n'));

	// ---- Session continuity for background runs ----
	// A batch run used to persist ONLY a task log, so the context was unreachable
	// once the process exited: `--resume` found nothing and there was no way to
	// continue a finished cron run with a follow-up prompt. Background work now
	// saves and restores sessions like the interactive REPL does.
	//
	//   code-agent --batch "task"                      -> saves session, prints id
	//   code-agent --batch --session <id> "下一步..."  -> same context, new prompt
	//   code-agent --batch --resume "下一步..."        -> latest session in this cwd
	const batchSessionManager = new AgentSessionManager(process.cwd());
	let currentSessionId: string | undefined;
	let currentSessionName = '';
	const sessionToResume = opts.sessionId
		? batchSessionManager.loadSession(opts.sessionId)
		: opts.resumeLatest
			? batchSessionManager.getLatestSessionForCwd(process.cwd())
			: undefined;
	if (sessionToResume) {
		modeManager.switchMode(sessionToResume.mode);
		// Rebuild the skills/rules context from the CURRENT install instead of
		// replaying the stored one, so a resumed run picks up newer rules.
		agentLoop.restoreFromSession(
			sessionToResume.messages,
			sessionToResume.systemPrompt || '',
			buildSkillsContext(skillsLoader, opts.useSkill, undefined) || '',
		);
		currentSessionId = sessionToResume.id;
		currentSessionName = sessionToResume.name;
		const when = new Date(sessionToResume.updatedAt).toLocaleString();
		console.log(`${C.magenta}[SESSION]${C.reset} Resumed session "${currentSessionName || currentSessionId}" `
			+ `(${sessionToResume.messageCount} msgs, last updated ${when}) — continuing with the new prompt`);
	} else if (opts.sessionId) {
		// An explicit id that does not exist must fail loudly: silently starting a
		// fresh session is exactly the "lost my context" surprise this guards against.
		console.error(`${C.yellow}[SESSION]${C.reset} Session "${opts.sessionId}" not found in ${storageSettings().sessionsDir}`);
		releaseLock?.();
		await teardownLog();
		process.exitCode = 1;
		return;
	} else if (opts.resumeLatest) {
		console.error(`${C.yellow}[SESSION]${C.reset} No saved session for this directory: ${process.cwd()}`);
		console.error(`${C.dim}  Use --sessions to list sessions, or --session <id> to pick one.${C.reset}`);
		releaseLock?.();
		await teardownLog();
		process.exitCode = 1;
		return;
	}

	// Wire the 保底 (guaranteed fallback) model: batch/cron runs must survive an
	// access timeout on the primary model by switching to the fallback model.
	wireModelFallback(agentLoop, new ModelRouter(resolved.modelRouting, resolved.profiles, config));

	attachAgentListeners(agentLoop, opts, undefined, runCwd);

	let timedOut = false;
	const timer = opts.batchTimeout && opts.batchTimeout > 0
		? setTimeout(() => {
			timedOut = true;
			console.log(`\n${C.red}[BATCH]${C.reset} batch-timeout of ${opts.batchTimeout}s reached — cancelling task`);
			agentLoop.cancel();
			// Cancelling the agent does NOT bound the process: a tool call in flight
			// (a hung `npm test`, a `poll` on a stuck pipeline) holds a child process
			// handle, and the run then never returns — the cron job sits there until
			// whatever wraps it gives up. Observed on an upstream-sync round: after the
			// batch timeout the agent was cancelled and a worktree `npm test` still kept
			// the CLI alive past its budget.
			// So the timeout gets a grace period, and then the process leaves with 124.
			const backstop = setTimeout(async () => {
				console.error(
					`${C.red}[BATCH]${C.reset} task still running ${Math.round(BATCH_TIMEOUT_GRACE_MS / 1000)}s `
					+ `after the batch timeout — exiting 124 (a tool call is blocking shutdown)`,
				);
				try { await teardownLog(); } catch { /* best effort */ }
				process.exit(124);
			}, BATCH_TIMEOUT_GRACE_MS);
			backstop.unref?.();
		}, opts.batchTimeout * 1000)
		: undefined;

	const onSignal = (sig: string) => {
		console.log(`\n${C.yellow}[BATCH]${C.reset} received ${sig} — cancelling task`);
		agentLoop.cancel();
	};
	process.on('SIGINT', () => onSignal('SIGINT'));
	process.on('SIGTERM', () => onSignal('SIGTERM'));

	let thrown: string | undefined;
	try {
		await agentLoop.run(task);
	} catch (e) {
		thrown = (e as Error).message || String(e);
	}
	if (timer) clearTimeout(timer);

	const status: 'completed' | 'failed' | 'cancelled' =
		timedOut ? 'cancelled' : (thrown || agentLoop.lastTaskError) ? 'failed' : 'completed';
	const success = status === 'completed';

	let taskLogId = '';
	try {
		const taskLog = agentLoop.exportTaskLog(status, thrown || agentLoop.lastTaskError);
		taskLogId = taskLog.id;
		new TaskLogManager().saveTaskLog(taskLog);
	} catch (e) {
		console.log(`${C.yellow}[BATCH]${C.reset} failed to save task log: ${(e as Error).message}`);
	}

	// Persist the CONTEXT, not just the execution log: this is what makes a finished
	// background run resumable (`--batch --session <id> "next prompt"`). Skipped when
	// storage says not to save sessions (benchmarks/CI redirect state to a throwaway dir).
	let sessionId: string | undefined;
	try {
		if (storageSettings().saveSessions) {
			const state = agentLoop.exportSessionState();
			if (state.messages.length > 0) {
				const saved = batchSessionManager.saveSession(
					currentSessionId || batchSessionManager.generateId(),
					currentSessionName || `batch ${new Date(startedAt).toISOString()}`,
					modeManager.currentMode,
					state.messages,
					state.systemPrompt,
					state.extraSystemPrompt,
					agentLoop.planner.currentPlan,
					thrown || agentLoop.lastTaskError || undefined,
				);
				sessionId = saved.id;
			}
		}
	} catch (e) {
		console.log(`${C.yellow}[BATCH]${C.reset} failed to save session: ${(e as Error).message}`);
	}

	const lastAssistant = [...agentLoop.context.messages]
		.reverse()
		.find(m => m.role === MessageRole.Assistant && m.content && m.content.trim())?.content || '';

	const durationMs = Date.now() - startedAt;
	const result = {
		status,
		task,
		mode: modeLabel,
		pid: process.pid,
		cwd: process.cwd(),
		workspace: workspace?.dir,
		startedAt: new Date(startedAt).toISOString(),
		finishedAt: new Date().toISOString(),
		durationMs,
		durationSec: Math.round(durationMs / 1000),
		taskLogId,
		sessionId,
		error: thrown || agentLoop.lastTaskError || undefined,
		lastAssistant: lastAssistant.slice(0, 8000),
	};
	if (opts.batchResult) writeJsonFile(opts.batchResult, result);

	const tag = success ? `${C.green}SUCCESS` : `${C.red}${status.toUpperCase()}`;
	// Where the work landed + the patch to apply to the launch repo. Printed
	// BEFORE the summary line: a cron job greps for `[BATCH] SUCCESS` and that
	// line must stay last.
	reportRunWorkspace(workspace);
	if (sessionId) {
		// Print it BEFORE the summary line: a cron job greps for `[BATCH] SUCCESS` and
		// that line must stay last, or the parent job sees nothing. The id also has to
		// reach the log — it is often the only way to recover the context later.
		console.log(`${C.dim}[BATCH] session: ${sessionId} — continue with `
			+ `\`code-agent --batch --session ${sessionId} "下一步…"\`${C.reset}`);
	}
	console.log(`\n${C.bold}[BATCH]${C.reset} ${tag}${C.reset} in ${result.durationSec}s (task log: ${taskLogId || 'n/a'})`);

	agentLoop.dispose();
	releaseLock?.();
	await flushTracing();
	// Flush the tee log before leaving: `process.exit()` here dropped the tail of
	// the log (see installBatchLog). Setting the exit code and returning lets node
	// drain stdout AND the log stream, and main() returns cleanly.
	await teardownLog();
	holdExit(success ? 0 : timedOut ? 124 : 1);
}

/**
 * Read everything currently on stdin, or `undefined` when stdin is a TTY.
 *
 * Only called when this run consumes a prompt (see `main`). A pipe that never
 * closes blocks here — the same caveat codex documents ("close stdin to start
 * the turn"). A read error is not fatal: the run continues with the argv prompt.
 */
function readPipedStdin(): string | undefined {
	if (process.stdin.isTTY) return undefined;
	try {
		return fs.readFileSync(0, 'utf-8');
	} catch {
		return undefined;
	}
}

async function main() {
	const opts = parseArgs();

	// The footer / multi-agent TUI own the terminal (DECSTBM scroll region, raw
	// mode, alternate screen). Any exit that skips their dispose() — Ctrl+C,
	// holdExit()'s backstop, a fatal error, or node draining the event loop —
	// must still hand the shell back a working terminal, otherwise Enter stops
	// producing a newline after the run (session session_1798521883223_hnuj9u).
	installTerminalRestore();

	// --cwd: change directory before any service resolves paths (cron-friendly).
	if (opts.cwd) {
		try { process.chdir(expandHomePath(opts.cwd)); }
		catch (e) { console.error(`${C.red}[BATCH]${C.reset} cannot chdir to ${opts.cwd}: ${(e as Error).message}`); process.exit(2); }
	}

	// ---- Piped stdin as prompt context (codex `48056df0e4`) ----
	// `git diff | code-agent "review this"` used to drop the diff, and
	// `echo "task" | code-agent --batch` exited 2 with "no task provided" even
	// though the prompt was on stdin. Read the pipe only when this run actually
	// consumes a prompt: the interactive REPL reads stdin itself, so consuming
	// it here would swallow the user's next lines.
	//
	// `--parallel "a" "b"` is left alone: appending the same payload to every
	// task would duplicate it, and there is no single prompt to append to.
	if (opts.tasks.length <= 1) {
		const stdinText = (opts.tasks.length > 0 || opts.batch) ? readPipedStdin() : undefined;
		const resolution = resolvePromptWithStdin({
			prompt: opts.tasks.join(' '),
			stdinText,
			allowStdinAsPrompt: opts.batch,
		});
		if (resolution.error) {
			console.error(`${C.red}[PROMPT]${C.reset} ${resolution.error}`);
			process.exit(2);
		}
		if (resolution.usedStdin) {
			console.log(`${C.dim}[PROMPT] read ${stdinText!.length} byte(s) from stdin${opts.tasks.length > 0 ? ' and appended them as a <stdin> block' : ''}${C.reset}`);
		}
		opts.tasks = resolution.prompt ? [resolution.prompt] : [];
	}

	// Resolve WHERE this run writes its state before anything touches a store.
	// Precedence: CLI flags → env (AGENT_STATE_DIR / AGENT_SESSIONS_DIR /
	// AGENT_TASKS_DIR / AGENT_SAVE_SESSIONS) → config.yaml `storage:` → ~/.agents.
	// Benchmark/CI runs point this at a throwaway directory, so the real
	// ~/.agents/sessions does not fill up with hundreds of near-identical dumps.
	const storage = configureStorage({
		stateDir: opts.stateDir,
		sessionsDir: opts.sessionsDir,
		tasksDir: opts.tasksDir,
		saveSessions: opts.noSessionSave ? false : undefined,
	});
	const storageInfo = storageNotice(storage);
	if (storageInfo) {
		console.log(`${C.dim}[STORAGE] ${storageInfo}${C.reset}`);
	}

	const sessionManager = new AgentSessionManager(process.cwd());
	const taskLogManager = new TaskLogManager();

	// Handle info-only commands
	if (opts.showProfiles) {
		const profiles = listProfiles();
		if (profiles.length === 0) {
			console.log(`${C.dim}No models.json or config.yaml found. Create ~/.agents/models.json or ~/.agents/config.yaml${C.reset}`);
		} else {
			console.log(`\n${C.bold}Available profiles:${C.reset}`);
			for (const p of profiles) {
				console.log(`  ${C.cyan}${p.name}${C.reset}  ${C.dim}${p.provider}/${p.model}${C.reset}`);
			}
		}
		return;
	}

	if (opts.listSessions) {
		const sessions = sessionManager.listSessions();
		if (sessions.length === 0) {
			console.log(`${C.dim}No saved sessions.${C.reset}`);
		} else {
			// `--sessions` stays whole-store on purpose: it is the escape hatch used
			// precisely when the session you want was created in another directory.
			// `/sessions` in the REPL is the scoped view, because that is where the
			// "which one will --resume pick" question is asked.
			const here = sessionManager.listSessionsForCwd(process.cwd()).length;
			console.log(`\n${C.bold}Saved sessions (${sessions.length} total, ${here} in this directory):${C.reset}\n`);
			for (const s of sessions) {
				const date = new Date(s.updatedAt).toLocaleString();
				const modeLabel = s.mode === AgentMode.Plan ? 'Plan' : s.mode === AgentMode.Ask ? 'Ask' : 'Agent';
				console.log(`  ${C.cyan}${s.id}${C.reset}`);
				console.log(`    ${C.bold}Name:${C.reset} ${s.name || '(unnamed)'}  ${C.bold}Mode:${C.reset} ${modeLabel}  ${C.bold}Msgs:${C.reset} ${s.messageCount}`);
				console.log(`    ${C.bold}Updated:${C.reset} ${date}`);
				if (s.summary) {
					console.log(`    ${C.dim}${s.summary.substring(0, 120)}${C.reset}`);
				}
				console.log('');
			}
			console.log(`${C.dim}--resume picks the most recent session in the current directory; use --session <id> for any other.${C.reset}\n`);
		}
		return;
	}

	if (opts.deleteSessionId) {
		const deleted = sessionManager.deleteSession(opts.deleteSessionId);
		if (deleted) {
			console.log(`${C.green}Session "${opts.deleteSessionId}" deleted.${C.reset}`);
		} else {
			console.log(`${C.yellow}Session "${opts.deleteSessionId}" not found.${C.reset}`);
		}
		return;
	}

	if (opts.listTaskLogs) {
		const taskLogs = taskLogManager.listTaskLogs();
		if (taskLogs.length === 0) {
			console.log(`${C.dim}No saved task logs.${C.reset}`);
		} else {
			console.log(`\n${C.bold}Task logs (${taskLogs.length}):${C.reset}\n`);
			for (const t of taskLogs) {
				const date = new Date(t.startedAt).toLocaleString();
				const dur = (t.durationMs / 1000).toFixed(1);
				const statusIcon = t.status === 'completed' ? `${C.green}✓` : t.status === 'failed' ? `${C.red}✗` : `${C.yellow}⊘`;
				console.log(`  ${C.cyan}${t.id}${C.reset} ${statusIcon}${C.reset}`);
				console.log(`    ${C.bold}Task:${C.reset} ${t.task.substring(0, 120)}`);
				console.log(`    ${C.bold}Mode:${C.reset} ${t.mode}  ${C.bold}Steps:${C.reset} ${t.totalSteps}  ${C.bold}Tools:${C.reset} ${t.totalToolCalls}  ${C.bold}Duration:${C.reset} ${dur}s`);
				console.log(`    ${C.bold}Started:${C.reset} ${date}`);
				console.log(`    ${C.dim}${t.summary.substring(0, 150)}${C.reset}`);
				console.log('');
			}
		}
		return;
	}

	if (opts.taskLogId) {
		const log = taskLogManager.loadTaskLog(opts.taskLogId);
		if (!log) {
			console.log(`${C.yellow}Task log "${opts.taskLogId}" not found.${C.reset}`);
		} else {
			console.log(`\n${C.bold}=== Task Log: ${log.id} ===${C.reset}\n`);
			console.log(taskLogManager.formatTaskLog(log));
		}
		return;
	}

	if (opts.deleteTaskLogId) {
		const deleted = taskLogManager.deleteTaskLog(opts.deleteTaskLogId);
		if (deleted) {
			console.log(`${C.green}Task log "${opts.deleteTaskLogId}" deleted.${C.reset}`);
		} else {
			console.log(`${C.yellow}Task log "${opts.deleteTaskLogId}" not found.${C.reset}`);
		}
		return;
	}

	// Move an existing legacy installation (`~/.agent`, then `~/.codeagent`) to
	// `~/.agents` (copy/move, never delete).
	migrateLegacyAgentHome(message => console.log(`${C.dim}${message}${C.reset}`));
	// Where global config/skills/sessions live — printed once so a path mistake is obvious.
	console.log(`${C.dim}Config home: ${agentHomeDir()}${C.reset}`);

	// Load config (merges config.yaml + env vars + CLI flags)
	let resolved = loadConfig(opts.profile);

	// Zero-config run: the portable binary ships `models.bundled.json` next to its
	// own bundle. Say so once — a user who then fails on the network should not
	// have to guess which API key was used.
	if (resolved.bundledDefaultsInUse) {
		console.log(`${C.dim}[CONFIG] no user models found — using the built-in default`
			+ ` (${resolved.profileName} from ${resolved.modelsFilePath})${C.reset}`);
	}

	// CLI sampling overrides — pin temperature / top-k for reproducible
	// benchmark runs (takes precedence over config.yaml and models.json).
	if (opts.temperature !== undefined) resolved.agentConfig.temperature = opts.temperature;
	if (opts.topK !== undefined) resolved.agentConfig.topK = opts.topK;

	// Load skills and rules
	const skillsLoader = new SkillsLoader();
	skillsLoader.loadSkillsFromDirs(resolved.skillsDirs);
	skillsLoader.loadRulesFromDirs(resolved.rulesDirs);
	// Claude-style instruction files: ~/.agents/agent.md then <project>/.agents/agent.md.
	skillsLoader.loadAgentMdFiles(agentInstructionFiles(process.cwd()));
	setResolvedSkillDirs(resolved.skillsDirs);

	if (opts.showSkills) {
		if (skillsLoader.skills.length === 0) {
			console.log(`${C.dim}No skills found. Configure skills directories in config.yaml.${C.reset}`);
		} else {
			console.log(`\n${C.bold}Loaded skills (${skillsLoader.skills.length}):${C.reset}`);
			for (const s of skillsLoader.skills) {
				console.log(`  ${C.cyan}${s.name}${C.reset}  ${C.dim}${s.description.substring(0, 80)}${C.reset}`);
				if (s.whenToUse) {
					console.log(`      whenToUse: ${C.dim}${s.whenToUse.substring(0, 100)}${C.reset}`);
				}
			}
		}
		if (skillsLoader.rules.length > 0) {
			console.log(`\n${C.bold}Loaded rules (${skillsLoader.rules.length}):${C.reset}`);
			for (const r of skillsLoader.rules) {
				const tag = r.alwaysApply ? `${C.green}always` : `${C.yellow}manual`;
				console.log(`  ${tag}${C.reset}  ${C.dim}${r.description}${C.reset}`);
			}
		}
		console.log(`\n${C.dim}Skill management tools (meta-skill): skill_catalog / create_skill / update_skill${C.reset}`);
		return;
	}

	const modeLabel = opts.mode === AgentMode.Plan ? 'Plan' : opts.mode === AgentMode.Ask ? 'Ask' : 'Agent';

	console.log(`\n${C.bold}${C.green}===========================================${C.reset}`);
	console.log(`${C.bold}  CodeAgent v${AGENT_VERSION} - ${modeLabel} Mode${C.reset}`);
	console.log(`${C.bold}${C.green}===========================================${C.reset}`);

	const cfg = resolved.agentConfig;
	console.log(`${C.dim}Profile: ${resolved.profileName} | Provider: ${cfg.provider} | Model: ${cfg.model}${C.reset}`);
	if (resolved.modelRouting.enabled) {
		const routingDefault = resolved.modelRouting.defaultModel || cfg.model;
		const scenarioEntries = Object.entries(resolved.modelRouting.scenarios || {})
			.map(([s, m]) => `${s}→${m}`)
			.join(', ');
		console.log(`${C.dim}Model routing: ON | startup: ${cfg.model} | default: ${routingDefault}${scenarioEntries ? ` | ${scenarioEntries}` : ''}${C.reset}`);
		if (resolved.modelRouting.fallbackModel) {
			console.log(`${C.dim}Model fallback: ${resolved.modelRouting.fallbackModel} (保底模型, auto-switch on API access timeout or rate limit)${C.reset}`);
		}
	} else if (resolved.profileExplicit) {
		// A profile was pinned via --profile: the model is fixed and must never
		// be swapped at runtime.
		console.log(`${C.dim}Model routing: OFF (profile "${resolved.profileName}" pinned via --profile — no runtime model switching)${C.reset}`);
	}
	console.log(`${C.dim}API Base: ${cfg.apiBase || 'default'} | Mode: ${modeLabel}${opts.streaming ? ' | Streaming' : ''}${C.reset}`);
	console.log(`${C.dim}Sampling: temperature=${cfg.temperature} top_k=${cfg.topK || '(provider default)'} | Memory: ${opts.memory ?? 'auto'}${C.reset}`);
	console.log(`${C.dim}Config: ${resolved.configFilePath || 'none (using defaults)'} | CWD: ${process.cwd()}${C.reset}`);

	const skillCount = skillsLoader.skills.length;
	const ruleCount = skillsLoader.rules.length;
	const mcpCount = resolved.mcpServers.length;
	const parts: string[] = [];
	if (skillCount > 0) parts.push(`Skills: ${skillCount}`);
	if (ruleCount > 0) parts.push(`Rules: ${ruleCount}`);
	if (mcpCount > 0) parts.push(`MCP Servers: ${mcpCount}`);
	if (parts.length > 0) {
		console.log(`${C.dim}${parts.join(' | ')}${C.reset}`);
	}
	console.log('');

	// ---- Self-evolution evidence scan (headless, no LLM call) ----
	// Prints the FACTS the agent would otherwise ask for via agent_self_scan, so
	// an orchestrator/cron can feed them to a reviewer. Read-only.
	if (opts.selfScan !== undefined) {
		const cfg = selfUpdateConfig();
		const evidence = collectRunEvidence({ days: opts.selfScan > 0 ? opts.selfScan : cfg.evidenceDays });
		console.log(formatEvidenceReport(evidence));
		return;
	}

	// ---- Multi-agent audit trail (headless, no LLM call) ----
	// `--trace-show <sessionId>` prints one run's trace (JSONL → markdown) plus
	// the single next action; a bare `--trace-show` lists the traces on disk.
	if (opts.traceShow !== undefined) {
		const root = buildIsolationSpec(opts, resolved.multiAgent, process.cwd()).rootDir;
		if (!opts.traceShow) {
			const dirs = listTraceDirs(root);
			if (dirs.length === 0) {
				console.log(`${C.dim}No multi-agent traces under ${root}/trace${C.reset}`);
			} else {
				console.log(`${C.bold}Multi-agent traces${C.reset} (${root}/trace)`);
				for (const dir of dirs) {
					const meta = readTraceMeta(dir);
					const events = readTraceEvents(dir);
					const sum = summarizeTrace(events);
					console.log(`  ${nodePath.basename(dir)}  ${sum.result}  `
						+ `${sum.pass}/${sum.reviews} pass  ${sum.retries} retry  `
						+ `${C.dim}${meta?.goal ? oneLineText(meta.goal, 60) : ''}${C.reset}`);
				}
			}
			return;
		}
		const dir = findTraceDir(root, opts.traceShow);
		if (!dir) {
			console.error(`${C.red}[TRACE]${C.reset} no trace for "${opts.traceShow}" under ${root}/trace`);
			process.exitCode = 1;
			return;
		}
		const events = readTraceEvents(dir);
		const meta = readTraceMeta(dir) || {
			taskId: opts.traceShow, goal: opts.traceShow, startedAt: '', agents: 0,
			isolation: { mode: '?', rootDir: root }, works: [],
		};
		console.log(renderTraceMarkdown(events, meta));
		const sum = summarizeTrace(events);
		console.log(`${C.dim}summary: ${sum.steps} step(s), ${sum.dispatches} dispatch(es), `
			+ `${sum.reviews} review(s) (${sum.pass} pass / ${sum.fail} fail / ${sum.inconclusive} inconclusive), `
			+ `${sum.retries} retry(es), ${sum.decisions} decision(s), ${sum.artifacts} artifact(s)${C.reset}`);
		console.log(`${C.bold}next:${C.reset} ${nextTraceAction(events)}`);
		return;
	}

	// ---- Langfuse observability (opt-in; fail-open) ----
	// Resolved from LANGFUSE_* env vars / config.yaml `tracing:` / --tracing.
	// Runs for every execution mode, but not for the info-only commands above.
	await setupTracing(AGENT_VERSION, opts.tracing);
	// AFTER setupTracing: its own SIGINT/SIGTERM handler (when tracing is on)
	// flushes spans then calls process.exit(), which fires the `exit` hook this
	// one installs. When tracing is off there is no handler at all → we restore
	// the terminal and exit with the conventional code ourselves.
	installSignalTerminalRestore();

	// Multi-agent is the DEFAULT: a single task still gets three agents — one
	// works, the other two review its changes independently. `--no-multi-agent`
	// (or `multi_agent.enabled: false`) restores the classic single-agent loop.
	// `--batch` and `--parallel` keep their own single-agent semantics unless
	// `--multi-agent` is passed explicitly.
	const multiAgentOn = opts.multiAgent === true
		|| (opts.multiAgent !== false && resolved.multiAgent.enabled && !opts.batch && !opts.parallel);
	if (multiAgentOn && (opts.tasks.length > 0 || opts.worksFile)) {
		// With auto-routing on, a single simple prompt goes to the single-agent
		// loop instead of spawning three agents (see shouldUseMultiAgent).
		const singleTask = !opts.worksFile && opts.tasks.length === 1 ? opts.tasks[0] : undefined;
		if (singleTask === undefined || routeToMultiAgent(opts, resolved, singleTask)) {
			await runMultiAgentMode(opts, resolved, skillsLoader);
			return;
		}
	}
	// `--session <id>` / `--resume` on a multi-agent session (no new task) must
	// continue the workflow from its breakpoint, not fall into the single-agent
	// loop with an empty prompt.
	if (multiAgentOn && !opts.batch && !opts.parallel && (opts.sessionId || opts.resumeLatest)) {
		const probe = opts.sessionId
			? sessionManager.loadSession(opts.sessionId)
			: sessionManager.getLatestSessionForCwd(process.cwd());
		if (probe?.multiAgent) {
			await runMultiAgentMode(opts, resolved, skillsLoader);
			return;
		}
	}

	if (opts.parallel && opts.tasks.length > 1) {
		await runParallelMode(opts.tasks, resolved, opts.memory, opts);
		return;
	}

	// ---- Headless batch mode (--batch): no REPL, deterministic exit code ----
	if (opts.batch) {
		await runBatchMode(opts, resolved, skillsLoader);
		return;
	}

	// ---- Per-run workspace: clone the current repo, work in the clone ----
	// The launch repo is never written to: edits, builds and tests all happen in
	// the workspace, so two agents (or two runs) on the same repo cannot collide.
	const workspace = openRunWorkspace(opts, resolved, 'run');
	const runCwd = workspace?.dir ?? process.cwd();

	const { config, llmProvider, toolRegistry, checkpointManager, memoryClient } = await createServices(resolved, opts.memory, opts, runCwd);
	const modeManager = new AgentModeManager();
	modeManager.switchMode(opts.mode);

	const agentLoop = new AgentLoop(config, llmProvider, toolRegistry, modeManager, checkpointManager, runCwd, memoryClient, tracing);
	// The loop owns the checklist, so it registers the tool (exactly once, even
	// though `createServices` is shared by every mode).
	agentLoop.registerTodoTool();
	if (opts.streaming) {
		agentLoop.setStreaming(true);
	}

	// ---- Model routing: auto-select & switch models per prompt within a session ----
	let modelRouter = new ModelRouter(resolved.modelRouting, resolved.profiles, config);
	let currentModel = config.model;

	// Register the 保底 (guaranteed fallback) model: on an API access timeout or
	// a rate-limit (429 / TPM quota) response the agent transparently switches to
	// it and retries the same request instead of ending the task.
	wireModelFallback(agentLoop, modelRouter);

	const applyModelRouting = (task: string): void => {
		if (!modelRouter.enabled) return;
		const selected = modelRouter.selectConfig(task);
		// Compare against the model the agent is actually using — after a
		// fallback swap the agent may differ from the last routed model.
		if (selected.model === agentLoop.activeModel) return;

		const previousModel = agentLoop.activeModel;
		try {
			const newProvider = LLMProviderFactory.create(selected);
			// swapProvider reports the switch (scenario included) as a MODEL line.
			agentLoop.swapProvider(selected, newProvider, 'routing');
			currentModel = selected.model;
			log(C.dim, 'ROUTE', `scenario ${modelRouter.detectScenario(task)} → ${selected.model}`);
		} catch (err: any) {
			log(C.red, 'ROUTE', `Failed to switch model from ${previousModel} to ${selected.model}: ${err.message}`);
		}
	};

	// Inject skills + rules into agent's system prompt
	// Pass task description for auto-matching skills
	const taskDescription = opts.tasks.length > 0 ? opts.tasks.join(' ') : undefined;
	const extraPrompt = [workspacePromptNote(workspace), buildSkillsContext(skillsLoader, opts.useSkill, taskDescription)]
		.filter(Boolean).join('\n\n');
	if (extraPrompt) {
		agentLoop.setExtraSystemPrompt(extraPrompt);
	}

	// The pinned footer is created further down (after the banner); this holder
	// lets the agent listeners report status before it exists.
	let onFooterStatus: ((status: string) => void) | undefined;
	attachAgentListeners(agentLoop, opts, status => onFooterStatus?.(status), runCwd);

	// ---- Session management ----
	let currentSessionId: string | undefined;
	let currentSessionName = '';
	let autoSaveEnabled = storage.saveSessions;

	// Determine if we should restore a session
	//
	// A bare `--resume` means "the most recent session in the CURRENT working
	// directory", not "the most recent session anywhere". A session belongs to the
	// project it was created in; picking the global latest meant `--resume` inside
	// repo A could drop the user into repo B. `--session <id>` stays explicit and
	// directory-independent.
	const sessionToResume = opts.sessionId
		? sessionManager.loadSession(opts.sessionId)
		: opts.resumeLatest
			? sessionManager.getLatestSessionForCwd(process.cwd())
			: undefined;

	if (sessionToResume) {
		// Restore session context
		const restoreMode = sessionToResume.mode;
		modeManager.switchMode(restoreMode);
		// Rebuild extraSystemPrompt with current version's skills/rules logic
		// (ignore the stored old version's extraSystemPrompt to pick up fixes)
		const rebuiltExtra = buildSkillsContext(skillsLoader, opts.useSkill, undefined);
		agentLoop.restoreFromSession(
			sessionToResume.messages,
			sessionToResume.systemPrompt || '',
			rebuiltExtra || '',
		);
		currentSessionId = sessionToResume.id;
		currentSessionName = sessionToResume.name;

		const date = new Date(sessionToResume.updatedAt).toLocaleString();
		console.log(`${C.magenta}[SESSION]${C.reset} Resumed session "${currentSessionName || currentSessionId}" (${sessionToResume.messageCount} msgs, last updated ${date})`);
		console.log(`${C.dim}  Summary: ${sessionToResume.summary || '(no summary)'}${C.reset}\n`);
	} else if (opts.sessionId) {
		// An explicit id that does not exist must fail loudly rather than silently
		// starting an empty session the user did not ask for.
		console.error(`${C.yellow}[SESSION]${C.reset} Session "${opts.sessionId}" not found in ${storage.sessionsDir}`);
		process.exit(1);
	} else if (opts.resumeLatest) {
		// `--resume` with nothing recorded for THIS directory: say so explicitly.
		// Silent fallback to another directory's session is the bug being fixed, so
		// report the miss and point at the ways to find the session the user meant.
		const forCwd = sessionManager.listSessionsForCwd(process.cwd()).length;
		const total = sessionManager.count;
		console.error(`${C.yellow}[SESSION]${C.reset} No saved session for this directory: ${process.cwd()}`);
		if (total > 0) {
			console.error(`${C.dim}  ${total} session(s) exist for other directories (this one has ${forCwd}).${C.reset}`);
			console.error(`${C.dim}  Use --sessions to list them, or --session <id> to resume one explicitly.${C.reset}`);
		} else {
			console.error(`${C.dim}  No sessions have been saved yet.${C.reset}`);
		}
		process.exit(1);
	} else if (sessionManager.count > 0) {
		// Hint about the latest session IN THIS DIRECTORY — the one `--resume` will
		// actually pick. Advertising the global latest here would teach the user that
		// `--resume` means "some other project's session".
		const latest = sessionManager.getLatestSessionForCwd(process.cwd());
		if (latest) {
			const date = new Date(latest.updatedAt).toLocaleString();
			console.log(`${C.dim}Tip: Resume this directory's last session with --resume (${latest.name || latest.id}, ${latest.messageCount} msgs, ${date})${C.reset}\n`);
		}
	}

	// Helper to auto-save the current session
	const autoSaveSession = (name?: string, error?: string) => {
		if (!autoSaveEnabled) return;
		const state = agentLoop.exportSessionState();
		if (state.messages.length === 0) return;

		const id = currentSessionId || sessionManager.generateId();
		const sessionName = name || currentSessionName || `Session ${new Date().toLocaleString()}`;

		const saved = sessionManager.saveSession(
			id,
			sessionName,
			modeManager.currentMode,
			state.messages,
			state.systemPrompt,
			state.extraSystemPrompt,
			agentLoop.planner.currentPlan,
			error,
		);
		currentSessionId = saved.id;
		currentSessionName = saved.name;
	};

	// ---- Interactive REPL (event-driven, allows /btw during agent execution) ----
	//
	// The last terminal row is a PINNED footer (status + prompt + input). Agent
	// output is written into a scroll region above it, so the line the user is
	// typing into is never scrolled away by the agent's own printing. readline
	// still owns line editing / history / completion; its rendering goes to a
	// sink and the footer draws `rl.line` / `rl.cursor` itself.
	const footer = new PinnedFooter({
		out: process.stdout,
		input: process.stdin,
		completer: createCompleter(sessionManager, skillsLoader, taskLogManager),
	});
	const rl = footer.rl;
	console.log(`${C.dim}Commands: /mode, /profile, /profiles, /stream, /skill, /skills, /parallel, /btw, /btw-undo, /help, exit${C.reset}`);
	console.log(`${C.dim}Session:  /save, /sessions [/all], /resume [id], /new, /auto-save, /delete-session${C.reset}`);
	console.log(`${C.dim}Tasks:   /tasks, /task <id>, /delete-task <id>${C.reset}`);
	console.log(`${C.dim}Tip: /btw <hint> works any time (even while running). Conflicting instructions (e.g. "基于最新版本重新执行") auto-cancel the running tool/plan and pivot; /btw cancel aborts the current tool${C.reset}`);
	console.log(`${C.dim}Tip: control commands (/mode, /tasks, /sessions, /save, /help, exit) run IMMEDIATELY even while a task runs — no need to wait${C.reset}`);
	console.log(`${C.dim}Tip: press Tab to auto-complete commands like /resume, /mode, /profile, /skill${C.reset}`);
	console.log(`${C.dim}Tip: multi-line input — paste a block (sent as ONE task), or end a line with \\ to continue; bare /btw opens a multi-line hint block ended by "."${C.reset}`);
	console.log(`${C.dim}Tip: drag a file into the terminal (or paste its path) and its content is inlined into the prompt — /btw hints too${C.reset}\n`);
	// Start the pinned footer AFTER the banner: everything printed above stays in
	// the scrollback, and from here on the last row belongs to the footer.
	footer.start();

	// Multi-agent is the default for REPL prompts too: one task → 1 worker + 2
	// reviewers. `--no-multi-agent` / `multi_agent.enabled: false` opts out.
	const replMultiAgent = opts.multiAgent === true
		|| (opts.multiAgent !== false && resolved.multiAgent.enabled);

	let agentIsRunning = false;
	/**
	 * True while the multi-agent split-screen TUI owns the terminal.
	 *
	 * The TUI creates its own readline on the same stdin, so the REPL's readline
	 * sees the SAME keystrokes: without this guard, Ctrl+C in the TUI also fired
	 * the REPL's SIGINT handler (`Goodbye!` + `rl.close()` + `footer.dispose()`),
	 * killing the REPL and leaving the terminal in canonical mode with a dead
	 * input row. While the TUI is up, the REPL's line/SIGINT handlers stay inert.
	 */
	let multiAgentTuiActive = false;
	const bufferedLines: string[] = [];
	let processingLock = false;

	/**
	 * Multi-line input collector.
	 *
	 * `readline` emits one `line` event per newline, so every input used to be one
	 * PHYSICAL line: pasting a 20-line prompt ran 20 tasks, and a `/btw` hint
	 * stopped at its first line. The collector decides when a logical input is
	 * complete — see agentMultiLineInput.ts for the three rules (paste burst /
	 * trailing backslash / `/btw` compose block).
	 */
	const multiLine = new MultiLineCollector({ isTTY: !!process.stdin.isTTY });
	let pasteTimer: ReturnType<typeof setTimeout> | undefined;

	const cancelPasteRelease = () => {
		if (pasteTimer !== undefined) {
			clearTimeout(pasteTimer);
			pasteTimer = undefined;
		}
	};

	/**
	 * Release a held line once the paste window closes.
	 *
	 * A pasted block arrives in one stdin write, so all of its lines land inside
	 * the same event-loop turn; holding a completed line for a few milliseconds
	 * therefore collects exactly the pasted lines and nothing else.
	 *
	 * While a multi-line block is open the same timer only refreshes the prompt,
	 * which is what keeps a 20-line paste from printing 20 prompts.
	 */
	const armPasteRelease = () => {
		cancelPasteRelease();
		pasteTimer = setTimeout(() => {
			pasteTimer = undefined;
			if (multiLine.isComposing || multiLine.isAwaitingContinuation) {
				displayPrompt();
				return;
			}
			const ready = multiLine.drain();
			if (ready !== undefined) void dispatchInput(ready);
		}, MULTI_LINE_PASTE_WINDOW_MS);
	};

	/** Render a possibly multi-line snippet on one line for log output. */
	const oneLine = (text: string, max = 100): string => oneLineText(text, max);

	/** Open a `/btw` multi-line hint block and explain how to close it. */
	const beginBtwCompose = () => {
		multiLine.beginCompose('btw');
		log(C.magenta, 'BTW', `Multi-line hint — type one or more lines, then a line containing only "${MULTI_LINE_COMPOSE_TERMINATOR}" to send (Ctrl+C cancels)`);
	};

	/**
	 * The mode shown in the prompt.
	 *
	 * Read from the live `AgentModeManager` rather than `opts.mode`: `/mode` and
	 * `/resume` both change the mode at runtime, and a frozen snapshot kept the
	 * prompt advertising the startup mode forever.
	 */
	const currentModeLabel = (): string => {
		switch (modeManager.currentMode) {
			case AgentMode.Plan: return 'Plan';
			case AgentMode.Ask: return 'Ask';
			default: return 'Agent';
		}
	};

	const displayPrompt = () => {
		// The prompt lives in the pinned footer (last row), so it is never scrolled
		// away by agent output. `footer.setPrompt` only changes the prompt part;
		// the status part is owned by `setFooterStatus`.
		// A `/btw` block is open: show a distinct prompt so the user can see that
		// lines are being collected into one multi-line hint rather than queued.
		if (multiLine.isComposing) {
			const collected = multiLine.pendingLineCount;
			footer.setPrompt(`btw${collected > 0 ? `[${collected}]` : ''}> `);
			return;
		}
		// A trailing backslash promised a continuation line.
		if (multiLine.isAwaitingContinuation) {
			footer.setPrompt('...> ');
			return;
		}
		if (agentIsRunning) {
			footer.setPrompt('[running - /btw to intervene] ');
		} else {
			footer.setPrompt(`${currentModeLabel()}> `);
		}
	};

	/** Update the status half of the pinned footer. */
	const setFooterStatus = (status: string) => footer.setStatus(status);
	const idleFooterStatus = () => setFooterStatus(formatFooterStatus({ mode: currentModeLabel() }));
	onFooterStatus = setFooterStatus;
	idleFooterStatus();

	/**
	 * Run one task body: skills context, model routing, the agent loop, and the
	 * session/task-log bookkeeping around it.
	 *
	 * Does NOT own `agentIsRunning` — `runAgentTask` does, so exactly one place
	 * decides when the REPL is busy. (Two owners used to race: `processTask`
	 * cleared the flag itself, which made a concurrent `/btw` see "idle" mid-run.)
	 */
	const processTask = async (task: string) => {
		const startedAt = Date.now();
		setFooterStatus(formatFooterStatus({ mode: currentModeLabel(), running: true }));
		try {
			// Rebuild skills context with the actual task for auto-matching
			const taskExtra = buildSkillsContext(skillsLoader, undefined, task);
			agentLoop.setExtraSystemPrompt(taskExtra);

			// Auto-select/switch model based on the prompt scenario
			applyModelRouting(task);

			await agentLoop.run(task);
			autoSaveSession(task.substring(0, 80), agentLoop.lastTaskError);
			// Auto-save task log
			const status = agentLoop.lastTaskError ? 'failed' : 'completed';
			const taskLog = agentLoop.exportTaskLog(status, agentLoop.lastTaskError);
			taskLogManager.saveTaskLog(taskLog);
		} catch (err: any) {
			log(C.red, 'ERROR', err.message);
		} finally {
			setFooterStatus(formatFooterStatus({
				mode: currentModeLabel(),
				error: !!agentLoop.lastTaskError,
				elapsedSec: Math.round((Date.now() - startedAt) / 1000),
			}));
		}
	};

	// Process any input buffered while the agent was running.
	//
	// Insertion order is preserved, so prompts run in the order they were typed.
	// A buffered line is ALSO re-classified: a control command (or a refusing one)
	// must not become a task just because it was typed a moment too early — that is
	// exactly the "my command did nothing / went to the LLM" bug, in the queued
	// path. Only real prompts and /btw reach the agent.
	const drainBufferedLines = async () => {
		while (bufferedLines.length > 0) {
			const next = bufferedLines.shift()!;
			const decision = decideRunningLine(next, { agentRunning: agentIsRunning });

			if (decision.route === 'immediate' || decision.route === 'refuse') {
				if (EXIT_WORDS.has(next.toLowerCase())) {
					void gracefulExit();
					return;
				}
				if (decision.route === 'refuse') {
					// A queued command that was refused never saw a running task at the
					// moment it is executed, so do not claim "while a task is running".
					log(C.yellow, 'REFUSED', refusalMessage(decision, false));
				} else if (await handleCommand(next)) {
					// No "executed from the queue" banner when the agent is idle: the line
					// is simply being handled in order, and the banner read like a
					// cancellation notice next to the command's own output.
					if (agentIsRunning) {
						log(C.dim, 'QUEUED', `${decision.command} — ${decision.reason ?? 'executed from the queue'}`);
					}
				} else {
					log(C.yellow, 'REPL', `no handler for ${decision.command} — nothing was done`);
				}
				continue;
			}

			if (decision.route === 'btw') {
				const hint = next.slice(4).trim();
				if (hint && hint !== 'cancel' && hint !== 'abort') {
					const expanded = expandInputAttachments(hint);
					if (expanded.suppressed) continue;
					log(C.magenta, 'BTW', `Buffered hint as prompt: "${oneLine(expanded.text, 80)}"`);
					await runAgentTask(expanded.prompt);
				}
				continue;
			}

			console.log(`\n${C.dim}--- Processing queued: "${next.substring(0, 80)}${next.length > 80 ? '...' : ''}" ---${C.reset}`);
			await runAgentTask(next);
		}
	};

	// Shared graceful exit — saves session, disposes agent, and exits cleanly.
	// Used by both the "exit" command and Ctrl+C (SIGINT).
	const gracefulExit = async () => {
		try {
			// Cancel agent if running
			if (agentIsRunning) {
				agentLoop.cancel();
				agentIsRunning = false;
			}
			// Save session for resuming later
			autoSaveSession();
			if (currentSessionId) {
				console.log(`\n${C.dim}Session saved: ${currentSessionId}${C.reset}`);
			}
			// Where the work landed + the patch to apply to the launch repo.
			reportRunWorkspace(workspace);
			console.log(`${C.dim}Goodbye!${C.reset}`);
		} catch (e) {
			// Ensure we always try to clean up even if save fails
			console.error('Error during graceful exit:', e);
		}
		rl.close();
		footer.dispose();
		agentLoop.dispose();
		// Flush any pending Langfuse spans before exit.
		await flushTracing();
		// Exit through the event loop instead of `process.exit()`: with stdout piped
		// (`code-agent … | tee`, a PTY wrapper, a parent job capturing output) queued
		// writes are asynchronous, and a hard exit can drop the last lines. The
		// backstop still forces the exit if something else holds the loop open.
		holdExit(0);
	};

	/**
	 * Execute one REPL line.
	 *
	 * Returns true when the line was a command and false when it is a prompt that
	 * still needs to go through the agent loop.
	 *
	 * Split out from the readline handler so the SAME dispatcher serves both the
	 * idle path and the "typed while the agent is running" path. Previously the
	 * running path had its own `else { buffer }` fallback, which meant `/mode ask`,
	 * `/tasks`, `/sessions` and even `exit` were queued until the task finished.
	 */
	const handleCommand = async (trimmed: string): Promise<boolean> => {
		// ---- Session commands ----
		if (trimmed.startsWith('/save')) {
			const name = trimmed.slice(5).trim() || currentSessionName || '';
			autoSaveSession(name);
			console.log(`${C.green}Session saved: ${currentSessionId}${C.reset}${name ? ` (${name})` : ''}`);
			return true;
		}

		if (trimmed === '/sessions' || trimmed === '/sessions all') {
			// Default: this directory only (that is what `/resume` and `--resume`
			// resume from). `/sessions all` keeps the old whole-store view for the
			// case where the session you want was created elsewhere.
			const all = trimmed.endsWith(' all');
			const sessions = all
				? sessionManager.listSessions()
				: sessionManager.listSessionsForCwd(process.cwd());
			const scope = all ? 'all directories' : `this directory: ${process.cwd()}`;
			if (sessions.length === 0) {
				const total = sessionManager.count;
				console.log(`${C.dim}No saved sessions for ${scope}.${C.reset}`);
				if (!all && total > 0) {
					console.log(`${C.dim}${total} session(s) exist for other directories — /sessions all to list them.${C.reset}`);
				}
			} else {
				console.log(`\n${C.bold}Saved sessions (${sessions.length} — ${scope}):${C.reset}\n`);
				for (const s of sessions) {
					const date = new Date(s.updatedAt).toLocaleString();
					const modeLabel2 = s.mode === AgentMode.Plan ? 'Plan' : s.mode === AgentMode.Ask ? 'Ask' : 'Agent';
					const isCurrent = s.id === currentSessionId ? ` ${C.green}(current)` : '';
					console.log(`  ${C.cyan}${s.id}${C.reset}${isCurrent}`);
					console.log(`    ${C.bold}Name:${C.reset} ${s.name || '(unnamed)'}  ${C.bold}Mode:${C.reset} ${modeLabel2}  ${C.bold}Msgs:${C.reset} ${s.messageCount}`);
					console.log(`    ${C.bold}Updated:${C.reset} ${date}`);
					if (s.summary) {
						console.log(`    ${C.dim}${s.summary.substring(0, 120)}${C.reset}`);
					}
					if (s.error) {
						console.log(`    ${C.red}error: ${s.error.substring(0, 160)}${C.reset}`);
					}
					console.log('');
				}
			}
			return true;
		}

		if (trimmed.startsWith('/resume')) {
			const targetId = trimmed.slice(7).trim();
			// Bare `/resume` means "the latest session in THIS directory", matching
			// `--resume`. Falling back to the global latest would resume an
			// unrelated project, which is exactly the bug reported for `--resume`.
			const session = targetId
				? sessionManager.loadSession(targetId)
				: sessionManager.getLatestSessionForCwd(process.cwd());

			if (!session) {
				if (targetId) {
					log(C.yellow, 'SESSION', `Session "${targetId}" not found`);
				} else {
					log(C.yellow, 'SESSION', `No saved session for this directory (${process.cwd()}). Use /sessions to list them all.`);
				}
				return true;
			}

			autoSaveSession();
			modeManager.switchMode(session.mode);
			// Rebuild extraSystemPrompt with current version — ignore stored old version
			const rebuiltExtra = buildSkillsContext(skillsLoader, undefined, undefined);
			agentLoop.restoreFromSession(
				session.messages,
				session.systemPrompt || '',
				rebuiltExtra || '',
			);
			currentSessionId = session.id;
			currentSessionName = session.name;

			const date = new Date(session.updatedAt).toLocaleString();
			console.log(`${C.magenta}[SESSION]${C.reset} Resumed "${session.name || session.id}" (${session.messageCount} msgs, ${date})`);
			return true;
		}

		if (trimmed === '/new') {
			autoSaveSession();
			agentLoop.restoreFromSession([], '', extraPrompt || '');
			currentSessionId = undefined;
			currentSessionName = '';
			console.log(`${C.magenta}[SESSION]${C.reset} Started new session`);
			return true;
		}

		if (trimmed === '/auto-save') {
			autoSaveEnabled = !autoSaveEnabled;
			console.log(`${C.magenta}[SESSION]${C.reset} Auto-save ${autoSaveEnabled ? 'enabled' : 'disabled'}`);
			return true;
		}

		// ---- Task log commands ----
		if (trimmed === '/tasks') {
			const taskLogs = taskLogManager.listTaskLogs();
			if (taskLogs.length === 0) {
				console.log(`${C.dim}No saved task logs.${C.reset}`);
			} else {
				console.log(`\n${C.bold}Task logs (${taskLogs.length}):${C.reset}\n`);
				for (const t of taskLogs) {
					const date = new Date(t.startedAt).toLocaleString();
					const dur = (t.durationMs / 1000).toFixed(1);
					const statusIcon = t.status === 'completed' ? `${C.green}✓` : t.status === 'failed' ? `${C.red}✗` : `${C.yellow}⊘`;
					console.log(`  ${C.cyan}${t.id}${C.reset} ${statusIcon}${C.reset}  ${C.dim}${dur}s${C.reset}`);
					console.log(`    ${t.task.substring(0, 100)}`);
					console.log(`    ${C.dim}${new Date(t.startedAt).toLocaleString()} | ${t.mode} | ${t.totalSteps} steps | ${t.totalToolCalls} tools${C.reset}`);
					console.log('');
				}
			}
			return true;
		}

		if (trimmed.startsWith('/task ') || trimmed === '/task') {
			const targetId = trimmed.slice(6).trim();
			if (!targetId) {
				// Previously `/task` fell through and was sent to the LLM as a task.
				log(C.yellow, 'TASK', 'Usage: /task <id>   (use /tasks to list ids)');
				return true;
			}
			const entry = taskLogManager.loadTaskLog(targetId);
			if (!entry) {
				console.log(`${C.yellow}Task log "${targetId}" not found${C.reset}`);
			} else {
				console.log(`\n${C.bold}=== Task Log: ${entry.id} ===${C.reset}\n`);
				console.log(taskLogManager.formatTaskLog(entry));
			}
			return true;
		}

		if (trimmed.startsWith('/delete-task ')) {
			const targetId = trimmed.slice(13).trim();
			if (taskLogManager.deleteTaskLog(targetId)) {
				console.log(`${C.green}Task log "${targetId}" deleted${C.reset}`);
			} else {
				console.log(`${C.yellow}Task log "${targetId}" not found${C.reset}`);
			}
			return true;
		}

		if (trimmed === '/delete-task') {
			log(C.yellow, 'TASK', 'Usage: /delete-task <id>   (use /tasks to list ids)');
			return true;
		}

		// ---- /delete-session: the completer advertises it; delete through the manager ----
		if (trimmed.startsWith('/delete-session')) {
			const targetId = trimmed.slice(15).trim();
			if (!targetId) {
				log(C.yellow, 'SESSION', 'Usage: /delete-session <id>   (use /sessions to list ids)');
				return true;
			}
			const deleted = sessionManager.deleteSession(targetId);
			if (deleted) {
				if (currentSessionId === targetId) {
					currentSessionId = undefined;
					currentSessionName = '';
				}
				console.log(`${C.green}Session "${targetId}" deleted${C.reset}`);
			} else {
				console.log(`${C.yellow}Session "${targetId}" not found${C.reset}`);
			}
			return true;
		}

		// ---- /help: list the real commands (never forwarded to the LLM) ----
		if (trimmed === '/help') {
			console.log(`\n${C.bold}Commands${C.reset}`);
			for (const line of REPL_COMMAND_HELP) console.log(`  ${line}`);
			console.log(`\n${C.dim}Tip: /btw <hint> works even while a task runs; control commands like${C.reset}`);
			console.log(`${C.dim}/mode, /tasks, /sessions, /save and exit run immediately without waiting.${C.reset}\n`);
			return true;
		}

		// ---- Mode/profile commands ----
		// Accept the bare forms too: `/mode` with no argument used to be forwarded
		// to the LLM as a prompt ("do /mode").
		if (trimmed.startsWith('/mode ') || trimmed === '/mode') {
			const newMode = trimmed.slice(6).trim();
			if (!newMode) {
				log(C.magenta, 'MODE', `Current mode: ${currentModeLabel()}. Usage: /mode <agent|plan|ask>`);
				return true;
			}
			if (newMode === 'plan') modeManager.switchMode(AgentMode.Plan);
			else if (newMode === 'ask') modeManager.switchMode(AgentMode.Ask);
			else modeManager.switchMode(AgentMode.Agent);
			log(C.magenta, 'MODE', `Switched to ${newMode}`);
			return true;
		}

		if (trimmed === '/stream') {
			agentLoop.setStreaming(!opts.streaming);
			opts.streaming = !opts.streaming;
			log(C.magenta, 'STREAM', `Streaming ${opts.streaming ? 'enabled' : 'disabled'}`);
			return true;
		}

		if (trimmed === '/profiles') {
			const profiles = listProfiles();
			for (const p of profiles) {
				const active = p.name === resolved.profileName ? ` ${C.green}(active)` : '';
				console.log(`  ${C.cyan}${p.name}${C.reset}  ${C.dim}${p.provider}/${p.model}${active}${C.reset}`);
			}
			return true;
		}

		if (trimmed.startsWith('/profile ')) {
			const newProfileName = trimmed.slice(9).trim();
			const previousProfile = resolved.profileName;
			const previousModel = currentModel;
			try {
				const newResolved = loadConfigForProfile(newProfileName);
				if (!newResolved.agentConfig.apiKey) {
					log(C.red, 'ERROR', `Profile "${newProfileName}" has no API key configured`);
					return true;
				}
				const newProvider = LLMProviderFactory.create(newResolved.agentConfig);
				agentLoop.swapProvider(newResolved.agentConfig, newProvider, 'profile');
				resolved = newResolved;
				setResolvedSkillDirs(newResolved.skillsDirs);
				modelRouter = new ModelRouter(newResolved.modelRouting, newResolved.profiles, newResolved.agentConfig);
				currentModel = newResolved.agentConfig.model;
				// Re-register the 保底 model for the new profile's routing config.
				wireModelFallback(agentLoop, modelRouter);
				const nc = newResolved.agentConfig;
				log(C.magenta, 'PROFILE', `Switched ${previousProfile} (${previousModel}) → ${newProfileName} (${nc.provider}/${nc.model})`);
			} catch (err: any) {
				log(C.red, 'ERROR', `Failed to switch profile: ${err.message}`);
			}
			return true;
		}

		if (trimmed === '/skills') {
			if (skillsLoader.skills.length === 0) {
				console.log(`${C.dim}No skills loaded. Configure skills directories in config.yaml.${C.reset}`);
			} else {
				console.log(`\n${C.bold}Loaded skills (${skillsLoader.skills.length}):${C.reset}`);
				for (const s of skillsLoader.skills) {
					console.log(`  ${C.cyan}${s.name}${C.reset}  ${C.dim}${s.description.substring(0, 80)}${C.reset}`);
					if (s.whenToUse) {
						console.log(`      whenToUse: ${C.dim}${s.whenToUse.substring(0, 100)}${C.reset}`);
					}
				}
			}
			console.log(`${C.dim}Skill tools: skill_catalog / create_skill / update_skill (ask the agent to manage skills)${C.reset}`);
			return true;
		}

		// `/skill` with NO name clears the activation. Until now that only worked
		// for a literal `/skill ` (trailing space) — an invisible requirement, so
		// users who activated a skill had no discoverable way back to the default
		// prompt, and a bare `/skill` was forwarded to the LLM as a prompt.
		if (trimmed === '/skill' || trimmed.startsWith('/skill ')) {
			const skillName = trimmed.slice(6).trim();
			// In REPL mode, no task description yet — but pass empty so the
			// explicitly activated skill still gets its full content via buildSkillsContext.
			const newExtra = buildSkillsContext(skillsLoader, skillName, undefined);
			agentLoop.setExtraSystemPrompt(newExtra);
			if (!skillName) {
				log(C.magenta, 'SKILL', 'Cleared active skill — back to the default prompt (rules + auto-matched skills)');
				return true;
			}
			const known = skillsLoader.skills.some(s => s.name === skillName);
			log(C.magenta, 'SKILL', known
				? `Activated skill: ${skillName}`
				: `Activated skill: ${skillName} ${C.yellow}(not in the loaded skill list — /skills to check)${C.reset}`);
			return true;
		}

		// ---- /use-skill: the completer advertises it, so it must behave like /skill ----
		if (trimmed === '/use-skill' || trimmed.startsWith('/use-skill ')) {
			const skillName = trimmed.slice(10).trim();
			const newExtra = buildSkillsContext(skillsLoader, skillName, undefined);
			agentLoop.setExtraSystemPrompt(newExtra);
			if (!skillName) {
				log(C.magenta, 'SKILL', 'Cleared active skill — back to the default prompt (rules + auto-matched skills)');
				return true;
			}
			const known = skillsLoader.skills.some(s => s.name === skillName);
			log(C.magenta, 'SKILL', known
				? `Activated skill: ${skillName}`
				: `Activated skill: ${skillName} ${C.yellow}(not in the loaded skill list — /skills to check)${C.reset}`);
			return true;
		}

		if (trimmed.startsWith('/parallel ')) {
			const tasks = trimmed.slice(10).match(/"[^"]+"/g)?.map(t => t.replace(/"/g, '')) || [];
			if (tasks.length >= 2) {
				await runParallelMode(tasks, resolved, opts.memory);
			} else {
				log(C.red, 'ERROR', 'Provide at least 2 tasks in quotes: /parallel "task1" "task2"');
			}
			return true;
		}

		if (trimmed === '/continue' || trimmed === 'continue') {
			try {
				// `continueSession` runs the agent, so it is a task for the REPL's
				// purposes: mark the REPL busy, otherwise lines typed during the
				// resumed run would be treated as idle commands.
				agentIsRunning = true;
				try {
					await agentLoop.continueSession();
				} finally {
					agentIsRunning = false;
				}
				autoSaveSession();
				const status = agentLoop.lastTaskError ? 'failed' : 'completed';
				const taskLog = agentLoop.exportTaskLog(status, agentLoop.lastTaskError);
				taskLogManager.saveTaskLog(taskLog);
			} catch (err: any) {
				log(C.red, 'ERROR', err.message);
			}
			return true;
		}

		// ---- /btw-undo: take back hints that are still steering the context ----
		// A wrong `/btw` hint is otherwise permanent: it is replayed in every
		// request, and a supersede also replaced the pinned task anchor.
		if (trimmed === '/btw-undo' || trimmed === '/unbtw'
			|| trimmed.startsWith('/btw-undo ') || trimmed.startsWith('/unbtw ')) {
			const all = /\ball\b/.test(trimmed);
			const result = agentLoop.undoBtwHints({ all });
			const total = result.removed + result.droppedPending;
			if (total === 0 && result.vanished === 0) {
				log(C.yellow, 'BTW', 'No /btw hints are present in the current context — nothing to remove.');
				return true;
			}
			if (result.removed > 0) {
				log(C.magenta, 'BTW', `Removed ${result.removed} injected hint(s) from the context:`);
				for (const preview of result.previews.slice(0, 5)) {
					console.log(`${C.dim}    - "${oneLine(preview, 90)}"${C.reset}`);
				}
			}
			if (result.droppedPending > 0) {
				log(C.magenta, 'BTW', `Dropped ${result.droppedPending} hint(s) that had not reached the model yet.`);
			}
			if (result.vanished > 0) {
				log(C.yellow, 'BTW', `${result.vanished} hint(s) were already compacted into a summary and cannot be removed individually.`);
			}
			if (result.restoredTask !== undefined) {
				log(C.green, 'BTW', `Task restored to: "${oneLine(result.restoredTask, 90)}"`);
			}
			if (result.withdrawalInjected) {
				log(C.dim, 'BTW', 'Told the running agent to disregard the withdrawn hint(s).');
			}
			if (total === 0 && result.vanished > 0) {
				log(C.yellow, 'BTW', 'Nothing could be removed from the live context.');
			}
			return true;
		}

		// ---- /btw when agent is idle: treat as a direct prompt and respond immediately ----
		// A bare `/btw` opens a multi-line hint block. Without this it fell through
		// to `return false` and the literal string "/btw" was sent to the model as a
		// task prompt.
		if (trimmed === '/btw') {
			beginBtwCompose();
			return true;
		}
		if (trimmed.startsWith('/btw ')) {
			const hint = trimmed.slice(5).trim();
			if (hint) {
				if (hint === 'cancel' || hint === 'abort') {
					log(C.yellow, 'BTW', 'No agent currently running. Use /btw cancel while agent is running to abort a tool.');
				} else {
					// Idle `/btw` is a direct prompt, so dropped files in the hint are
					// inlined exactly as they are for a plain prompt.
					const expanded = expandInputAttachments(hint);
					if (!expanded.suppressed) {
						log(C.magenta, 'BTW', `Direct prompt: "${oneLine(expanded.text)}"`);
						// Run through the serialized wrapper so lines typed while this
						// prompt runs are still routed (and buffered) correctly.
						await runAgentTask(expanded.prompt);
						await drainBufferedLines();
					}
				}
			} else {
				log(C.yellow, 'BTW', 'Usage: /btw <your hint>  or  /btw cancel  (to abort current tool)');
			}
			return true;
		}

		// ---- /cancel (idle): nothing to cancel, but do not forward it to the LLM ----
		if (trimmed === '/cancel') {
			log(C.yellow, 'CANCEL', 'No task currently running.');
			return true;
		}

		return false;
	};

	/**
	 * Run one agent task, serialized: exactly one task owns the context window.
	 *
	 * `agentIsRunning` is what the line handler reads to decide whether a new line
	 * is a prompt that must queue behind this one.
	 *
	 * Multi-agent is the default: the task becomes one work item, one slot works
	 * on it and the other two review the change independently. `--no-multi-agent`
	 * (or `multi_agent.enabled: false`) keeps the classic single-agent loop.
	 */
	const runAgentTask = async (task: string): Promise<void> => {
		agentIsRunning = true;
		try {
			if (replMultiAgent && routeToMultiAgent(opts, resolved, task)) {
				await runMultiAgentForTask(task);
			} else {
				await processTask(task);
			}
		} finally {
			agentIsRunning = false;
		}
	};

	/**
	 * Run one REPL prompt through the 3-slot multi-agent workflow.
	 *
	 * The multi-agent TUI owns the whole screen (alternate screen), so the pinned
	 * footer is stopped first and restarted afterwards — the two UIs never fight
	 * over the last row.
	 */
	const runMultiAgentForTask = async (task: string): Promise<void> => {
		const startedAt = Date.now();
		setFooterStatus(formatFooterStatus({ mode: 'Multi', running: true }));
		footer.stop();
		multiAgentTuiActive = true;
		try {
			const maOpts: CLIOptions = { ...opts, tasks: [task], worksFile: undefined, multiAgent: true };
			await runMultiAgentMode(maOpts, resolved, skillsLoader, { fromRepl: true });
		} catch (err: any) {
			log(C.red, 'ERROR', err.message);
		} finally {
			multiAgentTuiActive = false;
			footer.start();
			footer.refresh();
			setFooterStatus(formatFooterStatus({
				mode: currentModeLabel(),
				elapsedSec: Math.round((Date.now() - startedAt) / 1000),
			}));
		}
	};

	/** Route a `/btw …` line into the running agent (hint, supersede, or cancel). */
	const handleBtw = async (hint: string): Promise<void> => {
		if (!hint) {
			log(C.yellow, 'BTW', 'Usage: /btw <your hint>  or  /btw cancel  (to abort current tool)');
			return;
		}
		if (hint === 'cancel' || hint === 'abort') {
			if (agentLoop.cancelCurrentTool()) {
				log(C.magenta, 'BTW', 'Cancelling current tool execution...');
				return;
			}
			const outcome = await agentLoop.injectBtwHint(hint);
			log(C.yellow, 'BTW', outcome.kind === 'superseded'
				? 'No tool running — asking the agent to stop the current task'
				: 'No tool currently running to cancel');
			return;
		}
		// Dropped/pasted files in a `/btw` hint are inlined like a normal prompt.
		// `classifyText` stays the user's own words, so a log that happens to
		// contain "改为" cannot turn a hint into a task supersede.
		const expanded = expandInputAttachments(hint);
		if (expanded.suppressed) return;
		// Classify first: an instruction that replaces the running task aborts the
		// in-flight tool call and drops the plan, instead of being queued behind a
		// long build/poll.
		const outcome = await agentLoop.injectBtwHint(expanded.prompt, { classifyText: expanded.text });
		if (outcome.kind === 'superseded') {
			log(C.magenta, 'BTW', `Task superseded — ${outcome.toolCancelled ? 'aborted the running tool and ' : ''}pivoting to: "${oneLine(expanded.text, 80)}"`);
			if (outcome.reason) log(C.dim, 'BTW', `reason: ${outcome.reason}`);
		} else if (outcome.kind === 'cancelled') {
			log(C.magenta, 'BTW', 'Cancelling current tool execution...');
		} else {
			log(C.magenta, 'BTW', `Hint injected: "${oneLine(expanded.text)}"`);
		}
	};

	/**
	 * Dispatch one COMPLETE logical input (a typed line, a whole pasted block, or a
	 * finished `/btw` multi-line hint).
	 */
	const dispatchInput = async (input: string): Promise<void> => {
		let trimmed = input.trim();

		// ---- Dragged / pasted file paths become prompt content ----
		// Done BEFORE classification for two reasons:
		//   1. a dropped absolute path starts with `/`, which the router would read
		//      as an unknown slash command and refuse;
		//   2. the inlined content must travel with the prompt either way (new task
		//      or queued behind the running one).
		// Command lines are skipped: `/task /tmp/log` keeps its argument untouched
		// and `/btw …` expands its hint inside handleBtw (only the hint is prompt).
		if (trimmed && !isCommandLine(trimmed)) {
			const expanded = expandInputAttachments(trimmed);
			if (expanded.suppressed) {
				displayPrompt();
				return;
			}
			trimmed = expanded.prompt;
		}

		// ---- Agent is running: /btw steers it, safe control commands run NOW,
		//      real prompts queue, unsafe commands are refused out loud ----
		if (agentIsRunning) {
			const decision = decideRunningLine(trimmed, { agentRunning: true });

			switch (decision.route) {
				case 'btw':
					if (trimmed.slice(4).trim()) {
						await handleBtw(trimmed.slice(4).trim());
					} else {
						// Bare `/btw` while running: open the multi-line hint block
						// instead of logging a usage error.
						beginBtwCompose();
					}
					break;
				case 'immediate':
					// Runs concurrently with the agent on purpose: these commands only
					// touch REPL state or the agent's cancellation signal, never the
					// message history the running loop is writing to.
					if (EXIT_WORDS.has(trimmed.toLowerCase())) {
						void gracefulExit();
						return;
					}
					log(C.dim, 'NOW', `${decision.command} — ${decision.reason ?? 'running immediately'}`);
					if (!(await handleCommand(trimmed))) {
						// A command classified as safe must have a handler. If it does
						// not, say so instead of silently doing nothing.
						log(C.yellow, 'REPL', `no handler for ${decision.command} — nothing was done`);
					}
					break;
				case 'refuse':
					log(C.yellow, 'REFUSED', refusalMessage(decision));
					break;
				default:
					if (trimmed) {
						bufferedLines.push(trimmed);
						log(C.dim, 'QUEUED', `"${oneLine(trimmed, 60)}" — will process after current task`);
					}
					break;
			}
			displayPrompt();
			return;
		}

		// ---- Prevent overlapping line processing ----
		if (processingLock) {
			bufferedLines.push(trimmed);
			return;
		}

		// ---- Agent is idle ----
		if (!trimmed) {
			displayPrompt();
			return;
		}
		if (EXIT_WORDS.has(trimmed.toLowerCase())) {
			void gracefulExit();
			return;
		}

		processingLock = true;
		try {
			// Anything queued while a PREVIOUS run was finishing is handled first, in
			// order. This is what makes a fast burst of piped/typed lines reliable:
			// the queue used to be drained only after a task ran, so a burst of pure
			// commands (e.g. `/help` then `/tasks`) left everything after the first in
			// the queue forever.
			await drainBufferedLines();
			if (agentIsRunning) return;

			if (await handleCommand(trimmed)) {
				// A command can finish while more lines were already typed/piped, e.g.
				// `printf '/help\n/tasks\n' | code-agent`. Those went to the buffer when
				// they arrived (processingLock was still held), so drain them here or
				// they would sit there until some later task completed.
				await drainBufferedLines();
				return;
			}

			// ---- Task execution ----
			await runAgentTask(trimmed);
			// Process any buffered input (typed during agent execution)
			await drainBufferedLines();
		} finally {
			processingLock = false;
			displayPrompt();
		}
	};

	/**
	 * One physical line from readline.
	 *
	 * The collector decides whether this completed a logical input. A pasted block
	 * is released by the debounce timer, a `/btw` block by its `.` terminator.
	 */
	rl.on('line', (raw: string) => {
		// The multi-agent TUI owns stdin while it is up: its own readline already
		// handled this line (queued it as a work item). Dispatching it here too
		// would run it as a REPL command/task on top of the workflow.
		if (multiAgentTuiActive) return;
		const wasComposing = multiLine.isComposing;
		const ready = multiLine.push(raw);

		if (ready === undefined) {
			// Nothing to dispatch yet: keep collecting. The timer either releases a
			// completed burst or refreshes the prompt of an open multi-line block.
			armPasteRelease();
			return;
		}

		cancelPasteRelease();

		if (wasComposing) {
			// A `/btw` block closed. Re-enter through the normal dispatcher as a
			// `/btw <multi-line hint>` line so the running/idle routing is unchanged.
			const hint = composeResultToHint(ready);
			if (!hint) {
				log(C.yellow, 'BTW', 'Empty hint — nothing was sent.');
				displayPrompt();
				return;
			}
			void dispatchInput(`/btw ${hint}`);
			return;
		}

		void dispatchInput(ready);
	});

	// Handle Ctrl+C gracefully — same as "exit": save session and quit.
	// Exception: while a multi-line block is being collected, Ctrl+C aborts just
	// that block (exiting would throw away a half-typed hint for no reason).
	rl.on('SIGINT', () => {
		// While the multi-agent TUI is up, Ctrl+C belongs to the TUI: it cancels
		// the run and hands the screen back to the REPL. Letting the REPL's
		// handler run too printed "Goodbye!", closed the readline and disposed the
		// footer — the REPL died and the terminal was left in canonical mode.
		if (multiAgentTuiActive) return;
		if (multiLine.isComposing || multiLine.isAwaitingContinuation) {
			const discarded = multiLine.abortCompose();
			cancelPasteRelease();
			log(C.yellow, 'REPL', discarded > 0
				? `multi-line input cancelled (${discarded} line(s) discarded)`
				: 'multi-line input cancelled');
			displayPrompt();
			return;
		}
		void gracefulExit();
	});

	displayPrompt();

	// If a task was passed on CLI, inject it into the REPL so /btw works during execution.
	//
	// Dispatched DIRECTLY instead of `rl.write(task + '\n')`: a prompt that
	// carries a piped `<stdin>` block is multi-line, and readline emits one
	// `line` event per newline — the block would run as N separate tasks. The
	// collector's pipe rule ("one line is one input") is right for a human
	// typing, but a resolved prompt is already one logical input.
	if (opts.tasks.length > 0) {
		void dispatchInput(opts.tasks.join(' '));
	}
}

const CLI_EXCLUDED_RULE_PATTERNS = ['askquestion', 'durable-request', 'durable request'];

function buildSkillsContext(loader: SkillsLoader, activeSkill?: string, taskDescription?: string): string {
	let prompt = '';

	// Preload ALL rules content (not just alwaysApply) for auto-matching
	prompt += loader.buildPreloadRulesPromptSection(CLI_EXCLUDED_RULE_PATTERNS);

	// Auto-match skills based on the user's task description
	let preActivatedSkills: Set<string> | undefined;
	if (taskDescription) {
		preActivatedSkills = loader.getAutoMatchedSkills(taskDescription);
	}

	// If user explicitly activated a skill, always include it
	if (activeSkill) {
		if (!preActivatedSkills) preActivatedSkills = new Set();
		preActivatedSkills.add(activeSkill);
	}

	// Build skills section — pre-activated skills get their FULL content included
	prompt += loader.buildSkillsPromptSection(preActivatedSkills);

	// "Skills of skills" meta-skill: teach the agent to package its own skills
	// (canonical SKILL.md contract, dedup recall, publication location).
	const skillDirs = getResolvedSkillDirs();
	prompt += loader.buildMetaSkillPromptSection(skillDirs);

	// Self-evolution methodology: how to read run evidence, judge a finding, and
	// release the fix through the gate. Empty when the feature is disabled.
	prompt += buildSelfEvolvePromptSection(selfUpdateConfig());

	// If user explicitly activated a skill not in the auto-matched set,
	// append its full content separately (redundancy for safety)
	if (activeSkill) {
		const content = loader.getSkillContent(activeSkill);
		if (content && preActivatedSkills?.has(activeSkill)) {
			// Content already included via buildSkillsPromptSection — skip duplicate
		} else if (content) {
			prompt += `\n## Active Skill: ${activeSkill}\n\n${content}\n`;
		}
	}

	return prompt;
}

// Tracks the resolved skills dirs for the meta-skill prompt (set at startup).
let _resolvedSkillDirs: string[] = [];
function getResolvedSkillDirs(): string[] {
	return _resolvedSkillDirs;
}
function setResolvedSkillDirs(dirs: string[]): void {
	_resolvedSkillDirs = dirs && dirs.length > 0 ? dirs : [defaultSkillsDir()];
}

main().catch(err => {
	console.error('Fatal:', err);
	// Same reason as holdExit: report the failure, then let node flush stderr.
	holdExit(1);
});

