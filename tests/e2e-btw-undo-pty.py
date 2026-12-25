#!/usr/bin/env python3
"""
PTY + mock-LLM verification of `/btw-undo`.

The only proof that matters: after retracting a wrong `/btw` hint, the hint text
stops appearing in the requests the CLI sends to the model.

Sequencing is data-driven instead of wall-clock guessing:
  1. start a long task,
  2. inject `/btw 注意 ...WRONG_MARKER...`,
  3. wait until the marker actually appears in a request (proof it reached the model),
  4. send `/btw-undo`,
  5. assert every request recorded AFTER that point is free of the marker.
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

REQUESTS = []
LOCK = threading.Lock()
DELAY = 2.5
MARKER = 'WRONG_MARKER_XYZ'
UNDO_AT_INDEX = {'value': None}


def free_port():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); p = s.getsockname()[1]; s.close(); return p


def flatten(request):
    parts = []
    for m in request.get('messages', []):
        if m.get('role') == 'user':
            c = m.get('content')
            if isinstance(c, list):
                c = ''.join(p.get('text', '') for p in c if isinstance(p, dict))
            parts.append(c or '')
    return '\n'.join(parts)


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
            index = len(REQUESTS)
            REQUESTS.append(body)
            seen_marker = any(MARKER in flatten(r) for r in REQUESTS)
        time.sleep(DELAY)
        # Content-only replies end the run after one step, which left the test
        # asserting "no marker in the requests after the undo" against an EMPTY
        # list — a vacuous pass. Answer the step that carries the hint with a
        # real (slow) tool call instead: the run then keeps going past the undo
        # and issues a request whose context we can actually inspect.
        if seen_marker and index <= 1:
            resp = {
                "id": "chatcmpl-mock", "object": "chat.completion", "created": 0,
                "model": body.get("model", "mock"),
                "choices": [{"index": 0,
                             "message": {"role": "assistant", "content": "",
                                         "tool_calls": [{
                                             "id": f"call_{index}",
                                             "type": "function",
                                             "function": {"name": "run_terminal",
                                                          "arguments": json.dumps({"command": "sleep 4"})},
                                         }]},
                             "finish_reason": "tool_calls"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            }
        else:
            resp = {
                "id": "chatcmpl-mock", "object": "chat.completion", "created": 0,
                "model": body.get("model", "mock"),
                "choices": [{"index": 0,
                             "message": {"role": "assistant", "content": "still working"},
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

AH = tempfile.mkdtemp(prefix='e2e_undo_')
os.makedirs(f'{AH}/sessions', exist_ok=True)
os.makedirs(f'{AH}/tasks', exist_ok=True)
open(f'{AH}/config.yaml', 'w').write(
    'agent:\n  max_steps: 12\n  temperature: 0\nmemory:\n  enabled: false\ntracing:\n  enabled: false\n')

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
        os.execvpe('node', ['node', CLI, '--mode', 'agent', '--memory', 'off', '--tracing', 'off', '--no-multi-agent'], env)
    except Exception:
        os._exit(127)


def feed():
    time.sleep(2.5)
    os.write(fd, b'run a long task for me\r')
    time.sleep(1.5)
    # NOTE: the `/btw ` prefix is what routes this as an injection.
    os.write(fd, '/btw 注意 please do the WRONG_MARKER_XYZ thing\r'.encode())

    # Wait until the hint has actually been delivered to the model.
    deadline = time.time() + 30
    delivered = False
    while time.time() < deadline:
        with LOCK:
            delivered = any(MARKER in flatten(r) for r in REQUESTS)
        if delivered:
            break
        time.sleep(0.2)

    time.sleep(0.4)
    with LOCK:
        # Everything already recorded was sent BEFORE the undo; new ones must be clean.
        UNDO_AT_INDEX['value'] = len(REQUESTS)
    os.write(fd, b'/btw-undo\r')


threading.Thread(target=feed, daemon=True).start()

chunks = []
end = time.time() + 26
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

clean = re.sub(r'\x1b\[[0-9;]*[A-Za-z]', '', b''.join(chunks).decode('utf-8', 'replace'))

with LOCK:
    blobs = [flatten(r) for r in REQUESTS]
undo_at = UNDO_AT_INDEX['value']

print(f'--- requests: {len(blobs)}, undo sent after request #{undo_at} ---')
for i, b in enumerate(blobs):
    print(f'  req[{i}]: marker={"YES" if MARKER in b else "no "}  len={len(b)}')

print('--- REPL output (BTW / QUEUED / NOW) ---')
for line in clean.split('\n'):
    s = line.strip()
    if any(k in s for k in ('BTW', 'QUEUED', 'NOW', 'Removed', 'Dropped')):
        print('  ', s[:200])

with_marker = [i for i, b in enumerate(blobs) if MARKER in b]
FAILS = []


def check(c, m):
    print(('  PASS: ' if c else '  FAIL: ') + m)
    if not c:
        FAILS.append(m)


print()
check(undo_at is not None, 'the undo was sent after the hint reached the model')
check(len(with_marker) >= 1, 'the hint was really delivered before the undo (test is meaningful)')
if undo_at is not None:
    after = [i for i in range(undo_at, len(blobs))]
    check(len(after) >= 1, f'the run continued after the undo, giving it something to prove ({len(after)} request(s))')
    check(all(MARKER not in blobs[i] for i in after),
          f'every request after the undo is free of the retracted hint (checked {after})')
check('Removed' in clean, 'the REPL reported removing the hint')
ok_msg = 'Dropped' not in clean or 'Removed' in clean
check(ok_msg, 'the REPL did not claim the hint was merely pending')

print()
print('RESULT:', 'ALL PASSED' if not FAILS else f'{len(FAILS)} FAILED')
shutil.rmtree(AH, ignore_errors=True)
raise SystemExit(1 if FAILS else 0)
