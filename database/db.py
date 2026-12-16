import sqlite3
from pathlib import Path

# Resolve exact path to database/devtrack.db regardless of where Python is launched from
BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "devtrack.db"
SCHEMA_PATH = BASE_DIR / "schema.sql"


def get_db_connection() -> sqlite3.Connection:
    """Open a SQLite connection with dictionary-style row access and foreign keys enforced."""
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    return conn


def init_db() -> None:
    """Ensure all tables from schema.sql exist."""
    with get_db_connection() as conn:
        schema_sql = SCHEMA_PATH.read_text(encoding="utf-8")
        conn.executescript(schema_sql)