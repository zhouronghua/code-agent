# Multi-Agent Workflow (一拖 N: orchestrator + 3 isolated agents + 2-reviewer voting)

`--multi-agent` runs a list of independent work items through **three isolated
agent slots**. Each slot works on one item; the **other two** agents review it.
A work is only finalized after **both reviewers return `PASS`**. A `FAIL`
carries concrete issues that are fed back to the worker so it can improve and
be re-reviewed.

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
        ├─ both reviewers PASS ──► worker finalizes
        │                          gerrit: commit + push refs/for/<branch>
        │                          gitee : branch + push + MR + `ci go` + monitor CI
        │
        ├─ any reviewer FAIL ────► issues fed back to worker → revise → re-review
        │                          (up to max_review_rounds; then status=rejected)
        │
        └─ INCONCLUSIVE ─────────► probe round: re-review the SAME output with the
                                   reviewer's next_probe (the worker is NOT asked
                                   to change code — nobody could verify it yet)

Next round: remaining works (fewer than 3 → unassigned slots still exist and review)
```

## Why this shape (一拖 N)

The design follows the practice write-up *从单 Agent 到多 Agent*:

- **A single agent loses focus.** Its context grows until decisions drift and
  the goal wanders. Splitting the task keeps each agent's context short and its
  decisions focused — at the cost of a few extra dispatches.
- **大而全拆成小而精，调度为主.** One scheduler decomposes, dispatches and
  aggregates; sub-agents do single-point work with a narrow scope.
- **The scheduler only aggregates "conclusion + artifact paths".** It never
  needs the domain detail, so its own context stays small.
- **When NOT to use it.** A simple, single-point problem is better served by
  ONE agent. `--auto-route` (or `multi_agent.auto_route: true`) routes those
  prompts to the single-agent loop and keeps the 3-slot workflow for long /
  cross-domain / cross-repo tasks.

## Usage

```bash
# Default: one task → 1 worker + 2 reviewers
code-agent "fix the dot kernel"

# 一拖 N: let the orchestrator split ONE task into sub-tasks first
code-agent --decompose "add 2D instruction support to triton"

# Route simple prompts to the single-agent loop (only complex tasks go 3-slot)
code-agent --auto-route "what does this flag do"

# Positional tasks (each becomes a work item)
code-agent "work 1" "work 2" "work 3"

# Structured work items (target/repo/branch drive the finalize step)
code-agent --works-file works.json

# Classic single-agent loop
code-agent --no-multi-agent "single-agent task"

# Review a finished run's audit trail (no id = list the traces on disk)
code-agent --trace-show
code-agent --trace-show <sessionId>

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
  max_review_rounds: 5      # maker-checker cap (was 3)
  auto_route: false         # true = simple prompts run single-agent
  decompose: false          # true = split one task into sub-tasks (一拖 N)
  max_works: 3              # max sub-tasks the decomposition may produce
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

## Review contract (PASS / FAIL / INCONCLUSIVE)

A reviewer answers with a structured verdict, not a bare `+1`:

```
VERDICT: PASS | FAIL | INCONCLUSIVE
Reason: <one line>
CHECKS:
- c1 | criterion: <what must hold> | result: PASS|FAIL | expected: <...> | actual: <...> | evidence: <file:line or cmd exit=0>
ISSUES:
- i1 | where: <file:line> | problem: <what is wrong> | needs: <what the worker must change>
BLOCKED_BY: <only for INCONCLUSIVE: what you could not verify>
NEXT_PROBE: <only for INCONCLUSIVE: the read-only check that would settle it>
```

The legacy `VOTE: +1` / `VOTE: -1` form is still parsed, so an older prompt or a
model that ignores the format keeps working.

| Rule | Why |
|---|---|
| **Only `PASS` approves.** `INCONCLUSIVE` is never an approval. | "nobody could verify it" must not read as "it is fine". |
| **No evidence, no PASS.** A `PASS` that cites no check, no `file:line`, no command and no test tally is downgraded to `INCONCLUSIVE`. | A rubber-stamp review is worse than no gate. |
| **Contradictions fail closed.** `VERDICT: PASS` next to a `-1` is a `FAIL`. | The conservative verdict wins. |
| **The worker summary is a claim, not evidence.** The review prompt labels it that way and points the reviewer at the artifact files. | Anti-anchoring: the reviewer verifies instead of paraphrasing. |
| **A revision that changes nothing stops the loop.** | Another round would repeat the same verdict. |
| **At most 5 rounds** (`max_review_rounds`). | After the cap the work is reported, not spun forever. |

### Graph branch: INCONCLUSIVE → probe round

`INCONCLUSIVE` means *nobody could verify the work*, not *the work is wrong*.
Sending it back to the worker as a code change is the wrong move, so the
orchestrator takes a different branch: it re-reviews the **same** output with
the reviewer's own `NEXT_PROBE` (one probe round per work). Only if the probe
still cannot decide does the normal revise path run.

## Scope + artifacts (小而精)

- **Scope.** A work item may carry `scope: ['kurama', 'gcusim']`. The worker
  prompt states it and tells the agent not to expand into other components —
  another agent owns them.
- **Artifacts on disk.** The worker writes its verification logs to
  `<isolationRoot>/artifacts/<workId>/` (outside every slot workspace, so the
  reviewers can read them). The review prompt points there: the reviewer reads
  the files instead of trusting the summary.
- **Dependencies.** A work item may carry `dependsOn: ['s1']`. Independent
  works run in parallel in the same batch; a dependent work waits for the next
  batch. A dependency that finished without approval **blocks** the dependent
  (it would build on a missing input), and a dependency cycle is reported
  instead of deadlocking.

## 一拖 N: task decomposition

`--decompose` (or `multi_agent.decompose: true`) adds one LLM call in front of
the workflow: the orchestrator splits ONE task into a handful of narrow
sub-tasks, each with its own `scope` and `dependsOn`, and the 3-slot workflow
runs those. The reply is parsed tolerantly (fenced block, prose around the
array, missing fields); an unparseable reply falls back to running the task as
a single work item, so decomposition can never fail a run.

### Multi-repo tasks: one agent per repository

A task that spans **several repositories** is split automatically — no
`--decompose` needed. `detectRepositories()` finds the repos named in the
prompt (known repo names + absolute/home paths), and when there are two or
more the orchestrator creates **one sub-task per repository**, each with its
own `repo`, its own isolated workspace and its own context:

```
[DECOMPOSE] multi-repo task (kurama, gcusim) — splitting into one sub-task per repository
```

The worker prompt then carries an explicit **repository boundary** ("this
sub-task owns `kurama`; do NOT modify any other repository"). One agent
carrying every repo's context is exactly the pollution the split exists to
avoid.

## Routing: when is multi-agent worth it?

`--auto-route` (or `multi_agent.auto_route: true`) sends simple, single-point
prompts to the single-agent loop and keeps the 3-slot workflow for long /
cross-domain / cross-repo tasks:

| Prompt | Route |
|---|---|
| `什么是 multi-agent？` | single agent (short concept question) |
| `fix the dot kernel` | single agent (short, single-point) |
| `改 kurama 的 gemm 指令` | single agent (one repo, single point) |
| `改 kurama 的 gemm 指令，再改 gcusim 的 flash 实现` | multi-agent (multi-repo) |
| `先编译 gcusim 然后验证 caps` | multi-agent (chain) |
| `排查 kurama 的 gemm 指令并验证 gcusim 仿真结果` | multi-agent (cross-domain) |
| `用多 agent 帮我做这个` | multi-agent (explicit) |
| `/help` | single agent (slash command) |

`--multi-agent` / `--no-multi-agent` always win over the heuristic.

## Audit trail (trace)

Every run writes an append-only trace next to the slot workspaces:

```
<isolationRoot>/trace/<sessionId>/
  trace.jsonl    one event per line (crash-safe)
  MARKDOWN.md    re-rendered after every append, for humans
  meta.json      goal, works, isolation, result
```

Events: `task_start`, `step_start`, `dispatch`, `return`, `review`, `retry`,
`decision`, `artifact`, `task_end`. The session hint prints the directory, and
`code-agent --trace-show <sessionId>` prints the markdown plus a summary and
the single next action; a bare `--trace-show` lists the traces on disk.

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
| `src/vs/workbench/contrib/agent/common/agentMultiAgent.ts` | Isolation env, structured verdict parser + evidence gate, routing heuristic, 3-slot orchestrator with dependency graph (pure, unit-testable) |
| `src/vs/workbench/contrib/agent/common/agentMultiAgentTrace.ts` | Append-only audit trail: JSONL + MARKDOWN + meta, summary, next action |
| `src/vs/workbench/contrib/agent/common/agentMultiAgentTui.ts` | Pure split-screen layout: panes, status bar, width-aware text |
| `vs-core/node-runtime/multiAgentPlanner.ts` | 一拖 N decomposition: prompt + tolerant JSON parser |
| `vs-core/node-runtime/multiAgentRunner.ts` | Real `AgentLoop` slot runner: work / review / finalize prompts |
| `vs-core/node-runtime/multiAgentTui.ts` | Live TUI controller (alternate screen, resize, throttled redraw) |
| `vs-core/node-runtime/main.ts` | `--multi-agent` / `--decompose` / `--auto-route` / `--trace-show` + `runMultiAgentMode` |
| `tests/multi-agent.test.ts` | Isolation, verdict parsing + gate, voting/revision/rounds, probe branch, dependencies, trace, decomposition, routing, prompts, TUI layout |
