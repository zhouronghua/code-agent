#!/usr/bin/env node
/**
 * Install-level verification of `--batch` exit behaviour on the PACKAGED bundle.
 *
 * Three properties, all of which were broken by `process.exit()` right after
 * `teardownLog()`:
 *
 *   A. `--batch-log` keeps the END of the run. The tee log is an async
 *      WriteStream; `stream.end()` was fire-and-forget and `process.exit()`
 *      killed the process before the buffer flushed. Reproduced on the output
 *      shape below: 2 of 202 lines survived. The line that gets lost first is
 *      the last one — `[BATCH] SUCCESS`, the only line a parent job greps for.
 *   B. The exit code still tells success from failure (0 / 1), because the
 *      drain must not swallow the status.
 *   C. The process still EXITS (no hang) — draining the event loop is only
 *      acceptable with a backstop, since a stray timer would otherwise keep the
 *      CLI alive forever.
 *
 *  Run: node tests/e2e-batch-exit.mjs [path/to/build/agent-cli.js]
 */
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build', 'agent-cli.js'));
const TASK = 'summarize the repository in detail';

let failed = 0;
const ok = (cond, msg) => {
	console.log(`${cond ? '  PASS' : '  FAIL'}: ${msg}`);
	if (!cond) failed++;
};

/** A long answer, so the run ends with a burst of output (the truncation case). */
const LONG_ANSWER = [
	'## Summary',
	...Array.from({ length: 300 }, (_, i) => `- item ${i}: a line of the final answer that must reach the log`),
	'END-OF-FINAL-ANSWER',
].join('\n');

/** Run the packaged CLI once against a mock OpenAI-compatible endpoint. */
async function runBatch({ mode, work: reuseWork, extraArgs = [] }) {
	const requests = [];
	const server = http.createServer((req, res) => {
		let raw = '';
		req.on('data', c => { raw += c; });
		req.on('end', () => {
			requests.push({ messages: -1, model: 'unparsed', bytes: raw.length });
			try {
				const parsed = JSON.parse(raw);
				requests[requests.length - 1] = { messages: (parsed.messages || []).length, model: parsed.model };
			} catch { /* not JSON: keep the diagnostic entry */ }
			if (mode === 'fail') {
				res.writeHead(400, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: { message: 'invalid request', type: 'invalid_request_error' } }));
				return;
			}
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({
				choices: [{ message: { role: 'assistant', content: LONG_ANSWER }, finish_reason: 'stop' }],
				usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
			}));
		});
	});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	const port = server.address().port;

	const work = reuseWork || fs.mkdtempSync(path.join(os.tmpdir(), 'batch-exit-'));
	const home = path.join(work, 'home');
	fs.mkdirSync(home, { recursive: true });
	{
		// Always (re)write the config: the mock listens on a NEW port per run, so a
		// resumed run must be pointed at the server that is actually alive.
		fs.writeFileSync(path.join(work, 'config.yaml'), [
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
	}

	const logFile = path.join(work, 'batch.log');
	const resultFile = path.join(work, 'batch-result.json');
	const env = { ...process.env, AGENT_HOME: home, NO_COLOR: '1', LANG: 'C.UTF-8' };
	for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'LLM_PROVIDER', 'LLM_MODEL', 'LLM_API_BASE', 'AGENT_PROFILE']) {
		delete env[key];
	}

	const started = Date.now();
	const child = spawn(process.execPath, [
		CLI,
		'--profile', 'mock-openai',
		'--batch', TASK,
		'--batch-log', logFile,
		'--batch-result', resultFile,
		'--cwd', work,
		'--memory', 'off',
		...extraArgs,
	], { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });

	let out = '';
	child.stdout.on('data', d => { out += d; });
	child.stderr.on('data', d => { out += d; });

	const code = await new Promise(resolve => {
		const killer = setTimeout(() => {
			// C: a run that never exits is a failure of its own.
			child.kill('SIGKILL');
			resolve('timeout');
		}, 60000);
		child.on('close', c => { clearTimeout(killer); resolve(c); });
	});
	const elapsedMs = Date.now() - started;

	await new Promise(r => server.close(r));
	const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf-8') : '';
	const result = fs.existsSync(resultFile) ? JSON.parse(fs.readFileSync(resultFile, 'utf-8')) : null;
	if (!reuseWork) fs.rmSync(work, { recursive: true, force: true });
	return { code, out, log, result, elapsedMs, work, home, requests };
}

const lastLine = text => text.trimEnd().split('\n').pop() || '';
/** Strip ANSI so the comparison is about content, not color. */
const stripAnsi = text => text.replace(/\x1b\[[0-9;]*m/g, '');

// --- A: a successful batch run ---------------------------------------------
console.log('\n[A] --batch SUCCESS keeps the whole log and exits 0');
{
	const { code, out, log, result, elapsedMs } = await runBatch({ mode: 'ok' });
	if (code !== 0) {
		// Dump both streams when a scenario fails: the whole point of this test is
		// the difference between them, so a failure report without both is useless.
		console.log('---- stdout ----\n' + out + '\n---- log ----\n' + log);
	}
	console.log(`  cli exit=${code} stdout lines=${out.split('\n').length} log lines=${log.split('\n').length} ${elapsedMs}ms`);

	ok(code === 0, `the batch run exits 0 (got ${code})`);
	ok(!!result, 'the JSON summary was written');
	ok(result?.status === 'completed', `the summary reports "completed" (got ${result?.status})`);
	ok(log.length > 0, 'the batch log is not empty');
	ok(log.includes('END-OF-FINAL-ANSWER'), 'the FINAL answer body reached the log (not just the head)');
	ok(/\[BATCH\]\s*SUCCESS/.test(stripAnsi(lastLine(log))),
		`the log's LAST line is the [BATCH] SUCCESS summary (got ${JSON.stringify(lastLine(log).slice(0, 80))})`);
	ok(stripAnsi(lastLine(log)) === stripAnsi(lastLine(out)),
		'the log tail matches the stdout tail exactly (nothing was dropped or duplicated)');
	ok(elapsedMs < 45000, `the process exited promptly instead of hanging on a pending timer (${elapsedMs}ms)`);
}

// --- B: a failing batch run ------------------------------------------------
console.log('\n[B] --batch FAILED keeps the whole log and exits 1');
{
	const { code, out, log, result } = await runBatch({ mode: 'fail' });
	if (code !== 0) {
		// Dump both streams when a scenario fails: the whole point of this test is
		// the difference between them, so a failure report without both is useless.
		console.log('---- stdout ----\n' + out + '\n---- log ----\n' + log);
	}
	console.log(`  cli exit=${code} stdout lines=${out.split('\n').length} log lines=${log.split('\n').length}`);

	ok(code === 1, `a failed task exits 1 (got ${code})`);
	ok(result?.status === 'failed', `the summary reports "failed" (got ${result?.status})`);
	ok(/\[BATCH\]\s*FAILED/.test(stripAnsi(lastLine(log))),
		`the log's LAST line is the [BATCH] FAILED summary (got ${JSON.stringify(lastLine(log).slice(0, 80))})`);
	ok(stripAnsi(lastLine(log)) === stripAnsi(lastLine(out)), 'the failing run also flushes its log completely');
}

// --- C: a batch run leaves a RESUMABLE session ------------------------------
// Background runs used to persist only a task log: the context was never
// written to ~/.agents/sessions, so `--resume` had nothing to find and there was
// no way to continue a finished cron run with a follow-up prompt.
console.log('\n[C] --batch saves a session, and --batch --session <id> continues it');
{
	const first = await runBatch({ mode: 'ok', work: fs.mkdtempSync(path.join(os.tmpdir(), 'batch-session-')) });
	const sessDir = path.join(first.home, 'sessions');
	const files = fs.existsSync(sessDir) ? fs.readdirSync(sessDir).filter(f => f.startsWith('session_')) : [];
	console.log(`  sessions saved=${files.length} sessionId=${first.result?.sessionId || '(none)'}`);

	ok(files.length >= 1, `the batch run persisted a session file (found ${files.length})`);
	ok(!!first.result?.sessionId, 'the JSON summary reports the session id to resume from');
	ok(first.out.includes(first.result?.sessionId || '\u0000'),
		'the session id is printed, so a cron log is enough to find it later');

	const sid = first.result?.sessionId;
	const before = first.requests.length ? first.requests[first.requests.length - 1].messages : 0;

	// Continue the SAME session with a new prompt, in the same cwd + agent home.
	const second = await runBatch({ mode: 'ok', work: first.work, extraArgs: ['--session', sid, '继续上一步'] });
	const resumed = second.requests.length ? second.requests[0].messages : 0;
	console.log(`  resume run: exit=${second.code} messages before=${before} after=${resumed}`);

	ok(second.code === 0, `the resumed run exits 0 (got ${second.code})`);
	ok(resumed > before, `the resumed run carried the earlier context into the new prompt (${before} -> ${resumed} messages)`);
	ok(second.result?.sessionId === sid, 'the follow-up UPDATES that session instead of creating another one');

	const sessionFiles = fs.existsSync(sessDir) ? fs.readdirSync(sessDir).filter(f => f.startsWith('session_')) : [];
	ok(sessionFiles.length === files.length, 'no duplicate session file was created by the follow-up');

	// Bare `--resume` (no id) must mean "this directory's latest session" in batch too.
	const third = await runBatch({ mode: 'ok', work: first.work, extraArgs: ['--resume', '再继续一步'] });
	const thirdMessages = third.requests.length ? third.requests[0].messages : 0;
	console.log(`  --resume run: exit=${third.code} messages=${thirdMessages} sessionId=${third.result?.sessionId}`);
	ok(third.code === 0, `--batch --resume exits 0 (got ${third.code})`);
	ok(thirdMessages > resumed, `--batch --resume carried the context too (${resumed} -> ${thirdMessages} messages)`);

	fs.rmSync(first.work, { recursive: true, force: true });
}

console.log(failed === 0 ? '\nE2E PASSED' : '\nE2E FAILED');
process.exit(failed === 0 ? 0 : 1);
