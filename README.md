# CodeAgent

AI coding agent CLI, built on VS Code architecture with multi-provider LLM support and Cursor-compatible skills.

## Features

- **Multi-mode**: Agent (full autonomy), Plan (implementation planning), Ask (read-only Q&A)
- **Multi-provider**: OpenAI, Anthropic, Ollama, and any OpenAI-compatible API (DeepSeek, etc.)
- **YAML config with profiles**: No more juggling environment variables
- **Cursor-compatible Skills**: Load SKILL.md and .mdc rules to extend agent capabilities
- **Streaming output**: Real-time token display
- **Parallel agents**: Run multiple tasks concurrently
- **Headless batch mode**: `--batch` for cron/CI — no TTY, deterministic exit codes, lock + log + JSON result
- **MCP tools**: Load external MCP servers (streamableHttp / stdio) and expose their tools to the agent
- **Langfuse observability**: Optional tracing of every task, step, LLM call and tool call
  (model + token usage per generation, secret masking, fail-open) — see `USAGE.md`
- **Self-evolution (RSI)**: `agent_self_scan` turns your own run history into facts
  (failures grouped by normalized error, run signals), and `agent_release` publishes a fix
  through a checked gate (version bump → tests → pack → smoke → commit → optional push)
  that aborts on the first failure — see `docs/self-evolve.md`
- **Single-file CLI**: 170 KB minified; the only runtime dependencies are the optional
  Langfuse/OpenTelemetry packages, which are lazy-loaded and skipped when tracing is off

## Quick Start

```bash
# Install from GitHub Releases
npm install -g https://github.com/zhouronghua/code-agent/releases/latest/download/zhouronghua-code-agent-0.3.36.tgz

# Or install from GitHub Packages (this repo's npm registry)
npm config set @zhouronghua:registry https://npm.pkg.github.com
npm install -g @zhouronghua/code-agent   # requires a PAT with read:packages

# Create config
mkdir -p ~/.agents
cp $(npm root -g)/@zhouronghua/code-agent/config.template.yaml ~/.agents/config.yaml
# Edit config.yaml: fill in your API key

# Run
code-agent "write a hello world in Python"
code-agent --mode plan "design a REST API"
code-agent --mode ask "explain the project structure"
```

## Usage

```
code-agent [options] "task description"

Options:
  --mode <agent|plan|ask>     Set agent mode (default: agent)
  --stream                    Enable streaming output
  --parallel "t1" "t2"        Run tasks in parallel
  --profile <name>            Use a config profile
  --profiles                  List available profiles
  --skills                    List loaded skills
  --use-skill <name>          Activate a skill for this session
  --session <id>              Resume a specific session by ID
  --resume                    Resume the most recent session
  --sessions                  List saved sessions
  --delete-session <id>       Delete a session
  --tasks                     List saved task logs
  --task <id>                 View a specific task log
  --delete-task <id>          Delete a task log
  --temperature <float>       Override sampling temperature (default from config)
  --top-k <int>               Override top-k sampling; 0 = provider default
  --memory <on|off>           Force shared agent memory on/off for this run
  --batch                     Headless: run the task(s), then exit (no REPL)
  --batch-log <file>          Also append all run output to <file>
  --batch-result <file>       Write a JSON result summary to <file>
  --batch-timeout <seconds>   Overall wall-clock limit (0 = unlimited)
  --lock <file>               Skip the run if another process holds the lock
  --cwd <dir>                 Change working directory before running
  --step-timeout <ms>         Override the per-tool-call timeout
  --mcp <off|on|a,b>          Load MCP servers (on = config.yaml + mcp.json)
  --mcp-tools <a,b,c>         Only expose these MCP tools
  --help                      Show help
  --version, -v               Show version
```

See [USAGE.md](USAGE.md) for full documentation including configuration, skills, distribution, and more.

## Architecture

```
src/vs/workbench/
  services/agent/           # Core models, service interface, LLM providers
  contrib/agent/            # Agent loop, tools, context, skills, config
vs-core/
  base/common/              # VS Code API shims (event, lifecycle, uri, etc.)
  platform/                 # Service interfaces (file, search, terminal)
  node-runtime/             # Node.js service implementations + CLI entry
```

Built with TypeScript, bundled with esbuild into a single executable JS file.

## Build

```bash
npm install
npm run build              # Development build
npm run build:release      # Production build (minified)
npm run build:portable-elf # Single-file ELF binary (Node.js bundled, ~33MB, no shell deps)
npm run build:portable     # Single-file shell-launcher binary (Node.js bundled, ~29MB)
npm run verify:portable    # Prove the artifact runs with no node/npm on PATH
npm run pack               # Create distributable .tgz
```

Offline-friendly distribution: `build/agent-cli.js` is a zero-dependency single JS
file that only needs `node >= 18` on the target. If the target machine has no
Node.js / no internet (cannot `npm install`), build a self-contained executable and
copy it over:

- `npm run build:portable-elf` → `build/code-agent-linux-x64`, a statically linked
  ELF with the Node runtime embedded (no `bash`/`tar`/`gzip` needed on the target),
- `npm run build:portable` → `build/code-agent-portable-linux-x64`, a shell launcher
  with the same payload (needs `bash`/`tar`/`gzip`, which every Linux has).

Both extract the embedded runtime into `${XDG_CACHE_HOME:-~/.cache}/codeagent-run/`
on first run and reuse it afterwards. See `docs/portable-binary.md` for the design,
the verification evidence, and why Node's official SEA / `pkg` are not used here.

## License

MIT
