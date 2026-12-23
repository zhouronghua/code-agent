/*---------------------------------------------------------------------------------------------
 *  Unit tests: terminal drag-and-drop / pasted-path attachments
 *
 *  The gesture being pinned: dragging a file into a terminal only inserts the
 *  file's PATH into the tty (bare, backslash-escaped, quoted, or a file:// URI).
 *  Before this feature a dropped absolute path was read as an unknown REPL
 *  command and REFUSED, and a path inside a sentence forced the agent to spend a
 *  tool call on it — which over SSH is impossible, because the path is on the
 *  user's own machine.
 *
 *  Contracts asserted here:
 *    1. every terminal spelling is normalised to one path
 *    2. `/help`, `/btw`, `/mode` are commands, not paths; a dropped `/Users/...`
 *       path is NOT a command
 *    3. existing text files / directories / binaries become <attachment> blocks
 *    4. oversized files are truncated with an exact omitted count
 *    5. a missing path leaves the prompt byte-for-byte unchanged
 *    6. expansion is idempotent — attached file CONTENT is never re-scanned
 *    7. the SSH notice explains the local-path case and prints working commands
 *
 *  Run:
 *    npm run test:attachments
 *--------------------------------------------------------------------------------------------*/

import {
	ATTACHMENT_LIMITS,
	IFileProbe,
	countLines,
	decodeFileUri,
	escapeAttr,
	expandAttachments,
	findPathTokens,
	formatBytes,
	isBinaryBuffer,
	isCommandLine,
	looksLikePath,
	missingAttachmentNotice,
	protectedRanges,
	renderAttachmentBlock,
	resolveAttachmentPath,
	sshSessionInfo,
} from 'vs/workbench/contrib/agent/common/agentAttachments';

let passed = 0;
let failed = 0;

function ok(cond: boolean, msg: string): void {
	if (cond) {
		console.log(`  PASS: ${msg}`);
		passed++;
	} else {
		console.error(`  FAIL: ${msg}`);
		failed++;
	}
}

function eq(actual: unknown, expected: unknown, msg: string): void {
	ok(actual === expected, `${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}

/** In-memory probe: files + directory listings keyed by absolute path. */
function makeProbe(
	files: Record<string, string | Buffer>,
	dirs: Record<string, string[]> = {},
	homeDir = '/home/u',
	cwd = '/work',
): IFileProbe {
	const fileMap = new Map<string, Buffer>();
	for (const [p, v] of Object.entries(files)) {
		fileMap.set(p, Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8'));
	}
	return {
		homeDir,
		cwd,
		stat(path: string) {
			const f = fileMap.get(path);
			if (f) return { isFile: true, isDirectory: false, size: f.length };
			if (dirs[path]) return { isFile: false, isDirectory: true, size: 0 };
			return undefined;
		},
		readBytes(path: string, offset: number, length: number): Buffer {
			const f = fileMap.get(path);
			if (!f) throw new Error(`no such file: ${path}`);
			return f.subarray(offset, offset + length);
		},
		list(path: string): string[] {
			return dirs[path] ?? [];
		},
	};
}

// ---------------------------------------------------------------------------
// 1. Path recognition
// ---------------------------------------------------------------------------
console.log('\n[attach] which tokens are paths');

eq(looksLikePath('/Users/me/a.log'), true, 'a dropped absolute path is a path');
eq(looksLikePath('/tmp/x'), true, 'a two-segment absolute path is a path');
eq(looksLikePath('/help'), false, '`/help` is a REPL command, not a path');
eq(looksLikePath('/btw'), false, '`/btw` is a REPL command, not a path');
eq(looksLikePath('/frobnicate'), false, 'an unknown one-word command is still not a path');
eq(looksLikePath('~/notes.md'), true, 'a tilde path is a path');
eq(looksLikePath('./logs/a.txt'), true, 'a relative path is a path');
eq(looksLikePath('../a.txt'), true, 'a parent-relative path is a path');
eq(looksLikePath('file:///tmp/a.txt'), true, 'a file:// URI is a path');
eq(looksLikePath('C:\\Users\\me\\a.txt'), true, 'a Windows drive path is a path');
eq(looksLikePath('a.log'), false, 'a bare filename is not treated as a drop');
eq(looksLikePath('hello'), false, 'a word is not a path');

eq(isCommandLine('/help'), true, '`/help` is a command line');
eq(isCommandLine('/mode ask'), true, '`/mode ask` is a command line');
eq(isCommandLine('/btw look at this'), true, '`/btw …` is a command line');
eq(isCommandLine('/Users/me/a.log 看看'), false, 'a dropped path line is NOT a command line');
eq(isCommandLine('/tmp/a.log'), false, 'a dropped two-segment path is NOT a command line');
eq(isCommandLine('帮我看看 /tmp/a.log'), false, 'prose is not a command line');

eq(decodeFileUri('file:///home/me/My%20File.png'), '/home/me/My File.png', 'file:// URI is percent-decoded');
eq(decodeFileUri('file://localhost/tmp/x.txt'), '/tmp/x.txt', 'a file://localhost URI drops the host');
eq(decodeFileUri('/tmp/x.txt'), undefined, 'a plain path is not a URI');
eq(decodeFileUri('https://x/y'), undefined, 'another scheme is not a file URI');

eq(resolveAttachmentPath('~/a.txt', '/home/u', '/work'), '/home/u/a.txt', '~ expands to the home dir');
eq(resolveAttachmentPath('./a.txt', '/home/u', '/work'), '/work/a.txt', 'a relative path resolves against cwd');
eq(resolveAttachmentPath('C:\\x\\y', '/home/u', '/work'), 'C:\\x\\y', 'a Windows path is left alone');

// ---------------------------------------------------------------------------
// 2. Tokenizer: every terminal spelling
// ---------------------------------------------------------------------------
console.log('\n[attach] tokenizer handles the spellings terminals produce');

{
	const t = findPathTokens('看看 /tmp/err.log 为什么', '/home/u', '/work');
	eq(t.length, 1, 'one token in a sentence');
	eq(t[0].path, '/tmp/err.log', 'the path is normalised');
	eq(t[0].raw, '/tmp/err.log', 'the raw token is kept for logging');
	eq(t[0].unambiguous, false, 'a bare path is not an unambiguous drop');
}

{
	// iTerm2 / macOS Terminal escape spaces with a backslash.
	const t = findPathTokens('/Users/me/My\\ File.pdf', '/home/u', '/work');
	eq(t.length, 1, 'a backslash-escaped path is one token');
	eq(t[0].path, '/Users/me/My File.pdf', 'the escape becomes a real space');
	eq(t[0].unambiguous, true, 'an escaped path is an unambiguous drop');
}

{
	// Konsole / Windows Terminal wrap the path in quotes.
	const t = findPathTokens("'/Users/me/My File.png'", '/home/u', '/work');
	eq(t.length, 1, 'a single-quoted path is one token');
	eq(t[0].path, '/Users/me/My File.png', 'quotes are stripped');
	eq(t[0].unambiguous, true, 'a quoted path is an unambiguous drop');
}

{
	const t = findPathTokens('"/tmp/a b.txt"', '/home/u', '/work');
	eq(t[0]?.path, '/tmp/a b.txt', 'double quotes are stripped');

	const escaped = findPathTokens('"/tmp/a\\"b.txt"', '/home/u', '/work');
	eq(escaped[0]?.path, '/tmp/a"b.txt', 'a double-quoted escape is honoured');
}

{
	// GNOME Terminal inserts a file:// URI.
	const t = findPathTokens('file:///home/u/My%20Doc.txt', '/home/u', '/work');
	eq(t.length, 1, 'a file:// URI is one token');
	eq(t[0].path, '/home/u/My Doc.txt', 'the URI is decoded and resolved');
	eq(t[0].unambiguous, true, 'a file URI is an unambiguous drop');

	const quoted = findPathTokens("'file:///home/u/My%20Doc.txt'", '/home/u', '/work');
	eq(quoted[0]?.path, '/home/u/My Doc.txt', 'a quoted file:// URI also works');
}

{
	const t = findPathTokens('~/notes/todo.md', '/home/u', '/work');
	eq(t[0]?.path, '/home/u/notes/todo.md', '~ is expanded');

	const rel = findPathTokens('./logs/a.txt', '/home/u', '/work');
	eq(rel[0]?.path, '/work/logs/a.txt', './ resolves against the cwd');
}

{
	// An apostrophe in prose must not swallow the rest of the line.
	const t = findPathTokens("it's /tmp/a.log that fails", '/home/u', '/work');
	eq(t.length, 1, 'the apostrophe is not a quote');
	eq(t[0].path, '/tmp/a.log', 'the path after an apostrophe is still found');
}

{
	// Windows path: the backslashes are literal, not escapes.
	const t = findPathTokens('C:\\Users\\me\\a.txt', '/home/u', '/work');
	eq(t[0]?.path, 'C:\\Users\\me\\a.txt', 'a Windows path keeps its backslashes');
}

{
	// Slash commands are not path tokens: one slash, no separator after it.
	eq(findPathTokens('/help /btw /mode ask', '/home/u', '/work').length, 0,
		'/help /btw /mode are commands, not paths');
}

// ---------------------------------------------------------------------------
// 3. Expansion: existing files are inlined
// ---------------------------------------------------------------------------
console.log('\n[attach] existing files become <attachment> blocks');

const probe = makeProbe(
	{
		'/tmp/err.log': 'line one\nline two\nline three\n',
		'/tmp/py.txt': '#!/usr/bin/env python\nprint(1)\n',
		'/tmp/shot.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
		'/home/u/notes.md': '# title\n',
		'/work/rel.txt': 'relative file\n',
	},
	{
		'/tmp/dir': ['a.txt', 'sub/'],
	},
);

{
	const exp = expandAttachments('帮我看看 /tmp/err.log 为什么挂了', probe);
	eq(exp.attached.length, 1, 'one file attached');
	eq(exp.attached[0].kind, 'text', 'it is a text attachment');
	eq(exp.attached[0].lines, 3, 'the line count is reported');
	eq(exp.attached[0].truncated, false, 'a small file is not truncated');
	eq(exp.text, '帮我看看 [attachment: /tmp/err.log] 为什么挂了', 'the token becomes a short placeholder');
	ok(exp.prompt.includes('line one\nline two\nline three'), 'the content is inlined into the prompt');
	ok(exp.prompt.includes('<attachment path="/tmp/err.log" kind="text"'), 'the block carries path + kind');
	ok(exp.prompt.includes('truncated="false"'), 'the block carries the truncation flag');
	ok(exp.prompt.startsWith('帮我看看'), 'the user\'s prose still comes first');
	eq(exp.onlyPaths, false, 'prose + path is not path-only');
}

{
	// THE REGRESSION: a bare dropped path used to be refused as "/users/…".
	const exp = expandAttachments('/tmp/err.log', probe);
	eq(exp.attached.length, 1, 'a bare dropped path is attached');
	eq(exp.onlyPaths, true, 'a bare dropped path is path-only');
	eq(isCommandLine('/tmp/err.log'), false, 'and it is not classified as a command');
	ok(!exp.prompt.startsWith('/'), 'the prompt no longer starts with `/`, so it cannot be routed as a command');
	ok(exp.prompt.includes('[attachment: /tmp/err.log]'), 'the placeholder identifies the file');
}

{
	// Quoted and URI forms attach the same way.
	const quoted = expandAttachments("'/tmp/err.log'", probe);
	eq(quoted.attached.length, 1, 'a quoted path attaches');
	const uri = expandAttachments('file:///tmp/err.log', probe);
	eq(uri.attached.length, 1, 'a file:// URI attaches');
}

{
	const exp = expandAttachments('~/notes.md', probe);
	eq(exp.attached[0]?.path, '/home/u/notes.md', '~ is expanded to a real path');
	const rel = expandAttachments('./rel.txt', probe);
	eq(rel.attached[0]?.path, '/work/rel.txt', 'a relative path attaches');
}

{
	const exp = expandAttachments('看 /tmp/err.log 和 /tmp/py.txt', probe);
	eq(exp.attached.length, 2, 'two paths attach');
	eq(exp.missing.length, 0, 'nothing is missing');
	ok(exp.prompt.includes('[attachment: /tmp/err.log]') && exp.prompt.includes('[attachment: /tmp/py.txt]'),
		'both placeholders are in the prose');
	ok(exp.prompt.includes('kind="text" bytes="29"'), 'byte size is reported');
}

// ---------------------------------------------------------------------------
// 4. Missing paths leave the prompt alone
// ---------------------------------------------------------------------------
console.log('\n[attach] a missing path never rewrites the prompt');

{
	const input = '看看 /tmp/nope.log 为什么';
	const exp = expandAttachments(input, probe);
	eq(exp.attached.length, 0, 'nothing attached');
	eq(exp.missing.length, 1, 'the missing path is reported');
	eq(exp.missing[0].path, '/tmp/nope.log', 'with the resolved path');
	eq(exp.missing[0].unambiguous, false, 'a bare path is not an unambiguous drop');
	eq(exp.prompt, input, 'the prompt is byte-for-byte unchanged');
	eq(exp.onlyPaths, false, 'the sentence is not path-only');
}

{
	const exp = expandAttachments('/Users/me/desktop/shot.png', probe);
	eq(exp.attached.length, 0, 'a missing dropped path attaches nothing');
	eq(exp.onlyPaths, true, 'it is path-only');
	eq(exp.prompt, '/Users/me/desktop/shot.png', 'the prompt is unchanged');
}

{
	const exp = expandAttachments("'/Users/me/My Shot.png'", probe);
	eq(exp.missing[0]?.unambiguous, true, 'a quoted missing path is an unambiguous drop');
}

// ---------------------------------------------------------------------------
// 5. Directories and binaries
// ---------------------------------------------------------------------------
console.log('\n[attach] directories list, binaries stay metadata-only');

{
	const exp = expandAttachments('/tmp/dir', probe);
	eq(exp.attached[0]?.kind, 'directory', 'a dropped directory is a directory attachment');
	eq(exp.attached[0]?.entries, 2, 'the entry count is reported');
	ok(exp.attached[0].content.includes('a.txt') && exp.attached[0].content.includes('sub/'),
		'the listing is inlined with a / marker for subdirectories');
	ok(exp.prompt.includes('kind="directory"'), 'the block says directory');
}

{
	const exp = expandAttachments('/tmp/shot.png', probe);
	eq(exp.attached[0]?.kind, 'binary', 'a PNG is binary');
	eq(exp.attached[0]?.content, '', 'binary content is not inlined');
	const block = renderAttachmentBlock(exp.attached[0]);
	ok(block.startsWith('<attachment ') && block.endsWith(' />'), 'a binary block is self-closing');
	ok(!block.includes('PNG'), 'no raw bytes leak into the prompt');
	ok(exp.prompt.includes('kind="binary"'), 'the block says binary');
}

eq(isBinaryBuffer(Buffer.from('plain text')), false, 'plain text is not binary');
eq(isBinaryBuffer(Buffer.from([0x61, 0x00, 0x62])), true, 'a NUL byte marks binary');

// ---------------------------------------------------------------------------
// 6. Truncation
// ---------------------------------------------------------------------------
console.log('\n[attach] oversized files are truncated with an exact count');

{
	const small = makeProbe({ '/tmp/long.txt': 'x'.repeat(40) });
	const exp = expandAttachments('/tmp/long.txt', small, { maxChars: 20, headChars: 12, tailChars: 5 });
	eq(exp.attached[0].truncated, true, 'a file over maxChars is truncated');
	ok(exp.attached[0].content.includes('characters of this attachment omitted'),
		'the character-based omission notice is present');
	ok(exp.prompt.includes('truncated="true"'), 'the block says truncated');
}

{
	// Bigger than maxBytes: only the head and tail windows are read.
	const big = makeProbe({ '/tmp/big.log': `HEAD${'x'.repeat(150)}TAIL` });
	const exp = expandAttachments('/tmp/big.log', big, { maxBytes: 100, maxChars: 1000, headChars: 25, tailChars: 10 });
	const a = exp.attached[0];
	eq(a.truncated, true, 'a file over maxBytes is truncated');
	ok(a.content.startsWith('HEAD'), 'the head of the file is kept');
	ok(a.content.endsWith('TAIL'), 'the tail of the file is kept');
	ok(a.content.includes('bytes of this attachment omitted'), 'the byte-based omission notice is present');
	eq(a.bytes, 158, 'the real byte size is reported');
}

// ---------------------------------------------------------------------------
// 7. Idempotency — attached CONTENT is never re-scanned
// ---------------------------------------------------------------------------
console.log('\n[attach] expanding an expanded prompt is a no-op');

{
	const exp = expandAttachments('看看 /tmp/py.txt', probe);
	eq(exp.attached.length, 1, 'first pass attaches the file');
	const again = expandAttachments(exp.prompt, probe);
	eq(again.attached.length, 0, 'the inlined content is not re-attached');
	eq(again.missing.length, 0, 'the path inside the attachment block is not reported missing');
	eq(again.prompt, exp.prompt, 'the prompt is unchanged on the second pass');
	ok(again.prompt.includes('/usr/bin/env python'), 'the shebang line stays as data');
}

{
	// protectedRanges is what makes the above work.
	const withBlock = 'x\n<attachment path="/a" kind="text" bytes="1">\n/tmp/err.log\n</attachment>\n[attachment: /b]';
	const ranges = protectedRanges(withBlock);
	eq(ranges.length, 2, 'one block span and one placeholder span are protected');
	const inside = ranges.some(r => r.start <= withBlock.indexOf('/tmp/err.log') && r.end > withBlock.indexOf('/tmp/err.log'));
	eq(inside, true, 'a path inside an attachment block is protected');
}

{
	// A self-closing binary block is protected too.
	const input = '看 <attachment path="/tmp/shot.png" kind="binary" bytes="7" truncated="false" />';
	const exp = expandAttachments(input, probe);
	eq(exp.attached.length, 0, 'a binary block is not re-attached');
}

// ---------------------------------------------------------------------------
// 8. SSH notice
// ---------------------------------------------------------------------------
console.log('\n[attach] the SSH notice explains the local-path case');

eq(sshSessionInfo({}), undefined, 'no SSH vars → local session');
eq(sshSessionInfo({ SSH_CONNECTION: '10.0.0.7 51234 10.1.2.3 22' })?.clientIp, '10.0.0.7',
	'SSH_CONNECTION yields the client IP');
eq(sshSessionInfo({ SSH_CONNECTION: '10.0.0.7 51234 10.1.2.3 22' })?.serverIp, '10.1.2.3',
	'SSH_CONNECTION yields the server IP');
eq(sshSessionInfo({ SSH_CLIENT: '10.0.0.9 51234 22' })?.clientIp, '10.0.0.9', 'SSH_CLIENT is a fallback');
ok(sshSessionInfo({ SSH_TTY: '/dev/pts/3' }) !== undefined, 'SSH_TTY alone counts as an SSH session');

{
	const missing = [{ raw: '/Users/me/a.log', path: '/Users/me/a.log', start: 0, end: 15, unambiguous: false }];
	const local = missingAttachmentNotice({ missing, hostname: 'devhost', user: 'ronghua' });
	eq(local.length, 1, 'locally there is a single "not found" line');
	ok(local[0].includes('/Users/me/a.log') && local[0].includes('not found on this host'),
		'the line names the path and the host');

	const remote = missingAttachmentNotice({
		missing,
		ssh: { clientIp: '10.0.0.7', serverIp: '10.1.2.3' },
		hostname: 'devhost',
		user: 'ronghua',
	});
	const text = remote.join('\n');
	ok(text.includes('SSH session (from 10.0.0.7)'), 'the notice says this is an SSH session');
	ok(text.includes('LOCAL path'), 'it explains that the dropped path is local');
	ok(text.includes("scp '/Users/me/a.log' ronghua@devhost:/tmp/"), 'it prints a working scp command');
	ok(text.includes("ssh ronghua@devhost 'code-agent -' < '/Users/me/a.log'"), 'it prints the stdin alternative');
}

// ---------------------------------------------------------------------------
// 9. Small helpers
// ---------------------------------------------------------------------------
console.log('\n[attach] helpers');

eq(countLines('a\nb\n'), 2, 'a trailing newline does not add a line');
eq(countLines('a\nb'), 2, 'no trailing newline still counts the last line');
eq(countLines(''), 0, 'an empty file has no lines');
eq(escapeAttr('a"b&c<d>'), 'a&quot;b&amp;c&lt;d&gt;', 'attribute escaping');
eq(formatBytes(512), '512 B', 'bytes');
eq(formatBytes(2048), '2.0 KB', 'kilobytes');
eq(formatBytes(3 * 1024 * 1024), '3.0 MB', 'megabytes');

ok(ATTACHMENT_LIMITS.headChars + ATTACHMENT_LIMITS.tailChars < ATTACHMENT_LIMITS.maxChars,
	'head + tail stays inside the character budget');
ok(ATTACHMENT_LIMITS.maxBytes >= 64 * 1024, 'the read window is big enough for real logs');

// ---------------------------------------------------------------------------
console.log(`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
