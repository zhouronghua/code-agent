/*---------------------------------------------------------------------------------------------
 *  Agent Clipboard Attachment - carry a LOCAL file across an SSH boundary
 *
 *  THE PROBLEM THIS SOLVES
 *  The common setup is: a terminal on the user's laptop (Windows/macOS) SSHed into
 *  a Linux dev host, code-agent running on the host. The user drags a file from
 *  their own machine into the terminal (or pastes its path):
 *
 *      E:\code\vrtl\round_058_b06_maxbytes32\report\report.html
 *      /Users/me/Desktop/My Shot.png
 *
 *  The terminal only TYPES that path into the pty. It is a path on the LOCAL
 *  machine, so the remote process cannot `stat` it — there is no protocol in any
 *  terminal emulator to ship file bytes, and a process on the remote side cannot
 *  open a connection back to the laptop (no sshd, no credentials, maybe no route).
 *  `agentAttachments.ts` can only attach what exists on THIS host; this module adds
 *  the transfer that DOES cross the boundary: the user's CLIPBOARD.
 *
 *  THE BRIDGE
 *  Anything the user copies on their own machine can be pasted into the pty, and a
 *  paste is just bytes on stdin. So:
 *
 *      local:   [Convert]::ToBase64String([IO.File]::ReadAllBytes('E:\...\report.html')) | Set-Clipboard
 *               (or: data:text/html;name=report.html;base64,…)
 *      remote:  paste → <this module> → the file is written to /tmp/code-agent-uploads/
 *               and attached like any local file (inline content + a real path the
 *               agent can use with its other tools)
 *
 *  Recognition is deliberately narrow so it can never swallow normal prose:
 *    - a `data:<mime>[;name=…];base64,<payload>` URI as the WHOLE input, or
 *    - a bare base64 blob as the WHOLE input, >= 256 compact chars, strict alphabet.
 *  Everything else is left to the ordinary path/prose handling.
 *
 *  The other half of the answer is honesty about the alternatives, which
 *  `localTransferHints()` prints for the exact dropped path (PowerShell for a
 *  Windows path, POSIX otherwise): clipboard (works everywhere, no extra software),
 *  `scp` (big files), or streaming the text through the open connection.
 *--------------------------------------------------------------------------------------------*/

/** Decoded size limit for one clipboard payload. */
export const CLIPBOARD_MAX_BYTES = 8 * 1024 * 1024;

/** Minimum compact length for a BARE base64 blob to be treated as an upload. */
export const CLIPBOARD_BARE_MIN_CHARS = 256;

/** Decoded payload that crossed the clipboard. */
export interface IClipboardPayload {
	/** Declared MIME type (`data:` URI only), lower-cased. */
	mime?: string;
	/** Suggested file name (`;name=` parameter / `;filename=`), sanitised to a basename. */
	name?: string;
	/** The decoded bytes. */
	bytes: Buffer;
	/** Which spelling matched. */
	form: 'data-uri' | 'base64';
}

/** Outcome of {@link parseClipboardPayload}. */
export type ClipboardParseResult =
	| { kind: 'payload'; payload: IClipboardPayload }
	| { kind: 'too-large'; decodedBytes: number; limit: number };

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Decoded byte length of a validated base64 string, without decoding it. */
export function base64DecodedLength(b64: string): number {
	const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
	return Math.max(0, (b64.length / 4) * 3 - pad);
}

/** True when `text` is a syntactically valid base64 payload. */
export function isBase64Payload(text: string): boolean {
	return text.length > 0 && text.length % 4 === 0 && BASE64_RE.test(text);
}

/** Strip directory parts and control characters from a suggested file name. */
export function sanitizeFileName(name: string | undefined): string | undefined {
	if (!name) return undefined;
	const base = name.split(/[\\/]/).pop() ?? '';
	// eslint-disable-next-line no-control-regex
	const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').replace(/^\.+/, '').trim();
	if (!cleaned) return undefined;
	return cleaned.length > 80 ? cleaned.slice(cleaned.length - 80) : cleaned;
}

/**
 * Recognise a clipboard file payload in one REPL input.
 *
 * Whitespace is stripped first: terminals wrap a long paste, and the local
 * `base64` command inserts newlines every 76 characters.
 *
 * @param input - the whole logical input (already joined across pasted lines).
 * @param maxBytes - decoded-size limit; a bigger payload is reported as
 *   `too-large` WITHOUT being decoded (the arithmetic length check happens first).
 */
export function parseClipboardPayload(
	input: string,
	maxBytes: number = CLIPBOARD_MAX_BYTES,
): ClipboardParseResult | undefined {
	const compact = input.replace(/\s+/g, '');
	if (compact.length === 0) return undefined;

	// ---- 1) data:<mime>[;name=…];base64,<payload> (whole input) ----
	if (/^data:/i.test(compact)) {
		const comma = compact.indexOf(',');
		if (comma < 0) return undefined;
		const header = compact.slice(5, comma);
		if (!/;base64$/i.test(header)) return undefined;
		const params = header.slice(0, header.length - ';base64'.length).split(';');
		let mime: string | undefined;
		let name: string | undefined;
		for (const p of params) {
			if (p.includes('/')) {
				mime = p.toLowerCase();
			} else if (/^name=/i.test(p) || /^filename=/i.test(p)) {
				const raw = p.slice(p.indexOf('=') + 1);
				try {
					name = sanitizeFileName(decodeURIComponent(raw));
				} catch {
					name = sanitizeFileName(raw);
				}
			}
		}
		const b64 = compact.slice(comma + 1);
		if (!isBase64Payload(b64)) return undefined;
		const decodedBytes = base64DecodedLength(b64);
		if (decodedBytes > maxBytes) return { kind: 'too-large', decodedBytes, limit: maxBytes };
		return {
			kind: 'payload',
			payload: { mime, name, bytes: Buffer.from(b64, 'base64'), form: 'data-uri' },
		};
	}

	// ---- 2) a BARE base64 blob (whole input) ----
	if (compact.length >= CLIPBOARD_BARE_MIN_CHARS && isBase64Payload(compact)) {
		const decodedBytes = base64DecodedLength(compact);
		if (decodedBytes > maxBytes) return { kind: 'too-large', decodedBytes, limit: maxBytes };
		return {
			kind: 'payload',
			payload: { bytes: Buffer.from(compact, 'base64'), form: 'base64' },
		};
	}

	return undefined;
}

/** MIME → extension for the types a clipboard transfer realistically carries. */
const MIME_EXTENSIONS: Record<string, string> = {
	'text/html': '.html',
	'application/xhtml+xml': '.html',
	'text/plain': '.txt',
	'text/markdown': '.md',
	'application/json': '.json',
	'application/pdf': '.pdf',
	'application/zip': '.zip',
	'image/png': '.png',
	'image/jpeg': '.jpg',
	'image/gif': '.gif',
	'image/webp': '.webp',
	'image/svg+xml': '.svg',
};

/** Leading magic bytes → extension, most specific first. */
const MAGIC_EXTENSIONS: Array<{ ext: string; magic: number[] }> = [
	{ ext: '.png', magic: [0x89, 0x50, 0x4e, 0x47] },
	{ ext: '.jpg', magic: [0xff, 0xd8, 0xff] },
	{ ext: '.gif', magic: [0x47, 0x49, 0x46, 0x38] },
	{ ext: '.pdf', magic: [0x25, 0x50, 0x44, 0x46] },
	{ ext: '.zip', magic: [0x50, 0x4b, 0x03, 0x04] },
	{ ext: '.gz', magic: [0x1f, 0x8b] },
	{ ext: '.elf', magic: [0x7f, 0x45, 0x4c, 0x46] },
];

function hasMagic(buf: Buffer, magic: number[]): boolean {
	if (buf.length < magic.length) return false;
	for (let i = 0; i < magic.length; i++) {
		if (buf[i] !== magic[i]) return false;
	}
	return true;
}

/**
 * Best-effort extension for an uploaded payload: declared MIME first, then magic
 * bytes, then a text sniff (HTML vs plain text), else `.bin`.
 */
export function guessUploadExtension(mime: string | undefined, bytes: Buffer): string {
	if (mime && MIME_EXTENSIONS[mime]) return MIME_EXTENSIONS[mime];
	for (const { ext, magic } of MAGIC_EXTENSIONS) {
		if (hasMagic(bytes, magic)) return ext;
	}
	// Text sniff on the head only: an HTML report is the common clipboard case.
	const head = bytes.subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '').trimStart();
	if (/^<!doctype html/i.test(head) || /^<html[\s>]/i.test(head)) return '.html';
	if (/^<\?xml[\s>]/i.test(head)) return '.xml';
	if (mime?.startsWith('text/')) return '.txt';
	// No mime: a NUL byte in the head means binary, anything else is text. Same
	// rule as the attachment reader, kept local so the two modules stay acyclic.
	const sniff = bytes.subarray(0, 8192);
	for (let i = 0; i < sniff.length; i++) {
		if (sniff[i] === 0) return '.bin';
	}
	return '.txt';
}

/**
 * Minimum size of a pasted block that is stored as a file instead of being sent
 * as raw prompt text.
 *
 * Equal to the attachment inline budget (`ATTACHMENT_LIMITS.maxChars`): a paste
 * bigger than what an attachment can carry is better represented as a real file
 * on this host (head+tail inlined, the rest reachable with read_file / grep)
 * than as a giant prompt. Below the threshold nothing changes — a pasted diff or
 * stack trace stays exactly what it was.
 */
export const LARGE_PASTE_ATTACH_MIN_CHARS = 16000;

/** File name for a stored pasted block: `paste-<ts>-<hash8><ext>`. */
export function suggestPasteFileName(hash8: string, nowMs: number, text: string): string {
	const ext = guessUploadExtension(undefined, Buffer.from(text.slice(0, 8192), 'utf8'));
	return `paste-${nowMs}-${hash8}${ext}`;
}

/** File name for an uploaded payload: `<hash8>-<given name>` or `upload-<ts>-<hash8><ext>`. */
export function suggestUploadFileName(payload: IClipboardPayload, hash8: string, nowMs: number): string {
	if (payload.name) {
		const safe = sanitizeFileName(payload.name);
		if (safe) return `${hash8}-${safe}`;
	}
	return `upload-${nowMs}-${hash8}${guessUploadExtension(payload.mime, payload.bytes)}`;
}

/** Inputs for {@link localTransferHints}. */
export interface ITransferHintInput {
	/** The dropped path as it was typed by the terminal (LOCAL to the user's machine). */
	localPath: string;
	/** Hostname of the machine running code-agent. */
	hostname: string;
	/** Login user on that machine. */
	user: string;
}

/** Single-quote a string for PowerShell ('' is the escape). */
function psQuote(s: string): string {
	return `'${s.replace(/'/g, '\'\'')}'`;
}

/** Single-quote a string for a POSIX shell ('\'' is the escape). */
function shQuote(s: string): string {
	return `'${s.replace(/'/g, '\'\\\'\'')}'`;
}

/**
 * The commands that actually move a LOCAL file into this SSH session, in the
 * flavour of the machine that owns `localPath` (PowerShell for a `C:\…` path,
 * POSIX otherwise).
 *
 * Three ladders, cheapest first:
 *   1. clipboard base64 → paste → code-agent writes the file here (no extra software);
 *   2. `scp` the file over, then reference the remote path;
 *   3. stream the text through the already-open connection into a new task.
 */
export function localTransferHints(input: ITransferHintInput): string[] {
	const { localPath, hostname, user } = input;
	const target = `${user}@${hostname}`;
	const isWindows = /^[A-Za-z]:[\\/]/.test(localPath)
		|| (/\\/.test(localPath) && !localPath.startsWith('/'));
	const lines: string[] = [];

	if (isWindows) {
		const p = psQuote(localPath);
		lines.push(
			'bring it over with the clipboard (paste the result back here — it is uploaded to this host):',
			`  [Convert]::ToBase64String([IO.File]::ReadAllBytes(${p})) | Set-Clipboard`,
			`or scp it, then drop the remote path:  scp ${p} ${target}:/tmp/`,
			`or stream its text:  Get-Content -Raw ${p} | ssh ${target} 'code-agent -'`,
		);
		return lines;
	}

	const p = shQuote(localPath);
	lines.push(
		'bring it over with the clipboard (paste the result back here — it is uploaded to this host):',
		`  base64 ${p} | pbcopy        (Linux: base64 ${p} | xclip -selection clipboard)`,
		`or scp it, then drop the remote path:  scp ${p} ${target}:/tmp/`,
		`or stream its text:  ssh ${target} 'code-agent -' < ${p}`,
	);
	return lines;
}
