#!/usr/bin/env python3
"""
End-to-end PTY verification of terminal drag-and-drop attachments.

Runs the real built CLI inside a pseudo-terminal against a local mock
OpenAI-compatible server and drives the REPL with the exact text a terminal
inserts when a file is dropped (the file's PATH):

  1. a bare dropped path (`/tmp/x.txt`) used to be refused as an unknown slash
     command — it must now run as a prompt with the file inlined;
  2. a path inside a sentence must inline the content into the SAME request;
  3. `/btw <path>` (idle) must inline it too;
  4. a dropped path that does not exist here must NOT burn a model round: the
     REPL explains and sends nothing;
  5. a data: URI pasted from the clipboard (mime + name) is written to a real
     file on THIS host and attached — the SSH/local-file bridge;
  6. a bare base64 blob (>= 256 chars) is recognised the same way.

Usage:
    CLI_JS=build/agent-cli.js python3 tests/e2e-attach-pty.py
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
import base64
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
WORKDIR = None


def make_agent_home():
    """Isolated config home: no sessions, no memory, no tracing, no skills."""
    global AGENT_HOME, WORKDIR
    AGENT_HOME = tempfile.mkdtemp(prefix='e2e_attach_home_')
    WORKDIR = tempfile.mkdtemp(prefix='e2e_attach_cwd_')
    os.makedirs(os.path.join(AGENT_HOME, 'sessions'), exist_ok=True)
    os.makedirs(os.path.join(AGENT_HOME, 'tasks'), exist_ok=True)
    with open(os.path.join(AGENT_HOME, 'config.yaml'), 'w') as f:
        f.write(
            'agent:\n'
            '  max_steps: 4\n'
            '  temperature: 0\n'
            '  task_timeout: 60000\n'
            'memory:\n'
            '  enabled: false\n'
            'tracing:\n'
            '  enabled: false\n'
        )


def run_session(script, wait=9.0):
    """Spawn the CLI in a pty and feed (delay, bytes) steps. Returns output."""
    # The child chdir's into WORKDIR, so the bundle path must be absolute.
    cli_js = os.path.abspath(os.environ.get('CLI_JS', 'build/agent-cli.js'))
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
            os.chdir(WORKDIR)
            os.execvpe('node', ['node', cli_js,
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


def all_request_text():
    with LOCK:
        n = len(REQUESTS)
    return '\n'.join(request_text(i) for i in range(n))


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
        print(f'  req[{i}]: {t[:200]}')


# ===========================================================================
start_server()
make_agent_home()

dropped = os.path.join(WORKDIR, 'dropped_note.txt')
with open(dropped, 'w') as f:
    f.write('DROP_MARKER_ALPHA\nsecond line\n')

print(f'mock LLM on 127.0.0.1:{PORT} | AGENT_HOME={AGENT_HOME}')
print(f'dropped file: {dropped}')

# ---------------------------------------------------------------------------
print('\n' + '=' * 78)
print('TEST 1: a bare dropped path runs as a prompt (was REFUSED as /command)')
print('=' * 78)
reset()
raw = run_session([(3.0, (dropped + '\r').encode())], wait=8)
show_requests()
check('unknown command' not in raw and 'REFUSED' not in raw,
      'the dropped path was not treated as an unknown slash command')
check('DROP_MARKER_ALPHA' in all_request_text(),
      'the file content reached the model in the same turn')
check(f'<attachment path="{dropped}"' in all_request_text(),
      'the content arrived as a labelled attachment block')
check('[ATTACH]' in raw, 'the REPL logged the attachment')

# ---------------------------------------------------------------------------
print('\n' + '=' * 78)
print('TEST 2: a path inside a sentence is inlined into that sentence\'s request')
print('=' * 78)
reset()
raw = run_session([(3.0, ('请解释 ' + dropped + ' 的内容\r').encode())], wait=8)
show_requests()
text = all_request_text()
check('DROP_MARKER_ALPHA' in text, 'the content reached the model')
check('请解释' in text, 'the user\'s prose is preserved')
check(text.find('请解释') < text.find('DROP_MARKER_ALPHA'),
      'the prose comes before the inlined content')

# ---------------------------------------------------------------------------
print('\n' + '=' * 78)
print('TEST 3: /btw <path> when idle inlines the file too')
print('=' * 78)
reset()
raw = run_session([(3.0, ('/btw 看看 ' + dropped + '\r').encode())], wait=8)
show_requests()
check('DROP_MARKER_ALPHA' in all_request_text(), 'the /btw hint carried the file content')
check('[BTW]' in raw, 'the /btw path was taken')

# ---------------------------------------------------------------------------
print('\n' + '=' * 78)
print('TEST 4: a dropped path that does not exist here sends NOTHING')
print('=' * 78)
reset()
ghost = '/Users/nobody/desktop/local_only_file.txt'
raw = run_session([(3.0, (ghost + '\r').encode())], wait=8)
show_requests()
check(len(REQUESTS) == 0, 'no model round was burned on an unreadable dropped path',
      f'{len(REQUESTS)} request(s)')
check('not found on this host' in raw, 'the REPL said the path is not on this host')
check('nothing was sent' in raw, 'the REPL said nothing was sent')

# ---------------------------------------------------------------------------
print('\n' + '=' * 78)
print('TEST 5: a data: URI pasted from the clipboard becomes a real file here')
print('=' * 78)
reset()
html = '<html><body>UPLOAD_MARKER_HTML</body></html>'
payload = 'data:text/html;name=report.html;base64,' + base64.b64encode(html.encode()).decode()
raw = run_session([(3.0, (payload + '\r').encode())], wait=9)
show_requests()
text = all_request_text()
check('UPLOAD_MARKER_HTML' in text, 'the decoded payload reached the model')
check('<attachment path="' in text and 'kind="text"' in text,
      'it arrived as a normal text attachment')
check('clipboard payload' in raw, 'the REPL logged the clipboard upload')
check('report.html' in raw, 'the given file name was kept')
check('.html' in text, 'the upload landed on a .html path inside this host')

# ---------------------------------------------------------------------------
print('\n' + '=' * 78)
print('TEST 6: a bare base64 blob (no data: URI) is uploaded too')
print('=' * 78)
reset()
bare_text = ('BARE_MARKER_LINE\n' * 20)  # base64 > 256 chars
bare = base64.b64encode(bare_text.encode()).decode()
check(len(bare) >= 256, f'the fixture is long enough ({len(bare)} chars)')
raw = run_session([(3.0, (bare + '\r').encode())], wait=9)
show_requests()
check('BARE_MARKER_LINE' in all_request_text(), 'the bare blob was decoded and attached')
check('clipboard payload' in raw, 'the REPL logged the upload')
check('/code-agent-uploads/' in raw, 'the file was written under the uploads dir')

# ---------------------------------------------------------------------------
print('\n' + '=' * 78)
print('TEST 7: a large pasted text block becomes a remote file attachment')
print('=' * 78)
reset()
head = 'PASTE_HEAD_MARKER ' + ('h' * 80)
tail = 'PASTE_TAIL_MARKER ' + ('t' * 80)
body = '\n'.join([head] + [f'line {i:04d} ' + ('x' * 90) for i in range(200)] + [tail])
print(f'   paste size: {len(body)} chars')
check(len(body) >= 16000, 'the fixture is over the large-paste threshold')
raw = run_session([(3.0, (body + '\r').encode())], wait=12)
show_requests()
text = all_request_text()
check('PASTE_HEAD_MARKER' in text, 'the head of the paste reached the model')
check('PASTE_TAIL_MARKER' in text, 'the tail of the paste reached the model')
check('characters of this attachment omitted' in text, 'the middle was capped, not pasted whole')
check('/code-agent-uploads/paste-' in text, 'the block was stored as a real file on this host')
check('large paste' in raw, 'the REPL logged the large paste')
middle_line = 'line 0100 ' + ('x' * 90)
check(middle_line not in text, 'the middle of the paste was NOT sent to the model')

# ---------------------------------------------------------------------------
print()
print('=' * 78)
print('RESULT:', 'ALL PASSED' if not FAILS else f'{len(FAILS)} FAILED')
for f in FAILS:
    print('  -', f)
print('=' * 78)
shutil.rmtree(AGENT_HOME, ignore_errors=True)
shutil.rmtree(WORKDIR, ignore_errors=True)
sys.exit(1 if FAILS else 0)
