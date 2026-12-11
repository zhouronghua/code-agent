/*---------------------------------------------------------------------------------------------
 *  Unit tests: ripgrep run classification + `search_text` (port of dsh `5f3dc8397e`)
 *
 *  THE DEFECT THIS PINS
 *  `NodeSearchService.textSearch()` ran `execSync('rg …')` inside
 *
 *      try { … } catch { return { results: [] }; }
 *
 *  so EVERY non-zero exit became "no results". ripgrep exits 2 when it hit an
 *  unreadable or missing path AFTER printing the matches it did find — that
 *  partial result was thrown away and `search_text` told the model
 *  "No matches found for pattern: …". A missing `rg` binary, a bad glob and a
 *  timeout all read the same way. For a coding agent a false "no matches" is a
 *  wrong conclusion, not a missing line: it stops looking.
 *
 *  Also pinned here (found while porting, same function):
 *
 *    1. the command was built as one shell string, so a pattern containing
 *       backticks / `$()` was EXECUTED by the shell before ripgrep saw it;
 *    2. `--max-count N` is ripgrep's PER-FILE cap, so `max_results: 50`
 *       returned 50 × <files> matches;
 *    3. `isCaseSensitive` / `isWordMatch` were set on the query but never
 *       reached ripgrep (dead fields).
 *
 *  Run:
 *    npx esbuild tests/search-partial.test.ts --bundle --platform=node --target=node18 \
 *      --format=esm --outfile=/tmp/search-partial.mjs --tsconfig=tsconfig.json \
 *    && node /tmp/search-partial.mjs
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

import { URI } from 'vs/base/common/uri';
import { QueryType, ISearchComplete } from 'vs/workbench/services/search/common/search';
import {
	IRipgrepRun,
	SearchRunError,
	appendPartialNote,
	buildTextSearchArgs,
	classifyTextSearchRun,
	isSearchRunError,
	parseTextSearchOutput,
	partialSearchNote,
	truncationNote,
	RIPGREP_MISSING_HINT,
} from 'vs/workbench/services/search/common/ripgrepRun';
import { SearchTextTool } from 'vs/workbench/contrib/agent/common/tools/searchText';
import { NodeSearchService } from '../vs-core/node-runtime/nodeSearchService';

let passed = 0;
let failed = 0;
let skipped = 0;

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

function skip(msg: string): void {
	console.log(`  SKIP: ${msg}`);
	skipped++;
}

function tmpDir(tag: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), `ca-${tag}-`));
}

function rgAvailable(): boolean {
	try {
		const r = spawnSync('rg', ['--version'], { encoding: 'utf-8' });
		return r.status === 0;
	} catch {
		return false;
	}
}

const HAS_RG = rgAvailable();

// ---------------------------------------------------------------------------
// 1. argv construction — no shell, no per-file cap, no dead flags
// ---------------------------------------------------------------------------
console.log('\n[search] argv is a vector, not a shell string');

{
	const args = buildTextSearchArgs({
		pattern: 'a"b`c$(d)\\e',
		folders: ['/tmp/x'],
	});
	ok(args.includes('a"b`c$(d)\\e'), 'the pattern reaches rg as ONE verbatim argument (no shell, no quoting)');
	ok(args.includes('/tmp/x'), 'the folder is its own argument');
	ok(args.includes('--no-heading'), 'machine-readable output (file:line:text) is requested');
	ok(args.includes('--no-config'), '--no-config keeps a host RIPGREP_CONFIG_PATH out of the search (dsh does the same)');
	eq(args.indexOf('a"b`c$(d)\\e') < args.indexOf('/tmp/x'), true, 'the pattern precedes the paths (rg parses the first bare token as the pattern)');
	ok(!args.some(a => a.includes(' ')), 'no argument relies on shell splitting');
}

{
	const args = buildTextSearchArgs({ pattern: 'x', folders: ['/tmp/x'], maxResults: 5 } as never);
	ok(!args.includes('--max-count'), 'max_results is NOT passed as --max-count (that is a PER-FILE cap, not a total)');
}

{
	const args = buildTextSearchArgs({ pattern: 'x', folders: ['/d'], globs: ['*.ts', '**/*.py'] });
	eq(args.filter(a => a === '--glob').length, 2, 'each include glob becomes its own --glob');
	ok(args.includes('*.ts') && args.includes('**/*.py'), 'glob values are separate arguments');
}

{
	eq(buildTextSearchArgs({ pattern: 'x', folders: ['/d'], caseSensitive: false }).includes('-i'), true, 'caseSensitive:false -> -i');
	eq(buildTextSearchArgs({ pattern: 'x', folders: ['/d'], caseSensitive: true }).includes('-i'), false, 'caseSensitive:true -> no -i');
	eq(buildTextSearchArgs({ pattern: 'x', folders: ['/d'], caseSensitive: true }).includes('-s'), true, 'caseSensitive:true -> -s');
	eq(buildTextSearchArgs({ pattern: 'x', folders: ['/d'], wordMatch: true }).includes('-w'), true, 'wordMatch:true -> -w');
	eq(buildTextSearchArgs({ pattern: 'x', folders: ['/d'] }).includes('-i'), false, 'unset case sensitivity keeps ripgrep default (no -i)');
}

// ---------------------------------------------------------------------------
// 2. stdout parsing — grouping, line numbers, total cap
// ---------------------------------------------------------------------------
console.log('\n[search] stdout parsing');

{
	const parsed = parseTextSearchOutput([
		'/a/b.ts:3:const x = 1;',
		'/a/b.ts:9:return x;',
		'/a/c:d.py:12:print(x)',
		'not a match line',
		'',
	].join('\n'));

	eq(parsed.files.length, 2, 'matches group by file');
	eqDeep(parsed.files[0], {
		path: '/a/b.ts',
		matches: [
			{ line: 3, text: 'const x = 1;' },
			{ line: 9, text: 'return x;' },
		],
	}, 'file, line numbers and text are preserved in order');
	eq(parsed.files[1].path, '/a/c:d.py', 'a colon inside the path is not mistaken for the line separator');
	eq(parsed.count, 3, 'count is the number of matches, not files');
	eq(parsed.limitHit, false, 'an in-budget page does not claim truncation');
}

{
	const lines = Array.from({ length: 10 }, (_, i) => `/f.ts:${i + 1}:m${i}`);
	const parsed = parseTextSearchOutput(lines.join('\n'), 4);
	eq(parsed.count, 4, 'maxResults caps the TOTAL match count');
	eq(parsed.limitHit, true, 'a capped page reports limitHit');
	eq(parsed.files[0].matches[3].line, 4, 'the cap keeps the FIRST matches (document order)');
}

{
	const parsed = parseTextSearchOutput('', 10);
	eq(parsed.count, 0, 'empty stdout parses to zero matches');
	eq(parsed.limitHit, false, 'empty stdout is not "truncated"');
}

// ---------------------------------------------------------------------------
// 3. classification — exit 2 keeps what ripgrep already found
// ---------------------------------------------------------------------------
console.log('\n[search] run classification');

function run(partial: Partial<IRipgrepRun>): IRipgrepRun {
	return { stdout: '', stderr: '', status: 0, ...partial };
}

{
	const v = classifyTextSearchRun(run({ status: 0 }), 7);
	eq(v.error, undefined, 'exit 0 is a complete search');
	eq(v.incomplete, undefined, 'exit 0 carries no diagnostics');
}

{
	const v = classifyTextSearchRun(run({ status: 1 }), 0);
	eq(v.error, undefined, 'exit 1 (no matches) is a complete EMPTY search, not a failure');
	eq(v.incomplete, undefined, 'exit 1 is not partial');
}

{
	const v = classifyTextSearchRun(run({ status: 2, stderr: 'rg: /denied: Permission denied (os error 13)' }), 12);
	eq(v.error, undefined, 'exit 2 WITH results is not fatal — the matches stand');
	eq(v.incomplete, 'rg: /denied: Permission denied (os error 13)', 'exit 2 WITH results carries the diagnostics as `incomplete`');
}

{
	const v = classifyTextSearchRun(run({ status: 2, stderr: 'rg: /nope: No such file or directory (os error 2)' }), 0);
	ok(!!v.error, 'exit 2 with NOTHING found is fatal (an empty page must not read as a complete search)');
	eq(v.error?.code, 'SEARCH_FAILED', 'that failure is SEARCH_FAILED');
	ok(v.error!.message.includes('No such file or directory'), 'the diagnostic survives into the error message');
}

{
	const v = classifyTextSearchRun(run({ status: 2, stderr: 'regex parse error:\n    a(\n     ^\nerror: unclosed group' }), 5);
	eq(v.error?.code, 'SEARCH_INVALID_PATTERN', 'a rejected regex stays fatal even when other files matched');
	eq(v.incomplete, undefined, 'a rejected pattern is not a partial search');
}

{
	const v = classifyTextSearchRun(run({ status: 2, stderr: 'error parsing glob \'a[\': unclosed character class' }), 3);
	eq(v.error?.code, 'SEARCH_INVALID_PATTERN', 'a rejected glob is classified as a pattern error');
}

{
	const v = classifyTextSearchRun(run({ status: 3, stderr: 'boom' }), 2);
	eq(v.error?.code, 'SEARCH_FAILED', 'an unclassified exit code is fatal');
	ok(v.error!.message.includes('exit 3'), 'the exit code is named in the message');
}

{
	const v = classifyTextSearchRun(run({ status: null, errorCode: 'ENOENT', errorMessage: 'spawnSync rg ENOENT' }), 0);
	eq(v.error?.code, 'SEARCH_NO_RIPGREP', 'a missing rg binary is its own code (not "no matches")');
	ok(v.error!.message.includes(RIPGREP_MISSING_HINT), 'the missing-binary error says how to fix it');
}

{
	const v = classifyTextSearchRun(run({ status: null, signal: 'SIGTERM', errorCode: 'ETIMEDOUT' }), 0);
	eq(v.error?.code, 'SEARCH_FAILED', 'a killed/timed-out run is fatal (its stdout is truncated mid-line)');
	ok(/timeout|timed out|killed/i.test(v.error!.message), 'the timeout is named');
}

{
	const v = classifyTextSearchRun(run({ status: null, errorCode: 'ENOBUFS', errorMessage: 'stdout maxBuffer length exceeded' }), 0);
	eq(v.error?.code, 'SEARCH_FAILED', 'stdout over the buffer cap is fatal');
	ok(/output/i.test(v.error!.message), 'the overflow names the output cap');
}

{
	ok(isSearchRunError(new SearchRunError('SEARCH_FAILED', 'x')), 'isSearchRunError recognizes the typed failure');
	ok(!isSearchRunError(new Error('SEARCH_FAILED')), 'a plain Error with the same text is not one');
}

// ---------------------------------------------------------------------------
// 4. the model-facing note
// ---------------------------------------------------------------------------
console.log('\n[search] partial-result note');

{
	const note = partialSearchNote('rg: /denied: Permission denied');
	ok(note.includes('Incomplete'), 'the note says the result is incomplete');
	ok(note.includes('Permission denied'), 'the note carries ripgrep\'s diagnostic');
	const withNote = appendPartialNote('Found 2 match(es)\n/a:1:x\n/a:2:y', 'rg: /denied: Permission denied');
	ok(withNote.startsWith('Found 2 match(es)'), 'the matches are kept');
	ok(withNote.trimEnd().endsWith(note.trimEnd()) || withNote.includes(note), 'the note ENDS the result (head+tail retention keeps the tail)');
	eq(appendPartialNote('Found 1', ''), 'Found 1', 'no diagnostics -> the text is unchanged');
	ok(truncationNote(50).includes('first 50'), 'the truncation note states the page size');
	ok(truncationNote(50).includes('max_results'), 'the truncation note says how to get more');
}

// ---------------------------------------------------------------------------
// 5. the tool surfaces the verdict (fake service, no process)
// ---------------------------------------------------------------------------
console.log('\n[search] search_text tool');

const workspace = URI.file('/workspace');

function toolWith(textSearch: (q: unknown) => Promise<ISearchComplete>): SearchTextTool {
	const fake = {
		_serviceBrand: undefined,
		textSearch,
		fileSearch: async () => ({ results: [] }),
	};
	return new SearchTextTool(fake as never, workspace);
}

async function toolTests(): Promise<void> {
	{
		const tool = toolWith(async () => ({
			results: [{ resource: URI.file('/a.ts'), results: [{ range: { startLineNumber: 2 }, preview: { text: 'x' } }] }],
			incomplete: 'rg: /denied: Permission denied (os error 13)',
		}));
		const res = await tool.execute({ pattern: 'x', _toolCallId: 't1' });
		eq(res.success, true, 'a partial search is still a SUCCESSFUL tool call');
		ok(res.output.includes('Found 1 match'), 'the matches are shown');
		ok(res.output.includes('Incomplete'), 'the output tells the model the search was incomplete');
		ok(res.output.trimEnd().endsWith('(os error 13)') || res.output.includes('Permission denied'), 'the diagnostics are in the output');
	}

	{
		const tool = toolWith(async () => ({
			results: [{ resource: URI.file('/a.ts'), results: [{ range: { startLineNumber: 2 }, preview: { text: 'x' } }] }],
			limitHit: true,
		}));
		const res = await tool.execute({ pattern: 'x', max_results: 1, _toolCallId: 't5' });
		eq(res.success, true, 'a capped search is still a successful call');
		ok(res.output.includes('Only the first 1 matches'), 'a capped page says it is capped (it used to read as the complete answer)');
	}

	{
		const tool = toolWith(async () => ({ results: [] }));
		const res = await tool.execute({ pattern: 'x', _toolCallId: 't2' });
		eq(res.success, true, 'a complete empty search stays a success');
		ok(res.output.includes('No matches found'), 'and says so (unchanged behaviour)');
	}

	{
		const tool = toolWith(async () => {
			throw new SearchRunError('SEARCH_NO_RIPGREP', `ripgrep (rg) is not installed. ${RIPGREP_MISSING_HINT}`);
		});
		const res = await tool.execute({ pattern: 'x', _toolCallId: 't3' });
		eq(res.success, false, 'a missing backend is a FAILED tool call, not "no matches"');
		ok(!!res.error && res.error.includes('ripgrep'), 'the error names ripgrep');
	}

	{
		const tool = toolWith(async () => {
			throw new SearchRunError('SEARCH_INVALID_PATTERN', 'rg rejected the regex');
		});
		const res = await tool.execute({ pattern: 'x', _toolCallId: 't4' });
		eq(res.success, false, 'a rejected pattern is a failed call');
		ok(!!res.error && res.error.includes('rejected'), 'the reason is surfaced');
	}
}

// ---------------------------------------------------------------------------
// 6. real ripgrep — the three failures with a live binary
// ---------------------------------------------------------------------------
console.log('\n[search] real ripgrep (skipped when rg is not installed)');

function writeFiles(dir: string, files: Record<string, string>): void {
	for (const [name, content] of Object.entries(files)) {
		const p = path.join(dir, name);
		fs.mkdirSync(path.dirname(p), { recursive: true });
		fs.writeFileSync(p, content, 'utf-8');
	}
}

async function realRgTests(): Promise<void> {
	if (!HAS_RG) {
		skip('rg is not installed on this machine — the live-backend cases did not run');
		return;
	}

	// (a) the pattern must not pass through a shell
	{
		const dir = tmpDir('shell');
		writeFiles(dir, {
			'a.txt': 'run `hi` now\nsay hello\n',
			'b.txt': 'another line\n',
		});
		const service = new NodeSearchService();
		const res = await service.textSearch({
			type: QueryType.Text,
			contentPattern: { pattern: '`hi`', isRegExp: true },
			folderQueries: [{ folder: URI.file(dir) }],
			maxResults: 50,
		});
		const lines = res.results.flatMap(r => (r.results || []).map(m => m.preview?.text || ''));
		eq(res.results.length, 1, 'backticks in the pattern match literally (old shell string would have EXECUTED `hi` and matched everything)');
		eq(lines.length, 1, 'exactly one line matches');
		ok(lines[0].includes('hi'), 'the matched line is the one containing the literal pattern');
		fs.rmSync(dir, { recursive: true, force: true });
	}

	// (b) exit 2 keeps what ripgrep already found
	{
		const dir = tmpDir('partial');
		writeFiles(dir, { 'src/a.ts': 'needle one\nneedle two\n' });
		const missing = path.join(dir, 'does-not-exist');
		const service = new NodeSearchService();
		const res = await service.textSearch({
			type: QueryType.Text,
			contentPattern: { pattern: 'needle', isRegExp: true },
			folderQueries: [{ folder: URI.file(missing) }, { folder: URI.file(path.join(dir, 'src')) }],
			maxResults: 50,
		});
		eq(res.results.length, 1, 'matches from the readable path are KEPT when another path fails');
		eq(res.results[0].results?.length, 2, 'both matches are returned');
		ok(!!res.incomplete, 'the result is marked incomplete');
		ok(/No such file|os error 2/i.test(res.incomplete || ''), 'the diagnostics name what could not be searched');
		fs.rmSync(dir, { recursive: true, force: true });
	}

	// (c) max_results caps the TOTAL, not each file
	{
		const dir = tmpDir('cap');
		writeFiles(dir, {
			'a.txt': 'hit\nhit\nhit\n',
			'b.txt': 'hit\nhit\nhit\n',
			'c.txt': 'hit\n',
		});
		const service = new NodeSearchService();
		const res = await service.textSearch({
			type: QueryType.Text,
			contentPattern: { pattern: 'hit', isRegExp: true },
			folderQueries: [{ folder: URI.file(dir) }],
			maxResults: 4,
		});
		const count = res.results.reduce((n, r) => n + (r.results?.length || 0), 0);
		eq(count, 4, 'max_results: 4 returns 4 matches in total (old --max-count returned 4 PER FILE)');
		eq(res.limitHit, true, 'a capped page reports limitHit');
		fs.rmSync(dir, { recursive: true, force: true });
	}

	// (d) a missing binary is reported, not silently empty
	{
		const service = new NodeSearchService('/nonexistent/definitely-not-rg');
		let code = '';
		try {
			await service.textSearch({
				type: QueryType.Text,
				contentPattern: { pattern: 'x', isRegExp: true },
				folderQueries: [{ folder: URI.file(os.tmpdir()) }],
				maxResults: 5,
			});
		} catch (err) {
			code = isSearchRunError(err) ? err.code : `untyped: ${(err as Error).message}`;
		}
		eq(code, 'SEARCH_NO_RIPGREP', 'a missing rg binary throws SEARCH_NO_RIPGREP instead of returning an empty result');
	}
}

(async () => {
	await toolTests();
	await realRgTests();

	console.log(
		`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: `
		+ `${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}\n`
	);
	process.exit(failed === 0 ? 0 : 1);
})().catch(err => {
	console.error('UNEXPECTED FAILURE:', err);
	process.exit(1);
});
