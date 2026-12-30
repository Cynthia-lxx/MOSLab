"""User database (SQLite): stores orchestration programs and the PE export library cache.

Lives at data/user.db (git-ignored). All access is serialized by a
module-level lock; the sqlite3 connection is opened with
check_same_thread=False and protected by that lock.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from typing import Any

from moslab.core.errors import MoslabError

# Packaging (PyInstaller EXE / fspack dist): database sits next to the exe (portable); dev mode uses the project root
from moslab.core.apppaths import base_dir as _base_dir

_DB_PATH = _base_dir() / "data" / "user.db"
_LOCK = threading.Lock()
_CONN: sqlite3.Connection | None = None


def _conn() -> sqlite3.Connection:
    global _CONN
    if _CONN is None:
        _DB_PATH.parent.mkdir(parents=True, exist_ok=True)
        _CONN = sqlite3.connect(_DB_PATH, check_same_thread=False)
        _CONN.row_factory = sqlite3.Row
        _CONN.executescript(
            """
            CREATE TABLE IF NOT EXISTS programs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                program_json TEXT NOT NULL,
                asm_text TEXT NOT NULL DEFAULT '',
                created_at REAL NOT NULL,
                updated_at REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS library_meta (
                key TEXT PRIMARY KEY,
                value TEXT
            );
            CREATE TABLE IF NOT EXISTS library_modules (
                name TEXT PRIMARY KEY,
                path TEXT NOT NULL,
                dll_name TEXT,
                count INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS library_exports (
                module TEXT NOT NULL,
                name TEXT NOT NULL,
                ordinal INTEGER NOT NULL,
                rva INTEGER NOT NULL,
                trust TEXT NOT NULL,
                PRIMARY KEY (module, name)
            );
            CREATE TABLE IF NOT EXISTS resource_archives (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                file_name TEXT NOT NULL,
                created_at REAL NOT NULL,
                size INTEGER NOT NULL,
                count INTEGER NOT NULL DEFAULT 0,
                manifest_json TEXT NOT NULL DEFAULT '[]',
                content BLOB NOT NULL
            );
            """
        )
        _CONN.commit()
    return _CONN


# ---------------- Orchestration programs ----------------

def save_program(name: str, program: list[dict], asm_text: str = "") -> dict:
    """Upsert an orchestration by name."""
    now = time.time()
    with _LOCK:
        c = _conn()
        cur = c.execute(
            "INSERT INTO programs(name, program_json, asm_text, created_at, updated_at) "
            "VALUES(?, ?, ?, ?, ?) "
            "ON CONFLICT(name) DO UPDATE SET program_json=excluded.program_json, "
            "asm_text=excluded.asm_text, updated_at=excluded.updated_at",
            (name, json.dumps(program, ensure_ascii=False), asm_text, now, now),
        )
        row = c.execute("SELECT * FROM programs WHERE name=?", (name,)).fetchone()
        c.commit()
    return _program_row(row)


def list_programs() -> list[dict]:
    with _LOCK:
        rows = _conn().execute(
            "SELECT * FROM programs ORDER BY updated_at DESC").fetchall()
    return [_program_row(r) for r in rows]


def get_program(pid: int) -> dict:
    with _LOCK:
        row = _conn().execute("SELECT * FROM programs WHERE id=?", (pid,)).fetchone()
    if row is None:
        raise MoslabError("not_found", f"program {pid} does not exist")
    return _program_row(row)


def delete_program(pid: int) -> None:
    with _LOCK:
        c = _conn()
        cur = c.execute("DELETE FROM programs WHERE id=?", (pid,))
        c.commit()
        if cur.rowcount == 0:
            raise MoslabError("not_found", f"program {pid} does not exist")


def _program_row(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "program": json.loads(row["program_json"]),
        "asm_text": row["asm_text"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


# ---------------- PE export library cache ----------------

def save_library(modules: dict[str, dict], built_at: float) -> None:
    """Write the whole library (single transaction overwriting the old cache)."""
    with _LOCK:
        c = _conn()
        c.execute("BEGIN")
        try:
            c.execute("DELETE FROM library_modules")
            c.execute("DELETE FROM library_exports")
            c.executemany(
                "INSERT INTO library_modules(name, path, dll_name, count) VALUES(?, ?, ?, ?)",
                [(m["name"], m["path"], m.get("dll_name"), m["count"])
                 for m in modules.values()],
            )
            c.executemany(
                "INSERT INTO library_exports(module, name, ordinal, rva, trust) "
                "VALUES(?, ?, ?, ?, ?)",
                [(mod, item["name"], item["ordinal"], item["rva"], item["trust"])
                 for mod, m in modules.items() for item in m["exports"]],
            )
            c.execute(
                "INSERT INTO library_meta(key, value) VALUES('built_at', ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (str(built_at),),
            )
            c.commit()
        except Exception:
            c.rollback()
            raise


def load_library() -> dict[str, dict] | None:
    """Read the cached whole library; returns None if no cache exists."""
    with _LOCK:
        c = _conn()
        mods = {r["name"]: r["path"] for r in
                c.execute("SELECT name, path FROM library_modules").fetchall()}
        if not mods:
            return None
        modules: dict[str, dict] = {
            name: {"name": name, "path": path, "exports": [], "count": 0,
                   "dll_name": None}
            for name, path in mods.items()
        }
        counts = {r["name"]: r["count"] for r in
                  c.execute("SELECT name, count, dll_name FROM library_modules").fetchall()}
        dll_names = {r["name"]: r["dll_name"] for r in
                     c.execute("SELECT name, dll_name FROM library_modules").fetchall()}
        by_module: dict[str, list[dict]] = {name: [] for name in modules}
        for r in c.execute(
                "SELECT module, name, ordinal, rva, trust FROM library_exports").fetchall():
            by_module[r["module"]].append({
                "name": r["name"], "ordinal": r["ordinal"],
                "rva": r["rva"], "trust": r["trust"],
            })
    for name, m in modules.items():
        m["exports"] = sorted(by_module[name], key=lambda x: x["name"].lower())
        m["count"] = counts.get(name, len(m["exports"]))
        m["dll_name"] = dll_names.get(name)
    return modules


def library_built_at() -> float | None:
    with _LOCK:
        row = _conn().execute(
            "SELECT value FROM library_meta WHERE key='built_at'").fetchone()
    return float(row["value"]) if row else None


# ---------------- PE resource pack archives ----------------

def save_archive(file_name: str, content: bytes, count: int,
                 manifest: list[dict]) -> int:
    """Store a resource pack zip (BLOB) and return the archive id."""
    with _LOCK:
        c = _conn()
        cur = c.execute(
            "INSERT INTO resource_archives(file_name, created_at, size, count, "
            "manifest_json, content) VALUES(?, ?, ?, ?, ?, ?)",
            (file_name, time.time(), len(content), count,
             json.dumps(manifest, ensure_ascii=False), content),
        )
        c.commit()
        return int(cur.lastrowid)


def list_archives() -> list[dict]:
    """Archive list (without the BLOB payload)."""
    with _LOCK:
        rows = _conn().execute(
            "SELECT id, file_name, created_at, size, count FROM resource_archives "
            "ORDER BY id DESC").fetchall()
    return [dict(r) for r in rows]


def get_archive(aid: int) -> dict:
    """Fetch one archive (including the content BLOB and manifest)."""
    with _LOCK:
        row = _conn().execute(
            "SELECT * FROM resource_archives WHERE id=?", (aid,)).fetchone()
    if row is None:
        raise MoslabError("not_found", f"archive {aid} does not exist")
    return {
        "id": row["id"],
        "file_name": row["file_name"],
        "created_at": row["created_at"],
        "size": row["size"],
        "count": row["count"],
        "manifest": json.loads(row["manifest_json"]),
        "content": bytes(row["content"]),
    }


def delete_archive(aid: int) -> None:
    with _LOCK:
        c = _conn()
        cur = c.execute("DELETE FROM resource_archives WHERE id=?", (aid,))
        c.commit()
        if cur.rowcount == 0:
            raise MoslabError("not_found", f"archive {aid} does not exist")

# ---------------------------------------------------------------- page usage
# Quick-start tile personalization: count page navigations, and once enough
# usage has accumulated the home screen reorders its tiles by frequency.

def _usage_conn() -> None:
    _conn().execute(
        """
        CREATE TABLE IF NOT EXISTS page_usage (
            route TEXT PRIMARY KEY,
            count INTEGER NOT NULL,
            last_at REAL NOT NULL
        );
        """
    )


def record_page_usage(route: str) -> dict:
    """Bump the navigation counter of one page (fire-and-forget from the SPA)."""
    route = (route or "").strip().lower()
    if not route or not route.replace("-", "").replace("_", "").isalnum():
        return {"ok": False}
    now = time.time()
    with _LOCK:
        _usage_conn()
        _conn().execute(
            "INSERT INTO page_usage(route, count, last_at) VALUES(?, 1, ?) "
            "ON CONFLICT(route) DO UPDATE SET count = count + 1, last_at = excluded.last_at",
            (route, now))
        _conn().commit()
    return {"ok": True}


def top_page_usage(limit: int = 8) -> dict:
    """Most-visited pages plus the grand total (the frontend switches its
    initial tile set to frequency order only after enough usage accumulated)."""
    limit = max(1, min(int(limit), 32))
    with _LOCK:
        _usage_conn()
        rows = _conn().execute(
            "SELECT route, count FROM page_usage ORDER BY count DESC LIMIT ?",
            (limit,)).fetchall()
        total = _conn().execute("SELECT COALESCE(SUM(count), 0) FROM page_usage").fetchone()[0]
    return {"routes": [{"route": r["route"], "count": r["count"]} for r in rows],
            "total": int(total)}
