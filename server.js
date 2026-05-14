const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');

const PORT = process.env.PORT || 3737;
const DATA_FILE = path.join(__dirname, 'data.json');
const LOG_DIR = path.join(__dirname, 'logs');

if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

const defaultState = {
  model: 'claude-sonnet-4-6',
  projects: [],
  selectedProjectId: null,
  condaEnv: null,
  tasks: [],
};

function loadState() {
  if (!fs.existsSync(DATA_FILE)) return { ...defaultState };
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const out = { ...defaultState, ...parsed };
    for (const t of out.tasks || []) {
      delete t.onHold;
    }
    // Migrate: tasks were global; attach legacy rows to a default project.
    for (const t of out.tasks || []) {
      if (t.projectId == null) {
        t.projectId = out.selectedProjectId ?? out.projects?.[0]?.id ?? null;
      }
    }
    return out;
  } catch {
    return { ...defaultState };
  }
}

function saveState() {
  const snapshot = {
    model: state.model,
    projects: state.projects,
    selectedProjectId: state.selectedProjectId,
    condaEnv: state.condaEnv,
    tasks: state.tasks.map((t) => ({
      id: t.id,
      projectId: t.projectId ?? null,
      title: t.title,
      prompt: t.prompt,
      dependencies: t.dependencies,
      status: t.status,
      exitCode: t.exitCode ?? null,
      startedAt: t.startedAt ?? null,
      finishedAt: t.finishedAt ?? null,
      logFile: t.logFile ?? null,
      skipReview: t.skipReview ?? false,
      archived: t.archived ?? false,
      modelOverride: t.modelOverride ?? null,
      scheduledFor: t.scheduledFor ?? null,
      sessionId: t.sessionId ?? null,
    })),
  };
  fs.writeFileSync(DATA_FILE, JSON.stringify(snapshot, null, 2));
  scheduleWakeup();
}

let dispatchTimer = null;
function scheduleWakeup() {
  if (dispatchTimer) {
    clearTimeout(dispatchTimer);
    dispatchTimer = null;
  }
  const now = Date.now();
  let next = null;
  for (const t of state.tasks) {
    if (t.status !== 'pending' || t.archived) continue;
    if (!t.scheduledFor) continue;
    const at = new Date(t.scheduledFor).getTime();
    if (Number.isNaN(at) || at <= now) continue;
    if (next == null || at < next) next = at;
  }
  if (next == null) return;
  const delay = Math.max(0, Math.min(next - now, 2147483647));
  dispatchTimer = setTimeout(() => {
    dispatchTimer = null;
    tryDispatch();
  }, delay);
}

const state = loadState();
const runningProcs = new Map();

// Heal orphaned "running" tasks left over from a previous crash.
// runningProcs is always empty at startup, so any task still marked running
// has no live process behind it and must be reset.
(function healOrphanedTasks() {
  const orphans = state.tasks.filter((t) => t.status === 'running');
  if (orphans.length === 0) return;
  for (const t of orphans) {
    t.status = 'pending';
    t.startedAt = null;
    t.finishedAt = null;
    t.exitCode = null;
  }
  console.log(`[startup] Reset ${orphans.length} orphaned running task(s) to pending.`);
  saveState();
}());

function findTask(id) {
  return state.tasks.find((t) => t.id === id);
}

function findProject(id) {
  return state.projects.find((p) => p.id === id);
}

function getSelectedProject() {
  return state.selectedProjectId ? findProject(state.selectedProjectId) : null;
}

function projectKey(id) {
  return id == null || id === '' ? null : id;
}

function sameProject(a, b) {
  return projectKey(a) === projectKey(b);
}

function getTaskProject(task) {
  return task && task.projectId ? findProject(task.projectId) : null;
}

function expandPath(p) {
  if (!p) return p;
  if (p.startsWith('~')) return path.join(os.homedir(), p.slice(1));
  return path.resolve(p);
}

function truncate(s, max = 600) {
  if (!s) return '';
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n  …[truncated ${s.length - max} chars]`;
}

function indent(s, prefix = '  ') {
  return String(s)
    .split('\n')
    .map((line) => prefix + line)
    .join('\n');
}

function formatToolCall(name, input) {
  if (!input || typeof input !== 'object') return `⚙  ${name}`;
  if (name === 'Bash' && input.command) {
    const firstLine = input.command.split('\n')[0];
    const suffix = input.command.includes('\n') ? ' …' : '';
    return `$ ${firstLine}${suffix}`;
  }
  if ((name === 'Read' || name === 'Write' || name === 'NotebookEdit') && input.file_path) {
    return `⚙  ${name}  ${input.file_path}`;
  }
  if (name === 'Edit' && input.file_path) {
    return `⚙  Edit  ${input.file_path}`;
  }
  if (name === 'Glob' && input.pattern) {
    return `⚙  Glob  ${input.pattern}${input.path ? '  in ' + input.path : ''}`;
  }
  if (name === 'Grep' && input.pattern) {
    const where = input.path ? '  in ' + input.path : '';
    const glob = input.glob ? '  glob=' + input.glob : '';
    return `⚙  Grep  /${input.pattern}/${where}${glob}`;
  }
  if (name === 'WebFetch' && input.url) {
    return `⚙  WebFetch  ${input.url}`;
  }
  if (name === 'WebSearch' && input.query) {
    return `⚙  WebSearch  ${input.query}`;
  }
  if (name === 'TodoWrite' || name === 'Task') {
    return `⚙  ${name}`;
  }
  const keys = Object.keys(input).slice(0, 3);
  return `⚙  ${name}  (${keys.join(', ')})`;
}

function extractToolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (typeof c === 'string' ? c : c?.text || ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function formatStreamEvent(ev) {
  if (!ev || typeof ev !== 'object') return '';
  if (ev.type === 'system' && ev.subtype === 'init') {
    const parts = [];
    parts.push('─────────────────────────────────────────');
    if (ev.model) parts.push(`model: ${ev.model}`);
    if (ev.cwd) parts.push(`cwd:   ${ev.cwd}`);
    if (ev.session_id) parts.push(`session: ${ev.session_id}`);
    parts.push('─────────────────────────────────────────\n');
    return parts.join('\n');
  }
  if (ev.type === 'assistant' && ev.message?.content) {
    const chunks = [];
    for (const block of ev.message.content) {
      if (block.type === 'text' && block.text) {
        chunks.push(block.text.trim());
      } else if (block.type === 'thinking' && block.thinking) {
        chunks.push(`💭 ${indent(block.thinking.trim(), '   ')}`);
      } else if (block.type === 'tool_use') {
        chunks.push(formatToolCall(block.name, block.input));
      }
    }
    return chunks.filter(Boolean).join('\n\n') + '\n\n';
  }
  if (ev.type === 'user' && ev.message?.content) {
    const chunks = [];
    for (const block of ev.message.content) {
      if (block.type === 'tool_result') {
        const text = extractToolResultText(block.content).trim();
        if (!text) {
          chunks.push(block.is_error ? '  ✗ (error, no output)' : '  ← (ok)');
          continue;
        }
        const marker = block.is_error ? '  ✗ ' : '  ← ';
        chunks.push(marker + indent(truncate(text), '    ').trimStart());
      }
    }
    if (chunks.length === 0) return '';
    return chunks.join('\n') + '\n\n';
  }
  if (ev.type === 'result') {
    if (ev.subtype === 'success') {
      const lines = ['─────────────────────────────────────────', '✓ Done'];
      if (ev.duration_ms) lines.push(`  duration: ${(ev.duration_ms / 1000).toFixed(1)}s`);
      if (ev.total_cost_usd) lines.push(`  cost: $${ev.total_cost_usd.toFixed(4)}`);
      if (ev.num_turns) lines.push(`  turns: ${ev.num_turns}`);
      lines.push('');
      return lines.join('\n');
    }
    return `\n─────────────────────────────────────────\n✗ ended: ${ev.subtype || 'unknown'}\n${ev.result || ''}\n`;
  }
  return '';
}

function listCondaEnvs() {
  try {
    const r = spawnSync('conda', ['env', 'list', '--json'], { encoding: 'utf8' });
    if (r.status !== 0) return [];
    const parsed = JSON.parse(r.stdout);
    const envs = parsed.envs || [];
    return envs.map((envPath) => {
      const name = path.basename(envPath);
      return { name, path: envPath };
    });
  } catch {
    return [];
  }
}

function isScheduleDue(task) {
  if (!task.scheduledFor) return true;
  const t = new Date(task.scheduledFor).getTime();
  if (Number.isNaN(t)) return false; // do not autostart; fix schedule on the task
  // Tiny slack: timer/clock jitter can make Date.now() slightly before the target ms.
  return t <= Date.now() + 50;
}

/** manual = Work button: can start any eligible pending task. !manual = only tasks with a due schedule. */
function isUnblocked(task, { manual = false } = {}) {
  if (task.status !== 'pending') return false;
  if (task.archived) return false;
  if (!manual) {
    if (!task.scheduledFor) return false;
    if (!isScheduleDue(task)) return false;
  }
  return task.dependencies.every((depId) => {
    const dep = findTask(depId);
    return dep && (dep.status === 'completed' || dep.status === 'failed');
  });
}

// Returns the task itself plus all transitive dependents (tasks that depend on it).
function collectDescendants(rootId) {
  const result = [];
  const visited = new Set();
  function walk(id) {
    if (visited.has(id)) return;
    visited.add(id);
    const t = findTask(id);
    if (t) result.push(t);
    for (const child of state.tasks) {
      if (child.dependencies.includes(id)) walk(child.id);
    }
  }
  walk(rootId);
  return result;
}

function anyDependencyBlocked(task) {
  return task.dependencies.some((depId) => {
    const dep = findTask(depId);
    return dep && dep.status === 'blocked';
  });
}

function spawnTask(task) {
  if (task.scheduledFor) {
    const at = new Date(task.scheduledFor).getTime();
    if (Number.isFinite(at) && at > Date.now() + 50) return;
  }
  const project = getTaskProject(task);
  const cwd = project ? expandPath(project.path) : null;

  task.scheduledFor = null;
  task.status = 'running';
  task.startedAt = new Date().toISOString();
  task.exitCode = null;

  const effectiveModel = task.modelOverride || state.model;
  const logFile = path.join(LOG_DIR, `${task.id}.log`);
  task.logFile = path.basename(logFile);
  const logStream = fs.createWriteStream(logFile, { flags: 'w' });
  logStream.write(`=== Task: ${task.title} ===\n`);
  logStream.write(`=== Model: ${effectiveModel}${task.modelOverride ? ' (override)' : ''} ===\n`);
  logStream.write(`=== Project: ${project ? project.name + ' (' + cwd + ')' : '(none)'} ===\n`);
  logStream.write(`=== Conda env: ${state.condaEnv || '(none)'} ===\n`);
  logStream.write(`=== Started: ${task.startedAt} ===\n\n`);

  if (!cwd || !fs.existsSync(cwd)) {
    logStream.write(`\n=== Error: project directory missing or not set ===\n`);
    logStream.end();
    task.status = 'failed';
    task.exitCode = -1;
    task.finishedAt = new Date().toISOString();
    saveState();
    return;
  }
  const parentSession = state.tasks.find(
    (t) => task.dependencies.includes(t.id) && t.sessionId
  )?.sessionId;

  const claudeArgs = [
    '-p',
    '--model', effectiveModel,
    '--permission-mode', 'bypassPermissions',
    '--output-format', 'stream-json',
    '--verbose',
  ];
  if (parentSession) claudeArgs.push('--resume', parentSession);
  claudeArgs.push(
    `The title of this task is "${task.title}". Here is what you need to do: ${task.prompt}`
  );

  let command, args;
  if (state.condaEnv) {
    command = 'conda';
    args = ['run', '-n', state.condaEnv, '--no-capture-output', 'claude', ...claudeArgs];
  } else {
    command = 'claude';
    args = claudeArgs;
  }

  const child = spawn(command, args, {
    cwd,
    detached: true,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  runningProcs.set(task.id, child);

  let finalized = false;
  let resultTimer = null;
  function finalizeOnce(code) {
    if (finalized) return;
    finalized = true;
    if (resultTimer) { clearTimeout(resultTimer); resultTimer = null; }
    runningProcs.delete(task.id);
    const n = code == null ? -1 : code;
    task.exitCode = n;
    task.finishedAt = new Date().toISOString();
    task.status = n === 0 ? (task.skipReview ? 'completed' : 'review') : 'failed';
    logStream.write(`\n=== Finished: ${task.finishedAt} (exit ${n}) ===\n`);
    rl.close();
    logStream.end();
    saveState();
    tryDispatch();
  }

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) {
        task.sessionId = ev.session_id;
        saveState();
      }
      const text = formatStreamEvent(ev);
      if (text) logStream.write(text);
      // The CLI reports completion via a 'result' event. If the process doesn't
      // exit shortly after, force-finalize so the task doesn't stay "running".
      if (ev.type === 'result' && !finalized && !resultTimer) {
        const code = ev.subtype === 'success' ? 0 : 1;
        resultTimer = setTimeout(() => {
          if (finalized) return;
          logStream.write('\n=== Process did not exit after result event; force-finalizing ===\n');
          finalizeOnce(code);
          try { process.kill(-child.pid, 'SIGKILL'); } catch {}
        }, 5000);
      }
    } catch {
      logStream.write(line + '\n');
    }
  });
  child.stderr.on('data', (chunk) => logStream.write(`[stderr] ${chunk}`));

  child.on('error', (err) => {
    logStream.write(`\n=== Spawn error: ${err.message} ===\n`);
    finalizeOnce(-1);
  });
  child.on('exit', (code) => finalizeOnce(code));
  child.on('close', (code) => finalizeOnce(code));

  saveState();
}

function tryDispatch(options = {}) {
  const { manual = false, onlyProjectId = undefined } = options;
  // Mark tasks blocked if any dependency failed.
  for (const task of state.tasks) {
    if (task.status === 'pending' && !task.archived && anyDependencyBlocked(task)) {
      task.status = 'blocked';
    }
  }
  for (const task of state.tasks) {
    if (onlyProjectId !== undefined && !sameProject(task.projectId, onlyProjectId)) {
      continue;
    }
    if (isUnblocked(task, { manual })) {
      try {
        spawnTask(task);
      } catch (err) {
        console.error('[tryDispatch] spawnTask failed for task', task.id, task.title, err);
      }
    }
  }
  saveState();
}

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/state', (req, res) => {
  const sp = state.selectedProjectId;
  const visibleTasks = state.tasks.filter((t) => sameProject(t.projectId, sp));
  const liveInProject = [...runningProcs.keys()].filter((id) => {
    const t = findTask(id);
    return t && sameProject(t.projectId, sp);
  });
  res.json({
    model: state.model,
    projects: state.projects,
    selectedProjectId: state.selectedProjectId,
    condaEnv: state.condaEnv,
    tasks: visibleTasks,
    runningCount: liveInProject.length,
    liveTaskIds: liveInProject,
  });
});

app.get('/api/conda-envs', (req, res) => {
  res.json({ envs: listCondaEnvs() });
});

app.post('/api/projects', (req, res) => {
  const { name, path: projectPath } = req.body || {};
  if (!name || !projectPath) {
    return res.status(400).json({ error: 'name and path required' });
  }
  const expanded = expandPath(projectPath);
  if (!fs.existsSync(expanded) || !fs.statSync(expanded).isDirectory()) {
    return res.status(400).json({ error: `path not a directory: ${expanded}` });
  }
  const project = {
    id: crypto.randomUUID(),
    name: String(name).trim(),
    path: projectPath,
  };
  state.projects.push(project);
  if (!state.selectedProjectId) state.selectedProjectId = project.id;
  saveState();
  res.json(project);
});

app.delete('/api/projects/:id', (req, res) => {
  const idx = state.projects.findIndex((p) => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  const [removed] = state.projects.splice(idx, 1);
  for (const t of state.tasks) {
    if (sameProject(t.projectId, removed.id) && t.status === 'running' && runningProcs.has(t.id)) {
      killProc(runningProcs.get(t.id));
      runningProcs.delete(t.id);
    }
  }
  state.tasks = state.tasks.filter((t) => !sameProject(t.projectId, removed.id));
  for (const t of state.tasks) {
    t.dependencies = t.dependencies.filter((d) => findTask(d));
  }
  if (state.selectedProjectId === removed.id) {
    state.selectedProjectId = state.projects[0]?.id || null;
  }
  saveState();
  res.json({ ok: true });
});

app.put('/api/selected-project', (req, res) => {
  const { id } = req.body || {};
  if (id !== null && !findProject(id)) {
    return res.status(400).json({ error: 'unknown project id' });
  }
  state.selectedProjectId = id;
  saveState();
  res.json({ selectedProjectId: state.selectedProjectId });
});

app.put('/api/conda-env', (req, res) => {
  const { env } = req.body || {};
  state.condaEnv = env && String(env).trim() ? String(env).trim() : null;
  saveState();
  res.json({ condaEnv: state.condaEnv });
});

app.put('/api/model', (req, res) => {
  const { model } = req.body || {};
  if (typeof model !== 'string' || !model.trim()) {
    return res.status(400).json({ error: 'model required' });
  }
  state.model = model.trim();
  saveState();
  res.json({ model: state.model });
});

function parseScheduledForInput(raw) {
  if (raw == null || raw === '') return null;
  const s = String(raw).trim();
  if (!s) return null;
  const t = new Date(s).getTime();
  if (Number.isNaN(t)) return { error: 'invalid scheduledFor' };
  return { at: new Date(s).toISOString() };
}

function coerceScheduledForMs(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const n = Number(String(v).trim());
  return Number.isFinite(n) ? n : null;
}

/** Client sends ms from Date#getTime(); string numbers must work (frameworks, proxies, etc.). */
function resolveScheduledForFromRequest(body) {
  if (!body || typeof body !== 'object') return null;
  const { scheduledFor } = body;
  const ms = coerceScheduledForMs(body.scheduledForMs);
  if (ms != null) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return { error: 'invalid scheduledForMs' };
    return { at: d.toISOString() };
  }
  return parseScheduledForInput(scheduledFor);
}

app.post('/api/tasks', (req, res) => {
  const { title, prompt, dependencies, skipReview, modelOverride } = req.body || {};
  if (!title || !prompt) {
    return res.status(400).json({ error: 'title and prompt required' });
  }
  const when = resolveScheduledForFromRequest(req.body);
  if (when && when.error) return res.status(400).json({ error: when.error });
  const projectId = state.selectedProjectId ?? null;
  const task = {
    id: crypto.randomUUID(),
    projectId,
    title: String(title).trim(),
    prompt: String(prompt),
    dependencies: Array.isArray(dependencies)
      ? dependencies.filter((d) => {
          const dep = findTask(d);
          return dep && sameProject(dep.projectId, projectId);
        })
      : [],
    status: 'pending',
    exitCode: null,
    startedAt: null,
    finishedAt: null,
    logFile: null,
    skipReview: !!skipReview,
    modelOverride: modelOverride ? String(modelOverride).trim() : null,
    scheduledFor: when && when.at ? when.at : null,
  };
  state.tasks.push(task);
  saveState();
  res.json(task);
});

app.put('/api/tasks/:id', (req, res) => {
  const task = findTask(req.params.id);
  if (!task) return res.status(404).json({ error: 'not found' });
  if (task.status === 'running') {
    return res.status(409).json({ error: 'cannot edit running task' });
  }
  const { title, prompt, dependencies, skipReview, scheduledFor, scheduledForMs } = req.body || {};
  if (title !== undefined) task.title = String(title).trim();
  if (prompt !== undefined) task.prompt = String(prompt);
  if (Array.isArray(dependencies)) {
    task.dependencies = dependencies.filter(
      (d) => d !== task.id && findTask(d) && sameProject(findTask(d).projectId, task.projectId)
    );
  }
  if (skipReview !== undefined) task.skipReview = !!skipReview;
  if (scheduledFor !== undefined || scheduledForMs !== undefined) {
    if (task.status !== 'pending') {
      return res.status(400).json({ error: 'can only set schedule on pending tasks' });
    }
    const when = resolveScheduledForFromRequest({ scheduledFor, scheduledForMs });
    if (when && when.error) return res.status(400).json({ error: when.error });
    task.scheduledFor = when && when.at ? when.at : null;
  }
  saveState();
  res.json(task);
});

app.put('/api/tasks/:id/status', (req, res) => {
  const task = findTask(req.params.id);
  if (!task) return res.status(404).json({ error: 'not found' });
  const { status } = req.body || {};
  const allowed = ['pending', 'review', 'completed', 'failed', 'blocked'];
  if (!allowed.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${allowed.join(', ')}` });
  }
  if (task.status === 'running' && runningProcs.has(task.id)) {
    return res.status(409).json({ error: 'cannot change status of a task with an active process; stop it first' });
  }
  const prev = task.status;
  task.status = status;
  if (status === 'pending') {
    task.exitCode = null;
    task.startedAt = null;
    task.finishedAt = null;
  } else {
    task.scheduledFor = null;
  }
  saveState();
  res.json(task);
});

app.post('/api/tasks/:id/reset', (req, res) => {
  const task = findTask(req.params.id);
  if (!task) return res.status(404).json({ error: 'not found' });
  if (task.status === 'running' && runningProcs.has(task.id)) {
    return res.status(409).json({ error: 'cannot reset a task with an active process; stop it first' });
  }
  task.status = 'pending';
  task.exitCode = null;
  task.startedAt = null;
  task.finishedAt = null;
  saveState();
  res.json(task);
});

app.post('/api/tasks/:id/archive', (req, res) => {
  const task = findTask(req.params.id);
  if (!task) return res.status(404).json({ error: 'not found' });
  if (task.status === 'running' && runningProcs.has(task.id)) {
    return res.status(409).json({ error: 'cannot archive a running task; stop it first' });
  }
  const affected = collectDescendants(task.id);
  for (const t of affected) t.archived = true;
  saveState();
  res.json({ archived: affected.map((t) => t.id) });
});

app.post('/api/tasks/:id/unarchive', (req, res) => {
  const task = findTask(req.params.id);
  if (!task) return res.status(404).json({ error: 'not found' });
  task.archived = false;
  saveState();
  res.json(task);
});

app.delete('/api/tasks/:id', (req, res) => {
  const idx = state.tasks.findIndex((t) => t.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  if (state.tasks[idx].status === 'running') {
    return res.status(409).json({ error: 'cannot delete running task' });
  }
  const removedId = state.tasks[idx].id;
  state.tasks.splice(idx, 1);
  for (const t of state.tasks) {
    t.dependencies = t.dependencies.filter((d) => d !== removedId);
  }
  saveState();
  res.json({ ok: true });
});

app.post('/api/work', (req, res) => {
  tryDispatch({ manual: true, onlyProjectId: state.selectedProjectId });
  res.json({ runningCount: runningProcs.size });
});

function killProc(child) {
  try { process.kill(-child.pid, 'SIGTERM'); } catch {}
  setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }, 3000);
}

app.post('/api/stop', (req, res) => {
  for (const child of runningProcs.values()) killProc(child);
  res.json({ ok: true });
});

app.get('/api/logs/:id', (req, res) => {
  const task = findTask(req.params.id);
  if (!task || !task.logFile) return res.status(404).send('no log');
  const p = path.join(LOG_DIR, task.logFile);
  if (!fs.existsSync(p)) return res.status(404).send('no log');
  res.type('text/plain').send(fs.readFileSync(p, 'utf8'));
});

// Relying only on the next scheduleWakeup setTimeout is fragile (missed due edge,
// no timer when every scheduled time is in the past but nothing spawned yet, etc.).
// Polling also covers ambiguous client-side schedule times and recovery after errors.
const DISPATCH_INTERVAL_MS = 20_000;
let dispatchInterval = null;
app.listen(PORT, () => {
  console.log(`SimpleOrchestrate listening on http://localhost:${PORT}`);
  tryDispatch();
  if (dispatchInterval) clearInterval(dispatchInterval);
  dispatchInterval = setInterval(tryDispatch, DISPATCH_INTERVAL_MS);
});
