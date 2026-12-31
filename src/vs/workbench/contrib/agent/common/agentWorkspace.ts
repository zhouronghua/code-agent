/*---------------------------------------------------------------------------------------------
 *  Per-run workspace isolation
 *
 *  "每次需要修改代码的时候，都是创建一个工作区目录，基于当前仓库 clone 一份到工作区，
 *   并在工作区做相关的修改、编译和测试，避免多个 agent 使用同一个目录时的相互影响"
 *
 *  Every run that may modify code gets its OWN workspace directory OUTSIDE the
 *  repository: the current repo is cloned into it and the agent's tools
 *  (read / write / edit / search / terminal) are rooted there. The repository
 *  the user launched the agent in is never written to, so several agents — or
 *  several runs — on the same repo cannot step on each other's working tree,
 *  index, build outputs or caches.
 *
 *  Why a clone and not "just work in the repo":
 *    - two agents editing the same file in the same working tree overwrite each
 *      other (the last writer wins and the other's diff is gone);
 *    - `git checkout` / `git stash` / `git commit` in one run moves HEAD and the
 *      index under the other run's feet;
 *    - build outputs (`build/`, `*.o`, `__pycache__`) are shared, so one run's
 *      compile can silently feed another run's test.
 *
 *  The clone is `git clone --local` (objects are hardlinked, so it is cheap)
 *  and keeps `.git`, so the agent can still `git diff` / `git commit` / push
 *  from inside the workspace. Uncommitted work in the base repo is carried over
 *  (tracked diff applied + non-ignored untracked files copied) so the agent
 *  starts from the state the user actually has on disk.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { spawnSync } from 'node:child_process';

export type WorkspaceMode = 'clone' | 'worktree' | 'off';

export interface IWorkspaceSpec {
	/** How the workspace is materialised. `off` disables the feature. */
	mode: WorkspaceMode;
	/** Repository the workspace is derived from (the dir the agent was launched in). */
	baseDir: string;
	/** Root directory that holds the per-run workspaces (outside the repo). */
	rootDir: string;
	/** Carry uncommitted tracked changes + non-ignored untracked files (default true). */
	carryDirty?: boolean;
	/** Keep the workspace after the run (default true — the user needs the result). */
	keep?: boolean;
	/** Directory names skipped by the copy fallback. */
	exclude?: string[];
}

export interface IAgentWorkspace {
	/** Absolute path of the workspace the agent works in. */
	readonly dir: string;
	/** Repository the workspace was cloned from. */
	readonly baseDir: string;
	readonly mode: 'clone' | 'worktree';
	/** Which strategy actually materialised the workspace (clone --local / --no-hardlinks / worktree / copy). */
	readonly detail: string;
	/** Commit the workspace started from (`git rev-parse HEAD`), if any. */
	readonly baseCommit?: string;
	/** Files carried over from the base repo's uncommitted state. */
	readonly carried: string[];
	/** Things that could NOT be carried over (reported, never silently dropped). */
	readonly skipped: string[];
	readonly createdAt: string;
	/** Export the workspace diff as a patch file; returns its path (or undefined). */
	patch(): string | undefined;
	/** Remove the workspace (only when `keep: false`). */
	dispose(): void;
}

/** Scratch dirs the harness may create inside a workspace; never part of a patch. */
export const WORKSPACE_SCRATCH_DIRS = ['.agent-home', '.tmp', '.cache'];

/** Untracked files larger than this are not carried over (build artifacts). */
const MAX_CARRY_BYTES = 5 * 1024 * 1024;

/**
 * Default root for the per-run workspaces.
 *
 * Deliberately OUTSIDE the repository: a `.workspace/` inside the repo would
 * pollute the main working tree (untracked files, search/build scans) and is
 * exactly the "agents affect each other in the current repo" problem this is
 * meant to prevent. Keyed by the repo's absolute path so two repos with the
 * same basename never share a root.
 */
export function defaultWorkspaceRoot(cwd: string): string {
	const abs = nodePath.resolve(cwd);
	const base = nodePath.basename(abs) || 'repo';
	const hash = crypto.createHash('sha1').update(abs).digest('hex').slice(0, 8);
	return nodePath.join(os.homedir(), '.agents', 'workspaces', `${base}-${hash}`);
}

/** True when `dir` is inside a git working tree. */
export function isGitRepo(dir: string): boolean {
	const res = spawnSync('git', ['-C', dir, 'rev-parse', '--git-dir'], { encoding: 'utf-8' });
	return res.status === 0;
}

/** `20261231-101500-a1b2c3` — sortable, unique per run (two agents never collide). */
export function workspaceDirName(now: Date = new Date()): string {
	const p = (n: number, w = 2) => String(n).padStart(w, '0');
	const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`
		+ `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
	return `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function git(cwd: string, args: string[], input?: string): { status: number; stdout: string; stderr: string } {
	const res = spawnSync('git', ['-C', cwd, ...args], {
		encoding: 'utf-8',
		input,
		maxBuffer: 128 * 1024 * 1024,
	});
	return { status: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function headCommit(dir: string): string | undefined {
	const res = git(dir, ['rev-parse', 'HEAD']);
	if (res.status !== 0) return undefined;
	const sha = res.stdout.trim();
	return /^[0-9a-f]{7,}$/i.test(sha) ? sha : undefined;
}

/**
 * Create the per-run workspace.
 *
 * Returns `undefined` when the feature is off or the base directory is not a
 * git repository (nothing to clone — the caller then runs in place and says so).
 */
export function createAgentWorkspace(spec: IWorkspaceSpec): IAgentWorkspace | undefined {
	if (spec.mode === 'off') return undefined;
	const baseDir = nodePath.resolve(spec.baseDir);
	if (!isGitRepo(baseDir)) return undefined;

	const rootDir = nodePath.resolve(spec.rootDir);
	fs.mkdirSync(rootDir, { recursive: true });
	const dir = nodePath.join(rootDir, workspaceDirName());
	const createdAt = new Date().toISOString();

	let mode: 'clone' | 'worktree' = spec.mode === 'worktree' ? 'worktree' : 'clone';
	let detail: string = mode;
	if (mode === 'clone') {
		// `--local` hardlinks the object files: instant, but it FAILS with
		// "Invalid cross-device link" when the workspace root is on another
		// filesystem than the repo (the common case: repo under /work, root under
		// ~/.agents). Then fall back to a real copy of the objects
		// (`--no-hardlinks`), which is still a fully independent clone.
		const local = spawnSync('git', ['clone', '--local', '--quiet', baseDir, dir], { encoding: 'utf-8' });
		if (local.status === 0) {
			detail = 'clone --local';
		} else {
			const full = spawnSync('git', ['clone', '--no-hardlinks', '--quiet', baseDir, dir], { encoding: 'utf-8' });
			if (full.status === 0) {
				detail = 'clone --no-hardlinks';
			} else {
				// Fall back to a worktree (shares the object store), then to a copy.
				mode = 'worktree';
				detail = 'worktree';
			}
		}
	}
	if (mode === 'worktree') {
		const res = git(baseDir, ['worktree', 'add', '--detach', dir, 'HEAD']);
		if (res.status !== 0) {
			// Last resort: copy the tree (keeps `.git` so diff/commit still work).
			copyTree(baseDir, dir, rootDir, spec.exclude);
			mode = 'clone';
			detail = 'copy';
		}
	}

	const carried: string[] = [];
	const skipped: string[] = [];
	if (spec.carryDirty !== false) {
		carryDirtyState(baseDir, dir, rootDir, carried, skipped);
	}

	const baseCommit = headCommit(dir);
	const keep = spec.keep !== false;

	return {
		dir,
		baseDir,
		mode,
		detail,
		baseCommit,
		carried,
		skipped,
		createdAt,
		patch: () => exportWorkspacePatch(dir, rootDir, baseCommit),
		dispose: () => {
			if (keep) return;
			if (mode === 'worktree') {
				git(baseDir, ['worktree', 'remove', '--force', dir]);
			}
			try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
		},
	};
}

/** Copy the base tree (fallback when neither clone nor worktree works). */
function copyTree(baseDir: string, dir: string, rootDir: string, exclude?: string[]): void {
	const skip = new Set(exclude || ['node_modules']);
	fs.mkdirSync(dir, { recursive: true });
	fs.cpSync(baseDir, dir, {
		recursive: true,
		filter: (src) => {
			const abs = nodePath.resolve(src);
			if (abs === rootDir || abs.startsWith(rootDir + nodePath.sep)) return false;
			return !skip.has(nodePath.basename(abs));
		},
	});
}

/**
 * Carry the base repo's uncommitted state into the workspace.
 *
 * Without this the agent would start from a clean HEAD and silently lose the
 * user's in-progress edits — the clone only contains committed objects. The
 * tracked diff (staged + unstaged) is applied as a patch; untracked files that
 * git does not ignore are copied. Anything that cannot be carried is recorded
 * in `skipped` so the caller can report it instead of pretending it worked.
 */
function carryDirtyState(
	baseDir: string,
	dir: string,
	rootDir: string,
	carried: string[],
	skipped: string[],
): void {
	const baseCommit = headCommit(baseDir);
	if (baseCommit) {
		const diff = git(baseDir, ['diff', 'HEAD', '--binary']);
		if (diff.status === 0 && diff.stdout.trim()) {
			const names = git(baseDir, ['diff', '--name-only', 'HEAD']).stdout
				.split('\n').map(s => s.trim()).filter(Boolean);
			const apply = git(dir, ['apply', '--binary', '--whitespace=nowarn', '-'], diff.stdout);
			if (apply.status === 0) {
				carried.push(...names);
			} else {
				const why = (apply.stderr || apply.stdout || '').trim().split('\n')[0] || `git apply exited ${apply.status}`;
				skipped.push(`tracked changes (${why})`);
			}
		}
	}

	const others = git(baseDir, ['ls-files', '--others', '--exclude-standard', '-z']);
	if (others.status !== 0) return;
	for (const rel of others.stdout.split('\0').filter(Boolean)) {
		const src = nodePath.resolve(baseDir, rel);
		// Never copy the workspace root into itself.
		if (src === rootDir || src.startsWith(rootDir + nodePath.sep)) continue;
		let st: fs.Stats;
		try { st = fs.statSync(src); } catch { continue; }
		if (!st.isFile()) continue;
		if (st.size > MAX_CARRY_BYTES) {
			skipped.push(`${rel} (${st.size} bytes > ${MAX_CARRY_BYTES} cap)`);
			continue;
		}
		const dest = nodePath.join(dir, rel);
		try {
			fs.mkdirSync(nodePath.dirname(dest), { recursive: true });
			fs.copyFileSync(src, dest);
			carried.push(rel);
		} catch (e) {
			skipped.push(`${rel} (${(e as Error).message})`);
		}
	}
}

/**
 * Export the workspace diff as a patch file.
 *
 * Diffed against the commit the workspace started from, so a run that COMMITS
 * its work (or creates a branch) still yields the full change — `git diff HEAD`
 * would be empty in that case. Everything is staged first so brand-new files
 * show up too. The patch lands next to the workspaces
 * (`<rootDir>/patches/<workspace>.patch`) so it survives workspace cleanup.
 */
export function exportWorkspacePatch(dir: string, rootDir: string, baseCommit?: string): string | undefined {
	if (!baseCommit) return undefined;
	// No shell here: the pathspec magic must NOT be quoted (quotes would become
	// part of the pathspec and `git add` would fail with "did not match any files").
	const excludes = WORKSPACE_SCRATCH_DIRS.map(d => `:(exclude)${d}`);
	git(dir, ['add', '-A', '--', '.', ...excludes]);
	const res = git(dir, ['diff', '--cached', baseCommit, '--', '.', ...excludes]);
	const diff = res.stdout.trim();
	if (!diff) return undefined;
	const patchDir = nodePath.join(rootDir, 'patches');
	fs.mkdirSync(patchDir, { recursive: true });
	const file = nodePath.join(patchDir, `${nodePath.basename(dir)}.patch`);
	fs.writeFileSync(file, diff.endsWith('\n') ? diff : `${diff}\n`, 'utf-8');
	return file;
}
