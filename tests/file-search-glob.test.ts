/*---------------------------------------------------------------------------------------------
 *  Unit tests: `search_files` glob semantics (port of dsh `tool-fs-search` glob.ts)
 *
 *  THE DEFECT THIS PINS
 *  `NodeSearchService.fileSearch()` ran
 *
 *      spawnSync('find', [folder, '-name', pattern, '-type', 'f'])
 *
 *  `find -name` matches a BASENAME against a shell glob. It has no `**`, and it
 *  never matches a `/` inside the pattern. So the pattern the tool's own
 *  description advertises —
 *
 *      "**\/*.ts"            -> zero results, always
 *      "src/**\/test_*.py"  -> zero results, always
 *
 *  — could never match anything, and `search_files` answered
 *  "No files found matching pattern: **\/*.ts". For a coding agent that is a
 *  wrong conclusion, not a missing line: it stops looking for the file and
 *  rewrites what already exists. (Same failure class as the `search_text`
 *  false negative fixed in `upstream-sync-2026-12-11.md`.)
 *
 *  Three more defects in the same command:
 *
 *    1. the exit status was ignored entirely, so a `find` that failed on an
 *       unreadable directory was indistinguishable from "no such file";
 *    2. a missing `find` binary threw a raw ENOENT message;
 *    3. a page cut by `max_results` read as the complete answer.
 *
 *  The fix is dsh's mechanism: list files with `rg --files --glob=<pattern>`
 *  through an argv vector (no shell), keep the partial-result rule, and tell
 *  the model when the page was capped.
 *
 *  Run:
 *    npx esbuild tests/file-search-glob.test.ts --bundle --platform=node --target=node18 \
 *      --format=esm --outfile=/tmp/file-search-glob.mjs --tsconfig=tsconfig.json \
 *    && node /tmp/file-search-glob.mjs
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

import { URI } from 'vs/base/common/uri';
import { QueryType, ISearchComplete } from 'vs/workbench/services/search/common/search';
import {
	IRipgrepRun,
	buildFileSearchArgs,
	classifyTextSearchRun,
	isSearchRunError,
	parseFileSearchOutput,
	truncationNote,
} from 'vs/workbench/services/search/common/ripgrepRun';
import { SearchFilesTool } from 'vs/workbench/contrib/agent/common/tools/searchFiles';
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
	return fs.mkdtempSync(path.join(os.tmpdir(), `ca-glob-${tag}-`));
}

function writeFiles(root: string, files: Record<string, string>): void {
	for (const [rel, content] of Object.entries(files)) {
		const full = path.join(root, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content, 'utf-8');
	}
}

function rgAvailable(): boolean {
	try {
		return spawnSync('rg', ['--version'], { encoding: 'utf-8' }).status === 0;
	} catch {
		return false;
	}
}

const HAS_RG = rgAvailable();

// ---------------------------------------------------------------------------
// 1. argv construction — `rg --files`, no shell, no `find -name`
// ---------------------------------------------------------------------------
console.log('\n[glob] argv is a ripgrep file listing, not `find -name`');

{
	const args = buildFileSearchArgs({ pattern: '**/*.ts' });
	ok(args.includes('--files'), 'the listing mode is `--files` (find -name cannot express `**`)');
	ok(args.includes('--glob=**/*.ts'), 'the pattern is one `--glob=` argument, verbatim');
	ok(args.includes('--no-config'), '--no-config keeps a host RIPGREP_CONFIG_PATH out of the listing');
	ok(args.includes('--hidden'), '--hidden makes .github/ and .agents/ findable (they are hidden dirs)');
	ok(args.includes('--no-require-git'), '--no-require-git makes .gitignore count outside a git checkout too');
	ok(!args.includes('--no-ignore'), 'the default listing RESPECTS .gitignore, so node_modules cannot flood the page');
	ok(!args.includes('--'), 'no path argument: the caller sets cwd to the search root so relative globs match');
	ok(!args.some(a => a.includes(' ')), 'no argument relies on shell splitting');
}

{
	const args = buildFileSearchArgs({ pattern: '*.py', explicitPath: true });
	ok(args.includes('--no-ignore'), 'an EXPLICIT path is searched even when it is gitignored (the caller asked for it)');
}

{
	const args = buildFileSearchArgs({ pattern: 'a"b`c$(d)' });
	ok(args.includes('--glob=a"b`c$(d)'), 'a pattern with quotes/backticks/`$()` reaches rg verbatim (no shell layer)');
}

// ---------------------------------------------------------------------------
// 2. stdout parsing — one path per line, total cap
// ---------------------------------------------------------------------------
console.log('\n[glob] stdout parsing');

{
	const parsed = parseFileSearchOutput('/a/b.ts\n/a/c.ts\n\n/a/d.py\n', 10);
	eqDeep(parsed.paths, ['/a/b.ts', '/a/c.ts', '/a/d.py'], 'blank lines are dropped, order is preserved');
	eq(parsed.count, 3, 'count is the number of paths');
	eq(parsed.limitHit, false, 'an in-budget page does not claim truncation');
}

{
	const parsed = parseFileSearchOutput('/a/1.ts\n/a/2.ts\n/a/3.ts\n', 2);
	eqDeep(parsed.paths, ['/a/1.ts', '/a/2.ts'], 'maxResults caps the TOTAL number of paths');
	eq(parsed.limitHit, true, 'a capped page reports limitHit');
}

{
	const parsed = parseFileSearchOutput('', 10);
	eq(parsed.count, 0, 'empty stdout parses to zero paths');
	eq(parsed.limitHit, false, 'empty stdout is not "truncated"');
}

{
	const parsed = parseFileSearchOutput('/a/with space.ts\r\n/a/b.ts\r\n', 10);
	eqDeep(parsed.paths, ['/a/with space.ts', '/a/b.ts'], 'CRLF output is normalised (a trailing \\r is not part of the path)');
}

// ---------------------------------------------------------------------------
// 3. classification — the same exit-code rules as the text search
// ---------------------------------------------------------------------------
console.log('\n[glob] run classification');

function run(partial: Partial<IRipgrepRun>): IRipgrepRun {
	return { stdout: '', stderr: '', status: 0, ...partial };
}

{
	eq(classifyTextSearchRun(run({ status: 0 }), 3).error, undefined, 'exit 0 is a complete listing');
	eq(classifyTextSearchRun(run({ status: 1 }), 0).error, undefined, 'exit 1 (nothing matched) is a complete EMPTY listing');
	const partial = classifyTextSearchRun(run({ status: 2, stderr: 'rg: /denied: Permission denied' }), 4);
	eq(partial.error, undefined, 'exit 2 WITH paths is not fatal — the paths stand');
	eq(partial.incomplete, 'rg: /denied: Permission denied', 'exit 2 WITH paths carries the diagnostics');
	eq(classifyTextSearchRun(run({ status: 2, stderr: 'rg: /nope: No such file' }), 0).error?.code, 'SEARCH_FAILED',
		'exit 2 with NOTHING found is fatal (an empty page must not read as "no such file")');
	eq(classifyTextSearchRun(run({ status: null, errorCode: 'ENOENT' }), 0).error?.code, 'SEARCH_NO_RIPGREP',
		'a missing rg binary is its own code');
}

// ---------------------------------------------------------------------------
// 4. the tool surfaces the verdict (fake service, no process)
// ---------------------------------------------------------------------------
console.log('\n[glob] search_files tool');

const workspace = URI.file('/workspace');

function toolWith(fileSearch: (q: unknown) => Promise<ISearchComplete>): SearchFilesTool {
	const fake = {
		_serviceBrand: undefined,
		textSearch: async () => ({ results: [] }),
		fileSearch,
	};
	return new SearchFilesTool(fake as never, workspace);
}

async function toolTests(): Promise<void> {
	{
		const tool = toolWith(async () => ({
			results: [{ resource: URI.file('/a/b.ts') }, { resource: URI.file('/a/c.ts') }],
			incomplete: 'rg: /denied: Permission denied (os error 13)',
		}));
		const res = await tool.execute({ pattern: '**/*.ts', _toolCallId: 't1' });
		eq(res.success, true, 'a partial listing is still a SUCCESSFUL tool call');
		ok(res.output.includes('Found 2 file(s)'), 'the paths are shown');
		ok(res.output.includes('Incomplete'), 'the output tells the model the listing was incomplete');
		ok(res.output.includes('Permission denied'), 'the diagnostics are in the output');
	}

	{
		const tool = toolWith(async () => ({
			results: [{ resource: URI.file('/a/b.ts') }],
			limitHit: true,
		}));
		const res = await tool.execute({ pattern: '**/*.ts', max_results: 1, _toolCallId: 't2' });
		eq(res.success, true, 'a capped listing is still a successful call');
		ok(res.output.includes(truncationNote(1)), 'a capped page says it is capped (it used to read as the complete answer)');
	}

	{
		const tool = toolWith(async () => ({ results: [] }));
		const res = await tool.execute({ pattern: '**/*.ts', _toolCallId: 't3' });
		eq(res.success, true, 'an empty complete listing is a successful call');
		ok(res.output.includes('No files found'), 'an empty complete listing says so');
		ok(!res.output.includes('Incomplete'), 'an empty COMPLETE listing is not marked incomplete');
	}

	{
		const tool = toolWith(async () => { throw new Error('boom'); });
		const res = await tool.execute({ pattern: '**/*.ts', _toolCallId: 't4' });
		eq(res.success, false, 'a failed listing is a failed call');
		ok(res.error!.includes('boom'), 'the failure reason survives');
	}
}

// ---------------------------------------------------------------------------
// 5. real ripgrep — the documented patterns actually match
// ---------------------------------------------------------------------------
async function realRgTests(): Promise<void> {
	console.log('\n[glob] real ripgrep');

	if (!HAS_RG) {
		skip('rg is not installed — the real-listing cases cannot run');
		return;
	}

	const dir = tmpDir('real');
	writeFiles(dir, {
		'src/a.ts': 'export const a = 1;\n',
		'src/nested/b.ts': 'export const b = 2;\n',
		'src/nested/test_widget.py': 'def test_widget(): pass\n',
		'src/other.py': 'x = 1\n',
		'.github/workflows/ci.yml': 'on: push\n',
		'node_modules/pkg/index.ts': 'module.exports = 1;\n',
		'.gitignore': 'node_modules/\n',
	});

	const service = new NodeSearchService();

	// (a) the pattern the tool description advertises
	{
		const res = await service.fileSearch({
			type: QueryType.File,
			folderQueries: [{ folder: URI.file(dir) }],
			filePattern: '**/*.ts',
			maxResults: 100,
		});
		const rel = res.results.map(r => path.relative(dir, r.resource.fsPath)).sort();
		eqDeep(rel, ['src/a.ts', 'src/nested/b.ts'],
			'`**/*.ts` finds nested .ts files (find -name returned NOTHING for this pattern)');
	}

	// (b) a directory-prefixed pattern with a wildcard in the middle
	{
		const res = await service.fileSearch({
			type: QueryType.File,
			folderQueries: [{ folder: URI.file(dir) }],
			filePattern: 'src/**/test_*.py',
			maxResults: 100,
		});
		const rel = res.results.map(r => path.relative(dir, r.resource.fsPath));
		eqDeep(rel, ['src/nested/test_widget.py'],
			'`src/**/test_*.py` matches (find -name cannot match a `/` inside the pattern)');
	}

	// (c) hidden directories are findable, gitignored ones are not
	{
		const hidden = await service.fileSearch({
			type: QueryType.File,
			folderQueries: [{ folder: URI.file(dir) }],
			filePattern: '**/*.yml',
			maxResults: 100,
		});
		eq(hidden.results.length, 1, 'a hidden directory (.github/) is searched');
		ok(hidden.results[0].resource.fsPath.endsWith(path.join('.github', 'workflows', 'ci.yml')), 'the hidden file is the one found');

		const ignored = await service.fileSearch({
			type: QueryType.File,
			folderQueries: [{ folder: URI.file(dir) }],
			filePattern: '**/index.ts',
			maxResults: 100,
		});
		eq(ignored.results.length, 0, 'a gitignored directory (node_modules/) does not flood the page');
	}

	// (d) an explicit path inside an ignored directory IS searched
	{
		const res = await service.fileSearch({
			type: QueryType.File,
			folderQueries: [{ folder: URI.file(path.join(dir, 'node_modules')) }],
			filePattern: '**/*.ts',
			maxResults: 100,
		});
		eq(res.results.length, 1, 'an explicit path is searched even when it is gitignored');
	}

	// (e) max_results caps the total and reports it
	{
		const res = await service.fileSearch({
			type: QueryType.File,
			folderQueries: [{ folder: URI.file(dir) }],
			filePattern: '**/*.ts',
			maxResults: 1,
		});
		eq(res.results.length, 1, 'max_results caps the number of paths');
		eq(res.limitHit, true, 'a capped listing reports limitHit');
	}

	// (f) a missing binary is reported, not silently empty
	{
		const broken = new NodeSearchService('/nonexistent/definitely-not-rg');
		let code = '';
		try {
			await broken.fileSearch({
				type: QueryType.File,
				folderQueries: [{ folder: URI.file(dir) }],
				filePattern: '**/*.ts',
				maxResults: 10,
			});
		} catch (err) {
			code = isSearchRunError(err) ? err.code : `untyped: ${(err as Error).message}`;
		}
		eq(code, 'SEARCH_NO_RIPGREP', 'a missing rg binary throws SEARCH_NO_RIPGREP instead of returning an empty result');
	}

	fs.rmSync(dir, { recursive: true, force: true });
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
