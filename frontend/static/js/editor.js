const params = new URLSearchParams(window.location.search);
let activeProjectId = params.get("id") ? Number(params.get("id")) : null;
let currentFolder = "";
const openTabs = new Map();
let activeTabPath = null;
let editor = null;
let ignoreChanges = false;

// Terminal state
let socket = null;
let term = null;
let fitAddon = null;
let termOpen = true;

function getMonacoLang(filename) {
    const ext = filename.split(".").pop().toLowerCase();
    const map = {
        py: { lang: "python", label: "Python", tag: "PY" },
        js: { lang: "javascript", label: "JavaScript", tag: "JS" },
        ts: { lang: "typescript", label: "TypeScript", tag: "TS" },
        json: { lang: "json", label: "JSON", tag: "JSON" },
        html: { lang: "html", label: "HTML", tag: "HTML" },
        css: { lang: "css", label: "CSS", tag: "CSS" },
        sql: { lang: "sql", label: "SQL", tag: "SQL" },
        md: { lang: "markdown", label: "Markdown", tag: "MD" },
        ps1: { lang: "powershell", label: "PowerShell", tag: "PS1" },
    };
    return map[ext] || { lang: "plaintext", label: "Plain Text", tag: ext.toUpperCase().slice(0, 4) || "FILE" };
}

function initMonaco() {
    return new Promise((resolve) => {
        require.config({
            paths: { vs: "https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.58.0/min/vs" },
        });
        require(["vs/editor/editor.main"], () => {
            const tabWidth = Number(localStorage.getItem("devtrack_tab_size") || 4);
            const fontSize = Number(localStorage.getItem("devtrack_font_size") || 14);
            const appTheme = localStorage.getItem("devtrack_theme") || "aurora";

            editor = monaco.editor.create(document.getElementById("monaco-container"), {
                value: "",
                language: "plaintext",
                theme: appTheme === "daylight" ? "vs" : "vs-dark",
                fontFamily: "'JetBrains Mono', monospace",
                fontSize,
                tabSize: tabWidth,
                automaticLayout: true,
                minimap: { enabled: true },
                smoothScrolling: true,
                cursorBlinking: "smooth",
                wordWrap: "off",
            });

            editor.onDidChangeModelContent(() => {
                if (ignoreChanges || !activeTabPath) return;
                const tab = openTabs.get(activeTabPath);
                if (!tab) return;
                tab.content = editor.getValue();
                const dirty = tab.content !== tab.savedContent;
                document.getElementById("unsaved-pill").classList.toggle("hidden", !dirty);
                if (dirty) document.getElementById("saved-feedback").textContent = "";
                renderTabs();
            });

            editor.onDidChangeCursorPosition((e) => {
                document.getElementById("footer-cursor").textContent =
                    `Ln ${e.position.lineNumber}, Col ${e.position.column}`;
            });

            editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveCurrentFile());
            resolve();
        });
    });
}

function initTerminal() {
    term = new Terminal({
        fontFamily: "'JetBrains Mono', monospace",
        fontSize: 13,
        cursorBlink: true,
        theme: {
            background: "#060912",
            foreground: "#e2e8f0",
            cursor: "#6366f1",
            selectionBackground: "rgba(99, 102, 241, 0.35)",
        },
    });
    fitAddon = new FitAddon.FitAddon();
    term.loadAddon(fitAddon);

    const container = document.getElementById("xterm-container");
    term.open(container);
    fitAddon.fit();

    // Smart Ctrl+C (copy if highlighted, else interrupt), Ctrl+Shift+C (copy), Ctrl+V (let native paste run once)
    term.attachCustomKeyEventHandler((e) => {
        if (e.type !== "keydown") return true;
        const key = e.key.toLowerCase();

        if (e.ctrlKey && !e.shiftKey && key === "c" && term.hasSelection()) {
            navigator.clipboard.writeText(term.getSelection());
            term.clearSelection();
            return false;
        }

        if (e.ctrlKey && e.shiftKey && key === "c") {
            if (term.hasSelection()) {
                navigator.clipboard.writeText(term.getSelection());
                term.clearSelection();
            }
            return false;
        }

        if (e.ctrlKey && key === "v") {
            return false;
        }

        return true;
    });

    // Right-click: copy if highlighted, otherwise paste
    container.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        if (term.hasSelection()) {
            navigator.clipboard.writeText(term.getSelection());
            term.clearSelection();
        } else {
            navigator.clipboard.readText().then((text) => {
                if (text) socket.emit("term_input", { data: text });
            });
        }
    });

    socket = io();
    socket.on("connect", () => startShellForActiveProject());
    socket.on("term_output", (msg) => term.write(msg.data));
    term.onData((data) => {
        if (/^\x1b\[\?[\d;]*c$/.test(data)) return;
        socket.emit("term_input", { data });
    });

    window.addEventListener("resize", () => {
        if (termOpen && fitAddon) {
            fitAddon.fit();
            socket.emit("term_resize", { cols: term.cols, rows: term.rows });
        }
    });
}

function startShellForActiveProject() {
    if (!socket || !term) return;
    fitAddon.fit();
    term.clear();
    socket.emit("term_start", {
        project_id: activeProjectId,
        cols: term.cols,
        rows: term.rows,
    });
}

async function initIde() {
    await initMonaco();

    const res = await fetch("/api/projects");
    const projects = await res.json();
    const select = document.getElementById("ide-project-select");
    select.innerHTML = "";

    if (!projects.length) {
        select.innerHTML = `<option>No projects — create one first</option>`;
        initTerminal();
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
    document.getElementById("ide-root-label").textContent =
        projects.find((p) => p.id === activeProjectId).root_path;

    select.addEventListener("change", async () => {
        activeProjectId = Number(select.value);
        document.getElementById("ide-root-label").textContent =
            projects.find((p) => p.id === activeProjectId).root_path;
        openTabs.forEach((tab) => tab.model.dispose());
        openTabs.clear();
        activeTabPath = null;
        renderTabs();
        syncEditor();
        await loadFolder("");
        startShellForActiveProject();
    });

    await loadFolder("");
    initTerminal();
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
        up.innerHTML = `<span class="ext-tag">UP</span><span class="entry-name">..</span>`;
        up.addEventListener("click", () => loadFolder(data.parent_path));
        tree.appendChild(up);
    }

    data.entries.forEach((entry) => {
        const meta = entry.is_dir ? { tag: "DIR" } : getMonacoLang(entry.name);
        const li = document.createElement("li");
        li.className = `explorer-item ${entry.is_dir ? "is-dir" : ""} ${entry.rel_path === activeTabPath ? "active" : ""}`;
        li.innerHTML = `
            <div class="entry-main">
                <span class="ext-tag">${meta.tag}</span>
                <span class="entry-name">${entry.name}</span>
            </div>
            <div class="entry-actions">
                <button type="button" class="entry-btn" title="Rename">✎</button>
                <button type="button" class="entry-btn danger" title="Delete">×</button>
            </div>
        `;

        li.querySelector(".entry-main").addEventListener("click", () => {
            if (entry.is_dir) loadFolder(entry.rel_path);
            else openFile(entry.rel_path);
        });

        li.querySelector(".entry-btn[title='Rename']").addEventListener("click", async (e) => {
            e.stopPropagation();
            const newName = prompt(`Rename "${entry.name}" to:`, entry.name);
            if (!newName || newName.trim() === entry.name) return;
            const r = await fetch(`/api/projects/${activeProjectId}/files`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ old_path: entry.rel_path, new_name: newName.trim() }),
            });
            if (!r.ok) return alert((await r.json()).error || "Rename failed.");
            await loadFolder(currentFolder);
        });

        li.querySelector(".entry-btn[title='Delete']").addEventListener("click", async (e) => {
            e.stopPropagation();
            if (!confirm(`Permanently delete "${entry.name}" from disk?`)) return;
            const r = await fetch(`/api/projects/${activeProjectId}/files`, {
                method: "DELETE",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ path: entry.rel_path }),
            });
            if (!r.ok) return alert((await r.json()).error || "Delete failed.");
            if (openTabs.has(entry.rel_path)) {
                openTabs.get(entry.rel_path).model.dispose();
                openTabs.delete(entry.rel_path);
                if (activeTabPath === entry.rel_path) {
                    activeTabPath = Array.from(openTabs.keys()).pop() || null;
                }
                renderTabs();
                syncEditor();
            }
            await loadFolder(currentFolder);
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

    const meta = getMonacoLang(data.name);
    const model = monaco.editor.createModel(data.content, meta.lang);

    openTabs.set(data.rel_path, {
        relPath: data.rel_path,
        name: data.name,
        content: data.content,
        savedContent: data.content,
        label: meta.label,
        model,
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
                tab.model.dispose();
                openTabs.delete(tab.relPath);
                if (activeTabPath === tab.relPath) {
                    activeTabPath = Array.from(openTabs.keys()).pop() || null;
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
    editor.setModel(tab.model);
    editor.layout();
    ignoreChanges = false;
}

async function saveCurrentFile() {
    if (!activeProjectId || !activeTabPath) return;
    const tab = openTabs.get(activeTabPath);
    const fb = document.getElementById("saved-feedback");
    fb.textContent = "Saving...";

    const content = editor.getValue();
    const res = await fetch(`/api/projects/${activeProjectId}/file-content`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: tab.relPath, content }),
    });
    const data = await res.json();
    if (!res.ok) {
        fb.textContent = data.error || "Error saving";
        return;
    }

    tab.content = content;
    tab.savedContent = content;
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

function toggleTerminal() {
    termOpen = !termOpen;
    document.getElementById("terminal-panel").classList.toggle("hidden", !termOpen);
    if (editor) editor.layout();
    if (termOpen && fitAddon) {
        fitAddon.fit();
        socket.emit("term_resize", { cols: term.cols, rows: term.rows });
    }
}

document.getElementById("ide-save-btn").addEventListener("click", saveCurrentFile);
document.getElementById("new-file-btn").addEventListener("click", () => promptCreateEntry("file"));
document.getElementById("new-folder-btn").addEventListener("click", () => promptCreateEntry("folder"));
document.getElementById("toggle-term-btn").addEventListener("click", toggleTerminal);
document.getElementById("term-hide-btn").addEventListener("click", toggleTerminal);
document.getElementById("term-clear-btn").addEventListener("click", () => term && term.clear());
document.getElementById("term-restart-btn").addEventListener("click", startShellForActiveProject);

window.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.key === "`") {
        e.preventDefault();
        toggleTerminal();
    }
});

initIde();