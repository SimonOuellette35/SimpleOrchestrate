# SimpleOrchestrate

A minimal UI for orchestrating [Claude Code](https://www.claude.com/product/claude-code) agent instances with an **explicit task dependency system**.

Create work tickets, wire up dependencies between them, press **Work**, and watch Claude Code agents spawn in parallel for every task whose dependencies are already satisfied. No queue plugins, no YAML pipelines, no hidden magic — just tickets, arrows between them, and a button.

## Why

Claude Code is powerful at executing a single task end-to-end, but real projects are made of many tasks with ordering constraints: "figure out if X exists → if it does, implement it", "run the migration → then update the seed data → then regenerate fixtures", etc.

Orchestrating this by hand means either running one task at a time, or firing off several in parallel and manually tracking which ones finished before you start the next. SimpleOrchestrate gives you the smallest possible wrapper around this workflow:

- **Tickets are prompts.** A task is just a title and a prompt for Claude Code.
- **Dependencies are explicit.** You pick them from a checkbox list. A task only starts once every dependency is `completed`.
- **Parallelism is automatic.** When you press Work, every currently-unblocked task spawns at once. When one finishes, its dependents are re-evaluated and spawned too.
- **No agent waits for user input.** Agents run with `--permission-mode bypassPermissions` and `-p` (print mode) so they never ask for confirmation.

## Features

- **Task ticket UI** — create tasks with a title, prompt, and any number of dependencies on existing tasks.
- **Dependency tree** — tasks are rendered as a tree, nesting each dependent under its parent with an arrow, so the flow is visible at a glance.
- **Status lights** — every task row shows a colored light: running, waiting on dependency, scheduled (**Start at** in the future), idle (ready for **Work**), review, completed, failed/blocked, archived — see **Task states** below.
- **Parallel dispatcher** — one **Work** button spawns all unblocked **pending** tasks for the **currently selected project** in parallel. Completion triggers re-dispatch. **Stop all** sends SIGTERM to every running agent (all projects). Background scheduling still considers every project, so a due **Start at** time can start work even while you are viewing another project.
- **Task scheduling (optional)** — for **new** tasks, you can set **Start at** to a local date and time. After dependencies are satisfied, the run starts automatically when that time is reached (no need to press Work). Leave it empty to keep the task pending until you press **Work** for that project. You can set or change the time only while the task is still **pending**.
- **Edit panel** — click any task to open it on the left. Edit title, prompt, or dependencies. Running, completed, and in-review tasks are read-only; pending and failed tasks are fully editable.
- **Live terminal console** — full-width terminal panel at the bottom of the page shows the selected task's Claude Code output in real time, parsed from `stream-json` into readable prose (assistant text, tool calls, tool results, final summary with duration and cost).
- **Global model selector** — pick the Claude model once (Opus / Sonnet / Haiku or any custom model ID) and every spawned agent uses it.
- **Projects** — register local folders as projects. The **ticket list and dependencies are per project**; when you change the project in the header, you see only that project’s tasks. The selected project is the working directory for agents spawned for those tasks. Managed via a hamburger menu in the header.
- **Conda environments** — optional. If a conda env is selected, agents are spawned via `conda run -n <env> --no-capture-output claude ...` so they inherit the env's Python/tools.
- **Persistence** — everything is stored in a local `data.json`. No database, no cloud.

## Requirements

- **Node.js** 18+
- **[Claude Code CLI](https://www.claude.com/product/claude-code)** installed and authenticated (`claude` must be on `PATH`)
- **Conda** (optional) if you want to run agents inside a conda environment

## Installation

```bash
git clone https://github.com/SimonOuellette35/SimpleOrchestrate.git
cd SimpleOrchestrate
npm install
npm start
```

Then open `http://localhost:3737`.

Set `PORT=XXXX npm start` to use a different port.

## Usage

1. **Add a project** — click the `☰` button top-left and add the local folder you want the agents to work in.
2. **Pick a model** — top of the header. All agents spawned from this page will use it.
3. **Pick a conda env** (optional) — if your project needs one, select it from the dropdown.
4. **Create tickets** — fill in title + prompt. If the task depends on others, tick them in the "Depends on" list. Optionally set **Start at** to defer automatic start to a specific time; otherwise use **Add task** and run when ready.
5. **Press Work** — top-right. Every **eligible pending task in the current project** with no unsatisfied dependencies spawns immediately. As each one finishes, its dependents get picked up.
6. **Click a ticket** to open its editor and watch its output in the console panel at the bottom.

### Review and follow-up tickets

By default, when a run **succeeds** (exit code 0), the task moves to **review** so you can inspect the work in the log and console. If you enable **Skip review** when creating the task, a success goes straight to **completed** instead.

**If the result is not what you wanted** (whether the run failed outright or it succeeded but the output is wrong):

1. Open the task, then in **Status** choose **failed**.
2. The UI switches to a **new follow-up ticket**: the title is pre-filled (e.g. with “-- fix needed”), the original prompt is quoted for context, and the failed task is pre-selected as a dependency.
3. Type what went wrong in the **Prompt** field (your feedback to the next agent) and click **Add task** to submit the follow-up.

The next run can then use that feedback, still ordered after the original task via the dependency.

### How an agent is spawned

Without a conda env:

```bash
claude -p \
  --model <selected-model> \
  --permission-mode bypassPermissions \
  --output-format stream-json --verbose \
  "<your prompt>"
```

With a conda env:

```bash
conda run -n <env> --no-capture-output \
  claude -p --model <selected-model> \
  --permission-mode bypassPermissions \
  --output-format stream-json --verbose \
  "<your prompt>"
```

The `cwd` is that task’s project directory (each ticket belongs to the project that was selected when you created it). `bypassPermissions` skips all tool-use confirmation prompts so the agent runs fully autonomously. `stream-json` output is parsed on the server into human-readable text and written to `logs/<task-id>.log`, which is what the UI console displays.

## Task states

| State       | Meaning                                                                 |
|-------------|-------------------------------------------------------------------------|
| `pending`   | Waiting. Use **Work** (or a due **Start at** time) to start once deps are satisfied. Without a schedule, auto-start does not run the task. |
| `running`   | A Claude Code agent is currently executing this task.                   |
| `review`    | Agent exited 0; awaiting your approval. Mark **completed** if satisfied, or set **failed** to open a follow-up ticket (see above). If **Skip review** was set, this state is skipped. |
| `completed` | You accepted the work, or the task was marked complete. Dependents can proceed. |
| `failed`    | Marked after a non-zero exit, or you set **failed** from review. Use **Status → failed** on a finished task to spawn a follow-up with feedback. |
| `blocked`   | One of this task's dependencies failed, so this task will not run until you reset and fix the dependency chain. |

The status light next to each title maps to the above, and for **pending** tasks it also distinguishes **waiting on dependency** (yellow), **scheduled** (teal, future **Start at**), **idle** (gray, ready for **Work**), plus **review** (purple) after a successful run when review is enabled.

## Architecture

```
SimpleOrchestrate/
├── server.js          Express server — task state, dispatcher, Claude spawning
├── public/
│   ├── index.html     UI shell
│   ├── app.js         Frontend logic (polling-based)
│   └── styles.css
├── data.json          Persisted state (tasks scoped per project, projects, model, conda env)
└── logs/<id>.log      Per-task rendered conversation logs
```

- **Backend**: Node.js + Express. A single in-memory `state` object is persisted to `data.json` on every change. Running child processes are tracked in a `Map`. The dispatcher (`tryDispatch`) is called on Work, on task completion, and on failure to mark transitive-blocked tasks.
- **Frontend**: vanilla HTML/CSS/JS. No framework, no build step. Polls `/api/state` every 1.5s.
- **Log rendering**: Claude's `stream-json` output is parsed line-by-line on the server. `assistant` text blocks, `tool_use` calls (with per-tool formatting for Bash/Read/Edit/Grep/etc.), `tool_result` blocks, and the final `result` event (duration, cost, turns) are all rendered to a human-readable log file.

## Known limitations

- **No remote execution.** Agents run on the same machine as the server.
- **No history across restarts of task logs.** Logs are per-task and overwritten on reset.
- **No authentication.** Don't expose the port publicly.
- **Cost in the console** is Anthropic's `total_cost_usd` from the result event — that's the theoretical API-equivalent cost. If you're on a Max/Pro subscription, you're not actually billed that amount; it's just a rough "how heavy was this task" signal.

## License

MIT
