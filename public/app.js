const els = {
  model: document.getElementById('model'),
  project: document.getElementById('project'),
  condaEnv: document.getElementById('conda-env'),
  workBtn: document.getElementById('work-btn'),
  stopBtn: document.getElementById('stop-btn'),
  status: document.getElementById('status'),
  projectsBtn: document.getElementById('projects-btn'),
  projectsModal: document.getElementById('projects-modal'),
  projectsClose: document.getElementById('projects-close'),
  newProjectForm: document.getElementById('new-project-form'),
  projectName: document.getElementById('project-name'),
  projectPath: document.getElementById('project-path'),
  projectsList: document.getElementById('projects-list'),
  form: document.getElementById('task-form'),
  formHeading: document.getElementById('task-form-heading'),
  formMeta: document.getElementById('task-form-meta'),
  title: document.getElementById('title'),
  prompt: document.getElementById('prompt'),
  skipReview: document.getElementById('skip-review'),
  depsList: document.getElementById('deps-list'),
  taskStatusControl: document.getElementById('task-status-control'),
  taskStatusSelect: document.getElementById('task-status-select'),
  taskModelOverride: document.getElementById('task-model-override'),
  taskModelSelect: document.getElementById('task-model-select'),
  taskSubmit: document.getElementById('task-submit'),
  taskCancel: document.getElementById('task-cancel'),
  taskReset: document.getElementById('task-reset'),
  taskArchive: document.getElementById('task-archive'),
  taskLog: document.getElementById('task-log'),
  taskDelete: document.getElementById('task-delete'),
  tasks: document.getElementById('tasks'),
  newTicketBtn: document.getElementById('new-ticket-btn'),
  taskScheduleWrap: document.getElementById('task-schedule-wrap'),
  taskSchedule: document.getElementById('task-schedule'),
  archiveFilterBtn: document.getElementById('archive-filter-btn'),
  consoleTitle: document.getElementById('console-title'),
  consoleBody: document.getElementById('console-body'),
  consoleClear: document.getElementById('console-clear'),
  logModal: document.getElementById('log-modal'),
  logTitle: document.getElementById('log-title'),
  logBody: document.getElementById('log-body'),
  logClose: document.getElementById('log-close'),
};

let currentState = {
  model: 'claude-sonnet-4-6',
  projects: [],
  selectedProjectId: null,
  condaEnv: null,
  tasks: [],
  runningCount: 0,
  liveTaskIds: [],
};
let condaEnvs = [];
let viewingLogId = null;
let editingTaskId = null;
let showArchived = false;
let retryContext = null;

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  return res.json();
}

async function refresh() {
  currentState = await api('/api/state');
  if (viewingLogId && !currentState.tasks.some((t) => t.id === viewingLogId)) {
    viewingLogId = null;
    els.logModal.classList.add('hidden');
  }
  // Rebuilding the task list and header <select>s closes the native datetime-local
  // popover in Chromium when the user is still picking. Pause heavy DOM work.
  if (document.activeElement === els.taskSchedule) {
    els.status.textContent = `${currentState.runningCount} running · ${currentState.tasks.length} total`;
    if (editingTaskId) {
      const editing = currentState.tasks.find((t) => t.id === editingTaskId);
      if (!editing) closeEditor();
    }
    if (viewingLogId) refreshLog();
    refreshConsole();
    return;
  }
  if (editingTaskId) {
    const editing = currentState.tasks.find((t) => t.id === editingTaskId);
    if (!editing) {
      closeEditor();
    } else {
      renderMeta(editing);
      const isRunning = editing.status === 'running';
      const isOrphaned = isRunning && !currentState.liveTaskIds.includes(editing.id);
      const isCompleted = editing.status === 'completed';
      const isReview = editing.status === 'review';
      const readOnly = isRunning || isCompleted || isReview;
      setEditorReadOnly(readOnly);
      els.taskDelete.disabled = isRunning && !isOrphaned;
      els.formHeading.textContent = isOrphaned
        ? 'Task (orphaned — no live process)'
        : isRunning
        ? 'Task (running — read only)'
        : isReview
        ? 'Task (in review)'
        : isCompleted
        ? 'Task (completed — read only)'
        : 'Edit task';
      const hasLiveProc2 = isRunning && !isOrphaned;
      if (!hasLiveProc2 && document.activeElement !== els.taskStatusSelect) {
        els.taskStatusControl.classList.remove('hidden');
        els.taskStatusSelect.value = editing.status === 'running' ? 'pending' : editing.status;
      } else if (hasLiveProc2) {
        els.taskStatusControl.classList.add('hidden');
      }
      if (editing.logFile) els.taskLog.classList.remove('hidden');
      if (editing.status !== 'pending' && editing.status !== 'running' || isOrphaned) {
        els.taskReset.classList.remove('hidden');
        els.taskReset.textContent = isOrphaned ? 'Force reset' : 'Reset';
      } else {
        els.taskReset.classList.add('hidden');
      }
      const hasLiveProc = isRunning && !isOrphaned;
      if (editing.archived) {
        els.taskArchive.classList.remove('hidden');
        els.taskArchive.textContent = 'Unarchive';
      } else if (!hasLiveProc) {
        els.taskArchive.classList.remove('hidden');
        els.taskArchive.textContent = 'Archive';
      } else {
        els.taskArchive.classList.add('hidden');
      }
    }
  }
  if (document.activeElement?.id !== 'model') {
    if (![...els.model.options].some((o) => o.value === currentState.model)) {
      const opt = document.createElement('option');
      opt.value = currentState.model;
      opt.textContent = currentState.model;
      els.model.appendChild(opt);
    }
    els.model.value = currentState.model;
  }
  renderProjectSelect();
  renderProjectsList();
  renderCondaSelect();
  els.status.textContent = `${currentState.runningCount} running · ${currentState.tasks.length} total`;
  renderDeps();
  renderTasks();
  if (viewingLogId) refreshLog();
  refreshConsole();
}

async function loadCondaEnvs() {
  try {
    const { envs } = await api('/api/conda-envs');
    condaEnvs = envs;
  } catch {
    condaEnvs = [];
  }
  renderCondaSelect();
}

function renderProjectSelect() {
  if (document.activeElement?.id === 'project') return;
  const opts = ['<option value="">(none)</option>']
    .concat(
      currentState.projects.map(
        (p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`
      )
    )
    .join('');
  els.project.innerHTML = opts;
  els.project.value = currentState.selectedProjectId || '';
}

function renderProjectsList() {
  if (currentState.projects.length === 0) {
    els.projectsList.innerHTML = '<div class="empty">No projects yet</div>';
    return;
  }
  els.projectsList.innerHTML = currentState.projects
    .map(
      (p) => `
    <div class="project-row">
      <div>
        <div class="project-name">${escapeHtml(p.name)}</div>
        <div class="project-path">${escapeHtml(p.path)}</div>
      </div>
      <button data-act="delete-project" data-id="${p.id}" class="danger">×</button>
    </div>`
    )
    .join('');
}

function renderCondaSelect() {
  if (document.activeElement?.id === 'conda-env') return;
  const current = currentState.condaEnv || '';
  const names = new Set(condaEnvs.map((e) => e.name));
  if (current && !names.has(current)) names.add(current);
  const opts = ['<option value="">(none)</option>']
    .concat([...names].map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`))
    .join('');
  els.condaEnv.innerHTML = opts;
  els.condaEnv.value = current;
}

let lastDepsSignature = '';
function renderDeps() {
  const tasks = currentState.tasks.filter((t) => !t.archived);
  const signature = tasks.map((t) => `${t.id}:${t.title}:${t.status}`).join('|');
  if (signature === lastDepsSignature) return;
  const checkedBefore = new Set(
    [...els.depsList.querySelectorAll('input:checked')].map((i) => i.value)
  );
  if (tasks.length === 0) {
    els.depsList.innerHTML = '<div class="empty">No existing tasks</div>';
    lastDepsSignature = signature;
    return;
  }
  els.depsList.innerHTML = tasks
    .map(
      (t) => `
    <label>
      <input type="checkbox" value="${t.id}"${checkedBefore.has(t.id) ? ' checked' : ''} />
      ${escapeHtml(t.title)} <span style="color:#5c6472">[${t.status}]</span>
    </label>`
    )
    .join('');
  lastDepsSignature = signature;
}

function buildTaskTree(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const childrenOf = new Map();
  const roots = [];
  for (const t of tasks) {
    const parentId = t.dependencies.find((d) => byId.has(d));
    if (!parentId) {
      roots.push(t);
    } else {
      if (!childrenOf.has(parentId)) childrenOf.set(parentId, []);
      childrenOf.get(parentId).push(t);
    }
  }
  const rendered = new Set();
  const ordered = [];
  function walk(t, depth) {
    if (rendered.has(t.id)) return;
    rendered.add(t.id);
    ordered.push({ task: t, depth });
    for (const child of childrenOf.get(t.id) || []) walk(child, depth + 1);
  }
  for (const r of roots) walk(r, 0);
  for (const t of tasks) if (!rendered.has(t.id)) ordered.push({ task: t, depth: 0 });
  return ordered;
}

function computeLight(task, byId) {
  if (task.status === 'running') return 'running';
  if (task.status === 'review') return 'review';
  if (task.status === 'completed') return 'completed';
  if (task.status === 'failed') return 'failed';
  if (task.status === 'blocked') return 'failed';
  const depsUnmet = task.dependencies.some((d) => {
    const dep = byId.get(d);
    return !dep || (dep.status !== 'completed' && dep.status !== 'failed');
  });
  if (depsUnmet) return 'waiting';
  if (task.status === 'pending' && task.scheduledFor) {
    const t = new Date(task.scheduledFor).getTime();
    if (!Number.isNaN(t) && t > Date.now()) return 'scheduled';
  }
  return 'idle';
}

const LIGHT_LABELS = {
  running: 'running',
  waiting: 'waiting on dependency',
  scheduled: 'scheduled — starts at set time (budget / clock)',
  idle: 'ready — press Work to start (no auto-start without a schedule)',
  review: 'review — awaiting human approval',
  completed: 'completed',
  failed: 'failed',
};

function isoToLocalDatetimeValue(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}`;
}

/** @returns {null | { atMs: number, atIso: string }} */
function parseLocalScheduleFromForm() {
  const v = String(els.taskSchedule.value).trim();
  if (!v) return null;
  // Primary: decompose the value so the instant is the user's local wall time.
  // Optional single-digit month/day (some UAs): e.g. 2026-2-5T9:5
  const m = v.match(
    /^(\d{4})-(\d{1,2})-(\d{1,2})T(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(?:\.\d+)?$/
  );
  if (m) {
    const y = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10) - 1;
    const d = parseInt(m[3], 10);
    const h = parseInt(m[4], 10);
    const min = parseInt(m[5], 10);
    const sec = m[6] != null ? parseInt(m[6], 10) : 0;
    const at = new Date(y, mo, d, h, min, sec, 0);
    if (!Number.isNaN(at.getTime())) {
      return { atMs: at.getTime(), atIso: at.toISOString() };
    }
  }
  // Same-tab fallback: the browser's own value string for this <input> must parse
  // as local in this engine (handles odd padding we didn't catch).
  const parsed = new Date(v);
  if (Number.isNaN(parsed.getTime())) return null;
  return { atMs: parsed.getTime(), atIso: parsed.toISOString() };
}

// Pending edits (including future start time) only exist in the form until Save;
// if you select another task first, the server still has no schedule → it runs
// immediately. Auto-save the open pending task when leaving the editor.
async function savePendingTaskEditBeforeLeave() {
  if (!editingTaskId) return true;
  const task = currentState.tasks.find((t) => t.id === editingTaskId);
  if (!task || task.status !== 'pending' || task.archived) return true;
  const schedRaw = String(els.taskSchedule.value).trim();
  const sched = parseLocalScheduleFromForm();
  if (schedRaw && !sched) {
    alert(
      'The scheduled start time could not be read. Fix or clear the time field, then try again.'
    );
    return false;
  }
  const deps = [...els.depsList.querySelectorAll('input:checked')].map((i) => i.value);
  const body = {
    title: els.title.value,
    prompt: els.prompt.value,
    dependencies: deps,
    skipReview: !!els.skipReview.checked,
  };
  if (sched) {
    body.scheduledFor = sched.atIso;
    body.scheduledForMs = Number(sched.atMs);
  } else {
    body.scheduledFor = null;
  }
  try {
    await api(`/api/tasks/${editingTaskId}`, { method: 'PUT', body });
    await refresh();
    return true;
  } catch (e) {
    alert(e.message);
    return false;
  }
}

function renderTasks() {
  const allTasks = currentState.tasks;
  const tasks = showArchived ? allTasks : allTasks.filter((t) => !t.archived);
  const archivedCount = allTasks.filter((t) => t.archived).length;
  els.archiveFilterBtn.textContent = showArchived
    ? '☰ Hide archived'
    : `☰ Show archived${archivedCount ? ` (${archivedCount})` : ''}`;
  els.archiveFilterBtn.classList.toggle('active', showArchived);
  if (tasks.length === 0) {
    els.tasks.innerHTML = '<p style="color:#5c6472">No tasks yet. Add one on the left.</p>';
    return;
  }
  const byId = new Map(allTasks.map((t) => [t.id, t]));
  const ordered = buildTaskTree(tasks);
  els.tasks.innerHTML = ordered
    .map(({ task: t, depth }) => {
      const light = t.archived ? 'archived' : computeLight(t, byId);
      const lightLabel = t.archived ? 'archived' : LIGHT_LABELS[light];
      const arrow = depth > 0 ? '<div class="tree-arrow" aria-hidden="true">↳</div>' : '';
      const selected = t.id === editingTaskId ? ' selected' : '';
      const archivedClass = t.archived ? ' archived' : '';
      return `
      <div class="task-row" style="--depth:${depth}">
        ${arrow}
        <div class="task-compact${selected}${archivedClass}" data-id="${t.id}" role="button" tabindex="0">
          <span class="status-light ${light}" title="${lightLabel}"></span>
          <span class="task-title">${escapeHtml(t.title)}</span>
          ${t.archived ? '<span class="badge archived">archived</span>' : `<span class="badge ${t.status}">${t.status}</span>`}
        </div>
      </div>`;
    })
    .join('');
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function openEditor(taskId, opts = {}) {
  const force = opts.force === true;
  const task = currentState.tasks.find((t) => t.id === taskId);
  if (!task) return;
  if (editingTaskId === taskId && !force) return;
  if (editingTaskId && editingTaskId !== taskId) {
    const ok = await savePendingTaskEditBeforeLeave();
    if (!ok) return;
  }
  editingTaskId = taskId;
  els.formHeading.textContent = 'Edit task';
  els.title.value = task.title;
  els.prompt.value = task.prompt;
  els.skipReview.checked = !!task.skipReview;
  els.taskSubmit.textContent = 'Save';
  els.taskCancel.classList.remove('hidden');
  els.taskDelete.classList.remove('hidden');
  if (task.logFile) els.taskLog.classList.remove('hidden');
  else els.taskLog.classList.add('hidden');
  const isRunning = task.status === 'running';
  const isOrphaned = isRunning && !currentState.liveTaskIds.includes(task.id);
  const hasLiveProc = isRunning && !isOrphaned;
  if (task.status !== 'pending' && task.status !== 'running' || isOrphaned) {
    els.taskReset.classList.remove('hidden');
    els.taskReset.textContent = isOrphaned ? 'Force reset' : 'Reset';
  } else {
    els.taskReset.classList.add('hidden');
  }
  if (task.archived) {
    els.taskArchive.classList.remove('hidden');
    els.taskArchive.textContent = 'Unarchive';
  } else if (!hasLiveProc) {
    els.taskArchive.classList.remove('hidden');
    els.taskArchive.textContent = 'Archive';
  } else {
    els.taskArchive.classList.add('hidden');
  }
  const readOnly = isRunning || task.status === 'completed' || task.status === 'review';
  setEditorReadOnly(readOnly);
  if (isOrphaned) {
    els.formHeading.textContent = 'Task (orphaned — no live process)';
  } else if (isRunning) {
    els.formHeading.textContent = 'Task (running — read only)';
  } else if (task.status === 'review') {
    els.formHeading.textContent = 'Task (in review)';
  } else if (task.status === 'completed') {
    els.formHeading.textContent = 'Task (completed — read only)';
  }
  if (task.status === 'pending' && !readOnly) {
    els.taskScheduleWrap.classList.remove('hidden');
    els.taskSchedule.value = isoToLocalDatetimeValue(task.scheduledFor);
  } else {
    els.taskScheduleWrap.classList.add('hidden');
  }
  els.taskDelete.disabled = isRunning && !isOrphaned;

  const hasLiveProc2 = isRunning && !isOrphaned;
  if (!hasLiveProc2) {
    els.taskStatusControl.classList.remove('hidden');
    els.taskStatusSelect.value = task.status === 'running' ? 'pending' : task.status;
  } else {
    els.taskStatusControl.classList.add('hidden');
  }

  lastDepsSignature = '';
  renderDeps();
  for (const cb of els.depsList.querySelectorAll('input[type=checkbox]')) {
    cb.checked = task.dependencies.includes(cb.value);
    if (cb.value === task.id || readOnly) cb.disabled = true;
  }
  renderMeta(task);
  renderTasks();
  refreshConsole();
}

function setEditorReadOnly(readOnly) {
  els.title.disabled = readOnly;
  els.prompt.disabled = readOnly;
  els.skipReview.disabled = readOnly;
  els.taskSubmit.disabled = readOnly;
  els.taskDelete.disabled = readOnly;
  els.taskSchedule.disabled = readOnly;
  for (const cb of els.depsList.querySelectorAll('input[type=checkbox]')) {
    if (cb.value !== editingTaskId) cb.disabled = readOnly;
  }
}

function closeEditor() {
  editingTaskId = null;
  retryContext = null;
  els.formHeading.textContent = 'New task';
  els.title.value = '';
  els.prompt.value = '';
  els.skipReview.checked = false;
  els.taskModelOverride.classList.add('hidden');
  setEditorReadOnly(false);
  els.taskSubmit.textContent = 'Add task';
  els.taskCancel.classList.add('hidden');
  els.taskDelete.classList.add('hidden');
  els.taskLog.classList.add('hidden');
  els.taskReset.classList.add('hidden');
  els.taskArchive.classList.add('hidden');
  els.taskStatusControl.classList.add('hidden');
  els.formMeta.classList.add('hidden');
  els.formMeta.innerHTML = '';
  els.taskSchedule.value = '';
  els.taskScheduleWrap.classList.remove('hidden');
  els.taskSchedule.disabled = false;
  lastDepsSignature = '';
  renderDeps();
  renderTasks();
  refreshConsole();
}

function renderMeta(task) {
  const byId = new Map(currentState.tasks.map((t) => [t.id, t]));
  const depNames = task.dependencies
    .map((d) => byId.get(d)?.title || '?')
    .map(escapeHtml);
  const parts = [];
  if (depNames.length) parts.push(`<div><strong>Depends on:</strong> ${depNames.join(', ')}</div>`);
  if (task.startedAt) parts.push(`<div><strong>Started:</strong> ${new Date(task.startedAt).toLocaleString()}</div>`);
  if (task.finishedAt) parts.push(`<div><strong>Finished:</strong> ${new Date(task.finishedAt).toLocaleString()}</div>`);
  if (task.scheduledFor && task.status === 'pending') {
    const at = new Date(task.scheduledFor);
    const due = at.getTime() > Date.now() ? ' (not started yet)' : ' (due — will auto-start on next check)';
    parts.push(
      `<div><strong>Scheduled start:</strong> ${at.toLocaleString()}${escapeHtml(due)}</div>`
    );
  }
  if (task.status === 'pending' && !task.scheduledFor) {
    parts.push(
      '<div>Will not auto-start. Press <strong>Work</strong> to run, or set a <strong>Start at</strong> time for automatic start.</div>'
    );
  }
  if (task.exitCode !== null && task.exitCode !== undefined) {
    parts.push(`<div><strong>Exit code:</strong> ${task.exitCode}</div>`);
  }
  els.formMeta.innerHTML = parts.join('');
  els.formMeta.classList.remove('hidden');
}

els.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const schedRaw = String(els.taskSchedule.value).trim();
  const sched = parseLocalScheduleFromForm();
  if (schedRaw && !sched) {
    alert(
      'The scheduled start time could not be read. Set a full date and time, or clear the field.'
    );
    return;
  }
  const deps = [...els.depsList.querySelectorAll('input:checked')].map((i) => i.value);

  let prompt = els.prompt.value;
  if (!editingTaskId && retryContext) {
    const lines = prompt.split('\n');
    let i = 0;
    while (i < lines.length && lines[i].startsWith('> ')) i++;
    const feedback = lines.slice(i).join('\n').trim();
    prompt = `In a previous task titled "${retryContext.title}" I asked you to implement the following: "${retryContext.prompt}". But you did not successfully complete what I asked. Here is my feedback about what you did: ${feedback}. Review and implement the task correctly this time.`;
    retryContext = null;
  }

  const modelOverride = !editingTaskId && !els.taskModelOverride.classList.contains('hidden')
    ? els.taskModelSelect.value
    : undefined;
  const body = {
    title: els.title.value,
    prompt,
    dependencies: deps,
    skipReview: els.skipReview.checked,
    ...(modelOverride && { modelOverride }),
  };
  if (!editingTaskId) {
    if (sched) {
      body.scheduledFor = sched.atIso;
      body.scheduledForMs = Number(sched.atMs);
    } else {
      body.scheduledFor = null;
    }
  } else {
    const ed = currentState.tasks.find((t) => t.id === editingTaskId);
    if (ed && ed.status === 'pending') {
      if (sched) {
        body.scheduledFor = sched.atIso;
        body.scheduledForMs = Number(sched.atMs);
      } else {
        body.scheduledFor = null;
      }
    }
  }
  try {
    if (editingTaskId) {
      await api(`/api/tasks/${editingTaskId}`, { method: 'PUT', body });
      closeEditor();
    } else {
      await api('/api/tasks', { method: 'POST', body });
      els.title.value = '';
      els.prompt.value = '';
      lastDepsSignature = '';
      renderDeps();
    }
    refresh();
  } catch (err) {
    alert(err.message);
  }
});

els.taskCancel.addEventListener('click', () => closeEditor());

els.taskDelete.addEventListener('click', async () => {
  if (!editingTaskId) return;
  if (!confirm('Delete this task?')) return;
  try {
    await api(`/api/tasks/${editingTaskId}`, { method: 'DELETE' });
    closeEditor();
    refresh();
  } catch (err) {
    alert(err.message);
  }
});

els.taskReset.addEventListener('click', async () => {
  if (!editingTaskId) return;
  try {
    await api(`/api/tasks/${editingTaskId}/reset`, { method: 'POST' });
    const id = editingTaskId;
    await refresh();
    await openEditor(id, { force: true });
  } catch (err) {
    alert(err.message);
  }
});

els.taskArchive.addEventListener('click', async () => {
  if (!editingTaskId) return;
  const task = currentState.tasks.find((t) => t.id === editingTaskId);
  if (!task) return;
  const endpoint = task.archived ? 'unarchive' : 'archive';
  try {
    await api(`/api/tasks/${editingTaskId}/${endpoint}`, { method: 'POST' });
    const id = editingTaskId;
    await refresh();
    await openEditor(id, { force: true });
  } catch (err) {
    alert(err.message);
  }
});

els.taskStatusSelect.addEventListener('change', async () => {
  if (!editingTaskId) return;
  const newStatus = els.taskStatusSelect.value;
  const failedTask = newStatus === 'failed'
    ? currentState.tasks.find((t) => t.id === editingTaskId)
    : null;
  try {
    await api(`/api/tasks/${editingTaskId}/status`, {
      method: 'PUT',
      body: { status: newStatus },
    });
    if (failedTask) {
      const failedId = failedTask.id;
      closeEditor();
      retryContext = { id: failedId, title: failedTask.title, prompt: failedTask.prompt };
      els.title.value = `${failedTask.title} -- fix needed`;
      const quoted = failedTask.prompt.split('\n').map((l) => `> ${l}`).join('\n');
      els.prompt.value = quoted + '\n\n';
      // Populate and show model override dropdown
      const globalOpts = [...document.getElementById('model').options];
      els.taskModelSelect.innerHTML = globalOpts
        .map((o) => `<option value="${o.value}"${o.value === currentState.model ? ' selected' : ''}>${o.textContent}</option>`)
        .join('');
      els.taskModelOverride.classList.remove('hidden');
      await refresh();
      // Check only the failed task as dependency
      for (const cb of els.depsList.querySelectorAll('input[type=checkbox]')) {
        cb.checked = cb.value === failedId;
      }
      els.prompt.focus();
      els.prompt.selectionStart = els.prompt.value.length;
      els.prompt.selectionEnd = els.prompt.value.length;
    } else {
      const id = editingTaskId;
      await refresh();
      await openEditor(id, { force: true });
    }
  } catch (err) {
    alert(err.message);
  }
});

els.archiveFilterBtn.addEventListener('click', () => {
  showArchived = !showArchived;
  renderTasks();
});

els.taskLog.addEventListener('click', () => {
  if (!editingTaskId) return;
  const task = currentState.tasks.find((t) => t.id === editingTaskId);
  if (!task) return;
  viewingLogId = editingTaskId;
  els.logTitle.textContent = `Log — ${task.title}`;
  els.logModal.classList.remove('hidden');
  refreshLog();
});

els.model.addEventListener('change', async () => {
  await api('/api/model', { method: 'PUT', body: { model: els.model.value } });
});

els.project.addEventListener('change', async () => {
  await api('/api/selected-project', {
    method: 'PUT',
    body: { id: els.project.value || null },
  });
  refresh();
});

els.condaEnv.addEventListener('change', async () => {
  await api('/api/conda-env', {
    method: 'PUT',
    body: { env: els.condaEnv.value || null },
  });
  refresh();
});

els.newProjectForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/projects', {
      method: 'POST',
      body: { name: els.projectName.value, path: els.projectPath.value },
    });
    els.projectName.value = '';
    els.projectPath.value = '';
    refresh();
  } catch (err) {
    alert(err.message);
  }
});

els.projectsBtn.addEventListener('click', () => {
  els.projectsModal.classList.remove('hidden');
});
els.projectsClose.addEventListener('click', () => {
  els.projectsModal.classList.add('hidden');
});
els.projectsModal.addEventListener('click', (e) => {
  if (e.target === els.projectsModal) els.projectsModal.classList.add('hidden');
});

els.projectsList.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act="delete-project"]');
  if (!btn) return;
  if (!confirm('Delete this project?')) return;
  await api(`/api/projects/${btn.dataset.id}`, { method: 'DELETE' });
  refresh();
});

els.workBtn.addEventListener('click', async () => {
  await api('/api/work', { method: 'POST' });
  refresh();
});

els.stopBtn.addEventListener('click', async () => {
  if (!confirm('Stop all running tasks?')) return;
  await api('/api/stop', { method: 'POST' });
  refresh();
});

els.tasks.addEventListener('click', (e) => {
  const row = e.target.closest('.task-compact');
  if (!row) return;
  void openEditor(row.dataset.id);
});
els.tasks.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const row = e.target.closest('.task-compact');
  if (!row) return;
  e.preventDefault();
  void openEditor(row.dataset.id);
});

els.newTicketBtn.addEventListener('click', async () => {
  const ok = await savePendingTaskEditBeforeLeave();
  if (!ok) return;
  closeEditor();
  els.title.focus();
});

els.consoleClear.addEventListener('click', () => {
  els.consoleBody.scrollTop = els.consoleBody.scrollHeight;
});

els.logClose.addEventListener('click', () => {
  els.logModal.classList.add('hidden');
  viewingLogId = null;
});

function hasSelectionInside(el) {
  const sel = window.getSelection();
  return sel && sel.rangeCount > 0 && !sel.isCollapsed && el.contains(sel.anchorNode);
}

function setTextIfChanged(el, text) {
  if (el.textContent === text) return false;
  el.textContent = text;
  return true;
}

async function refreshLog() {
  if (!viewingLogId) return;
  if (hasSelectionInside(els.logBody)) return;
  try {
    const res = await fetch(`/api/logs/${viewingLogId}`);
    const text = await res.text();
    const atBottom = els.logBody.scrollTop + els.logBody.clientHeight >= els.logBody.scrollHeight - 20;
    if (setTextIfChanged(els.logBody, text) && atBottom)
      els.logBody.scrollTop = els.logBody.scrollHeight;
  } catch {}
}

async function refreshConsole() {
  if (!editingTaskId) {
    els.consoleTitle.textContent = 'no task selected';
    setTextIfChanged(els.consoleBody, 'Select a task above to view its Claude Code output.');
    return;
  }
  const task = currentState.tasks.find((t) => t.id === editingTaskId);
  if (!task) return;
  els.consoleTitle.textContent = task.title;
  if (!task.logFile) {
    setTextIfChanged(els.consoleBody, '(no output yet — task has not started)');
    return;
  }
  if (hasSelectionInside(els.consoleBody)) return;
  try {
    const res = await fetch(`/api/logs/${task.id}`);
    if (!res.ok) {
      setTextIfChanged(els.consoleBody, '(log unavailable)');
      return;
    }
    const text = await res.text();
    const atBottom =
      els.consoleBody.scrollTop + els.consoleBody.clientHeight >= els.consoleBody.scrollHeight - 20;
    if (setTextIfChanged(els.consoleBody, text || '(empty)') && atBottom)
      els.consoleBody.scrollTop = els.consoleBody.scrollHeight;
  } catch {}
}

// Enter on datetime-local is treated like other single-line fields and submits
// the form, often with an empty or partial value → task unscheduled and runs
// immediately. Completion should use the picker UI; use the Add/Save button to submit.
els.taskSchedule.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') e.preventDefault();
});

loadCondaEnvs();
refresh();
setInterval(refresh, 1500);
