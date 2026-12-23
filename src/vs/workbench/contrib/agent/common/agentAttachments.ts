/*---------------------------------------------------------------------------------------------
 *  Agent Terminal Attachments - a dragged / pasted file path becomes prompt content
 *
 *  THE PROBLEM
 *  Dragging a file into a terminal does not send the file: every terminal emulator
 *  TYPES THE PATH into the tty. The exact spelling depends on the emulator, and all
 *  of these forms were unhandled before:
 *
 *      /Users/me/a.log                macOS Terminal / iTerm2 (no spaces)
 *      /Users/me/My\ File.png         macOS Terminal / iTerm2 (backslash-escaped)
 *      '/Users/me/My File.png'        Konsole, Windows Terminal (quoted)
 *      file:///home/me/My%20File.png  GNOME Terminal (percent-encoded file URI)
 *
 *  Two things went wrong with that text:
 *
 *    1. A path that starts with `/` was parsed as a REPL COMMAND: dropping a file
 *       answered `REFUSED: unknown command "/users/me/a.log" — type /help for the
 *       list`. The single most common drag-and-drop gesture could not be sent at
 *       all.
 *    2. When it was sent (e.g. inside a sentence) the agent had to spend a tool
 *       call to read it, and over SSH it could not read it at all: the dropped
 *       path is a path on the LOCAL machine, not on the host running code-agent.
 *
 *  THE MODEL (borrowed from the CLIs that do handle this)
 *  codex `codex-rs/tui/src/clipboard_paste.rs::normalize_pasted_path` normalises the
 *  exact spellings above — strips quotes, decodes `file://` URIs, unescapes `\ `,
 *  expands `~` — and attaches the path instead of inserting it as text; Claude Code
 *  documents the same drag-a-file-into-the-prompt gesture. Both turn the dropped
 *  path into an attachment the model receives directly.
 *
 *  code-agent is text-only (`IMessage.content` is a plain string), so an attachment
 *  here is a LABELED BLOCK inlined into the prompt instead of an image part:
 *
 *      <attachment path="/Users/me/a.log" kind="text" bytes="1234" lines="42" truncated="false">
 *      …file content…
 *      </attachment>
 *
 *  and the token in the user's sentence is replaced by `[attachment: /Users/me/a.log]`
 *  so the prose still reads naturally. Directories attach a listing; binary files
 *  attach metadata only (base64 bytes would burn the context for nothing).
 *
 *  MISSING PATHS — the SSH case
 *  A path that does not exist on this host cannot be attached. When the path was
 *  dropped (quoted / escaped / `file://`) or is the whole input, the caller is told
 *  so, and if `SSH_CONNECTION`/`SSH_CLIENT` is set the message says WHY: over SSH the
 *  dragged path is a local path, and it prints the exact `scp` / `ssh … <` commands
 *  that move the file over the connection that is already open.
 *
 *  Everything decision-making here is pure — file access goes through `IFileProbe`,
 *  so every branch is unit-tested in tests/attachments.test.ts without a TTY.
 *--------------------------------------------------------------------------------------------*/

import * as nodeFs from 'node:fs';
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';
import { retainResult, safeSlice } from './agentResultRetention';

/** What an attachment turned out to be. */
export type AttachmentKind = 'text' | 'directory' | 'binary';

/** Limits for inlining one attachment (all character budgets, like tool retention). */
export interface IAttachmentLimits {
	/** Total characters of attachment text passed to the model. */
	maxChars?: number;
	/** Characters kept from the start when the text is over budget. */
	headChars?: number;
	/** Characters kept from the end when the text is over budget. */
	tailChars?: number;
	/** Files larger than this are read as head+tail windows instead of whole. */
	maxBytes?: number;
	/** Entries listed for a dropped directory. */
	maxDirEntries?: number;
}

/** Defaults: 16k chars of text, 512 KiB read window, 200 directory entries. */
export const ATTACHMENT_LIMITS: Required<IAttachmentLimits> = {
	maxChars: 16000,
	headChars: 10000,
	tailChars: 5000,
	maxBytes: 512 * 1024,
	maxDirEntries: 200,
};

/** File-system access used by {@link expandAttachments} (injectable for tests). */
export interface IFileProbe {
	/** Home directory used to expand `~`. */
	readonly homeDir: string;
	/** Working directory used to resolve relative paths. */
	readonly cwd: string;
	/** `stat` a path; `undefined` when it does not exist / cannot be stat'ed. */
	stat(path: string): { isFile: boolean; isDirectory: boolean; size: number } | undefined;
	/** Read up to `length` bytes starting at `offset`. Short reads are allowed. */
	readBytes(path: string, offset: number, length: number): Buffer;
	/** Directory entries; a trailing `/` marks a subdirectory. */
	list(path: string): string[];
}

/** Real file-system probe backed by `node:fs`. */
export function createFsFileProbe(homeDir?: string, cwd?: string): IFileProbe {
	return {
		get homeDir(): string { return homeDir ?? nodeOs.homedir(); },
		get cwd(): string { return cwd ?? process.cwd(); },
		stat(path: string) {
			try {
				const s = nodeFs.statSync(path);
				return { isFile: s.isFile(), isDirectory: s.isDirectory(), size: s.size };
			} catch {
				return undefined;
			}
		},
		readBytes(path: string, offset: number, length: number): Buffer {
			const fd = nodeFs.openSync(path, 'r');
			try {
				const buf = Buffer.alloc(Math.max(0, length));
				const read = nodeFs.readSync(fd, buf, 0, buf.length, offset);
				return buf.subarray(0, read);
			} finally {
				nodeFs.closeSync(fd);
			}
		},
		list(path: string): string[] {
			return nodeFs.readdirSync(path, { withFileTypes: true })
				.map(e => (e.isDirectory() ? `${e.name}/` : e.name))
				.sort();
		},
	};
}

/** One candidate path token found in an input. */
export interface IPathToken {
	/** Offset of the token in the original input. */
	start: number;
	/** End offset (exclusive) in the original input. */
	end: number;
	/** The token exactly as it appeared (may include quotes / backslashes). */
	raw: string;
	/** Normalised path (unquoted, unescaped, `~` and `file://` resolved). */
	path: string;
	/**
	 * True when the token's FORM proves it was dropped/pasted rather than typed:
	 * quoted, backslash-escaped, or a `file://` URI. Used to decide whether a
	 * missing path deserves a "this is a local path" notice.
	 */
	unambiguous: boolean;
}

/** An attachment that was read and inlined. */
export interface IResolvedAttachment {
	/** Absolute path handed to the model. */
	path: string;
	/** The token as it appeared in the input. */
	raw: string;
	kind: AttachmentKind;
	bytes: number;
	/** Line count of the file (absent when the size made it unknowable). */
	lines?: number;
	/** Entry count (directories only). */
	entries?: number;
	truncated: boolean;
	/** Inline content (`''` for binary — metadata only). */
	content: string;
}

/** A path token that does not exist on this host. */
export interface IMissingAttachment {
	raw: string;
	path: string;
	start: number;
	end: number;
	unambiguous: boolean;
}

/** Result of {@link expandAttachments}. */
export interface IAttachmentExpansion {
	/** The user's words with attached tokens replaced by `[attachment: <path>]`. */
	text: string;
	/** The prompt to send: `text` plus the appended `<attachment>` blocks. */
	prompt: string;
	attached: IResolvedAttachment[];
	missing: IMissingAttachment[];
	/** True when the input contained nothing except path tokens. */
	onlyPaths: boolean;
}

/** SSH session facts, derived from the environment. */
export interface ISshSessionInfo {
	/** Client IP (`SSH_CONNECTION` field 1 / `SSH_CLIENT` field 1), `''` when unknown. */
	clientIp: string;
	/** Server IP (`SSH_CONNECTION` field 3), `''` when unknown. */
	serverIp: string;
}

// ---------------------------------------------------------------------------
// Path parsing
// ---------------------------------------------------------------------------

/** Characters a terminal (or shell) escapes with a backslash when quoting a path. */
const SHELL_SPECIALS = ' \t\n\'"()&;|<>#$!*?[]{}`';

/** True when a backslash before `ch` is an escape rather than a literal path char. */
function isEscapable(ch: string): boolean {
	return SHELL_SPECIALS.includes(ch);
}

/**
 * Decode a `file://` URI (GNOME Terminal / Konsole drag-and-drop) into a path.
 * Percent-encoded spaces (`%20`) are the normal case.
 */
export function decodeFileUri(uri: string): string | undefined {
	if (!/^file:\/\//i.test(uri)) return undefined;
	let rest = uri.replace(/^file:\/\//i, '');
	if (/^localhost\//i.test(rest)) rest = rest.slice('localhost'.length);
	try {
		return decodeURIComponent(rest);
	} catch {
		return rest;
	}
}

/**
 * True when `text` looks like a path a terminal would insert on drop.
 *
 * A leading `/` alone is NOT enough: `/help`, `/btw`, `/mode` are REPL commands.
 * A slash path therefore needs a second `/` (a directory separator), i.e.
 * `/tmp/x` is a path while `/cancel` is a command. The unknown-command case
 * (`/frobnicate`) has no second slash either, so it still reaches the refusal
 * path instead of being mistaken for a file.
 */
export function looksLikePath(text: string): boolean {
	if (!text) return false;
	if (/^file:\/\//i.test(text)) return true;
	if (/^[A-Za-z]:[\\/]/.test(text)) return true;
	if (text === '~' || text.startsWith('~/')) return true;
	if (text.startsWith('./') || text.startsWith('../')) return true;
	if (text.startsWith('/')) return text.indexOf('/', 1) > 0;
	return false;
}

/** Resolve a normalised path against `~` / cwd (Windows paths are left alone). */
export function resolveAttachmentPath(value: string, homeDir: string, cwd: string): string {
	if (value === '~') return homeDir;
	if (value.startsWith('~/')) return nodePath.join(homeDir, value.slice(2));
	if (/^[A-Za-z]:[\\/]/.test(value)) return value;
	return nodePath.resolve(cwd, value);
}

/**
 * Find every path-like token in `input`.
 *
 * Handles the terminal spellings listed in the module header: bare paths,
 * `'quoted'` / `"quoted"` paths (quotes only open a token at its start, so an
 * apostrophe in `it's …` cannot swallow the rest of the line), backslash-escaped
 * spaces (an escape is only consumed for shell-special characters, so a Windows
 * `C:\Users\x` keeps its backslashes), and `file://` URIs.
 */
export function findPathTokens(input: string, homeDir: string, cwd: string): IPathToken[] {
	const tokens: IPathToken[] = [];
	const n = input.length;
	let i = 0;

	while (i < n) {
		if (/\s/.test(input[i])) { i++; continue; }
		const start = i;
		let raw = '';
		let value = '';
		let quote: string | undefined;
		let quoted = false;
		let escaped = false;

		while (i < n) {
			const ch = input[i];
			if (quote) {
				if (ch === '\\' && quote === '"' && i + 1 < n) {
					value += input[i + 1];
					raw += ch + input[i + 1];
					i += 2;
					continue;
				}
				if (ch === quote) {
					raw += ch;
					i++;
					quote = undefined;
					quoted = true;
					continue;
				}
				raw += ch;
				value += ch;
				i++;
				continue;
			}
			if ((ch === '\'' || ch === '"') && i === start) {
				quote = ch;
				raw += ch;
				i++;
				continue;
			}
			if (ch === '\\' && i + 1 < n && isEscapable(input[i + 1])) {
				value += input[i + 1];
				raw += ch + input[i + 1];
				escaped = true;
				i += 2;
				continue;
			}
			if (/\s/.test(ch)) break;
			raw += ch;
			value += ch;
			i++;
		}

		if (quote) {
			// Unterminated quote: not a path token, keep scanning after it.
			continue;
		}
		if (!looksLikePath(value)) continue;

		const decoded = decodeFileUri(value);
		const isUri = decoded !== undefined;
		const path = resolveAttachmentPath(decoded ?? value, homeDir, cwd);
		tokens.push({ start, end: i, raw, path, unambiguous: quoted || escaped || isUri });
	}

	return tokens;
}

/**
 * True when the line is a REPL command line (`/help`, `/mode ask`, `/btw …`).
 *
 * Attachment expansion is skipped for these: a command's own arguments are not
 * prompt content, and `/task /tmp/log` must keep its argument untouched.
 */
export function isCommandLine(line: string): boolean {
	return /^\/[A-Za-z][A-Za-z0-9_-]*(\s|$)/.test(line.trim());
}

// ---------------------------------------------------------------------------
// Attachment construction
// ---------------------------------------------------------------------------

/** Marker substituted for an omitted middle, carrying the exact dropped count. */
export const ATTACHMENT_OMITTED_MARKER = '\n\n[... {OMITTED} characters of this attachment omitted ...]\n\n';

/** True when the buffer looks binary: a NUL byte in the first 8 KiB (git's rule). */
export function isBinaryBuffer(buf: Buffer | Uint8Array): boolean {
	const end = Math.min(buf.length, 8192);
	for (let i = 0; i < end; i++) {
		if (buf[i] === 0) return true;
	}
	return false;
}

/** Number of lines in `text` (a trailing newline does not add a line). */
export function countLines(text: string): number {
	if (text.length === 0) return 0;
	const parts = text.split('\n');
	return text.endsWith('\n') ? parts.length - 1 : parts.length;
}

/** Escape a value for use inside a double-quoted XML-ish attribute. */
export function escapeAttr(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/"/g, '&quot;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

/** Render one attachment as the labeled block the model reads. */
export function renderAttachmentBlock(a: IResolvedAttachment): string {
	const attrs = [
		`path="${escapeAttr(a.path)}"`,
		`kind="${a.kind}"`,
		`bytes="${a.bytes}"`,
	];
	if (a.lines !== undefined) attrs.push(`lines="${a.lines}"`);
	if (a.entries !== undefined) attrs.push(`entries="${a.entries}"`);
	attrs.push(`truncated="${a.truncated ? 'true' : 'false'}"`);
	if (a.kind === 'binary') return `<attachment ${attrs.join(' ')} />`;
	return `<attachment ${attrs.join(' ')}>\n${a.content}\n</attachment>`;
}

/** Human-readable size for the REPL log line. */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** One-line summary of an attachment, for the `[ATTACH]` REPL log line. */
export function describeAttachment(a: IResolvedAttachment): string {
	const size = formatBytes(a.bytes);
	if (a.kind === 'directory') {
		return `directory, ${a.entries ?? 0} entries (listing inlined)`;
	}
	if (a.kind === 'binary') {
		return `binary, ${size} (metadata only — binary content is not inlined)`;
	}
	const parts = ['text'];
	if (a.lines !== undefined) parts.push(`${a.lines} lines`);
	parts.push(size);
	if (a.truncated) parts.push('truncated');
	return `${parts.join(', ')} (content inlined)`;
}

/** Read one file token into an attachment, or `undefined` when unreadable. */
function readFileAttachment(path: string, raw: string, probe: IFileProbe, limits: Required<IAttachmentLimits>): IResolvedAttachment | undefined {
	const stat = probe.stat(path);
	if (!stat || stat.isDirectory) return undefined;
	const bytes = stat.size;

	if (bytes <= limits.maxBytes) {
		const buf = probe.readBytes(path, 0, limits.maxBytes);
		if (isBinaryBuffer(buf)) {
			return { path, raw, kind: 'binary', bytes, truncated: false, content: '' };
		}
		const whole = buf.toString('utf8');
		const lines = countLines(whole);
		const retained = retainResult(whole, {
			maxChars: limits.maxChars,
			headChars: limits.headChars,
			tailChars: limits.tailChars,
			marker: ATTACHMENT_OMITTED_MARKER,
		});
		return {
			path, raw, kind: 'text', bytes, lines,
			truncated: retained.truncated,
			content: retained.text,
		};
	}

	// Oversized file: read a head window and a tail window, never the whole thing.
	const headLen = Math.min(bytes, limits.headChars * 4);
	const tailLen = Math.min(bytes - headLen, limits.tailChars * 4);
	const headBuf = probe.readBytes(path, 0, headLen);
	if (isBinaryBuffer(headBuf)) {
		return { path, raw, kind: 'binary', bytes, truncated: false, content: '' };
	}
	const tailBuf = tailLen > 0 ? probe.readBytes(path, bytes - tailLen, tailLen) : Buffer.alloc(0);
	const headText = safeSlice(headBuf.toString('utf8'), 0, limits.headChars);
	const tailAll = tailBuf.toString('utf8');
	const tailText = tailAll.length > 0
		? safeSlice(tailAll, Math.max(0, tailAll.length - limits.tailChars), tailAll.length)
		: '';
	const omittedBytes = bytes - headBuf.length - tailBuf.length;
	const notice = `\n\n[... ${omittedBytes} bytes of this attachment omitted (file is ${bytes} bytes; `
		+ `the path above can be read with read_file offset/limit for more) ...]\n\n`;
	return {
		path, raw, kind: 'text', bytes,
		truncated: true,
		content: headText + notice + tailText,
	};
}

/** Read a directory token into a listing attachment. */
function readDirectoryAttachment(path: string, raw: string, probe: IFileProbe, limits: Required<IAttachmentLimits>): IResolvedAttachment | undefined {
	let entries: string[];
	try {
		entries = probe.list(path);
	} catch {
		return undefined;
	}
	const shown = entries.slice(0, limits.maxDirEntries);
	const omitted = entries.length - shown.length;
	const content = shown.join('\n') + (omitted > 0 ? `\n... (+${omitted} more)` : '');
	return {
		path, raw, kind: 'directory',
		bytes: 0,
		entries: entries.length,
		truncated: omitted > 0,
		content,
	};
}

// ---------------------------------------------------------------------------
// Expansion
// ---------------------------------------------------------------------------

/**
 * Spans of text that must never be scanned for paths: an `<attachment …>…</attachment>`
 * block (its content is a FILE, so any `/usr/bin/x` inside it is data, not a drop)
 * and our own `[attachment: …]` placeholder. Without this, expanding an already
 * expanded prompt would attach paths found inside the attached file.
 */
export function protectedRanges(input: string): Array<{ start: number; end: number }> {
	const ranges: Array<{ start: number; end: number }> = [];
	const open = /<attachment\b/g;
	let m: RegExpExecArray | null;
	while ((m = open.exec(input)) !== null) {
		const tagEnd = input.indexOf('>', m.index);
		if (tagEnd < 0) break;
		if (input[tagEnd - 1] === '/') {
			ranges.push({ start: m.index, end: tagEnd + 1 });
			open.lastIndex = tagEnd + 1;
			continue;
		}
		const close = input.indexOf('</attachment>', tagEnd);
		if (close < 0) {
			ranges.push({ start: m.index, end: input.length });
			break;
		}
		ranges.push({ start: m.index, end: close + '</attachment>'.length });
		open.lastIndex = close + '</attachment>'.length;
	}
	const placeholder = /\[attachment: [^\]]*\]/g;
	while ((m = placeholder.exec(input)) !== null) {
		ranges.push({ start: m.index, end: m.index + m[0].length });
	}
	return ranges;
}

function insideRanges(index: number, ranges: Array<{ start: number; end: number }>): boolean {
	return ranges.some(r => index >= r.start && index < r.end);
}

/**
 * Turn dragged / pasted file paths in `input` into inline attachments.
 *
 * Pure apart from `probe`: every decision (which tokens are paths, what kind of
 * attachment they became, what the prompt looks like) is deterministic, so the
 * whole behaviour is unit-tested with a fake probe.
 *
 * The prompt is returned UNCHANGED when nothing is attached — inlining must never
 * reflow a user's prompt just because it mentioned a path that does not exist.
 */
export function expandAttachments(
	input: string,
	probe: IFileProbe,
	options: IAttachmentLimits = {},
): IAttachmentExpansion {
	const limits: Required<IAttachmentLimits> = {
		maxChars: options.maxChars ?? ATTACHMENT_LIMITS.maxChars,
		headChars: options.headChars ?? ATTACHMENT_LIMITS.headChars,
		tailChars: options.tailChars ?? ATTACHMENT_LIMITS.tailChars,
		maxBytes: options.maxBytes ?? ATTACHMENT_LIMITS.maxBytes,
		maxDirEntries: options.maxDirEntries ?? ATTACHMENT_LIMITS.maxDirEntries,
	};

	const tokens = findPathTokens(input, probe.homeDir, probe.cwd);
	if (tokens.length === 0) {
		return { text: input, prompt: input, attached: [], missing: [], onlyPaths: false };
	}

	const protectedSpans = protectedRanges(input);
	const attached: IResolvedAttachment[] = [];
	const missing: IMissingAttachment[] = [];
	/** Spans of attached tokens, replaced by a placeholder in the prose. */
	const replacements: Array<{ start: number; end: number; path: string }> = [];
	/** Every token span, used to decide whether anything else was said. */
	const tokenSpans: Array<{ start: number; end: number }> = [];

	for (const token of tokens) {
		if (insideRanges(token.start, protectedSpans)) continue;
		tokenSpans.push({ start: token.start, end: token.end });
		const stat = probe.stat(token.path);
		if (!stat) {
			missing.push({
				raw: token.raw, path: token.path,
				start: token.start, end: token.end, unambiguous: token.unambiguous,
			});
			continue;
		}
		const resolved = stat.isDirectory
			? readDirectoryAttachment(token.path, token.raw, probe, limits)
			: stat.isFile
				? readFileAttachment(token.path, token.raw, probe, limits)
				: undefined;
		if (!resolved) continue; // socket / fifo / unreadable: leave the token alone
		attached.push(resolved);
		replacements.push({ start: token.start, end: token.end, path: resolved.path });
	}

	if (attached.length === 0 && missing.length === 0) {
		return { text: input, prompt: input, attached, missing, onlyPaths: false };
	}

	// Replace attached tokens (back to front so earlier offsets stay valid).
	let text = input;
	for (let i = replacements.length - 1; i >= 0; i--) {
		const r = replacements[i];
		text = `${text.slice(0, r.start)}[attachment: ${r.path}]${text.slice(r.end)}`;
	}

	// `onlyPaths`: after removing EVERY path token, nothing but whitespace was said.
	let onlyPaths = tokenSpans.length > 0;
	if (onlyPaths) {
		let cursor = 0;
		for (const span of [...tokenSpans].sort((a, b) => a.start - b.start)) {
			if (input.slice(cursor, span.start).trim().length > 0) { onlyPaths = false; break; }
			cursor = span.end;
		}
		if (onlyPaths && input.slice(cursor).trim().length > 0) onlyPaths = false;
	}

	const blocks = attached.map(renderAttachmentBlock).join('\n\n');
	const prompt = blocks.length > 0
		? (text.trim().length > 0 ? `${text}\n\n${blocks}` : blocks)
		: text;

	return { text, prompt, attached, missing, onlyPaths };
}

// ---------------------------------------------------------------------------
// SSH awareness (the "local path on a remote host" case)
// ---------------------------------------------------------------------------

/**
 * Detect an SSH session from the environment (`SSH_CONNECTION` / `SSH_CLIENT` /
 * `SSH_TTY`). Returns `undefined` when code-agent runs locally.
 */
export function sshSessionInfo(env: Record<string, string | undefined>): ISshSessionInfo | undefined {
	const conn = env.SSH_CONNECTION?.trim();
	if (conn) {
		const parts = conn.split(/\s+/);
		if (parts.length >= 4) return { clientIp: parts[0], serverIp: parts[2] };
		if (parts.length >= 1) return { clientIp: parts[0], serverIp: '' };
	}
	const client = env.SSH_CLIENT?.trim();
	if (client) {
		const parts = client.split(/\s+/);
		return { clientIp: parts[0] ?? '', serverIp: '' };
	}
	if (env.SSH_TTY) return { clientIp: '', serverIp: '' };
	return undefined;
}

/** Inputs for {@link missingAttachmentNotice}. */
export interface IMissingNoticeInput {
	missing: IMissingAttachment[];
	ssh?: ISshSessionInfo;
	/** Hostname of THIS machine (the one running code-agent). */
	hostname: string;
	/** Login user on this machine, used in the suggested scp target. */
	user: string;
}

/**
 * Human-readable notice(s) for dropped paths that do not exist on this host.
 *
 * Over SSH this is the whole point of the feature: the dragged path is a LOCAL
 * path, so the notice says that and prints the two commands that actually work —
 * `scp` the file over, or stream its text through the open connection.
 */
export function missingAttachmentNotice(input: IMissingNoticeInput): string[] {
	const lines: string[] = [];
	const paths = input.missing.map(m => m.path);
	for (const m of input.missing) {
		lines.push(`${m.path} not found on this host — nothing attached.`);
	}
	if (!input.ssh || paths.length === 0) return lines;

	const from = input.ssh.clientIp ? ` (from ${input.ssh.clientIp})` : '';
	const target = `${input.user}@${input.hostname}`;
	const first = paths[0];
	const base = nodePath.basename(first);
	const remoteDir = `/tmp`;
	lines.push(
		`this is an SSH session${from}: a path dropped into the terminal is a LOCAL path, this host cannot read it.`,
		`  copy it over, then drop the remote path:  scp '${first}' ${target}:${remoteDir}/`,
		`  or send the text directly:  ssh ${target} 'code-agent -' < '${first}'   (or paste the content — a bracketed paste becomes ONE prompt)`,
	);
	if (paths.length > 1) {
		lines.push(`  (${paths.length} missing paths; the example uses ${base})`);
	}
	return lines;
}
