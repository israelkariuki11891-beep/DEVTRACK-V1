let activeProjectId = null;
let projectsCache = [];
let activeFilePath = null;
let currentFolderPath = "";

async function initDashboard() {
    const healthRes = await fetch("/api/health");
    const health = await healthRes.json();
    if (health.user) {
        document.getElementById("user-greeting").textContent = `Workspace: ${health.user.display_name}`;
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
            <div class="project-top">
                <strong>${proj.name}</strong>
                <span class="project-meta">${proj.completion_pct}%</span>
            </div>
            <div class="project-meta">${proj.category} · ${proj.completed_tasks}/${proj.total_tasks} tasks</div>
            <div class="progress-track">
                <div class="progress-fill" style="width: ${proj.completion_pct}%; background: ${proj.color};"></div>
            </div>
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
    activeProjectId = projectId;
    const project = projectsCache.find((p) => p.id === projectId);
    if (!project) return;

    document.getElementById("active-project-title").textContent = project.name;
    document.getElementById("active-project-path").textContent = project.root_path;
    document.getElementById("new-task-form").classList.remove("hidden");

    document.querySelectorAll(".project-card").forEach((el, idx) => {
        el.classList.toggle("active", projectsCache[idx].id === projectId);
    });

    await loadTasks(projectId);
    await loadFiles(projectId);
}

async function loadTasks(projectId) {
    const res = await fetch(`/api/projects/${projectId}/tasks`);
    const tasks = await res.json();

    const list = document.getElementById("tasks-list");
    list.innerHTML = "";

    if (tasks.length === 0) {
        list.innerHTML = `<li class="project-meta">No tasks yet. Add one above.</li>`;
        return;
    }

    tasks.forEach((task) => {
        const isCompleted = task.status === "completed";
        const li = document.createElement("li");
        li.className = `task-item ${isCompleted ? "completed" : ""}`;
        li.innerHTML = `
            <div class="task-left">
                <input type="checkbox" ${isCompleted ? "checked" : ""} />
                <span class="task-title">${task.title}</span>
                <span class="priority-tag">${task.priority}</span>
            </div>
            <button class="delete-btn" title="Delete task">Delete</button>
        `;

        li.querySelector("input").addEventListener("change", async (e) => {
            const newStatus = e.target.checked ? "completed" : "todo";
            await fetch(`/api/tasks/${task.id}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ status: newStatus }),
            });
            await loadProjects();
            await loadTasks(projectId);
        });

        li.querySelector(".delete-btn").addEventListener("click", async () => {
            await fetch(`/api/tasks/${task.id}`, { method: "DELETE" });
            await loadProjects();
            await loadTasks(projectId);
        });

        list.appendChild(li);
    });
}

async function loadFiles(projectId, subPath = "", keepEditorOpen = false) {
    currentFolderPath = subPath;
    const query = subPath ? `?path=${encodeURIComponent(subPath)}` : "";
    const res = await fetch(`/api/projects/${projectId}/files${query}`);
    const data = await res.json();

    const statusEl = document.getElementById("files-status");
    const breadcrumbEl = document.getElementById("files-breadcrumb");
    const list = document.getElementById("files-list");
    const viewer = document.getElementById("file-viewer");

    if (!keepEditorOpen) {
        activeFilePath = null;
        viewer.classList.add("hidden");
    }

    breadcrumbEl.textContent = data.current_path ? `/${data.current_path}` : "/";
    list.innerHTML = "";

    if (!data.exists) {
        statusEl.textContent = "Folder not found on disk";
        list.innerHTML = `<li class="project-meta">Directory does not exist yet at ${data.root_path}</li>`;
        return;
    }

    statusEl.textContent = `${data.entries.length} item(s)`;

    if (data.parent_path !== null) {
        const backLi = document.createElement("li");
        backLi.className = "file-entry is-dir";
        backLi.innerHTML = `<span>.. (Parent Folder)</span><span class="file-size">up</span>`;
        backLi.addEventListener("click", () => loadFiles(projectId, data.parent_path));
        list.appendChild(backLi);
    }

    if (data.entries.length === 0 && data.parent_path === null) {
        list.innerHTML = `<li class="project-meta">Empty workspace folder.</li>`;
        return;
    }

    data.entries.forEach((entry) => {
        const li = document.createElement("li");
        li.className = `file-entry ${entry.is_dir ? "is-dir" : ""}`;
        const label = entry.is_dir ? `[DIR] ${entry.name}` : entry.name;
        const meta = entry.is_dir ? "folder" : `${entry.size_bytes} B`;
        li.innerHTML = `
            <span>${label}</span>
            <span class="file-size">${meta}</span>
        `;

        li.addEventListener("click", () => {
            if (entry.is_dir) {
                loadFiles(projectId, entry.rel_path);
            } else {
                openFilePreview(projectId, entry.rel_path);
            }
        });

        list.appendChild(li);
    });
}

async function openFilePreview(projectId, relPath) {
    const res = await fetch(`/api/projects/${projectId}/file-content?path=${encodeURIComponent(relPath)}`);
    const data = await res.json();

    const viewer = document.getElementById("file-viewer");
    const filenameEl = document.getElementById("viewer-filename");
    const editorEl = document.getElementById("viewer-editor");
    const dirtyBadge = document.getElementById("editor-dirty-badge");
    const statusEl = document.getElementById("editor-save-status");

    dirtyBadge.classList.add("hidden");
    statusEl.textContent = "";

    if (!res.ok) {
        activeFilePath = null;
        filenameEl.textContent = relPath;
        editorEl.value = data.error || "Unable to read file.";
        editorEl.disabled = true;
    } else {
        activeFilePath = data.rel_path;
        filenameEl.textContent = data.rel_path;
        editorEl.value = data.content;
        editorEl.disabled = false;
    }

    viewer.classList.remove("hidden");
}

async function saveActiveFile() {
    if (!activeProjectId || !activeFilePath) return;

    const editorEl = document.getElementById("viewer-editor");
    const statusEl = document.getElementById("editor-save-status");
    const dirtyBadge = document.getElementById("editor-dirty-badge");

    statusEl.textContent = "Saving...";

    const res = await fetch(`/api/projects/${activeProjectId}/file-content`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            path: activeFilePath,
            content: editorEl.value,
        }),
    });

    const data = await res.json();
    if (!res.ok) {
        statusEl.textContent = data.error || "Save failed";
        return;
    }

    dirtyBadge.classList.add("hidden");
    statusEl.textContent = `Saved (${data.size_bytes} B)`;
    await loadFiles(activeProjectId, currentFolderPath, true);
}

const editorTextarea = document.getElementById("viewer-editor");

editorTextarea.addEventListener("input", () => {
    if (activeFilePath) {
        document.getElementById("editor-dirty-badge").classList.remove("hidden");
        document.getElementById("editor-save-status").textContent = "";
    }
});

editorTextarea.addEventListener("keydown", async (e) => {
    if (e.key === "Tab") {
        e.preventDefault();
        const start = editorTextarea.selectionStart;
        const end = editorTextarea.selectionEnd;
        editorTextarea.value =
            editorTextarea.value.substring(0, start) + "    " + editorTextarea.value.substring(end);
        editorTextarea.selectionStart = editorTextarea.selectionEnd = start + 4;
        document.getElementById("editor-dirty-badge").classList.remove("hidden");
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        await saveActiveFile();
    }
});

document.getElementById("save-file-btn").addEventListener("click", saveActiveFile);

document.getElementById("close-viewer-btn").addEventListener("click", () => {
    activeFilePath = null;
    document.getElementById("file-viewer").classList.add("hidden");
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
    const form = document.getElementById("new-project-form");
    form.classList.toggle("hidden");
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