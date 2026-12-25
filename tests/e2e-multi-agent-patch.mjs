#!/usr/bin/env node
/**
 * End-to-end verification of the multi-agent finalize + session contract.
 *
 * Three regressions this locks down:
 *
 *   A. "APPROVED but no patch": a work item with `target: none` (the default for
 *      CLI prompts) used to finalize with "no external action", so the TUI said
 *      APPROVED while the change only existed inside the throwaway worktree.
 *      Finalize must now export `<isolationRoot>/patches/<workId>.patch` and
 *      report it.
 *   B. An approved work with NO workspace change must NOT be reported as
 *      approved — that is the same symptom from the other side.
 *   C. The run owns a session: its id is printed (start + exit) and
 *      `--session <id>` resumes it (approved works are skipped).
 *
 *  Run: node tests/e2e-multi-agent-patch.mjs [path/to/build/agent-cli.js]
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

/** Mock LLM: work → write_file + summary, review → +1, finalize → done. */
function startMock({ edit, vote = 1 }) {
	const server = http.createServer((req, res) => {
		let raw = '';
		req.on('data', c => { raw += c; });
		req.on('end', () => {
			let body = {};
			try { body = JSON.parse(raw); } catch { /* ignore */ }
			const messages = body.messages || [];
			const last = messages[messages.length - 1] || {};
			const prompt = messages.filter(m => m.role === 'user').map(m => String(m.content || '')).join('\n');
			const reply = (message) => {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({
					id: 'chatcmpl-mock', object: 'chat.completion', created: 0, model: 'mock',
					choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
					usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
				}));
			};
			if (prompt.includes('## Finalize')) {
				reply({ role: 'assistant', content: 'Finalized. Changed foo.txt and verified it.' });
				return;
			}
			if (prompt.includes('VOTE:')) {
				reply({
					role: 'assistant',
					content: vote > 0
						? 'VOTE: +1\nReason: the change is correct and verified.'
						: 'VOTE: -1\nReason: the change is not verified yet.',
				});
				return;
			}
			// Work prompt: edit once, then summarize.
			if (last.role === 'tool') {
				reply({ role: 'assistant', content: 'Changed foo.txt to the fixed content and verified it.' });
				return;
			}
			if (edit) {
				const m = /Your isolated workspace: (.+)/.exec(prompt);
				const ws = m ? m[1].trim() : process.cwd();
				reply({
					role: 'assistant',
					content: '',
					tool_calls: [{
						id: 'call_1',
						type: 'function',
						function: {
							name: 'write_file',
							arguments: JSON.stringify({ path: path.join(ws, 'foo.txt'), content: 'fixed\n' }),
						},
					}],
				});
				return;
			}
			reply({ role: 'assistant', content: 'Nothing to change; looks fine already.' });
		});
	});
	return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function makeRepo() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-patch-'));
	fs.writeFileSync(path.join(dir, 'foo.txt'), 'broken\n');
	const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf-8' });
	git('init', '-q');
	git('config', 'user.email', 'test@example.com');
	git('config', 'user.name', 'test');
	git('add', '-A');
	git('commit', '-q', '-m', 'init');
	return dir;
}

function runCli({ repo, port, home, args }) {
	const env = {
		...process.env,
		LLM_PROVIDER: 'openai',
		LLM_MODEL: 'mock-model',
		OPENAI_API_KEY: 'mock-key',
		LLM_API_BASE: `http://127.0.0.1:${port}/v1`,
		AGENT_HOME: home,
		HOME: home,
		NO_COLOR: '1',
		LANG: 'C.UTF-8',
	};
	return new Promise(resolve => {
		const child = spawn(process.execPath, [CLI, '--memory', 'off', '--tracing', 'off', ...args], {
			cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'],
		});
		let out = '';
		child.stdout.on('data', d => { out += d; });
		child.stderr.on('data', d => { out += d; });
		child.on('exit', code => resolve({ code, out: out.replace(/\x1b\[[0-9;]*m/g, '') }));
	});
}

function makeHome() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-patch-home-'));
	fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
	fs.mkdirSync(path.join(home, 'tasks'), { recursive: true });
	fs.writeFileSync(path.join(home, 'config.yaml'), [
		'agent:',
		'  max_steps: 6',
		'  temperature: 0',
		'  task_timeout: 120000',
		'memory:',
		'  enabled: false',
		'tracing:',
		'  enabled: false',
		'',
	].join('\n'));
	return home;
}

async function main() {
	// ---- A: approved work exports a real patch + prints the session id ----
	console.log('\n[A] approved work exports a real patch file');
	{
		const repo = makeRepo();
		const home = makeHome();
		const iso = path.join(repo, '..', `ma-iso-${Date.now()}`);
		const server = await startMock({ edit: true });
		const port = server.address().port;
		const r = await runCli({ repo, port, home, args: ['--no-tui', '--isolation-root', iso, 'fix foo'] });
		server.close();

		ok(r.code === 0, `exit code 0 (got ${r.code})`);
		const sid = /\[SESSION\][^\n]*?(session_\d+_[a-z0-9]+)/.exec(r.out)?.[1];
		ok(!!sid, `session id printed (${sid || 'none'})`);
		const patchFile = path.join(iso, 'patches', 'work-1.patch');
		ok(fs.existsSync(patchFile), `patch file written: ${patchFile}`);
		if (fs.existsSync(patchFile)) {
			const patch = fs.readFileSync(patchFile, 'utf-8');
			ok(patch.includes('+fixed'), 'patch contains the new content');
			ok(patch.includes('foo.txt'), 'patch names the changed file');
			ok(!patch.includes('.agent-home'), 'patch excludes the isolation scratch dirs');
		}
		ok(r.out.includes(patchFile), 'the patch path is reported in the result');
		ok(/APPROVED work-1/.test(r.out), 'work-1 is approved');

		// Session persisted with the multi-agent state.
		const sessionFile = path.join(home, 'sessions', `${sid}.json`);
		ok(fs.existsSync(sessionFile), 'session file saved');
		if (fs.existsSync(sessionFile)) {
			const s = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'));
			ok(s.multiAgent?.works?.[0]?.status === 'approved', 'session records work-1 as approved');
			ok(s.multiAgent?.works?.[0]?.patchFile === patchFile, 'session records the patch file');
		}

		// ---- C: `--session <id>` resumes (nothing left to do) ----
		console.log('\n[C] --session <id> resumes the run');
		const server2 = await startMock({ edit: true });
		const r2 = await runCli({
			repo, port: server2.address().port, home,
			args: ['--no-tui', '--isolation-root', iso, '--session', sid],
		});
		server2.close();
		ok(r2.code === 0, `resume exit code 0 (got ${r2.code})`);
		ok(r2.out.includes('Resumed multi-agent session'), 'resume reports the resumed session');
		ok(r2.out.includes('nothing left to do'), 'approved works are not re-run');
	}

	// ---- B: an approved work with no change is NOT approved ----
	console.log('\n[B] no workspace change → not approved (no silent APPROVED)');
	{
		const repo = makeRepo();
		const home = makeHome();
		const iso = path.join(repo, '..', `ma-iso-noedit-${Date.now()}`);
		const server = await startMock({ edit: false });
		const r = await runCli({ repo, port: server.address().port, home, args: ['--no-tui', '--isolation-root', iso, 'fix foo'] });
		server.close();
		ok(r.code === 1, `exit code 1 when nothing was delivered (got ${r.code})`);
		ok(r.out.includes('nothing to patch'), 'the missing patch is reported');
		ok(!/APPROVED work-1/.test(r.out), 'work-1 is not reported as approved');
	}

	// ---- D: a rejected work is re-queued on resume ----
	console.log('\n[D] --session <id> re-runs a work that was not approved');
	{
		const repo = makeRepo();
		const home = makeHome();
		const iso = path.join(repo, '..', `ma-iso-reject-${Date.now()}`);
		const server = await startMock({ edit: true, vote: -1 });
		const r = await runCli({ repo, port: server.address().port, home, args: ['--no-tui', '--isolation-root', iso, 'fix foo'] });
		server.close();
		ok(r.code === 1, `rejected run exits 1 (got ${r.code})`);
		const sid = /\[SESSION\][^\n]*?(session_\d+_[a-z0-9]+)/.exec(r.out)?.[1];
		ok(!!sid, `session id printed on a rejected run (${sid || 'none'})`);
		const sessionFile = path.join(home, 'sessions', `${sid}.json`);
		const s = fs.existsSync(sessionFile) ? JSON.parse(fs.readFileSync(sessionFile, 'utf-8')) : {};
		ok(s.multiAgent?.works?.[0]?.status === 'rejected', 'session records work-1 as rejected');

		const server2 = await startMock({ edit: true, vote: 1 });
		const r2 = await runCli({
			repo, port: server2.address().port, home,
			args: ['--no-tui', '--isolation-root', iso, '--session', sid],
		});
		server2.close();
		ok(r2.code === 0, `resumed run exits 0 (got ${r2.code})`);
		ok(r2.out.includes('Resumed multi-agent session'), 'resume reports the resumed session');
		ok(/APPROVED work-1/.test(r2.out), 'the pending work is re-run and approved');
		ok(fs.existsSync(path.join(iso, 'patches', 'work-1.patch')), 'the resumed run exports the patch');
	}

	console.log('');
	if (failed > 0) {
		console.log(`FAILED (${failed})`);
		process.exit(1);
	}
	console.log('ALL PASS');
}

main().catch(err => { console.error(err); process.exit(1); });
