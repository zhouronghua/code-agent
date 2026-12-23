/*---------------------------------------------------------------------------------------------
 *  Unit tests: clipboard attachment bridge (board a LOCAL file over SSH)
 *
 *  The scenario pinned here: code-agent runs on a remote host over SSH, the user
 *  drags / pastes a path that lives on their own machine
 *  (`E:\code\vrtl\round_058_b06_maxbytes32\report\report.html`). The remote process
 *  cannot stat it and no terminal ships file bytes — the one channel that does
 *  cross the boundary is the clipboard: base64 (or a data: URI) pasted into the pty.
 *
 *  Contracts asserted here:
 *    1. a data: URI payload (mime + name) is recognised as the WHOLE input
 *    2. a bare base64 blob is recognised only when it is long + strict
 *    3. prose is never mistaken for a payload
 *    4. an oversized payload is refused WITHOUT being decoded
 *    5. the upload gets a sane file name / extension (mime, magic, sniffing)
 *    6. the transfer hints are correct for Windows paths (PowerShell) and POSIX
 *
 *  Run:
 *    npm run test:clipboard
 *--------------------------------------------------------------------------------------------*/

import {
	CLIPBOARD_BARE_MIN_CHARS,
	CLIPBOARD_MAX_BYTES,
	LARGE_PASTE_ATTACH_MIN_CHARS,
	base64DecodedLength,
	guessUploadExtension,
	isBase64Payload,
	localTransferHints,
	parseClipboardPayload,
	sanitizeFileName,
	suggestPasteFileName,
	suggestUploadFileName,
} from 'vs/workbench/contrib/agent/common/agentClipboardAttachment';
import { missingAttachmentNotice, sshSessionInfo } from 'vs/workbench/contrib/agent/common/agentAttachments';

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

/** Base64 of a repeated byte string, long enough for the BARE form. */
function longBase64(text: string): string {
	const repeats = Math.ceil(CLIPBOARD_BARE_MIN_CHARS / text.length) + 1;
	// pad to a multiple of 3 bytes so the base64 has no '=' padding surprises
	let body = text.repeat(repeats);
	while (body.length % 3 !== 0) body += 'x';
	return Buffer.from(body, 'utf8').toString('base64');
}

// ---------------------------------------------------------------------------
// 1. Base64 primitives
// ---------------------------------------------------------------------------
console.log('\n[clipboard] base64 primitives');

eq(base64DecodedLength(Buffer.from('hello').toString('base64')), 5, 'decoded length without decoding');
eq(base64DecodedLength('AAA='), 2, 'one padding char');
eq(base64DecodedLength('AA=='), 1, 'two padding chars');

eq(isBase64Payload(Buffer.from('hello').toString('base64')), true, 'a valid base64 string is accepted');
eq(isBase64Payload('not base64!'), false, 'invalid alphabet is rejected');
eq(isBase64Payload('aGVsbG8'), false, 'bad length is rejected');
eq(isBase64Payload(''), false, 'empty is not a payload');

// ---------------------------------------------------------------------------
// 2. data: URI form (carries mime + name)
// ---------------------------------------------------------------------------
console.log('\n[clipboard] data: URI payloads');

{
	const b64 = Buffer.from('<html><body>报告</body></html>', 'utf8').toString('base64');
	const res = parseClipboardPayload(`data:text/html;name=report.html;base64,${b64}`);
	eq(res?.kind, 'payload', 'a data: URI is recognised');
	if (res?.kind === 'payload') {
		eq(res.payload.form, 'data-uri', 'the form is data-uri');
		eq(res.payload.mime, 'text/html', 'the mime type is kept');
		eq(res.payload.name, 'report.html', 'the name parameter is kept');
		eq(res.payload.bytes.toString('utf8'), '<html><body>报告</body></html>', 'the bytes decode exactly');
	}
}

{
	// Terminals wrap a long paste and `base64` inserts newlines every 76 chars.
	const b64 = Buffer.from('x'.repeat(200), 'utf8').toString('base64');
	const wrapped = b64.replace(/(.{40})/g, '$1\n');
	const res = parseClipboardPayload(`data:text/plain;base64,${wrapped}`);
	eq(res?.kind, 'payload', 'whitespace inside the payload is tolerated');
	if (res?.kind === 'payload') eq(res.payload.bytes.length, 200, 'the wrapped payload decodes completely');
}

{
	eq(parseClipboardPayload('data:text/plain,just%20text'), undefined,
		'a non-base64 data URI is not treated as an upload');
	eq(parseClipboardPayload('data:text/plain;base64,'), undefined, 'an empty payload is rejected');
}

// ---------------------------------------------------------------------------
// 3. Bare base64 form
// ---------------------------------------------------------------------------
console.log('\n[clipboard] bare base64 payloads');

{
	const b64 = longBase64('hello world ');
	const res = parseClipboardPayload(b64);
	eq(res?.kind, 'payload', 'a long bare base64 blob is an upload');
	if (res?.kind === 'payload') {
		eq(res.payload.form, 'base64', 'the form is base64');
		eq(res.payload.mime, undefined, 'no mime is claimed without a data: URI');
		ok(res.payload.bytes.toString('utf8').startsWith('hello world'), 'the bytes decode');
	}
}

{
	const short = Buffer.from('hello').toString('base64');
	eq(parseClipboardPayload(short), undefined,
		`a short base64 string (< ${CLIPBOARD_BARE_MIN_CHARS} chars) is not an upload`);
}

{
	// Prose must never be mistaken for a payload.
	eq(parseClipboardPayload('请帮我看看这个文件为什么报错'), undefined, 'prose is not a payload');
	eq(parseClipboardPayload('看看 /tmp/err.log 为什么挂了'), undefined, 'prose with a path is not a payload');
	eq(parseClipboardPayload('aGVsbG8gd29ybGQh'), undefined, 'a short base64-ish word is not an upload');
}

{
	// A URL-safe base64 variant (- _) is not what the local one-liners produce.
	const standard = Buffer.alloc(300, 0xff).toString('base64'); // '////…' → has '/'
	const urlSafe = standard.replace(/\+/g, '-').replace(/\//g, '_');
	ok(urlSafe.includes('_'), 'the fixture really is url-safe');
	eq(parseClipboardPayload(urlSafe), undefined, 'url-safe base64 is not silently accepted');
}

// ---------------------------------------------------------------------------
// 4. Size guard
// ---------------------------------------------------------------------------
console.log('\n[clipboard] oversized payloads are refused without decoding');

{
	const b64 = Buffer.from('0123456789').toString('base64'); // 10 bytes decoded
	const res = parseClipboardPayload(`data:application/octet-stream;base64,${b64}`, 8);
	eq(res?.kind, 'too-large', 'a payload over the limit is reported as too-large');
	if (res?.kind === 'too-large') {
		eq(res.decodedBytes, 10, 'the decoded size is reported');
		eq(res.limit, 8, 'the limit is reported');
	}

	const bigBare = longBase64('hello world ');
	const bareRes = parseClipboardPayload(bigBare, 4);
	eq(bareRes?.kind, 'too-large', 'the bare form is guarded too');
}

ok(CLIPBOARD_MAX_BYTES >= 1024 * 1024, 'the default limit allows realistic files');
ok(CLIPBOARD_BARE_MIN_CHARS >= 128, 'the bare threshold is high enough to avoid prose collisions');

// ---------------------------------------------------------------------------
// 5. Upload naming
// ---------------------------------------------------------------------------
console.log('\n[clipboard] upload name and extension');

eq(guessUploadExtension('text/html', Buffer.from('x')), '.html', 'mime decides first');
eq(guessUploadExtension(undefined, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d])), '.png', 'PNG magic');
eq(guessUploadExtension(undefined, Buffer.from('%PDF-1.7')), '.pdf', 'PDF magic');
eq(guessUploadExtension(undefined, Buffer.from('<!DOCTYPE html><html>')), '.html', 'HTML sniff');
eq(guessUploadExtension(undefined, Buffer.from([0x00, 0x01, 0x02, 0x03])), '.bin', 'unknown binary');
eq(guessUploadExtension('text/plain', Buffer.from('hello')), '.txt', 'text/* falls back to .txt');
eq(guessUploadExtension(undefined, Buffer.from('plain pasted text\nline two\n')), '.txt',
	'no mime + readable bytes falls back to .txt (used by the large-paste path)');

// ---------------------------------------------------------------------------
// 5b. Large pasted text blocks (zero-local-command path)
// ---------------------------------------------------------------------------
console.log('\n[clipboard] large pasted text becomes a file');

ok(LARGE_PASTE_ATTACH_MIN_CHARS >= 4096, 'the large-paste threshold is high enough that ordinary pastes are untouched');
eq(LARGE_PASTE_ATTACH_MIN_CHARS, 16000, 'the threshold equals the attachment inline budget');

eq(suggestPasteFileName('abc12345', 1700000000000, '<!DOCTYPE html><html>x</html>'),
	'paste-1700000000000-abc12345.html', 'an HTML paste is stored as .html');
eq(suggestPasteFileName('abc12345', 1700000000000, 'line one\nline two\n'),
	'paste-1700000000000-abc12345.txt', 'a plain-text paste is stored as .txt');
eq(suggestPasteFileName('abc12345', 1700000000000, '{"a":1}'),
	'paste-1700000000000-abc12345.txt', 'JSON text is still text');

{
	// A paste of a full report must NOT be mistaken for a base64 upload, and the
	// small-paste path must stay a plain payload miss.
	const report = '<!DOCTYPE html><html><body>' + 'x'.repeat(20000) + '</body></html>';
	eq(parseClipboardPayload(report), undefined, 'a big HTML paste is not a clipboard payload');
	ok(report.length >= LARGE_PASTE_ATTACH_MIN_CHARS, 'and it is over the large-paste threshold');
	eq(parseClipboardPayload('look at this\n'), undefined, 'a small prose paste stays a prompt');
}

eq(sanitizeFileName('C:\\tmp\\report.html'), 'report.html', 'a Windows path is reduced to its basename');
eq(sanitizeFileName('/tmp/a/b.png'), 'b.png', 'a POSIX path is reduced to its basename');
eq(sanitizeFileName('../../etc/passwd'), 'passwd', 'path traversal is stripped');
eq(sanitizeFileName('..'), undefined, 'a dot-only name is rejected');
eq(sanitizeFileName(''), undefined, 'an empty name is rejected');

{
	const payload = {
		mime: 'text/html',
		name: 'report.html',
		bytes: Buffer.from('<html>'),
		form: 'data-uri' as const,
	};
	eq(suggestUploadFileName(payload, 'abc12345', 1700000000000), 'abc12345-report.html',
		'a named payload keeps its name behind the content hash');
}

{
	const payload = { mime: undefined, name: undefined, bytes: Buffer.from('%PDF-1.4'), form: 'base64' as const };
	eq(suggestUploadFileName(payload, 'abc12345', 1700000000000), 'upload-1700000000000-abc12345.pdf',
		'an unnamed payload gets a timestamp + hash + sniffed extension');
}

// ---------------------------------------------------------------------------
// 6. Transfer hints (the commands the user runs on their OWN machine)
// ---------------------------------------------------------------------------
console.log('\n[clipboard] local transfer hints');

{
	const lines = localTransferHints({
		localPath: 'E:\\code\\vrtl\\round_058_b06_maxbytes32\\report\\report.html',
		hostname: 'devhost',
		user: 'ronghua',
	}).join('\n');
	ok(lines.includes('[Convert]::ToBase64String([IO.File]::ReadAllBytes('),
		'a Windows path gets the PowerShell clipboard one-liner');
	ok(lines.includes("'E:\\code\\vrtl\\round_058_b06_maxbytes32\\report\\report.html'"),
		'the dropped path is quoted for PowerShell');
	ok(lines.includes('| Set-Clipboard'), 'the one-liner copies to the clipboard');
	ok(lines.includes("scp 'E:\\code\\vrtl\\round_058_b06_maxbytes32\\report\\report.html' ronghua@devhost:/tmp/"),
		'scp is offered as the large-file route');
	ok(lines.includes("Get-Content -Raw 'E:\\code\\vrtl\\round_058_b06_maxbytes32\\report\\report.html' "
		+ "| ssh ronghua@devhost 'code-agent -'"),
		'the stdin route uses PowerShell syntax (no `<` redirection)');
}

{
	// PowerShell escapes a single quote by doubling it.
	const lines = localTransferHints({
		localPath: "D:\\it's\\a.txt",
		hostname: 'h',
		user: 'u',
	}).join('\n');
	ok(lines.includes("ReadAllBytes('D:\\it''s\\a.txt')"), 'a single quote is doubled for PowerShell');
}

{
	const lines = localTransferHints({
		localPath: '/Users/me/My Shot.png',
		hostname: 'devhost',
		user: 'ronghua',
	}).join('\n');
	ok(lines.includes("base64 '/Users/me/My Shot.png' | pbcopy"), 'a POSIX path gets the pbcopy one-liner');
	ok(lines.includes('xclip -selection clipboard'), 'the Linux clipboard variant is mentioned');
	ok(lines.includes("scp '/Users/me/My Shot.png' ronghua@devhost:/tmp/"), 'scp is offered');
	ok(lines.includes("ssh ronghua@devhost 'code-agent -' < '/Users/me/My Shot.png'"), 'the stdin route is offered');
	ok(!lines.includes('Convert]::ToBase64String'), 'a POSIX path never gets a PowerShell command');
}

{
	const lines = localTransferHints({
		localPath: "/Users/me/it's/a.txt",
		hostname: 'h',
		user: 'u',
	}).join('\n');
	ok(lines.includes("base64 '/Users/me/it'\\''s/a.txt'"), 'a single quote is escaped for a POSIX shell');
}

// ---------------------------------------------------------------------------
// 7. The SSH notice wires the hints in
// ---------------------------------------------------------------------------
console.log('\n[clipboard] the missing-path notice');

{
	const missing = [{
		raw: 'E:\\code\\vrtl\\round_058_b06_maxbytes32\\report\\report.html',
		path: 'E:\\code\\vrtl\\round_058_b06_maxbytes32\\report\\report.html',
		start: 0, end: 50, unambiguous: false,
	}];
	const ssh = sshSessionInfo({ SSH_CONNECTION: '10.0.0.7 51234 10.1.2.3 22' });
	const text = missingAttachmentNotice({ missing, ssh, hostname: 'devhost', user: 'ronghua' }).join('\n');
	ok(text.includes('not found on this host'), 'the notice says the path is not here');
	ok(text.includes('SSH session (from 10.0.0.7)'), 'it says this is an SSH session');
	ok(text.includes('LOCAL path'), 'it explains the path is local');
	ok(text.includes('Set-Clipboard'), 'a Windows dropped path gets the PowerShell bridge');
	ok(text.includes("scp 'E:\\code\\vrtl\\round_058_b06_maxbytes32\\report\\report.html' ronghua@devhost:/tmp/"),
		'and the scp command');
}

{
	// Locally (no SSH) there is only the plain "not found" line.
	const missing = [{ raw: '/tmp/x', path: '/tmp/x', start: 0, end: 6, unambiguous: false }];
	const lines = missingAttachmentNotice({ missing, hostname: 'devhost', user: 'ronghua' });
	eq(lines.length, 1, 'without SSH there is a single line');
}

// ---------------------------------------------------------------------------
console.log(`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
