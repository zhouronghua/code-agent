#!/usr/bin/env python3
"""
End-to-end PTY verification of multi-line REPL input.

Runs the real built CLI inside a pseudo-terminal against a local mock
OpenAI-compatible server. The mock records every request, and the assertions use
a criterion that is immune to conversation history and to the agent's
"system verification round" follow-ups:

    a marker is "first seen" in the request that introduces it, so

      * markers introduced in the SAME request  -> they were ONE user input
      * markers introduced in DIFFERENT requests -> they were SEPARATE inputs

That is exactly the distinction the multi-line feature has to get right.
"""
import json
import os
import pty
import select
import shutil
import socket
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

REQUESTS = []
LOCK = threading.Lock()
PORT = None


def free_port():
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    p = s.getsockname()[1]
    s.close()
    return p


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
            REQUESTS.append(body)
        resp = {
            "id": "chatcmpl-mock", "object": "chat.completion", "created": 0,
            "model": body.get("model", "mock"),
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "MOCK_OK"},
                         "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        }
        data = json.dumps(resp).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.send_response(404)
        self.send_header('Content-Length', '0')
        self.end_headers()


def start_server():
    global PORT
    PORT = free_port()
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


AGENT_HOME = None


def make_agent_home():
    """Isolated config home: no sessions, no memory, no tracing, no skills."""
    global AGENT_HOME
    AGENT_HOME = tempfile.mkdtemp(prefix='e2e_agenthome_')
    os.makedirs(os.path.join(AGENT_HOME, 'sessions'), exist_ok=True)
    os.makedirs(os.path.join(AGENT_HOME, 'tasks'), exist_ok=True)
    with open(os.path.join(AGENT_HOME, 'config.yaml'), 'w') as f:
        f.write(
            'agent:\n'
            '  max_steps: 6\n'
            '  temperature: 0\n'
            '  task_timeout: 60000\n'
            'memory:\n'
            '  enabled: false\n'
            'tracing:\n'
            '  enabled: false\n'
        )


def run_session(script, wait=9.0):
    env = {
        'LLM_PROVIDER': 'openai',
        'LLM_MODEL': 'mock-model',
        'OPENAI_API_KEY': 'mock-key',
        'LLM_API_BASE': f'http://127.0.0.1:{PORT}/v1',
        'TERM': 'xterm-256color',
        'NO_COLOR': '1',
        'AGENT_HOME': AGENT_HOME,
        'HOME': AGENT_HOME,
        'PATH': os.environ['PATH'],
    }
    pid, fd = pty.fork()
    if pid == 0:
        try:
            os.execvpe('node', ['node', os.environ.get('CLI_JS', 'build/agent-cli.js'),
                                '--mode', 'ask',
                                '--no-multi-agent',
                                '--memory', 'off',
                                '--tracing', 'off'], env)
        except Exception:
            os._exit(127)

    def feed():
        for delay, data in script:
            time.sleep(delay)
            try:
                os.write(fd, data)
            except OSError:
                return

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
    try:
        os.write(fd, b'exit\r')
        time.sleep(0.4)
        os.kill(pid, 9)
    except OSError:
        pass
    try:
        os.waitpid(pid, 0)
    except OSError:
        pass
    return b''.join(chunks).decode('utf-8', 'replace')


def request_text(idx):
    """All user-role text of request #idx, flattened."""
    with LOCK:
        r = REQUESTS[idx]
    parts = []
    for m in r.get('messages', []):
        if m.get('role') == 'user':
            c = m.get('content')
            if isinstance(c, list):
                c = ''.join(p.get('text', '') for p in c if isinstance(p, dict))
            parts.append(c or '')
    return '\n'.join(parts)


def first_seen(marker):
    """Index of the first request that contains `marker`, or None."""
    with LOCK:
        n = len(REQUESTS)
    for i in range(n):
        if marker in request_text(i):
            return i
    return None


def reset():
    with LOCK:
        REQUESTS.clear()


FAILS = []


def check(cond, msg, extra=''):
    print(('  PASS: ' if cond else '  FAIL: ') + msg + (f'   [{extra}]' if extra else ''))
    if not cond:
        FAILS.append(msg)


def show_requests():
    with LOCK:
        n = len(REQUESTS)
    for i in range(n):
        t = request_text(i).replace('\n', ' | ')
        print(f'  req[{i}]: {t[:170]}')


# ===========================================================================
start_server()
make_agent_home()
print(f'mock LLM on 127.0.0.1:{PORT} | AGENT_HOME={AGENT_HOME}')

# ---------------------------------------------------------------------------
print('\n' + '=' * 78)
print('TEST 1: a pasted 3-line block is ONE input')
print('=' * 78)
reset()
run_session([(3.0, b'PASTE_A\rPASTE_B\rPASTE_C\r')], wait=8)
show_requests()
a, b, c = first_seen('PASTE_A'), first_seen('PASTE_B'), first_seen('PASTE_C')
check(a is not None, 'the pasted block reached the model at all')
check(a is not None and a == b == c,
      'all three pasted lines were introduced by the SAME request (one task)', f'{a}/{b}/{c}')

# ---------------------------------------------------------------------------
print('\n' + '=' * 78)
print('TEST 2: /btw compose mode yields ONE multi-line hint')
print('=' * 78)
reset()
raw = run_session([
    (3.0, b'/btw\r'),
    (0.9, b'HINT_ONE\r'),
    (0.9, b'HINT_TWO\r'),
    (0.9, b'.\r'),
], wait=10)
show_requests()
h1, h2 = first_seen('HINT_ONE'), first_seen('HINT_TWO')
check(h1 is not None, 'compose payload reached the model')
check(h1 is not None and h1 == h2, 'both composed lines went out in ONE hint', f'{h1}/{h2}')
check('Multi-line hint' in raw or 'btw>' in raw or 'btw[' in raw,
      'the REPL announced multi-line hint mode')

# ---------------------------------------------------------------------------
print('\n' + '=' * 78)
print('TEST 3: trailing backslash continues the input')
print('=' * 78)
reset()
raw3 = run_session([
    (3.0, b'CONT_FIRST \\\r'),
    (1.0, b'CONT_SECOND\r'),
], wait=9)
show_requests()
f1, f2 = first_seen('CONT_FIRST'), first_seen('CONT_SECOND')
check(f1 is not None, 'continued input reached the model')
check(f1 is not None and f1 == f2, 'both halves were sent as ONE input', f'{f1}/{f2}')

# ---------------------------------------------------------------------------
print('\n' + '=' * 78)
print('TEST 4: separately typed lines stay SEPARATE (no over-merging)')
print('=' * 78)
reset()
run_session([
    (3.0, b'SEP_ONE\r'),
    (2.0, b'SEP_TWO\r'),
], wait=12)
show_requests()
s1, s2 = first_seen('SEP_ONE'), first_seen('SEP_TWO')
check(s1 is not None and s2 is not None, 'both typed lines reached the model')
check(s1 is not None and s1 != s2,
      'the two typed lines were introduced by DIFFERENT requests (not glued)', f'{s1}/{s2}')

# ---------------------------------------------------------------------------
print()
print('=' * 78)
print('RESULT:', 'ALL PASSED' if not FAILS else f'{len(FAILS)} FAILED')
for f in FAILS:
    print('  -', f)
print('=' * 78)
shutil.rmtree(AGENT_HOME, ignore_errors=True)
sys.exit(1 if FAILS else 0)
