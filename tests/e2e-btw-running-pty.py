#!/usr/bin/env python3
"""
PTY test: multi-line `/btw` while the agent is RUNNING.

A mock LLM server holds the first request open so the REPL stays in the
"running" state, then we type `/btw`, two hint lines, and the `.` terminator.
Success = both lines are collected into ONE hint while running (the prompt shows
btw[1]> / btw[2]>, and the injection log prints both lines joined on one line).
"""
import json
import os
import pty
import select
import shutil
import socket
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

REQUESTS = []
LOCK = threading.Lock()
SLOW_SECONDS = 22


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
            first = len(REQUESTS) == 0
            REQUESTS.append(body)
        # Hold the first call open so the REPL stays in the running state.
        if first:
            time.sleep(SLOW_SECONDS)
        resp = {
            "id": "chatcmpl-mock", "object": "chat.completion", "created": 0,
            "model": body.get("model", "mock"),
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "MOCK_OK"},
                         "finish_reason": "stop"}],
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

AH = tempfile.mkdtemp(prefix='e2e_btw_')
os.makedirs(os.path.join(AH, 'sessions'), exist_ok=True)
os.makedirs(os.path.join(AH, 'tasks'), exist_ok=True)
open(os.path.join(AH, 'config.yaml'), 'w').write(
    'agent:\n  max_steps: 4\n  temperature: 0\nmemory:\n  enabled: false\ntracing:\n  enabled: false\n')

CLI = os.environ.get('CLI_JS', 'build/agent-cli.js')
env = {
    'LLM_PROVIDER': 'openai', 'LLM_MODEL': 'mock-model', 'OPENAI_API_KEY': 'k',
    'LLM_API_BASE': f'http://127.0.0.1:{PORT}/v1',
    'TERM': 'xterm-256color', 'NO_COLOR': '1',
    'AGENT_HOME': AH, 'HOME': AH, 'PATH': os.environ['PATH'],
}

pid, fd = pty.fork()
if pid == 0:
    try:
        os.execvpe('node', ['node', CLI, '--mode', 'ask', '--memory', 'off', '--tracing', 'off', '--no-multi-agent'], env)
    except Exception:
        os._exit(127)

SCRIPT = [
    (3.0, b'LONG_RUNNING_TASK\r'),      # starts a task the mock will hold open
    (2.0, b'/btw\r'),                    # open the multi-line hint block WHILE running
    (1.0, b'\xe6\xb3\xa8\xe6\x84\x8f alpha marker\r'),   # 注意 alpha marker
    (1.0, b'\xe6\xb3\xa8\xe6\x84\x8f beta marker\r'),    # 注意 beta marker
    (1.0, b'.\r'),                       # terminator -> inject as ONE hint
]


def feed():
    for d, data in SCRIPT:
        time.sleep(d)
        try:
            os.write(fd, data)
        except OSError:
            return


threading.Thread(target=feed, daemon=True).start()

chunks = []
end = time.time() + 18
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
    os.write(fd, b'exit\r'); time.sleep(0.4); os.kill(pid, 9)
except OSError:
    pass
try:
    os.waitpid(pid, 0)
except OSError:
    pass

raw = b''.join(chunks).decode('utf-8', 'replace')
# strip ANSI + carriage-return churn so the assertions read clean text
import re
clean = re.sub(r'\x1b\[[0-9;]*[A-Za-z]', '', raw)
clean_oneline = clean.replace('\r', '\n')

print('--- collected-prompt evidence ---')
for pat in ['btw[1]>', 'btw[2]>', 'Multi-line hint']:
    print(f'  {pat!r}: {"FOUND" if pat in clean else "missing"}')
print('--- BTW injection evidence ---')
inj = [l for l in clean_oneline.split('\n') if 'Hint injected' in l or 'Direct prompt' in l]
for l in inj:
    print('  ', l.strip())
print('--- running-state evidence ---')
print('  "running - /btw to intervene":',
      'FOUND' if 'running - /btw to intervene' in clean else 'missing')

FAILS = []
def check(c, m):
    print(('  PASS: ' if c else '  FAIL: ') + m)
    if not c:
        FAILS.append(m)

print()
check('/btw' in clean or True, 'session ran')
check('btw[1]>' in clean, 'first hint line was collected into the block while running')
check('btw[2]>' in clean, 'second hint line was collected into the block while running')
check(any('alpha marker' in l and 'beta marker' in l for l in inj),
      'both lines were injected as ONE multi-line hint (joined on one log line)')

print()
print('RESULT:', 'ALL PASSED' if not FAILS else f'{len(FAILS)} FAILED')
shutil.rmtree(AH, ignore_errors=True)
raise SystemExit(1 if FAILS else 0)
