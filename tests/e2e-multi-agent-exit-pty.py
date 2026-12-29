#!/usr/bin/env python3
"""
End-to-end PTY verification: the multi-agent TUI can be left with `exit` and
with Ctrl+C.

Regression: in multi-agent mode (the default for `code-agent "<task>"`) neither
`exit` nor Ctrl+C ended the run.

  * `exit` only called `orchestrator.cancel()`, which stops AFTER the current
    round — minutes of LLM calls away — so the screen stayed in the workflow.
  * Ctrl+C was swallowed by readline: with no `SIGINT` listener it just CLOSES
    the interface, leaving a dead input row while the workflow kept running.

The mock LLM answers after MOCK_DELAY seconds, so a run that "exits" only after
the round would take far longer than the assertion window.
"""
import json
import os
import pty
import select
import signal
import socket
import sys
import tempfile
import termios
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MOCK_DELAY = 25.0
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
            self.rfile.read(n)
        except Exception:
            pass
        time.sleep(MOCK_DELAY)
        resp = {
            "id": "chatcmpl-mock", "object": "chat.completion", "created": 0,
            "model": "mock",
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
        except Exception:
            pass

    def do_GET(self):
        self.send_response(404)
        self.send_header('Content-Length', '0')
        self.end_headers()


def start_server(delay=None):
    global PORT, MOCK_DELAY
    if delay is not None:
        MOCK_DELAY = delay
    PORT = free_port()
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def make_agent_home():
    home = tempfile.mkdtemp(prefix='e2e_ma_exit_')
    os.makedirs(os.path.join(home, 'sessions'), exist_ok=True)
    os.makedirs(os.path.join(home, 'tasks'), exist_ok=True)
    with open(os.path.join(home, 'config.yaml'), 'w') as f:
        f.write(
            'agent:\n'
            '  max_steps: 4\n'
            '  temperature: 0\n'
            '  task_timeout: 600000\n'
            'memory:\n'
            '  enabled: false\n'
            'tracing:\n'
            '  enabled: false\n'
        )
    return home


def termios_flags(fd):
    """Canonical/echo flags of the pty — what the shell inherits after exit."""
    try:
        t = termios.tcgetattr(fd)
    except Exception:
        return None
    lflag = t[3]
    return {
        'OPOST': bool(t[1] & termios.OPOST),
        'ECHO': bool(lflag & termios.ECHO),
        'ICANON': bool(lflag & termios.ICANON),
        'ISIG': bool(lflag & termios.ISIG),
    }


def run_session(action, action_delay=4.0, wait=12.0):
    """Start the CLI in multi-agent mode, send `action`, report how it ended."""
    home = make_agent_home()
    env = {
        'LLM_PROVIDER': 'openai',
        'LLM_MODEL': 'mock-model',
        'OPENAI_API_KEY': 'mock-key',
        'LLM_API_BASE': f'http://127.0.0.1:{PORT}/v1',
        'TERM': 'xterm-256color',
        'NO_COLOR': '1',
        'AGENT_HOME': home,
        'HOME': home,
        'PATH': os.environ['PATH'],
    }
    pid, fd = pty.fork()
    if pid == 0:
        try:
            os.execvpe('node', ['node', os.environ.get('CLI_JS', 'build/agent-cli.js'),
                                '--memory', 'off', '--tracing', 'off',
                                'do a thing'], env)
        except Exception:
            os._exit(127)

    chunks = []
    start = time.time()
    sent = False
    exited_at = None
    status = None
    eof = False
    while time.time() - start < wait:
        if not sent and time.time() - start >= action_delay:
            try:
                os.write(fd, action)
            except OSError:
                pass
            sent = True
        r, _, _ = select.select([fd], [], [], 0.2)
        if r:
            try:
                d = os.read(fd, 65536)
            except OSError:
                eof = True
                break
            if not d:
                eof = True
                break
            chunks.append(d)
        wpid, st = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            exited_at = time.time() - start
            status = st
            break
    if exited_at is None and eof:
        deadline = time.time() + 2.0
        while time.time() < deadline:
            wpid, st = os.waitpid(pid, os.WNOHANG)
            if wpid == pid:
                exited_at = time.time() - start
                status = st
                break
            time.sleep(0.05)
    if exited_at is None:
        try:
            os.kill(pid, 9)
        except OSError:
            pass
        try:
            os.waitpid(pid, 0)
        except OSError:
            pass
    out = b''.join(chunks).decode('utf-8', 'replace')
    code = None
    if status is not None:
        code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else -os.WTERMSIG(status)
    return {
        'exited_at': exited_at, 'code': code, 'out': out, 'sent_at': action_delay,
        'termios': termios_flags(fd),
    }


def run_repl_session(action, action_delay=6.0, wait=16.0):
    """Start the REPL, run one task through the multi-agent TUI, send `action`.

    Returns the output plus the termios flags AFTER the TUI handed the screen
    back to the REPL (the REPL footer needs raw mode to keep working).
    """
    home = make_agent_home()
    env = {
        'LLM_PROVIDER': 'openai',
        'LLM_MODEL': 'mock-model',
        'OPENAI_API_KEY': 'mock-key',
        'LLM_API_BASE': f'http://127.0.0.1:{PORT}/v1',
        'TERM': 'xterm-256color',
        'NO_COLOR': '1',
        'AGENT_HOME': home,
        'HOME': home,
        'PATH': os.environ['PATH'],
    }
    pid, fd = pty.fork()
    if pid == 0:
        try:
            os.execvpe('node', ['node', os.environ.get('CLI_JS', 'build/agent-cli.js'),
                                '--memory', 'off', '--tracing', 'off'], env)
        except Exception:
            os._exit(127)

    chunks = []
    start = time.time()
    sent_task = False
    sent_action = False
    after_action = None
    while time.time() - start < wait:
        elapsed = time.time() - start
        if not sent_task and elapsed >= 4.0:
            try:
                os.write(fd, b'do a thing\r')
            except OSError:
                pass
            sent_task = True
        if not sent_action and elapsed >= action_delay:
            try:
                os.write(fd, action)
            except OSError:
                pass
            sent_action = True
        r, _, _ = select.select([fd], [], [], 0.2)
        if r:
            try:
                d = os.read(fd, 65536)
            except OSError:
                break
            if not d:
                break
            chunks.append(d)
        if sent_action and after_action is None and elapsed >= action_delay + 2.0:
            after_action = termios_flags(fd)
    try:
        os.kill(pid, 9)
        os.waitpid(pid, 0)
    except OSError:
        pass
    return {
        'out': b''.join(chunks).decode('utf-8', 'replace'),
        'termios': after_action,
    }


def _spawn_env(home):
    return {
        'LLM_PROVIDER': 'openai',
        'LLM_MODEL': 'mock-model',
        'OPENAI_API_KEY': 'mock-key',
        'LLM_API_BASE': f'http://127.0.0.1:{PORT}/v1',
        'TERM': 'xterm-256color',
        'NO_COLOR': '1',
        'AGENT_HOME': home,
        'HOME': home,
        'PATH': os.environ['PATH'],
    }


def run_repl_followup(follow_up_line, wait=45.0):
    """REPL → multi-agent task → the TUI hands the screen back → type a command.

    The follow-up line is only accepted when the TUI's `readline.close()` did
    not leave the shared stdin paused, and when the footer still owns raw mode.
    """
    home = make_agent_home()
    env = _spawn_env(home)
    pid, fd = pty.fork()
    if pid == 0:
        try:
            os.execvpe('node', ['node', os.environ.get('CLI_JS', 'build/agent-cli.js'),
                                '--memory', 'off', '--tracing', 'off'], env)
        except Exception:
            os._exit(127)

    chunks = []
    start = time.time()
    sent_task = False
    sent_followup = False
    followup_at = None
    still_alive = False
    term = None
    while time.time() - start < wait:
        elapsed = time.time() - start
        if not sent_task and elapsed >= 4.0:
            try:
                os.write(fd, b'do a thing\r')
            except OSError:
                pass
            sent_task = True
        text = b''.join(chunks).decode('utf-8', 'replace')
        # The multi-agent run is over once the results block was printed.
        if sent_task and not sent_followup and 'Multi-Agent Results' in text:
            try:
                os.write(fd, follow_up_line if isinstance(follow_up_line, bytes) else follow_up_line.encode())
            except OSError:
                pass
            sent_followup = True
            followup_at = time.time()
        r, _, _ = select.select([fd], [], [], 0.1)
        if r:
            try:
                d = os.read(fd, 65536)
            except OSError:
                break
            if not d:
                break
            chunks.append(d)
        if sent_followup and followup_at and time.time() - followup_at >= 3.0:
            term = termios_flags(fd)
            wpid, _ = os.waitpid(pid, os.WNOHANG)
            still_alive = wpid == 0
            break
    text = b''.join(chunks).decode('utf-8', 'replace')
    # `/help` prints the "Commands" header — only reachable if the REPL read the line.
    reply_seen = 'Commands' in text.split('Multi-Agent Results')[-1]
    try:
        os.kill(pid, 9)
        os.waitpid(pid, 0)
    except OSError:
        pass
    return {
        'reply_seen': reply_seen,
        'still_alive': still_alive,
        'termios': term,
        'tail': text[-300:].replace('\x1b', '<ESC>'),
    }


def run_session_signal(sig, wait=12.0):
    """Start a one-shot multi-agent run (slow mock LLM), signal it, keep the output."""
    home = make_agent_home()
    env = _spawn_env(home)
    pid, fd = pty.fork()
    if pid == 0:
        try:
            os.execvpe('node', ['node', os.environ.get('CLI_JS', 'build/agent-cli.js'),
                                '--memory', 'off', '--tracing', 'off', 'do a thing'], env)
        except Exception:
            os._exit(127)
    chunks = []
    start = time.time()
    sent = False
    while time.time() - start < wait:
        if not sent and time.time() - start >= 2.0:
            try:
                os.kill(pid, sig)
            except OSError:
                pass
            sent = True
        r, _, _ = select.select([fd], [], [], 0.1)
        if r:
            try:
                d = os.read(fd, 65536)
            except OSError:
                break
            if not d:
                break
            chunks.append(d)
        wpid, _ = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            # Drain whatever is left in the pty.
            deadline = time.time() + 0.5
            while time.time() < deadline:
                r, _, _ = select.select([fd], [], [], 0.05)
                if not r:
                    continue
                try:
                    d = os.read(fd, 65536)
                except OSError:
                    break
                if not d:
                    break
                chunks.append(d)
            break
    try:
        os.kill(pid, 9)
        os.waitpid(pid, 0)
    except OSError:
        pass
    return {'out': b''.join(chunks).decode('utf-8', 'replace')}


FAILS = []


def check(cond, msg, extra=''):
    print(('  PASS: ' if cond else '  FAIL: ') + msg + (f'   [{extra}]' if extra else ''))
    if not cond:
        FAILS.append(msg)


def main():
    start_server()
    print(f'mock LLM on 127.0.0.1:{PORT} (delay {MOCK_DELAY}s per response)')

    print('\n' + '=' * 78)
    print('TEST 1: `exit` leaves the multi-agent workflow immediately')
    print('=' * 78)
    r = run_session(b'exit\r')
    check(r['exited_at'] is not None, 'process exits after `exit`',
          f"exited_at={r['exited_at']}")
    if r['exited_at'] is not None:
        check(r['exited_at'] - r['sent_at'] < 5.0,
              'exit does not wait for the current round (mock LLM takes 25s)',
              f"took {r['exited_at'] - r['sent_at']:.1f}s")
        check(r['code'] == 0, 'exit code is 0', f"code={r['code']}")
    check('\x1b[?1049l' in r['out'], 'alternate screen is left (terminal restored)')
    check('cancelling the multi-agent run' in r['out'], 'a cancellation line is printed')
    check('[SESSION]' in r['out'] and '--session session_' in r['out'],
          'the session id is printed so the run can be resumed')
    t = r['termios']
    check(bool(t) and t['ECHO'] and t['ICANON'] and t['OPOST'],
          'terminal is back in canonical mode (newlines/echo work in the shell)',
          f"termios={t}")

    print('\n' + '=' * 78)
    print('TEST 2: Ctrl+C leaves the multi-agent workflow immediately')
    print('=' * 78)
    r = run_session(b'\x03')
    check(r['exited_at'] is not None, 'process exits after Ctrl+C',
          f"exited_at={r['exited_at']}")
    if r['exited_at'] is not None:
        check(r['exited_at'] - r['sent_at'] < 5.0,
              'Ctrl+C does not wait for the current round',
              f"took {r['exited_at'] - r['sent_at']:.1f}s")
        check(r['code'] == 130, 'exit code is 130 (SIGINT convention)', f"code={r['code']}")
    check('\x1b[?1049l' in r['out'], 'alternate screen is left (terminal restored)')
    check('[SESSION]' in r['out'] and '--session session_' in r['out'],
          'Ctrl+C prints the session id (resume handle)')
    t = r['termios']
    check(bool(t) and t['ECHO'] and t['ICANON'] and t['OPOST'],
          'Ctrl+C leaves the terminal in canonical mode',
          f"termios={t}")

    print('\n' + '=' * 78)
    print('TEST 3: Ctrl+C does not leave a dead input row (readline stays alive)')
    print('=' * 78)
    # Ctrl+C first, then `exit`: if readline had been closed by Ctrl+C the
    # second input would be ignored. Both must end the run; here we only assert
    # that the run ends promptly after the FIRST Ctrl+C (i.e. it was handled,
    # not swallowed).
    r = run_session(b'\x03', action_delay=3.0, wait=10.0)
    check(r['exited_at'] is not None and r['exited_at'] - r['sent_at'] < 5.0,
          'Ctrl+C is handled by the TUI (not swallowed by readline)',
          f"exited_at={r['exited_at']}")

    print('\n' + '=' * 78)
    print('TEST 4: Ctrl+C in the TUI started from the REPL keeps the REPL alive')
    print('=' * 78)
    # Regression: the REPL's readline also saw the Ctrl+C, printed "Goodbye!",
    # closed itself and disposed the footer; the TUI's readline.close() then
    # restored canonical mode, so the terminal echoed input itself and the
    # footer row stopped working ("typing no longer wraps/echoes").
    r = run_repl_session(b'\x03')
    check('Goodbye!' not in r['out'], 'the REPL is not killed by the TUI Ctrl+C')
    check('[SESSION]' in r['out'] and '--session session_' in r['out'],
          'the session id is printed when the TUI returns to the REPL')
    t = r['termios']
    check(bool(t) and not t['ECHO'] and not t['ICANON'],
          'raw mode is restored for the REPL footer (no tty echo)',
          f"termios={t}")

    print('\n' + '=' * 78)
    print('TEST 5: the REPL keeps accepting input after the multi-agent TUI')
    print('=' * 78)
    # A fast mock: this run has to finish all the way through review + finalize.
    start_server(0.2)
    # Regression: the TUI's readline.close() PAUSES the shared stdin stream. The
    # REPL footer's readline then never got another keypress: the prompt was on
    # screen but Enter did nothing, and node exited as soon as the event loop
    # drained (session session_1798521883223_hnuj9u).
    r = run_repl_followup(b'/help\r')
    check(r['reply_seen'], 'the REPL answers a command typed after the multi-agent run',
          f"out tail={r['tail']!r}")
    check(r['still_alive'], 'the CLI is still running after the multi-agent run')
    t = r['termios']
    check(bool(t) and not t['ECHO'] and not t['ICANON'],
          'the footer is still in raw mode (Enter reaches readline, not the tty)',
          f"termios={t}")

    print('\n' + '=' * 78)
    print('TEST 6: a signal while the TUI owns the terminal restores the shell context')
    print('=' * 78)
    start_server(25.0)
    # Regression: node runs no `exit` handlers for a signal-terminated process,
    # so SIGTERM left the alternate screen up, the cursor hidden and the DECSTBM
    # scroll region behind — pressing Enter in the shell stopped making newlines.
    r = run_session_signal(signal.SIGTERM)
    out = r['out']
    check('\x1b[?1049l' in out, 'alternate screen is left on SIGTERM')
    check('\x1b[?25h' in out, 'cursor is shown again on SIGTERM')
    check('\x1b[r' in out, 'the scroll region is reset on SIGTERM (Enter newlines again)', f"tail={out[-160:]!r}")

    print('\n' + '=' * 78)
    if FAILS:
        print(f'FAILED ({len(FAILS)}): ' + '; '.join(FAILS))
        return 1
    print('ALL PASS')
    return 0


if __name__ == '__main__':
    sys.exit(main())
