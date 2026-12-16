let activeProjectId = null;
let projectsCache = [];
let tasksCache = [];
let activeTaskFilter = "all";
let currentFolderPath = "";

// Multi-tab editor state: Map<relPath, { relPath, name, content, savedContent, mode, langLabel }>
const openTabs = new Map();
let activeTabPath = null;
let cmEditor = null;
let suppressEditorChange = false;

function initCodeMirror() {
    const textarea = document.getElementById("code-editor-textarea");
    cmEditor = CodeMirror.fromTextArea(textarea, {
        theme: "material-ocean",
        lineNumbers: true,
        styleActiveLine: true,
        matchBrackets: true,
        autoCloseBrackets: true,
        indentUnit: 4,
        tabSize: 4,
        indentWithTabs: false,
        extraKeys: {
            "Ctrl-S": () => saveActiveFile(),
            "Cmd-S": () => saveActiveFile(),
            "Ctrl-/": "toggleComment",
            "Cmd-/": "toggleComment",
            Tab: (cm) => {
                if (cm.somethingSelected()) {
                    cm.indentSelection("add");
                } else {
                    cm.replaceSelection("    ", "end");
                }
            },
        },
    });

    cmEditor.on("change", () => {
        if (suppressEditorChange || !activeTabPath) return;
        const tab = openTabs.get(activeTabPath);
        if (!tab) return;

        tab.content = cmEditor.getValue();
        const isDirty = tab.content !== tab.savedContent;
        document.getElementById("editor-dirty-badge").classList.toggle("hidden", !isDirty);
        if (isDirty) {
            document.getElementById("editor-save-status").textContent = "";
        }
        renderEditorTabs();
    });

    cmEditor.on("cursorActivity", () => {
        const pos = cmEditor.getCursor();
        document.getElementById("status-cursor").textContent = `Ln ${pos.line + 1}, Col ${pos.ch + 1}`;
    });
}

function detectLanguage(filename) {
    const ext = filename.split(".").pop().toLowerCase();
    const map = {
        py: { mode: "python", label: "Python", badge: "PY" },
        js: { mode: "javascript", label: "JavaScript", badge: "JS" },
        json: { mode: { name: "javascript", json: true }, label: "JSON", badge: "JSON" },
        html: { mode: "htmlmixed", label: "HTML", badge: "HTML" },
        htm: { mode: "htmlmixed", label: "HTML", badge: "HTML" },
        css: { mode: "css", label: "CSS", badge: "CSS" },
        sql: { mode: "sql", label: "SQL", badge: "SQL" },
        md: { mode: "markdown", label: "Markdown", badge: "MD" },
    };
    return map[ext] || { mode: null, label: "Plain Text", badge: ext.toUpperCase().slice(0, 4) || "FILE" };
}

function buildProgressRing(pct, color) {
    const radius = 16;
    const circumference = 2 * Math.PI * radius;
    const offset = circumference - (pct / 100) * circumference;
    return `
        <div class="ring-wrap">
            <svg width="40" height="40">
                <circle cx="20" cy="20" r="${radius}" stroke="rgba(148,163,184,0.18)" stroke-width="3.2" fill="none" />
                <circle cx="20" cy="20" r="${radius}" stroke="${color}" stroke-width="3.2" fill="none"
                        stroke-dasharray="${circumference}" stroke-dashoffset="${offset}" stroke-linecap="round" />
            </svg>
            <span class="ring-label">${Math.round(pct)}%</span>
        </div>
    `;
}

async function initDashboard() {
    initCodeMirror();
    const healthRes = await fetch("/api/health");
    const health = await healthRes.json();
    if (health.user) {
        document.getElementById("user-greeting").textContent = `@${health.user.display_name.toLowerCase()}`;
    }
    await loadProjects();
}

async function loadProjects() {
    const res = await fetch("/api/projects");
    projectsCache = await res.json();

    const list = document.getElementById("projects-list");
    list.innerHTML = "";

    let totalTasks = 0;
    let completedTasks = 0;

    projectsCache.forEach((proj) => {
        totalTasks += proj.total_tasks;
        completedTasks += proj.completed_tasks;

        const card = document.createElement("div");
        card.className = `project-card ${proj.id === activeProjectId ? "active" : ""}`;
        card.innerHTML = `
            <div class="project-info">
                <strong>${proj.name}</strong>
                <span class="project-meta">${proj.category} · ${proj.completed_tasks}/${proj.total_tasks}</span>
            </div>
            ${buildProgressRing(proj.completion_pct, proj.color || "#38bdf8")}
        `;
        card.addEventListener("click", () => selectProject(proj.id));
        list.appendChild(card);
    });

    document.getElementById("stat-projects").textContent = projectsCache.length;
    document.getElementById("stat-total-tasks").textContent = totalTasks;
    document.getElementById("stat-completed-tasks").textContent = completedTasks;

    if (!activeProjectId && projectsCache.length > 0) {
        await selectProject(projectsCache[0].id);
    }
}

async function selectProject(projectId) {
    const switchedProject = activeProjectId !== projectId;
    activeProjectId = projectId;

    const project = projectsCache.find((p) => p.id === projectId);
    if (!project) return;

    document.getElementById("active-project-title").textContent = project.name;
    document.getElementById("active-project-path").textContent = project.root_path;
    const dot = document.getElementById("active-project-dot");
    dot.style.background = project.color || "#38bdf8";
    dot.style.boxShadow = `0 0 12px ${project.color || "#38bdf8"}`;

    document.getElementById("new-task-form").classList.remove("hidden");

    document.querySelectorAll(".project-card").forEach((el, idx) => {
        el.classList.toggle("active", projectsCache[idx].id === projectId);
    });

    if (switchedProject) {
        openTabs.clear();
        activeTabPath = null;
        renderEditorTabs();
        syncEditorUI();
    }

    await loadTasks(projectId);
    await loadFiles(projectId, "");
}

async function loadTasks(projectId) {
    const res = await fetch(`/api/projects/${projectId}/tasks`);
    tasksCache = await res.json();
    renderFilteredTasks();
}

function renderFilteredTasks() {
    const list = document.getElementById("tasks-list");
    list.innerHTML = "";

    const filtered = tasksCache.filter((t) => {
        if (activeTaskFilter === "active") return t.status !== "completed";
        if (activeTaskFilter === "completed") return t.status === "completed";
        return true;
    });

    if (filtered.length === 0) {
        list.innerHTML = `<li class="project-meta">No tasks in this view.</li>`;
        return;
    }

    filtered.forEach((task) => {
        const isCompleted = task.status === "completed";
        const li = document.createElement("li");
        li.className = `task-item ${isCompleted ? "completed" : ""}`;
        li.innerHTML = `
            <div class="task-left">
                <input type="checkbox" ${isCompleted ? "checked" : ""} />
                <span class="task-title">${task.title}</span>
                <span class="priority-tag prio-${task.priority}">${task.priority}</span>
            </div>
            <button class="delete-btn" title="Delete task">✕</button>
        `;

        li.querySelector("input").addEventListener("change", async (e) => {
            const newStatus = e.target.checked ? "completed" : "todo";
            await fetch(`/api/tasks/${task.id}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ status: newStatus }),
            });
            await loadProjects();
            await loadTasks(activeProjectId);
        });

        li.querySelector(".delete-btn").addEventListener("click", async () => {
            await fetch(`/api/tasks/${task.id}`, { method: "DELETE" });
            await loadProjects();
            await loadTasks(activeProjectId);
        });

        list.appendChild(li);
    });
}

async function loadFiles(projectId, subPath = "") {
    currentFolderPath = subPath;
    const query = subPath ? `?path=${encodeURIComponent(subPath)}` : "";
    const res = await fetch(`/api/projects/${projectId}/files${query}`);
    const data = await res.json();

    const statusEl = document.getElementById("files-status");
    const breadcrumbEl = document.getElementById("files-breadcrumb");
    const list = document.getElementById("files-list");

    breadcrumbEl.textContent = data.current_path ? `/${data.current_path}` : "/";
    list.innerHTML = "";

    if (!data.exists) {
        statusEl.textContent = "Missing folder";
        list.innerHTML = `<li class="project-meta">Folder does not exist on disk yet.</li>`;
        return;
    }

    statusEl.textContent = `${data.entries.length} items`;

    if (data.parent_path !== null) {
        const backLi = document.createElement("li");
        backLi.className = "file-entry is-dir";
        backLi.innerHTML = `<span class="file-name-wrap"><span class="file-badge">UP</span>..</span>`;
        backLi.addEventListener("click", () => loadFiles(projectId, data.parent_path));
        list.appendChild(backLi);
    }

    if (data.entries.length === 0 && data.parent_path === null) {
        list.innerHTML = `<li class="project-meta">Empty directory</li>`;
        return;
    }

    data.entries.forEach((entry) => {
        const li = document.createElement("li");
        const lang = entry.is_dir ? { badge: "DIR" } : detectLanguage(entry.name);
        li.className = `file-entry ${entry.is_dir ? "is-dir" : ""} ${entry.rel_path === activeTabPath ? "active-file" : ""}`;
        li.innerHTML = `
            <span class="file-name-wrap">
                <span class="file-badge">${lang.badge}</span>
                <span>${entry.name}</span>
            </span>
        `;

        li.addEventListener("click", () => {
            if (entry.is_dir) {
                loadFiles(projectId, entry.rel_path);
            } else {
                openFileInTab(projectId, entry.rel_path, entry.name);
            }
        });

        list.appendChild(li);
    });
}

async function openFileInTab(projectId, relPath, fileName) {
    if (openTabs.has(relPath)) {
        activateTab(relPath);
        return;
    }

    const res = await fetch(`/api/projects/${projectId}/file-content?path=${encodeURIComponent(relPath)}`);
    const data = await res.json();

    if (!res.ok) {
        alert(data.error || "Unable to open file.");
        return;
    }

    const lang = detectLanguage(data.name);
    openTabs.set(data.rel_path, {
        relPath: data.rel_path,
        name: data.name,
        content: data.content,
        savedContent: data.content,
        mode: lang.mode,
        langLabel: lang.label,
    });

    activateTab(data.rel_path);
}

function activateTab(relPath) {
    activeTabPath = relPath;
    renderEditorTabs();
    syncEditorUI();
    highlightActiveTreeFile();
}

function closeTab(relPath) {
    openTabs.delete(relPath);
    if (activeTabPath === relPath) {
        const remaining = Array.from(openTabs.keys());
        activeTabPath = remaining.length > 0 ? remaining[remaining.length - 1] : null;
    }
    renderEditorTabs();
    syncEditorUI();
    highlightActiveTreeFile();
}

function renderEditorTabs() {
    const bar = document.getElementById("editor-tabs-bar");
    bar.innerHTML = "";

    if (openTabs.size === 0) {
        bar.innerHTML = `<div class="empty-tab-hint">Click any file in the explorer to open in editor</div>`;
        return;
    }

    openTabs.forEach((tab) => {
        const isDirty = tab.content !== tab.savedContent;
        const tabEl = document.createElement("div");
        tabEl.className = `editor-tab ${tab.relPath === activeTabPath ? "active" : ""}`;
        tabEl.innerHTML = `
            <span>${tab.name}</span>
            ${isDirty ? '<span class="tab-dirty-dot">●</span>' : ""}
            <span class="tab-close" title="Close tab">×</span>
        `;

        tabEl.addEventListener("click", (e) => {
            if (e.target.classList.contains("tab-close")) {
                e.stopPropagation();
                closeTab(tab.relPath);
            } else {
                activateTab(tab.relPath);
            }
        });

        bar.appendChild(tabEl);
    });
}

function syncEditorUI() {
    const emptyState = document.getElementById("editor-empty-state");
    const toolbar = document.getElementById("editor-toolbar");
    const dirtyBadge = document.getElementById("editor-dirty-badge");
    const saveStatus = document.getElementById("editor-save-status");

    if (!activeTabPath || !openTabs.has(activeTabPath)) {
        emptyState.classList.remove("hidden");
        toolbar.classList.add("hidden");
        document.getElementById("status-lang").textContent = "Plain Text";
        return;
    }

    const tab = openTabs.get(activeTabPath);
    emptyState.classList.add("hidden");
    toolbar.classList.remove("hidden");

    document.getElementById("viewer-filename").textContent = tab.relPath;
    document.getElementById("status-lang").textContent = tab.langLabel;
    dirtyBadge.classList.toggle("hidden", tab.content === tab.savedContent);
    saveStatus.textContent = "";

    suppressEditorChange = true;
    cmEditor.setOption("mode", tab.mode);
    cmEditor.setValue(tab.content);
    cmEditor.refresh();
    suppressEditorChange = false;
}

function highlightActiveTreeFile() {
    document.querySelectorAll("#files-list .file-entry").forEach((el) => {
        const nameEl = el.querySelector(".file-name-wrap span:last-child");
        if (!nameEl) return;
        const activeName = activeTabPath ? activeTabPath.split("/").pop() : null;
        el.classList.toggle("active-file", Boolean(activeName && nameEl.textContent === activeName));
    });
}

async function saveActiveFile() {
    if (!activeProjectId || !activeTabPath || !openTabs.has(activeTabPath)) return;

    const tab = openTabs.get(activeTabPath);
    const saveStatus = document.getElementById("editor-save-status");
    saveStatus.textContent = "Saving...";

    const res = await fetch(`/api/projects/${activeProjectId}/file-content`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            path: tab.relPath,
            content: cmEditor.getValue(),
        }),
    });

    const data = await res.json();
    if (!res.ok) {
        saveStatus.textContent = data.error || "Save failed";
        return;
    }

    tab.content = cmEditor.getValue();
    tab.savedContent = tab.content;
    document.getElementById("editor-dirty-badge").classList.add("hidden");
    saveStatus.textContent = `Saved (${data.size_bytes} B)`;
    renderEditorTabs();
}

// Event Listeners
document.getElementById("save-file-btn").addEventListener("click", saveActiveFile);

document.getElementById("toggle-expand-ide-btn").addEventListener("click", (e) => {
    const shell = document.getElementById("studio-shell");
    const expanded = shell.classList.toggle("editor-expanded");
    e.target.textContent = expanded ? "Restore Grid" : "Expand Editor";
    if (cmEditor) setTimeout(() => cmEditor.refresh(), 50);
});

document.querySelectorAll("#task-filters .filter-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
        document.querySelectorAll("#task-filters .filter-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        activeTaskFilter = btn.dataset.filter;
        renderFilteredTasks();
    });
});

document.getElementById("new-task-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!activeProjectId) return;

    const titleInput = document.getElementById("task-title-input");
    const prioritySelect = document.getElementById("task-priority-select");

    await fetch("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            project_id: activeProjectId,
            title: titleInput.value.trim(),
            priority: prioritySelect.value,
        }),
    });

    titleInput.value = "";
    await loadProjects();
    await loadTasks(activeProjectId);
});

document.getElementById("toggle-project-form-btn").addEventListener("click", () => {
    document.getElementById("new-project-form").classList.toggle("hidden");
});

document.getElementById("new-project-form").addEventListener("submit", async (e) => {
    e.preventDefault();

    const payload = {
        name: document.getElementById("proj-name-input").value.trim(),
        root_path: document.getElementById("proj-path-input").value.trim(),
        category: document.getElementById("proj-category-input").value.trim() || "General",
        color: document.getElementById("proj-color-input").value,
        deadline: document.getElementById("proj-deadline-input").value || null,
    };

    const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });

    if (!res.ok) {
        const err = await res.json();
        alert(err.error || "Failed to create project.");
        return;
    }

    const created = await res.json();
    e.target.reset();
    e.target.classList.add("hidden");

    await loadProjects();
    await selectProject(created.id);
});

initDashboard();