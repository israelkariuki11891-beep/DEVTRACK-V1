import os
import re
import shutil
import smtplib
import sqlite3
import threading
from email.message import EmailMessage
from functools import wraps
from pathlib import Path

from dotenv import load_dotenv
from flask import (
    Flask,
    g,
    jsonify,
    redirect,
    render_template,
    request,
    session,
    url_for,
)
from flask_socketio import SocketIO, emit
from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer
from werkzeug.security import check_password_hash, generate_password_hash

try:
    from winpty import PtyProcess
    HAS_WINPTY = True
except ImportError:
    PtyProcess = None
    HAS_WINPTY = False
    ANSI_QUERY_RE = re.compile(r"\x1b\[[?>]?[\d;]*[cn]")

load_dotenv(Path(__file__).resolve().parent.parent / ".env")

BASE_DIR = Path(__file__).resolve().parent.parent
DB_PATH = BASE_DIR / "database" / "devtrack.db"
TEMPLATE_DIR = BASE_DIR / "frontend" / "templates"
STATIC_DIR = BASE_DIR / "frontend" / "static"

IGNORED_DIRS = {".git", "venv", ".venv", "__pycache__", "node_modules", ".idea", ".vscode"}
MAX_FILE_BYTES = 2_000_000  # 2 MB

app = Flask(
    __name__,
    template_folder=str(TEMPLATE_DIR),
    static_folder=str(STATIC_DIR),
)
secret_key = os.environ.get("DEVTRACK_SECRET_KEY")
if not secret_key:
    raise RuntimeError("Missing DEVTRACK_SECRET_KEY in .env")
app.secret_key = secret_key
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0
app.config["TEMPLATES_AUTO_RELOAD"] = True

ALLOWED_ORIGIN = os.environ.get("DEVTRACK_ALLOWED_ORIGIN", "http://127.0.0.1:5000")
socketio = SocketIO(app, async_mode="threading", cors_allowed_origins=[ALLOWED_ORIGIN])

reset_serializer = URLSafeTimedSerializer(app.secret_key)

# Track active PowerShell PTY sessions keyed by Socket.IO sid
TERMINALS = {}


# ---------------------------------------------------------------------------
# Database Connection & Schema
# ---------------------------------------------------------------------------
def get_db() -> sqlite3.Connection:
    if "db" not in g:
        DB_PATH.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(DB_PATH)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON;")
        g.db = conn
    return g.db


@app.teardown_appcontext
def close_db(exception=None):
    db = g.pop("db", None)
    if db is not None:
        db.close()


def init_db():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            display_name TEXT NOT NULL,
            email TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS projects (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            root_path TEXT NOT NULL,
            category TEXT DEFAULT 'Web App',
            color TEXT DEFAULT '#6366f1',
            deadline TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS tasks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id INTEGER NOT NULL,
            parent_task_id INTEGER,
            title TEXT NOT NULL,
            status TEXT DEFAULT 'todo',
            priority TEXT DEFAULT 'medium',
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
            FOREIGN KEY (parent_task_id) REFERENCES tasks(id) ON DELETE CASCADE
        );
        """
    )
    conn.commit()
    conn.close()


init_db()


def current_user():
    user_id = session.get("user_id")
    if not user_id:
        return None
    db = get_db()
    return db.execute(
        "SELECT id, display_name, email, created_at FROM users WHERE id = ?",
        (user_id,),
    ).fetchone()


def login_required(view_func):
    @wraps(view_func)
    def wrapped(*args, **kwargs):
        if not current_user():
            if request.path.startswith("/api/"):
                return jsonify({"error": "Authentication required."}), 401
            return redirect(url_for("login_page"))
        return view_func(*args, **kwargs)
    return wrapped


# ---------------------------------------------------------------------------
# Auth & Pages
# ---------------------------------------------------------------------------
@app.route("/login", methods=["GET"])
def login_page():
    if current_user():
        return redirect(url_for("dashboard_page"))
    return render_template("login.html")


@app.route("/api/auth/register", methods=["POST"])
def api_register():
    data = request.get_json(silent=True) or {}
    display_name = (data.get("display_name") or "").strip()
    email = (data.get("email") or "").strip().lower()
    password = data.get("password") or ""
    if not display_name or not email or len(password) < 6:
        return jsonify({"error": "Name, valid email, and a password (min 6 chars) are required."}), 400
    db = get_db()
    if db.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone():
        return jsonify({"error": "An account with that email already exists."}), 409
    cursor = db.execute(
        "INSERT INTO users (display_name, email, password_hash) VALUES (?, ?, ?)",
        (display_name, email, generate_password_hash(password)),
    )
    db.commit()
    session["user_id"] = cursor.lastrowid
    return jsonify({"authenticated": True, "redirect": url_for("dashboard_page")}), 201


@app.route("/api/auth/login", methods=["POST"])
def api_login():
    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip().lower()
    password = data.get("password") or ""
    if not email or not password:
        return jsonify({"error": "Email and password are required."}), 400
    db = get_db()
    user = db.execute(
        "SELECT id, display_name, email, password_hash FROM users WHERE email = ?",
        (email,),
    ).fetchone()
    if not user or not user["password_hash"] or not check_password_hash(user["password_hash"], password):
        return jsonify({"error": "Invalid email or password."}), 401
    session["user_id"] = user["id"]
    return jsonify({"authenticated": True, "redirect": url_for("dashboard_page")})


@app.route("/api/auth/logout", methods=["POST"])
def api_logout():
    session.clear()
    return jsonify({"logged_out": True, "redirect": url_for("login_page")})


@app.route("/api/auth/password", methods=["PATCH"])
@login_required
def api_change_password():
    data = request.get_json(silent=True) or {}
    current_pw = data.get("current_password") or ""
    new_pw = data.get("new_password") or ""
    if len(new_pw) < 6:
        return jsonify({"error": "New password must be at least 6 characters."}), 400
    user_id = session["user_id"]
    db = get_db()
    row = db.execute("SELECT password_hash FROM users WHERE id = ?", (user_id,)).fetchone()
    if not row or not check_password_hash(row["password_hash"], current_pw):
        return jsonify({"error": "Current password is incorrect."}), 400
    db.execute(
        "UPDATE users SET password_hash = ? WHERE id = ?",
        (generate_password_hash(new_pw), user_id),
    )
    db.commit()
    return jsonify({"updated": True})


@app.route("/forgot-password", methods=["GET", "POST"])
def forgot_password_page():
    if request.method == "POST":
        email = (request.form.get("email") or "").strip().lower()
        if not email:
            return render_template("forgot_password.html", error="Please enter your email address.")

        db = get_db()
        user = db.execute("SELECT id, email FROM users WHERE email = ?", (email,)).fetchone()
        if user:
            token = reset_serializer.dumps(user["email"], salt="password-reset")
            reset_url = url_for("reset_password_page", token=token, _external=True)
            try:
                send_reset_email(user["email"], reset_url)
            except Exception as exc:
                return render_template("forgot_password.html", error=f"Failed to send email: {exc}")

        return render_template(
            "forgot_password.html",
            message="If that account exists, a reset link has been sent to your email.",
        )

    return render_template("forgot_password.html")


@app.route("/reset-password/<token>", methods=["GET", "POST"])
def reset_password_page(token):
    try:
        email = reset_serializer.loads(token, salt="password-reset", max_age=3600)
    except SignatureExpired:
        return render_template(
            "reset_password.html",
            error="This reset link has expired. Please request a new one.",
        ), 400
    except BadSignature:
        return render_template(
            "reset_password.html",
            error="Invalid reset link.",
        ), 400

    if request.method == "POST":
        new_pw = request.form.get("password") or request.form.get("new_password") or ""
        confirm_pw = request.form.get("confirm_password") or ""
        if len(new_pw) < 6:
            return render_template(
                "reset_password.html",
                error="Password must be at least 6 characters.",
                email=email,
                token=token,
            ), 400
        if confirm_pw and new_pw != confirm_pw:
            return render_template(
                "reset_password.html",
                error="Passwords do not match.",
                email=email,
                token=token,
            ), 400

        db = get_db()
        db.execute(
            "UPDATE users SET password_hash = ? WHERE email = ?",
            (generate_password_hash(new_pw), email),
        )
        db.commit()
        return redirect(url_for("login_page"))

    return render_template("reset_password.html", email=email, token=token)


def send_reset_email(to_email: str, reset_url: str):
    host = os.environ.get("SMTP_HOST")
    port = int(os.environ.get("SMTP_PORT", "587"))
    user = os.environ.get("SMTP_USER")
    password = os.environ.get("SMTP_PASSWORD")
    sender = os.environ.get("SMTP_FROM", user)

    if not all([host, user, password]):
        raise RuntimeError("SMTP credentials are missing in .env")

    msg = EmailMessage()
    msg["Subject"] = "DevTrack Studio - Password Reset"
    msg["From"] = sender
    msg["To"] = to_email
    msg.set_content(
        f"Click the link below to reset your DevTrack password (expires in 1 hour):\n\n{reset_url}\n\n"
        "If you did not request this, ignore this email."
    )

    if port == 465:
        with smtplib.SMTP_SSL(host, port, timeout=15) as smtp:
            smtp.login(user, password)
            smtp.send_message(msg)
    else:
        with smtplib.SMTP(host, port, timeout=15) as smtp:
            smtp.starttls()
            smtp.login(user, password)
            smtp.send_message(msg)


@app.route("/api/auth/forgot-password", methods=["POST"])
def api_forgot_password():
    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip().lower()
    if not email:
        return jsonify({"error": "Email is required."}), 400

    db = get_db()
    user = db.execute("SELECT id, email FROM users WHERE email = ?", (email,)).fetchone()
    if user:
        token = reset_serializer.dumps(user["email"], salt="password-reset")
        reset_url = url_for("reset_password_page", token=token, _external=True)
        try:
            send_reset_email(user["email"], reset_url)
        except Exception as exc:
            return jsonify({"error": f"Failed to send email: {exc}"}), 500

    return jsonify({"message": "If that account exists, a reset link has been sent."})


@app.route("/api/auth/reset-password", methods=["POST"])
def api_reset_password():
    data = request.get_json(silent=True) or {}
    token = data.get("token") or ""
    new_pw = data.get("new_password") or ""
    if len(new_pw) < 6:
        return jsonify({"error": "Password must be at least 6 characters."}), 400

    try:
        email = reset_serializer.loads(token, salt="password-reset", max_age=3600)
    except SignatureExpired:
        return jsonify({"error": "Reset link has expired. Request a new one."}), 400
    except BadSignature:
        return jsonify({"error": "Invalid reset link."}), 400

    db = get_db()
    db.execute(
        "UPDATE users SET password_hash = ? WHERE email = ?",
        (generate_password_hash(new_pw), email),
    )
    db.commit()
    return jsonify({"updated": True, "redirect": url_for("login_page")})


@app.route("/")
@login_required
def dashboard_page():
    return render_template("dashboard.html", user=current_user(), active_page="dashboard")


@app.route("/projects")
@login_required
def projects_page():
    return render_template("projects.html", user=current_user(), active_page="projects")


@app.route("/editor")
@login_required
def editor_page():
    return render_template("editor.html", user=current_user(), active_page="editor")


@app.route("/terminal")
@login_required
def terminal_page():
    return render_template("terminal.html", user=current_user(), active_page="terminal")


@app.route("/settings")
@login_required
def settings_page():
    return render_template("settings.html", user=current_user(), active_page="settings")


# ---------------------------------------------------------------------------
# Projects & Tasks REST API
# ---------------------------------------------------------------------------
@app.route("/api/projects", methods=["GET"])
@login_required
def get_projects():
    db = get_db()
    rows = db.execute(
        """
        SELECT p.*,
               COUNT(t.id) AS total_tasks,
               SUM(CASE WHEN t.status = 'completed' THEN 1 ELSE 0 END) AS completed_tasks
        FROM projects p
        LEFT JOIN tasks t ON t.project_id = p.id
        GROUP BY p.id
        ORDER BY p.id DESC
        """
    ).fetchall()
    projects = []
    for r in rows:
        total = r["total_tasks"] or 0
        done = r["completed_tasks"] or 0
        projects.append({
            "id": r["id"],
            "name": r["name"],
            "root_path": r["root_path"],
            "category": r["category"],
            "color": r["color"],
            "deadline": r["deadline"],
            "total_tasks": total,
            "completed_tasks": done,
            "completion_pct": round((done / total) * 100, 1) if total > 0 else 0,
        })
    return jsonify(projects)


@app.route("/api/projects", methods=["POST"])
@login_required
def create_project():
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    root_path = (data.get("root_path") or "").strip()
    category = (data.get("category") or "Web App").strip()
    color = (data.get("color") or "#6366f1").strip()
    deadline = data.get("deadline") or None
    if not name or not root_path:
        return jsonify({"error": "Project name and root path are required."}), 400
    try:
        Path(root_path).expanduser().resolve().mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        return jsonify({"error": f"Could not create directory: {exc}"}), 400
    db = get_db()
    cursor = db.execute(
        "INSERT INTO projects (name, root_path, category, color, deadline) VALUES (?, ?, ?, ?, ?)",
        (name, root_path, category, color, deadline),
    )
    db.commit()
    return jsonify({"id": cursor.lastrowid, "name": name}), 201


@app.route("/api/projects/<int:project_id>", methods=["DELETE"])
@login_required
def delete_project(project_id: int):
    db = get_db()
    db.execute("DELETE FROM projects WHERE id = ?", (project_id,))
    db.commit()
    return jsonify({"deleted": True})


@app.route("/api/projects/<int:project_id>/tasks", methods=["GET"])
@login_required
def get_project_tasks(project_id: int):
    db = get_db()
    rows = db.execute(
        "SELECT * FROM tasks WHERE project_id = ? ORDER BY status ASC, id DESC",
        (project_id,),
    ).fetchall()
    return jsonify([dict(r) for r in rows])


@app.route("/api/tasks/overview", methods=["GET"])
@login_required
def get_all_open_tasks():
    db = get_db()
    rows = db.execute(
        """
        SELECT t.*, p.name AS project_name, p.color AS project_color
        FROM tasks t
        JOIN projects p ON p.id = t.project_id
        WHERE t.status != 'completed'
        ORDER BY CASE t.priority WHEN 'urgent' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END, t.id DESC
        LIMIT 12
        """
    ).fetchall()
    return jsonify([dict(r) for r in rows])


@app.route("/api/tasks", methods=["POST"])
@login_required
def create_task():
    data = request.get_json(silent=True) or {}
    project_id = data.get("project_id")
    title = (data.get("title") or "").strip()
    priority = (data.get("priority") or "medium").lower()
    if not project_id or not title:
        return jsonify({"error": "project_id and title are required."}), 400
    db = get_db()
    cursor = db.execute(
        "INSERT INTO tasks (project_id, title, priority) VALUES (?, ?, ?)",
        (project_id, title, priority),
    )
    db.commit()
    return jsonify({"id": cursor.lastrowid}), 201


@app.route("/api/tasks/<int:task_id>", methods=["PATCH"])
@login_required
def update_task(task_id: int):
    data = request.get_json(silent=True) or {}
    status = data.get("status")
    if status not in {"todo", "in_progress", "completed"}:
        return jsonify({"error": "Invalid task status."}), 400
    db = get_db()
    db.execute("UPDATE tasks SET status = ? WHERE id = ?", (status, task_id))
    db.commit()
    return jsonify({"updated": True})


@app.route("/api/tasks/<int:task_id>", methods=["DELETE"])
@login_required
def delete_task(task_id: int):
    db = get_db()
    db.execute("DELETE FROM tasks WHERE id = ?", (task_id,))
    db.commit()
    return jsonify({"deleted": True})


# ---------------------------------------------------------------------------
# Filesystem & IDE API (List, Create, Rename, Delete, Read, Write)
# ---------------------------------------------------------------------------
def resolve_safe_path(project_id: int, rel_path: str):
    db = get_db()
    project = db.execute("SELECT id, root_path FROM projects WHERE id = ?", (project_id,)).fetchone()
    if not project:
        return None, None, (jsonify({"error": "Project not found."}), 404)
    root = Path(project["root_path"]).resolve()
    clean_rel = (rel_path or "").strip().strip("/\\")
    target = (root / clean_rel).resolve() if clean_rel else root
    if not target.is_relative_to(root):
        return None, None, (jsonify({"error": "Access denied: path escapes project root."}), 403)
    return root, target, None


@app.route("/api/projects/<int:project_id>/files", methods=["GET"])
@login_required
def list_project_files(project_id: int):
    root, target, err = resolve_safe_path(project_id, request.args.get("path") or "")
    if err:
        return err
    if not target.exists() or not target.is_dir():
        return jsonify({"exists": False, "root_path": str(root), "current_path": "", "parent_path": None, "entries": []})

    parent_path = None
    if target != root:
        parent_rel = target.parent.relative_to(root).as_posix()
        parent_path = "" if parent_rel == "." else parent_rel

    entries = []
    for item in sorted(target.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower())):
        if item.name in IGNORED_DIRS:
            continue
        entries.append({
            "name": item.name,
            "rel_path": item.relative_to(root).as_posix(),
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


@app.route("/api/projects/<int:project_id>/files", methods=["POST"])
@login_required
def create_project_entry(project_id: int):
    data = request.get_json(silent=True) or {}
    rel_path = (data.get("path") or "").strip()
    kind = data.get("kind", "file")
    if not rel_path:
        return jsonify({"error": "Path is required."}), 400
    root, target, err = resolve_safe_path(project_id, rel_path)
    if err:
        return err
    if target.exists():
        return jsonify({"error": "A file or folder with that name already exists."}), 409
    try:
        if kind == "folder":
            target.mkdir(parents=True, exist_ok=False)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("", encoding="utf-8")
    except OSError as exc:
        return jsonify({"error": f"Filesystem error: {exc}"}), 500
    return jsonify({"created": True, "rel_path": target.relative_to(root).as_posix()}), 201


@app.route("/api/projects/<int:project_id>/files", methods=["PATCH"])
@login_required
def rename_project_entry(project_id: int):
    data = request.get_json(silent=True) or {}
    old_rel = (data.get("old_path") or "").strip()
    new_name = (data.get("new_name") or "").strip()
    if not old_rel or not new_name or "/" in new_name or "\\" in new_name:
        return jsonify({"error": "Valid old_path and new_name are required."}), 400
    root, old_target, err = resolve_safe_path(project_id, old_rel)
    if err:
        return err
    if not old_target.exists() or old_target == root:
        return jsonify({"error": "Cannot rename that path."}), 400
    new_target = (old_target.parent / new_name).resolve()
    if not new_target.is_relative_to(root):
        return jsonify({"error": "Access denied."}), 403
    if new_target.exists():
        return jsonify({"error": "Destination name already exists."}), 409
    old_target.rename(new_target)
    return jsonify({"renamed": True, "rel_path": new_target.relative_to(root).as_posix()})


@app.route("/api/projects/<int:project_id>/files", methods=["DELETE"])
@login_required
def delete_project_entry(project_id: int):
    data = request.get_json(silent=True) or {}
    rel_path = (data.get("path") or "").strip()
    if not rel_path:
        return jsonify({"error": "Path is required."}), 400
    root, target, err = resolve_safe_path(project_id, rel_path)
    if err:
        return err
    if not target.exists() or target == root:
        return jsonify({"error": "Target does not exist or cannot be deleted."}), 400
    try:
        if target.is_dir():
            shutil.rmtree(target)
        else:
            target.unlink()
    except OSError as exc:
        return jsonify({"error": f"Could not delete: {exc}"}), 500
    return jsonify({"deleted": True})


@app.route("/api/projects/<int:project_id>/file-content", methods=["GET"])
@login_required
def read_project_file(project_id: int):
    rel_path = (request.args.get("path") or "").strip()
    if not rel_path:
        return jsonify({"error": "Query parameter 'path' is required."}), 400
    root, target, err = resolve_safe_path(project_id, rel_path)
    if err:
        return err
    if not target.exists() or not target.is_file():
        return jsonify({"error": "File not found."}), 404
    if target.stat().st_size > MAX_FILE_BYTES:
        return jsonify({"error": "File exceeds 2 MB limit."}), 413
    try:
        content = target.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        return jsonify({"error": "Binary file cannot be edited as text."}), 415
    return jsonify({
        "name": target.name,
        "rel_path": target.relative_to(root).as_posix(),
        "content": content,
    })


@app.route("/api/projects/<int:project_id>/file-content", methods=["PUT"])
@login_required
def write_project_file(project_id: int):
    data = request.get_json(silent=True) or {}
    rel_path = (data.get("path") or "").strip()
    content = data.get("content")
    if not rel_path or content is None:
        return jsonify({"error": "Both 'path' and 'content' are required."}), 400
    root, target, err = resolve_safe_path(project_id, rel_path)
    if err:
        return err
    if not target.exists() or not target.is_file():
        return jsonify({"error": "Target file does not exist."}), 404
    target.write_text(content, encoding="utf-8")
    return jsonify({
        "saved": True,
        "rel_path": target.relative_to(root).as_posix(),
        "size_bytes": target.stat().st_size,
    })


# ---------------------------------------------------------------------------
# Built-in PowerShell PTY over Socket.IO (Local-First, Multi-Tab Ready)
# ---------------------------------------------------------------------------
from collections import deque

ANSI_QUERY_RE = re.compile(r"\x1b\[[?>]?[\d;]*[cn]")

# Keyed by persistent term_id so sessions survive page switches
TERMINALS = {}          # term_id -> {"proc": PtyProcess, "buffer": deque, "sid": str | None}
SID_TO_TERM = {}        # fallback: request.sid -> last active term_id (for editor.js)
TERMINAL_LOCK = threading.Lock()


def _stop_terminal(term_id: str):
    with TERMINAL_LOCK:
        entry = TERMINALS.pop(term_id, None)
    if entry is not None:
        proc = entry["proc"]
        try:
            proc.terminate(force=True)
        except Exception:
            pass


def _read_pty_loop(term_id: str, proc):
    while True:
        with TERMINAL_LOCK:
            entry = TERMINALS.get(term_id)
            if not entry or entry["proc"] is not proc:
                break
        if not proc.isalive():
            break
        try:
            output = proc.read(4096)
            if output:
                with TERMINAL_LOCK:
                    entry = TERMINALS.get(term_id)
                    if not entry or entry["proc"] is not proc:
                        break
                    entry["buffer"].append(output)
                    target_sid = entry["sid"]
                if target_sid:
                    socketio.emit(
                        "term_output",
                        {"term_id": term_id, "data": output},
                        to=target_sid,
                    )
        except EOFError:
            break
        except Exception:
            break

    with TERMINAL_LOCK:
        entry = TERMINALS.get(term_id)
        if entry and entry["proc"] is proc:
            target_sid = entry["sid"]
            TERMINALS.pop(term_id, None)
        else:
            target_sid = None

    if target_sid:
        socketio.emit(
            "term_output",
            {"term_id": term_id, "data": "\r\n\x1b[33m[PowerShell session ended]\x1b[0m\r\n"},
            to=target_sid,
        )


@socketio.on("term_start")
def handle_term_start(data):
    if not session.get("user_id"):
        emit("term_output", {"data": "\r\n\x1b[31mAuthentication required.\x1b[0m\r\n"})
        return
    if not HAS_WINPTY:
        emit("term_output", {"data": "\r\n\x1b[31mpywinpty is not installed. Run: pip install pywinpty\x1b[0m\r\n"})
        return

    payload = data or {}
    sid = request.sid
    term_id = (payload.get("term_id") or "default").strip()
    force_restart = bool(payload.get("force_restart", False))
    cols = max(20, int(payload.get("cols") or 100))
    rows = max(5, int(payload.get("rows") or 18))

    if force_restart:
        _stop_terminal(term_id)

    with TERMINAL_LOCK:
        SID_TO_TERM[sid] = term_id
        existing = TERMINALS.get(term_id)
        if existing and existing["proc"].isalive():
            existing["sid"] = sid
            replay = ANSI_QUERY_RE.sub("", "".join(existing["buffer"]))
            proc = existing["proc"]
            reattached = True
        else:
            reattached = False

    if reattached:
        try:
            proc.setwinsize(rows, cols)
        except Exception:
            pass
        if replay:
            emit("term_output", {"term_id": term_id, "data": replay})
        return

    project_id = payload.get("project_id")
    cwd = str(BASE_DIR)
    if project_id:
        conn = sqlite3.connect(DB_PATH)
        conn.row_factory = sqlite3.Row
        row = conn.execute("SELECT root_path FROM projects WHERE id = ?", (project_id,)).fetchone()
        conn.close()
        if row and Path(row["root_path"]).is_dir():
            cwd = str(Path(row["root_path"]).resolve())

    try:
        proc = PtyProcess.spawn("powershell.exe -NoLogo", cwd=cwd, dimensions=(rows, cols))
    except Exception as exc:
        emit(
            "term_output",
            {"term_id": term_id, "data": f"\r\n\x1b[31mFailed to launch PowerShell: {exc}\x1b[0m\r\n"},
        )
        return

    with TERMINAL_LOCK:
        TERMINALS[term_id] = {
            "proc": proc,
            "buffer": deque(maxlen=2000),
            "sid": sid,
        }
        SID_TO_TERM[sid] = term_id

    t = threading.Thread(target=_read_pty_loop, args=(term_id, proc), daemon=True)
    t.start()


@socketio.on("term_input")
def handle_term_input(data):
    payload = data or {}
    with TERMINAL_LOCK:
        term_id = payload.get("term_id") or SID_TO_TERM.get(request.sid)
        entry = TERMINALS.get(term_id) if term_id else None
        proc = entry["proc"] if entry else None
    if proc and proc.isalive():
        text = payload.get("data", "")
        if text:
            proc.write(text)


@socketio.on("term_resize")
def handle_term_resize(data):
    payload = data or {}
    with TERMINAL_LOCK:
        term_id = payload.get("term_id") or SID_TO_TERM.get(request.sid)
        entry = TERMINALS.get(term_id) if term_id else None
        proc = entry["proc"] if entry else None
    if proc and proc.isalive():
        cols = max(20, int(payload.get("cols") or 100))
        rows = max(5, int(payload.get("rows") or 18))
        try:
            proc.setwinsize(rows, cols)
        except Exception:
            pass


@socketio.on("term_close")
def handle_term_close(data):
    if not session.get("user_id"):
        return
    term_id = (data or {}).get("term_id")
    if term_id:
        _stop_terminal(term_id)


@socketio.on("disconnect")
def handle_disconnect():
    # Detach all sessions bound to this browser socket; keep PowerShell alive
    with TERMINAL_LOCK:
        SID_TO_TERM.pop(request.sid, None)
        for entry in TERMINALS.values():
            if entry["sid"] == request.sid:
                entry["sid"] = None