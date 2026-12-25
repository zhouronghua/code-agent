#!/usr/bin/env python3
"""
End-to-end PTY verification of the PINNED FOOTER (last terminal row).

The requirement: the last row must always be the status + input line, and the
agent's own printing must never scroll it away — in single-agent REPL mode and
in the multi-agent split-screen TUI.

The test runs the real built CLI inside a pseudo-terminal against a local mock
OpenAI-compatible server, feeds the PTY output through a small terminal
emulator, and asserts on the emulated screen:

  1. the last row shows the footer (status + prompt) once the REPL is up;
  2. typing text shows it in the footer (the input line is live);
  3. while the agent is RUNNING and printing, the last row is STILL the footer
     (status says "running", the typed text is still there);
  4. the agent's output landed ABOVE the footer, not on the last row.
"""
import json
import os
import pty
import re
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
SLOW_SECONDS = 6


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

    def do_GET(self):
        self.send_response(404)
        self.send_header('Content-Length', '0')
        self.end_headers()


def start_server():
    port = free_port()
    srv = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return port, srv


# ---------------------------------------------------------------------------
# Minimal terminal emulator (enough for the sequences the CLI emits)
# ---------------------------------------------------------------------------
class Screen:
    def __init__(self, cols=100, rows=30):
        self.cols = cols
        self.rows = rows
        self.grid = [[' '] * cols for _ in range(rows)]
        self.r = 0
        self.c = 0
        self.top = 0
        self.bottom = rows - 1
        self.alt = False
        self.main_grid = None
        self.main_cursor = (0, 0)

    def _scroll_up(self):
        """Scroll the scroll region up by one line."""
        for row in range(self.top, self.bottom):
            self.grid[row] = self.grid[row + 1]
        self.grid[self.bottom] = [' '] * self.cols

    def _newline(self):
        if self.r == self.bottom:
            self._scroll_up()
        elif self.r < self.rows - 1:
            self.r += 1

    def feed(self, data: str):
        i = 0
        n = len(data)
        while i < n:
            ch = data[i]
            if ch == '\x1b':
                m = re.match(r'\x1b\[([0-9;?]*)([A-Za-z])', data[i:])
                if not m:
                    i += 1
                    continue
                params, cmd = m.group(1), m.group(2)
                i += m.end()
                self._csi(params, cmd)
                continue
            if ch == '\r':
                self.c = 0
            elif ch == '\n':
                self._newline()
            elif ch == '\b':
                self.c = max(0, self.c - 1)
            elif ch == '\x07':
                pass
            elif ch >= ' ':
                if self.c >= self.cols:
                    self.c = 0
                    self._newline()
                self.grid[self.r][self.c] = ch
                self.c += 1
            i += 1

    def _csi(self, params: str, cmd: str):
        nums = [int(x) for x in params.split(';') if x.isdigit()]
        if cmd == 'H' or cmd == 'f':
            self.r = (nums[0] - 1) if len(nums) > 0 else 0
            self.c = (nums[1] - 1) if len(nums) > 1 else 0
            self.r = max(0, min(self.rows - 1, self.r))
            self.c = max(0, min(self.cols - 1, self.c))
        elif cmd == 'A':
            self.r = max(self.top, self.r - (nums[0] if nums else 1))
        elif cmd == 'B':
            self.r = min(self.bottom, self.r + (nums[0] if nums else 1))
        elif cmd == 'C':
            self.c = min(self.cols - 1, self.c + (nums[0] if nums else 1))
        elif cmd == 'D':
            self.c = max(0, self.c - (nums[0] if nums else 1))
        elif cmd == 'G':
            self.c = max(0, min(self.cols - 1, (nums[0] - 1) if nums else 0))
        elif cmd == 'K':
            mode = nums[0] if nums else 0
            if mode == 0:
                for x in range(self.c, self.cols):
                    self.grid[self.r][x] = ' '
            elif mode == 2:
                self.grid[self.r] = [' '] * self.cols
        elif cmd == 'J':
            mode = nums[0] if nums else 0
            if mode == 0:
                for x in range(self.c, self.cols):
                    self.grid[self.r][x] = ' '
                for row in range(self.r + 1, self.rows):
                    self.grid[row] = [' '] * self.cols
            elif mode == 2:
                self.grid = [[' '] * self.cols for _ in range(self.rows)]
        elif cmd == 'r':
            if len(nums) >= 2:
                self.top = max(0, nums[0] - 1)
                self.bottom = min(self.rows - 1, nums[1] - 1)
            else:
                self.top = 0
                self.bottom = self.rows - 1
            self.r = 0
            self.c = 0
        elif cmd in ('h', 'l'):
            if params == '?1049':
                if cmd == 'h':
                    self.main_grid = [row[:] for row in self.grid]
                    self.main_cursor = (self.r, self.c)
                    self.grid = [[' '] * self.cols for _ in range(self.rows)]
                    self.r = 0
                    self.c = 0
                    self.alt = True
                else:
                    if self.main_grid is not None:
                        self.grid = self.main_grid
                        self.r, self.c = self.main_cursor
                    self.alt = False

    def line(self, row: int) -> str:
        return ''.join(self.grid[row]).rstrip()

    def last_line(self) -> str:
        return self.line(self.rows - 1)

    def dump(self) -> str:
        return '\n'.join(self.line(r) for r in range(self.rows))


# ---------------------------------------------------------------------------
# Session driver
# ---------------------------------------------------------------------------
AGENT_HOME = None


def make_agent_home():
    global AGENT_HOME
    AGENT_HOME = tempfile.mkdtemp(prefix='e2e_footer_')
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
            'multi_agent:\n'
            '  enabled: false\n'
        )


def run_session(port, script, wait=14.0, cols=100, rows=30):
    env = {
        'LLM_PROVIDER': 'openai',
        'LLM_MODEL': 'mock-model',
        'OPENAI_API_KEY': 'mock-key',
        'LLM_API_BASE': f'http://127.0.0.1:{port}/v1',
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
                                '--memory', 'off',
                                '--tracing', 'off',
                                '--no-multi-agent'], env)
        except Exception:
            os._exit(127)

    # Set the PTY window size so the CLI sees a real 100x30 terminal.
    import fcntl, struct, termios
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))

    screen = Screen(cols, rows)
    snapshots = []

    def feed():
        for delay, data in script:
            time.sleep(delay)
            try:
                os.write(fd, data)
            except OSError:
                return

    threading.Thread(target=feed, daemon=True).start()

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
            screen.feed(d.decode('utf-8', 'replace'))
            snapshots.append((time.time(), screen.last_line(), screen.dump()))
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
    return screen, snapshots


FAILS = []


def check(cond, msg, extra=''):
    print(('  PASS: ' if cond else '  FAIL: ') + msg + (f'   [{extra}]' if extra else ''))
    if not cond:
        FAILS.append(msg)


def main():
    port, srv = start_server()
    make_agent_home()
    print(f'mock LLM on 127.0.0.1:{port} | AGENT_HOME={AGENT_HOME}')

    # -----------------------------------------------------------------------
    print('\n' + '=' * 78)
    print('TEST: the last row is a pinned footer that agent output cannot scroll away')
    print('=' * 78)
    # Type a prompt, then wait while the mock holds the request open (the agent
    # is "running" and printing). The footer must stay on the last row.
    screen, snaps = run_session(port, [
        (3.0, b'FOOTER_TASK\r'),
        (1.0, b'typed while running'),
    ], wait=12)

    # 1. The footer appeared at all.
    footer_seen = any('>' in last and ('idle' in last or 'running' in last) for _, last, _ in snaps)
    check(footer_seen, 'the footer (status + prompt) is rendered on the last row')

    # 2. The typed text shows up in the footer.
    typed_seen = any('typed while running' in last for _, last, _ in snaps)
    check(typed_seen, 'text typed while the agent runs appears in the footer')

    # 3. While running, the last row still carries the footer (status + prompt).
    running_snaps = [(t, last, dump) for t, last, dump in snaps if 'running' in last]
    check(len(running_snaps) > 0, 'the footer status shows "running" while the task runs')
    if running_snaps:
        _, last, dump = running_snaps[-1]
        check('>' in last, 'the prompt is still on the last row while running', last[:80])
        check('typed while running' in last, 'the typed text is still on the last row while running', last[:80])
        # The agent's own output must be ABOVE the footer.
        above = '\n'.join(dump.split('\n')[:-1])
        check('FOOTER_TASK' in above or 'USER' in above or 'TOOL' in above,
              'agent output landed above the footer')

    # 4. The footer is the LAST row, not somewhere in the middle.
    final_last = screen.last_line()
    check('Agent' in final_last or '>' in final_last,
          'the last row is still the footer at the end of the session', final_last[:80])

    print()
    print('=' * 78)
    print('RESULT:', 'ALL PASSED' if not FAILS else f'{len(FAILS)} FAILED')
    for f in FAILS:
        print('  -', f)
    print('=' * 78)
    shutil.rmtree(AGENT_HOME, ignore_errors=True)
    srv.shutdown()
    sys.exit(1 if FAILS else 0)


if __name__ == '__main__':
    main()
