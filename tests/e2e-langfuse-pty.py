#!/usr/bin/env python3
"""
Verify code-agent's Langfuse tracing actually exports to a REAL Langfuse server.

The configured instance is Langfuse v4 in `events_only` mode: the read APIs
(`/api/public/traces`, `/observations`, `/sessions`) are disabled and traces are
ingested only through OTLP. So "did it work?" cannot be answered by reading
traces back — it has to be answered by observing the export itself.

This runs the real CLI through a transparent proxy that forwards every request to
the real Langfuse and records method/path/status/body. That proves:

  1. the SDK really posts an OTLP payload (not a legacy /ingestion call, which a
     v4 events_only deployment rejects),
  2. the server actually accepts it (2xx), and
  3. the CLI starts with tracing enabled and exits cleanly after flushing.

Usage:
  python3 tests/e2e-langfuse-pty.py            # uses $LANGFUSE_BASE_URL or config
"""
import gzip
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Real Langfuse (from ~/.agents/config.yaml). Override with LANGFUSE_BASE_URL.
REAL_BASE = os.environ.get(
    'LANGFUSE_BASE_URL',
    'http://dolphin.enflame.cn/langfuse')
PUBLIC_KEY = os.environ.get('LANGFUSE_PUBLIC_KEY',
                            'pk-lf-e92ed57f-0c4e-4ca8-a80a-b9325c2ca61c')
SECRET_KEY = os.environ.get('LANGFUSE_SECRET_KEY',
                            'sk-lf-a526e7bc-a300-4fde-b939-9b527af0945a')

REAL_ORIGIN = re.match(r'^(https?://[^/]+)', REAL_BASE).group(1)

CAPTURED = []
LOCK = threading.Lock()
PORT = None


def free_port():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); p = s.getsockname()[1]; s.close(); return p


class Proxy(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *a):
        pass

    def _read_body(self):
        """Read the request body, honouring chunked transfer encoding.

        The Langfuse OTel exporter streams its protobuf/JSON payload with
        `Transfer-Encoding: chunked`, so `Content-Length` is absent and a naive
        read gets 0 bytes (which then looks like an empty, failed export).
        """
        if 'chunked' in (self.headers.get('Transfer-Encoding') or '').lower():
            chunks = []
            while True:
                line = self.rfile.readline().strip()
                if not line:
                    break
                try:
                    size = int(line.split(b';')[0], 16)
                except ValueError:
                    break
                if size == 0:
                    self.rfile.readline()
                    break
                chunks.append(self.rfile.read(size))
                self.rfile.readline()
            return b''.join(chunks)
        length = int(self.headers.get('Content-Length') or 0)
        return self.rfile.read(length) if length else b''

    def _forward(self, method):
        body = self._read_body()
        # REAL_BASE already contains the deployment path prefix (/langfuse), and
        # so does the incoming path — so forward to the ORIGIN plus the path as
        # received. Concatenating REAL_BASE + path would duplicate the prefix
        # and hit a 404 (that is exactly the bug this proxy first reproduced).
        target = REAL_ORIGIN + self.path

        req = urllib.request.Request(target, data=body if body else None, method=method)
        for h in ('Content-Type', 'Content-Encoding', 'Authorization', 'User-Agent',
                  'x-langfuse-sdk-name', 'x-langfuse-sdk-version', 'x-langfuse-public-key'):
            if h in self.headers:
                req.add_header(h, self.headers[h])

        t0 = time.time()
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                status = r.status
                resp = r.read()
        except urllib.error.HTTPError as e:
            status = e.code
            resp = e.read()
        except Exception as e:
            status = -1
            resp = f'{type(e).__name__}: {e}'.encode()

        # Count OTLP spans in the payload (gzip or plain JSON).
        raw = body
        if (self.headers.get('Content-Encoding') or '').lower() == 'gzip':
            try:
                raw = gzip.decompress(body)
            except Exception:
                pass
        span_count = 0
        span_names = []
        try:
            payload = json.loads(raw.decode('utf-8', 'replace'))
            for rs in payload.get('resourceSpans', []):
                for ss in rs.get('scopeSpans', []):
                    for sp in (ss.get('spans') or []):
                        span_count += 1
                        span_names.append(sp.get('name') or '?')
        except Exception:
            pass

        with LOCK:
            CAPTURED.append({
                'method': method,
                'path': self.path,
                'status': status,
                'req_bytes': len(body),
                'resp_bytes': len(resp),
                'spans': span_count,
                'span_names': span_names,
                'ms': round((time.time() - t0) * 1000, 1),
                'resp_head': resp[:200].decode('utf-8', 'replace'),
            })

        self.send_response(status if status > 0 else 502)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(resp)))
        self.end_headers()
        self.wfile.write(resp)

    def do_POST(self):
        self._forward('POST')

    def do_GET(self):
        self._forward('GET')


def main():
    global PORT
    PORT = free_port()
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), Proxy)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    proxy_base = f'http://127.0.0.1:{PORT}/langfuse'
    print(f'transparent proxy: {proxy_base}  ->  {REAL_BASE}')

    AH = tempfile.mkdtemp(prefix='e2e_lf_')
    os.makedirs(f'{AH}/sessions', exist_ok=True)
    os.makedirs(f'{AH}/tasks', exist_ok=True)

    # A local mock LLM so the run needs no real model.
    llm_port = free_port()

    class LLM(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, *a):
            pass

        def do_POST(self):
            n = int(self.headers.get('Content-Length') or 0)
            self.rfile.read(n)
            resp = {
                "id": "chatcmpl-mock", "object": "chat.completion", "created": 0,
                "model": "mock", "choices": [{"index": 0, "message": {
                    "role": "assistant", "content": "OK"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7},
            }
            data = json.dumps(resp).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    threading.Thread(target=ThreadingHTTPServer(('127.0.0.1', llm_port), LLM).serve_forever,
                     daemon=True).start()

    open(f'{AH}/config.yaml', 'w').write(
        'agent:\n  max_steps: 4\n  temperature: 0\n'
        'memory:\n  enabled: false\n'
        f'tracing:\n  enabled: true\n'
        f'  public_key: "{PUBLIC_KEY}"\n  secret_key: "{SECRET_KEY}"\n'
        f'  base_url: "{proxy_base}"\n  environment: e2e-verify\n'
        f'  capture_content: true\n')

    use_real_llm = os.environ.get('USE_REAL_LLM') == '1'
    if use_real_llm:
        # Use the machine's real model config (models.json + active profile), so
        # the trace is produced by a genuine LLM call, not a mock.
        real_home = os.path.expanduser('~/.agents')
        for f in ('models.json',):
            src = os.path.join(real_home, f)
            if os.path.exists(src):
                shutil.copy2(src, os.path.join(AH, f))
        # Keep the real LLM credentials/profile, but keep OUR tracing config.
        real_cfg = open(os.path.join(real_home, 'config.yaml')).read()
        keep = [ln for ln in real_cfg.split('\n')
                if not re.match(r'^\s*(tracing:|  public_key:|  secret_key:|  base_url:|  environment:|  capture_content:|    - code-agent)', ln)]
        keep.insert(0, 'agent:\n  max_steps: 4')
        keep.append('memory:\n  enabled: false')
        keep.append(f'tracing:\n  enabled: true\n'
                    f'  public_key: "{PUBLIC_KEY}"\n  secret_key: "{SECRET_KEY}"\n'
                    f'  base_url: "{proxy_base}"\n  environment: e2e-verify\n'
                    f'  capture_content: true\n')
        open(os.path.join(AH, 'config.yaml'), 'w').write('\n'.join(keep))

    CLI = os.environ.get('CLI_JS', 'build/agent-cli.js')
    env = {
        'AGENT_HOME': AH, 'HOME': AH, 'PATH': os.environ['PATH'],
        'TERM': 'dumb', 'NO_COLOR': '1',
        'LLM_PROVIDER': 'openai', 'LLM_MODEL': 'mock-model',
        'OPENAI_API_KEY': 'k', 'LLM_API_BASE': f'http://127.0.0.1:{llm_port}/v1',
        # Force the proxy even if a real key leaks in from the environment.
        'LANGFUSE_BASE_URL': proxy_base,
    }
    # Do NOT inherit real LANGFUSE_* creds from the shell.
    for k in ('LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'LANGFUSE_HOST'):
        env.pop(k, None)

    print('running a real CLI task with tracing enabled...')
    llm_args = [] if use_real_llm else ['--mode', 'ask']
    if not use_real_llm:
        env.update({'LLM_PROVIDER': 'openai', 'LLM_MODEL': 'mock-model',
                    'OPENAI_API_KEY': 'k', 'LLM_API_BASE': f'http://127.0.0.1:{llm_port}/v1'})
    task = 'reply with exactly: OK' if use_real_llm else 'run one small task'
    p = subprocess.run(
        ['node', CLI, '--batch', *llm_args, '--memory', 'off', '--tracing', 'on', task],
        env=env, cwd=os.getcwd(), capture_output=True, text=True, timeout=240)

    out = re.sub(r'\x1b\[[0-9;]*[A-Za-z]', '', (p.stdout or '') + (p.stderr or ''))
    print(f'  exit={p.returncode}')

    with LOCK:
        captured = list(CAPTURED)

    print('\n--- captured HTTP calls to Langfuse ---')
    if not captured:
        print('  (none)')
    for c in captured:
        print(f"  {c['method']:4} {c['path'][:70]:70} -> {c['status']:3}  "
              f"{c['req_bytes']:6}B  spans={c['spans']}  {c['ms']}ms")
        if c['status'] >= 400:
            print(f"       body: {c['resp_head'][:160]}")
        if c.get('span_names'):
            print(f"       spans: {c['span_names']}")

    print('\n--- CLI tracing status lines ---')
    for line in out.split('\n'):
        if 'TRACING' in line or 'Langfuse' in line:
            print('  ', line.strip()[:200])

    # -------- assertions --------
    FAILS = []

    def check(c, m):
        print(('  PASS: ' if c else '  FAIL: ') + m)
        if not c:
            FAILS.append(m)

    print()
    check(p.returncode == 0, f'the CLI run completed (exit={p.returncode})')
    check('tracing enabled' in out or 'Langfuse' in out,
          'the CLI reported tracing as enabled')

    otlp = [c for c in captured if '/api/public/otel/v1/traces' in c['path']]
    legacy = [c for c in captured if '/api/public/ingestion' in c['path']]
    check(len(otlp) >= 1,
          f'an OTLP export to /api/public/otel/v1/traces happened ({len(otlp)} call(s))')
    check(not legacy,
          'no legacy /api/public/ingestion call (a v4 events_only server rejects those)')
    if otlp:
        accepted = [c for c in otlp if 200 <= c['status'] < 300]
        check(bool(accepted),
              f'the server ACCEPTED the export (status {[c["status"] for c in otlp]})')
        total_spans = sum(c['spans'] for c in otlp)
        check(total_spans > 0, f'the payload carried real spans (spans={total_spans})')

    print()
    print('RESULT:', 'ALL PASSED' if not FAILS else f'{len(FAILS)} FAILED')
    for f in FAILS:
        print('  -', f)
    shutil.rmtree(AH, ignore_errors=True)
    return 1 if FAILS else 0


if __name__ == '__main__':
    sys.exit(main())
