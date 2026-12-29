# Multi-Agent Workflow (3 isolated agents + 2-reviewer voting)

`--multi-agent` runs a list of independent work items through **three isolated
agent slots**. Each slot works on one item; the **other two** agents review it.
A work is only finalized after **both reviewers vote `+1`**. A `-1` carries a
reason that is fed back to the worker so it can improve and be re-reviewed.

**Multi-agent is the DEFAULT.** A single task still gets three agents: one
works on it and the other two act as assistants, independently reviewing the
change. Turn it off with `--no-multi-agent` (or `multi_agent.enabled: false`)
to run the classic single-agent loop.

```
Round N (up to 3 works)
  slot 0 ── work w1 ──┐
  slot 1 ── work w2 ──┤   each work is reviewed by the OTHER two slots
  slot 2 ── work w3 ──┘
        │
        ├─ both reviewers +1 ──► worker finalizes
        │                         gerrit: commit + push refs/for/<branch>
        │                         gitee : branch + push + MR + `ci go` + monitor CI
        │
        └─ any reviewer -1 ────► reason fed back to worker → revise → re-review
                                  (up to max_review_rounds; then status=rejected)

Next round: remaining works (fewer than 3 → unassigned slots still exist and review)
```

## Usage

```bash
# Default: one task → 1 worker + 2 reviewers
code-agent "fix the dot kernel"

# Positional tasks (each becomes a work item)
code-agent "work 1" "work 2" "work 3"

# Structured work items (target/repo/branch drive the finalize step)
code-agent --works-file works.json

# Classic single-agent loop
code-agent --no-multi-agent "single-agent task"

# Isolation overrides
code-agent \
  --isolation worktree \
  --isolation-root .multi-agent \
  --python-path /opt/venv \
  --preload-libs /opt/tops/lib/libgcusim5.so \
  --library-paths /opt/tops/lib \
  --isolation-env INTERNAL_GCU_SIM=DRACO,ENABLE_GCU_SIM_FLASH=1 \
  "work 1" "work 2" "work 3"
```

In the interactive REPL, every prompt goes through the same 3-slot workflow by
default (one work item → 1 worker + 2 reviewers). The last terminal row is a
**pinned footer** (status + prompt + input) that agent output can never scroll
away; in the multi-agent split-screen TUI the same row is the input line, and
anything typed there is queued as a new work item for the next round.

**Leaving the multi-agent TUI**: `exit` / `quit` / `q` (and their `/exit`,
`/quit` forms) or **Ctrl+C** cancel the run and leave immediately — they do not
wait for the current round to finish. The in-flight slot AgentLoops are
cancelled, the alternate screen is restored, and the process exits (0 for the
exit words, 130 for Ctrl+C). When the workflow was started from the REPL, the
same keys cancel the run and hand the screen back to the REPL prompt.

**Terminal state is restored on the way out.** The TUI saves the input stream's
raw-mode state before it starts and puts it back after its own readline closes:
a standalone run returns to canonical mode (so the shell echoes and wraps
normally), while a run started from the REPL leaves raw mode ON for the pinned
footer. While the TUI owns the screen the REPL's readline ignores `line` /
`SIGINT`, so Ctrl+C cancels the run instead of killing the REPL.

Three details that used to leave the shell broken:

* `readline.close()` **pauses** the shared stdin stream. Without resuming it the
  owner (the REPL footer's readline) never got another keypress — the prompt was
  on screen but Enter did nothing — and node exited as soon as the event loop
  drained. `stop()` now resumes the input.
* Node runs **no** `exit` handlers for a signal-terminated process, and with
  tracing off nothing installed a SIGINT/SIGTERM handler, so `kill` (or Ctrl+C
  on a cooked terminal) left the alternate screen up, the cursor hidden and the
  footer's scroll region set (Enter stopped producing newlines in the shell).
  `terminalState.ts` installs both an `exit` hook and signal handlers that leave
  the alternate screen, reset the scroll region and show the cursor.
* Output is **not** confined to a DECSTBM scroll region any more: terminals
  discard lines scrolled out of a region, so the scrollback was empty and the
  mouse wheel could only show the last page. Output scrolls normally now, and
  Up/Down walk the input history (bash semantics).

**Session id**: every run owns a session in the normal session store. Its id is
printed at start and again on exit (including Ctrl+C / `exit`):

```
[SESSION] multi-agent session session_1798184940725_fz4kyr — continue with `code-agent --session session_1798184940725_fz4kyr`
```

`code-agent --session <id>` (or `--resume` for the latest session in this
directory) reloads the run: works that are already `approved` are skipped (their
patch files stay on disk), the rest are re-queued and run again. New tasks
passed alongside `--session` are appended as extra work items. The run state
(works, per-work status, patch files, slot workspaces, isolation root) is stored
on the session as `multiAgent`.

`works.json`:

```json
[
  {
    "id": "w1",
    "title": "Fix dot kernel",
    "description": "…",
    "target": "gerrit",
    "repo": "kurama",
    "branch": "main"
  },
  {
    "id": "w2",
    "title": "Add caps op",
    "description": "…",
    "target": "gitee",
    "repo": "sw/caps",
    "branch": "master"
  }
]
```

`target` is `gerrit`, `gitee`, or `none` (default). The finalize prompt tells
the worker exactly what to do for each target:

- **gerrit**: commit and `git push origin HEAD:refs/for/<branch>`, report the change URL.
- **gitee**: create a branch, push it, create a Merge Request, comment `ci go`,
  monitor CI until it passes, report the MR URL and CI status.
- **none**: no external action — the harness exports the workspace diff as a patch.

**Every approved work leaves a real patch.** Finalize always exports the slot
workspace's diff to `<isolationRoot>/patches/<workId>.patch` (the isolation
scratch dirs `.agent-home` / `.tmp` / `.cache` are excluded) and reports the
path in the TUI, the result summary and `--batch-result`. A work whose
workspace has no change is **not** reported as approved: finalize fails with
`no changes in the isolated workspace — nothing to patch`, so "APPROVED" always
means there is something to apply.

## Isolation

Every slot gets its own workspace and its own environment, so one agent's edits,
caches or preloaded libraries never leak into another. The default isolation
root is **outside the repository** (`~/.agents/multi-agent/<repo>-<hash>`), so
the main working tree is never polluted by the agents' workspaces.

| Layer | Per-slot value |
|---|---|
| Workspace | `<root>/agent-<n>` (git worktree / copy / dir / container) |
| `HOME` / `AGENT_HOME` | `<workspace>/.agent-home` |
| `TMPDIR` | `<workspace>/.tmp` |
| `TRITON_CACHE_DIR` | `<workspace>/.cache/triton` |
| `VIRTUAL_ENV` / `PYTHONPATH` / `PATH` | from `python_path` |
| `LD_PRELOAD` | from `preload_libs` |
| `LD_LIBRARY_PATH` | from `library_paths` |
| `AGENT_SLOT` / `AGENT_WORKSPACE` | slot index / workspace path |
| extra env | `isolation.env` (applied last, overrides everything) |

Isolation modes:

- `worktree` (default): `git worktree add --detach <workspace> HEAD` — own
  checkout + index, shared object store; the base repo's working tree is never
  touched and one slot's `git commit` never moves another slot's HEAD. Falls
  back to `copy` when the base dir is not a git repo (or has no HEAD yet).
- `copy`: copy the base dir (including `.git`, so `git diff` / commit / push
  still work in finalize; `node_modules` and the isolation root are skipped).
- `dir`: empty workspace directory.
- `container`: populate the workspace (worktree/copy), then
  `docker run -d --name … -v <workspace>:/workspace -w /workspace <image> sleep infinity`;
  commands run through `docker exec` with the isolation env forwarded.

## Split-screen UI

On a TTY the CLI switches to an alternate screen and splits the terminal into
**one pane per agent**, so each agent's output is printed separately. A status
bar at the bottom always shows the overall information:

```
 Multi-Agent Workflow | round 1 | works 1/3 | approved 1
┌─ agent-1 [WORKING w1] ─────┐┌─ agent-2 [REVIEWING w1] ───┐┌─ agent-3 [IDLE] ───────────┐
│ ▶ working on w1            ││ reviewing w1 (round 1)     ││ --- round 1: w1, w2, w3 ---│
│ ...                        ││ review w1 → +1: ok         ││                            │
└────────────────────────────┘└────────────────────────────┘└────────────────────────────┘
──────────────────────────────────────────────────────────────────────────────────────────
cwd: /work/repo | root: /work/repo/.multi-agent | agent-1: WORKING w1 | agent-2: REVIEWING w1 | agent-3: IDLE | approved 1/3
```

- Wide terminals (≥ 100 cols) show the 3 panes side by side; narrower ones stack
  them vertically.
- The status bar shows the working path (`cwd`), the isolation root, every
  agent's current status (`IDLE` / `WORKING` / `REVIEWING` / `REVISED` /
  `FINALIZING` / `DONE` / `REJECTED` / `FAILED`) and the approved count.
- The **last row is a pinned input line** (`> ` + typed text). It is redrawn on
  every frame, so agent output in the panes can never scroll it away. Anything
  typed there is queued as a new work item for the next round; `/quit` cancels
  after the current round.
- When stdout is not a TTY (piped / CI) or `--no-tui` is passed, the same events
  are printed as plain line logs instead.

## Configuration (`config.yaml`)

```yaml
multi_agent:
  enabled: true             # default on; --no-multi-agent turns it off
  agents: 3
  max_review_rounds: 3
  isolation:
    mode: worktree
    root_dir: .multi-agent
    container_image: code-agent:latest
    python_path: /opt/venv
    preload_libs:
      - /opt/tops/lib/libgcusim5.so
    library_paths:
      - /opt/tops/lib
    env:
      INTERNAL_GCU_SIM: DRACO
      ENABLE_GCU_SIM_FLASH: "1"
```

CLI flags override the config file.

## Result

`--batch-result <file>` writes a JSON summary:

```json
{
  "mode": "multi-agent",
  "sessionId": "session_1798184940725_fz4kyr",
  "isolation": { "mode": "worktree", "rootDir": "…/.multi-agent" },
  "slots": [{ "index": 0, "name": "agent-1", "workspaceDir": "…" }],
  "results": [
    {
      "workId": "w1",
      "status": "approved",
      "workerSlot": 0,
      "rounds": 1,
      "verdicts": [
        { "reviewerSlot": 1, "vote": 1, "reason": "ok", "round": 1 },
        { "reviewerSlot": 2, "vote": 1, "reason": "ok", "round": 1 }
      ],
      "finalize": { "success": true, "patchFile": "…/patches/w1.patch" }
    }
  ]
}
```

Exit code is `0` when every work is `approved`, `1` otherwise.

## Sessions & errors

Every prompt a slot runs (work, review, finalize) is persisted to that slot's
**own** session store — `<workspace>/.agent-home/sessions` — so slots never
overwrite each other's history and a failed slot can be inspected/resumed
afterwards. The session name is `multi-agent <slot> <label>` (e.g.
`multi-agent agent-1 work-1`, `multi-agent agent-2 review work-1`).

The **run itself** also has a session in the normal store (`~/.agents/sessions`):
its id is printed at start and on exit (including Ctrl+C), and `--session <id>`
resumes the run from the breakpoint (see "Session id" above).

When a run ends with an error, the error is recorded on the session itself
(`error` field) and surfaced in three more places:

- the `work-done` event / TUI line (`✗ failed w1: <error>`),
- the review prompt (`## Worker error`), so the other two agents see WHY the
  worker failed instead of reviewing an empty summary,
- the work result (`IWorkResult.error`), printed by `printMultiAgentResult`
  and written to `--batch-result`.

## Implementation

| File | Role |
|---|---|
| `src/vs/workbench/contrib/agent/common/agentMultiAgent.ts` | Isolation env, verdict parser, 3-slot orchestrator (pure, unit-testable) |
| `src/vs/workbench/contrib/agent/common/agentMultiAgentTui.ts` | Pure split-screen layout: panes, status bar, width-aware text |
| `vs-core/node-runtime/multiAgentRunner.ts` | Real `AgentLoop` slot runner: work / review / finalize prompts |
| `vs-core/node-runtime/multiAgentTui.ts` | Live TUI controller (alternate screen, resize, throttled redraw) |
| `vs-core/node-runtime/main.ts` | `--multi-agent` CLI flags + `runMultiAgentMode` |
| `tests/multi-agent.test.ts` | Isolation, verdict parsing, voting/revision/rounds, prompts, TUI layout |
