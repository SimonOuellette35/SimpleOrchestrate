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
- **Status lights** — every task row shows a colored light: running (pulsing blue), waiting on a dependency (yellow), idle (gray), completed (green), failed/blocked (red).
- **Parallel dispatcher** — one **Work** button spawns all unblocked pending tasks in parallel. Completion triggers re-dispatch. **Stop all** sends SIGTERM to every running agent.
- **Edit panel** — click any task to open it on the left. Edit title, prompt, or dependencies. Running and completed tasks are read-only; pending and failed tasks are fully editable.
- **Live terminal console** — full-width terminal panel at the bottom of the page shows the selected task's Claude Code output in real time, parsed from `stream-json` into readable prose (assistant text, tool calls, tool results, final summary with duration and cost).
- **Global model selector** — pick the Claude model once (Opus / Sonnet / Haiku or any custom model ID) and every spawned agent uses it.
- **Projects** — register local folders as projects. The selected project is the working directory for every spawned Claude instance. Managed via a hamburger menu in the header.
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
4. **Create tickets** — fill in title + prompt. If the task depends on others, tick them in the "Depends on" list. Click **Add task**.
5. **Press Work** — top-right. Every task with no unsatisfied dependencies spawns immediately. As each one finishes, its dependents get picked up.
6. **Click a ticket** to open its editor and watch its output in the console panel at the bottom.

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

The `cwd` is the selected project's path. `bypassPermissions` skips all tool-use confirmation prompts so the agent runs fully autonomously. `stream-json` output is parsed on the server into human-readable text and written to `logs/<task-id>.log`, which is what the UI console displays.

## Task states

| State       | Meaning                                                                 |
|-------------|-------------------------------------------------------------------------|
| `pending`   | Waiting. Either the user hasn't pressed Work yet, or deps aren't done.  |
| `running`   | A Claude Code agent is currently executing this task.                   |
| `completed` | Agent exited with code 0. Dependents can now start.                     |
| `failed`    | Agent exited non-zero.                                                  |
| `blocked`   | One of this task's dependencies failed, so this task will never run until it's reset and the dep is fixed. |

The status light next to each title maps directly to the above, except it also distinguishes `pending-with-unmet-deps` (yellow, "waiting on dependency") from `pending-with-met-deps` (gray, "idle — no agent running").

## Architecture

```
SimpleOrchestrate/
├── server.js          Express server — task state, dispatcher, Claude spawning
├── public/
│   ├── index.html     UI shell
│   ├── app.js         Frontend logic (polling-based)
│   └── styles.css
├── data.json          Persisted state (tasks, projects, model, conda env)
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
