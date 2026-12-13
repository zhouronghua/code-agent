/*---------------------------------------------------------------------------------------------
 *  Unit tests: file-tool argument and line contracts (`read_file` / `edit_file` / `write_file`)
 *
 *  THE DEFECTS THIS PINS (all three were on the "left for next round" list of
 *  `docs/upstream-sync-2026-12-11.md`; no upstream commit — these are
 *  code-agent's own bugs, found while porting the search fixes)
 *
 *  1. `edit_file` with `old_string: ""` and `replace_all: true` DESTROYED the
 *     file. `text.split('')` is an array of characters, so `occurrences` was
 *     `text.length` and `text.split('').join(newString)` inserted `new_string`
 *     between every character. A model that "cleans up" with an empty search
 *     string lost the whole file in one call.
 *
 *  2. `edit_file` with a missing `new_string` wrote the literal text
 *     "undefined" into the file: `text.substring(0, idx) + undefined + …`
 *     stringifies `undefined`. The schema marks the field required, but nothing
 *     validated it, and models do omit fields.
 *
 *  3. `read_file` reported one line too many for any file ending in a newline
 *     (`text.split('\n')` yields a trailing empty element), and an `offset`
 *     past EOF returned an empty page with a nonsense header
 *     ("showing 5000-99") instead of saying the offset is out of range.
 *
 *  `write_file` with a missing `content` failed with a raw Node type error
 *  ("The first argument must be of type string…") instead of naming the field.
 *
 *  Run:
 *    npx esbuild tests/file-tool-contracts.test.ts --bundle --platform=node --target=node18 \
 *      --format=esm --outfile=/tmp/file-tool-contracts.mjs --tsconfig=tsconfig.json \
 *    && node /tmp/file-tool-contracts.mjs
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { URI } from 'vs/base/common/uri';
import { NodeFileService } from '../vs-core/node-runtime/nodeFileService';
import {
	selectFileLines,
	validateEditArgs,
	validateWriteArgs,
} from 'vs/workbench/contrib/agent/common/tools/fileToolContracts';
import { ReadFileTool } from 'vs/workbench/contrib/agent/common/tools/readFile';
import { EditFileTool } from 'vs/workbench/contrib/agent/common/tools/editFile';
import { WriteFileTool } from 'vs/workbench/contrib/agent/common/tools/writeFile';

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

function eqDeep(actual: unknown, expected: unknown, msg: string): void {
	eq(JSON.stringify(actual), JSON.stringify(expected), msg);
}

function tmpDir(tag: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), `ca-filetool-${tag}-`));
}

// ---------------------------------------------------------------------------
// 1. read_file line selection
// ---------------------------------------------------------------------------
console.log('\n[file] read_file line selection');

{
	const sel = selectFileLines('a\nb\nc\n', 1, undefined);
	eq(sel.totalLines, 3, 'a file ending in a newline has 3 lines, not 4 (the trailing empty element is not a line)');
	eqDeep(sel.lines, ['a', 'b', 'c'], 'all three lines are returned');
	eq(sel.startLine, 1, 'the page starts at line 1');
	eq(sel.endLine, 3, 'the page ends at line 3');
	eq(sel.note, undefined, 'a full read needs no note');
}

{
	const sel = selectFileLines('a\nb\nc', 1, undefined);
	eq(sel.totalLines, 3, 'a file WITHOUT a trailing newline also has 3 lines');
	eqDeep(sel.lines, ['a', 'b', 'c'], 'the last line is not lost');
}

{
	const sel = selectFileLines('', 1, undefined);
	eq(sel.totalLines, 0, 'an empty file has 0 lines');
	eqDeep(sel.lines, [], 'an empty file returns no lines');
	ok(!!sel.note && /empty/i.test(sel.note), 'an empty file says it is empty (an empty page is not a mystery)');
}

{
	const sel = selectFileLines('a\nb\nc\n', 2, 1);
	eqDeep(sel.lines, ['b'], 'offset/limit select the requested window');
	eq(sel.startLine, 2, 'the window starts at the requested line');
	eq(sel.endLine, 2, 'the window ends at the last returned line');
}

{
	const sel = selectFileLines('a\nb\nc\n', 5, undefined);
	eqDeep(sel.lines, [], 'an offset past EOF returns no lines');
	eq(sel.totalLines, 3, 'the total is still reported');
	ok(!!sel.note, 'an offset past EOF is explained instead of returning a silent empty page');
	ok(/past the end/i.test(sel.note!), 'the note says the offset is past the end');
	ok(sel.note!.includes('3'), 'the note names the real line count');
}

{
	const sel = selectFileLines('a\nb\nc\n', 0, undefined);
	eq(sel.startLine, 1, 'offset 0 is clamped to line 1 (1-based)');
	const neg = selectFileLines('a\nb\nc\n', -4, undefined);
	eq(neg.startLine, 1, 'a negative offset is clamped to line 1');
}

{
	const sel = selectFileLines('a\nb\nc\n', 1, 0);
	eqDeep(sel.lines, ['a', 'b', 'c'], 'limit 0 means "no limit" (it used to be falsy and meant the same, now it is documented)');
}

{
	const sel = selectFileLines('a\nb\nc\n', 2, 99);
	eqDeep(sel.lines, ['b', 'c'], 'a limit past EOF returns what exists');
	eq(sel.endLine, 3, 'the end line is the last real line');
}

// ---------------------------------------------------------------------------
// 2. edit_file argument validation
// ---------------------------------------------------------------------------
console.log('\n[file] edit_file argument validation');

{
	const v = validateEditArgs({ path: '/f', old_string: '', new_string: 'x', replace_all: true });
	eq(v.ok, false, 'an EMPTY old_string is rejected (replace_all would insert new_string between every character)');
	ok(!v.ok && /old_string/.test(v.error), 'the error names old_string');
}

{
	const v = validateEditArgs({ path: '/f', old_string: 'a', new_string: undefined });
	eq(v.ok, false, 'a MISSING new_string is rejected (it used to write the literal text "undefined")');
	ok(!v.ok && /new_string/.test(v.error), 'the error names new_string');
}

{
	const v = validateEditArgs({ path: '/f', old_string: 'a', new_string: 42 });
	eq(v.ok, false, 'a non-string new_string is rejected');
}

{
	const v = validateEditArgs({ path: '/f', old_string: undefined, new_string: 'x' });
	eq(v.ok, false, 'a missing old_string is rejected');
}

{
	const v = validateEditArgs({ path: undefined, old_string: 'a', new_string: 'x' });
	eq(v.ok, false, 'a missing path is rejected');
}

{
	const v = validateEditArgs({ path: '/f', old_string: '   ', new_string: 'x' });
	eq(v.ok, true, 'a whitespace-only old_string is ALLOWED (replacing a run of spaces is a real edit)');
}

{
	const v = validateEditArgs({ path: '/f', old_string: 'a', new_string: '' });
	eq(v.ok, true, 'an empty new_string is ALLOWED (that is a deletion)');
}

{
	const v = validateEditArgs({ path: '/f', old_string: 'a', new_string: 'b', replace_all: 'yes' });
	eq(v.ok, true, 'a non-boolean replace_all is coerced, not trusted');
	ok(v.ok && v.replaceAll === false, 'only the boolean true enables replace_all');
}

{
	const v = validateEditArgs({ path: '/f', old_string: 'a', new_string: 'b', replace_all: true });
	eq(v.ok, true, 'a well-formed call is accepted');
	ok(v.ok && v.replaceAll === true, 'replace_all: true is preserved');
}

// ---------------------------------------------------------------------------
// 3. write_file argument validation
// ---------------------------------------------------------------------------
console.log('\n[file] write_file argument validation');

{
	const v = validateWriteArgs({ path: '/f', content: undefined });
	eq(v.ok, false, 'a missing content is rejected (it used to fail with a raw Node type error)');
	ok(!v.ok && /content/.test(v.error), 'the error names content');
}

{
	const v = validateWriteArgs({ path: '/f', content: '' });
	eq(v.ok, true, 'an empty content is ALLOWED (that is how a file is truncated)');
}

{
	const v = validateWriteArgs({ path: '/f', content: 42 });
	eq(v.ok, false, 'a non-string content is rejected');
}

// ---------------------------------------------------------------------------
// 4. the tools, against a real temp file
// ---------------------------------------------------------------------------
async function toolTests(): Promise<void> {
	console.log('\n[file] tools against a real file');

	const dir = tmpDir('tools');
	const fileService = new NodeFileService();
	const readTool = new ReadFileTool(fileService);
	const editTool = new EditFileTool(fileService);
	const writeTool = new WriteFileTool(fileService);

	// (a) read_file reports the real line count
	{
		const file = path.join(dir, 'three.txt');
		fs.writeFileSync(file, 'a\nb\nc\n', 'utf-8');
		const res = await readTool.execute({ path: file, _toolCallId: 'r1' });
		eq(res.success, true, 'read_file succeeds');
		ok(res.output.includes('3 lines total'), 'the header reports 3 lines for a 3-line file (it used to say 4)');
		ok(res.output.includes('showing 1-3'), 'the header reports the real page range');
		ok(res.output.includes('     1|a'), 'line numbers are 1-based and padded');
	}

	// (b) read_file past EOF explains itself
	{
		const file = path.join(dir, 'three.txt');
		const res = await readTool.execute({ path: file, offset: 5000, _toolCallId: 'r2' });
		eq(res.success, true, 'reading past EOF is not a hard failure');
		ok(/past the end/i.test(res.output), 'the output says the offset is past the end');
		ok(!/showing 5000-/.test(res.output), 'the nonsense "showing 5000-3" header is gone');
	}

	// (c) edit_file with an empty old_string does NOT touch the file
	{
		const file = path.join(dir, 'keep.txt');
		const original = 'const a = 1;\nconst b = 2;\n';
		fs.writeFileSync(file, original, 'utf-8');
		const res = await editTool.execute({ path: file, old_string: '', new_string: 'X', replace_all: true, _toolCallId: 'e1' });
		eq(res.success, false, 'an empty old_string is a FAILED call');
		eq(fs.readFileSync(file, 'utf-8'), original, 'the file is byte-for-byte unchanged (it used to be destroyed)');
	}

	// (d) edit_file with a missing new_string does NOT write "undefined"
	{
		const file = path.join(dir, 'keep2.txt');
		const original = 'const a = 1;\n';
		fs.writeFileSync(file, original, 'utf-8');
		const res = await editTool.execute({ path: file, old_string: 'const a = 1;', _toolCallId: 'e2' });
		eq(res.success, false, 'a missing new_string is a FAILED call');
		eq(fs.readFileSync(file, 'utf-8'), original, 'the file does not contain the literal text "undefined"');
	}

	// (e) a normal edit still works and still produces a diff
	{
		const file = path.join(dir, 'edit.txt');
		fs.writeFileSync(file, 'one\ntwo\nthree\n', 'utf-8');
		const res = await editTool.execute({ path: file, old_string: 'two', new_string: 'TWO', _toolCallId: 'e3' });
		eq(res.success, true, 'a well-formed edit succeeds');
		eq(fs.readFileSync(file, 'utf-8'), 'one\nTWO\nthree\n', 'the replacement is applied');
		ok(!!res.diff, 'the display-only diff is still produced');
	}

	// (f) write_file with a missing content names the field
	{
		const file = path.join(dir, 'w.txt');
		const res = await writeTool.execute({ path: file, _toolCallId: 'w1' });
		eq(res.success, false, 'a missing content is a FAILED call');
		ok(/content/.test(res.error || ''), 'the error names content instead of a raw Node type error');
		ok(!fs.existsSync(file), 'no file is created');
	}

	// (g) write_file with empty content truncates
	{
		const file = path.join(dir, 'w2.txt');
		fs.writeFileSync(file, 'old\n', 'utf-8');
		const res = await writeTool.execute({ path: file, content: '', _toolCallId: 'w2' });
		eq(res.success, true, 'an empty content is a successful write');
		eq(fs.readFileSync(file, 'utf-8'), '', 'the file is truncated');
	}

	fs.rmSync(dir, { recursive: true, force: true });
}

(async () => {
	await toolTests();
	console.log(
		`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: `
		+ `${passed} passed, ${failed} failed\n`
	);
	process.exit(failed === 0 ? 0 : 1);
})().catch(err => {
	console.error('UNEXPECTED FAILURE:', err);
	process.exit(1);
});
