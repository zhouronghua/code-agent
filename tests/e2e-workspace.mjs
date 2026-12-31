#!/usr/bin/env node
/**
 * Install-level verification of the per-run workspace on the PACKAGED bundle.
 *
 * "每次需要修改代码的时候，都是创建一个工作区目录，基于当前仓库 clone 一份到工作区，
 *  并在工作区做相关的修改、编译和测试，避免多个 agent 使用同一个目录时的相互影响"
 *
 * What this pins, end to end (real CLI, mock OpenAI endpoint, real git repo):
 *
 *   A. a run in a git repo creates a workspace OUTSIDE the repo and says so
 *   B. the agent's write_file lands in the WORKSPACE, not in the launch repo
 *   C. the launch repo stays clean (`git status --porcelain` empty, file unchanged)
 *   D. the exported patch applies to a fresh clone and reproduces the change
 *   E. `--no-workspace` restores the old in-place behaviour
 *
 *  Run: node tests/e2e-workspace.mjs [path/to/build/agent-cli.js]
 */
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build', 'agent-cli.js'));

let failed = 0;
const ok = (cond, msg) => {
	console.log(`${cond ? '  PASS' : '  FAIL'}: ${msg}`);
	if (!cond) failed++;
};

const git = (cwd, args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' });

/** A throwaway git repo with one committed file. */
function makeRepo() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-e2e-repo-'));
	git(dir, ['init', '-q']);
	git(dir, ['config', 'user.email', 'test@example.com']);
	git(dir, ['config', 'user.name', 'Test']);
	fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'src', 'a.txt'), 'one\n');
	// The mock config the harness writes into the repo must not count as dirt.
	fs.writeFileSync(path.join(dir, '.gitignore'), 'config.yaml\n');
	git(dir, ['add', '-A']);
	git(dir, ['commit', '-q', '-m', 'init']);
	return dir;
}

/**
 * Mock OpenAI endpoint: first call asks for a `write_file` tool call, the second
 * returns a final answer. `write_file` is the smallest tool that proves WHERE
 * the agent's edits land.
 */
let mockCalls = 0;
async function startMock() {
	let calls = 0;
	const server = http.createServer((req, res) => {
		let raw = '';
		req.on('data', c => { raw += c; });
		req.on('end', () => {
			calls++;
			mockCalls++;
			res.writeHead(200, { 'Content-Type': 'application/json' });
			if (mockCalls === 1) {
				res.end(JSON.stringify({
					choices: [{
						message: {
							role: 'assistant',
							content: '',
							tool_calls: [{
								id: 'call_1',
								type: 'function',
								function: {
									name: 'write_file',
									arguments: JSON.stringify({ path: 'src/a.txt', content: 'two\n' }),
								},
							}],
						},
						finish_reason: 'tool_calls',
					}],
					usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
				}));
				return;
			}
			res.end(JSON.stringify({
				choices: [{ message: { role: 'assistant', content: 'DONE' }, finish_reason: 'stop' }],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
			}));
		});
	});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	return { server, port: server.address().port };
}

async function runCli({ repo, port, extraArgs = [] }) {
	mockCalls = 0;
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-e2e-home-'));
	fs.writeFileSync(path.join(repo, 'config.yaml'), [
		'active_profile: mock-openai',
		'agent:',
		'  max_steps: 6',
		'  max_context_tokens: 190000',
		'  temperature: 0',
		'  step_timeout: 60000',
		'  task_timeout: 120000',
		'skills: []',
		'rules: []',
		'profiles:',
		'  mock-openai:',
		'    provider: openai',
		'    model: mock-model',
		'    api_key: test-key',
		'    api_base: http://127.0.0.1:' + port + '/v1',
		'',
	].join('\n'));
	const env = { ...process.env, AGENT_HOME: home, NO_COLOR: '1', LANG: 'C.UTF-8' };
	for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'LLM_PROVIDER', 'LLM_MODEL', 'LLM_API_BASE', 'AGENT_PROFILE']) {
		delete env[key];
	}
	const child = spawn(process.execPath, [
		CLI, '--profile', 'mock-openai', '--batch', 'change src/a.txt to two',
		'--cwd', repo, '--memory', 'off', ...extraArgs,
	], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
	let out = '';
	child.stdout.on('data', d => { out += d; });
	child.stderr.on('data', d => { out += d; });
	const code = await new Promise(resolve => {
		const killer = setTimeout(() => { child.kill('SIGKILL'); resolve('timeout'); }, 90000);
		child.on('close', c => { clearTimeout(killer); resolve(c); });
	});
	fs.rmSync(home, { recursive: true, force: true });
	return { code, out: out.replace(/\x1b\[[0-9;]*m/g, '') };
}

const { server, port } = await startMock();

// ---- A/B/C/D: default run gets a workspace ----
console.log('\n[1] default run: clone into a workspace, edit there, export a patch');
const repo = makeRepo();
const run = await runCli({ repo, port });
ok(run.code === 0, `run exits 0 (got ${run.code})`);
ok(/\[WORKSPACE\] batch: clone/.test(run.out), 'the run reports the workspace clone');
const dirMatch = run.out.match(/dir:\s+(\S+)/);
const wsDir = dirMatch ? dirMatch[1] : '';
ok(!!wsDir && fs.existsSync(wsDir), `workspace dir exists (${wsDir})`);
ok(wsDir && !wsDir.startsWith(repo + path.sep), 'the workspace is OUTSIDE the launch repo');
ok(wsDir && fs.readFileSync(path.join(wsDir, 'src', 'a.txt'), 'utf-8') === 'two\n',
	'the agent\'s write_file landed in the WORKSPACE');
ok(fs.readFileSync(path.join(repo, 'src', 'a.txt'), 'utf-8') === 'one\n',
	'the launch repo file is UNCHANGED');
ok(git(repo, ['status', '--porcelain']).stdout.trim() === '',
	'the launch repo working tree is clean (no untracked workspace, no edit)');

const patchMatch = run.out.match(/Patch:\s+(\S+)/);
const patchFile = patchMatch ? patchMatch[1] : '';
ok(!!patchFile && fs.existsSync(patchFile), `patch exported (${patchFile})`);
if (patchFile) {
	const target = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-e2e-target-'));
	spawnSync('git', ['clone', '--local', '--quiet', repo, target], { encoding: 'utf-8' });
	const apply = spawnSync('git', ['-C', target, 'apply', patchFile], { encoding: 'utf-8' });
	ok(apply.status === 0, `the patch applies to a fresh clone (${(apply.stderr || '').trim()})`);
	ok(fs.readFileSync(path.join(target, 'src', 'a.txt'), 'utf-8') === 'two\n',
		'the applied patch reproduces the change');
	fs.rmSync(target, { recursive: true, force: true });
}

// ---- E: --no-workspace restores in-place behaviour ----
console.log('\n[2] --no-workspace: run in place (old behaviour)');
const repo2 = makeRepo();
const inPlace = await runCli({ repo: repo2, port, extraArgs: ['--no-workspace'] });
ok(inPlace.code === 0, `run exits 0 (got ${inPlace.code})`);
ok(/\[WORKSPACE\] off/.test(inPlace.out), 'the run says the workspace is off');
ok(fs.readFileSync(path.join(repo2, 'src', 'a.txt'), 'utf-8') === 'two\n',
	'with --no-workspace the edit lands in the launch repo');

await new Promise(r => server.close(r));
for (const d of [repo, repo2]) {
	try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
}
if (wsDir) { try { fs.rmSync(path.dirname(wsDir), { recursive: true, force: true }); } catch { /* best effort */ } }

console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILURES'}: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
