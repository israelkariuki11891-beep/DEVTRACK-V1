import sqlite3
import sys
from pathlib import Path
from flask import Flask, g, jsonify, render_template, request

# Ensure project root (DevTrack/) is on Python's import path
ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from database.db import get_db_connection, init_db

app = Flask(
    __name__,
    template_folder=str(ROOT_DIR / "frontend" / "templates"),
    static_folder=str(ROOT_DIR / "frontend" / "static"),
)

IGNORED_DIRS = {"venv", ".venv", "__pycache__", ".git", "node_modules", ".vscode"}


def get_db():
    """Return the active SQLite connection for the current HTTP request."""
    if "db" not in g:
        g.db = get_db_connection()
    return g.db


@app.teardown_appcontext
def close_db(exception=None):
    """Automatically close the SQLite connection when the request finishes."""
    db = g.pop("db", None)
    if db is not None:
        db.close()


@app.route("/", methods=["GET"])
def dashboard():
    """Render the main DevTrack Dashboard UI."""
    return render_template("index.html")


@app.route("/api/health", methods=["GET"])
def health_check():
    """Verify Flask and SQLite are connected and responsive."""
    db = get_db()
    prefs = db.execute("SELECT display_name, theme FROM user_preferences WHERE id = 1").fetchone()
    return jsonify({
        "status": "ok",
        "user": dict(prefs) if prefs else None,
    })


@app.route("/api/projects", methods=["GET"])
def list_projects():
    """Return all projects with dynamically calculated task completion metrics."""
    db = get_db()
    rows = db.execute(
        """
        SELECT
            p.id,
            p.name,
            p.description,
            p.root_path,
            p.category,
            p.status,
            p.icon,
            p.color,
            p.deadline,
            COUNT(t.id) AS total_tasks,
            SUM(CASE WHEN t.status = 'completed' THEN 1 ELSE 0 END) AS completed_tasks,
            ROUND(
                COALESCE(
                    (SUM(CASE WHEN t.status = 'completed' THEN 1.0 ELSE 0.0 END) / NULLIF(COUNT(t.id), 0)) * 100,
                    0
                ),
                1
            ) AS completion_pct
        FROM projects p
        LEFT JOIN tasks t ON t.project_id = p.id
        GROUP BY p.id
        ORDER BY p.updated_at DESC
        """
    ).fetchall()
    return jsonify([dict(row) for row in rows])


@app.route("/api/projects", methods=["POST"])
def create_project():
    """Create a new project in SQLite and scaffold its local folder."""
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    root_path = (data.get("root_path") or "").strip()

    if not name or not root_path:
        return jsonify({"error": "Both 'name' and 'root_path' are required."}), 400

    db = get_db()
    try:
        cursor = db.execute(
            """
            INSERT INTO projects (name, description, root_path, category, icon, color, deadline)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                name,
                data.get("description", ""),
                root_path,
                data.get("category", "General"),
                data.get("icon", "folder"),
                data.get("color", "#3B82F6"),
                data.get("deadline"),
            ),
        )
        db.commit()
    except sqlite3.IntegrityError as exc:
        return jsonify({"error": f"Constraint violation: {exc}"}), 400

    try:
        Path(root_path).mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        return jsonify({"error": f"Project saved, but failed to create directory: {exc}"}), 500

    new_project = db.execute("SELECT * FROM projects WHERE id = ?", (cursor.lastrowid,)).fetchone()
    return jsonify(dict(new_project)), 201


@app.route("/api/projects/<int:project_id>/tasks", methods=["GET"])
def list_project_tasks(project_id: int):
    """Return all tasks (including subtasks) for a specific project."""
    db = get_db()
    rows = db.execute(
        """
        SELECT id, project_id, parent_task_id, title, priority, status, due_date, completed_at, created_at
        FROM tasks
        WHERE project_id = ?
        ORDER BY parent_task_id IS NOT NULL, id ASC
        """,
        (project_id,),
    ).fetchall()
    return jsonify([dict(row) for row in rows])


@app.route("/api/projects/<int:project_id>/files", methods=["GET"])
def list_project_files(project_id: int):
    """List files and folders inside a project's root_path or a relative subfolder."""
    db = get_db()
    project = db.execute("SELECT id, name, root_path FROM projects WHERE id = ?", (project_id,)).fetchone()
    if not project:
        return jsonify({"error": "Project not found."}), 404

    root = Path(project["root_path"]).resolve()
    rel_path = (request.args.get("path") or "").strip().strip("/\\")
    target = (root / rel_path).resolve() if rel_path else root

    if not target.is_relative_to(root):
        return jsonify({"error": "Access denied: path escapes project root."}), 403

    if not target.exists() or not target.is_dir():
        return jsonify({
            "exists": False,
            "root_path": str(root),
            "current_path": rel_path,
            "parent_path": None,
            "entries": [],
        })

    parent_path = None
    if target != root:
        parent_rel = target.parent.relative_to(root).as_posix()
        parent_path = "" if parent_rel == "." else parent_rel

    entries = []
    for item in sorted(target.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower())):
        if item.name in IGNORED_DIRS:
            continue
        item_rel = item.relative_to(root).as_posix()
        entries.append({
            "name": item.name,
            "rel_path": item_rel,
            "is_dir": item.is_dir(),
            "size_bytes": item.stat().st_size if item.is_file() else None,
        })

    return jsonify({
        "exists": True,
        "root_path": str(root),
        "current_path": target.relative_to(root).as_posix() if target != root else "",
        "parent_path": parent_path,
        "entries": entries,
    })


@app.route("/api/projects/<int:project_id>/file-content", methods=["GET"])
def read_project_file(project_id: int):
    """Safely read a UTF-8 text/code file inside a project's workspace."""
    db = get_db()
    project = db.execute("SELECT id, root_path FROM projects WHERE id = ?", (project_id,)).fetchone()
    if not project:
        return jsonify({"error": "Project not found."}), 404

    rel_path = (request.args.get("path") or "").strip().strip("/\\")
    if not rel_path:
        return jsonify({"error": "Query parameter 'path' is required."}), 400

    root = Path(project["root_path"]).resolve()
    target = (root / rel_path).resolve()

    if not target.is_relative_to(root):
        return jsonify({"error": "Access denied: path escapes project root."}), 403

    if not target.exists() or not target.is_file():
        return jsonify({"error": "File not found."}), 404

    if target.stat().st_size > 100_000:
        return jsonify({"error": "File exceeds 100 KB preview limit."}), 413

    try:
        content = target.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        return jsonify({"error": "Binary file cannot be previewed as text."}), 415

    return jsonify({
        "name": target.name,
        "rel_path": target.relative_to(root).as_posix(),
        "content": content,
    })
@app.route("/api/projects/<int:project_id>/file-content", methods=["PUT"])
def write_project_file(project_id: int):
    """Safely overwrite an existing UTF-8 text/code file inside a project's workspace."""
    db = get_db()
    project = db.execute("SELECT id, root_path FROM projects WHERE id = ?", (project_id,)).fetchone()
    if not project:
        return jsonify({"error": "Project not found."}), 404

    data = request.get_json(silent=True) or {}
    rel_path = (data.get("path") or "").strip().strip("/\\")
    content = data.get("content")

    if not rel_path or content is None:
        return jsonify({"error": "Both 'path' and 'content' are required."}), 400

    root = Path(project["root_path"]).resolve()
    target = (root / rel_path).resolve()

    if not target.is_relative_to(root):
        return jsonify({"error": "Access denied: path escapes project root."}), 403

    if not target.exists() or not target.is_file():
        return jsonify({"error": "Target file does not exist."}), 404

    try:
        target.write_text(content, encoding="utf-8")
    except OSError as exc:
        return jsonify({"error": f"Failed to write file: {exc}"}), 500

    return jsonify({
        "saved": True,
        "rel_path": target.relative_to(root).as_posix(),
        "size_bytes": target.stat().st_size,
    })

@app.route("/api/tasks", methods=["POST"])
def create_task():
    """Create a new task or subtask under an existing project."""
    data = request.get_json(silent=True) or {}
    project_id = data.get("project_id")
    title = (data.get("title") or "").strip()

    if not project_id or not title:
        return jsonify({"error": "Both 'project_id' and 'title' are required."}), 400

    status = data.get("status", "todo")
    completed_at_sql = "datetime('now')" if status == "completed" else "NULL"

    db = get_db()
    try:
        cursor = db.execute(
            f"""
            INSERT INTO tasks (project_id, parent_task_id, title, priority, status, due_date, completed_at)
            VALUES (?, ?, ?, ?, ?, ?, {completed_at_sql})
            """,
            (
                project_id,
                data.get("parent_task_id"),
                title,
                data.get("priority", "medium"),
                status,
                data.get("due_date"),
            ),
        )
        db.commit()
    except sqlite3.IntegrityError as exc:
        return jsonify({"error": f"Constraint violation: {exc}"}), 400

    task = db.execute("SELECT * FROM tasks WHERE id = ?", (cursor.lastrowid,)).fetchone()
    return jsonify(dict(task)), 201


@app.route("/api/tasks/<int:task_id>", methods=["PATCH"])
def update_task(task_id: int):
    """Update allowed fields on an existing task."""
    data = request.get_json(silent=True) or {}
    allowed_fields = {"title", "priority", "status", "due_date"}
    updates = {k: v for k, v in data.items() if k in allowed_fields}

    if not updates:
        return jsonify({"error": "No valid fields provided to update."}), 400

    set_clauses = [f"{col} = ?" for col in updates]
    values = list(updates.values())

    if "status" in updates:
        if updates["status"] == "completed":
            set_clauses.append("completed_at = datetime('now')")
        else:
            set_clauses.append("completed_at = NULL")

    values.append(task_id)
    db = get_db()
    try:
        cursor = db.execute(
            f"UPDATE tasks SET {', '.join(set_clauses)} WHERE id = ?",
            values,
        )
        db.commit()
    except sqlite3.IntegrityError as exc:
        return jsonify({"error": f"Constraint violation: {exc}"}), 400

    if cursor.rowcount == 0:
        return jsonify({"error": "Task not found."}), 404

    updated = db.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
    return jsonify(dict(updated))


@app.route("/api/tasks/<int:task_id>", methods=["DELETE"])
def delete_task(task_id: int):
    """Delete a task by ID."""
    db = get_db()
    cursor = db.execute("DELETE FROM tasks WHERE id = ?", (task_id,))
    db.commit()
    if cursor.rowcount == 0:
        return jsonify({"error": "Task not found."}), 404
    return jsonify({"deleted": task_id})


if __name__ == "__main__":
    init_db()
    app.run(host="127.0.0.1", port=5000, debug=True)