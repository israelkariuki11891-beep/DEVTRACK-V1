const params = new URLSearchParams(window.location.search);
let activeProjectId = params.get("id") ? Number(params.get("id")) : null;
let currentFolder = "";
const openTabs = new Map();
let activeTabPath = null;
let cm = null;
let ignoreChanges = false;

function setupEditor() {
    const tabWidth = Number(localStorage.getItem("devtrack_tab_size") || 4);
    const fontSize = localStorage.getItem("devtrack_font_size") || "14";

    cm = CodeMirror.fromTextArea(document.getElementById("cm-textarea"), {
        theme: "material-ocean",
        lineNumbers: true,
        styleActiveLine: true,
        matchBrackets: true,
        autoCloseBrackets: true,
        indentUnit: tabWidth,
        tabSize: tabWidth,
        indentWithTabs: false,
        extraKeys: {
            "Ctrl-S": () => saveCurrentFile(),
            "Cmd-S": () => saveCurrentFile(),
            "Ctrl-/": "toggleComment",
            "Cmd-/": "toggleComment",
            Tab: (instance) => {
                if (instance.somethingSelected()) {
                    instance.indentSelection("add");
                } else {
                    instance.replaceSelection(" ".repeat(tabWidth), "end");
                }
            },
        },
    });

    cm.getWrapperElement().style.fontSize = `${fontSize}px`;

    cm.on("change", () => {
        if (ignoreChanges || !activeTabPath) return;
        const tab = openTabs.get(activeTabPath);
        if (!tab) return;
        tab.content = cm.getValue();
        const dirty = tab.content !== tab.savedContent;
        document.getElementById("unsaved-pill").classList.toggle("hidden", !dirty);
        if (dirty) document.getElementById("saved-feedback").textContent = "";
        renderTabs();
    });

    cm.on("cursorActivity", () => {
        const pos = cm.getCursor();
        document.getElementById("footer-cursor").textContent = `Ln ${pos.line + 1}, Col ${pos.ch + 1}`;
    });
}

function getLangMeta(filename) {
    const ext = filename.split(".").pop().toLowerCase();
    const lookup = {
        py: { mode: "python", label: "Python", tag: "PY" },
        js: { mode: "javascript", label: "JavaScript", tag: "JS" },
        json: { mode: { name: "javascript", json: true }, label: "JSON", tag: "JSON" },
        html: { mode: "htmlmixed", label: "HTML", tag: "HTML" },
        css: { mode: "css", label: "CSS", tag: "CSS" },
        sql: { mode: "sql", label: "SQL", tag: "SQL" },
        md: { mode: "markdown", label: "Markdown", tag: "MD" },
    };
    return lookup[ext] || { mode: null, label: "Plain Text", tag: ext.toUpperCase().slice(0, 4) || "FILE" };
}

async function initIde() {
    setupEditor();
    const res = await fetch("/api/projects");
    const projects = await res.json();
    const select = document.getElementById("ide-project-select");
    select.innerHTML = "";

    if (!projects.length) {
        select.innerHTML = `<option>No projects — create one first</option>`;
        return;
    }

    projects.forEach((p) => {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = p.name;
        select.appendChild(opt);
    });

    if (!activeProjectId || !projects.some((p) => p.id === activeProjectId)) {
        activeProjectId = projects[0].id;
    }
    select.value = activeProjectId;

    const currentProj = projects.find((p) => p.id === activeProjectId);
    document.getElementById("ide-root-label").textContent = currentProj.root_path;

    select.addEventListener("change", async () => {
        activeProjectId = Number(select.value);
        const chosen = projects.find((p) => p.id === activeProjectId);
        document.getElementById("ide-root-label").textContent = chosen.root_path;
        openTabs.clear();
        activeTabPath = null;
        renderTabs();
        syncEditor();
        await loadFolder("");
    });

    await loadFolder("");
}

async function loadFolder(subPath) {
    currentFolder = subPath;
    const query = subPath ? `?path=${encodeURIComponent(subPath)}` : "";
    const res = await fetch(`/api/projects/${activeProjectId}/files${query}`);
    const data = await res.json();

    document.getElementById("explorer-path").textContent = data.current_path ? `/${data.current_path}` : "/";
    const tree = document.getElementById("explorer-tree");
    tree.innerHTML = "";

    if (data.parent_path !== null) {
        const up = document.createElement("li");
        up.className = "explorer-item is-dir";
        up.innerHTML = `<span class="ext-tag">UP</span><span>..</span>`;
        up.addEventListener("click", () => loadFolder(data.parent_path));
        tree.appendChild(up);
    }

    data.entries.forEach((entry) => {
        const meta = entry.is_dir ? { tag: "DIR" } : getLangMeta(entry.name);
        const li = document.createElement("li");
        li.className = `explorer-item ${entry.is_dir ? "is-dir" : ""} ${entry.rel_path === activeTabPath ? "active" : ""}`;
        li.innerHTML = `<span class="ext-tag">${meta.tag}</span><span>${entry.name}</span>`;
        li.addEventListener("click", () => {
            if (entry.is_dir) loadFolder(entry.rel_path);
            else openFile(entry.rel_path);
        });
        tree.appendChild(li);
    });
}

async function openFile(relPath) {
    if (openTabs.has(relPath)) {
        activeTabPath = relPath;
        renderTabs();
        syncEditor();
        return;
    }

    const res = await fetch(`/api/projects/${activeProjectId}/file-content?path=${encodeURIComponent(relPath)}`);
    const data = await res.json();
    if (!res.ok) return alert(data.error || "Unable to open file.");

    const meta = getLangMeta(data.name);
    openTabs.set(data.rel_path, {
        relPath: data.rel_path,
        name: data.name,
        content: data.content,
        savedContent: data.content,
        mode: meta.mode,
        label: meta.label,
    });

    activeTabPath = data.rel_path;
    renderTabs();
    syncEditor();
}

function renderTabs() {
    const strip = document.getElementById("ide-tabs-strip");
    strip.innerHTML = "";

    if (!openTabs.size) {
        strip.innerHTML = `<span class="mono-muted tab-placeholder">Select a file on the left to start coding</span>`;
        return;
    }

    openTabs.forEach((tab) => {
        const dirty = tab.content !== tab.savedContent;
        const el = document.createElement("div");
        el.className = `ide-tab ${tab.relPath === activeTabPath ? "active" : ""}`;
        el.innerHTML = `
            <span>${tab.name}</span>
            ${dirty ? '<span class="dirty-dot">●</span>' : ""}
            <span class="close-x">×</span>
        `;
        el.addEventListener("click", (e) => {
            if (e.target.classList.contains("close-x")) {
                e.stopPropagation();
                openTabs.delete(tab.relPath);
                if (activeTabPath === tab.relPath) {
                    const keys = Array.from(openTabs.keys());
                    activeTabPath = keys.length ? keys[keys.length - 1] : null;
                }
                renderTabs();
                syncEditor();
            } else {
                activeTabPath = tab.relPath;
                renderTabs();
                syncEditor();
            }
        });
        strip.appendChild(el);
    });
}

function syncEditor() {
    const welcome = document.getElementById("ide-welcome");
    const infoBar = document.getElementById("editor-info-bar");

    if (!activeTabPath || !openTabs.has(activeTabPath)) {
        welcome.classList.remove("hidden");
        infoBar.classList.add("hidden");
        document.getElementById("footer-lang").textContent = "Plain Text";
        return;
    }

    const tab = openTabs.get(activeTabPath);
    welcome.classList.add("hidden");
    infoBar.classList.remove("hidden");

    document.getElementById("active-file-label").textContent = tab.relPath;
    document.getElementById("footer-lang").textContent = tab.label;
    document.getElementById("unsaved-pill").classList.toggle("hidden", tab.content === tab.savedContent);
    document.getElementById("saved-feedback").textContent = "";

    ignoreChanges = true;
    cm.setOption("mode", tab.mode);
    cm.setValue(tab.content);
    cm.refresh();
    ignoreChanges = false;
}

async function saveCurrentFile() {
    if (!activeProjectId || !activeTabPath) return;
    const tab = openTabs.get(activeTabPath);
    const fb = document.getElementById("saved-feedback");
    fb.textContent = "Saving...";

    const res = await fetch(`/api/projects/${activeProjectId}/file-content`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: tab.relPath, content: cm.getValue() }),
    });
    const data = await res.json();
    if (!res.ok) {
        fb.textContent = data.error || "Error saving";
        return;
    }

    tab.content = cm.getValue();
    tab.savedContent = tab.content;
    document.getElementById("unsaved-pill").classList.add("hidden");
    fb.textContent = `Saved (${data.size_bytes} B)`;
    renderTabs();
}

async function promptCreateEntry(kind) {
    if (!activeProjectId) return;
    const name = prompt(`Enter new ${kind} name (inside ${currentFolder || "/"}):`);
    if (!name || !name.trim()) return;
    const relPath = currentFolder ? `${currentFolder}/${name.trim()}` : name.trim();

    const res = await fetch(`/api/projects/${activeProjectId}/files`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: relPath, kind }),
    });
    const data = await res.json();
    if (!res.ok) return alert(data.error || `Could not create ${kind}.`);

    await loadFolder(currentFolder);
    if (kind === "file") await openFile(data.rel_path);
}

document.getElementById("ide-save-btn").addEventListener("click", saveCurrentFile);
document.getElementById("new-file-btn").addEventListener("click", () => promptCreateEntry("file"));
document.getElementById("new-folder-btn").addEventListener("click", () => promptCreateEntry("folder"));

initIde();