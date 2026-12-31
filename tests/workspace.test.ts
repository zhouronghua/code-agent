/*---------------------------------------------------------------------------------------------
 *  Unit tests: per-run workspace isolation
 *
 *  "每次需要修改代码的时候，都是创建一个工作区目录，基于当前仓库 clone 一份到工作区，
 *   并在工作区做相关的修改、编译和测试，避免多个 agent 使用同一个目录时的相互影响"
 *
 *  The contract these tests pin:
 *    1. the workspace root lives OUTSIDE the repo and is keyed by the repo path
 *    2. a clone workspace is an independent checkout: edits in it never reach the
 *       launch repo, and two workspaces of the same repo never see each other
 *    3. uncommitted work in the launch repo is carried over (tracked diff +
 *       non-ignored untracked files), and what cannot be carried is reported
 *    4. the exported patch reproduces the workspace change on a clean clone
 *    5. `off` / non-git dirs fall back to running in place (undefined)
 *    6. `keep: false` removes the workspace, `keep: true` keeps it
 *    7. config.yaml `workspace:` is parsed and resolved
 *
 *  Run:
 *    npx esbuild tests/workspace.test.ts --bundle --platform=node --target=node18 \
 *      --format=esm --outfile=/tmp/workspace.test.mjs --tsconfig=tsconfig.json \
 *    && node /tmp/workspace.test.mjs
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
	createAgentWorkspace,
	defaultWorkspaceRoot,
	exportWorkspacePatch,
	isGitRepo,
	workspaceDirName,
	IWorkspaceSpec,
} from 'vs/workbench/contrib/agent/common/agentWorkspace';
import { loadConfig } from 'vs/workbench/contrib/agent/common/agentConfig';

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

const roots: string[] = [];
function tmpDir(name: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ws-${name}-`));
	roots.push(dir);
	return dir;
}

function git(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
	const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' });
	return { status: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '' };
}

/** A throwaway git repo with one committed file. */
function makeRepo(name: string): string {
	const dir = tmpDir(name);
	git(dir, ['init', '-q']);
	git(dir, ['config', 'user.email', 'test@example.com']);
	git(dir, ['config', 'user.name', 'Test']);
	fs.writeFileSync(path.join(dir, 'README.md'), '# repo\n');
	fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'src', 'a.txt'), 'one\n');
	fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.log\n');
	git(dir, ['add', '-A']);
	git(dir, ['commit', '-q', '-m', 'init']);
	return dir;
}

function spec(baseDir: string, rootDir: string, extra?: Partial<IWorkspaceSpec>): IWorkspaceSpec {
	return { mode: 'clone', baseDir, rootDir, carryDirty: true, keep: true, ...extra };
}

// ---------------------------------------------------------------------------

function testRootAndNaming(): void {
	console.log('\n[1] workspace root + naming');

	const repoA = makeRepo('root-a');
	const repoB = tmpDir('root-b');
	fs.mkdirSync(path.join(repoB, 'same-basename'), { recursive: true });

	const rootA = defaultWorkspaceRoot(repoA);
	ok(rootA.startsWith(path.join(os.homedir(), '.agents', 'workspaces')),
		'default root lives under ~/.agents/workspaces');
	ok(!rootA.startsWith(repoA + path.sep), 'default root is OUTSIDE the repo (never pollutes the working tree)');
	ok(rootA.includes(path.basename(repoA)), 'default root is named after the repo');

	const other = defaultWorkspaceRoot(path.join(repoB, 'same-basename'));
	eq(other, defaultWorkspaceRoot(path.join(repoB, 'same-basename')),
		'root is stable for the same path');
	ok(defaultWorkspaceRoot('/tmp/x/repo') !== defaultWorkspaceRoot('/tmp/y/repo'),
		'two repos with the same basename get different roots');

	const n1 = workspaceDirName();
	const n2 = workspaceDirName();
	ok(n1 !== n2, 'workspace dir names are unique per run');
	ok(/^\d{8}-\d{6}-[0-9a-f]{6}$/.test(n1), `dir name is <date>-<time>-<rand> (got ${n1})`);
}

function testCloneIsolation(): void {
	console.log('\n[2] clone workspace is an independent checkout');

	const repo = makeRepo('clone');
	const root = tmpDir('clone-root');
	const ws = createAgentWorkspace(spec(repo, root));
	ok(!!ws, 'workspace created');
	if (!ws) return;

	eq(ws.mode, 'clone', 'mode is clone');
	ok(ws.dir.startsWith(root + path.sep), 'workspace lives under the workspace root');
	ok(!ws.dir.startsWith(repo + path.sep), 'workspace is NOT inside the repo');
	ok(fs.existsSync(path.join(ws.dir, 'src', 'a.txt')), 'repo files are present in the workspace');
	ok(fs.existsSync(path.join(ws.dir, '.git')), 'the clone keeps .git (diff/commit/push still work)');
	eq(ws.baseCommit, git(repo, ['rev-parse', 'HEAD']).stdout.trim(), 'baseCommit is the repo HEAD');

	// Edit inside the workspace: the launch repo must stay untouched.
	fs.writeFileSync(path.join(ws.dir, 'src', 'a.txt'), 'two\n');
	fs.writeFileSync(path.join(ws.dir, 'src', 'new.txt'), 'brand new\n');
	eq(fs.readFileSync(path.join(repo, 'src', 'a.txt'), 'utf-8'), 'one\n',
		'an edit in the workspace does NOT reach the launch repo');
	ok(!fs.existsSync(path.join(repo, 'src', 'new.txt')), 'a new file in the workspace does NOT reach the launch repo');
	eq(git(repo, ['status', '--porcelain']).stdout.trim(), '', 'the launch repo working tree stays clean');

	// A second workspace of the same repo is independent of the first.
	const ws2 = createAgentWorkspace(spec(repo, root));
	ok(!!ws2 && ws2.dir !== ws.dir, 'a second run gets its own workspace dir');
	if (ws2) {
		eq(fs.readFileSync(path.join(ws2.dir, 'src', 'a.txt'), 'utf-8'), 'one\n',
			'the second workspace does not see the first one\'s edit');
		ok(!fs.existsSync(path.join(ws2.dir, 'src', 'new.txt')),
			'the second workspace does not see the first one\'s new file');
		eq(git(ws2.dir, ['status', '--porcelain']).stdout.trim(), '', 'the second workspace starts clean');
	}
}

function testDirtyCarry(): void {
	console.log('\n[3] uncommitted work is carried into the workspace');

	const repo = makeRepo('dirty');
	// Uncommitted tracked edit + a staged edit + an untracked file + an ignored file.
	fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'edited\n');
	fs.writeFileSync(path.join(repo, 'README.md'), '# staged\n');
	git(repo, ['add', 'README.md']);
	fs.writeFileSync(path.join(repo, 'untracked.txt'), 'hello\n');
	fs.writeFileSync(path.join(repo, 'ignored.log'), 'noise\n');

	const root = tmpDir('dirty-root');
	const ws = createAgentWorkspace(spec(repo, root));
	ok(!!ws, 'workspace created');
	if (!ws) return;

	eq(fs.readFileSync(path.join(ws.dir, 'src', 'a.txt'), 'utf-8'), 'edited\n',
		'unstaged tracked edit is carried over');
	eq(fs.readFileSync(path.join(ws.dir, 'README.md'), 'utf-8'), '# staged\n',
		'staged edit is carried over');
	eq(fs.readFileSync(path.join(ws.dir, 'untracked.txt'), 'utf-8'), 'hello\n',
		'untracked (non-ignored) file is carried over');
	ok(!fs.existsSync(path.join(ws.dir, 'ignored.log')), 'git-ignored files are NOT carried over');
	ok(ws.carried.includes('src/a.txt') && ws.carried.includes('untracked.txt'),
		`carried list names the files (got ${JSON.stringify(ws.carried)})`);
	eq(ws.skipped.length, 0, 'nothing was skipped');

	// The launch repo keeps its own uncommitted state untouched.
	eq(fs.readFileSync(path.join(repo, 'src', 'a.txt'), 'utf-8'), 'edited\n',
		'the launch repo still has its own edit');
	ok(git(repo, ['status', '--porcelain']).stdout.includes('src/a.txt'),
		'the launch repo still shows its own dirty state');

	// carryDirty: false starts from a clean HEAD.
	const clean = createAgentWorkspace(spec(repo, root, { carryDirty: false }));
	ok(!!clean, 'workspace created with carryDirty: false');
	if (clean) {
		eq(fs.readFileSync(path.join(clean.dir, 'src', 'a.txt'), 'utf-8'), 'one\n',
			'carryDirty: false starts from the committed content');
		ok(!fs.existsSync(path.join(clean.dir, 'untracked.txt')), 'carryDirty: false copies no untracked file');
	}
}

function testPatchExport(): void {
	console.log('\n[4] patch export reproduces the workspace change');

	const repo = makeRepo('patch');
	const root = tmpDir('patch-root');
	const ws = createAgentWorkspace(spec(repo, root));
	ok(!!ws, 'workspace created');
	if (!ws) return;

	// No change yet → no patch.
	eq(ws.patch(), undefined, 'a clean workspace exports no patch');

	fs.writeFileSync(path.join(ws.dir, 'src', 'a.txt'), 'patched\n');
	fs.writeFileSync(path.join(ws.dir, 'src', 'added.txt'), 'new file\n');
	const patchFile = ws.patch();
	ok(!!patchFile && fs.existsSync(patchFile), 'patch file written');
	if (!patchFile) return;
	ok(patchFile.startsWith(path.join(root, 'patches')), 'patch lands next to the workspaces (survives cleanup)');
	const diff = fs.readFileSync(patchFile, 'utf-8');
	ok(diff.includes('src/a.txt') && diff.includes('src/added.txt'),
		'the patch covers modified AND brand-new files');

	// Apply it to a fresh clone of the launch repo: the change must reproduce.
	const target = tmpDir('patch-target');
	spawnSync('git', ['clone', '--local', '--quiet', repo, target], { encoding: 'utf-8' });
	const apply = spawnSync('git', ['-C', target, 'apply', patchFile], { encoding: 'utf-8' });
	eq(apply.status, 0, `git apply succeeds (${(apply.stderr || '').trim()})`);
	eq(fs.readFileSync(path.join(target, 'src', 'a.txt'), 'utf-8'), 'patched\n', 'the patch applies the edit');
	eq(fs.readFileSync(path.join(target, 'src', 'added.txt'), 'utf-8'), 'new file\n', 'the patch adds the new file');

	// A run that COMMITS its work still yields the full patch (diff vs baseCommit).
	git(ws.dir, ['config', 'user.email', 'test@example.com']);
	git(ws.dir, ['config', 'user.name', 'Test']);
	git(ws.dir, ['add', '-A']);
	git(ws.dir, ['commit', '-q', '-m', 'work']);
	const committed = ws.patch();
	ok(!!committed, 'a committed change still exports a patch');
	if (committed) {
		ok(fs.readFileSync(committed, 'utf-8').includes('src/added.txt'),
			'the patch is taken against the base commit, not HEAD');
	}
}

function testOffAndNonGit(): void {
	console.log('\n[5] off / non-git fall back to running in place');

	const repo = makeRepo('off');
	const root = tmpDir('off-root');
	eq(createAgentWorkspace(spec(repo, root, { mode: 'off' })), undefined, 'mode off → no workspace');
	ok(!fs.existsSync(root) || fs.readdirSync(root).length === 0, 'mode off creates nothing on disk');

	const plain = tmpDir('plain');
	eq(isGitRepo(plain), false, 'a plain directory is not a git repo');
	eq(createAgentWorkspace(spec(plain, root)), undefined, 'a non-git dir → no workspace (run in place)');
	eq(isGitRepo(repo), true, 'a git repo is detected');
}

function testWorktreeAndKeep(): void {
	console.log('\n[6] worktree mode + keep/dispose');

	const repo = makeRepo('worktree');
	const root = tmpDir('worktree-root');
	const ws = createAgentWorkspace(spec(repo, root, { mode: 'worktree' }));
	ok(!!ws, 'worktree workspace created');
	if (ws) {
		eq(ws.mode, 'worktree', 'mode is worktree');
		ok(fs.existsSync(path.join(ws.dir, 'src', 'a.txt')), 'worktree has the repo files');
		fs.writeFileSync(path.join(ws.dir, 'src', 'a.txt'), 'wt\n');
		eq(fs.readFileSync(path.join(repo, 'src', 'a.txt'), 'utf-8'), 'one\n',
			'a worktree edit does not reach the launch repo');
		eq(git(repo, ['status', '--porcelain']).stdout.trim(), '', 'the launch repo stays clean');
		ws.dispose();
		ok(fs.existsSync(ws.dir), 'keep: true keeps the workspace after dispose');
	}

	const kept = createAgentWorkspace(spec(repo, root, { keep: false }));
	ok(!!kept, 'workspace created with keep: false');
	if (kept) {
		kept.dispose();
		ok(!fs.existsSync(kept.dir), 'keep: false removes the workspace on dispose');
	}
}

function testConfigParsing(): void {
	console.log('\n[7] config.yaml `workspace:` is parsed and resolved');

	const home = tmpDir('cfg-home');
	const cwd = tmpDir('cfg-cwd');
	fs.writeFileSync(path.join(home, 'config.yaml'), [
		'active_profile: x',
		'workspace:',
		'  enabled: true',
		'  mode: worktree',
		'  root_dir: /tmp/ws-root',
		'  carry_dirty: false',
		'  keep: false',
		'',
	].join('\n'));

	const prevHome = process.env.HOME;
	const prevOverride = process.env.AGENT_HOME;
	const prevCwd = process.cwd();
	process.env.HOME = home;
	process.env.AGENT_HOME = home;
	process.chdir(cwd);
	try {
		const resolved = loadConfig();
		eq(resolved.workspace.enabled, true, 'enabled parsed');
		eq(resolved.workspace.mode, 'worktree', 'mode parsed');
		eq(resolved.workspace.rootDir, '/tmp/ws-root', 'root_dir parsed');
		eq(resolved.workspace.carryDirty, false, 'carry_dirty parsed');
		eq(resolved.workspace.keep, false, 'keep parsed');
	} finally {
		process.chdir(prevCwd);
		if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
		if (prevOverride === undefined) delete process.env.AGENT_HOME; else process.env.AGENT_HOME = prevOverride;
	}

	// Defaults: on, clone, root outside the repo, carry dirty, keep.
	const home2 = tmpDir('cfg-home2');
	const cwd2 = tmpDir('cfg-cwd2');
	fs.writeFileSync(path.join(home2, 'config.yaml'), 'active_profile: x\n');
	process.env.HOME = home2;
	process.env.AGENT_HOME = home2;
	process.chdir(cwd2);
	try {
		const resolved = loadConfig();
		eq(resolved.workspace.enabled, true, 'workspace is ON by default');
		eq(resolved.workspace.mode, 'clone', 'default mode is clone');
		eq(resolved.workspace.carryDirty, true, 'carry_dirty defaults to true');
		eq(resolved.workspace.keep, true, 'keep defaults to true');
		ok(resolved.workspace.rootDir.startsWith(path.join(home2, '.agents', 'workspaces')),
			`default root is under ~/.agents/workspaces (got ${resolved.workspace.rootDir})`);
	} finally {
		process.chdir(prevCwd);
		if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
		if (prevOverride === undefined) delete process.env.AGENT_HOME; else process.env.AGENT_HOME = prevOverride;
	}
}

// ---------------------------------------------------------------------------

function main(): void {
	testRootAndNaming();
	testCloneIsolation();
	testDirtyCarry();
	testPatchExport();
	testOffAndNonGit();
	testWorktreeAndKeep();
	testConfigParsing();

	for (const dir of roots) {
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
	}

	console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILURES'}: ${passed} passed, ${failed} failed`);
	process.exit(failed === 0 ? 0 : 1);
}

main();
