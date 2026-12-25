#!/usr/bin/env python3
"""
PTY + mock-LLM verification that a real CLI run no longer loops forever.

Two scenarios, matching the two loops found in ~/.agents/tasks:

  A. VERIFICATION PING-PONG — alternate "answer text" and "re-run the same
     command". Before the fix the verification budget was re-armed by every tool
     call, so this ran to maxSteps (observed: 2109 rounds / 4723 steps / 8.28 h).
     Now the budget is only refreshed by a step that did something NEW.

  B. IDENTICAL REPEATED ACTION — always call the same tool with the same args,
     always getting the same output. Verification never applies here (the model
     never produces a text-only answer), so this is the stagnation guard's job.
     Before the fix it ran to maxSteps (observed: 451x / 308x / 98x repeats).
"""
import json
import os
import pty
import re
import select
import shutil
import socket
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_STEPS = 300
VERIFY_CMD = 'echo "pipeline_rc=0 verify: OK dirty=0"'
MODE = {'value': 'pingpong'}
REQUESTS = []
LOCK = threading.Lock()


def free_port():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); p = s.getsockname()[1]; s.close(); return p


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *a):
        pass

    def do_POST(self):
        n = int(self.headers.get('Content-Length', 0))
        try:
            body = json.loads(self.rfile.read(n) or b'{}')
        except Exception:
            body = {}
        with LOCK:
            idx = len(REQUESTS)
            REQUESTS.append(body)

        tool_call = {
            "role": "assistant", "content": "",
            "tool_calls": [{
                "id": f"call_{idx}", "type": "function",
                "function": {"name": "run_terminal",
                             "arguments": json.dumps({"command": VERIFY_CMD})},
            }],
        }
        answer = {"role": "assistant",
                  "content": "## 验证结论（第 2/2 轮）\npipeline_rc=0 verify: OK dirty=0"}

        if MODE['value'] == 'pingpong':
            # every 3rd call re-runs the same command; the others "answer"
            msg, finish = (tool_call, "tool_calls") if idx % 3 == 0 else (answer, "stop")
        else:
            # always the same tool call -> verification never applies
            msg, finish = tool_call, "tool_calls"

        resp = {
            "id": "chatcmpl-mock", "object": "chat.completion", "created": 0,
            "model": body.get("model", "mock"),
            "choices": [{"index": 0, "message": msg, "finish_reason": finish}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        }
        data = json.dumps(resp).encode()
        try:
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except OSError:
            pass


PORT = free_port()
srv = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()

CLI = os.environ.get('CLI_JS', 'build/agent-cli.js')


def run_scenario(mode, task_text, wait=45):
    MODE['value'] = mode
    with LOCK:
        REQUESTS.clear()

    AH = tempfile.mkdtemp(prefix=f'e2e_loop_{mode}_')
    os.makedirs(f'{AH}/sessions', exist_ok=True)
    os.makedirs(f'{AH}/tasks', exist_ok=True)
    open(f'{AH}/config.yaml', 'w').write(
        f'agent:\n  max_steps: {MAX_STEPS}\n  temperature: 0\n'
        'memory:\n  enabled: false\ntracing:\n  enabled: false\n')

    env = {
        'LLM_PROVIDER': 'openai', 'LLM_MODEL': 'mock-model', 'OPENAI_API_KEY': 'k',
        'LLM_API_BASE': f'http://127.0.0.1:{PORT}/v1',
        'TERM': 'xterm-256color', 'NO_COLOR': '1',
        'AGENT_HOME': AH, 'HOME': AH, 'PATH': os.environ['PATH'],
    }

    pid, fd = pty.fork()
    if pid == 0:
        try:
            os.execvpe('node', ['node', CLI, '--mode', 'agent', '--memory', 'off', '--tracing', 'off', '--no-multi-agent'], env)
        except Exception:
            os._exit(127)

    def feed():
        time.sleep(2.5)
        os.write(fd, task_text.encode() + b'\r')

    threading.Thread(target=feed, daemon=True).start()

    chunks = []
    end = time.time() + wait
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.2)
        if r:
            try:
                d = os.read(fd, 65536)
            except OSError:
                break
            if not d:
                break
            chunks.append(d)
        if b'Task completed' in b''.join(chunks[-4:]):
            break
    try:
        os.write(fd, b'exit\r'); time.sleep(0.4); os.kill(pid, 9)
    except OSError:
        pass
    try:
        os.waitpid(pid, 0)
    except OSError:
        pass

    clean = re.sub(r'\x1b\[[0-9;]*[A-Za-z]', '', b''.join(chunks).decode('utf-8', 'replace'))
    with LOCK:
        total = len(REQUESTS)
    shutil.rmtree(AH, ignore_errors=True)
    return total, clean


FAILS = []


def check(c, m):
    print(('  PASS: ' if c else '  FAIL: ') + m)
    if not c:
        FAILS.append(m)


# ---------------------------------------------------------------------------
print('=' * 78)
print('A. verification ping-pong (the 2109-round / 8.28h loop)')
print('=' * 78)
# "优化" makes it a COMPLEX task, so self-verification rounds are active —
# the precondition for the ping-pong.
total_a, clean_a = run_scenario('pingpong', '生成 gcu500 simt 全局 skills，方便后面 gcu500 编程优化时参考')
print(f'  model requests: {total_a} (max_steps={MAX_STEPS})')
for line in clean_a.split('\n'):
    s = line.strip()
    if 'verification round' in s or 'Task completed' in s:
        print('   ', s[:150])
check(total_a > 0, 'the run started')
check(total_a < MAX_STEPS, f'stopped before max_steps ({total_a} < {MAX_STEPS})')
check(total_a <= 20, f'bounded by the verification budget, not max_steps ({total_a} <= 20)')

# ---------------------------------------------------------------------------
print()
print('=' * 78)
print('B. identical repeated action (the 451x / 308x loop)')
print('=' * 78)
total_b, clean_b = run_scenario('samecall', '检查一下仓库状态')
print(f'  model requests: {total_b} (max_steps={MAX_STEPS})')
for line in clean_b.split('\n'):
    s = line.strip()
    if any(k in s for k in ('repeated the same action', 'Stopping here', 'Task completed')):
        print('   ', s[:190])
check(total_b > 0, 'the run started')
check(total_b < MAX_STEPS, f'stopped before max_steps ({total_b} < {MAX_STEPS})')
# 6 identical calls per nudge window x (3 nudges + the final give-up) = 24.
check(total_b <= 30, f'bounded by the stagnation guard + nudge budget ({total_b} <= 30)')
check('repeated the same action' in clean_b or 'Stopping here' in clean_b,
      'the agent said it was repeating itself instead of silently spinning')
check('Do something DIFFERENT' in clean_b,
      'the agent nudged the model to change approach before giving up')

print()
print('=' * 78)
print('RESULT:', 'ALL PASSED' if not FAILS else f'{len(FAILS)} FAILED')
for f in FAILS:
    print('  -', f)
print('=' * 78)
raise SystemExit(1 if FAILS else 0)
